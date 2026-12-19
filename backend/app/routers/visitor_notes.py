"""Visitor notes on a shared database: a visitor selects cells (one, or a
range of rows and columns) and leaves a note there.

Everyone who opens the page sees the notes and the names left with them. Where
a note came from (IP, the place the IP or, when the browser had already been
given location access, the device's location points to, the browser and
device) is recorded for the page's owner only. An owner can resolve or delete
a note, and switch notes off for a page.
"""
from __future__ import annotations

import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from ..db.postgres import get_pool
from ..db.valkey import rate_check
from ..services import page_tree
from ..utils.client_ip import client_ip
from .deps import require_auth
from .pages import PageId, _geo_lookup, _owns_page, _reverse_geocode, check_public_access

router = APIRouter(tags=["visitor-notes"])

MAX_BODY = 2000
MAX_ROWS = 200
MAX_PROPS = 40
_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,64}$")
_EMAIL_RE = re.compile(r"^[^@\s]{1,100}@[^@\s]{1,100}\.[^@\s]{2,}$")


class NoteBody(BaseModel):
    name: str
    body: str
    email: str | None = None
    anchor: dict
    visitor_id: str | None = None
    gps_lat: float | None = None
    gps_lon: float | None = None
    gps_accuracy: float | None = None


class NotesSettings(BaseModel):
    enabled: bool


def _clean_anchor(anchor: Any) -> dict:
    """{view, rows: [row ids], props: [property ids], label}: the cells the
    note is on. Ids only, bounded; a label the client wrote ("Status, 3 rows")."""
    if not isinstance(anchor, dict):
        raise HTTPException(422, "Choose the cells the note is about")
    rows = [str(r) for r in (anchor.get("rows") or []) if isinstance(r, str) and _ID_RE.match(r)][:MAX_ROWS]
    props = [str(p) for p in (anchor.get("props") or []) if isinstance(p, str) and _ID_RE.match(p)][:MAX_PROPS]
    if not rows:
        raise HTTPException(422, "Choose the cells the note is about")
    view = anchor.get("view")
    return {
        "view": view if isinstance(view, str) and _ID_RE.match(view) else None,
        "rows": rows,
        "props": props,
        "label": str(anchor.get("label") or "")[:200],
    }


def _public_note(r) -> dict:
    return {
        "id": str(r["id"]), "name": r["name"], "body": r["body"],
        "anchor": r["anchor"] if isinstance(r["anchor"], dict) else json.loads(r["anchor"] or "{}"),
        "created_at": r["created_at"].isoformat() if r["created_at"] else None,
        "resolved": r["resolved_at"] is not None,
    }


def _meta(row) -> dict:
    m = row["metadata"]
    if isinstance(m, str):
        try:
            m = json.loads(m)
        except ValueError:
            m = {}
    return m if isinstance(m, dict) else {}


async def _public_page(conn, slug: str):
    row = await conn.fetchrow("SELECT * FROM published_pages WHERE slug = $1", slug)
    check_public_access(row)
    if row["is_password_protected"]:
        raise HTTPException(403, "Notes are not available on a password-protected page")
    if (row["published_content_type"] if "published_content_type" in row.keys() and row["published_content_type"]
            else row["content_type"]) != "database":
        raise HTTPException(404, "Notes are only on shared databases")
    return row


def _ready(exc: Exception) -> None:
    if getattr(exc, "sqlstate", None) == "42P01":
        raise HTTPException(503, "Notes are not ready yet (database migration 0014 has not run)")
    raise exc


@router.get("/api/public/pages/{slug}/notes")
async def list_public_notes(slug: str):
    pool = get_pool()
    if not pool:
        raise HTTPException(503, "Database unavailable")
    async with pool.acquire() as conn:
        row = await _public_page(conn, slug)
        if _meta(row).get("visitor_notes_off"):
            return {"enabled": False, "notes": []}
        try:
            notes = await conn.fetch(
                "SELECT id, name, body, anchor, created_at, resolved_at FROM page_visitor_notes "
                "WHERE page_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 500", row["id"])
        except Exception as exc:  # noqa: BLE001
            _ready(exc)
    return {"enabled": True, "notes": [_public_note(n) for n in notes]}


