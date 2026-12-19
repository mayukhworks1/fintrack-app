"""FinTrack API entrypoint."""
import asyncio
import logging
import time
import uuid
from contextlib import asynccontextmanager
from typing import Optional

from fastapi.encoders import jsonable_encoder
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipResponder
from starlette.types import Message, Receive, Scope, Send

from .config import settings, is_dev_env
from .routers import projects, ai, auth, invoices, web_invoices, webhooks
from .routers import admin
from .routers import ai_gateway as ai_gateway_router
from .routers import insights as insights_router
from .routers import status as status_router
from .routers import shared_views as shared_views_router
from .routers import storage as storage_router
from .routers import page_tree as page_tree_router
from .routers import comments as comments_router
from .routers import visitor_notes as visitor_notes_router
from .routers import pages as pages_router
from .routers import page_access as page_access_router
from .routers import artifacts as artifacts_router
from .routers import artifact_data as artifact_data_router
from .routers import databases as databases_router
from .routers import studio as studio_router
from .routers import collab as collab_router
from .routers.web_projects import projects_router as web_projects_router, resources_router as web_resources_router
from .utils.cache import cache
from .utils.client_ip import client_ip
from .db import postgres, valkey as vk, migrate
from .db.postgres import get_init_error
from .db.sync import sync_loop
from .db.audit import enqueue_audit, init_audit_queue, audit_worker, touch_session
from .services.invoice_aging import invoice_aging_refresh_loop
from .services.project_duration import project_duration_refresh_loop
from .services import alerts, scanner_trap
from .routers.deps import _get_token, require_admin, require_auth
from .utils.uploads import UploadSizeLimitMiddleware

logger = logging.getLogger("fintrack")
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")

