"""Redesign lane `bridge` (PLAN.md §3 C5): B1 /pulse, B2 /approvals, B3 approval trigger,
B4 /runs?active=1 progress, B5 /notifications unread.

The JSON shapes asserted here are the contract the app lanes code against.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import replace

import httpx
import pytest

from conftest import APPROVAL_ID, RUNS_ID, SECRET_ARG, auth
from fake_kanban import FakeNativeKanban
from fake_w1 import job, w1  # noqa: F401 - fixture
from hermes_mobile_bridge import approval_binding as binding
from hermes_mobile_bridge import rules as rules_mod
from hermes_mobile_bridge.app import create_app
from test_runs_path import APPROVE_APP, approval_request

pytestmark = pytest.mark.anyio

APP_HDR = APPROVE_APP
TITLE = "Frigate keeps dropping"
CMD = "rm -rf /srv/PRIVATE-CMD-7f3a"
J1, J2, J3 = "aaaaaaaaaaa1", "bbbbbbbbbbb2", "ccccccccccc3"
APPROVAL_KEYS = {"approval_id", "session_id", "run_id", "session_title", "command", "command_complete",
                 "description", "expires_at", "trigger"}
RUN_KEYS = {"session_id", "run_id", "started_at", "detached", "last_seq", "step", "current_tool",
            "current_preview", "tool_count", "awaiting_approval", "session_title"}


@pytest.fixture
def config(tmp_path):
    cfg = tmp_path / "config.yaml"
    cfg.write_text("approvals:\n  mode: manual\n  timeout: 120\n"
                   "command_allowlist:\n  - git_force_push\n"
                   "command_denylist:\n  - curl_pipe_sh\n")
    return cfg


@pytest.fixture
def settings(settings, tmp_path, config):
    (tmp_path / "artifacts" / "default").mkdir(parents=True)
    return replace(settings, chat_path="runs", artifacts_dir=str(tmp_path / "artifacts"),
                   hermes_config_path=str(config))


@pytest.fixture
def kanban_native():
    return FakeNativeKanban()


@pytest.fixture
def app(settings, store, w1, push, kanban_native):  # noqa: F811
    w1.sessions["default"] = [{"id": "s1", "title": TITLE, "started_at": 1.0, "last_active": 2.0}]
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(w1), push_sender=push,
                      kanban_native=kanban_native)


async def start(client, fake, token, *events):
    """A live /v1/runs turn on session s1 with `events` already delivered."""
    fake.runs_hold, fake.approval_pending = True, True
    for e in events:
        fake.run_q.put_nowait(e)
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP_HDR},
                                        json={"message": "go"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    return t


async def finish(fake, t):
    fake.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": "ok", "usage": {}})
    fake.run_q.put_nowait(None)
    return await asyncio.wait_for(t, 2)


def tool(name: str, ev: str = "tool.started", **kw) -> dict:
    return {"event": ev, "run_id": RUNS_ID, "tool": name, **kw}


def logs(caplog) -> str:
    return "\n".join(r.getMessage() for r in caplog.records)


# ------------------------------------------------------------------ B3 mapping
class Cur:
    def __init__(self, allow=(), deny=(), mode="manual"):
        self.allow, self.deny, self.mode = list(allow), list(deny), mode


def entry(**req):
    return binding.pending_entry(req, approval_id=APPROVAL_ID, index=1, expires_at=9)


@pytest.mark.parametrize("key,rule,label", [
    ("curl_pipe_sh", "block", "Block · pipe to shell"),
    ("git_force_push", "auto", "Auto · pipe to shell"),
    ("recursive_delete", "ask", "Ask · pipe to shell"),
])
def test_b3_rule_of_the_first_pattern_key(key, rule, label):
    e = entry(pattern_keys=[key, "curl_pipe_sh"], description="pipe to shell")
    t = binding.trigger(e, Cur(allow=["git_force_push"], deny=["curl_pipe_sh"]))
    assert t == {"label": label, "rule": rule, "pattern_keys": [key, "curl_pipe_sh"][: 1 if key == "curl_pipe_sh" else 2],
                 "smart": False}


def test_b3_smart_manual_unknown_and_unreadable():
    smart = binding.trigger(entry(pattern_key="recursive_delete", smart_denied=True), Cur())
    assert smart == {"label": "Smart mode escalated", "rule": "ask", "pattern_keys": ["recursive_delete"],
                     "smart": True}
    # No pattern key (Hermes asked for another reason): manual mode says so.
    assert binding.trigger(entry(), Cur(mode="manual")) == {"label": "Manual mode", "rule": None,
                                                            "pattern_keys": [], "smart": False}
    assert binding.trigger(entry(), Cur(mode="smart"))["label"] == "Approval needed"
    # Malformed keys are dropped (unknown), never echoed; the description still labels it.
    bad = entry(pattern_keys=["has space", 7, "x" * 300], description="odd thing")
    assert binding.trigger(bad, Cur()) == {"label": "Manual mode", "rule": None, "pattern_keys": [], "smart": False}
    # Config unreadable / non-default profile: rule unknown (null), label from the description.
    t = binding.trigger(entry(pattern_key="recursive_delete", description="recursive delete"), None)
    assert t == {"label": "recursive delete", "rule": None, "pattern_keys": ["recursive_delete"], "smart": False}
    assert len(binding.trigger(entry(pattern_key="k", description="d" * 500), Cur())["label"]) <= binding.LABEL_MAX


def test_b3_snapshot_reads_and_caches_the_rules_config(tmp_path):
    cfg = tmp_path / "c.yaml"
    cfg.write_text("command_denylist:\n  - a\n")
    assert rules_mod.snapshot(str(cfg)).deny == ["a"]
    cfg.write_text("command_denylist:\n  - a\n  - bb\n")
    assert rules_mod.snapshot(str(cfg)).deny == ["a", "bb"]  # mtime/size changed: re-read
    cfg.write_text(": : not yaml [")
    assert rules_mod.snapshot(str(cfg)) is None
    assert rules_mod.snapshot(str(tmp_path / "missing.yaml")) is None


async def test_b3_trigger_on_run_route_and_card(client, w1, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    fake = w1.base
    token = await pair_device()
    t = await start(client, fake, token, approval_request(command=CMD, description="pipe remote content"))
    [a] = (await client.get(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token))).json()["data"]
    assert a["trigger"] == {"label": "Block · pipe remote content", "rule": "block",
                            "pattern_keys": ["curl_pipe_sh"], "smart": False}
    r = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                          json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 200
    evs = [json.loads(line[6:]) for line in (await asyncio.wait_for(t, 2)).text.splitlines()
           if line.startswith("data: ")]
    [card] = [e["card"] for e in evs if "card" in e]
    assert card["approval"] == {"run_id": RUNS_ID, "approval_id": APPROVAL_ID, "command": CMD,
                                "command_complete": True, "description": "pipe remote content", "expires_at": card["expires_at"],
                                "trigger": a["trigger"]}
    assert CMD not in logs(caplog) and "curl_pipe_sh" not in logs(caplog)


async def test_b3_unbound_approval_card_has_trigger_but_no_buttons(client, w1, pair_device):
    fake = w1.base
    token = await pair_device()
    t = await start(client, fake, token, approval_request(approval_id=None, smart_denied=True))
    evs = [json.loads(line[6:]) for line in (await finish(fake, t)).text.splitlines() if line.startswith("data: ")]
    [card] = [e["card"] for e in evs if "card" in e]
    assert card.get("actions", []) == [] and card["approval"]["approval_id"] is None
    assert card["approval"]["trigger"]["smart"] is True


async def test_b3_other_profile_gets_rule_null(client, w1, pair_device):
    fake = w1.base
    token = await pair_device("gina", "guest")
    t = await start(client, fake, token, approval_request())
    [a] = (await client.get("/approvals", headers=auth(token))).json()["data"]
    assert a["trigger"]["rule"] is None and a["trigger"]["pattern_keys"] == ["curl_pipe_sh"]
    await finish(fake, t)


# ------------------------------------------------------------------ B2
async def test_b2_lists_callers_pending_approvals_only(client, w1, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    fake = w1.base
    alice = await pair_device()
    bob = await pair_device("bob")
    guest = await pair_device("gina", "guest")
    assert (await client.get("/approvals")).status_code == 401
    empty = (await client.get("/approvals", headers=auth(alice))).json()
    assert empty["object"] == "list" and empty["data"] == []
    t = await start(client, fake, alice, approval_request(command=CMD))
    body = (await client.get("/approvals", headers=auth(alice))).json()
    assert body["bound"] is True
    [a] = body["data"]
    assert set(a) == APPROVAL_KEYS
    assert (a["approval_id"], a["session_id"], a["run_id"], a["session_title"], a["command"]) == (
        APPROVAL_ID, "s1", RUNS_ID, TITLE, CMD)
    assert a["trigger"]["rule"] == "block"
    for other in (bob, guest):  # same profile other user; other profile
        assert (await client.get("/approvals", headers=auth(other))).json()["data"] == []
    await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(alice),
                      json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert (await client.get("/approvals", headers=auth(alice))).json()["data"] == []
    await asyncio.wait_for(t, 2)
    assert CMD not in logs(caplog)


async def test_b2_title_is_fetched_once_per_run(client, w1, pair_device):
    fake = w1.base
    token = await pair_device()
    t = await start(client, fake, token, approval_request())
    before = len(w1.calls("GET", r"/api/sessions/s1$"))  # the turn's own context-meter reads
    for _ in range(3):
        await client.get("/approvals", headers=auth(token))
        await client.get("/runs?active=1", headers=auth(token))
    assert len(w1.calls("GET", r"/api/sessions/s1$")) == before + 1
    await finish(fake, t)


async def test_b2_unbound_hermes_lists_nothing(client, w1, pair_device):
    fake = w1.base
    fake.approval_binding = False
    token = await pair_device()
    t = await start(client, fake, token, approval_request())
    body = (await client.get("/approvals", headers=auth(token))).json()
    assert body == {"object": "list", "bound": False, "data": []}
    await finish(fake, t)


# ------------------------------------------------------------------ B4
async def test_b4_progress_counters_across_tools_and_after_run_end(app, client, w1, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    fake = w1.base
    token = await pair_device()
    other = await pair_device("bob")
    long_preview = f"cat {SECRET_ARG} " + "x" * 300
    t = await start(client, fake, token, tool("terminal", preview=long_preview))
    [r] = (await client.get("/runs", params={"active": "1"}, headers=auth(token))).json()["data"]
    assert set(r) == RUN_KEYS
    assert (r["step"], r["tool_count"], r["current_tool"], r["awaiting_approval"], r["session_title"]) == (
        1, 0, "terminal", False, TITLE)
    assert len(r["current_preview"]) == 120 and r["current_preview"].startswith(f"cat {SECRET_ARG}")
    fake.run_q.put_nowait(tool("terminal", "tool.completed", duration=1.5))
    fake.run_q.put_nowait(tool("read_file", preview="b.txt"))
    fake.run_q.put_nowait(tool("read_file", "tool.completed", duration=0.1, error=True))
    fake.run_q.put_nowait(approval_request())
    await asyncio.sleep(0.05)
    [r] = (await client.get("/runs", params={"active": "1"}, headers=auth(token))).json()["data"]
    assert (r["step"], r["tool_count"], r["current_tool"], r["current_preview"], r["awaiting_approval"]) == (
        2, 2, None, None, True)
    assert (await client.get("/runs", params={"active": "1"}, headers=auth(other))).json()["data"] == []
    run = next(iter(app.state.bridge.streams.values()))
    assert run.tool_ms == 1600
    await finish(fake, t)
    assert (await client.get("/runs", params={"active": "1"}, headers=auth(token))).json()["data"] == []
    assert run.current_tool is None and run.current_preview is None and run.step == 2
    assert SECRET_ARG not in logs(caplog)
    # Never persisted: no column of the runs row holds the preview.
    rows = [dict(x) for x in app.state.bridge.store.conn.execute("SELECT * FROM runs").fetchall()]
    assert SECRET_ARG not in json.dumps(rows)


# ------------------------------------------------------------------ B5
async def test_b5_unread_count_excludes_read_and_dismissed(app, client, store, pair_device):
    token = await pair_device()
    other = await pair_device("bob")
    n = app.state.bridge.notifier
    uid = store.get_user("alice")["id"]
    ids = [n.create(user_id=uid, kind="alert", title=f"t{i}", body="", data={}) for i in range(4)]
    n.create(user_id=store.get_user("bob")["id"], kind="alert", title="b", body="", data={})
    await client.post(f"/notifications/{ids[0]}/read", headers=auth(token))
    await client.post(f"/notifications/{ids[1]}/dismiss", headers=auth(token))
    body = (await client.get("/notifications", headers=auth(token))).json()
    assert body["unread"] == 2 and len(body["data"]) == 3
    assert (await client.get("/notifications", headers=auth(other))).json()["unread"] == 1
    assert store.count_unread_notifications(uid, cap=1) == 1


# ------------------------------------------------------------------ B1
async def blocked_task(client, token, title, question):
    tid = (await client.post("/kanban/tasks", headers=auth(token), json={"title": title})).json()["id"]
    r = await client.post(f"/kanban/tasks/{tid}/move", headers=auth(token),
                          json={"lane": "blocked", **({"question": question} if question else {})})
    assert r.status_code == 200, r.text
    return tid


async def test_b1_pulse_shape_caps_and_isolation(app, client, w1, store, pair_device, config):
    config.write_text("approvals:\n  mode: manual\n")  # no deny rule: no rules-not-enforced alert in Today
    fake = w1.base
    token = await pair_device()
    bob = await pair_device("bob")
    now = time.time()
    app.state.bridge.clock = lambda: now
    since = now - 3600
    iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(t))  # noqa: E731 - naive local, as Hermes
    w1.jobs["default"] = {J1: job(J1, "Later", next_run_at=iso(now + 7200)),
                          J2: job(J2, "Paused", enabled=False, state="paused", next_run_at=iso(now + 60)),
                          J3: job(J3, "Soon", next_run_at=iso(now + 600))}
    q1 = await blocked_task(client, token, "Pick a colour", "red or blue?")
    await blocked_task(client, token, "Waiting on vendor", None)  # blocked, nothing to ask
    n = app.state.bridge.notifier
    uid = store.get_user("alice")["id"]
    n.create(user_id=uid, kind="brief", title="Morning", body="", data={})
    n.create(user_id=uid, kind="alert", title="Disk", body="", data={})
    store.conn.execute("UPDATE notifications SET created_at=? WHERE title='Morning'", (since - 10,))
    t = await start(client, fake, token, tool("terminal", preview="ls"), approval_request(command=CMD))

    r = await client.get("/pulse", params={"since": str(since), "cap": "3"}, headers=auth(token))
    assert r.status_code == 200
    p = r.json()
    assert set(p) == {"needs_you", "running", "today", "up_next", "counts", "errors"}
    assert p["errors"] == []
    [a] = p["needs_you"]["approvals"]
    assert set(a) == APPROVAL_KEYS and a["command"] == CMD and p["needs_you"]["approvals_total"] == 1
    assert p["needs_you"]["blocked"] == [{"task_id": q1, "title": "Pick a colour", "question": "red or blue?"}]
    assert p["needs_you"]["blocked_total"] == 1
    [run] = p["running"]["items"]
    assert set(run) == RUN_KEYS and run["awaiting_approval"] is True and p["running"]["total"] == 1
    assert [x["title"] for x in p["today"]["items"]] == ["Disk"]  # Morning is before `since`
    assert p["up_next"] == [{"job_id": J3, "name": "Soon", "next_run_at": int(now + 600), "enabled": True},
                            {"job_id": J1, "name": "Later", "next_run_at": int(now + 7200), "enabled": True}]
    assert p["counts"] == {"unread": 2, "approvals": 1, "running": 1, "blocked": 1}

    pb = (await client.get("/pulse", headers=auth(bob))).json()
    assert pb["needs_you"]["approvals"] == [] and pb["running"] == {"items": [], "total": 0}
    assert pb["today"]["items"] == [] and pb["counts"]["unread"] == 0
    assert pb["needs_you"]["blocked_total"] == 1  # the board is the profile's, as on /kanban

    # Jobs are cached: a second poll does not ask Hermes again.
    before = len(w1.calls("GET", r"/api/jobs$"))
    await client.get("/pulse", headers=auth(token))
    assert len(w1.calls("GET", r"/api/jobs$")) == before
    await finish(fake, t)


async def test_b1_cap_and_validation(app, client, store, pair_device):
    token = await pair_device()
    n = app.state.bridge.notifier
    uid = store.get_user("alice")["id"]
    for i in range(5):
        n.create(user_id=uid, kind="run_finished", title=f"r{i}", body="", data={})
    n.create(user_id=uid, kind="approval", title="ap", body="", data={})  # not a Today kind
    p = (await client.get("/pulse", params={"cap": "2"}, headers=auth(token))).json()
    assert len(p["today"]["items"]) == 2 and p["counts"]["unread"] == 6
    for bad in ({"cap": "0"}, {"cap": "11"}, {"cap": "x"}, {"since": "nan"}, {"since": "-1"}, {"since": "abc"}):
        r = await client.get("/pulse", params=bad, headers=auth(token))
        assert r.status_code == 400, bad
    assert (await client.get("/pulse")).status_code == 401


async def test_b1_partial_failure_jobs_down_still_200(client, w1, pair_device):
    w1.jobs_down = True
    token = await pair_device()
    r = await client.get("/pulse", headers=auth(token))
    assert r.status_code == 200
    assert r.json()["up_next"] == [] and r.json()["errors"] == ["jobs_unavailable"]
    w1.base.down = True  # Hermes unreachable altogether
    r = await client.get("/pulse", headers=auth(token))
    assert r.status_code == 200


async def test_b1_kanban_unavailable_or_absent(app, client, kanban_native, pair_device):
    from hermes_mobile_bridge.native_kanban import NativeUnavailable
    token = await pair_device()

    async def down(*_a, **_k):
        raise NativeUnavailable("x")
    kanban_native.call = down
    p = (await client.get("/pulse", headers=auth(token))).json()
    assert p["needs_you"]["blocked"] == [] and p["counts"]["blocked"] == 0 and "kanban_unavailable" in p["errors"]
    app.state.bridge.kanban_native = None  # not configured at all: silently empty
    p = (await client.get("/pulse", headers=auth(token))).json()
    assert p["counts"]["blocked"] == 0 and "kanban_unavailable" not in p["errors"]


# ------------------------------------------------------------------ B6
async def test_b6_session_runs_summary(app, client, w1, store, pair_device):
    fake = w1.base
    token = await pair_device()
    bob = await pair_device("bob")
    t = await start(client, fake, token, tool("terminal", preview="ls"))
    [live] = (await client.get("/sessions/s1/runs", headers=auth(token))).json()
    assert live["status"] == "running" and live["tool_count"] == 0 and live["duration_s"] is None
    fake.run_q.put_nowait(tool("terminal", "tool.completed", duration=0.25))
    await asyncio.sleep(0.05)
    assert (await client.get("/sessions/s1/runs", headers=auth(token))).json()[0]["tool_count"] == 1
    await finish(fake, t)
    [done] = (await client.get("/sessions/s1/runs", params={"limit": "20"}, headers=auth(token))).json()
    assert set(done) == {"run_id", "started_at", "ended_at", "status", "tool_count", "duration_s"}
    assert (done["run_id"], done["status"], done["tool_count"]) == (RUNS_ID, "completed", 1)
    assert isinstance(done["duration_s"], float)
    row = store.conn.execute("SELECT tool_count, tool_ms FROM runs").fetchone()
    assert (row["tool_count"], row["tool_ms"]) == (1, 250)
    assert (await client.get("/sessions/s1/runs", headers=auth(bob))).json() == []
    assert (await client.get("/sessions/other/runs", headers=auth(token))).json() == []
    for bad in ("0", "51", "x"):
        assert (await client.get("/sessions/s1/runs", params={"limit": bad}, headers=auth(token))).status_code == 400
    assert (await client.get("/sessions/s1/runs")).status_code == 401


def test_b6_migration_is_additive(tmp_path):
    import sqlite3
    from hermes_mobile_bridge.db import Store
    path = tmp_path / "old.db"
    Store(str(path)).close()
    conn = sqlite3.connect(path)
    conn.execute("ALTER TABLE runs DROP COLUMN tool_ms")
    conn.commit()
    conn.close()
    s = Store(str(path))  # an older DB gains the column again, nothing else changes
    assert "tool_ms" in {r["name"] for r in s.conn.execute("PRAGMA table_info(runs)")}
    s.close()
