"""UnifiedPush sender (N1, D5): endpoint allowlist (no SSRF), exact wire bytes, drop on gone.

No network: the "ntfy server" is an httpx.MockTransport handler.
"""

import asyncio
import dataclasses
import json
import logging
import time

import httpx
import pytest

from conftest import auth
from hermes_mobile_bridge import notify
from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.notify import (LogSender, Notifier, Origin, UnifiedPushSender, check_endpoint,
                                         make_sender, parse_origins)
from test_notify import CONTENT, DATA, assert_content_free

pytestmark = pytest.mark.anyio

NTFY = "https://ntfy.tail1234.ts.net:8446"
REAL_NTFY = "https://box.tail1234.ts.net:8446"  # N2's base-url
EP = NTFY + "/upAbCdEf1234?up=1"
EP2 = NTFY + "/upZyXw9876?up=1"
ORIGINS = parse_origins([NTFY, "http://127.0.0.1:2586", "http://100.101.102.103:2586", REAL_NTFY])


@pytest.fixture
def up_app(settings, store, fake, push):
    s = dataclasses.replace(settings, push_origins=(NTFY, "http://127.0.0.1:2586", "http://100.101.102.103:2586",
                                                       REAL_NTFY))
    return create_app(s, store=store, upstream_transport=httpx.MockTransport(fake), push_sender=push)


@pytest.fixture
async def up_client(up_app):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=up_app), base_url="http://bridge") as c:
        yield c


@pytest.fixture
def up_pair(store, up_client):
    async def _pair(user="alice", profile=None, name="pixel"):
        u = store.get_or_create_user(user, profile)
        code = store.create_pair_code(u["id"], 600)
        r = await up_client.post("/pair", json={"code": code, "device_name": name})
        assert r.status_code == 200, r.text
        return r.json()["token"]
    return _pair


async def register(c, token, endpoint):
    return await c.post("/devices/push-token", headers=auth(token),
                        json={"token": endpoint, "platform": "unifiedpush", "device_name": "pixel"})


class FakeNtfy:
    """Records every request; `status`/`hang`/`location` shape the reply per URL."""

    def __init__(self, status=200):
        self.sent: list[httpx.Request] = []
        self.status: dict[str, int] = {}
        self.default = status
        self.hang: set[str] = set()
        self.location: dict[str, str] = {}

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.sent.append(request)
        url = str(request.url)
        if url in self.hang:
            await asyncio.Event().wait()  # never answers
        headers = {"Location": self.location[url]} if url in self.location else {}
        return httpx.Response(self.status.get(url, self.default), headers=headers, json={"id": "m1"})


def sender_for(store, ntfy, **kw):
    return UnifiedPushSender(store, ORIGINS, transport=httpx.MockTransport(ntfy), **kw)


def endpoints(store):
    return [r["token"] for r in store.conn.execute("SELECT token FROM push_tokens ORDER BY device_id")]


# ------------------------------------------------------------- registration
@pytest.mark.parametrize("endpoint", [
    EP,
    REAL_NTFY + "/upAb12Cd34Ef56?up=1",                # the exact shape the app sends (N0 spike)
    REAL_NTFY + "/upAb12Cd34Ef56",                     # no query is fine too
    REAL_NTFY + "/up" + "a" * 8 + "?up=1",             # 8..64 alnum
    REAL_NTFY + "/up" + "Z9" * 32 + "?up=1",
    NTFY + "/upQwErTy123456",
    "https://NTFY.tail1234.ts.net:8446/upQwErTy123456",          # host case-insensitive
    "http://127.0.0.1:2586/upQwErTy123456?up=1",                  # self-hosted ntfy on loopback
    "http://100.101.102.103:2586/upQwErTy123456",                 # tailnet IP over http
])
async def test_allowlisted_endpoint_is_stored(up_client, up_pair, store, endpoint, caplog):
    caplog.set_level(logging.DEBUG)
    token = await up_pair()
    r = await register(up_client, token, endpoint)
    assert r.status_code == 200, r.text
    assert r.json() == {"registered": True, "platform": "unifiedpush", "rotated": False}
    assert endpoints(store) == [endpoint]
    assert "upQwErTy" not in caplog.text and "upAbCdEf" not in caplog.text  # the topic URL is never logged