_sync_task:       Optional[asyncio.Task] = None
_audit_task:      Optional[asyncio.Task] = None
_aging_refresh_task: Optional[asyncio.Task] = None
_embed_task:      Optional[asyncio.Task] = None
# Declared here, not left as a lifespan local: as a local the duration task was
# invisible to /health, never cancelled at shutdown, and could not be watched.
_duration_refresh_task: Optional[asyncio.Task] = None
_alert_task:      Optional[asyncio.Task] = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _sync_task, _audit_task, _aging_refresh_task, _embed_task, _duration_refresh_task, _alert_task
    logger.info("FinTrack API starting (version=%s)", app.version)
    _install_access_log_redaction()

    # ── LangChain / LangSmith observability ─────────────────────────────────
    if settings.langchain_tracing_v2 and settings.langchain_api_key:
        import os
        os.environ["LANGCHAIN_TRACING_V2"] = "true"
        os.environ["LANGCHAIN_API_KEY"]     = settings.langchain_api_key
        os.environ["LANGCHAIN_PROJECT"]     = settings.langchain_project
        logger.info("LangSmith tracing enabled (project=%s)", settings.langchain_project)

    # ── Security self-checks ─────────────────────────────────────────────────
    from .config import is_dev_env, using_insecure_app_secret
    if using_insecure_app_secret():
        # app_secret is the HMAC key for every session token, and the token
        # payload carries the role — so a known key means anyone can mint
        # superadmin. The default is published in a public repo.
        #
        # This refuses to boot rather than logging and serving. The old
        # behaviour left a fully bypassable deployment running behind a log
        # line, which is the one failure here nobody would notice. Every other
        # missing secret in this block already fails closed; this one was the
        # outlier.
        if is_dev_env():
            logger.warning(
                "APP_SECRET is empty or the public dev default. Allowed because APP_ENV=%s, "
                "but tokens signed now are forgeable by anyone with the repo.",
                settings.app_env,
            )
        else:
            raise RuntimeError(
                "SECURITY: refusing to start — APP_SECRET is empty or still the public "
                "dev default, so session tokens for any role (superadmin included) can "
                "be forged by anyone who reads the repo. Set a strong APP_SECRET in "
                "the deployment secrets (`openssl rand -base64 48`) and restart. "
                "For local development set APP_ENV=development instead."
            )
    if not settings.app_admin_password:
        logger.warning("APP_ADMIN_PASSWORD is not set — legacy admin-password login is disabled (fail-closed).")
    if not settings.teable_webhook_secret:
        if settings.webhook_allow_unsigned:
            logger.warning(
                "SECURITY: TEABLE_WEBHOOK_SECRET is not set and WEBHOOK_ALLOW_UNSIGNED=true — "
                "/api/webhooks/teable accepts UNAUTHENTICATED writes into the PG mirrors. "
                "This is intended for local development only. Set the secret in production."
            )
        else:
            logger.warning(
                "TEABLE_WEBHOOK_SECRET is not set — /api/webhooks/teable is FAILING CLOSED "
                "(instant webhook sync disabled). The 30 s incremental + 5 min full sync keep "
                "the mirror fresh. Set the secret and add the same X-Webhook-Secret header in "
                "every Teable Automation to re-enable instant sync."
            )

    # ── Critical env-var validation ───────────────────────────────────────────
    missing_critical = []
    if not settings.teable_api_token:
        missing_critical.append("TEABLE_API_TOKEN")
    if not settings.app_password:
        missing_critical.append("APP_PASSWORD")
    if missing_critical:
        logger.error(
            "STARTUP: Missing critical env vars: %s — core features will fail at runtime. "
            "Set these in HF Space secrets or your .env file.",
            ", ".join(missing_critical),
        )

    # Shared pooled HTTP client — keeps Teable/upstream connections alive so
    # requests stop paying a TCP + TLS handshake each.
    from .utils.http import init_http, close_http
    await init_http()

    await postgres.init_pool()
    # Retry once after 5 s — Aiven / cold-start connections occasionally
    # time out on the first attempt but succeed immediately on the second.
    if postgres.get_pool() is None and settings.postgres_url:
        logger.warning("PG init failed on first attempt — retrying in 5 s …")
        await asyncio.sleep(5)
        await postgres.init_pool()
        if postgres.get_pool() is None:
            logger.error("PG init failed on retry too — admin features unavailable. Error: %s", postgres.get_init_error())
        else:
            logger.info("PG connected on retry")

    if settings.valkey_url:
        await vk.init_client(settings.valkey_url)
        # Bans issued before the last restart come back into memory here,
        # once; the per-request check never leaves the process.
        try:
            _restored = await scanner_trap.load_bans_from_valkey()
            if _restored:
                logger.info("scanner trap: %d ban(s) restored from Valkey", _restored)
        except Exception as exc:
            logger.debug("scanner trap: ban restore skipped (%s)", exc)

    # Keep every pooled connection warm. Without this, asyncpg let idle
    # connections expire and the next request paid a full TLS + SCRAM
    # handshake to a database ~210 ms away — about a second — before its
    # query ran. That was the p90 of nearly every endpoint in the audit log.
    postgres.start_keepalive()

    # ── Async audit log queue ────────────────────────────────────────────
    # Must be started before any requests arrive so middleware can enqueue.
    init_audit_queue()
    _audit_task = asyncio.create_task(audit_worker(), name="audit-worker")
    logger.info("Async audit log worker started")

    # ── Teable → PG background sync ──────────────────────────────────────
    if postgres.get_pool() and (settings.teable_api_token or settings.teable_web_api_token):
        _sync_task = asyncio.create_task(sync_loop(), name="teable-sync")
        logger.info("Background Teable sync task started")
        _aging_refresh_task = asyncio.create_task(invoice_aging_refresh_loop(), name="invoice-aging-refresh")
        logger.info("Background invoice aging refresh task started")
        _duration_refresh_task = asyncio.create_task(project_duration_refresh_loop(), name="project-duration-refresh")
        logger.info("Background project duration refresh task started")

    # ── Background embedding task (pgvector RAG) ─────────────────────────────
    # Started whatever the key situation: each pass checks that OpenRouter is
    # ready (Admin → AI gateway, or OPENROUTER_API_KEY), so a key saved after
    # startup is picked up within one interval. Not started at all without
    # pgvector: a loop that ended at once would read as a dead task to the
    # alert monitor.
    if postgres.get_pool():
        from .services.embeddings import embed_all_records_bg, is_pgvector_available
        if not await is_pgvector_available():
            logger.info("pgvector not available — embedding loop skipped")
        else:
            async def _embed_loop():
                logger.info("Starting background embedding task")
                while True:
                    try:
                        await embed_all_records_bg()
                    except Exception as exc:
                        logger.warning("embed_all_records_bg error: %s", exc)
                    await asyncio.sleep(600)   # re-embed new/changed records every 10 min
            _embed_task = asyncio.create_task(_embed_loop(), name="embedding-bg")
            logger.info("Background embedding task started")

    # ── Pages: move inline base64 images saved before this build into assets
    if postgres.get_pool() and settings.hf_token and settings.hf_dataset_repo:
        from .utils.tasks import spawn as _spawn
        _spawn(pages_router.sweep_inline_images_once(), name="pages-inline-sweep")

    # ── Sign-in key generation (Admin → Sign out everyone) ───────────────
    if postgres.get_pool():
        from .services import security_state as _security_state
        await _security_state.load_epoch()
        from .utils.tasks import spawn as _spawn_sec
        _spawn_sec(_security_state.refresh_loop(), name="security-state")

    # ── Daily database backup to the private HF dataset ──────────────────
    from .services import db_backup as _db_backup
    if _db_backup.configured():
        from .utils.tasks import spawn as _spawn_backup
        _spawn_backup(_db_backup.backup_loop(), name="db-backup")
        logger.info("Daily database backup loop started")

    # ── Alerting ─────────────────────────────────────────────────────────
    # Started unconditionally: the monitor decides for itself whether it has
    # anywhere to send to, and exits with one log line if not. It reads the
    # task handles through a provider so alerts.py never imports main.
    alerts.register_tasks(lambda: {
        "sync":      _sync_task,
        "aging":     _aging_refresh_task,
        "duration":  _duration_refresh_task,
        "embedding": _embed_task,
    })
    _alert_task = asyncio.create_task(alerts.alert_monitor_loop(), name="alert-monitor")

    yield

    # ── Graceful shutdown ─────────────────────────────────────────────────
    # 1. Flush the audit queue before cancelling the worker so no events are lost.
    from .db.audit import _audit_queue as _aq
    if _aq is not None:
        try:
            await asyncio.wait_for(_aq.join(), timeout=5.0)
        except asyncio.TimeoutError:
            logger.warning("Audit queue did not drain within 5 s — some events may be lost")

    # 2. Live document rooms write their last edits while the pool is open.
    try:
        from .services import collab as _collab
        await _collab.shutdown()
    except Exception as exc:
        logger.warning("Live editing rooms did not save cleanly at shutdown: %s", exc)

    for task in (_sync_task, _audit_task, _aging_refresh_task, _embed_task, _duration_refresh_task, _alert_task):
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    await postgres.stop_keepalive()
    await postgres.close_pool()
    await vk.close_client()
    await close_http()
    logger.info("FinTrack API shutting down — cache stats: %s", cache.stats())


