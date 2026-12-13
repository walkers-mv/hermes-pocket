"""Open-source hardening (security review F1-F14): listener split for /internal/*, the
bind guard, /pair limits, the admin role, self-revoke, API docs off, the body cap,
device-name sanitizing. No network, no real tailscale."""

from __future__ import annotations

import re
import sqlite3
from dataclasses import replace

import httpx
import pytest

from conftest import auth
from hermes_mobile_bridge import cli
from hermes_mobile_bridge.app import ListenerRouter, create_app
from hermes_mobile_bridge.db import Store, clean_device_name
from hermes_mobile_bridge.routes import devices as devices_mod

pytestmark = pytest.mark.anyio

NOTIFY = {"user": "alice", "kind": "alert", "title": "x", "body": "y"}


def client_for(asgi, *, peer=("127.0.0.1", 40000), base_url="http://127.0.0.1:8643"):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=asgi, client=peer), base_url=base_url)


# ------------------------------------------------------------------ F1
async def test_main_app_has_no_internal_routes_even_from_loopback(app, store, pair_device):
    await pair_device()
    async with client_for(app) as c:
        r = await c.post("/internal/notify", json=NOTIFY)
    assert r.status_code == 404
    assert store.conn.execute("SELECT COUNT(*) FROM notifications").fetchone()[0] == 0


async def test_listener_router_routes_by_the_accepting_socket(app, store, pair_device):
    await pair_device()
    routed = ListenerRouter(app, app.state.internal_app, 8644)
    # Arrived on the main listener (port 8643), from loopback, no proxy headers: still 404.
    async with client_for(routed, base_url="http://127.0.0.1:8643") as c:
        assert (await c.post("/internal/notify", json=NOTIFY)).status_code == 404
    # Arrived on the internal listener: served.
    async with client_for(routed, base_url="http://127.0.0.1:8644") as c:
        assert (await c.post("/internal/notify", json=NOTIFY)).status_code == 201
        # ... and the internal listener serves nothing else.
        assert (await c.get("/health")).status_code == 404


async def test_internal_token_is_required_when_set(settings, store, fake):
    app = create_app(replace(settings, internal_token="s3cret-internal-token"), store=store,
                     upstream_transport=httpx.MockTransport(fake))
    store.get_or_create_user("alice")
    internal = app.state.internal_app
    async with client_for(internal) as c:
        r = await c.post("/internal/notify", json=NOTIFY)
        assert r.status_code == 401 and r.json()["error"]["code"] == "unauthorized"
        r = await c.post("/internal/notify", json=NOTIFY, headers={"Authorization": "Bearer wrong"})
        assert r.status_code == 401
        r = await c.post("/internal/notify", json=NOTIFY, headers={"Authorization": "Bearer s3cret-internal-token"})
        assert r.status_code == 201
        # An hms_ bearer is not the secret: /internal/notify refuses it ...
        r = await c.post("/internal/notify", json=NOTIFY, headers={"Authorization": "Bearer hms_picker_x"})
        assert r.status_code == 401
        # ... but /internal/kanban/* passes it on to its own service-token check.
        r = await c.get("/internal/kanban/dispatch/state", headers={"Authorization": "Bearer hms_picker_x"})
        assert r.status_code == 401 and r.json()["error"]["message"] == "service token required"


async def test_no_internal_token_keeps_loopback_notify_working(app, pair_device):
    await pair_device()
    async with client_for(app.state.internal_app) as c:
        assert (await c.post("/internal/notify", json=NOTIFY)).status_code == 201


# ------------------------------------------------------------------ F2
TS = ["100.101.102.103", "fd7a:115c:a1e0::1"]


@pytest.mark.parametrize("host,ts,allow,ok", [
    ("0.0.0.0", TS, True, False),            # wildcard: never, even with the flag
    ("::", TS, True, False),
    ("127.0.0.1", TS, False, True),          # loopback behind a local TLS proxy
    ("100.101.102.103", TS, False, True),    # this node's tailscale address
    ("fd7a:115c:a1e0::1", TS, False, True),
    ("100.64.0.9", TS, False, False),        # CGNAT range but not ours
    ("192.168.1.5", TS, False, False),
    ("192.168.1.5", TS, True, True),         # explicit, loud
    ("100.64.0.9", None, False, True),       # tailscale unavailable: CGNAT fallback, warned
    ("192.168.1.5", None, False, False),
    ("not-an-ip", TS, False, False),
])
def test_check_bind(host, ts, allow, ok):
    got, messages = cli.check_bind(host, ts, allow)
    assert got is ok
    if ok and host not in ("127.0.0.1",) and host not in TS:
        assert messages and ("WARNING" in messages[0] or "warning" in messages[0])