BAD = [
    ("https://evil.example/upQwErTy123456", "origin_not_allowed"),                       # other host
    ("https://ntfy.tail1234.ts.net/upQwErTy123456", "origin_not_allowed"),               # other port (443)
    ("https://ntfy.tail1234.ts.net:8447/upQwErTy123456", "origin_not_allowed"),
    ("https://ntfy.tail1234.ts.net.evil.example:8446/upQwErTy123456", "origin_not_allowed"),
    ("http://ntfy.tail1234.ts.net:8446/upQwErTy123456", "http_to_public_host"),          # downgrade
    ("http://203.0.113.5:2586/upQwErTy123456", "http_to_public_host"),                   # http to a public host
    ("http://127.0.0.1:2587/upQwErTy123456", "origin_not_allowed"),                      # loopback, other port
    ("http://127.0.0.2:2586/upQwErTy123456", "origin_not_allowed"),
    ("http://100.101.102.104:2586/upQwErTy123456", "origin_not_allowed"),
    ("http://[::1]:2586/upQwErTy123456", "origin_not_allowed"),
    ("https://user:pw@ntfy.tail1234.ts.net:8446/upQwErTy123456", "bad_authority"),       # userinfo
    ("https://ntfy.tail1234.ts.net:8446@evil.example/upQwErTy123456", "bad_authority"),
    ("https://evil.example@ntfy.tail1234.ts.net:8446/upQwErTy123456", "bad_authority"),
    ("https://ntfy.tail1234.ts.net:8446\\@evil.example/upQwErTy123456", "bad_characters"),
    ("https://ntfy.tail1234.ts.net:8446/up QwErTy123456", "bad_characters"),
    ("https://ntfy.tail1234.ts.net:8446/upQwErTy123456\n", "bad_characters"),
    ("https://ntfy.tail1234.ts.net:8446/upQwErTy12345é", "bad_characters"),
    ("https://ntfy.tail1234.ts.net:8446/upQwErTy123456#frag", "fragment"),
    ("https://ntfy.tail1234.ts.net:8446/", "not_an_up_topic"),
    ("https://ntfy.tail1234.ts.net:8446", "not_an_up_topic"),
    ("https://ntfy.sh/upAb12Cd34Ef56?up=1", "origin_not_allowed"),           # public ntfy (spike step-2 mistake)
    (REAL_NTFY + "/v1/account?up=1", "not_an_up_topic"),                      # ntfy's own API
    (REAL_NTFY + "/v1/publish", "not_an_up_topic"),
    (REAL_NTFY + "/mytopic", "not_an_up_topic"),                              # not an up* topic
    (REAL_NTFY + "/upAb12Cd34Ef56/json", "not_an_up_topic"),                  # subscribe path
    (REAL_NTFY + "/upAb12Cd34Ef56/auth", "not_an_up_topic"),
    (REAL_NTFY + "/up1234567", "not_an_up_topic"),                            # 7: too short
    (REAL_NTFY + "/up" + "a" * 65, "not_an_up_topic"),
    (REAL_NTFY + "/upAb12Cd_4Ef56?up=1", "not_an_up_topic"),
    (REAL_NTFY + "/upAb12Cd%34Ef56?up=1", "not_an_up_topic"),
    (REAL_NTFY + "/upAb12Cd34Ef56?up=1&title=x", "bad_query"),               # ntfy query params
    (REAL_NTFY + "/upAb12Cd34Ef56?up=0", "bad_query"),
    (REAL_NTFY + "/upAb12Cd34Ef56?", "bad_query"),
    (REAL_NTFY + "/upAb12Cd34Ef56?message=hi", "bad_query"),
    ("https://ntfy.tail1234.ts.net:99999/upQwErTy123456", "unparseable"),
    ("ftp://ntfy.tail1234.ts.net:8446/upQwErTy123456", "bad_scheme"),
    ("file:///etc/passwd", "bad_scheme"),
    ("javascript:alert(1)", "bad_scheme"),
    ("//ntfy.tail1234.ts.net:8446/upQwErTy123456", "bad_scheme"),
    ("https:///upQwErTy123456", "bad_authority"),
    ("https://" + "a" * 1000, "bad_length"),
]