def _docs_urls() -> dict:
    """The interactive docs and the OpenAPI schema map every route, admin ones
    included, for anyone who asks, so they are served on a developer's machine
    (APP_ENV=development) and nowhere else."""
    dev = is_dev_env()
    return {
        "docs_url":    "/docs" if dev else None,
        "redoc_url":   "/redoc" if dev else None,
        "openapi_url": "/openapi.json" if dev else None,
    }


app = FastAPI(
    title="FinTrack API",
    description="AI-powered project finance tracker backed by Teable",
    version=settings.app_version,
    lifespan=lifespan,
    **_docs_urls(),
)

# Refuse an oversized multipart upload before its body is spooled. Added before
# every other middleware, so it sits innermost: inside CORS, so its 413 still
# carries the CORS headers, and inside the request-ID middleware.
app.add_middleware(UploadSizeLimitMiddleware)

# Localhost origins allowed when FRONTEND_URL is not configured (dev default).
_DEV_CORS_ORIGINS = [
    "http://localhost:5173", "http://127.0.0.1:5173",  # Vite dev server
    "http://localhost:3000", "http://127.0.0.1:3000",  # common alt dev port
    "http://localhost:4173", "http://127.0.0.1:4173",  # vite preview
]


def _cors_origins() -> list[str]:
    """
    Restrict CORS to the configured frontend origin(s). FRONTEND_URL may be a
    comma-separated list. If FRONTEND_URL is explicitly set, only those exact
    origins are allowed.

    Fail-closed default: when FRONTEND_URL is unset/"*" we restrict to localhost
    dev origins rather than "*". Set CORS_ALLOW_ALL=true to opt back into "*"
    (e.g. a throwaway environment). Production must set FRONTEND_URL.
    """
    raw = (settings.frontend_url or "").strip()
    if raw and raw != "*":
        origins = [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]
        logger.info("CORS: restricting to %s", origins)
        return origins
    if settings.cors_allow_all:
        logger.warning("CORS: CORS_ALLOW_ALL=true — allowing all origins (*). Do not use in production.")
        return ["*"]
    logger.warning(
        "CORS: FRONTEND_URL not set — defaulting to localhost dev origins only. "
        "Set FRONTEND_URL to your frontend origin in production (or CORS_ALLOW_ALL=true to allow all)."
    )
    return list(_DEV_CORS_ORIGINS)


