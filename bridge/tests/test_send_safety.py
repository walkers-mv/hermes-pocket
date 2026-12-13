"""SEND (send-safety): a duplicated turn or an ineffective Stop is a real-world hazard
(Hermes drives Home Assistant). These pin the owner's three scenarios on the bridge side,
counting the runs the fake Hermes accepted.

P1-A  a lost acknowledgment must not start the same turn twice (turn_id idempotency).
P1-B  Stop and a second send during turn startup (before the upstream run id is known).
"""

import asyncio
import json
import logging
import sqlite3
from dataclasses import replace

import pytest

from conftest import RUNS_ID, SECRET_TEXT, auth, parse_sse
from hermes_mobile_bridge.routes import chat as app_mod

pytestmark = pytest.mark.anyio

TURN = "turn_0123456789abcdef"


@pytest.fixture(autouse=True)
def fast_reconcile(monkeypatch):
    monkeypatch.setattr(app_mod, "RECONCILE_WAIT_S", 0.0, raising=False)


@pytest.fixture(params=["runs", "session"])
def chat_path(request):
    return request.param


@pytest.fixture
def settings(settings, chat_path):
    return replace(settings, chat_path=chat_path)


def events(text: str) -> list[dict]:
    return [e for e in parse_sse(text) if not e["comment"]]


def turn_row(store, turn_id=TURN):
    return store.conn.execute("SELECT * FROM turns WHERE turn_id=?", (turn_id,)).fetchone()


async def send(client, token, text="turn on the heater", turn_id=TURN, **kw):
    body = {"message": text, **({"turn_id": turn_id} if turn_id else {})}
    return await client.post("/sessions/s1/messages", headers=auth(token), json=body, **kw)


# ------------------------------------------------------------------ P1-A


async def test_repeat_turn_id_after_success_starts_no_second_run(client, fake, store, pair_device):
    token = await pair_device()
    r1 = await send(client, token)
    assert r1.status_code == 200 and events(r1.text)[-1]["event"] == "done"
    assert fake.runs_started == 1
    r2 = await send(client, token)  # the phone never saw r1 (say) and resends
    assert fake.runs_started == 1
    assert r2.status_code == 200
    if r2.headers.get("content-type", "").startswith("text/event-stream"):
        evs = events(r2.text)  # replayed from the buffer: the same run, same reply
        assert [e["event"] for e in evs] == [e["event"] for e in events(r1.text)]
    assert turn_row(store)["state"] == "completed"


async def test_scenario1_lost_ack_after_acceptance_one_run_one_reply(client, fake, store, pair_device):
    """Hermes accepts the turn but its reply to the bridge is lost. The phone retries
    with the same turn_id. Exactly one upstream run; the phone ends with one reply."""
    token = await pair_device()
    fake.lose_responses, fake.persist_user, fake.reply_after = 1, True, "The heater is on."
    r1 = await send(client, token)
    assert fake.runs_started == 1
    # Reconciled through the session history: Hermes has the turn, so it is accepted.
    assert r1.status_code == 202, r1.text
    assert r1.json()["state"] == "accepted"
    for _ in range(3):  # the outbox may retry the same turn several times
        r = await send(client, token)
        assert r.status_code == 202 and r.json()["state"] == "accepted"
    assert fake.runs_started == 1
    assert turn_row(store)["state"] == "accepted"
    # One reply in history: what the phone shows after its refresh.
    msgs = (await client.get("/sessions/s1/messages", headers=auth(token))).json()["data"]
    assert [m["role"] for m in msgs] == ["user", "assistant"]


async def test_lost_ack_unreconciled_is_uncertain_and_never_rerun(client, fake, store, pair_device):
    token = await pair_device()
    fake.lose_responses = 1  # accepted, reply lost, and nothing in history yet
    r1 = await send(client, token)
    assert r1.status_code == 409 and r1.json()["error"]["code"] == "turn_uncertain"
    for _ in range(3):
        r = await send(client, token)
        assert r.status_code == 409 and r.json()["error"]["code"] == "turn_uncertain"
    assert fake.runs_started == 1
    assert turn_row(store)["state"] == "uncertain"
    # A later look finds it in history (Hermes persisted the first step): accepted.
    fake.history.append({"id": 1, "role": "user", "content": "turn on the heater"})
    r = await send(client, token)
    assert r.status_code == 202 and r.json()["state"] == "accepted"
    assert fake.runs_started == 1
    # The session is free again: a NEW turn (manual Resend) does start.
    r = await send(client, token, turn_id="turn_manual_resend_1")
    assert r.status_code == 200 and fake.runs_started == 2