@pytest.mark.parametrize("endpoint,reason", BAD)
async def test_endpoint_outside_the_allowlist_is_rejected(up_client, up_pair, store, endpoint, reason, caplog):
    caplog.set_level(logging.DEBUG)
    token = await up_pair()
    r = await register(up_client, token, endpoint)
    assert r.status_code == 400
    assert r.json()["error"]["code"] in ("invalid_push_endpoint", "invalid_request")
    assert endpoint not in r.text and endpoint not in caplog.text
    assert endpoints(store) == []
    if not endpoint.endswith("\n"):  # isprintable() fails earlier in the route for \n
        assert check_endpoint(endpoint, ORIGINS) == reason


async def test_no_allowlist_means_no_unifiedpush(client, pair_device, store):
    token = await pair_device()  # default settings: HERMES_MOBILE_PUSH_ORIGINS unset
    r = await register(client, token, EP)
    assert r.status_code == 400 and "unifiedpush_not_configured" in r.text
    assert endpoints(store) == []


def test_allowlist_entries_must_be_bare_safe_origins(caplog):
    got = parse_origins([" https://ntfy.tail1234.ts.net:8446 ", "https://ntfy.tail1234.ts.net:8446/",
                         "http://ntfy.example.com",          # http to a public host
                         "https://ntfy.example.com/sub",      # a path is not an origin
                         "https://ntfy.example.com/?x=1",
                         "https://u@ntfy.example.com",
                         "ntfy.example.com", "", "http://localhost:2586", "http://[::1]:2586"])
    assert got == (Origin("https", "ntfy.tail1234.ts.net", 8446), Origin("http", "localhost", 2586),
                   Origin("http", "::1", 2586))
    assert caplog.text.count("push origin_rejected") == 5
    assert "ntfy.example.com" not in caplog.text  # reason only


def test_env_allowlist_reaches_settings(monkeypatch):
    from hermes_mobile_bridge.config import Settings
    monkeypatch.setenv("HERMES_MOBILE_PUSH_ORIGINS", f"{NTFY}, http://127.0.0.1:2586 ,")
    assert Settings.from_env().push_origins == (NTFY, "http://127.0.0.1:2586")


# ----------------------------------------------------------------- privacy
async def test_privacy_unifiedpush_wire_bytes_are_exactly_event_id_and_kind(up_client, up_pair, store):
    """The real HTTP request UnifiedPushSender puts on the wire, for every kind."""
    await register(up_client, await up_pair(), EP)
    await up_client.post("/devices/push-token", headers=auth(await up_pair(name="old")),
                         json={"token": "fcm-tok", "platform": "fcm"})  # not a UnifiedPush target
    ntfy = FakeNtfy()
    n = Notifier(store, sender_for(store, ntfy))
    user = store.get_user("alice")
    eids = {}
    for kind in notify.KINDS:
        eids[kind] = n.create(user_id=user["id"], kind=kind, title=CONTENT["title"], body=CONTENT["body"],
                              data=DATA)
    await n.drain()

    assert len(ntfy.sent) == len(notify.KINDS)  # one per kind, to the UnifiedPush endpoint only
    by_kind = {}
    for req in ntfy.sent:
        assert req.method == "POST" and str(req.url) == EP
        eid = json.loads(req.content)["event_id"]
        kind = json.loads(req.content)["kind"]
        by_kind[kind] = eid
        # Byte-for-byte: nothing but the two fields, no whitespace, no extras.
        assert req.content == b'{"event_id":"' + eid.encode() + b'","kind":"' + kind.encode() + b'"}'
        assert notify.EVENT_ID_RE.match(eid)
        # Headers: only transport ones. No ntfy Title/Message/Tags/etc. headers.
        assert {k.lower() for k in req.headers} <= {"host", "accept", "accept-encoding", "connection",
                                                     "user-agent", "content-length", "content-type"}
        assert req.headers["content-type"] == "application/json"
        assert "authorization" not in {k.lower() for k in req.headers}
        assert_content_free(req.content.decode() + str(req.url)
                            + "".join(f"{k}:{v}" for k, v in req.headers.items()))
    assert by_kind == eids


async def test_privacy_unifiedpush_logs_carry_no_content_or_endpoint(up_client, up_pair, store, caplog):
    caplog.set_level(logging.DEBUG)
    await register(up_client, await up_pair(), EP)
    ntfy = FakeNtfy()
    n = Notifier(store, sender_for(store, ntfy))
    for kind in notify.KINDS:
        n.create(user_id=1, kind=kind, title=CONTENT["title"], body=CONTENT["body"], data=DATA)
    await n.drain()
    assert caplog.text.count("push sent sender=unifiedpush") == len(notify.KINDS)
    assert_content_free(caplog.text)
    assert "upAbCdEf1234" not in caplog.text and "ntfy.tail1234" not in caplog.text


