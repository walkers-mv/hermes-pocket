"""Notifications: store, routes, run-detach trigger, push senders, and THE PAYLOAD RULE.

The payload rule (PRD P1): a push carries event_id and kind only. Content lives
in the bridge's `notifications` table and is fetched by the app over Tailscale.
"""

import asyncio
import json
import logging
import os
import re

import httpx
import pytest

from conftest import auth
from hermes_mobile_bridge.app import _UPSTREAM_ERROR
from hermes_mobile_bridge import notify
from hermes_mobile_bridge.notify import FcmSender, LogSender, NotifyUser, Notifier, make_sender
from test_runs import RUN, URL, ids, open_and_drop

pytestmark = pytest.mark.anyio

LOOPBACK = "http://127.0.0.1:8643"


def internal_client(app, *, client=("127.0.0.1", 40000), base_url=LOOPBACK):
    # F1: /internal/* is only on the internal (loopback-listener) app.
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app.state.internal_app, client=client),
                             base_url=base_url)


async def post_notify(app, **body):
    async with internal_client(app) as c:
        return await c.post("/internal/notify", json=body)


async def make(app, user="alice", kind="alert", title="t", body="b", data=None) -> str:
    r = await post_notify(app, user=user, kind=kind, title=title, body=body, data=data or {})
    assert r.status_code == 201, r.text
    return r.json()["event_id"]


def notifier(app) -> Notifier:
    return app.state.bridge.notifier


