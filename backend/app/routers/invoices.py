"""
Invoice Tracking router — /api/invoices
GET endpoints: require any valid token (editor or viewer).
POST / PATCH / DELETE: require editor token — viewers get 403.
"""
from fastapi import APIRouter, Body, Depends, HTTPException, Query, UploadFile, File, Request
from fastapi.responses import StreamingResponse
from typing import Optional, Iterable
from pydantic import BaseModel
import csv
import httpx
import io
import math
import logging
import re
from datetime import date as _date, datetime, timezone
from ..db import postgres as _pg
from ..models import InvoiceFieldsBase
from ..services import invoice_query as iq
from ..services.invoice import InvoiceService, PicklistError
from ..services.invoice_query import InvoiceQuery, QueryError, build_query
from ..services.shared_views import _js_string
from ..utils.csv_safe import csv_safe_cell
from ..utils.fast_json import json_response
from ..services.openrouter import parse_invoice_document
from ..db.attribution import record_user_attribution
from ..db.valkey import rate_check
from ..utils.ownership import is_record_owner
from ..utils.teable_errors import translate_teable_error
from ..utils.uploads import read_upload, upload_limit
from ..utils.client_ip import client_ip
from .deps import require_auth, owner_scope_email, require_permission, get_effective_permissions
from .ai import _ai_quota

logger = logging.getLogger("fintrack.invoices")

router = APIRouter(prefix="/api/invoices", tags=["invoices"])


async def _check_mutation_rate(request: Request) -> None:
    """60 invoice mutations / min / IP — prevents bulk-scripted abuse."""
    allowed, _ = await rate_check(client_ip(request) or "unknown", limit=60, window_sec=60, bucket="invoice_mutate")
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Too many invoice mutations — limited to 60/min. Try again shortly.",
            headers={"Retry-After": "60"},
        )


async def _check_picklists(fields: dict) -> None:
    check = getattr(InvoiceService(), "check_picklists", None)
    if check is None:
        return
    try:
        await check(fields)
    except PicklistError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


def _validate_amounts(fields: dict) -> None:
    """Reject negative or zero amounts — a real invoice always has a positive value."""
    for key in ("Amount Raised", "Amount with Tax", "Amount Received"):
        val = fields.get(key)
        if val is None:
            continue
        try:
            n = float(val)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail=f"{key} must be a number")
        if key in ("Amount Raised", "Amount with Tax") and n <= 0:
            raise HTTPException(status_code=400, detail=f"{key} must be greater than zero")
        if key == "Amount Received" and n < 0:
            raise HTTPException(status_code=400, detail="Amount Received cannot be negative")

    # Cleared Date must not be before Raised Date
    rd = fields.get("Raised Date")
    cd = fields.get("Cleared Date")
    if rd and cd:
        from datetime import date as _date
        try:
            if _date.fromisoformat(cd[:10]) < _date.fromisoformat(rd[:10]):
                raise HTTPException(status_code=400, detail="Cleared Date cannot be before Raised Date")
        except (ValueError, TypeError):
            pass


def _validate_paid_invoice(fields: dict) -> None:
    has_payment_fields = (
        fields.get("Payment Status") == "Paid"
        or fields.get("Amount Received") not in (None, "", 0, 0.0)
        or bool(fields.get("Cleared Date"))
    )
    if not has_payment_fields:
        return
    if fields.get("Payment Status") != "Paid":
        raise HTTPException(status_code=400, detail="Payment Status must be Paid when recording received amount or cleared date")
    if fields.get("Amount Received") in (None, "", 0, 0.0):
        raise HTTPException(status_code=400, detail="Amount Received is required when Payment Status is Paid")
    if not fields.get("Cleared Date"):
        raise HTTPException(status_code=400, detail="Cleared Date is required when Payment Status is Paid")


# ── Pydantic models ──────────────────────────────────────────────────────────

# Attachment cells clear with null rather than an empty array.
_ATTACHMENT_FIELDS = frozenset({"Reference", "Invoice PDF"})

# Teable field name -> model attribute, so to_teable_fields can consult
# model_fields_set for the attribute backing each Teable column.
_INVOICE_ATTR_BY_TEABLE_NAME = {
    "Invoice Number":  "invoice_number",
    "Project":         "project",
    "Client Name":     "client_name",
    "Category":        "category",
    "Description":     "description",
    "Milestone":       "milestone",
    "Raised By":       "raised_by",
    "Raised Date":     "raised_date",
    "Cleared Date":    "cleared_date",
    "Amount Raised":   "amount_raised",
    "Amount with Tax": "amount_with_tax",
    "Amount Received": "amount_received",
    "Payment Status":  "payment_status",
    "Remark":          "remark",
    "Next followup":   "next_followup",
    "Reference":       "reference",
    "Invoice PDF":     "invoice_pdf",
}