def _is_event_stream(content_type: str) -> bool:
    return content_type.split(";", 1)[0].strip().lower() == "text/event-stream"


class _SSEPassthroughGZipResponder(GZipResponder):
    """GZipResponder that sends a text/event-stream response through untouched.

    Starlette 0.41's responder writes each streamed chunk into a GzipFile and
    never flushes it, so every SSE frame (AI chat, Pages generation, the status
    board's 'changed' events) was held back until the stream ended. Marking the
    response as already encoded takes the responder's own passthrough branch.
    """

    async def send_with_gzip(self, message: Message) -> None:
        if message["type"] == "http.response.start":
            if _is_event_stream(Headers(raw=message["headers"]).get("content-type", "")):
                self.initial_message = message
                self.content_encoding_set = True
                return
        await super().send_with_gzip(message)


class SSEAwareGZipMiddleware(GZipMiddleware):
    """GZipMiddleware that never compresses Server-Sent Events.

    A request that asks for an event stream (EventSource always sends
    `Accept: text/event-stream`) skips compression outright; any other request
    whose response turns out to be text/event-stream is passed through by the
    responder above, which covers the fetch()-based POST streams.
    """

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = Headers(scope=scope)
            if "gzip" in headers.get("Accept-Encoding", "") and "text/event-stream" not in headers.get("Accept", ""):
                responder = _SSEPassthroughGZipResponder(self.app, self.minimum_size, compresslevel=self.compresslevel)
                await responder(scope, receive, send)
                return
        await self.app(scope, receive, send)


# Compress responses. Every JSON body — the Dashboard's 400-invoice list, the
# project mirror, audit pages — went over the wire uncompressed; there is no
# proxy in front of the HF Space to do it. minimum_size keeps tiny responses
# (health checks, auth verify) uncompressed, where gzip costs more than it saves.
# Event streams are never compressed (see SSEAwareGZipMiddleware).
# compresslevel 5: level 9 (the default) spent ~400 ms of event-loop time on
# the 8 MB page list for a 0.80 MB body; level 5 takes ~80 ms for ~0.85 MB.
app.add_middleware(SSEAwareGZipMiddleware, minimum_size=1000, compresslevel=5)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_credentials=False,
    # PUT is used by PUT /api/pages/{id} and the permission-matrix toggles;
    # leaving it out made the browser's preflight fail for both.
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID", "X-Response-Time-Ms", "Content-Disposition", "ETag", "X-Has-More", "X-Next-Cursor"],
)