# --------------------------------------------------------------- push tokens
async def test_register_and_rotate_push_token_never_logged(client, store, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    first, second = "fcm-token-AAAA-" + "x" * 40, "fcm-token-BBBB-" + "y" * 40
    r = await client.post("/devices/push-token", headers=auth(token),
                          json={"token": first, "platform": "fcm", "device_name": "pixel 8"})
    assert r.status_code == 200 and r.json() == {"registered": True, "platform": "fcm", "rotated": False}
    r = await client.post("/devices/push-token", headers=auth(token),
                          json={"token": second, "platform": "fcm", "device_name": "pixel 8"})
    assert r.json()["rotated"] is True
    rows = store.conn.execute("SELECT * FROM push_tokens").fetchall()
    assert [(x["token"], x["device_name"]) for x in rows] == [(second, "pixel 8")]  # rotated, not added
    log_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert first not in log_text and second not in log_text and "fcm-token" not in log_text


async def test_push_token_moves_with_the_install_and_revoked_devices_get_nothing(client, store, pair_device):
    a = await pair_device("alice", name="old")
    b = await pair_device("guest", profile="guest", name="new")
    for t in (a, b):  # same app install re-paired as another user
        r = await client.post("/devices/push-token", headers=auth(t), json={"token": "tok-1", "platform": "fcm"})
        assert r.status_code == 200
    alice, guest = store.get_user("alice"), store.get_user("guest")
    assert store.push_tokens_for_user(alice["id"]) == []  # alice no longer pings that phone
    assert [r["token"] for r in store.push_tokens_for_user(guest["id"])] == ["tok-1"]
    dev = store.conn.execute("SELECT device_id FROM push_tokens").fetchone()["device_id"]
    store.revoke_device(dev)
    assert store.push_tokens_for_user(guest["id"]) == []


@pytest.mark.parametrize("body", [{}, {"token": "t", "platform": "gcm"}, {"token": "", "platform": "fcm"},
                                  {"token": "a\nb", "platform": "fcm"}, {"platform": "fcm"}])
async def test_push_token_rejects_bad_body(client, pair_device, body):
    token = await pair_device()
    r = await client.post("/devices/push-token", headers=auth(token), json=body)
    assert r.status_code == 400


async def test_notification_routes_need_a_device_token(client):
    for method, path in [("POST", "/devices/push-token"), ("GET", "/notifications"),
                         ("GET", "/notifications/abcdefghijklmnopqrstuv"),
                         ("POST", "/notifications/abcdefghijklmnopqrstuv/read"),
                         ("POST", "/notifications/abcdefghijklmnopqrstuv/dismiss")]:
        assert (await client.request(method, path)).status_code == 401, path


# ----------------------------------------------------------- fetch / 404s
async def test_fetch_after_ping_returns_full_content(app, client, pair_device, push):
    token = await pair_device()
    eid = await make(app, kind="brief", title="Morning brief", body="3 things today",
                     data={"session_id": "sess_1", "artifact_id": "art_1"})
    r = await client.get(f"/notifications/{eid}", headers=auth(token))
    assert r.status_code == 200
    n = r.json()
    assert (n["event_id"], n["kind"], n["title"], n["body"]) == (eid, "brief", "Morning brief", "3 things today")
    assert n["data"] == {"session_id": "sess_1", "artifact_id": "art_1"}
    assert n["read_at"] is None and n["dismissed_at"] is None and "user_id" not in n and "profile" not in n


async def test_unknown_event_id_is_404(client, pair_device):
    token = await pair_device()
    for eid in ("AAAAAAAAAAAAAAAAAAAAAA", "1", "../etc", "x" * 200):
        for method, path in [("GET", f"/notifications/{eid}"), ("POST", f"/notifications/{eid}/read"),
                             ("POST", f"/notifications/{eid}/dismiss")]:
            r = await client.request(method, path, headers=auth(token))
            assert r.status_code == 404, (method, eid)
            if r.headers.get("content-type", "").startswith("application/json") and "error" in r.json():
                assert r.json()["error"]["code"] in ("notification_not_found", "not_found")


async def test_cross_user_is_404_not_403_and_cannot_replay(app, client, store, pair_device):
    alice = await pair_device("alice")
    guest = await pair_device("guest", profile="guest")
    eid = await make(app, user="alice", title="alice only")
    for method, path in [("GET", f"/notifications/{eid}"), ("POST", f"/notifications/{eid}/read"),
                         ("POST", f"/notifications/{eid}/dismiss")]:
        r = await client.request(method, path, headers=auth(guest))
        assert r.status_code == 404 and r.json()["error"]["code"] == "notification_not_found"
    # Same answer as a made-up id: guest can't even tell the id exists.
    fake_id = (await client.get("/notifications/AAAAAAAAAAAAAAAAAAAAAA", headers=auth(guest))).json()
    assert (await client.get(f"/notifications/{eid}", headers=auth(guest))).json() == fake_id
    # Guest's attempts changed nothing, and guest's inbox doesn't list it.
    n = (await client.get(f"/notifications/{eid}", headers=auth(alice))).json()
    assert n["read_at"] is None and n["dismissed_at"] is None
    assert (await client.get("/notifications", headers=auth(guest))).json()["data"] == []


# ------------------------------------------------------------------- list
async def test_list_newest_first_filters_kind_and_since_per_user(app, client, store, pair_device):
    token = await pair_device("alice")
    guest = await pair_device("guest", profile="guest")
    e1 = await make(app, kind="alert", title="one")
    e2 = await make(app, kind="brief", title="two")
    e3 = await make(app, kind="alert", title="three")
    await make(app, user="guest", kind="alert", title="guest's")
    # Deterministic timestamps (time.time() can tie on a fast box).
    for i, e in enumerate((e1, e2, e3)):
        store.conn.execute("UPDATE notifications SET created_at=? WHERE event_id=?", (1000.0 + i, e))

    async def listed(**params):
        r = await client.get("/notifications", headers=auth(token), params=params)
        assert r.status_code == 200, r.text
        return [n["event_id"] for n in r.json()["data"]], r.json()["has_more"]

    assert await listed() == ([e3, e2, e1], False)
    assert await listed(kind="alert") == ([e3, e1], False)
    assert await listed(since=1000.0) == ([e3, e2], False)  # strictly newer than `since`
    assert await listed(kind="alert", since=1000.5) == ([e3], False)
    assert await listed(limit=2) == ([e3, e2], True)
    assert (await client.get("/notifications", headers=auth(guest))).json()["data"][0]["title"] == "guest's"
    assert len((await client.get("/notifications", headers=auth(guest))).json()["data"]) == 1
    for bad in ({"kind": "spam"}, {"since": "yesterday"}, {"limit": "many"}, {"since": "nan"}):
        assert (await client.get("/notifications", headers=auth(token), params=bad)).status_code == 400


async def test_read_and_dismiss_are_idempotent(app, client, pair_device):
    token = await pair_device()
    eid = await make(app)
    r1 = (await client.post(f"/notifications/{eid}/read", headers=auth(token))).json()
    await asyncio.sleep(0.01)
    r2 = (await client.post(f"/notifications/{eid}/read", headers=auth(token))).json()
    assert r1["read_at"] is not None and r1["read_at"] == r2["read_at"]  # first timestamp kept
    d1 = (await client.post(f"/notifications/{eid}/dismiss", headers=auth(token))).json()
    await asyncio.sleep(0.01)
    d2 = (await client.post(f"/notifications/{eid}/dismiss", headers=auth(token))).json()
    assert d1["dismissed_at"] is not None and d1["dismissed_at"] == d2["dismissed_at"]
    assert d2["read_at"] == r1["read_at"]
    # Dismissed: gone from the Inbox, still fetchable by id (e.g. a late push tap).
    assert (await client.get("/notifications", headers=auth(token))).json()["data"] == []
    assert (await client.get(f"/notifications/{eid}", headers=auth(token))).status_code == 200


# --------------------------------------------------------- /internal/notify
@pytest.mark.parametrize("peer,base_url,headers", [
    (("100.64.0.2", 5555), "http://100.100.100.100:8643", {}),     # a tailnet phone
    (("100.64.0.2", 5555), LOOPBACK, {}),                          # tailnet peer, loopback socket
    (("127.0.0.1", 5555), "http://100.100.100.100:8643", {}),      # on-box, but via the tailnet listener
    (("192.168.1.20", 5555), LOOPBACK, {}),                        # LAN
    (("127.0.0.1", 5555), LOOPBACK, {"X-Forwarded-For": "100.64.0.2"}),  # proxied (tailscale serve)
    (("127.0.0.1", 5555), LOOPBACK, {"Tailscale-User-Login": "x@example.com"}),
])
async def test_internal_notify_rejects_non_loopback_peer(app, store, pair_device, push, peer, base_url, headers):
    await pair_device()
    async with internal_client(app, client=peer, base_url=base_url) as c:
        r = await c.post("/internal/notify", headers=headers,
                         json={"user": "alice", "kind": "alert", "title": "x", "body": "y"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "loopback_only"
    assert store.conn.execute("SELECT COUNT(*) FROM notifications").fetchone()[0] == 0
    assert push.calls == []


async def test_internal_notify_rejects_a_spoofed_header_without_a_loopback_peer(app, pair_device):
    await pair_device()
    async with internal_client(app, client=("100.64.0.2", 5555)) as c:
        r = await c.post("/internal/notify", headers={"X-Forwarded-For": "127.0.0.1", "Host": "localhost"},
                         json={"user": "alice", "kind": "alert", "title": "x", "body": "y"})
    assert r.status_code == 403


async def test_internal_notify_ipv6_loopback_ok(app, pair_device):
    await pair_device()
    async with internal_client(app, client=("::1", 5555), base_url="http://[::1]:8643") as c:
        r = await c.post("/internal/notify", json={"user": "alice", "kind": "alert", "title": "x"})
    assert r.status_code == 201


@pytest.mark.parametrize("body,status", [
    ({"user": "nobody", "kind": "alert", "title": "x"}, 404),
    ({"user": "alice", "kind": "spam", "title": "x"}, 400),
    ({"user": "alice", "kind": "alert", "title": ""}, 400),
    ({"user": "alice", "kind": "alert", "title": "x", "data": {"text": "free-form content"}}, 400),
    ({"user": "alice", "kind": "alert", "title": "x", "data": {"session_id": "has spaces"}}, 400),
    ({"user": "alice", "kind": "alert", "title": "x", "data": []}, 400),
    ({"user": "alice", "kind": "alert", "title": "x" * 201}, 400),
])
async def test_internal_notify_validates(app, pair_device, push, body, status):
    await pair_device()
    r = await post_notify(app, **body)
    assert r.status_code == status
    assert push.calls == []


async def test_internal_notify_stores_then_pings(app, client, pair_device, push):
    token = await pair_device()
    eid = await make(app, kind="job_failed", title="Backup failed", data={"job_id": "job_7"})
    await notifier(app).flush()
    assert [(c["event_id"], c["kind"], c["user"].name) for c in push.calls] == [(eid, "job_failed", "alice")]
    assert (await client.get(f"/notifications/{eid}", headers=auth(token))).json()["data"] == {"job_id": "job_7"}


# ------------------------------------------------------- run-detach trigger
def notif_rows(store):
    return store.conn.execute("SELECT * FROM notifications").fetchall()


async def test_detached_terminal_run_creates_exactly_one_notification(app, client, fake, store,
                                                                      pair_device, push):
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    await notifier(app).flush()
    [n] = notif_rows(store)
    assert n["kind"] == "run_finished" and json.loads(n["data"]) == {"session_id": "s1", "run_id": RUN}
    assert n["title"] == "Hermes finished"
    assert [(c["event_id"], c["kind"]) for c in push.calls] == [(n["event_id"], "run_finished")]
    # Resume and replay, twice, from different points: no new notification.
    for after in (0, 4, 0):
        r = await client.get(URL, params={"after": after}, headers=auth(token))
        assert r.status_code == 200 and ids(r.text)
    await notifier(app).flush()
    assert len(notif_rows(store)) == 1 and len(push.calls) == 1
    # Even a second call through the hook for the same run row is deduped.
    assert notifier(app).run_finished(user_id=run.user_id, run_row=run.row, session_id="s1",
                                      run_id=RUN, status="completed") is None
    assert len(notif_rows(store)) == 1
    # And the phone can fetch it.
    r = await client.get(f"/notifications/{n['event_id']}", headers=auth(token))
    assert r.status_code == 200 and r.json()["data"]["session_id"] == "s1"


async def test_resume_while_detached_then_finish_creates_none(app, client, fake, store, pair_device, push):
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    resume = asyncio.create_task(client.get(URL, params={"after": 4}, headers=auth(token)))
    await asyncio.sleep(0.05)
    fake.gate.set()  # finishes while someone is watching again
    await asyncio.wait_for(resume, 2)
    await notifier(app).flush()
    assert notif_rows(store) == [] and push.calls == []


async def test_attached_run_and_detached_cancel_create_none(app, client, fake, store, pair_device, push):
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 200
    fake.hang = True
    run, _ = await open_and_drop(app, fake, token, session="s2")
    await client.post("/sessions/s2/cancel", headers=auth(token))
    await asyncio.wait_for(run.task, 2)
    await notifier(app).flush()
    assert notif_rows(store) == [] and push.calls == []


async def test_detached_failed_run_notifies(app, fake, store, pair_device):
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    # Upstream breaks mid-turn while nobody is attached (what pump() reports on a read error).
    run.queue.put_nowait(_UPSTREAM_ERROR)
    await asyncio.wait_for(run.task, 2)
    [n] = notif_rows(store)
    assert run.status == "failed" and n["kind"] == "run_finished" and n["title"] == "Hermes hit an error"


# -------------------------------------------------------------- PRIVACY
# Distinctive content in every field the app shows. None of it may reach a sender.
CONTENT = {
    "title": "TITLE-CANARY-7f3a your bank statement",
    "body": "BODY-CANARY-91c2 used tool read_file on /home/alice/secret.txt",
}
DATA = {"session_id": "SESS-CANARY-55e1", "artifact_id": "ART-CANARY-0b9d",
        "run_id": "RUN-CANARY-c4f8", "job_id": "JOB-CANARY-2a6e"}


def canaries() -> list[str]:
    words = [CONTENT["title"], CONTENT["body"], *DATA.values()]
    # Every fragment too, so a truncated or split copy is still caught.
    frags = {w for v in words for w in re.split(r"[\s/]+", v) if len(w) >= 6}
    return sorted(set(words) | frags | {"read_file", "secret.txt", "CANARY"})


def assert_content_free(blob: str) -> None:
    for c in canaries():
        assert c not in blob, f"content {c!r} leaked into a push payload"


def flatten(obj) -> list[str]:
    """Every key and scalar value at every depth, as strings."""
    if isinstance(obj, dict):
        return [s for k, v in obj.items() for s in [str(k), *flatten(v)]]
    if isinstance(obj, (list, tuple)):
        return [s for v in obj for s in flatten(v)]
    if hasattr(obj, "__dataclass_fields__"):
        return flatten({k: getattr(obj, k) for k in obj.__dataclass_fields__})
    return [str(obj)]


async def test_privacy_sender_receives_no_content_for_any_kind(app, client, store, pair_device, push, fake):
    token = await pair_device()
    eids = {}
    for kind in notify.KINDS:
        if kind == "approval":  # F1: only the relay mints approvals (/internal/notify refuses them)
            eids[kind] = notifier(app).create(user_id=store.get_user("alice")["id"], kind=kind,
                                              title=CONTENT["title"], body=CONTENT["body"], data=DATA)
            continue
        eids[kind] = await make(app, kind=kind, title=CONTENT["title"], body=CONTENT["body"], data=DATA)
    # run_finished also through the real detach hook.
    fake.gate, fake.gate_after = asyncio.Event(), 4
    run, _ = await open_and_drop(app, fake, token)
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    await notifier(app).flush()

    assert {c["kind"] for c in push.calls} == set(notify.KINDS)
    assert len(push.calls) == len(notify.KINDS) + 1
    for call in push.calls:
        # Exactly the three arguments of the interface, and the user is identity only.
        assert set(call) == {"event_id", "kind", "user"}
        assert set(call["user"].__dataclass_fields__) == {"id", "name"}
        assert_content_free(repr(call))
        for s in flatten(call):  # nested fields, one by one
            assert_content_free(s)
        # The detach-run ids aren't content-canaries, but must not ride along either.
        assert "s1" not in flatten(call) and RUN not in repr(call)
    # ...while the content IS in the store, for the app to fetch.
    n = (await client.get(f"/notifications/{eids['alert']}", headers=auth(token))).json()
    assert n["title"] == CONTENT["title"] and n["data"] == DATA


async def test_privacy_fcm_wire_payload_is_event_id_and_kind_only(store, pair_device, client):
    """FcmSender's real HTTP body, captured at the transport. No credentials, no network."""
    token = await pair_device()
    await client.post("/devices/push-token", headers=auth(token), json={"token": "dev-tok-1", "platform": "fcm"})
    await client.post("/devices/push-token", headers=auth(await pair_device(name="ipad")),
                      json={"token": "apns-tok", "platform": "apns"})
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json={"name": "projects/p/messages/1"})

    async def fake_access_token():
        return "ya29.fake-access-token"

    sender = FcmSender(store, project_id="demo-proj", token_provider=fake_access_token,
                       transport=httpx.MockTransport(handler))
    n = Notifier(store, sender)
    user = store.get_user("alice")
    for kind in notify.KINDS:
        n.create(user_id=user["id"], kind=kind, title=CONTENT["title"], body=CONTENT["body"], data=DATA)
    await n.drain()

    assert len(sent) == len(notify.KINDS)  # one per kind, to the fcm token only (apns skipped)
    for req in sent:
        assert str(req.url) == "https://fcm.googleapis.com/v1/projects/demo-proj/messages:send"
        raw = req.content.decode()
        everything = raw + str(req.url) + "".join(f"{k}:{v}" for k, v in req.headers.items())
        assert_content_free(everything)
        body = json.loads(raw)
        msg = body["message"]
        assert set(body) == {"message"} and set(msg) == {"token", "data", "android"}
        assert msg["token"] == "dev-tok-1" and msg["android"] == {"priority": "high"}
        assert set(msg["data"]) == {"event_id", "kind"}  # THE rule
        assert msg["data"]["kind"] in notify.KINDS and notify.EVENT_ID_RE.match(msg["data"]["event_id"])
        assert "notification" not in msg and "apns" not in msg  # data-only: the OS shows nothing itself
        for s in flatten(body):
            assert_content_free(s)


async def test_privacy_log_sender_and_logs_carry_no_content(app, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    await pair_device()
    n = Notifier(app.state.bridge.store, LogSender())
    for kind in notify.KINDS:
        n.create(user_id=1, kind=kind, title=CONTENT["title"], body=CONTENT["body"], data=DATA)
    await make(app, kind="alert", title=CONTENT["title"], body=CONTENT["body"], data=DATA)
    await n.flush()
    log_text = "\n".join(r.getMessage() for r in caplog.records)
    assert "push not_sent sender=log" in log_text
    assert_content_free(log_text)


def test_fcm_message_has_no_room_for_content():
    import inspect
    assert list(inspect.signature(notify.fcm_message).parameters) == ["token", "event_id", "kind"]
    assert list(inspect.signature(LogSender.send).parameters) == ["self", "event_id", "kind", "user"]
    assert list(inspect.signature(FcmSender.send).parameters) == ["self", "event_id", "kind", "user"]


async def test_event_ids_are_random_not_sequential(app, store, pair_device):
    await pair_device()
    eids = [await make(app) for _ in range(200)]
    rowids = [r["id"] for r in store.conn.execute("SELECT id FROM notifications ORDER BY id")]
    assert len(set(eids)) == 200
    for e, rowid in zip(eids, rowids):
        assert notify.EVENT_ID_RE.match(e) and len(e) == 22  # 128 bits, base64url
        assert not e.isdigit() and str(rowid) != e
    assert sorted(eids) != eids and sorted(eids, reverse=True) != eids  # creation order isn't recoverable
    assert len({e[0] for e in eids}) > 20 and len({e[-2] for e in eids}) > 20  # no shared prefix/suffix
    # Neighbours share no long common prefix (a counter or timestamp would).
    common = [len(os.path.commonprefix([a, b])) for a, b in zip(eids, eids[1:])]
    assert max(common) <= 4


# ---------------------------------------------------------- sender choice
def test_default_sender_is_the_no_op(store, monkeypatch):
    monkeypatch.delenv("GOOGLE_APPLICATION_CREDENTIALS", raising=False)
    assert isinstance(make_sender(store), LogSender)


def test_fcm_is_disabled_even_with_credentials(store, monkeypatch, tmp_path, caplog):
    """D5: no FCM. FcmSender stays in the code but make_sender never picks it."""
    sa = tmp_path / "sa.json"
    sa.write_text(json.dumps({"type": "service_account", "project_id": "p"}))
    monkeypatch.setenv("GOOGLE_APPLICATION_CREDENTIALS", str(sa))
    assert isinstance(make_sender(store), LogSender)
    assert "fcm_disabled" in caplog.text


async def test_health_reports_push_sender(client, pair_device):
    token = await pair_device()
    assert (await client.get("/health", headers=auth(token))).json()["push"] == {"sender": "recording"}


async def test_sender_failure_does_not_lose_the_notification(store, pair_device):
    await pair_device()

    class Boom:
        name = "boom"

        async def send(self, event_id, kind, user):
            raise RuntimeError("fcm down")

    n = Notifier(store, Boom())
    eid = n.create(user_id=1, kind="alert", title="x", body="y", data={})
    await n.flush()
    assert store.get_notification(1, eid) is not None


def test_notify_user_is_identity_only():
    assert set(NotifyUser.__dataclass_fields__) == {"id", "name"}