class InvoiceFields(InvoiceFieldsBase):
    """Fields that callers can set. Read-only computed fields are ignored."""
    client_name:      Optional[str]   = None   # single-select: Birla Open Minds / Maitrimetal / Innovine

    def to_teable_fields(self, include_null_fields: Iterable[str] | None = None) -> dict:
        m = {
            "Invoice Number":  self.invoice_number,
            "Project":         self.project,
            "Client Name":     self.client_name,
            "Category":        self.category,
            "Description":     self.description,
            "Milestone":       self.milestone,
            "Raised By":       self.raised_by,
            "Raised Date":     self.raised_date,
            "Cleared Date":    self.cleared_date,
            "Amount Raised":   self.amount_raised,
            "Amount with Tax": self.amount_with_tax,
            "Amount Received": self.amount_received,
            "Payment Status":  self.payment_status,
            "Remark":          self.remark,
            "Next followup":   self.next_followup,
            "Reference":       self.reference,
            "Invoice PDF":     self.invoice_pdf,
        }
        allow_null = set(include_null_fields or [])
        # Which keys the caller actually sent, so "absent" and "explicitly
        # cleared" stay distinguishable — every field defaults to None, so
        # without this an update could blank a field nobody touched.
        provided = self.model_fields_set

        out: dict = {}
        for key, value in m.items():
            attr = _INVOICE_ATTR_BY_TEABLE_NAME[key]

            if key in _ATTACHMENT_FIELDS:
                if value:
                    out[key] = value
                elif isinstance(value, list) and attr in provided:
                    # An explicit [] means "remove the last file". Teable clears
                    # an attachment cell with null, not with an empty array, so
                    # translate rather than drop it — dropping is what made
                    # removing the final attachment silently no-op.
                    out[key] = None
                continue

            if value is not None and value != "" and value != []:
                out[key] = value
            elif key in allow_null and attr in provided:
                out[key] = None
        return out


# ── Routes ───────────────────────────────────────────────────────────────────

def _raise_translated_teable_error(e: RuntimeError, context: str) -> None:
    """Turn a service-wrapped Teable rejection into the 4xx it should have been.

    InvoiceService raises RuntimeError(...) from httpx.HTTPStatusError, so the
    original response survives on e.__cause__. Status and message are derived
    exactly as the routes' httpx.HTTPError branch does, so the two paths cannot
    drift. A RuntimeError with no Teable cause is a genuine internal error and
    stays a 500.
    """
    cause = e.__cause__
    if isinstance(cause, httpx.HTTPStatusError) and cause.response is not None:
        try:
            error_data: str | dict = cause.response.json()
        except Exception:
            error_data = cause.response.text or str(e)
        raise HTTPException(
            status_code=cause.response.status_code,
            detail=translate_teable_error(error_data, context),
        ) from e
    raise HTTPException(status_code=500, detail=str(e)) from e


@router.get("/summary")
async def invoice_summary(
    request: Request,
    _role: str = Depends(require_auth),
    _perm: str = Depends(require_permission("module.invoices.view")),
):
    svc = InvoiceService()
    scoped_email = owner_scope_email(request)
    try:
        summary = await svc.get_summary(raised_by=scoped_email)
        if summary is not None:
            return summary
    except Exception as exc:
        logger.warning("invoice summary via Teable failed, falling back to PG mirror: %s", exc)
    # Teable unreachable (or empty) — serve from the PG mirror, scoped to the
    # same owner so non-privileged users never see org-wide totals.
    summary = await svc.get_summary_from_pg(raised_by=scoped_email)
    if summary is None:
        raise HTTPException(status_code=503, detail="Invoice summary is temporarily unavailable")
    return summary


@router.get("/picklists")
async def get_invoice_picklists(request: Request, _role: str = Depends(require_auth)):
    """Return single-select options (Project, Client Name, Category, etc.) from Teable schema."""
    await _require_invoice_write(request, _role, "module.invoices.view")
    try:
        return await InvoiceService().get_picklists()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("")
async def list_invoices(
    request: Request,
    status:   Optional[str] = Query(None),
    project:  Optional[str] = Query(None),
    limit:    int           = Query(200, ge=1, le=1000),
    skip:     int           = Query(0,   ge=0),
    order_by: str           = Query("Raised Date"),
    order:    str           = Query("desc"),
    _role:    str           = Depends(require_auth),
    _perm:    str           = Depends(require_permission("module.invoices.view")),
):
    try:
        svc = InvoiceService()
        scoped_email = owner_scope_email(request)
        result = await svc.list_invoices(
            status=status, project=project, raised_by=scoped_email,
            limit=limit, skip=skip,
            order_by=order_by, order=order,
        )
        if result is None:
            result = await svc.list_invoices_from_pg(
                status=status, project=project, raised_by=scoped_email,
                limit=limit, skip=skip,
                order_by=order_by, order=order,
            )
            if result is not None:
                result["_stale"] = True  # flag: served from PG mirror, Teable unreachable
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── Server-side list: search, filters, sort, paging, totals ──────────────────

