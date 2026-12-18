"""
Web Invoice Tracker router — /api/web-invoices
Routes accept 'web' OR 'all' role (require_web_access).
'web'  — invoice tracker only (APP_WEB_PASSWORD)
'all'  — invoice tracker + project tracker (APP_ALL_PASSWORD)
"""
import httpx
import logging
from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, File, Request
from typing import Optional
from pydantic import BaseModel, field_validator
from ..models import InvoiceFieldsBase
from ..services.web_invoice import WebInvoiceService
from ..db.attribution import record_user_attribution
from ..db.postgres import get_pool
from ..utils.ownership import is_record_owner
from ..utils.teable_errors import translate_teable_error
from ..utils.uploads import read_upload, upload_limit
from .deps import require_auth, require_web_access, owner_scope_email, require_permission, get_effective_permissions
from .ai import _ai_quota
from .invoices import _given, _scope_params, answer_query, export_response
from ..services import invoice_query as iq
from ..services.invoice_query import InvoiceQuery

logger = logging.getLogger("fintrack.web_invoices")

router = APIRouter(prefix="/api/web-invoices", tags=["web-invoices"])


def _validate_paid_invoice(fields: dict) -> None:
    if fields.get("Payment Status") != "Paid":
        return
    if fields.get("Amount Received") in (None, "", 0, 0.0):
        raise HTTPException(status_code=400, detail="Amount Received is required when Payment Status is Paid")
    if not fields.get("Cleared Date"):
        raise HTTPException(status_code=400, detail="Cleared Date is required when Payment Status is Paid")


class AddOptionRequest(BaseModel):
    option: str


# Teable field name -> model attribute, so to_teable_fields can tell which
# attribute backed a given Teable column when checking model_fields_set.
_TEABLE_FIELD_ATTRS = (
    ("Invoice Number",  "invoice_number"),
    ("Project",         "project"),
    ("Category",        "category"),
    ("Description",     "description"),
    ("Milestone",       "milestone"),
    ("Raised By",       "raised_by"),
    ("Raised Date",     "raised_date"),
    ("Cleared Date",    "cleared_date"),
    ("Amount Raised",   "amount_raised"),
    ("Amount with Tax", "amount_with_tax"),
    ("Amount Received", "amount_received"),
    ("Payment Status",  "payment_status"),
    ("Remark",          "remark"),
    ("Next followup",   "next_followup"),
    ("Reference",       "reference"),
    ("Invoice PDF",     "invoice_pdf"),
    ("Currency",        "currency"),
)

# Fields an explicit null may clear. Must stay in step with the allow_null_fields
# passed to _clean_fields in WebInvoiceService.update_invoice — a name here that
# the service does not allow would be stripped again further down.
_NULLABLE_TEABLE_FIELDS = frozenset({"Raised Date", "Cleared Date", "Next followup"})

# Attachment cells clear with null rather than an empty array.
_ATTACHMENT_FIELDS = frozenset({"Reference", "Invoice PDF"})


class WebInvoiceFields(InvoiceFieldsBase):
    currency:        Optional[str]        = None  # e.g. "RS", "USD"

    @field_validator('currency')
    @classmethod
    def validate_currency(cls, v: Optional[str]) -> Optional[str]:
        if v is None or v == '':
            return v
        # Validate against known currencies
        valid_currencies = {'RS', 'USD', 'EUR', 'GBP', 'INR'}
        if v.upper() not in valid_currencies:
            raise ValueError(f'Currency must be one of: {", ".join(valid_currencies)}')
        return v.upper()

    def to_teable_fields(self) -> dict:
        m = {
            "Invoice Number":  self.invoice_number,
            "Project":         self.project,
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
            "Currency":        self.currency,
        }
        # Include lists even if empty (allows clearing attachments).
        #
        # None needs two different meanings: "the client didn't mention this
        # field, leave it alone" and "the client explicitly cleared it". Dropping
        # every None collapsed those, so clearing a date silently no-opped — the
        # PATCH succeeded with the remaining fields and the UI reported success
        # while Teable kept the old value. model_fields_set tells us which keys
        # were actually present in the request body, so an explicit null on a
        # clearable date is forwarded as None for the service layer to apply
        # (see _clean_fields' allow_null_fields, which already expects these).
        provided = self.model_fields_set
        out = {}
        for teable_name, attr in _TEABLE_FIELD_ATTRS:
            value = m[teable_name]

            if teable_name in _ATTACHMENT_FIELDS:
                if value:
                    out[teable_name] = value
                elif isinstance(value, list) and attr in provided:
                    # Explicit [] means the caller removed the last file. Teable
                    # clears an attachment cell with null; an empty array is
                    # stripped downstream and the removal would be lost.
                    out[teable_name] = None
                continue

            if value is not None:
                out[teable_name] = value
            elif attr in provided and teable_name in _NULLABLE_TEABLE_FIELDS:
                out[teable_name] = None
        return out


