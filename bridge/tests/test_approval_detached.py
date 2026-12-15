"""W1-B approval-while-detached (RELAY PATH HOOK): an approval.request on a run with
no reader becomes an `approval` notification {session_id, run_id, approval_id,
expires_at} whose state is pending -> resolved | expired. expires_at follows
Hermes's approvals.timeout from config.yaml (read-only), not a constant."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import replace

import pytest

from conftest import APPROVAL_ID, RUNS_ID, SECRET_TEXT, auth
from hermes_mobile_bridge.config import DEFAULT_APPROVAL_TIMEOUT_S, approval_timeout_s
from test_runs import open_and_drop
from test_runs_path import approval_request

pytestmark = pytest.mark.anyio
T0 = 1_800_000_000.0


@pytest.fixture
def hermes_config(tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text("model:\n  default: x\napprovals:\n  mode: smart\n  timeout: 120  # two minutes\n"
                    "  cron_mode: deny\nsecurity:\n  timeout: 5\n")
    return path


@pytest.fixture
def settings(settings, hermes_config):
    return replace(settings, chat_path="runs", hermes_config_path=str(hermes_config))


@pytest.fixture
def clock(app):
    t = [T0]
    app.state.bridge.clock = lambda: t[0]
    return t


def finish(fake):
    fake.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": "ok", "usage": {}})
    fake.run_q.put_nowait(None)


async def wait_for_rows(store, kind="approval", n=1):
    for _ in range(200):
        rows = store.conn.execute("SELECT * FROM notifications WHERE kind=?", (kind,)).fetchall()
        if len(rows) >= n:
            return rows
        await asyncio.sleep(0.01)
    raise AssertionError(f"no {kind} notification")


async def detached_approval(app, fake, store, token, **req):
    fake.runs_hold, fake.approval_pending = True, True
    await open_and_drop(app, fake, token)  # the phone locks before the agent asks
    run = app.state.bridge.streams[(store.get_user("alice")["id"], "s1")]
    assert run.detached
    fake.run_q.put_nowait(approval_request(**req))
    [row] = await wait_for_rows(store)
    return row


async def test_detached_approval_creates_pending_notification(app, client, fake, store, pair_device, push, clock):
    token = await pair_device()
    row = await detached_approval(app, fake, store, token, command=f"cat {SECRET_TEXT}")
    r = await client.get(f"/notifications/{row['event_id']}", headers=auth(token))
    n = r.json()
    assert n["kind"] == "approval" and n["state"] == "pending"
    # R1/R4: Hermes's approval_id, so the Inbox's answer is bound to this approval.
    assert n["data"] == {"session_id": "s1", "run_id": RUNS_ID, "approval_id": APPROVAL_ID,
                         "expires_at": T0 + 120}
    assert n["expires_at"] == T0 + 120  # from approvals.timeout, not the nested security.timeout
    assert SECRET_TEXT not in json.dumps(n)  # the command isn't copied into the notification
    await app.state.bridge.notifier.flush()
    assert [c["kind"] for c in push.calls] == ["approval"]
    # In the list too, with its state.
    listed = (await client.get("/notifications?kind=approval", headers=auth(token))).json()["data"]
    assert [x["state"] for x in listed] == ["pending"]
    finish(fake)


async def test_approval_expires_on_the_configured_timeout(app, client, fake, store, pair_device, clock):
    token = await pair_device()
    row = await detached_approval(app, fake, store, token)
    url = f"/notifications/{row['event_id']}"
    clock[0] = T0 + 119
    assert (await client.get(url, headers=auth(token))).json()["state"] == "pending"
    clock[0] = T0 + 120
    assert (await client.get(url, headers=auth(token))).json()["state"] == "expired"
    # Hermes has denied it by now (fails closed): the bridge refuses it as stale, state stays expired.
    fake.approval_pending = False
    r = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                          json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert not [q for q in fake.requests if q["path"].endswith("/approval")]
    assert (await client.get(url, headers=auth(token))).json()["state"] == "expired"
    finish(fake)


async def test_expiry_follows_a_changed_config_without_restart(app, client, fake, store, pair_device,
                                                               clock, hermes_config):
    hermes_config.write_text("approvals:\n  timeout: 300\n")  # the owner raised it; read per notification
    token = await pair_device()
    row = await detached_approval(app, fake, store, token)
    n = (await client.get(f"/notifications/{row['event_id']}", headers=auth(token))).json()
    assert n["expires_at"] == T0 + 300
    finish(fake)


async def test_answered_approval_is_resolved(app, client, fake, store, pair_device, clock):
    token = await pair_device()
    row = await detached_approval(app, fake, store, token)
    r = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                          json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 200  # the fake now emits approval.responded, then completes the run
    run = app.state.bridge.runs.get(user_id=store.get_user("alice")["id"], profile="default",
                                    session_id="s1", run_id=RUNS_ID)
    await asyncio.wait_for(run.task, 2)
    clock[0] = T0 + 10_000  # long past the deadline: resolved wins over expired
    n = (await client.get(f"/notifications/{row['event_id']}", headers=auth(token))).json()
    assert n["state"] == "resolved"


async def test_attached_reader_gets_no_approval_notification(app, client, fake, store, pair_device):
    fake.runs_hold, fake.approval_pending = True, True
    fake.run_q.put_nowait(approval_request())
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                      json={"choice": "once", "approval_id": APPROVAL_ID})
    await asyncio.wait_for(t, 2)
    assert store.conn.execute("SELECT COUNT(*) FROM notifications WHERE kind='approval'").fetchone()[0] == 0


async def test_approval_notification_is_not_visible_to_another_user(app, client, fake, store, pair_device, clock):
    token = await pair_device()
    other = await pair_device("bob")
    row = await detached_approval(app, fake, store, token)
    assert (await client.get(f"/notifications/{row['event_id']}", headers=auth(other))).status_code == 404
    assert (await client.get("/notifications", headers=auth(other))).json()["data"] == []
    finish(fake)


async def test_detached_approval_logs_metadata_only(app, client, fake, store, pair_device, clock, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    await detached_approval(app, fake, store, token, command=f"cat {SECRET_TEXT}")
    finish(fake)
    assert "approval detached session=s1" in caplog.text and "timeout_s=120" in caplog.text
    assert SECRET_TEXT not in caplog.text


def test_timeout_reader(tmp_path):
    p = tmp_path / "c.yaml"
    assert approval_timeout_s(str(p)) == DEFAULT_APPROVAL_TIMEOUT_S == 300  # missing file
    for text, want in [("approvals:\n  timeout: 45\n", 45),
                       ("approvals:\n  mode: smart\n  timeout: '90'\n", 90),
                       ("approvals:\n  mode: smart\nother:\n  timeout: 7\n", 300),
                       ("approvals:\n  nested:\n    timeout: 7\n  mode: x\n", 300),
                       ("approvals:\n  timeout: soon\n", 300),
                       ("timeout: 9\n", 300)]:
        p.write_text(text)
        assert approval_timeout_s(str(p)) == want, text
