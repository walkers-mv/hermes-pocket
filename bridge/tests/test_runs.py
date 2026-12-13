"""Run lifetime is not connection lifetime (AGENTS.md): detach, resume, cancel, expire, prune."""

import asyncio
import json
import logging

import pytest

from conftest import SECRET_ARG, SECRET_TEXT, auth, default_script, parse_sse

pytestmark = pytest.mark.anyio

RUN = "run_abc"
N = len(default_script("s1"))  # seq 1..N, the last one is `done`
URL = f"/sessions/s1/runs/{RUN}/events"


def ids(text: str) -> list[int]:
    return [int(e["id"]) for e in parse_sse(text) if not e["comment"] and e["id"] is not None]


def buffered_ids(run) -> list[int]:
    chunks, _, _ = run.read(run.base)
    return ids(b"".join(chunks).decode())


async def open_and_drop(app, fake, token: str, session: str = "s1"):
    """POST a turn over raw ASGI, let it stream until the fake pauses, then close the socket."""
    body = json.dumps({"message": "long task"}).encode()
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

    path = f"/sessions/{session}/messages"
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
        "method": "POST", "scheme": "http", "path": path, "raw_path": path.encode(),
        "query_string": b"", "root_path": "", "server": ("bridge", 80), "client": ("100.64.0.2", 5555),
        "headers": [(b"host", b"bridge"), (b"content-type", b"application/json"),
                    (b"authorization", f"Bearer {token}".encode())],
    }
    task = asyncio.create_task(app(scope, receive, send))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)  # let the reader write what's buffered so far
    disconnect.set()  # phone locked
    await asyncio.wait_for(task, 2)
    streamed = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    run = next(r for r in app.state.bridge.streams.values() if r.session_id == session)
    return run, streamed


def status(store) -> str:
    return store.conn.execute("SELECT status FROM runs ORDER BY id DESC").fetchone()["status"]