@router.get("/client-names")
async def get_client_names(_role: str = Depends(require_web_access)):
    """Distinct project/client names from actual invoice records (for autocomplete)."""
    try:
        return await WebInvoiceService().get_distinct_client_names()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/avatar-map")
async def get_avatar_map(_role: str = Depends(require_auth)):
    """Return email → {avatar_url, name} for approved users. Used by dashboards to show profile pics next to Raised By."""
    pool = get_pool()
    if not pool:
        return {}
    try:
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                "SELECT email, teable_email, avatar_url, first_name, last_name, full_name FROM auth_users "
                "WHERE status = 'active'"
            )
        result = {}
        for r in rows:
            fn, ln = (r["first_name"] or "").strip(), (r["last_name"] or "").strip()
            name = fn if fn and fn == ln else " ".join(filter(None, [fn, ln])) or r["full_name"] or r["email"]
            entry = {"avatar_url": r["avatar_url"], "name": name}
            result[r["email"].lower()] = entry
            if r["teable_email"]:
                result[r["teable_email"].lower()] = entry
        return result
    except Exception:
        return {}


@router.get("/picklists")
async def get_picklists(request: Request, _role: str = Depends(require_web_access)):
    """Return current single-select options for all editable picklist fields."""
    await _require_web_permission(request, "module.invoices.view")
    try:
        return await WebInvoiceService().get_picklists()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/picklists/{field_name}")
async def add_picklist_option(
    field_name: str, body: AddOptionRequest, request: Request, _role: str = Depends(require_web_access)
):
    """Append a new option to a single-select field and return updated list."""
    await _require_web_permission(request, "module.invoices.edit")
    try:
        return await WebInvoiceService().add_picklist_option(field_name, body.option.strip())
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/upload/{record_id}/{field_name}")
async def upload_attachment(
    record_id: str,
    field_name: str,
    request: Request,
    file: UploadFile = File(...),
    _role: str = Depends(require_web_access),
):
    """Upload a file into a specific attachment field on an existing Teable record."""
    service = WebInvoiceService()
    try:
        await _require_web_permission(request, "module.invoices.edit")
        await _assert_web_invoice_owner(service, record_id, request)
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


@router.get("/summary")
async def web_invoice_summary(
    request: Request,
    _role: str = Depends(require_web_access),
    _perm: str = Depends(require_permission("module.invoices.view")),
):
    try:
        return await WebInvoiceService().get_summary(raised_by=owner_scope_email(request))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("")
async def list_web_invoices(
    request: Request,
    status:   Optional[str] = Query(None),
    project:  Optional[str] = Query(None),
    limit:    int           = Query(200, ge=1, le=1000),
    skip:     int           = Query(0,   ge=0),
    order_by: str           = Query("Raised Date"),
    order:    str           = Query("desc"),
    _role:    str           = Depends(require_web_access),
    _perm:    str           = Depends(require_permission("module.invoices.view")),
):
    try:
        result = await WebInvoiceService().list_invoices(
            status=status, project=project, raised_by=owner_scope_email(request),
            limit=limit, skip=skip,
            order_by=order_by, order=order,
        )
        return result
    except Exception as e:
        # Teable unreachable — attempt PG mirror fallback for web invoices
        # (no formal mirror table for web invoices, so surface the error with a stale flag hint)
        raise HTTPException(status_code=500, detail=str(e))


# ── Server-side list: search, filters, sort, paging, totals ──────────────────
# The invoice list's query, over web_invoices_mirror (the same generated
# columns, migration 0010), with each currency's totals beside the RS ones.

async def _web_all_from_teable(scoped_email: Optional[str]) -> list[dict]:
    try:
        return list(await WebInvoiceService().get_all_invoices(raised_by=scoped_email))
    except Exception as exc:
        logger.warning("web invoice query: Teable fallback failed: %s", exc)
        raise HTTPException(status_code=503, detail="Invoices are temporarily unavailable")