def _given(value):
    """A parameter's value when the function is called directly (tests, other
    routers) rather than by FastAPI, which leaves Query() markers behind."""
    return None if hasattr(value, "default") and not isinstance(value, (str, int, float, bool)) else value


def _scope_params(
    q:            Optional[str] = Query(None, max_length=200),
    status:       Optional[str] = Query(None, max_length=255),
    project:      Optional[str] = Query(None, max_length=255),
    client:       Optional[str] = Query(None, max_length=255),
    category:     Optional[str] = Query(None, max_length=255),
    raised_by:    Optional[str] = Query(None, max_length=255),
    billing:      Optional[str] = Query(None, max_length=20),
    month:        Optional[str] = Query(None, max_length=7),
    aging:        Optional[str] = Query(None, max_length=10),
    date_field:   Optional[str] = Query(None, max_length=30),
    date_from:    Optional[str] = Query(None, max_length=10),
    date_to:      Optional[str] = Query(None, max_length=10),
    overdue:      bool          = Query(False),
    has_docs:     bool          = Query(False),
    followup_due: bool          = Query(False),
    conditions:   Optional[str] = Query(None, max_length=8000),
    sort:         Optional[str] = Query(None, max_length=60),
    order:        Optional[str] = Query(None, max_length=4),
    tz:           int           = Query(0, ge=-900, le=900),
    tax_scope:    Optional[str] = Query(None, max_length=10),
    tax_client:   Optional[str] = Query(None, max_length=255),
    period:       Optional[str] = Query(None, max_length=12),
) -> InvoiceQuery:
    """The filters every invoice-list read takes, validated (400 on anything unknown).

    `tax_scope` (tax | open | all), `tax_client` and `period` (fy-2025,
    cy-2026, h1-2026, q3-2026, m-2026-10…) are the tax ledger's."""
    try:
        return build_query(
            q=q, status=status, project=project, client=client, category=category, raised_by=raised_by,
            billing=billing, month=month, aging=aging, date_field=date_field, date_from=date_from,
            date_to=date_to, overdue=overdue, has_docs=has_docs, followup_due=followup_due,
            conditions=conditions, sort=sort, order=order, tz=tz,
            tax_scope=_given(tax_scope), tax_client=_given(tax_client), period=_given(period),
        )
    except QueryError as e:
        raise HTTPException(status_code=400, detail=str(e))


async def _all_from_teable(scoped_email: Optional[str]) -> list[dict]:
    try:
        return list(await InvoiceService().get_all_invoices(raised_by=scoped_email))
    except Exception as exc:
        logger.warning("invoice query: Teable fallback failed: %s", exc)
        raise HTTPException(status_code=503, detail="Invoices are temporarily unavailable")


async def answer_query(request: Request, qry: InvoiceQuery, *, src: "iq.Source", scoped_email: Optional[str],
                       load_all, limit: int, cursor: Optional[str], offset: int, aggregates: bool):
    """GET …/query for either invoice mirror: SQL first, `load_all()` through
    the same rules when the mirror cannot answer, an ETag either way."""
    try:
        cur = iq.decode_cursor(qry, cursor) if cursor else None
    except QueryError as e:
        raise HTTPException(status_code=400, detail=str(e))
    now = datetime.now(timezone.utc)
    result, source = None, "mirror"
    pool = _pg.get_pool()
    if pool is not None:
        try:
            result = await iq.query_mirror(pool, qry, scoped_email, limit=limit, cursor=cur, offset=offset,
                                           aggregates=aggregates, now=now, src=src)
        except Exception as exc:
            logger.warning("%s query via PG mirror failed, falling back to Teable: %s", src.name, exc)
    if result is None:
        source = "teable"
        result = iq.query_records(await load_all(), qry, scoped_email, limit=limit,
                                  cursor=cur, offset=offset, aggregates=aggregates, now=now, src=src)
    payload: dict = {
        "records": [iq.public_record(r) for r in result["records"]],
        "total": result["total"],
        "next_cursor": iq.encode_cursor(qry, *result["next"]) if result["next"] else None,
        "limit": limit,
        "sort": qry.sort,
        "order": qry.order,
        "filtered": qry.filtered,
        "source": source,
    }
    if aggregates:
        payload["aggregates"] = result["aggregates"]
        payload["workspace"] = result["workspace"]
    return json_response(request, payload)


