"""R7: read-only monitoring credentials (hmon_...). They reach GET /health and
GET /agent/status only (an allowlist in the auth dependency), carry no user identity,
and the CLI mints/rotates/revokes/checks them. Device tokens keep working unchanged."""

import os
import re
import stat

import pytest
from fastapi.routing import APIRoute

from conftest import auth
from hermes_mobile_bridge.cli import main
from hermes_mobile_bridge.db import MONITOR_TOKEN_PREFIX, Store, hash_secret
from hermes_mobile_bridge.routes.core import MONITOR_ROUTES
from route_snapshot import flat_routes

pytestmark = pytest.mark.anyio


def monitor(store, name="ops-healthcheck") -> str:
    _, tok = store.create_monitor_token(name)
    return tok


async def test_monitor_health_is_identity_free(client, store, pair_device):
    await pair_device("alice")  # an admin user exists; nothing of it may show
    tok = monitor(store)
    assert tok.startswith(MONITOR_TOKEN_PREFIX)
    r = await client.get("/health", headers=auth(tok))
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["credential"] == "monitor" and b["status"] == "ok" and b["upstream"]["reachable"]
    assert set(b) == {"status", "api_version", "bridge", "upstream", "credential", "rules"}
    assert "alice" not in r.text


async def test_monitor_agent_status_is_identity_free(client, store, pair_device):
    await pair_device("alice", name="alices-phone")
    tok = monitor(store)
    r = await client.get("/agent/status", headers=auth(tok))
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["credential"] == "monitor" and "commit" in b["bridge"]
    for k in ("user", "devices", "model", "jobs", "crashes"):
        assert k not in b
    assert "alice" not in r.text


async def test_device_token_health_unchanged(client, pair_device):
    tok = await pair_device("alice")
    b = (await client.get("/health", headers=auth(tok))).json()
    assert b["user"] == "alice" and "credential" not in b and "commands" in b


def _principal_routes(app):
    for r in flat_routes(app):
        if isinstance(r.original_route, APIRoute) and any(
                d.call.__name__ == "principal" for d in r.dependant.dependencies):
            for m in r.methods:
                yield m, r.path


async def test_monitor_refused_everywhere_else(app, client, store, fake):
    tok = monitor(store)
    routes = sorted(set(_principal_routes(app)))
    assert len(routes) > 30 and set(MONITOR_ROUTES) <= set(routes)
    before = len(fake.requests)
    for method, path in routes:
        if (method, path) in MONITOR_ROUTES:
            continue
        url = re.sub(r"\{[^}/]+(:path)?\}", "x1", path)
        r = await client.request(method, url, headers=auth(tok), json={})
        assert r.status_code == 403, (method, path, r.status_code)
        assert r.json()["error"]["code"] == "monitor_scope", (method, path)
    assert len(fake.requests) == before, "a refused monitor call must never reach Hermes"
    # The allowlist is exact: HEAD/POST on the allowed paths are not allowed.
    assert (await client.post("/agent/status/recheck", headers=auth(tok))).status_code == 403


async def test_revoked_and_rotated_monitor_tokens_stop_working(client, store):
    tok = monitor(store)
    assert (await client.get("/health", headers=auth(tok))).status_code == 200
    new = store.rotate_monitor_token("ops-healthcheck")
    assert new and new != tok
    assert (await client.get("/health", headers=auth(tok))).status_code == 401
    assert (await client.get("/health", headers=auth(new))).status_code == 200
    assert store.revoke_monitor_token("ops-healthcheck")
    assert (await client.get("/health", headers=auth(new))).status_code == 401
    # The name is free again after a revoke.
    again = monitor(store)
    assert (await client.get("/health", headers=auth(again))).status_code == 200


async def test_monitor_token_is_not_a_device_and_vice_versa(client, store, pair_device):
    tok = monitor(store)
    assert store.authenticate(tok) is None
    dev = await pair_device("alice")
    assert store.authenticate_monitor(dev) is None
    # A device token that happens to look like a monitor token is still only checked there.
    assert (await client.get("/health", headers=auth(MONITOR_TOKEN_PREFIX + "nope"))).status_code == 401


def test_monitor_token_stored_as_hash(store):
    tok = monitor(store)
    (h,) = [r["token_hash"] for r in store.conn.execute("SELECT token_hash FROM monitor_tokens")]
    assert h == hash_secret(tok) and tok not in h


def test_migration_is_additive_on_an_old_db(tmp_path):
    db = str(tmp_path / "old.db")
    s = Store(db)
    s.conn.execute("DROP TABLE monitor_tokens")
    s.close()
    s = Store(db)  # re-creates it
    assert s.list_monitor_tokens() == []
    s.close()


def test_cli_create_rotate_revoke_check(tmp_path, monkeypatch, capsys):
    db = str(tmp_path / "cli.db")
    monkeypatch.setenv("HERMES_MOBILE_DB", db)
    tf = tmp_path / "conf" / "healthcheck_token"
    assert main(["monitor-token", "create", "ops-healthcheck", "--token-file", str(tf)]) == 0
    out = capsys.readouterr()
    tok = tf.read_text()
    assert tok.startswith(MONITOR_TOKEN_PREFIX) and tok not in out.out + out.err
    assert stat.S_IMODE(os.stat(tf).st_mode) == 0o600
    assert main(["monitor-token", "create", "ops-healthcheck"]) == 2  # name taken
    assert main(["monitor-token", "check", "--token-file", str(tf)]) == 0

    assert main(["monitor-token", "rotate", "ops-healthcheck", "--token-file", str(tf)]) == 0
    assert tf.read_text() != tok
    assert main(["monitor-token", "rotate", "other"]) == 1
    capsys.readouterr()
    assert main(["monitor-token", "rotate", "other", "--create"]) == 0
    printed = capsys.readouterr().out.strip()
    assert printed.startswith(MONITOR_TOKEN_PREFIX)

    assert main(["monitor-token", "list"]) == 0
    assert "ops-healthcheck" in capsys.readouterr().out
    assert main(["monitor-token", "revoke", "ops-healthcheck"]) == 0
    assert main(["monitor-token", "revoke", "ops-healthcheck"]) == 1
    assert main(["monitor-token", "check", "--token-file", str(tf)]) == 1


def test_cli_check_warns_on_a_full_privilege_device_token(tmp_path, monkeypatch, capsys):
    db = str(tmp_path / "cli.db")
    monkeypatch.setenv("HERMES_MOBILE_DB", db)
    s = Store(db)
    u = s.get_or_create_user("alice")
    code = s.create_pair_code(u["id"], 600)
    _, dev_tok, _ = s.redeem_pair_code(code, "ops-healthcheck")
    s.close()
    tf = tmp_path / "healthcheck_token"
    tf.write_text(dev_tok + "\n")
    capsys.readouterr()
    assert main(["monitor-token", "check", "--token-file", str(tf)]) == 3
    err = capsys.readouterr().err
    assert "FULL-PRIVILEGE" in err and dev_tok not in err
