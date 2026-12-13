"""RUNFIX: every runs row the bridge opens gets closed exactly once.

The only terminal write is produce()'s finally (routes/chat.py). These tests pin the
ways that write could be skipped: a producer that never ends (the pump died without a
sentinel), a DB error inside the finally, an exception between store.start_run and the
producer task existing, and a process that died outright (boot reconcile).
"""

import asyncio
import sqlite3
import time
from dataclasses import replace

import httpx
import pytest

from conftest import RUNS_ID, SECRET_TEXT, auth, parse_sse
from hermes_mobile_bridge.db import Store

pytestmark = pytest.mark.anyio


def events(text: str) -> list[dict]:
    return [e for e in parse_sse(text) if not e["comment"]]


def runs_rows(store) -> list[tuple]:
    return [tuple(r) for r in store.conn.execute("SELECT id, status, ended_at IS NOT NULL FROM runs ORDER BY id")]


def count_terminal_writes(monkeypatch, store) -> list[dict]:
    """Record every update_run call that writes ended_at (the terminal write)."""
    calls: list[dict] = []
    real = store.update_run

    def spy(run_row, **fields):
        if "ended_at" in fields:
            calls.append({"row": run_row, **fields})
        return real(run_row, **fields)

    monkeypatch.setattr(store, "update_run", spy)
    return calls


@pytest.fixture
def runs_settings(settings, tmp_path):
    cfg = tmp_path / "config.yaml"  # never the real ~/.hermes
    cfg.write_text("approvals:\n  mode: manual\n  timeout: 120\n")
    return replace(settings, chat_path="runs", hermes_config_path=str(cfg))


# --------------------------------------------------------------- happy path


@pytest.mark.parametrize("chat_path", ["session", "runs"])
async def test_happy_path_one_terminal_write(chat_path, settings, store, fake, push, kanban_native,
                                             monkeypatch, tmp_path):
    from hermes_mobile_bridge.app import create_app
    cfg = tmp_path / "config.yaml"
    cfg.write_text("approvals:\n  mode: manual\n")
    s = replace(settings, chat_path=chat_path, hermes_config_path=str(cfg))
    app = create_app(s, store=store, upstream_transport=httpx.MockTransport(fake), push_sender=push,
                     kanban_native=kanban_native)
    writes = count_terminal_writes(monkeypatch, store)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bridge") as c:
        u = store.get_or_create_user("alice", None)
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600),
                                           "device_name": "p"})).json()["token"]
        r = await c.post("/sessions/s1/messages", headers=auth(tok), json={"message": "hi"})
        assert r.status_code == 200 and events(r.text)[-1]["event"] == "done"
        for _ in range(50):
            if writes:
                break
            await asyncio.sleep(0.01)
    assert len(writes) == 1 and writes[0]["status"] == "completed"
    assert writes[0]["event_count"] > 0
    assert runs_rows(store) == [(1, "completed", 1)]
    assert app.state.bridge.streams == {}


# ------------------------------------------------- (a) the producer never ends


async def test_status_poll_garbage_still_ends_the_run(runs_settings, store, fake, push, kanban_native,
                                                      monkeypatch):
    """/v1/runs: the events stream breaks, then GET /v1/runs/{id} answers 200 with a
    non-JSON body. finish_from_status() used to raise out of pump() with no sentinel,
    so produce() waited on its queue forever and the row was never closed."""
    from hermes_mobile_bridge.app import create_app
    real = type(fake)._runs

    async def runs(self, request, run_id, tail, body):
        if request.method == "GET" and run_id == RUNS_ID and tail is None:
            return httpx.Response(200, text="<html>502 bad gateway</html>")
        return await real(self, request, run_id, tail, body)

    monkeypatch.setattr(type(fake), "_runs", runs)
    app = create_app(runs_settings, store=store, upstream_transport=httpx.MockTransport(fake),
                     push_sender=push, kanban_native=kanban_native)
    writes = count_terminal_writes(monkeypatch, store)
    fake.runs_hold = True
    fake.run_q.put_nowait({"event": "message.delta", "run_id": RUNS_ID, "delta": "part"})
    fake.run_q.put_nowait("BREAK")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bridge") as c:
        u = store.get_or_create_user("alice", None)
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600),
                                           "device_name": "p"})).json()["token"]
        r = await asyncio.wait_for(c.post("/sessions/s1/messages", headers=auth(tok),
                                          json={"message": "x"}), 3)
    evs = events(r.text)
    assert evs[-1]["event"] == "error"
    assert [w["status"] for w in writes] == ["failed"]
    assert runs_rows(store) == [(1, "failed", 1)]
    assert app.state.bridge.streams == {}