async def test_unreachable_before_send_is_retryable(client, fake, store, pair_device):
    """Connection refused: the request never left, so the same turn_id may start later."""
    token = await pair_device()
    fake.down = True
    r1 = await send(client, token)
    assert r1.status_code == 502 and r1.json()["error"]["code"] == "upstream_unreachable"
    assert turn_row(store)["state"] == "rejected"
    fake.down = False
    r2 = await send(client, token)
    assert r2.status_code == 200 and fake.runs_started == 1
    assert turn_row(store)["state"] == "completed"


async def test_hermes_refusal_is_retryable(client, fake, store, pair_device, chat_path):
    if chat_path != "runs":
        pytest.skip("the 4xx refusal hook is on the fake /v1/runs")
    token = await pair_device()
    fake.runs_start_status = 429
    r1 = await send(client, token)
    assert r1.status_code == 429
    assert turn_row(store)["state"] == "rejected"
    fake.runs_start_status = 202
    assert (await send(client, token)).status_code == 200
    assert fake.runs_started == 1


async def test_repeat_while_starting_waits_and_attaches(client, fake, store, pair_device):
    """The phone gave up on attempt 1 while it was still opening upstream, and retries."""
    token = await pair_device()
    fake.start_gate = asyncio.Event()
    t1 = asyncio.create_task(send(client, token))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    t2 = asyncio.create_task(send(client, token))
    await asyncio.sleep(0.05)
    fake.start_gate.set()
    r1, r2 = await asyncio.wait_for(asyncio.gather(t1, t2), 5)
    assert fake.runs_started == 1
    assert r1.status_code == 200 and r2.status_code == 200
    assert events(r2.text)[-1]["event"] == "done"  # attached to the same run
    assert {e["data"]["run_id"] for e in events(r2.text) if e["data"] and "run_id" in e["data"]} == \
        {e["data"]["run_id"] for e in events(r1.text) if e["data"] and "run_id" in e["data"]}


async def test_turn_ids_are_profile_and_user_scoped(client, fake, store, pair_device):
    alice = await pair_device("alice")
    guest = await pair_device("guest", profile="guest")
    assert (await send(client, alice)).status_code == 200
    r = await client.post("/sessions/s1/messages", headers=auth(guest),
                          json={"message": "hi", "turn_id": TURN})
    assert r.status_code == 200 and fake.runs_started == 2  # not alice's turn
    assert store.conn.execute("SELECT COUNT(*) FROM turns").fetchone()[0] == 2


async def test_turn_id_on_another_session_conflicts(client, fake, pair_device):
    token = await pair_device()
    assert (await send(client, token)).status_code == 200
    r = await client.post("/sessions/s2/messages", headers=auth(token), json={"message": "x", "turn_id": TURN})
    assert r.status_code == 409 and r.json()["error"]["code"] == "turn_conflict"
    assert fake.runs_started == 1


@pytest.mark.parametrize("bad", ["short", "has space in it", "x" * 65, 12345678, "a/b/c/d/e/f"])
async def test_invalid_turn_id(client, fake, pair_device, bad):
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x", "turn_id": bad})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_turn_id"
    assert fake.runs_started == 0


async def test_no_turn_id_is_unchanged(client, fake, store, pair_device):
    token = await pair_device()
    assert (await send(client, token, turn_id=None)).status_code == 200
    assert (await send(client, token, turn_id=None)).status_code == 200
    assert fake.runs_started == 2  # old apps: no dedupe, as before
    assert store.conn.execute("SELECT COUNT(*) FROM turns").fetchone()[0] == 0


async def test_turns_table_never_holds_message_text(client, fake, settings, pair_device):
    token = await pair_device()
    fake.lose_responses = 1
    await send(client, token, text="secret " + SECRET_TEXT)
    with sqlite3.connect(settings.db_path) as db:
        dump = "\n".join(db.iterdump())
    assert "turns" in dump
    assert SECRET_TEXT not in dump


# ------------------------------------------------------------------ P1-B


async def test_second_send_during_startup_gets_409_at_once(client, fake, pair_device):
    token = await pair_device()
    fake.start_gate = asyncio.Event()
    t1 = asyncio.create_task(send(client, token, turn_id="turn_first_00001"))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    r2 = await asyncio.wait_for(send(client, token, turn_id="turn_second_0001"), 1)
    assert r2.status_code == 409 and r2.json()["error"]["code"] == "stream_active"
    r3 = await asyncio.wait_for(send(client, token, turn_id=None), 1)  # old app, same answer
    assert r3.status_code == 409
    fake.start_gate.set()
    r1 = await asyncio.wait_for(t1, 5)
    assert r1.status_code == 200
    assert fake.runs_started == 1