def test_serve_refuses_non_tailscale_host(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "b.db"))
    monkeypatch.setattr(cli, "_tailscale_ips", lambda: list(TS))
    assert cli.main(["serve", "--host", "100.64.0.9"]) == 2
    assert "not one of this node's Tailscale addresses" in capsys.readouterr().err


def test_serve_allow_non_tailscale_is_documented_and_loud(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "b.db"))
    monkeypatch.setattr(cli, "_tailscale_ips", lambda: list(TS))
    help_text = cli.build_parser()._subparsers._group_actions[0].choices["serve"].format_help()
    assert "--allow-non-tailscale" in help_text and "DANGEROUS" in help_text
    ran = {}

    import uvicorn
    monkeypatch.setattr(uvicorn, "run", lambda app, **kw: ran.update(kw))
    monkeypatch.setattr(cli, "_load_app", lambda: object())
    assert cli.main(["serve", "--host", "192.168.1.5", "--allow-non-tailscale"]) == 0
    assert "cleartext" in capsys.readouterr().err
    assert ran["host"] == "192.168.1.5" and ran["access_log"] is False and ran["proxy_headers"] is False


def test_serve_internal_port_must_differ(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "b.db"))
    monkeypatch.setattr(cli, "_tailscale_ips", lambda: list(TS))
    assert cli.main(["serve", "--host", TS[0], "--port", "18999", "--internal-port", "18999"]) == 2
    assert "--internal-port must differ" in capsys.readouterr().err


# ------------------------------------------------------------------ F3
async def test_pair_body_is_capped(client, store):
    r = await client.post("/pair", content=b'{"code": "' + b"A" * 8000 + b'"}',
                          headers={"content-type": "application/json"})
    assert r.status_code == 413


async def test_pair_limit_is_per_client_and_decays(app, store, monkeypatch):
    now = [1_000_000.0]
    monkeypatch.setattr(devices_mod.time, "time", lambda: now[0])
    u = store.get_or_create_user("alice")
    async with client_for(app, peer=("100.64.0.66", 1)) as bad, client_for(app, peer=("100.64.0.7", 1)) as good:
        for _ in range(devices_mod.PAIR_FAIL_MAX - 1):
            assert (await bad.post("/pair", json={"code": "WRONGWRONG"})).status_code == 401
        # Malformed bodies count as failures too.
        assert (await bad.post("/pair", content=b"not json")).status_code == 400
        r = await bad.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})
        assert r.status_code == 429 and r.json()["error"]["code"] == "rate_limited"
        assert 0 < int(r.headers["Retry-After"]) <= devices_mod.PAIR_FAIL_WINDOW_S
        # Another client is not locked out by the first one.
        r = await good.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})
        assert r.status_code == 200 and r.json()["token"]
        # The window slides: once it passes, the first client may try again.
        now[0] += devices_mod.PAIR_FAIL_WINDOW_S + 1
        r = await bad.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})
        assert r.status_code == 200


async def test_pair_global_limit_recovers(app, store, monkeypatch):
    now = [2_000_000.0]
    monkeypatch.setattr(devices_mod.time, "time", lambda: now[0])
    monkeypatch.setattr(devices_mod, "PAIR_GLOBAL_FAIL_MAX", 5)
    u = store.get_or_create_user("alice")
    for i in range(5):
        async with client_for(app, peer=(f"100.64.1.{i}", 1)) as c:
            assert (await c.post("/pair", json={"code": "WRONGWRONG"})).status_code == 401
    async with client_for(app, peer=("100.64.2.1", 1)) as c:
        assert (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).status_code == 429
        now[0] += devices_mod.PAIR_FAIL_WINDOW_S + 1
        assert (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).status_code == 200


# ------------------------------------------------------------------ F14
@pytest.mark.parametrize("raw,clean", [
    ("Pixel\x1b[31m 8", "Pixel [31m 8"),
    ("  my\tphone\n\n2  ", "my phone 2"),
    ("x" * 100, "x" * 64),
    ("\x07\x1b", "device"),
    (None, "device"),
    (123, "123"),
])
def test_clean_device_name(raw, clean):
    assert clean_device_name(raw) == clean