@router.get("/query")
async def query_web_invoices(
    request:    Request,
    qry:        InvoiceQuery  = Depends(_scope_params),
    limit:      int           = Query(iq.DEFAULT_LIMIT, ge=1, le=iq.MAX_LIMIT),
    cursor:     Optional[str] = Query(None, max_length=2000),
    offset:     int           = Query(0, ge=0, le=1_000_000),
    aggregates: bool          = Query(True),
    _role:      str           = Depends(require_web_access),
    _perm:      str           = Depends(require_permission("module.invoices.view")),
):
    """One page of web invoices plus the totals of the filtered scope and of
    everything the caller may see — GET /api/invoices/query's contract, with
    `by_currency` and each project's per-currency split in the totals."""
    scoped_email = owner_scope_email(request)
    return await answer_query(request, qry, src=iq.WEB_INVOICES, scoped_email=scoped_email,
                              load_all=lambda: _web_all_from_teable(scoped_email), limit=limit, cursor=cursor,
                              offset=offset, aggregates=aggregates)


@router.get("/export")
async def export_web_invoices(
    request: Request,
    qry:     InvoiceQuery  = Depends(_scope_params),
    columns: Optional[str] = Query(None, max_length=10),
    _role:   str           = Depends(require_web_access),
    _perm:   str           = Depends(require_permission("module.invoices.view")),
):
    """Every web invoice in the current search and filters as CSV, in list order."""
    scoped_email = owner_scope_email(request)
    columns = _given(columns)
    return await export_response(qry, src=iq.WEB_INVOICES, scoped_email=scoped_email,
                                 load_all=lambda: _web_all_from_teable(scoped_email), columns=columns,
                                 prefix="tax-ledger" if columns == "tax" else "invoices")


# ── Aging Buckets ─────────────────────────────────────────────────────────────

@router.get("/aging-buckets")
async def web_aging_buckets(
    request: Request,
    _role:   str = Depends(require_web_access),
    _perm:   str = Depends(require_permission("module.invoices.view")),
):
    """Return pending invoice counts/amounts in 0-30, 30-60, 60-90, 90+ day buckets."""
    svc = WebInvoiceService()
    scoped_email = owner_scope_email(request)
    result = await svc.list_invoices(
        status="Pending", raised_by=scoped_email, limit=2000, skip=0,
    )
    records = (result or {}).get("records", [])

    buckets: dict[str, dict] = {
        "0_30":  {"label": "0–30 days",  "days_min": 0,  "days_max": 30,  "count": 0, "amount": 0},
        "30_60": {"label": "30–60 days", "days_min": 30, "days_max": 60,  "count": 0, "amount": 0},
        "60_90": {"label": "60–90 days", "days_min": 60, "days_max": 90,  "count": 0, "amount": 0},
        "90+":   {"label": "90+ days",   "days_min": 90, "days_max": None,"count": 0, "amount": 0},
    }
    total_outstanding = 0.0

    for r in records:
        f = r.get("fields", {})
        aging = int(f.get("Agening (Days)") or 0)
        amt = float(f.get("Outstanding Amount") or f.get("Amount Raised") or 0)
        total_outstanding += amt
        if aging <= 30:   b = "0_30"
        elif aging <= 60: b = "30_60"
        elif aging <= 90: b = "60_90"
        else:             b = "90+"
        buckets[b]["count"] += 1
        buckets[b]["amount"] += amt

    return {
        "buckets": list(buckets.values()),
        "total_outstanding": total_outstanding,
        "total_pending": len(records),
    }


@router.get("/{record_id}")
async def get_web_invoice(
    record_id: str, request: Request,
    _role: str = Depends(require_web_access),
    _perm: str = Depends(require_permission("module.invoices.view")),
):
    try:
        svc = WebInvoiceService()
        record = await svc.get_invoice(record_id)
        _assert_record_owner(record, request)
        return record
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=404 if "404" in str(e) else 500, detail=str(e))


async def _check_web_picklists(svc, fields: dict) -> None:
    from ..services.invoice import PicklistError, check_picklist_values
    try:
        picklists = await svc.get_picklists()
    except Exception:
        return
    try:
        check_picklist_values(fields, picklists, svc.PICKLIST_FIELDS)
    except PicklistError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


async def _require_web_permission(request: Request, permission_key: str) -> None:
    """Enforce the granular permission matrix for email-auth sessions (no-op for legacy password tokens)."""
    if not getattr(request.state, "is_email_auth", False):
        return
    auth_role = getattr(request.state, "auth_role", "") or ""
    if auth_role == "superadmin":
        return
    user_id = getattr(request.state, "auth_user_id", None)
    effective = await get_effective_permissions(user_id)
    if permission_key not in effective:
        raise HTTPException(status_code=403, detail=f"Missing permission: {permission_key}")


async def _check_web_permission(request: Request, *permission_keys: str) -> None:
    """Like _require_web_permission but accepts multiple keys (OR logic) — any one is sufficient."""
    if not getattr(request.state, "is_email_auth", False):
        return
    auth_role = getattr(request.state, "auth_role", "") or ""
    if auth_role == "superadmin":
        return
    user_id = getattr(request.state, "auth_user_id", None)
    effective = await get_effective_permissions(user_id)
    if not any(k in effective for k in permission_keys):
        raise HTTPException(status_code=403, detail=f"Missing permission: {permission_keys[0]}")