async def test_pump_raising_mid_stream_ends_failed(client, app, fake, store, pair_device, monkeypatch):
    """Session path: the upstream stream raises after the first events."""
    from conftest import FakeStream
    real = FakeStream.__aiter__

    async def broken(self):
        n = 0
        async for chunk in real(self):
            yield chunk
            n += 1
            if n == 4:
                raise httpx.RemoteProtocolError("peer closed connection")

    monkeypatch.setattr(FakeStream, "__aiter__", broken)
    writes = count_terminal_writes(monkeypatch, store)
    token = await pair_device()
    r = await asyncio.wait_for(client.post("/sessions/s1/messages", headers=auth(token),
                                           json={"message": "x"}), 3)
    assert events(r.text)[-1]["event"] == "error"
    assert [w["status"] for w in writes] == ["failed"]
    assert runs_rows(store) == [(1, "failed", 1)]


async def test_producer_crash_is_failed_not_completed(client, app, fake, store, pair_device, monkeypatch,
                                                      caplog):
    """A bug inside produce()'s loop must close the row as failed (it used to leave
    status='completed' from the initial value) and never log text."""
    from hermes_mobile_bridge.cards import pipeline as pl
    monkeypatch.setattr(pl.CardPipeline, "completed",
                        lambda self, mid, content: (_ for _ in ()).throw(RuntimeError(content)))
    writes = count_terminal_writes(monkeypatch, store)
    token = await pair_device()
    caplog.set_level("DEBUG")
    r = await asyncio.wait_for(client.post("/sessions/s1/messages", headers=auth(token),
                                           json={"message": "x"}), 3)
    assert r.status_code == 200
    assert [w["status"] for w in writes] == ["failed"]
    assert runs_rows(store) == [(1, "failed", 1)]
    assert SECRET_TEXT not in caplog.text
    assert app.state.bridge.streams == {}


# ------------------------------------------- (b) the terminal write itself fails


async def test_update_run_error_retries_minimal_write_and_finishes_cleanup(
        client, app, fake, store, pair_device, monkeypatch, caplog):
    real = store.update_run
    attempts: list[dict] = []

    def flaky(run_row, **fields):
        if "ended_at" in fields:
            attempts.append(fields)
            if len(attempts) == 1:
                raise sqlite3.OperationalError("database is locked")
        return real(run_row, **fields)

    monkeypatch.setattr(store, "update_run", flaky)
    caplog.set_level("INFO")
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers={**auth(token)},
                          json={"message": "x", "turn_id": "turn-0001"})
    assert r.status_code == 200
    for _ in range(50):
        if len(attempts) >= 2:
            break
        await asyncio.sleep(0.01)
    assert len(attempts) == 2 and set(attempts[1]) == {"ended_at", "status"}
    assert runs_rows(store) == [(1, "completed", 1)]
    assert "run update_failed" in caplog.text and SECRET_TEXT not in caplog.text
    assert app.state.bridge.streams == {}
    row = store.conn.execute("SELECT state FROM turns").fetchone()
    assert row["state"] == "completed"  # the turn write still ran


async def test_update_run_dead_db_does_not_skip_cleanup_or_notifier(
        app, client, fake, store, pair_device, monkeypatch):
    from test_runs import open_and_drop
    fake.hang = True
    token = await pair_device()
    run, _ = await open_and_drop(app, fake, token)
    assert run.detached
    notified: list[dict] = []
    monkeypatch.setattr(app.state.bridge.notifier, "run_finished", lambda **kw: notified.append(kw))

    tries: list[dict] = []

    def dead(run_row, **fields):
        tries.append(fields)
        raise sqlite3.OperationalError("disk I/O error")

    monkeypatch.setattr(store, "update_run", dead)
    r = await client.post("/sessions/s1/cancel", headers=auth(token))  # the explicit cancel
    assert r.status_code == 200
    await asyncio.wait_for(run.task, 2)  # the producer ends cleanly: no exception escapes
    assert run.status == "cancelled"
    assert len(tries) == 2  # full write, then the minimal one
    assert app.state.bridge.streams == {}
    assert [n["status"] for n in notified] == ["cancelled"]  # notifier still ran
    # The row is still open (the DB refused both writes); boot reconcile closes it.
    assert runs_rows(store) == [(1, "running", 0)]
    assert store.close_orphaned_runs() == 1
    assert runs_rows(store) == [(1, "orphaned", 1)]


# ---------------------------------------------------------------- boot reconcile