@router.get("/query")
async def query_invoices(
    request:    Request,
    qry:        InvoiceQuery  = Depends(_scope_params),
    limit:      int           = Query(iq.DEFAULT_LIMIT, ge=1, le=iq.MAX_LIMIT),
    cursor:     Optional[str] = Query(None, max_length=2000),
    offset:     int           = Query(0, ge=0, le=1_000_000),
    aggregates: bool          = Query(True),
    _role:      str           = Depends(require_auth),
    _perm:      str           = Depends(require_permission("module.invoices.view")),
):
    """One page of invoices for the current search and filters, plus totals.

    `records` is the page (`limit`, default 50, at most 200) in `sort` /
    `order`; pass `next_cursor` back as `cursor` for the next one (or use
    `offset`). `total` counts every match. With `aggregates` (the default),
    `aggregates` holds the totals of the whole filtered scope — the KPI
    cards, project snapshot, aging bands, months and column totals — and
    `workspace` the same for everything the caller may see, with the filter
    options (`facets`) and the overdue list. With a `tax_scope`, both hold
    the tax ledger's figures instead (paid register, open invoices, months,
    clients): `aggregates` for the filtered scope, `workspace` for the
    period alone.

    Answered from invoices_mirror with indexed SQL; from Teable through the
    same rules when the mirror cannot answer. Carries an ETag: a poll with
    If-None-Match gets a bodiless 304 when nothing changed.
    """
    scoped_email = owner_scope_email(request)
    return await answer_query(request, qry, src=iq.INVOICES, scoped_email=scoped_email,
                              load_all=lambda: _all_from_teable(scoped_email), limit=limit, cursor=cursor,
                              offset=offset, aggregates=aggregates)


# Columns of the CSV export, as the page's export has always written them.
EXPORT_FIELDS = (
    "Invoice Number", "Raised Date", "Project", "Client", "Category", "Payment Status",
    "Raised By", "Milestone", "Currency", "Amount Raised", "Amount with Tax",
    "Amount Received", "Outstanding Amount", "Cleared Date", "Remark",
)
# The tax ledger's register, as TaxLedger.jsx's exportCSV wrote it.
TAX_EXPORT_FIELDS = (
    "Invoice No", "Date", "Project", "Client", "Taxable Value", "GST Amount", "GST %", "Gross",
    "TDS Amount", "TDS %", "Received", "Status",
)


def _export_cell(fields: dict, key: str) -> str:
    value = (fields.get("Client Name") or fields.get("Client")) if key == "Client" else fields.get(key)
    return _safe_cell(value)


def _safe_cell(value) -> str:
    if value is None or isinstance(value, (list, dict)):
        return ""
    # Text that a spreadsheet would run as a formula gets a leading quote;
    # numbers, negative ones included, stay numbers.
    value = csv_safe_cell(value)
    return value if isinstance(value, str) else _js_string(value)


def _pct_cell(value: float) -> str:
    """FMT_PCT(n).replace('%', ''): one decimal, as Math.round(n * 10) / 10."""
    return _js_string(math.floor(value * 10 + 0.5) / 10)


def _tax_row(record: dict) -> list[str]:
    f = record.get("fields") or {}
    p = iq.tax_parts(f)
    raised = f.get("Raised Date")
    return [
        _safe_cell(f.get("Invoice Number") or record.get("id")),
        _safe_cell(str(raised)[:10] if raised else ""),
        _safe_cell(f.get("Project") or ""),
        _safe_cell(f.get("Client Name") or f.get("Project") or ""),
        _safe_cell(p["base"]), _safe_cell(p["gst"]), _pct_cell(p["gst_pct"]), _safe_cell(p["gross"]),
        _safe_cell(p["tds"]), _pct_cell(p["tds_pct"]), _safe_cell(p["received"]), _safe_cell(p["status"]),
    ]


def _csv_lines(rows: list[list[str]]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="\n").writerows(rows)
    return buf.getvalue()


