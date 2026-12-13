import time

import pytest

from conftest import auth
from hermes_mobile_bridge.app import API_VERSION
from hermes_mobile_bridge.db import hash_secret

pytestmark = pytest.mark.anyio

PROTECTED = [
    ("GET", "/health"),
    ("GET", "/sessions"),
    ("POST", "/sessions"),
    ("GET", "/sessions/s1/messages"),
    ("POST", "/sessions/s1/messages"),
    ("POST", "/sessions/s1/cancel"),
]


@pytest.mark.parametrize("method,path", PROTECTED)
async def test_unpaired_rejected_401(client, fake, method, path):
    for headers in ({}, auth("not-a-real-token"), {"Authorization": "Basic Zm9vOmJhcg=="}):
        r = await client.request(method, path, headers=headers, json={"message": "hi"})
        assert r.status_code == 401, (method, path, headers)
        assert r.headers["www-authenticate"] == "Bearer"
    assert fake.requests == [], "unauthenticated calls must never reach Hermes"


async def test_pair_code_single_use(client, store):
    u = store.get_or_create_user("alice")
    code = store.create_pair_code(u["id"], 600)
    r1 = await client.post("/pair", json={"code": code, "device_name": "pixel"})
    assert r1.status_code == 200
    assert r1.json()["user"] == "alice"
    r2 = await client.post("/pair", json={"code": code, "device_name": "attacker"})
    assert r2.status_code == 401
    assert r2.json()["error"]["code"] == "invalid_code"
    assert len(store.list_devices()) == 1


async def test_pair_code_tolerates_formatting(client, store):
    u = store.get_or_create_user("alice")
    code = store.create_pair_code(u["id"], 600)
    pretty = f"{code[:5].lower()}-{code[5:]}"
    assert (await client.post("/pair", json={"code": pretty})).status_code == 200


async def test_pair_code_expires(client, store):
    u = store.get_or_create_user("alice")
    code = store.create_pair_code(u["id"], 600, now=time.time() - 601)
    r = await client.post("/pair", json={"code": code})
    assert r.status_code == 401


async def test_pair_rate_limited_after_failures(client):
    for _ in range(10):
        assert (await client.post("/pair", json={"code": "WRONGWRONG"})).status_code == 401
    assert (await client.post("/pair", json={"code": "WRONGWRONG"})).status_code == 429


async def test_token_stored_as_hash_not_plaintext(client, store, pair_device, settings):
    token = await pair_device()
    rows = store.conn.execute("SELECT token_hash FROM devices").fetchall()
    assert [r["token_hash"] for r in rows] == [hash_secret(token)]
    with open(settings.db_path, "rb") as f:
        raw = f.read()
    for suffix in ("-wal", "-shm"):
        try:
            with open(settings.db_path + suffix, "rb") as f:
                raw += f.read()
        except FileNotFoundError:
            pass
    assert token.encode() not in raw
    assert hash_secret(token).encode() in raw


async def test_token_works_and_revoke_kills_it(client, store, pair_device):
    token = await pair_device()
    assert (await client.get("/health", headers=auth(token))).status_code == 200
    (device,) = store.list_devices()
    assert store.revoke_device(device["id"])
    assert (await client.get("/health", headers=auth(token))).status_code == 401


async def test_health_reports_upstream(client, fake, pair_device):
    token = await pair_device()
    body = (await client.get("/health", headers=auth(token))).json()
    assert body["status"] == "ok"
    assert body["api_version"] == API_VERSION == 1
    assert body["upstream"]["reachable"] is True
    assert body["upstream"]["version"] == "0.19.0"
    fake.down = True
    body = (await client.get("/health", headers=auth(token))).json()
    assert body["status"] == "degraded"
    assert body["upstream"]["reachable"] is False


async def test_upstream_key_sent_not_device_token(client, fake, pair_device):
    token = await pair_device()
    await client.get("/sessions", headers=auth(token))
    assert fake.requests[-1]["auth"] == "Bearer test-upstream-key-0123456789"
    assert token not in str(fake.requests)