app.include_router(auth.router)
from .routers import api_keys as api_keys_router  # noqa: E402
app.include_router(api_keys_router.router)
app.include_router(projects.router)
app.include_router(invoices.router)
app.include_router(ai.router)
app.include_router(web_invoices.router)
app.include_router(web_projects_router)
app.include_router(web_resources_router)
app.include_router(webhooks.router)
app.include_router(admin.router)
app.include_router(ai_gateway_router.router)
app.include_router(insights_router.router)
app.include_router(status_router.router)
app.include_router(shared_views_router.router)
app.include_router(storage_router.router)
# Before the pages router: /api/pages/tree etc. would otherwise match /api/pages/{page_id}.
app.include_router(page_tree_router.router)
app.include_router(comments_router.router)
app.include_router(visitor_notes_router.router)
app.include_router(pages_router.router)
app.include_router(page_access_router.router)
app.include_router(artifacts_router.router)
app.include_router(artifact_data_router.router)
app.include_router(databases_router.router)
app.include_router(studio_router.router)
app.include_router(collab_router.router)


# ── Paths to skip audit (cheap probes — no value logging them) ──────────────
_SKIP_AUDIT_PATHS = {"/", "/health", "/health/live"}

# Query-string keys whose values must never be persisted to the audit log.
# Tokens (SSE EventSource passes ?token=), passwords, and reset tokens are all
# secrets that would otherwise sit in plaintext in audit_log / DB backups.
# "t" is the render token that unlocks a password-protected public page.
_SENSITIVE_QUERY_KEYS = {"token", "pw", "password", "secret", "reset_token", "api_key", "apikey", "t"}


def _redact_query(raw_query: str) -> str | None:
    """Return the query string with sensitive values masked, capped at 500 chars."""
    if not raw_query:
        return None
    try:
        from urllib.parse import parse_qsl, urlencode
        pairs = parse_qsl(raw_query, keep_blank_values=True)
        redacted = [
            (k, "[REDACTED]" if k.lower() in _SENSITIVE_QUERY_KEYS else v)
            for k, v in pairs
        ]
        out = urlencode(redacted)
    except Exception:
        out = raw_query
    return out[:500] or None


class _AccessLogQueryRedactor(logging.Filter):
    """Mask sensitive query values in uvicorn's access log lines.

    uvicorn logs `'%s - "%s %s HTTP/%s" %d'` with args
    (client_addr, method, full_path, http_version, status_code), and full_path
    carries the raw query string, so `?token=` (the status board's EventSource)
    landed in the HF run log that admins can read. The audit-log redaction
    above never covered this logger.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        # uvicorn.error logs WebSocket handshakes as '%s - "WebSocket %s" ...'
        # with the path and query as the second argument.
        if (isinstance(args, tuple) and len(args) >= 2 and isinstance(args[1], str)
                and isinstance(record.msg, str) and '"WebSocket %s"' in record.msg):
            path, sep, query = args[1].partition("?")
            if sep and query:
                record.args = (args[0], f"{path}?{_redact_query(query) or '[REDACTED]'}", *args[2:])
            return True
        if not (isinstance(args, tuple) and len(args) == 5 and isinstance(args[2], str)):
            return True
        path, sep, query = args[2].partition("?")
        if not sep or not query:
            return True
        try:
            from urllib.parse import parse_qsl
            keys = {k.lower() for k, _ in parse_qsl(query, keep_blank_values=True)}
        except Exception:
            keys = set()
        if keys & _SENSITIVE_QUERY_KEYS:
            redacted = _redact_query(query) or "[REDACTED]"
            record.args = (args[0], args[1], f"{path}?{redacted}", args[3], args[4])
        return True


_ACCESS_LOG_REDACTOR = _AccessLogQueryRedactor()


def _install_access_log_redaction() -> None:
    """Attach the redactor to uvicorn's access logger (idempotent)."""
    for name in ("uvicorn.access", "uvicorn.error"):
        access_logger = logging.getLogger(name)
        if _ACCESS_LOG_REDACTOR not in access_logger.filters:
            access_logger.addFilter(_ACCESS_LOG_REDACTOR)


# Installed at import (uvicorn has already configured its loggers by the time it
# imports the app) and again at startup, in case logging was reconfigured.
_install_access_log_redaction()


