import asyncio
import json
import logging

import httpx
import pytest

from conftest import SECRET_ARG, SECRET_TEXT, auth, default_script, parse_sse

pytestmark = pytest.mark.anyio


async def test_sse_passthrough_preserves_names_and_seq(client, fake, store, pair_device):
    token = await pair_device()
    async with client.stream("POST", "/sessions/s1/messages", headers=auth(token),
                             json={"message": "hi"}) as r:
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("text/event-stream")
        text = (await r.aread()).decode()
    events = parse_sse(text)
    # Hermes' own `: keepalive` isn't relayed: each reader sends its own (runs.py).
    assert not any(e["comment"] for e in events)
    real = [e for e in events if not e["comment"]]
    expected = default_script("s1")
    assert [e["event"] for e in real] == [n for n, _ in expected]
    assert [e["data"] for e in real] == [p for _, p in expected]  # payloads untouched
    assert [e["id"] for e in real] == [str(p["seq"]) for _, p in expected]
    deltas = [e["data"]["delta"] for e in real if e["event"] == "assistant.delta"]
    assert deltas == ["Hel", "lo ", SECRET_TEXT]

    up = fake.last_turn()
    assert up["path"] == "/p/default/api/sessions/s1/chat/stream"
    assert up["json"] == {"message": "hi"}

    row = store.conn.execute("SELECT * FROM runs").fetchone()
    assert row["run_id"] == "run_abc"
    assert row["session_id"] == "s1"
    assert row["status"] == "completed"
    assert row["last_seq"] == len(expected)
    assert row["first_delta_ms"] is not None
    assert fake.closed.is_set()


async def test_stream_requires_message(client, fake, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={})
    assert r.status_code == 400
    assert fake.requests == []