async def export_response(qry: InvoiceQuery, *, src: "iq.Source", scoped_email: Optional[str], load_all,
                          columns: Optional[str], prefix: str):
    """GET …/export for either invoice mirror: the whole filtered scope, streamed."""
    if columns not in (None, "", "invoices", "tax"):
        raise HTTPException(status_code=400, detail="columns must be invoices or tax")
    now = datetime.now(timezone.utc)
    pool = _pg.get_pool()
    batches = None
    if pool is not None:
        try:
            probe = await iq.query_mirror(pool, qry, scoped_email, limit=1, cursor=None, offset=0,
                                          aggregates=False, now=now, src=src)
            if probe is not None:
                batches = iq.iter_export(pool, qry, scoped_email, now, src)
        except Exception as exc:
            logger.warning("%s export via PG mirror failed, falling back to Teable: %s", src.name, exc)
    if batches is None:
        records = iq.query_records(await load_all(), qry, scoped_email, limit=10_000_000, cursor=None,
                                   offset=0, aggregates=False, now=now, src=src)["records"]

        async def _memory():
            for i in range(0, len(records), iq.EXPORT_BATCH):
                yield records[i:i + iq.EXPORT_BATCH]
        batches = _memory()

    tax = columns == "tax"

    async def body():
        yield _csv_lines([list(TAX_EXPORT_FIELDS if tax else EXPORT_FIELDS)])
        async for batch in batches:
            if tax:
                yield _csv_lines([_tax_row(r) for r in batch])
            else:
                yield _csv_lines([[_export_cell(r.get("fields") or {}, k) for k in EXPORT_FIELDS] for r in batch])

    name = f"{prefix}_{'filtered_' if qry.filtered else ''}{now.date().isoformat()}.csv"
    return StreamingResponse(body(), media_type="text/csv; charset=utf-8", headers={
        "Content-Disposition": f'attachment; filename="{name}"',
        "Cache-Control": "private, no-store",
    })


@router.get("/export")
async def export_invoices(
    request: Request,
    qry:     InvoiceQuery  = Depends(_scope_params),
    columns: Optional[str] = Query(None, max_length=10),
    _role:   str           = Depends(require_auth),
    _perm:   str           = Depends(require_permission("module.invoices.view")),
):
    """Every invoice in the current search and filters as CSV, in list order.

    Streams from the mirror a batch at a time, so the full filtered set is
    exported whatever the page has loaded. `columns=tax` writes the tax
    ledger's register (taxable value, GST, TDS…) instead."""
    scoped_email = owner_scope_email(request)
    columns = _given(columns)
    return await export_response(qry, src=iq.INVOICES, scoped_email=scoped_email,
                                 load_all=lambda: _all_from_teable(scoped_email), columns=columns,
                                 prefix="tax-ledger" if columns == "tax" else "invoices")


# ── Aging Buckets ─────────────────────────────────────────────────────────────

async def _all_invoices_or_mirror(
    svc: InvoiceService, scoped_email: Optional[str], *, limit: int = 2000,
) -> list[dict]:
    """Every invoice the caller may see, newest first.

    Served from the service's shared all-invoices read — the one the summary
    card already uses, coalesced and held for 30 s — so the Dashboard's three
    invoice widgets cost one Teable fetch between them instead of one each.
    Every app-side mutation busts that read, so the only staleness is an edit
    made directly in Teable, bounded at 30 s. Falls back to the PG mirror when
    Teable cannot answer.
    """
    try:
        return list(await svc.get_all_invoices(raised_by=scoped_email))
    except Exception as exc:
        logger.warning("invoice read via Teable failed, falling back to PG mirror: %s", exc)
    result = await svc.list_invoices_from_pg(
        raised_by=scoped_email, limit=limit, skip=0, order_by="Raised Date", order="desc",
    )
    return list((result or {}).get("records", []))


@router.get("/aging-buckets")
async def aging_buckets(
    request: Request,
    _role:   str = Depends(require_auth),
    _perm:   str = Depends(require_permission("module.invoices.view")),
):
    """Return invoice counts/amounts grouped into 0-30, 30-60, 60-90, 90+ day aging buckets."""
    svc = InvoiceService()
    scoped_email = owner_scope_email(request)
    records = [
        r for r in await _all_invoices_or_mirror(svc, scoped_email)
        if (r.get("fields") or {}).get("Payment Status") == "Pending"
    ]

    buckets = {
        "0_30":  {"label": "0–30 days",  "count": 0, "amount": 0.0},
        "30_60": {"label": "30–60 days", "count": 0, "amount": 0.0},
        "60_90": {"label": "60–90 days", "count": 0, "amount": 0.0},
        "90_plus":{"label": "90+ days",  "count": 0, "amount": 0.0},
    }
    total_outstanding = 0.0

    for r in records:
        f = r.get("fields", {})
        aging = int(f.get("Agening (Days)") or 0)
        amt   = float(f.get("Outstanding Amount") or f.get("Amount Raised") or 0)
        total_outstanding += amt
        if aging <= 30:   b = "0_30"
        elif aging <= 60: b = "30_60"
        elif aging <= 90: b = "60_90"
        else:             b = "90_plus"
        buckets[b]["count"]  += 1
        buckets[b]["amount"] += amt

    return {
        "buckets": list(buckets.values()),
        "total_outstanding": total_outstanding,
        "total_pending": len(records),
    }