async def test_a_disconnect_does_not_cancel_and_run_completes(app, fake, store, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    fake.gate, fake.gate_after = asyncio.Event(), 4  # pause after seq 4 (a long tool call)
    token = await pair_device()
    run, streamed = await open_and_drop(app, fake, token)
    assert ids(streamed.decode()) == [1, 2, 3, 4]
    await asyncio.sleep(0.05)
    assert not fake.closed.is_set()  # upstream NOT cancelled
    assert run.detached and run.status == "running" and status(store) == "running"
    fake.gate.set()  # the agent finishes with nobody watching
    await asyncio.wait_for(run.task, 2)
    assert run.status == "completed" and status(store) == "completed"
    assert buffered_ids(run) == list(range(1, N + 1))  # every event, terminal included
    assert app.state.bridge.streams == {}
    log_text = "\n".join(r.getMessage() for r in caplog.records)
    assert f"run detached session=s1 run={RUN} events=4" in log_text
    assert "status=completed" in log_text and "detached=True" in log_text
    assert SECRET_TEXT not in log_text and SECRET_ARG not in log_text  # metadata only
    # The run ended with no phone attached: exactly one run_finished notification.
    [n] = store.conn.execute("SELECT * FROM notifications").fetchall()
    assert n["kind"] == "run_finished" and json.loads(n["data"]) == {"session_id": "s1", "run_id": RUN}


async def test_b_resume_after_disconnect_replays_everything(app, client, fake, store, pair_device):
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    r = await asyncio.wait_for(client.get(URL, headers=auth(token)), 2)
    assert ids(r.text) == list(range(1, N + 1))
    assert parse_sse(r.text)[-1]["event"] == "done"  # the terminal event, then close
    r = await client.get(URL, params={"after": 4}, headers=auth(token))
    assert ids(r.text) == list(range(5, N + 1))


async def test_c_resume_while_detached_replays_then_tails(app, client, fake, store, pair_device, caplog):
    caplog.set_level(logging.INFO)
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    resume = asyncio.create_task(client.get(URL, params={"after": 2}, headers=auth(token)))
    await asyncio.sleep(0.05)
    assert not resume.done() and not run.detached  # replayed 3..4, attached, waiting
    fake.gate.set()
    r = await asyncio.wait_for(resume, 2)
    got = ids(r.text)
    assert got == list(range(3, N + 1))
    assert all(a < b for a, b in zip(got, got[1:]))  # strictly increasing, no duplicates
    reattached = [m for m in (x.getMessage() for x in caplog.records) if m.startswith("run reattached")]
    assert len(reattached) == 1 and f"run={RUN} events=4 after=2 detached_ms=" in reattached[0]
    # someone was watching when it ended
    assert store.conn.execute("SELECT COUNT(*) FROM notifications").fetchone()[0] == 0


async def test_d_explicit_cancel_cancels_a_detached_run(app, client, fake, store, pair_device):
    fake.hang = True
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    r = await client.post("/sessions/s1/cancel", headers=auth(token))
    assert r.status_code == 200 and r.json()["run_id"] == RUN
    await asyncio.wait_for(run.task, 2)
    await asyncio.wait_for(fake.closed.wait(), 2)  # upstream closed
    assert run.status == "cancelled" and status(store) == "cancelled"
    events = parse_sse((await client.get(URL, headers=auth(token))).text)
    assert events[-1]["event"] == "bridge.cancelled" and "reason" not in events[-1]["data"]
    assert (await client.post("/sessions/s1/cancel", headers=auth(token))).status_code == 404


async def test_e_long_detached_run_is_never_timed_out_by_the_bridge(app, fake, store, pair_device):
    # Like the Telegram gateway: a detached run is normal, not a leak. Only an
    # explicit cancel (or Hermes' own agent timeout) ends it early.
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    await asyncio.sleep(0.3)  # "a long time" with nobody attached
    assert run.status == "running" and run.detached and not fake.closed.is_set()
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    assert run.status == "completed" and status(store) == "completed"


async def test_e_cold_start_after_buffer_ttl_is_404_then_history(app, client, fake, store, pair_device,
                                                                 settings, monkeypatch):
    assert settings.run_retain_s == 1800.0 and app.state.bridge.limits.retain_s == 1800.0  # default
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    assert (await client.get(URL, params={"after": 4}, headers=auth(token))).status_code == 200
    # Phone comes back after a long absence: the buffer TTL has passed.
    monkeypatch.setattr(app.state.bridge.limits, "retain_s", 0.0)
    await asyncio.sleep(0.01)
    r = await client.get(URL, params={"after": 4}, headers=auth(token))
    assert r.status_code == 404 and r.json()["error"]["code"] == "run_not_available"
    # The app's fallback: the run completed, so its reply is in Hermes history.
    fake.history = [{"id": 1, "role": "assistant", "content": "done while you were away"}]
    msgs = await client.get("/sessions/s1/messages", headers=auth(token))
    assert msgs.status_code == 200 and msgs.json()["data"][0]["content"] == "done while you were away"
    assert status(store) == "completed"


async def test_f_after_older_than_buffer_is_409(app, client, fake, store, pair_device, monkeypatch):
    monkeypatch.setattr(app.state.bridge.limits, "max_events", 3)
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    assert buffered_ids(run) == [N - 2, N - 1, N]
    r = await client.get(URL, params={"after": 4}, headers=auth(token))
    assert r.status_code == 409 and r.json()["error"]["code"] == "run_events_trimmed"
    assert r.json()["error"]["oldest_resumable_after"] == N - 3


async def test_g_one_live_run_per_session_even_when_detached(app, client, fake, store, pair_device):
    fake.hang = True
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "again"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "stream_active"
    await client.post("/sessions/s1/cancel", headers=auth(token))
    await asyncio.wait_for(run.task, 2)
    fake.hang = False
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "again"})
    assert r.status_code == 200 and ids(r.text) == list(range(1, N + 1))


async def test_h_no_buffer_retained_after_prune(app, client, fake, store, pair_device, monkeypatch):
    fake.gate, fake.gate_after = asyncio.Event(), 4
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    fake.gate.set()
    await asyncio.wait_for(run.task, 2)
    assert len(app.state.bridge.runs) == 1
    monkeypatch.setattr(app.state.bridge.limits, "retain_s", 0.0)
    await asyncio.sleep(0.01)
    r = await client.get(URL, headers=auth(token))
    assert r.status_code == 404 and r.json()["error"]["code"] == "run_not_available"
    assert len(app.state.bridge.runs) == 0 and app.state.bridge.streams == {}