async def test_two_concurrent_sends_before_any_await_reach_hermes_once(client, fake, pair_device, monkeypatch):
    """Both POSTs are in start_turn before either has reached upstream."""
    token = await pair_device()
    fake.start_gate = asyncio.Event()
    a = asyncio.create_task(send(client, token, turn_id="turn_concurrent_a"))
    b = asyncio.create_task(send(client, token, turn_id="turn_concurrent_b"))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    await asyncio.sleep(0.05)
    fake.start_gate.set()
    ra, rb = await asyncio.wait_for(asyncio.gather(a, b), 5)
    assert sorted([ra.status_code, rb.status_code]) == [200, 409]
    assert fake.runs_started == 1


async def test_scenario2_stop_during_startup_stops_the_run(app, client, fake, store, pair_device, chat_path):
    """Stop while Hermes is accepting the turn: recorded, then applied as soon as the
    run id is known. The turn ends cancelled and no second run starts."""
    token = await pair_device()
    fake.start_gate = asyncio.Event()
    fake.runs_hold = True  # the run would go on until stopped
    fake.hang = True
    t = asyncio.create_task(send(client, token))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    c = await client.post("/sessions/s1/cancel", headers=auth(token))
    assert c.status_code == 200, c.text  # not 404 no_active_stream
    assert c.json()["cancelled"] is True and c.json()["pending"] is True
    fake.start_gate.set()
    r = await asyncio.wait_for(t, 5)
    evs = events(r.text)
    assert evs[-1]["event"] == "bridge.cancelled"
    if chat_path == "runs":
        assert [q["method"] for q in fake.requests if q["path"].endswith(f"/v1/runs/{RUNS_ID}/stop")] == ["POST"]
    else:
        await asyncio.wait_for(fake.closed.wait(), 2)  # closing the session stream is Hermes' cancel
    assert fake.runs_started == 1
    assert store.conn.execute("SELECT status FROM runs").fetchone()["status"] == "cancelled"
    assert turn_row(store)["state"] == "cancelled"
    assert app.state.bridge.streams == {} and app.state.bridge.starting == {}
    # A resend of the same turn does not start it again: it replays the cancelled run
    # while that is buffered, and is 409 turn_cancelled after.
    r2 = await send(client, token)
    if r2.status_code == 200:  # runs path: the run id is known, so it is buffered
        assert events(r2.text)[-1]["event"] == "bridge.cancelled"
    else:  # session path: stopped before its first event named the run
        assert r2.status_code == 409 and r2.json()["error"]["code"] == "turn_cancelled"
    app.state.bridge.runs._runs.clear()  # buffer pruned
    r3 = await send(client, token)
    assert r3.status_code == 409 and r3.json()["error"]["code"] == "turn_cancelled"
    assert fake.runs_started == 1


async def test_stop_before_the_request_leaves_never_reaches_hermes(app, client, fake, store, pair_device, monkeypatch):
    token = await pair_device()
    gate = asyncio.Event()
    entered = asyncio.Event()
    real = app.state.bridge.upstream.request

    async def slow_request(method, path, **kw):
        if method == "GET" and path.endswith("/api/sessions/s1"):  # api_call_count, before the turn
            entered.set()
            await gate.wait()
        return await real(method, path, **kw)

    monkeypatch.setattr(app.state.bridge.upstream, "request", slow_request)
    t = asyncio.create_task(send(client, token))
    await asyncio.wait_for(entered.wait(), 2)
    c = await client.post("/sessions/s1/cancel", headers=auth(token))
    assert c.status_code == 200 and c.json()["pending"] is True
    gate.set()
    r = await asyncio.wait_for(t, 5)
    assert r.status_code == 200 and events(r.text)[-1]["event"] == "bridge.cancelled"
    assert fake.runs_started == 0
    assert turn_row(store)["state"] == "cancelled"
    assert app.state.bridge.starting == {}


async def test_reservation_released_on_every_failure_path(app, client, fake, store, pair_device, chat_path):
    token = await pair_device()
    fake.down = True
    assert (await send(client, token, turn_id="turn_fail_down_1")).status_code == 502
    assert app.state.bridge.starting == {} and app.state.bridge.streams == {}
    fake.down = False
    fake.lose_responses = 1
    assert (await send(client, token, turn_id="turn_fail_lost_1")).status_code == 409
    assert app.state.bridge.starting == {}
    if chat_path == "runs":
        fake.runs_start_status = 500
        assert (await send(client, token, turn_id="turn_fail_500_01")).status_code in (409, 500)
        assert app.state.bridge.starting == {}
        fake.runs_start_status = 202
    # And the session is usable afterwards.
    assert (await send(client, token, turn_id="turn_after_fails")).status_code == 200