# Fields the Dashboard's activity chart reads per invoice. Everything else a
# record carries — description, remarks, attachment and reference arrays,
# follow-up notes — was being shipped and discarded.
_ACTIVITY_FIELDS = (
    "Raised Date", "Amount Raised", "Payment Status", "Raised By",
    "Invoice Number", "Invoice No", "Project Name", "Project",
    "Client", "Client Name", "Agening (Days)",
)

# Fields the retainer-health widget renders for an overdue row.
_RETAINER_ROW_FIELDS = (
    "Client Name", "Client", "Project", "Invoice Number",
    "Outstanding Amount", "Raised Date", "Category",
)

_RETAINER_RE = re.compile(r"retainer", re.IGNORECASE)


def _slim(record: dict, keep: tuple[str, ...]) -> dict:
    f = record.get("fields") or {}
    return {"id": record.get("id"), "fields": {k: f[k] for k in keep if k in f}}


@router.get("/dashboard-activity")
async def dashboard_activity(
    request: Request,
    limit: int = Query(400, ge=1, le=2000),
    month: Optional[str] = Query(None, pattern=r"^\d{4}-\d{2}$"),
    _role: str = Depends(require_auth),
    _perm: str = Depends(require_permission("module.invoices.view")),
):
    """Everything the Dashboard needs from invoices, in one small response.

    The Dashboard fetched its 400 most recent invoices in full — every
    description, remark and attachment list — to drive two widgets that use a
    handful of fields: the activity chart, which needs one slim row per
    invoice, and the retainer-health card, which needs only an aggregate and
    at most six overdue rows. This returns exactly that.

    `month` is the caller's current month (YYYY-MM). The overdue rule compares
    an invoice's raised month to "this month", and the browser and the server
    can disagree about which month it is for a few hours at each boundary;
    letting the client say keeps the widget's answer identical to before.
    Declared before /{record_id} so the path is not captured as a record id.
    """
    svc = InvoiceService()
    scoped_email = owner_scope_email(request)
    records = (await _all_invoices_or_mirror(svc, scoped_email, limit=limit))[:limit]

    this_month = month or _date.today().strftime("%Y-%m")
    retainers = [r for r in records if _RETAINER_RE.search(str((r.get("fields") or {}).get("Category") or ""))]
    overdue = []
    for r in retainers:
        f = r.get("fields") or {}
        try:
            outstanding = float(f.get("Outstanding Amount") or 0)
        except (TypeError, ValueError):
            outstanding = 0.0
        raised_month = str(f.get("Raised Date") or "")[:7]
        if outstanding > 0 and raised_month and raised_month <= this_month:
            overdue.append(r)

    return {
        "activity": [_slim(r, _ACTIVITY_FIELDS) for r in records],
        "retainer": {
            "total":         len(retainers),
            "overdue_count": len(overdue),
            "healthy":       len(retainers) - len(overdue),
            "overdue":       [_slim(r, _RETAINER_ROW_FIELDS) for r in overdue[:6]],
        },
        "month": this_month,
    }


@router.get("/{record_id}")
async def get_invoice(
    record_id: str, request: Request,
    _role: str = Depends(require_auth),
    _perm: str = Depends(require_permission("module.invoices.view")),
):
    try:
        svc = InvoiceService()
        record = await svc.get_invoice(record_id)
        if record is None:
            record = await svc.get_invoice_from_pg(record_id)
        scoped_email = owner_scope_email(request)
        if not is_record_owner(record, scoped_email):
            raise HTTPException(status_code=404, detail="Invoice not found")
        return record
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=404 if "404" in str(e) else 500, detail=str(e))


async def _require_invoice_write(request: Request, role: str, permission_key: str) -> None:
    if role != "editor" and not owner_scope_email(request):
        raise HTTPException(status_code=403, detail="This action requires invoice write access")
    # Additionally enforce the granular permission matrix for email-auth sessions
    if getattr(request.state, "is_email_auth", False):
        auth_role = getattr(request.state, "auth_role", "") or ""
        if auth_role != "superadmin":
            user_id = getattr(request.state, "auth_user_id", None)
            effective = await get_effective_permissions(user_id)
            if permission_key not in effective:
                raise HTTPException(status_code=403, detail=f"Missing permission: {permission_key}")


