"""Personal API keys (routers/api_keys.py): a key is a revocable sign-in."""
import httpx
from fastapi import FastAPI

import app.routers.api_keys as K
import app.routers.auth as A
from app.services import security_state as SS


def _app():
    app = FastAPI()
    app.include_router(K.router)
    return app


def test_create_use_list_and_revoke(pg, monkeypatch):
    monkeypatch.setattr(SS, "_epoch", 0)
    import app.routers.deps as DEPS
    import app.services.auth_master as AM
    for mod in (DEPS, K, AM):
        monkeypatch.setattr(mod, "get_pool", lambda: pg._pool)
    uid = pg.user("Owner")
    login = A.make_token("editor", session_bound=True)
    pg.sql("INSERT INTO auth_sessions (user_id, token_hint, expires_at, metadata) "
           "VALUES ($1, $2, NOW() + INTERVAL '1 day', '{\"login_method\":\"email\"}'::jsonb)", uid, login[:16])

    async def main(pool):
        t = httpx.ASGITransport(app=_app())
        async with httpx.AsyncClient(transport=t, base_url="http://t") as c:
            h = {"Authorization": f"Bearer {login}"}
            made = (await c.post("/api/auth/api-keys", json={"name": "Claude", "days": 30}, headers=h)).json()
            key = made["key"]
            kh = {"Authorization": f"Bearer {key}"}
            listed = (await c.get("/api/auth/api-keys", headers=kh)).json()["keys"]      # the key works
            nested = await c.post("/api/auth/api-keys", json={"name": "x"}, headers=kh)  # but cannot mint keys
            gone = await c.delete(f"/api/auth/api-keys/{made['id']}", headers=h)
            after = await c.get("/api/auth/api-keys", headers=kh)                        # revoked: refused
            return made, listed, nested.status_code, gone.status_code, after.status_code
    made, listed, nested, gone, after = pg.run(main)
    assert made["name"] == "Claude" and made["expires_in_days"] == 30
    assert [k["name"] for k in listed] == ["Claude"] and "key" not in listed[0]
    assert nested == 403 and gone == 200 and after == 401