# ── Request ID + audit middleware ────────────────────────────────────────────
@app.middleware("http")
async def request_middleware(request: Request, call_next):
    req_id = request.headers.get("X-Request-ID") or uuid.uuid4().hex[:12]
    request.state.request_id = req_id
    # Pre-initialise so the audit task always has something to read
    request.state.role        = None
    request.state.token_hint  = None

    started = time.time()
    try:
        # Scanner trap, before routing. Substitutes the response rather than
        # returning early so everything below — timing headers, the audit
        # enqueue, the 5xx counter — still runs for these requests.
        _trap_hit = None
        if settings.scanner_trap_enabled:
            _ip = client_ip(request)
            _path = request.url.path
            if scanner_trap.is_banned(_ip):
                scanner_trap.note_blocked()
                _trap_hit = JSONResponse({"detail": "Forbidden"}, status_code=403)
            elif scanner_trap.is_probe(_path):
                await scanner_trap.record_probe(_ip)
                _trap_hit = JSONResponse({"detail": "Not Found"}, status_code=404)
        response = _trap_hit if _trap_hit is not None else await call_next(request)
    except Exception:
        logger.exception("[%s] %s %s — unhandled exception",
                         req_id, request.method, request.url.path)
        # This path never reaches the status check below — the exception is
        # re-raised and FastAPI builds the 500 outside this middleware — so
        # count it here or the error-rate alert misses every crash.
        alerts.record_server_error()
        raise

    duration_ms = int((time.time() - started) * 1000)
    if response.status_code >= 500:
        alerts.record_server_error()
    response.headers["X-Request-ID"]        = req_id
    response.headers["X-Response-Time-Ms"]  = str(duration_ms)

    path = request.url.path
    if path not in _SKIP_AUDIT_PATHS:
        logger.info("[%s] %s %s %s -> %d (%dms)",
                    req_id,
                    getattr(request.state, "role", None) or "anon",
                    request.method, path,
                    response.status_code, duration_ms)

        # role and token_hint are set by require_auth in deps.py *before*
        # the route handler returns, so they're available here.
        role       = getattr(request.state, "role",       None)
        token_hint = getattr(request.state, "token_hint", None)
        ip         = client_ip(request)

        # Non-blocking enqueue — audit_worker batches + inserts asynchronously.
        # enqueue_audit() is synchronous (just queue.put_nowait) so no await needed.
        auth_extra = {
            "auth_user_id":    getattr(request.state, "auth_user_id",    None),
            "auth_user_email": getattr(request.state, "auth_user_email", None),
            "auth_user_name":  getattr(request.state, "auth_user_name",  None),
            "auth_role":       getattr(request.state, "auth_role",       None),
            "auth_session_id": getattr(request.state, "auth_session_id", None),
            "is_email_auth":   bool(getattr(request.state, "is_email_auth", False)),
        }
        enqueue_audit(
            role=role,
            token_hint=token_hint,
            method=request.method,
            path=path,
            status=response.status_code,
            duration_ms=duration_ms,
            request_id=req_id,
            ip=ip,
            user_agent=request.headers.get("user-agent", ""),
            referer=(request.headers.get("referer") or request.headers.get("origin") or "")[:500] or None,
            body_size=int(request.headers.get("content-length") or 0) or None,
            query_params=_redact_query(str(request.url.query)),
            resp_size=int(response.headers.get("content-length") or 0) or None,
            client_hint=request.headers.get("x-client-hint", ""),
            extra={k: v for k, v in auth_extra.items() if v not in (None, "")},
        )

        # Keep login_sessions.last_seen_at fresh (rate-limited in touch_session)
        if token_hint:
            from .utils.tasks import spawn
            spawn(touch_session(token_hint), name="touch-session")

    return response


# ── Health endpoints ─────────────────────────────────────────────────────────
@app.get("/", tags=["health"])
async def root():
    return {"status": "ok", "service": "fintrack-api", "version": app.version}


@app.get("/health/live", tags=["health"])
async def liveness():
    return {"status": "alive"}


async def _health_detail(request: Request, detail: bool = False) -> bool:
    """?detail=1 adds the internals to /health, for an admin only.

    The anonymous answer stays small: the detail carries raw driver errors
    (which can name the database host and user), the last sync error, pool
    stats, alert and scanner state, migration state and feature flags.
    """
    if not detail:
        return False
    token = _get_token(request.headers.get("authorization"), request.query_params.get("token"))
    await require_admin(request, await require_auth(request, token))
    return True


