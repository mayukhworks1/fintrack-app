"""Visitor notes on a shared database, against Postgres."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import app.routers.visitor_notes as V
from tests.conftest import req


def _req(ip="203.0.113.9"):
    return SimpleNamespace(state=SimpleNamespace(), headers={"user-agent": "UA", "referer": "https://x", "x-forwarded-for": ip},
                           client=SimpleNamespace(host=ip))


@pytest.fixture
def env(pg, monkeypatch):
    monkeypatch.setattr(V, "get_pool", lambda: pg._pool)
    async def geo(ip):
        return {"country": "India", "city": "Mumbai"}
    async def rev(lat, lon):
        return {"city": "Andheri"}
    async def rate(*a, **k):
        return True, 10
    monkeypatch.setattr(V, "_geo_lookup", geo)
    monkeypatch.setattr(V, "_reverse_geocode", rev)
    monkeypatch.setattr(V, "rate_check", rate)
    return pg


def _make(pg, published=True, ctype="database"):
    async def go(pool):
        owner = await pool.fetchval("INSERT INTO auth_users (email, email_normalized) VALUES ('o@x.in', 'o@x.in') RETURNING id")
        pid = await pool.fetchval(
            "INSERT INTO published_pages (slug, title, content_type, content, metadata, created_by, is_published) "
            "VALUES ('trk', 'Tracker', $1, '', '{}'::jsonb, $2, $3) RETURNING id", ctype, owner, published)
        return str(pid), str(owner)
    return pg.run(go)


def test_a_visitor_leaves_a_note_and_the_owner_sees_where_from(env):
    pid, owner = _make(env)
    anchor = {"view": "v_table", "rows": ["r1", "r2"], "props": ["status"], "label": "Status, 2 rows"}

    async def go(pool):
        env._pool = pool
        made = await V.add_public_note("trk", V.NoteBody(name="Sakshi", body="Please check", anchor=anchor,
                                                         gps_lat=19.1, gps_lon=72.8), _req())
        pub = await V.list_public_notes("trk")
        r = req(owner, "editor")
        mine = await V.list_notes(pid, r, "editor")
        bell = await pool.fetchval("SELECT count(*) FROM notifications WHERE kind = 'visitor_note'")
        await V.resolve_note(pid, made["id"], r, "editor")
        after = await V.list_public_notes("trk")
        return made, pub, mine, bell, after
    made, pub, mine, bell, after = env.run(go)
    assert made["name"] == "Sakshi" and made["anchor"]["rows"] == ["r1", "r2"]
    assert pub["notes"][0]["body"] == "Please check" and "ip" not in pub["notes"][0]
    n = mine["notes"][0]
    assert n["location"]["source"] == "gps" and n["location"]["city"] == "Andheri" and n["user_agent"] == "UA"
    assert bell == 1 and after["notes"][0]["resolved"] is True


def test_refusals(env):
    pid, owner = _make(env)

    async def go(pool):
        env._pool = pool
        out = []
        for body in (V.NoteBody(name="", body="x", anchor={"rows": ["r1"]}),
                     V.NoteBody(name="A", body="", anchor={"rows": ["r1"]}),
                     V.NoteBody(name="A", body="x", anchor={"rows": []}),
                     V.NoteBody(name="A", body="x" * 3000, anchor={"rows": ["r1"]})):
            try:
                await V.add_public_note("trk", body, _req())
                out.append(200)
            except HTTPException as e:
                out.append(e.status_code)
        await V.notes_settings(pid, V.NotesSettings(enabled=False), req(owner, "editor"), "editor")
        try:
            await V.add_public_note("trk", V.NoteBody(name="A", body="x", anchor={"rows": ["r1"]}), _req())
            out.append(200)
        except HTTPException as e:
            out.append(e.status_code)
        try:
            await V.list_notes(pid, req("00000000-0000-0000-0000-000000000009", "editor"), "editor")
            out.append(200)
        except HTTPException as e:
            out.append(e.status_code)
        return out
    assert env.run(go) == [422, 422, 422, 422, 403, 403]