def test_unifiedpush_body_has_no_room_for_content():
    import inspect
    assert list(inspect.signature(notify.up_body).parameters) == ["event_id", "kind"]
    assert list(inspect.signature(UnifiedPushSender.send).parameters) == ["self", "event_id", "kind", "user"]
    assert notify.up_body("e" * 22, "brief") == b'{"event_id":"' + b"e" * 22 + b'","kind":"brief"}'


# ------------------------------------------------------------ delivery edge
@pytest.mark.parametrize("status", [404, 410])
async def test_gone_drops_the_endpoint(up_client, up_pair, store, status):
    await register(up_client, await up_pair(), EP)
    await register(up_client, await up_pair(name="tablet"), EP2)
    ntfy = FakeNtfy()
    ntfy.status[EP] = status
    n = Notifier(store, sender_for(store, ntfy))
    eid = n.create(user_id=1, kind="alert", title="t", body="b", data={})
    await n.drain()
    assert endpoints(store) == [EP2]  # only the gone one is dropped
    assert store.get_notification(1, eid) is not None  # the content is kept either way


@pytest.mark.parametrize("status", [400, 429, 500, 503])
async def test_other_errors_keep_the_endpoint(up_client, up_pair, store, status):
    await register(up_client, await up_pair(), EP)
    ntfy = FakeNtfy(status=status)
    n = Notifier(store, sender_for(store, ntfy))
    n.create(user_id=1, kind="alert", title="t", body="b", data={})
    await n.drain()
    assert endpoints(store) == [EP]


@pytest.mark.parametrize("status", [301, 302, 307, 308])
async def test_redirects_are_not_followed(up_client, up_pair, store, status, caplog):
    await register(up_client, await up_pair(), EP)
    ntfy = FakeNtfy()
    ntfy.status[EP] = status
    ntfy.location[EP] = "https://evil.example/steal"
    n = Notifier(store, sender_for(store, ntfy))
    n.create(user_id=1, kind="alert", title="t", body="b", data={})
    await n.drain()
    assert [str(r.url) for r in ntfy.sent] == [EP]  # exactly one request, to the endpoint
    assert endpoints(store) == [EP]
    assert f"status={status}" in caplog.text and "evil" not in caplog.text


async def test_timeout_does_not_block_creation_or_other_devices(up_client, up_pair, store, caplog):
    await register(up_client, await up_pair(), EP)
    await register(up_client, await up_pair(name="tablet"), EP2)
    ntfy = FakeNtfy()
    ntfy.hang.add(EP)  # this endpoint never answers
    n = Notifier(store, sender_for(store, ntfy, timeout_s=0.3))
    t0 = time.monotonic()
    eid = n.create(user_id=1, kind="alert", title="t", body="b", data={})
    assert time.monotonic() - t0 < 0.05 and eid  # create() returns without waiting on the push
    await asyncio.sleep(0.05)
    assert EP2 in [str(r.url) for r in ntfy.sent]  # the healthy device already got its ping
    await asyncio.wait_for(n.drain(), 2)
    assert time.monotonic() - t0 < 1.5  # the hang was cut off by the wall-clock limit
    assert "push failed sender=unifiedpush" in caplog.text and "TimeoutError" in caplog.text
    assert endpoints(store) == [EP, EP2]  # a timeout is not "gone"


async def test_connect_error_is_logged_not_raised(up_client, up_pair, store, caplog):
    await register(up_client, await up_pair(), EP)

    def refuse(request):
        raise httpx.ConnectError("refused", request=request)

    n = Notifier(store, UnifiedPushSender(store, ORIGINS, transport=httpx.MockTransport(refuse)))
    eid = n.create(user_id=1, kind="alert", title="t", body="b", data={})
    await n.drain()
    assert "ConnectError" in caplog.text and store.get_notification(1, eid) is not None


async def test_allowlist_is_rechecked_at_send_time(up_client, up_pair, store, caplog):
    """An endpoint stored under an older, wider allowlist is not sent to."""
    await register(up_client, await up_pair(), EP)
    ntfy = FakeNtfy()
    narrower = parse_origins(["http://127.0.0.1:2586"])
    n = Notifier(store, UnifiedPushSender(store, narrower, transport=httpx.MockTransport(ntfy)))
    n.create(user_id=1, kind="alert", title="t", body="b", data={})
    await n.drain()
    assert ntfy.sent == [] and "reason=origin_not_allowed" in caplog.text