async def test_pair_stores_a_clean_device_name(client, store):
    u = store.get_or_create_user("alice")
    r = await client.post("/pair", json={"code": store.create_pair_code(u["id"], 600),
                                         "device_name": "evil\x1b]0;pwned\x07phone"})
    assert r.status_code == 200
    name = store.list_devices()[0]["name"]
    assert "\x1b" not in name and "\x07" not in name


def test_devices_list_sanitizes_old_rows(tmp_path, monkeypatch, capsys):
    db = str(tmp_path / "cli.db")
    monkeypatch.setenv("HERMES_MOBILE_DB", db)
    s = Store(db)
    u = s.get_or_create_user("alice")
    s.redeem_pair_code(s.create_pair_code(u["id"], 600), "raw\x1b[2Jname")  # as an older bridge stored it
    s.close()
    assert cli.main(["devices", "list"]) == 0
    out = capsys.readouterr().out
    assert "\x1b" not in out and "raw [2Jname" in out


# ------------------------------------------------------------------ F5 / F11 admin
def test_first_user_is_admin_and_others_are_not(store):
    assert store.get_or_create_user("alice")["is_admin"] == 1
    assert store.get_or_create_user("bob", "bob")["is_admin"] == 0
    assert store.get_or_create_user("carol", "carol", admin=True)["is_admin"] == 1
    assert store.get_or_create_user("bob", admin=True)["is_admin"] == 1  # promotion


def test_migration_makes_the_earliest_user_admin(tmp_path):
    db = str(tmp_path / "old.db")
    conn = sqlite3.connect(db)
    conn.executescript("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, profile TEXT NOT NULL);"
                       "INSERT INTO users(name, profile) VALUES ('owner', 'default'), ('guest', 'guest');")
    conn.commit()
    conn.close()
    s = Store(db)
    assert s.get_user("owner")["is_admin"] == 1 and s.get_user("guest")["is_admin"] == 0
    s.close()
    s = Store(db)  # idempotent
    assert s.admin_user_ids() == [s.get_user("owner")["id"]]
    s.close()


def test_cli_pair_refuses_a_new_user_on_the_default_profile(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "cli.db"))
    assert cli.main(["pair", "--user", "alice"]) == 0  # first user: admin, default profile
    assert "admin" in capsys.readouterr().out
    assert cli.main(["pair", "--user", "bob"]) == 2
    assert "--profile" in capsys.readouterr().err
    assert cli.main(["pair", "--user", "bob", "--profile", "default"]) == 2
    assert "--share-default-profile" in capsys.readouterr().err
    assert cli.main(["pair", "--user", "bob", "--profile", "default", "--share-default-profile"]) == 0
    assert cli.main(["pair", "--user", "guest", "--profile", "guest"]) == 0
    assert cli.main(["pair", "--user", "ops", "--admin"]) == 0
    assert cli.main(["pair", "--user", "bob"]) == 0  # existing user: a new code, no questions
    s = Store(str(tmp_path / "cli.db"))
    assert [s.get_user(n)["is_admin"] for n in ("alice", "bob", "guest", "ops")] == [1, 0, 0, 1]
    s.close()


async def pair_as(client, store, name, profile=None, admin=False):
    u = store.get_or_create_user(name, profile, admin=admin)
    r = await client.post("/pair", json={"code": store.create_pair_code(u["id"], 600), "device_name": name})
    return r.json()["token"], r.json()["device_id"]


async def test_admin_flag_is_exposed(client, store):
    admin, _ = await pair_as(client, store, "alice")
    other, _ = await pair_as(client, store, "bob")
    for tok, want in ((admin, True), (other, False)):
        r = await client.get("/agent/status", headers=auth(tok))
        assert r.json()["user"]["admin"] is want
        r = await client.get("/health", headers=auth(tok))
        assert r.json()["admin"] is want


async def test_non_admin_cannot_change_rules_or_dispatch(client, store):
    await pair_as(client, store, "alice")
    bob, _ = await pair_as(client, store, "bob")  # shares the default profile, not an admin
    r = await client.put("/approval-rules", headers={**auth(bob), "If-Match": '"x"'}, json={})
    assert r.status_code == 403 and r.json()["error"]["code"] == "admin_required"
    r = await client.put("/kanban/dispatch", headers=auth(bob), json={"enabled": True})
    assert r.status_code == 403 and r.json()["error"]["code"] == "admin_required"
    r = await client.post("/kanban/dispatch/credentials/1/revoke", headers=auth(bob))
    assert r.status_code == 403 and r.json()["error"]["code"] == "admin_required"