def _legacy_rows(store) -> None:
    u = store.get_or_create_user("alice", None)
    store.conn.execute("INSERT INTO devices(user_id, token_hash, name, created_at) VALUES (?,?,?,?)",
                       (u["id"], "h", "pixel", time.time()))
    dev = store.conn.execute("SELECT id FROM devices").fetchone()["id"]
    rows = [  # (id, status, ended_at, event_count)
        (23, "streaming", None, 0),       # pre-runs-path shape, 27 Nov
        (161, "completed", 1796311287.9, 150),
        (162, "running", None, 0),
        (170, "failed", 1796311300.0, 3),
        (171, "cancelled", 1796311400.0, 9),
    ]
    for rid, status, ended, n in rows:
        store.conn.execute(
            "INSERT INTO runs(id, user_id, device_id, profile, session_id, run_id, started_at, ended_at, "
            "event_count, status) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (rid, u["id"], dev, "default", "s1", f"run_{rid}", 1796311000.0 + rid, ended, n, status))


def _snapshot(store) -> list[tuple]:
    return [tuple(r) for r in store.conn.execute("SELECT * FROM runs ORDER BY id")]


def test_reconcile_closes_legacy_orphans_and_leaves_closed_rows(store):
    _legacy_rows(store)
    before = {r[0]: r for r in _snapshot(store)}
    assert store.close_orphaned_runs(now=1796400000.0) == 2
    after = {r[0]: r for r in _snapshot(store)}
    for rid in (161, 170, 171):
        assert after[rid] == before[rid]  # closed rows untouched, every column
    for rid in (23, 162):
        row = store.conn.execute("SELECT status, ended_at, event_count FROM runs WHERE id=?",
                                 (rid,)).fetchone()
        assert tuple(row) == ("orphaned", 1796400000.0, 0)
    # Idempotent: a second boot changes nothing.
    snap = _snapshot(store)
    assert store.close_orphaned_runs(now=1796500000.0) == 0
    assert _snapshot(store) == snap


async def test_reconcile_runs_at_app_startup_not_in_cli(settings, store, fake, push, kanban_native, caplog):
    from hermes_mobile_bridge.app import create_app
    _legacy_rows(store)
    Store(settings.db_path).close()  # opening the store (as the CLI does) reconciles nothing
    assert store.conn.execute("SELECT COUNT(*) FROM runs WHERE ended_at IS NULL").fetchone()[0] == 2
    app = create_app(replace(settings, cron_poll_s=0), store=store,
                     upstream_transport=httpx.MockTransport(fake), push_sender=push,
                     kanban_native=kanban_native)
    caplog.set_level("INFO")
    async with app.router.lifespan_context(app):
        assert store.conn.execute("SELECT COUNT(*) FROM runs WHERE ended_at IS NULL").fetchone()[0] == 0
    assert "runs reconciled orphaned=2" in caplog.text


# ----------------------------------------------------------- graceful shutdown


def test_serve_bounds_graceful_shutdown_below_systemd_stop_timeout():
    """A live resume reader kept uvicorn 'Waiting for connections to close' until
    systemd's SIGKILL (TimeoutStopSec=15), so the lifespan shutdown that ends runs (and
    writes their rows) never ran. uvicorn must give up on connections well before."""
    import re
    from pathlib import Path
    from hermes_mobile_bridge import cli
    assert 0 < cli.GRACEFUL_SHUTDOWN_S <= 10
    unit = Path(__file__).resolve().parents[1] / "deploy" / "hermes-mobile-bridge.user.service"
    m = re.search(r"^TimeoutStopSec=(\d+)", unit.read_text(), re.M)
    assert m and cli.GRACEFUL_SHUTDOWN_S + 5 <= int(m.group(1))


# ------------------------------- (c) between store.start_run and the producer task


@pytest.mark.parametrize("exc", [RuntimeError("boom"), asyncio.CancelledError()])
async def test_error_between_start_run_and_task_closes_row(exc, runs_settings, store, fake, push,
                                                           kanban_native, monkeypatch):
    """No await sits between start_run and create_task, so a CancelledError can only
    come from a callee; an Exception can come from any store/registry call there."""
    from hermes_mobile_bridge.app import create_app
    app = create_app(runs_settings, store=store, upstream_transport=httpx.MockTransport(fake),
                     push_sender=push, kanban_native=kanban_native)
    reg = app.state.bridge.runs

    def index(run):
        raise exc

    monkeypatch.setattr(reg, "index", index)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bridge") as c:
        u = store.get_or_create_user("alice", None)
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600),
                                           "device_name": "p"})).json()["token"]
        with pytest.raises((RuntimeError, asyncio.CancelledError)):
            await c.post("/sessions/s1/messages", headers=auth(tok), json={"message": "x"})
    want = "cancelled" if isinstance(exc, asyncio.CancelledError) else "failed"
    assert runs_rows(store) == [(1, want, 1)]
    assert app.state.bridge.streams == {} and app.state.bridge.starting == {}