@router.post("", status_code=201)
async def create_invoice(body: InvoiceFields, request: Request, role: str = Depends(require_auth)):
    try:
        await _check_mutation_rate(request)
        await _require_invoice_write(request, role, "module.invoices.create")
        fields = body.to_teable_fields()
        scoped_email = owner_scope_email(request)
        if scoped_email:
            fields["Raised By"] = await InvoiceService().resolve_raised_by(scoped_email)
        await _check_picklists(fields)
        _validate_amounts(fields)
        _validate_paid_invoice(fields)
        result = await InvoiceService().create_invoice(fields)
        new_id = result.get("id") if isinstance(result, dict) else None
        if new_id:
            try:
                await record_user_attribution(request, role, new_id)
            except Exception:
                pass
        return result
    except HTTPException:
        raise
    except httpx.HTTPError as e:
        # Teable API error — translate to user-friendly message
        try:
            error_data = e.response.json() if hasattr(e, 'response') and e.response else str(e)
            user_msg = translate_teable_error(error_data, "creating invoice")
            status_code = e.response.status_code if hasattr(e, 'response') and e.response else 400
            raise HTTPException(status_code=status_code, detail=user_msg)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to create invoice")
    except RuntimeError as e:
        # The service wraps Teable's HTTPStatusError in a RuntimeError (`from
        # exc`), so the httpx.HTTPError branch above never sees it and a Teable
        # rejection — a bad option, a missing required field — reached the user
        # as a 500 carrying raw error text, with no way to know what to fix.
        # The cause is preserved on the chain; unwrap it and translate exactly
        # as the branch above would have.
        _raise_translated_teable_error(e, "creating invoice")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/{record_id}")
async def update_invoice(
    record_id: str, body: InvoiceFields, request: Request,
    role: str = Depends(require_auth),
):
    try:
        await _check_mutation_rate(request)
        perm_key = "module.invoices.payment" if body.payment_status == "Paid" else "module.invoices.edit"
        await _require_invoice_write(request, role, perm_key)
        fields = body.to_teable_fields(include_null_fields={"Raised Date", "Cleared Date", "Next followup"})
        scoped_email = owner_scope_email(request)
        if scoped_email:
            svc = InvoiceService()
            existing = await svc.get_invoice(record_id)
            if not is_record_owner(existing, scoped_email):
                raise HTTPException(status_code=404, detail="Invoice not found")
            fields["Raised By"] = await svc.resolve_raised_by(scoped_email)
        await _check_picklists(fields)
        _validate_amounts(fields)
        _validate_paid_invoice(fields)
        try:
            await record_user_attribution(request, role, record_id)
        except Exception:
            pass
        return await InvoiceService().update_invoice(record_id, fields)
    except HTTPException:
        raise
    except httpx.HTTPError as e:
        # Teable API error — translate to user-friendly message
        try:
            error_data = e.response.json() if hasattr(e, 'response') and e.response else str(e)
            user_msg = translate_teable_error(error_data, "updating invoice")
            status_code = e.response.status_code if hasattr(e, 'response') and e.response else 400
            raise HTTPException(status_code=status_code, detail=user_msg)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to update invoice")
    except RuntimeError as e:
        _raise_translated_teable_error(e, "updating invoice")   # see create_invoice
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.delete("/{record_id}", status_code=204)
async def delete_invoice(record_id: str, request: Request, role: str = Depends(require_auth)):
    try:
        await _check_mutation_rate(request)
        await _require_invoice_write(request, role, "module.invoices.delete")
        scoped_email = owner_scope_email(request)
        if scoped_email:
            existing = await InvoiceService().get_invoice(record_id)
            if not is_record_owner(existing, scoped_email):
                raise HTTPException(status_code=404, detail="Invoice not found")
        try:
            await record_user_attribution(request, role, record_id)
        except Exception:
            pass
        await InvoiceService().delete_invoice(record_id)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/parse")
async def parse_invoice(
    request: Request,
    file: UploadFile = File(...),
    _role: str = Depends(require_auth),
    _perm: str = Depends(require_permission("module.invoices.create")),
    _quota: None = Depends(_ai_quota),
):
    """
    Upload an invoice image (PNG/JPG) or PDF and get back extracted field values.
    Uses AI vision/text models to populate as many fields as possible, so it
    counts against the same rolling-24h AI quota as the assistant.

    Open to whoever may create an invoice, the only use of the result. Legacy
    tokens skip both gates above (unmetered, no permission matrix), so without
    this the read-only viewer password could loop the model here.
    """
    await _require_invoice_write(request, _role, "module.invoices.create")
    MAX_BYTES = 10 * 1024 * 1024  # 10 MB guard
    content   = await read_upload(file, upload_limit(MAX_BYTES))

    mime = file.content_type or "application/octet-stream"
    fname = file.filename or ""

    # Guess MIME from extension if browser sent a generic type
    if mime in ("application/octet-stream", "binary/octet-stream"):
        ext = fname.rsplit(".", 1)[-1].lower() if "." in fname else ""
        mime = {
            "pdf":  "application/pdf",
            "png":  "image/png",
            "jpg":  "image/jpeg",
            "jpeg": "image/jpeg",
            "webp": "image/webp",
        }.get(ext, mime)

    try:
        fields = await parse_invoice_document(content, fname, mime)
        return {"fields": fields}
    except ValueError as e:
        # 400 = bad request from caller (wrong file type, unreadable PDF, etc.)
        # NOTE: Do NOT use 422 here — FastAPI reserves 422 for its own request-validation
        # errors and that makes the frontend receive a [{loc,msg,type}] array as detail.
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Parse failed: {str(e)}")