async def test_device_revoke_rules(client, store):
    a1, a1_id = await pair_as(client, store, "alice")
    a2, a2_id = await pair_as(client, store, "alice")
    b1, b1_id = await pair_as(client, store, "bob", "bob")
    b2, b2_id = await pair_as(client, store, "bob", "bob")
    # A non-admin can't touch another user's device (looks unknown) ...
    assert (await client.delete(f"/devices/{a2_id}", headers=auth(b1))).status_code == 404
    # ... but can revoke its own other device.
    assert (await client.delete(f"/devices/{b2_id}", headers=auth(b1))).status_code == 204
    # An admin may revoke another user's device.
    assert (await client.delete(f"/devices/{b1_id}", headers=auth(a1))).status_code == 204
    assert (await client.get("/health", headers=auth(b1))).status_code == 401
    assert (await client.delete(f"/devices/{a1_id}", headers=auth(a1))).status_code == 409


# ------------------------------------------------------------------ DELETE /devices/me
async def test_devices_me_self_revoke(client, store):
    tok, did = await pair_as(client, store, "alice")
    other, _ = await pair_as(client, store, "alice")
    r = await client.delete("/devices/me", headers=auth(tok))
    assert r.status_code == 200 and r.json() == {"revoked": True, "device_id": did}
    assert (await client.get("/health", headers=auth(tok))).status_code == 401
    assert (await client.delete("/devices/me", headers=auth(tok))).status_code == 401
    assert (await client.get("/notifications", headers=auth(other))).status_code == 200


# ------------------------------------------------------------------ F6
async def test_api_docs_are_off_by_default(client):
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert (await client.get(path)).status_code == 404


async def test_api_docs_opt_in(settings, store, fake):
    app = create_app(replace(settings, api_docs=True), store=store, upstream_transport=httpx.MockTransport(fake))
    async with client_for(app) as c:
        assert (await c.get("/openapi.json")).status_code == 200
        paths = (await c.get("/openapi.json")).json()["paths"]
        assert not any(p.startswith("/internal/") for p in paths)


# ------------------------------------------------------------------ F7
async def test_body_cap_on_content_length(settings, store, fake):
    app = create_app(replace(settings, max_body_bytes=1000), store=store, upstream_transport=httpx.MockTransport(fake))
    u = store.get_or_create_user("alice")
    async with client_for(app) as c:
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).json()["token"]
        r = await c.post("/jobs/schedule-preview", headers=auth(tok), json={"schedule": "x" * 2000})
        assert r.status_code == 413 and r.json()["error"]["code"] == "too_large"
        r = await c.post("/jobs/schedule-preview", headers=auth(tok), json={"schedule": "every 1h"})
        assert r.status_code != 413


async def test_body_cap_on_a_streamed_body(settings, store, fake):
    app = create_app(replace(settings, max_body_bytes=1000), store=store, upstream_transport=httpx.MockTransport(fake))
    u = store.get_or_create_user("alice")

    async def chunks():
        for _ in range(10):
            yield b"x" * 500

    async with client_for(app) as c:
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).json()["token"]
        r = await c.post("/jobs/schedule-preview", headers={**auth(tok), "content-type": "application/json"},
                         content=chunks())  # no Content-Length: chunked
        assert r.status_code == 413


async def test_uploads_keep_their_own_cap(settings, store, fake, tmp_path):
    app = create_app(replace(settings, max_body_bytes=1000, uploads_dir=str(tmp_path / "up")), store=store,
                     upstream_transport=httpx.MockTransport(fake))
    u = store.get_or_create_user("alice")
    async with client_for(app) as c:
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).json()["token"]
        r = await c.post("/sessions/s1/uploads", headers=auth(tok),
                         files={"file": ("a.txt", b"hello " * 1000, "text/plain")})
        assert r.status_code != 413, r.text


# ------------------------------------------------------------------ F8
def test_main_module_disables_uvicorn_access_log():
    text = (cli.__file__.rsplit("/", 1)[0] + "/main.py")
    assert re.search(r'getLogger\("uvicorn.access"\)\.disabled = True', open(text).read())


async def test_internal_notify_refuses_fake_approvals(app, store, pair_device):
    await pair_device()
    async with client_for(app.state.internal_app) as c:
        r = await c.post("/internal/notify", json={**NOTIFY, "kind": "approval", "title": "Approve security update"})
    assert r.status_code == 400
    assert store.conn.execute("SELECT COUNT(*) FROM notifications").fetchone()[0] == 0