async def test_reservation_released_when_start_raises(app, client, fake, pair_device, monkeypatch):
    token = await pair_device()

    async def boom(*a, **kw):
        raise RuntimeError("unexpected")

    monkeypatch.setattr(app.state.bridge.upstream, "open_stream", boom)
    with pytest.raises(RuntimeError):
        await send(client, token, turn_id="turn_raises_0001")
    assert app.state.bridge.starting == {}


async def test_cancel_with_nothing_running_is_still_404(client, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/cancel", headers=auth(token))
    assert r.status_code == 404 and r.json()["error"]["code"] == "no_active_stream"


async def test_delete_and_commands_refused_while_starting(client, fake, pair_device):
    token = await pair_device()
    fake.start_gate = asyncio.Event()
    t = asyncio.create_task(send(client, token))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    r = await client.delete("/sessions/s1", headers=auth(token))
    assert r.status_code == 409
    fake.start_gate.set()
    await asyncio.wait_for(t, 5)


# ------------------------------------------------------------------ scenario 3


async def test_scenario3_flaky_locked_phone_each_queued_message_one_run(client, fake, store, pair_device):
    """Three queued messages, sent by an outbox on a flaky link: every attempt's
    response is dropped by the phone's network at random points, the outbox resends
    with the same turn_id, across 'reconnects'. Each message makes exactly one
    upstream run and ends sent (or 'may not have sent'), never duplicated."""
    token = await pair_device()
    turns = [f"turn_queued_{i:05d}" for i in range(3)]
    texts = [f"queued message {i}" for i in range(3)]
    started_before = 0
    outcomes = {}
    for i, (turn, text) in enumerate(zip(turns, texts)):
        if i == 1:
            fake.lose_responses = 1  # Hermes's reply to the bridge is lost too, once
            fake.persist_user = True
        attempts = 0
        while True:
            attempts += 1
            drop_after = {1: 0.0, 2: 0.01}.get(attempts)  # phone's socket dies on attempts 1-2
            task = asyncio.create_task(send(client, token, text=text, turn_id=turn))
            if drop_after is not None:
                await asyncio.sleep(drop_after)
                task.cancel()  # the phone locked: its request is gone, the bridge's isn't
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                await asyncio.sleep(0.02)
                continue
            r = await asyncio.wait_for(task, 5)
            if r.status_code == 409 and r.json()["error"]["code"] == "stream_active":
                await asyncio.sleep(0.02)  # the run is going; the outbox waits and retries
                continue
            break
        fake.persist_user = False
        if r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream"):
            outcomes[turn] = "sent" if events(r.text)[-1]["event"] == "done" else "?"
        elif r.status_code == 202:
            outcomes[turn] = "sent"  # accepted; history has it
        elif r.status_code == 409 and r.json()["error"]["code"] == "turn_uncertain":
            outcomes[turn] = "may_not_have_sent"
        else:
            outcomes[turn] = f"{r.status_code}"
        assert fake.runs_started == started_before + 1, (turn, fake.runs_started)
        started_before = fake.runs_started
        # Let a detached run finish before the next message (one run per session).
        for _ in range(100):
            if not client._transport.app.state.bridge.streams:  # type: ignore[attr-defined]
                break
            await asyncio.sleep(0.01)
    assert fake.runs_started == 3
    assert set(outcomes.values()) <= {"sent", "may_not_have_sent"}, outcomes
    assert outcomes[turns[1]] == "sent"  # reconciled via history


async def test_logs_never_contain_text_on_turn_paths(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    fake.lose_responses, fake.persist_user = 1, True
    await send(client, token, text=SECRET_TEXT)
    await send(client, token, text=SECRET_TEXT)
    fake.start_gate = asyncio.Event()
    t = asyncio.create_task(send(client, token, text=SECRET_TEXT, turn_id="turn_log_check_1"))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    await client.post("/sessions/s1/cancel", headers=auth(token))
    fake.start_gate.set()
    await asyncio.wait_for(t, 5)
    assert SECRET_TEXT not in caplog.text
    assert "turn " in caplog.text  # the turn lifecycle is logged (metadata only)
    _ = json  # (imported for parity with sibling tests)