@router.post("/upload/{record_id}/{field_name}")
async def upload_attachment(
    record_id: str,
    field_name: str,
    request: Request,
    file: UploadFile = File(...),
    role: str = Depends(require_auth),
):
    """Upload a file into a specific attachment field on an existing invoice record."""
    service = InvoiceService()
    try:
        await _require_invoice_write(request, role, "module.invoices.edit")
        scoped_email = owner_scope_email(request)
        if scoped_email:
            existing = await service.get_invoice(record_id)
            if not is_record_owner(existing, scoped_email):
                raise HTTPException(status_code=404, detail="Invoice not found")
        content = await read_upload(file, upload_limit())
        return await service.upload_attachment_to_field(
            record_id=record_id,
            field_name=field_name,
            filename=file.filename or "upload.bin",
            content=content,
            content_type=file.content_type or "application/octet-stream",
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except httpx.HTTPStatusError as e:
        raise HTTPException(status_code=e.response.status_code, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── Send Payment Reminder ─────────────────────────────────────────────────────

class ReminderBody(BaseModel):
    to_email: str | None = None


@router.post("/{record_id}/send-reminder")
async def send_invoice_reminder(
    record_id: str,
    request:   Request,
    body:      ReminderBody = Body(ReminderBody()),
    role:      str = Depends(require_auth),
):
    """Send a payment reminder email for a specific invoice."""
    await _require_invoice_write(request, role, "module.invoices.edit")
    svc = InvoiceService()
    record = await svc.get_invoice(record_id)
    if record is None:
        record = await svc.get_invoice_from_pg(record_id)
    if not record:
        raise HTTPException(status_code=404, detail="Invoice not found")

    f = record.get("fields", {})
    inv_no  = f.get("Invoice Number", record_id)
    project = f.get("Project", "")
    client  = f.get("Client Name", "")
    amount  = f.get("Amount Raised", 0)
    aging   = f.get("Agening (Days)", 0)
    status  = f.get("Payment Status", "Pending")

    if status == "Paid":
        raise HTTPException(status_code=400, detail="This invoice is already marked as paid.")

    try:
        from ..services.emailer import send_email, is_email_configured
        from ..config import settings

        if not is_email_configured():
            raise HTTPException(status_code=503, detail="Email is not configured on this server. Set BREVOAPIKEY and SMTP_FROM_EMAIL.")

        # Use caller-supplied address; fall back to configured admin/notify address.
        recipient = (body.to_email or "").strip() or settings.auth_admin_notify_email or settings.smtp_from_email or settings.smtp_username
        if not recipient:
            raise HTTPException(status_code=503, detail="No recipient address configured. Set AUTH_ADMIN_NOTIFY_EMAIL.")

        import re as _re
        if not _re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", recipient):
            raise HTTPException(status_code=422, detail=f"Invalid email address: {recipient}")

        amount_str = f"₹{float(amount):,.0f}"
        subject = f"Payment Reminder — {inv_no}"
        text_body = (
            f"Payment reminder: invoice {inv_no} for project {project} ({client}), "
            f"amount {amount_str}, status {status}, aging {aging} days."
        )
        html_body = (
            f"<p>Hi,</p>"
            f"<p>This is a payment follow-up for:</p>"
            f"<table style='border-collapse:collapse;font-size:14px'>"
            f"<tr><td style='padding:4px 12px 4px 0;color:#6b7280'>Invoice</td><td><strong>{inv_no}</strong></td></tr>"
            f"<tr><td style='padding:4px 12px 4px 0;color:#6b7280'>Project</td><td>{project}</td></tr>"
            f"<tr><td style='padding:4px 12px 4px 0;color:#6b7280'>Client</td><td>{client}</td></tr>"
            f"<tr><td style='padding:4px 12px 4px 0;color:#6b7280'>Amount</td><td><strong>{amount_str}</strong></td></tr>"
            f"<tr><td style='padding:4px 12px 4px 0;color:#6b7280'>Status</td><td>{status}</td></tr>"
            f"<tr><td style='padding:4px 12px 4px 0;color:#6b7280'>Aging</td><td>{aging} days</td></tr>"
            f"</table>"
            f"<p>Please follow up with the client or update the payment status in FinTrack.</p>"
        )
        await send_email(to=recipient, subject=subject, text=text_body, html=html_body)
        return {"message": "Reminder sent", "invoice": inv_no, "sent_to": recipient}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to send reminder: {e}")