@app.get("/health", tags=["health"])
async def health(detail: bool = Depends(_health_detail)):
    pg_ok = postgres.get_pool() is not None
    vk_ok = vk.get_client() is not None
    pg_err = get_init_error()

    # Round-trip times to the two stores, measured here so the number that
    # explains most of this app's latency is visible without a profiler. The
    # probes run concurrently; /health costs one round trip, not three.
    async def _pg_rtt() -> int:
        t0 = time.perf_counter()
        await asyncio.wait_for(postgres.get_pool().fetchval("SELECT 1"), timeout=5.0)  # type: ignore[union-attr]
        return int((time.perf_counter() - t0) * 1000)

    async def _vk_rtt() -> int:
        t0 = time.perf_counter()
        await asyncio.wait_for(vk.get_client().ping(), timeout=5.0)  # type: ignore[union-attr]
        return int((time.perf_counter() - t0) * 1000)

    async def _last_sync():
        row = await postgres.get_pool().fetchrow(  # type: ignore[union-attr]
            """
            SELECT source, synced_at, total, created, updated, unchanged, duration_ms, error
            FROM sync_log
            ORDER BY synced_at DESC
            LIMIT 1
            """
        )
        if not row:
            return None
        meta = dict(row)
        if hasattr(meta.get("synced_at"), "isoformat"):
            meta["synced_at"] = meta["synced_at"].isoformat()
        return meta

    async def _none():
        return None

    pg_rtt, vk_rtt, sync_meta = await asyncio.gather(
        _pg_rtt() if pg_ok else _none(),
        _vk_rtt() if vk_ok else _none(),
        _last_sync() if pg_ok and detail else _none(),
        return_exceptions=True,
    )
    pg_rtt_ms = pg_rtt if isinstance(pg_rtt, int) else None
    vk_rtt_ms = vk_rtt if isinstance(vk_rtt, int) else None
    summary = {
        "status":        "healthy",
        "version":       app.version,
        "postgres":      "connected" if pg_ok else "unavailable",
        "pg_rtt_ms":     pg_rtt_ms,
        "valkey":        "connected" if vk_ok else "unavailable",
        "valkey_rtt_ms": vk_rtt_ms,
    }
    if not detail:
        return summary

    if isinstance(sync_meta, BaseException):
        sync_meta = None
    from .services.embeddings import _pgvector_ok as _pgv
    from .services.ai_gateway import any_provider_ready
    return {
        **summary,
        "teable_configured": bool(settings.teable_api_token),
        "ai_configured":     await any_provider_ready(),
        "storage_configured": bool(settings.hf_token and settings.hf_dataset_repo),
        "postgres_error":    pg_err,
        "pool":              postgres.pool_stats(),
        "pgvector":          "available" if _pgv else ("unavailable" if _pgv is False else "unchecked"),
        "sync_running":      _sync_task is not None and not _sync_task.done(),
        "aging_running":     _aging_refresh_task is not None and not _aging_refresh_task.done(),
        "embed_running":     _embed_task is not None and not _embed_task.done(),
        "duration_running":  _duration_refresh_task is not None and not _duration_refresh_task.done(),
        "alerting":          alerts.state(),
        "scanner_trap":      scanner_trap.state(),
        "migrations":        migrate.state(),
        "langsmith_tracing": settings.langchain_tracing_v2 and bool(settings.langchain_api_key),
        "last_sync":         sync_meta,
        "cache":             cache.stats(),
        "timestamp":         time.time(),
    }


# The old unauthenticated GET /api/smtp-test (admin password in ?pw=) is gone:
# it was an unthrottled password oracle. Admins test email delivery through
# POST /api/admin/auth/email/test, which uses the normal token.


@app.post("/api/admin/alerts/test", tags=["health"])
async def alerts_test(_: str = Depends(require_admin)):
    """Send a real test alert through every configured channel.

    Alerting you cannot verify is not alerting: set ALERT_WEBHOOK_URL and/or
    ALERT_EMAIL_TO, call this, and confirm the message arrived.
    """
    result = await alerts.send_test_alert()
    if not result["configured"]:
        result["hint"] = "Set ALERT_WEBHOOK_URL and/or ALERT_EMAIL_TO, then restart."
    return result