async def test_only_the_users_own_endpoints_are_pinged(up_client, up_pair, store):
    await register(up_client, await up_pair("alice"), EP)
    await register(up_client, await up_pair("guest", profile="guest"), EP2)
    ntfy = FakeNtfy()
    n = Notifier(store, sender_for(store, ntfy))
    n.create(user_id=store.get_user("guest")["id"], kind="alert", title="t", body="b", data={})
    await n.drain()
    assert [str(r.url) for r in ntfy.sent] == [EP2]


async def test_revoked_device_gets_nothing(up_client, up_pair, store):
    await register(up_client, await up_pair(), EP)
    store.revoke_device(store.conn.execute("SELECT device_id FROM push_tokens").fetchone()["device_id"])
    ntfy = FakeNtfy()
    n = Notifier(store, sender_for(store, ntfy))
    n.create(user_id=1, kind="alert", title="t", body="b", data={})
    await n.drain()
    assert ntfy.sent == []


async def test_proxy_env_is_ignored(store, monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://evil.example:3128")
    sender = UnifiedPushSender(store, ORIGINS)
    assert sender.client._mounts == {}  # trust_env=False: no proxy mounts
    assert sender.client.follow_redirects is False
    await sender.aclose()


# ---------------------------------------------------------- sender choice
def test_make_sender_picks_unifiedpush_when_configured(store, monkeypatch):
    monkeypatch.delenv("GOOGLE_APPLICATION_CREDENTIALS", raising=False)
    s = make_sender(store, ORIGINS)
    assert isinstance(s, UnifiedPushSender) and s.origins == ORIGINS
    assert isinstance(make_sender(store, ()), LogSender)
    asyncio.run(s.aclose())


async def test_health_reports_the_live_sender(settings, store, fake, monkeypatch):
    monkeypatch.delenv("GOOGLE_APPLICATION_CREDENTIALS", raising=False)
    for origins, name in [((NTFY,), "unifiedpush"), ((), "log"), (("http://ntfy.example.com",), "log")]:
        app = create_app(dataclasses.replace(settings, push_origins=origins), store=store,
                         upstream_transport=httpx.MockTransport(fake))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bridge") as c:
            u = store.get_or_create_user("alice", None)
            code = store.create_pair_code(u["id"], 600)
            token = (await c.post("/pair", json={"code": code, "device_name": "p"})).json()["token"]
            assert (await c.get("/health", headers=auth(token))).json()["push"] == {"sender": name}
        await app.state.bridge.notifier.drain()


def test_httpx_request_lines_dropped_only_for_push_origins(store):
    sender = UnifiedPushSender(store, ORIGINS)
    f = notify._PUSH_URL_FILTER

    def rec(url):
        return logging.LogRecord("httpx", logging.INFO, __file__, 1, 'HTTP Request: %s %s "%s %d %s"',
                                 ("POST", httpx.URL(url), "HTTP/1.1", 200, "OK"), None)
    assert f.filter(rec(EP)) is False
    assert f.filter(rec("http://127.0.0.1:2586/upQwErTy123456")) is False
    assert f.filter(rec("http://127.0.0.1:8642/p/default/api/sessions")) is True  # upstream lines stay
    asyncio.run(sender.aclose())


# ------------------------------------------------- RFC 8291 keys (N0 spike)
P256DH = "BOr" + "A" * 84  # 87 chars -> 65 bytes, first byte 0x04
AUTH = "q83" + "A" * 19    # 22 chars -> 16 bytes


def test_key_vectors_are_the_right_size():
    import base64
    raw = base64.urlsafe_b64decode(P256DH + "=")
    assert len(raw) == 65 and raw[0] == 4
    assert len(base64.urlsafe_b64decode(AUTH + "==")) == 16


async def test_optional_keys_are_stored_and_never_logged(up_client, up_pair, store, caplog):
    caplog.set_level(logging.DEBUG)
    token = await up_pair()
    ep = REAL_NTFY + "/upAb12Cd34Ef56?up=1"
    r = await up_client.post("/devices/push-token", headers=auth(token),
                             json={"token": ep, "platform": "unifiedpush", "device_name": "pixel",
                                   "p256dh": P256DH, "auth": AUTH})
    assert r.status_code == 200, r.text
    row = store.conn.execute("SELECT token, p256dh, auth FROM push_tokens").fetchone()
    assert (row["token"], row["p256dh"], row["auth"]) == (ep, P256DH, AUTH)  # query kept verbatim
    assert P256DH not in caplog.text and AUTH not in caplog.text
    # Re-registering without keys clears them (the keys belong to that endpoint).
    await register(up_client, token, ep)
    row = store.conn.execute("SELECT p256dh, auth FROM push_tokens").fetchone()
    assert (row["p256dh"], row["auth"]) == (None, None)


async def test_keys_do_not_change_the_plaintext_wire_body(up_client, up_pair, store):
    """Encryption is a later hardening item (t4): with keys stored, the body is still plaintext."""
    ep = REAL_NTFY + "/upAb12Cd34Ef56?up=1"
    await up_client.post("/devices/push-token", headers=auth(await up_pair()),
                         json={"token": ep, "platform": "unifiedpush", "p256dh": P256DH, "auth": AUTH})
    ntfy = FakeNtfy()
    n = Notifier(store, sender_for(store, ntfy))
    eid = n.create(user_id=1, kind="approval", title="t", body="b", data={})
    await n.drain()
    [req] = ntfy.sent
    assert req.method == "POST" and str(req.url) == ep  # ?up=1 kept; no GET discovery first
    assert req.content == b'{"event_id":"' + eid.encode() + b'","kind":"approval"}'
    assert "content-encoding" not in {k.lower() for k in req.headers}


@pytest.mark.parametrize("extra", [
    {"p256dh": P256DH},                                   # one without the other
    {"auth": AUTH},
    {"p256dh": P256DH[:-4], "auth": AUTH},                # wrong length
    {"p256dh": "Bw" + P256DH[2:], "auth": AUTH},          # first byte 0x07: not an uncompressed point
    {"p256dh": P256DH, "auth": AUTH + "AAAA"},
    {"p256dh": P256DH.replace("A", "+", 1), "auth": AUTH},  # standard, not url-safe, base64
    {"p256dh": 123, "auth": AUTH},
    {"p256dh": P256DH, "auth": "q83!" + "A" * 18},
])
async def test_bad_keys_are_rejected(up_client, up_pair, store, extra):
    token = await up_pair()
    r = await up_client.post("/devices/push-token", headers=auth(token),
                             json={"token": EP, "platform": "unifiedpush", **extra})
    assert r.status_code == 400 and endpoints(store) == []


async def test_keys_only_for_unifiedpush(up_client, up_pair, store):
    r = await up_client.post("/devices/push-token", headers=auth(await up_pair()),
                             json={"token": "fcm-tok", "platform": "fcm", "p256dh": P256DH, "auth": AUTH})
    assert r.status_code == 400 and endpoints(store) == []


def test_old_db_gets_the_key_columns(tmp_path):
    import sqlite3
    from hermes_mobile_bridge.db import Store
    path = str(tmp_path / "old.db")
    c = sqlite3.connect(path)
    c.executescript("CREATE TABLE push_tokens (device_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, "
                    "platform TEXT NOT NULL, token TEXT NOT NULL UNIQUE, device_name TEXT NOT NULL, "
                    "updated_at REAL NOT NULL); INSERT INTO push_tokens VALUES (1,1,'fcm','t','d',0);")
    c.close()
    s = Store(path)
    cols = {r["name"] for r in s.conn.execute("PRAGMA table_info(push_tokens)")}
    assert {"p256dh", "auth"} <= cols
    assert s.conn.execute("SELECT token, p256dh FROM push_tokens").fetchone()[:] == ("t", None)
    s.close()
    Store(path).close()  # idempotent


# ------------------------------------------- DELETE /devices/push-token (t4, option a)
async def test_delete_removes_only_the_calling_devices_endpoint(up_client, up_pair, store, caplog):
    caplog.set_level(logging.DEBUG)
    me = await up_pair("alice", name="pixel")
    my_tablet = await up_pair("alice", name="tablet")
    guest = await up_pair("guest", profile="guest", name="guest-phone")
    await register(up_client, me, EP)
    await register(up_client, my_tablet, EP2)
    other = REAL_NTFY + "/upGuEsT9876543?up=1"
    await register(up_client, guest, other)
    r = await up_client.delete("/devices/push-token", headers=auth(me))
    assert r.status_code == 204 and r.content == b""
    assert sorted(endpoints(store)) == sorted([EP2, other])  # same user's other device, other user: untouched
    assert "push_token deleted" in caplog.text and "upAbCdEf" not in caplog.text
    # And the deleted device is no longer pinged.
    ntfy = FakeNtfy()
    n = Notifier(store, sender_for(store, ntfy))
    n.create(user_id=store.get_user("alice")["id"], kind="alert", title="t", body="b", data={})
    await n.drain()
    assert [str(x.url) for x in ntfy.sent] == [EP2]


async def test_delete_is_idempotent_and_204_when_nothing_stored(up_client, up_pair, store):
    token = await up_pair()
    assert (await up_client.delete("/devices/push-token", headers=auth(token))).status_code == 204
    await register(up_client, token, EP)
    for _ in range(2):
        assert (await up_client.delete("/devices/push-token", headers=auth(token))).status_code == 204
    assert endpoints(store) == []
    # Re-registering after a delete works.
    assert (await register(up_client, token, EP)).status_code == 200 and endpoints(store) == [EP]


async def test_delete_removes_fcm_tokens_too(up_client, up_pair, store):
    token = await up_pair()
    await up_client.post("/devices/push-token", headers=auth(token), json={"token": "fcm-1", "platform": "fcm"})
    assert (await up_client.delete("/devices/push-token", headers=auth(token))).status_code == 204
    assert endpoints(store) == []


async def test_delete_needs_a_live_device_token(up_client, up_pair, store):
    victim = await up_pair()
    await register(up_client, victim, EP)
    assert (await up_client.delete("/devices/push-token")).status_code == 401
    assert (await up_client.delete("/devices/push-token", headers=auth("not-a-token"))).status_code == 401
    attacker = await up_pair("guest", profile="guest")
    dev = store.conn.execute("SELECT id FROM devices ORDER BY id DESC").fetchone()["id"]
    store.revoke_device(dev)  # revoked device can't call it either
    assert (await up_client.delete("/devices/push-token", headers=auth(attacker))).status_code == 401
    assert endpoints(store) == [EP]


# --------------------------------------------- revoke drops the push token
async def test_revoke_deletes_the_push_row(up_client, up_pair, store):
    a = await up_pair(name="a")
    b = await up_pair(name="b")
    await register(up_client, a, EP)
    await register(up_client, b, EP2)
    rows = {r["token"]: r["device_id"] for r in store.conn.execute("SELECT token, device_id FROM push_tokens")}
    assert store.revoke_device(rows[EP]) is True
    assert endpoints(store) == [EP2]  # the row is gone, not just filtered out; b untouched
    assert store.revoke_device(rows[EP]) is False  # second revoke: no-op


def test_cli_revoke_drops_push_tokens(tmp_path, monkeypatch, capsys):
    from hermes_mobile_bridge.cli import main
    from hermes_mobile_bridge.db import Store
    db = str(tmp_path / "cli.db")
    monkeypatch.setenv("HERMES_MOBILE_DB", db)
    s = Store(db)
    u = s.get_or_create_user("alice")
    dev, _tok, _ = s.redeem_pair_code(s.create_pair_code(u["id"], 600), "pixel")
    s.set_push_token(s.active_device(dev), platform="unifiedpush", token=EP, device_name="pixel",
                     p256dh=P256DH, auth=AUTH)
    s.close()
    assert main(["devices", "revoke", str(dev)]) == 0
    s = Store(db)
    assert s.conn.execute("SELECT COUNT(*) FROM push_tokens").fetchone()[0] == 0
    s.close()


def test_startup_drops_rows_of_devices_revoked_by_an_older_bridge(tmp_path):
    from hermes_mobile_bridge.db import Store
    path = str(tmp_path / "old.db")
    s = Store(path)
    u = s.get_or_create_user("alice")
    dev, _tok, _ = s.redeem_pair_code(s.create_pair_code(u["id"], 600), "pixel")
    s.set_push_token(s.active_device(dev), platform="unifiedpush", token=EP, device_name="pixel")
    s.conn.execute("UPDATE devices SET revoked_at=1 WHERE id=?", (dev,))  # old revoke: row left behind
    s.close()
    s = Store(path)
    assert s.conn.execute("SELECT COUNT(*) FROM push_tokens").fetchone()[0] == 0
    s.close()