@router.post("/api/public/pages/{slug}/notes", status_code=201)
async def add_public_note(slug: str, body: NoteBody, request: Request):
    name = re.sub(r"\s+", " ", body.name or "").strip()[:80]
    text = (body.body or "").strip()
    if not name:
        raise HTTPException(422, "Add your name")
    if not text:
        raise HTTPException(422, "Write a note")
    if len(text) > MAX_BODY:
        raise HTTPException(422, f"A note is at most {MAX_BODY} characters")
    email = (body.email or "").strip()[:200] or None
    if email and not _EMAIL_RE.match(email):
        raise HTTPException(422, "That email address does not look right")
    anchor = _clean_anchor(body.anchor)
    ip = client_ip(request)
    allowed, _ = await rate_check(ip, limit=20, window_sec=3600, bucket="visitor_notes")
    if not allowed:
        raise HTTPException(429, "Too many notes from here; try again later")
    pool = get_pool()
    if not pool:
        raise HTTPException(503, "Database unavailable")
    async with pool.acquire() as conn:
        row = await _public_page(conn, slug)
        if _meta(row).get("visitor_notes_off"):
            raise HTTPException(403, "Notes are switched off on this page")
    geo = await _geo_lookup(ip)
    location = {k: geo.get(k) for k in ("country", "country_code", "region", "city", "lat", "lon", "isp", "timezone") if geo.get(k)}
    location["source"] = "ip" if geo else "unknown"
    if body.gps_lat is not None and body.gps_lon is not None \
            and -90 <= body.gps_lat <= 90 and -180 <= body.gps_lon <= 180:
        rev = await _reverse_geocode(float(body.gps_lat), float(body.gps_lon))
        location.update({"source": "gps", "lat": body.gps_lat, "lon": body.gps_lon,
                         "accuracy_m": body.gps_accuracy, **{k: v for k, v in rev.items() if v}})
    visitor = (body.visitor_id or "")[:64] if body.visitor_id and _ID_RE.match(body.visitor_id) else None
    async with pool.acquire() as conn:
        try:
            note = await conn.fetchrow(
                "INSERT INTO page_visitor_notes (page_id, anchor, body, name, email, visitor_id, ip, user_agent, referer, location) "
                "VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) "
                "RETURNING id, name, body, anchor, created_at, resolved_at",
                row["id"], json.dumps(anchor), text, name, email, visitor, ip,
                (request.headers.get("user-agent") or "")[:400], (request.headers.get("referer") or "")[:500],
                json.dumps(location))
        except Exception as exc:  # noqa: BLE001
            _ready(exc)
        # The owner hears about it in the bell.
        if row["created_by"]:
            try:
                await conn.execute(
                    "INSERT INTO notifications (user_id, kind, page_id, payload) VALUES ($1, 'visitor_note', $2, $3::jsonb)",
                    row["created_by"], row["id"], json.dumps({
                        "visitor_name": name, "excerpt": text[:140], "page_title": row["title"] or "",
                        "page_slug": row["slug"], "note_id": str(note["id"]), "cells": anchor.get("label") or ""}))
            except Exception:  # noqa: BLE001 — a note is kept even if the bell is not rung
                pass
    return _public_note(note)


# ── The owner's side ─────────────────────────────────────────────────────────

async def _owned(conn, page_id: str, request: Request, role: str):
    row = await conn.fetchrow("SELECT id, created_by, metadata, deleted_at FROM published_pages WHERE id = $1", page_id)
    if not row or page_tree.is_trashed(row):
        raise HTTPException(404, "Page not found")
    if not _owns_page(row, getattr(request.state, "auth_user_id", None), role):
        raise HTTPException(403, "Access denied")
    return row


@router.get("/api/pages/{page_id}/visitor-notes")
async def list_notes(page_id: PageId, request: Request, role: str = Depends(require_auth)):
    """Every note on the page with where it came from, newest first."""
    pool = get_pool()
    async with pool.acquire() as conn:
        row = await _owned(conn, page_id, request, role)
        try:
            notes = await conn.fetch(
                "SELECT * FROM page_visitor_notes WHERE page_id = $1 AND deleted_at IS NULL "
                "ORDER BY created_at DESC LIMIT 1000", page_id)
        except Exception as exc:  # noqa: BLE001
            _ready(exc)
    out = []
    for n in notes:
        loc = n["location"]
        out.append({**_public_note(n), "email": n["email"], "visitor_id": n["visitor_id"], "ip": n["ip"],
                    "user_agent": n["user_agent"], "referer": n["referer"],
                    "location": loc if isinstance(loc, dict) else json.loads(loc or "{}")})
    return {"enabled": not _meta(row).get("visitor_notes_off"), "notes": out}


async def _set_note(page_id, note_id, request, role, sql):
    try:
        note_id = str(uuid.UUID(note_id))
    except ValueError:
        raise HTTPException(404, "Note not found")
    pool = get_pool()
    async with pool.acquire() as conn:
        await _owned(conn, page_id, request, role)
        done = await conn.execute(sql, note_id, page_id, datetime.now(timezone.utc))
    if done.endswith(" 0"):
        raise HTTPException(404, "Note not found")
    return {"ok": True}


@router.post("/api/pages/{page_id}/visitor-notes/{note_id}/resolve")
async def resolve_note(page_id: PageId, note_id: str, request: Request, role: str = Depends(require_auth)):
    return await _set_note(page_id, note_id, request, role,
                           "UPDATE page_visitor_notes SET resolved_at = $3 WHERE id = $1 AND page_id = $2 AND deleted_at IS NULL")


@router.post("/api/pages/{page_id}/visitor-notes/{note_id}/reopen")
async def reopen_note(page_id: PageId, note_id: str, request: Request, role: str = Depends(require_auth)):
    return await _set_note(page_id, note_id, request, role,
                           "UPDATE page_visitor_notes SET resolved_at = NULL WHERE id = $1 AND page_id = $2 AND deleted_at IS NULL AND $3::timestamptz IS NOT NULL")


@router.delete("/api/pages/{page_id}/visitor-notes/{note_id}")
async def delete_note(page_id: PageId, note_id: str, request: Request, role: str = Depends(require_auth)):
    return await _set_note(page_id, note_id, request, role,
                           "UPDATE page_visitor_notes SET deleted_at = $3 WHERE id = $1 AND page_id = $2 AND deleted_at IS NULL")


@router.put("/api/pages/{page_id}/visitor-notes/settings")
async def notes_settings(page_id: PageId, body: NotesSettings, request: Request, role: str = Depends(require_auth)):
    pool = get_pool()
    async with pool.acquire() as conn:
        await _owned(conn, page_id, request, role)
        await conn.execute(
            "UPDATE published_pages SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{visitor_notes_off}', $2::jsonb) "
            "WHERE id = $1", page_id, json.dumps(not body.enabled))
    return {"enabled": body.enabled}