@router.post("", status_code=201)
async def create_web_invoice(body: WebInvoiceFields, request: Request, role: str = Depends(require_web_access)):
    try:
        await _require_web_permission(request, "module.invoices.create")
        svc = WebInvoiceService()
        fields = body.to_teable_fields()
        scoped_email = owner_scope_email(request)
        if scoped_email:
            fields["Raised By"] = await svc.resolve_raised_by(scoped_email)
        await _check_web_picklists(svc, fields)
        _validate_paid_invoice(fields)
        result = await svc.create_invoice(fields)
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
            user_msg = translate_teable_error(error_data, "creating web invoice")
            status_code = e.response.status_code if hasattr(e, 'response') and e.response else 400
            raise HTTPException(status_code=status_code, detail=user_msg)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to create web invoice")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/{record_id}")
async def update_web_invoice(
    record_id: str, body: WebInvoiceFields, request: Request,
    role: str = Depends(require_web_access),
):
    try:
        svc = WebInvoiceService()
        # Permission check first (DB-only, fast) — before any slow Teable fetch.
        # When payment_status is Paid, accept EITHER edit OR payment permission:
        # edit covers general users; payment covers payment-specialist-only roles.
        if body.payment_status == "Paid":
            await _check_web_permission(request, "module.invoices.edit", "module.invoices.payment")
        else:
            await _require_web_permission(request, "module.invoices.edit")
        await _assert_web_invoice_owner(svc, record_id, request)
        fields = body.to_teable_fields()
        scoped_email = owner_scope_email(request)
        if scoped_email:
            fields["Raised By"] = await svc.resolve_raised_by(scoped_email)
        await _check_web_picklists(svc, fields)
        _validate_paid_invoice(fields)
        try:
            await record_user_attribution(request, role, record_id)
        except Exception:
            pass
        return await svc.update_invoice(record_id, fields)
    except HTTPException:
        raise
    except httpx.HTTPError as e:
        # Teable API error — translate to user-friendly message
        try:
            error_data = e.response.json() if hasattr(e, 'response') and e.response else str(e)
            user_msg = translate_teable_error(error_data, "updating web invoice")
            status_code = e.response.status_code if hasattr(e, 'response') and e.response else 400
            raise HTTPException(status_code=status_code, detail=user_msg)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to update web invoice")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.delete("/{record_id}", status_code=204)
async def delete_web_invoice(record_id: str, request: Request, role: str = Depends(require_web_access)):
    try:
        svc = WebInvoiceService()
        await _require_web_permission(request, "module.invoices.delete")
        await _assert_web_invoice_owner(svc, record_id, request)
        try:
            await record_user_attribution(request, role, record_id)
        except Exception:
            pass
        await svc.delete_invoice(record_id)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── Parse (AI PDF / image → fields) ─────────────────────────────────────────

@router.post("/parse")
async def parse_web_invoice(
    file: UploadFile = File(...),
    _role: str = Depends(require_web_access),
    _perm: str = Depends(require_permission("module.invoices.create")),
    _quota: None = Depends(_ai_quota),
):
    """Upload an invoice PDF or image; returns AI-extracted field values.
    Counts against the rolling-24h AI quota, like every model-calling route."""
    from ..services.openrouter import parse_invoice_document

    MAX_BYTES = 10 * 1024 * 1024
    content = await read_upload(file, upload_limit(MAX_BYTES))
    mime = file.content_type or "application/octet-stream"
    fname = file.filename or ""
    if mime in ("application/octet-stream", "binary/octet-stream"):
        ext = fname.rsplit(".", 1)[-1].lower() if "." in fname else ""
        mime = {"pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg",
                "jpeg": "image/jpeg", "webp": "image/webp"}.get(ext, mime)
    try:
        fields = await parse_invoice_document(content, fname, mime)
        return {"fields": fields}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Parse failed: {str(e)}")


def _assert_record_owner(record: dict | None, request: Request) -> None:
    """Assert that the requesting user owns this record, or raise 404."""
    scoped_email = owner_scope_email(request)
    if not is_record_owner(record, scoped_email):
        raise HTTPException(status_code=404, detail="Invoice not found")


async def _assert_web_invoice_owner(service: WebInvoiceService, record_id: str, request: Request) -> None:
    scoped_email = owner_scope_email(request)
    if not scoped_email:
        return
    record = await service.get_invoice(record_id)
    _assert_record_owner(record, request)
