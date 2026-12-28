"""Time-on-page and copy/print tracking for shared pages, on Postgres."""
import asyncio
import json
from types import SimpleNamespace

import pytest

import app.routers.pages as P


def _req(ip="203.0.113.5"):
    return SimpleNamespace(state=SimpleNamespace(), headers={"user-agent": "UA"},
                           client=SimpleNamespace(host=ip))


@pytest.fixture
def env(pg, monkeypatch):
    monkeypatch.setattr(P, "get_pool", lambda: pg._pool)
    async def rate(*a, **k):
        return True, 10
    monkeypatch.setattr(P.vk, "rate_check", rate)
    async def geo(ip):
        return {"country": "India", "city": "Mumbai"}
    async def rev(lat, lon):
        return {}
    monkeypatch.setattr(P, "_geo_lookup", geo)
    monkeypatch.setattr(P, "_reverse_geocode", rev)
    return pg


def _page(pg, published=True):
    async def go(pool):
        owner = await pool.fetchval("INSERT INTO auth_users (email, email_normalized) VALUES ('o@x.in','o@x.in') RETURNING id")
        pid = await pool.fetchval(
            "INSERT INTO published_pages (slug, title, content_type, content, metadata, created_by, is_published) "
            "VALUES ('doc', 'Doc', 'doc', '', '{}'::jsonb, $1, $2) RETURNING id", owner, published)
        return str(pid), str(owner)
    return pg.run(go)


def test_engagement_updates_the_view_and_the_owner_sees_it(env):
    pid, owner = _page(env)

    async def go(pool):
        env._pool = pool
        await P.public_log_view("doc", P.LogViewBody(session_key="abc123", screen_width=1440), _req())
        await asyncio.sleep(0.15)   # the view insert is fire-and-forget
        # heartbeat, then a fuller final beacon: the beacon's totals win
        await P.public_log_engagement("doc", P.EngagementBody(session_key="abc123", active_ms=5000, total_ms=6000, max_scroll=40), _req())
        await asyncio.sleep(0.1)
        await P.public_log_engagement("doc", P.EngagementBody(
            session_key="abc123", active_ms=42000, total_ms=61000, max_scroll=100, reached_end=True,
            copy_count=2, copy_chars=321, copy_samples=["The retainer is 1.6 lakh", "x" * 400],
            print_count=1, hidden_count=1), _req())
        await asyncio.sleep(0.15)
        row = await pool.fetchrow("SELECT session_key, engagement FROM page_views WHERE page_id=$1", pid)
        return row
    row = env.run(go)
    assert row["session_key"] == "abc123"
    eng = row["engagement"] if isinstance(row["engagement"], dict) else json.loads(row["engagement"])
    assert eng["active_ms"] == 42000 and eng["total_ms"] == 61000 and eng["max_scroll"] == 100
    assert eng["reached_end"] is True and eng["copy_count"] == 2 and eng["copy_chars"] == 321
    assert eng["print_count"] == 1 and eng["copy_samples"][0] == "The retainer is 1.6 lakh"
    assert len(eng["copy_samples"][1]) == 280          # a long sample is cut


def test_insights_aggregate_engagement(env):
    from types import SimpleNamespace as NS
    pid, owner = _page(env)

    async def go(pool):
        env._pool = pool
        for sk, active, scroll, copies, end in [("a", 30000, 100, 2, True), ("b", 10000, 50, 0, False), ("c", 50000, 90, 1, True)]:
            await P.public_log_view("doc", P.LogViewBody(session_key=sk), _req(ip=f"203.0.113.{ord(sk)}"))
        await asyncio.sleep(0.2)
        for sk, active, scroll, copies, end in [("a", 30000, 100, 2, True), ("b", 10000, 50, 0, False), ("c", 50000, 90, 1, True)]:
            await P.public_log_engagement("doc", P.EngagementBody(session_key=sk, active_ms=active, max_scroll=scroll, copy_count=copies, reached_end=end), _req())
        await asyncio.sleep(0.2)
        req = NS(state=NS(auth_user_id=owner, auth_role="editor"))
        return await P.page_insights(pid, req, "editor")
    out = env.run(go)
    assert out["engaged"] == 3 and out["avg_active_ms"] == 30000
    assert out["read_to_end"] == 2 and out["copy_sessions"] == 2 and out["copy_total"] == 3


def test_visitors_group_by_visitor_and_sections_notify(env):
    from types import SimpleNamespace as NS
    pid, owner = _page(env)

    async def go(pool):
        env._pool = pool
        # same visitor, two opens; a second visitor once
        await P.public_log_view("doc", P.LogViewBody(session_key="s1", visitor_id="vA"), _req("1.1.1.1"))
        await P.public_log_view("doc", P.LogViewBody(session_key="s2", visitor_id="vA"), _req("1.1.1.1"))
        await P.public_log_view("doc", P.LogViewBody(session_key="s3", visitor_id="vB"), _req("2.2.2.2"))
        await asyncio.sleep(0.25)
        await P.public_log_engagement("doc", P.EngagementBody(session_key="s1", active_ms=25000, max_scroll=60,
            sections={"h-intro": 9000, "h-pricing": 6000}), _req())
        await P.public_log_engagement("doc", P.EngagementBody(session_key="s2", active_ms=30000, max_scroll=100,
            reached_end=True, copy_count=1, sections={"h-pricing": 20000}), _req())
        await P.public_log_engagement("doc", P.EngagementBody(session_key="s3", active_ms=4000, max_scroll=20), _req())
        await asyncio.sleep(0.3)
        req = NS(state=NS(auth_user_id=owner, auth_role="editor"))
        vis = await P.page_visitors(pid, req, 100, 0, "editor")
        ins = await P.page_insights(pid, req, "editor")
        reads = await pool.fetchval("SELECT count(*) FROM notifications WHERE kind='page_read'")
        return vis, ins, reads
    vis, ins, reads = env.run(go)
    assert vis["total"] == 2
    va = next(v for v in vis["items"] if v["visits"] == 2)
    assert va["active_ms"] == 55000 and va["max_scroll"] == 100 and va["reached_end"] is True and va["copies"] == 1
    secs = {s["id"]: s["ms"] for s in ins["sections"]}
    assert secs["h-pricing"] == 26000 and secs["h-intro"] == 9000
    # engaged reads (s1 15s, s2 reached end) notify once each; s3 (4s) does not
    assert reads == 2