async def test_stream_upstream_404_passthrough(client, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/missing/messages", headers=auth(token), json={"message": "x"})
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "session_not_found"


async def test_cancel_endpoint_stops_upstream(client, fake, store, pair_device):
    fake.hang = True
    token = await pair_device()
    other = await pair_device("guest", "guest")
    stream_task = asyncio.create_task(
        client.post("/sessions/s1/messages", headers=auth(token), json={"message": "long task"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)

    # Another user can't cancel (or even see) this user's stream.
    r = await client.post("/sessions/s1/cancel", headers=auth(other))
    assert r.status_code == 404
    assert not fake.closed.is_set()

    r = await client.post("/sessions/s1/cancel", headers=auth(token))
    assert r.status_code == 200
    assert r.json() == {"cancelled": True, "pending": False, "session_id": "s1", "run_id": "run_abc"}

    resp = await asyncio.wait_for(stream_task, 2)
    events = [e for e in parse_sse(resp.text) if not e["comment"]]
    assert events[-1]["event"] == "bridge.cancelled"
    assert any(e["event"] == "assistant.delta" for e in events)
    await asyncio.wait_for(fake.closed.wait(), 2)
    assert store.conn.execute("SELECT status FROM runs").fetchone()["status"] == "cancelled"
    # Nothing left in flight.
    assert (await client.post("/sessions/s1/cancel", headers=auth(token))).status_code == 404


async def test_concurrent_stream_same_session_conflicts(client, fake, pair_device):
    fake.hang = True
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "a"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "b"})
    assert r.status_code == 409
    await client.post("/sessions/s1/cancel", headers=auth(token))
    await asyncio.wait_for(t, 2)


async def test_profile_isolation(client, fake, pair_device):
    alice = await pair_device("alice")
    guest = await pair_device("guest", "guest")
    a = (await client.get("/sessions", headers=auth(alice))).json()
    b = (await client.get("/sessions", headers=auth(guest))).json()
    assert [x["id"] for x in a["data"]] == ["sess_default"]
    assert [x["id"] for x in b["data"]] == ["sess_guest"]

    await client.post("/sessions/s1/messages", headers=auth(guest), json={"message": "hi"})
    await client.get("/sessions/s9/messages", headers=auth(guest))
    await client.post("/sessions", headers=auth(guest), json={})
    guest_paths = [r["path"] for r in fake.requests[2:]]
    assert guest_paths and all(p.startswith("/p/guest/") for p in guest_paths)


async def test_non_default_profile_fails_closed_without_multiplex(settings, store, fake):
    from dataclasses import replace

    from hermes_mobile_bridge.app import create_app

    app = create_app(replace(settings, multiplex_profiles=False), store=store,
                     upstream_transport=httpx.MockTransport(fake))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        u = store.get_or_create_user("guest", "guest")
        code = store.create_pair_code(u["id"], 600)
        token = (await c.post("/pair", json={"code": code})).json()["token"]
        r = await c.get("/sessions", headers=auth(token))
        assert r.status_code == 503
        assert r.json()["error"]["code"] == "profile_isolation_unavailable"
        assert fake.requests == []


async def test_logs_never_contain_content_or_tool_args(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)  # every logger, every level, incl. httpx
    token = await pair_device()
    await client.post("/sessions", headers=auth(token), json={"title": SECRET_TEXT})
    await client.post("/sessions/s1/messages", headers=auth(token), json={"message": SECRET_TEXT})
    # RX: reactions, the digest and a reply (with a secret snippet) log metadata only.
    fake.history = [{"id": 1, "role": "assistant", "content": SECRET_TEXT}]
    await client.post("/sessions/s1/reactions", headers=auth(token), json={"message_id": 1, "reaction": "up"})
    await client.post("/sessions/s1/messages", headers=auth(token),
                      json={"message": SECRET_TEXT, "reply_to": {"message_id": 1, "snippet": SECRET_TEXT}})
    fake.history = []
    fake.hang = True
    t = asyncio.create_task(client.post("/sessions/s2/messages", headers=auth(token),
                                        json={"message": SECRET_TEXT}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await client.post("/sessions/s2/cancel", headers=auth(token))
    await asyncio.wait_for(t, 2)

    log_text = "\n".join(f"{r.name} {r.getMessage()}" for r in caplog.records)
    assert "sse event=assistant.delta" in log_text  # metadata *is* logged
    assert "stream end session=s1 run=run_abc status=completed" in log_text
    for line in ("reaction session=s1 kind=set", "digest session=s1 entries=1", "reply session=s1 bound="):
        assert line in log_text, line
    for forbidden in (SECRET_TEXT, SECRET_ARG, "very-private", token):
        assert forbidden not in log_text, forbidden


# ------------------------------------------------------------------ idle keepalive
KA = 0.05  # patched KEEPALIVE_S


def _blocks(text: str) -> list[str]:
    return [b for b in text.split("\n\n") if b]


@pytest.fixture
def fast_keepalive(monkeypatch):
    import hermes_mobile_bridge.routes.chat as bridge_app
    monkeypatch.setattr(bridge_app, "KEEPALIVE_S", KA)


async def test_keepalive_fills_silent_upstream_gap(app, client, fake, store, pair_device, fast_keepalive):
    fake.gap_after, fake.gap_s = 1, KA * 3.5  # run.started, then upstream says nothing (long tool call)
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"}))
    await asyncio.sleep(KA)
    # Keepalives don't release the session: still one stream per session.
    assert (await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "b"})).status_code == 409
    r = await asyncio.wait_for(t, 2)
    blocks = _blocks(r.text)
    started = next(i for i, b in enumerate(blocks) if b.startswith("event: run.started"))
    nxt = next(i for i, b in enumerate(blocks) if b.startswith("event: message.started"))
    gap = blocks[started + 1:nxt]
    assert len(gap) >= 2 and set(gap) == {": keepalive"}  # bare comments: no event, no id
    # Events, payloads and seq ids are exactly as upstream sent them, in order.
    real = [e for e in parse_sse(r.text) if not e["comment"]]
    expected = default_script("s1")
    assert [e["event"] for e in real] == [n for n, _ in expected]
    assert [e["id"] for e in real] == [str(p["seq"]) for _, p in expected]
    assert blocks[-1].startswith("event: done")  # nothing after the stream ends
    assert store.conn.execute("SELECT status, last_seq FROM runs").fetchone()[:] == ("completed", len(expected))
    assert app.state.bridge.streams == {}


async def test_keepalive_stops_on_cancel_and_disconnect(app, client, fake, store, pair_device, fast_keepalive):
    fake.hang = True
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(KA * 3)
    assert (await client.post("/sessions/s1/cancel", headers=auth(token))).status_code == 200
    r = await asyncio.wait_for(t, 2)
    blocks = _blocks(r.text)
    assert blocks.count(": keepalive") >= 2  # ours; Hermes' own isn't relayed
    assert blocks[-1].startswith("event: bridge.cancelled")
    assert app.state.bridge.streams == {}

    # Disconnect mid-gap: that reader stops writing (no keepalive into a dead socket),
    # but the run carries on detached until it's cancelled.
    fake.streaming.clear()
    fake.closed.clear()
    body = json.dumps({"message": "y"}).encode()
    disconnect = asyncio.Event()
    sent: list[dict] = []
    delivered = False

    async def receive():
        nonlocal delivered
        if not delivered:
            delivered = True
            return {"type": "http.request", "body": body, "more_body": False}
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(msg):
        sent.append(msg)

    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
        "method": "POST", "scheme": "http", "path": "/sessions/s2/messages", "raw_path": b"/sessions/s2/messages",
        "query_string": b"", "root_path": "", "server": ("bridge", 80), "client": ("100.64.0.2", 5555),
        "headers": [(b"host", b"bridge"), (b"content-type", b"application/json"),
                    (b"authorization", f"Bearer {token}".encode())],
    }
    app_task = asyncio.create_task(app(scope, receive, send))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(KA * 3)
    disconnect.set()
    await asyncio.wait_for(app_task, 2)
    streamed = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    assert streamed.count(b": keepalive") >= 2
    n = len(sent)
    await asyncio.sleep(KA * 3)
    assert len(sent) == n  # nothing more written to the closed response
    assert not fake.closed.is_set() and app.state.bridge.streams[(1, "s2")].detached
    assert (await client.post("/sessions/s2/cancel", headers=auth(token))).status_code == 200
    await asyncio.wait_for(fake.closed.wait(), 2)
    await asyncio.sleep(0.01)
    assert app.state.bridge.streams == {}
    rows = store.conn.execute("SELECT status FROM runs ORDER BY id").fetchall()
    assert [r["status"] for r in rows] == ["cancelled", "cancelled"]