@app.post("/api/admin/watchdog", tags=["health"])
async def watchdog_restart(_: str = Depends(require_admin)):
    """Restart any dead background tasks (sync, aging). Safe to call anytime."""
    global _sync_task, _aging_refresh_task, _duration_refresh_task, _alert_task
    restarted = []
    if (_sync_task is None or _sync_task.done()) and (settings.teable_api_token or settings.teable_web_api_token):
        from .db.sync import sync_loop
        _sync_task = asyncio.create_task(sync_loop(), name="teable-sync")
        restarted.append("sync")
        logger.info("watchdog: sync task restarted")
    if _aging_refresh_task is None or _aging_refresh_task.done():
        from .services.invoice_aging import invoice_aging_refresh_loop
        _aging_refresh_task = asyncio.create_task(invoice_aging_refresh_loop(), name="invoice-aging-refresh")
        restarted.append("aging")
        logger.info("watchdog: aging task restarted")
    if (_duration_refresh_task is None or _duration_refresh_task.done()) and postgres.get_pool():
        _duration_refresh_task = asyncio.create_task(project_duration_refresh_loop(), name="project-duration-refresh")
        restarted.append("duration")
        logger.info("watchdog: duration task restarted")
    if _alert_task is None or _alert_task.done():
        _alert_task = asyncio.create_task(alerts.alert_monitor_loop(), name="alert-monitor")
        restarted.append("alerts")
        logger.info("watchdog: alert monitor restarted")
    return {
        "status": "ok",
        "restarted": restarted,
        "duration_running": _duration_refresh_task is not None and not _duration_refresh_task.done(),
        "alert_running": _alert_task is not None and not _alert_task.done(),
        "sync_running": _sync_task is not None and not _sync_task.done(),
        "aging_running": _aging_refresh_task is not None and not _aging_refresh_task.done(),
    }


@app.post("/api/admin/pg-reconnect", tags=["health"])
async def pg_reconnect(_: str = Depends(require_admin)):
    """Force a PostgreSQL reconnection attempt (useful after transient failures)."""
    if postgres.get_pool() is not None:
        return {"status": "already_connected"}
    await postgres.init_pool()
    pool = postgres.get_pool()
    if pool:
        # Start sync task if it isn't running
        global _sync_task, _aging_refresh_task
        if (_sync_task is None or _sync_task.done()) and (settings.teable_api_token or settings.teable_web_api_token):
            from .db.sync import sync_loop
            _sync_task = asyncio.create_task(sync_loop(), name="teable-sync")
            logger.info("Background sync task restarted after PG reconnect")
        if _aging_refresh_task is None or _aging_refresh_task.done():
            from .services.invoice_aging import invoice_aging_refresh_loop
            _aging_refresh_task = asyncio.create_task(invoice_aging_refresh_loop(), name="invoice-aging-refresh")
            logger.info("Background aging refresh task restarted after PG reconnect")
        return {"status": "connected"}
    return JSONResponse(
        status_code=503,
        content={"status": "failed", "error": get_init_error()},
    )


# ── Unified error envelope ───────────────────────────────────────────────────
@app.exception_handler(HTTPException)
async def http_exception_handler(request: Request, exc: HTTPException):
    detail = exc.detail
    error = {
        "code":       exc.status_code,
        "type":       "HTTPException",
        "message":    str(detail) if detail else "Request failed",
        "request_id": getattr(request.state, "request_id", None),
    }
    if isinstance(detail, dict):
        # Structured details (e.g. a save conflict) travel as JSON so the
        # client can read the code and the current record.
        error["message"] = str(detail.get("message") or detail.get("code") or "Request failed")
        error["detail"] = jsonable_encoder(detail)
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": error},
        headers=getattr(exc, "headers", None),
    )


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    req_id = getattr(request.state, "request_id", None)
    logger.exception("[%s] Unhandled exception in %s %s",
                     req_id, request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={
            "error": {
                "code":       500,
                "type":       type(exc).__name__,
                "message":    str(exc) or "Internal server error",
                "request_id": req_id,
            }
        },
    )
