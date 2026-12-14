"""Personal API keys: Profile → API keys (see the note below)."""
from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from ..db.postgres import get_pool
from ..utils.client_ip import client_ip
from .auth import make_token
from .deps import require_auth

router = APIRouter(prefix="/api/auth", tags=["auth"])
# ── Personal API keys ────────────────────────────────────────────────────────

# A key is a long-lived sign-in session of its own (an auth_sessions row with
# login_method "api_key"), so every check that applies to a sign-in applies
# to it: the owner's role and permissions, revocation, Admin's session list
# and "sign out everyone". It is shown once and stored only as its hint.

class ApiKeyCreate(BaseModel):
    name: str
    days: int = 90


def _api_key_owner(request: Request) -> str:
    user_id = getattr(request.state, "auth_user_id", None)
    if not user_id:
        raise HTTPException(status_code=403, detail="Sign in with your email account to manage API keys")
    return str(user_id)


@router.get("/api-keys")
async def list_api_keys(request: Request, role: str = Depends(require_auth)):
    user_id = _api_key_owner(request)
    pool = get_pool()
    rows = await pool.fetch(
        "SELECT id, metadata, created_at, expires_at, last_seen_at FROM auth_sessions "
        "WHERE user_id = $1::uuid AND revoked_at IS NULL AND expires_at > NOW() "
        "AND metadata->>'login_method' = 'api_key' ORDER BY created_at DESC",
        user_id,
    ) if pool else []
    out = []
    for r in rows:
        meta = r["metadata"] if isinstance(r["metadata"], dict) else json.loads(r["metadata"] or "{}")
        out.append({"id": str(r["id"]), "name": meta.get("api_key_name") or "API key",
                    "created_at": r["created_at"].isoformat() if r["created_at"] else None,
                    "expires_at": r["expires_at"].isoformat() if r["expires_at"] else None,
                    "last_used_at": r["last_seen_at"].isoformat() if r.get("last_seen_at") else None})
    return {"keys": out}


@router.post("/api-keys")
async def create_api_key(body: ApiKeyCreate, request: Request, role: str = Depends(require_auth)):
    user_id = _api_key_owner(request)
    if getattr(request.state, "auth_login_method", "") == "api_key":
        raise HTTPException(status_code=403, detail="An API key cannot create other keys")
    name = (body.name or "").strip()[:80]
    if not name:
        raise HTTPException(status_code=422, detail="Give the key a name, such as what will use it")
    days = max(1, min(int(body.days or 90), 365))
    pool = get_pool()
    if not pool:
        raise HTTPException(status_code=503, detail="PostgreSQL is required")
    async with pool.acquire() as conn:
        live = await conn.fetchval(
            "SELECT COUNT(*) FROM auth_sessions WHERE user_id = $1::uuid AND revoked_at IS NULL "
            "AND expires_at > NOW() AND metadata->>'login_method' = 'api_key'", user_id)
        if int(live or 0) >= 10:
            raise HTTPException(status_code=409, detail="You have 10 API keys already; revoke one first")
        from ..services.auth_master import _primary_role, _legacy_role_for
        auth_role = await _primary_role(user_id)
        token = make_token(role=_legacy_role_for(auth_role), ttl=days * 86400, session_bound=True)
        key_id = await conn.fetchval(
            "INSERT INTO auth_sessions (user_id, token_hint, expires_at, ip, user_agent, device_label, metadata) "
            "VALUES ($1::uuid, $2, NOW() + make_interval(days => $3), $4, $5, $6, $7::jsonb) RETURNING id",
            user_id, token[:16], days, client_ip(request), "FinTrack API key", f"API key: {name}"[:120],
            json.dumps({"auth_role": auth_role, "login_method": "api_key", "api_key_name": name}),
        )
    return {"id": str(key_id), "name": name, "key": token, "expires_in_days": days,
            "note": "Copy this key now: it is not shown again."}


@router.delete("/api-keys/{key_id}")
async def revoke_api_key(key_id: str, request: Request, role: str = Depends(require_auth)):
    user_id = _api_key_owner(request)
    import uuid as _uuid
    try:
        kid = str(_uuid.UUID(key_id))
    except ValueError:
        raise HTTPException(status_code=404, detail="API key not found")
    pool = get_pool()
    status = await pool.execute(
        "UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1::uuid AND user_id = $2::uuid "
        "AND revoked_at IS NULL AND metadata->>'login_method' = 'api_key'", kid, user_id)
    if str(status).endswith(" 0"):
        raise HTTPException(status_code=404, detail="API key not found")
    return {"ok": True}
