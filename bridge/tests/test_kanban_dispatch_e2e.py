"""P1b end to end, on a scratch native board (design v2.7 P1b, v1 §7 kd-e2e). No LLM, no live service.

Everything is real except Hermes's cron and hc:
- the bridge (uvicorn, its own temp DB, an ephemeral 127.0.0.1 port) with the REAL sidecar on a
  temp native board (tests/kanban_real.py: every kanban path in tmp, audit hook on);
- bridge/scripts/kanban_dispatch.py, the picker, run by a loop in the test instead of cron;
- tests/e2e/fake_hc.py in place of hc, which hands `KD-DISPATCH` to bridge/scripts/kd_fake_leader.py,
  which talks to the bridge only through `hermes-mobile kd …`;
- a scratch git repo + allowlist in tmp;
- after every picker tick, kanban_db.dispatch_once(max_spawn=0) stands in for the gateway's native
  dispatcher, proving it skips `kd`, reclaims an expired claim and spawns nothing.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn

from conftest import UPSTREAM_KEY, FakeHermes, auth
from hermes_mobile_bridge.app import ListenerRouter, create_app
from hermes_mobile_bridge.config import Settings
from hermes_mobile_bridge.db import Store
from kanban_real import RealBoard, available
from test_kanban_dispatch import GIT_ENV, allowlist_text, git, scratch_repo

pytestmark = pytest.mark.skipif(not available(), reason="Hermes 0.19 not installed")
BRIDGE = Path(__file__).resolve().parents[1]
PICKER = BRIDGE / "scripts" / "kanban_dispatch.py"
LEADER = BRIDGE / "scripts" / "kd_fake_leader.py"
FAKE_HC = Path(__file__).parent / "e2e" / "fake_hc.py"
T0 = 1_800_000_000.0


class E2E:
    def __init__(self, tmp: Path, leader: str = "kd-leader", leader_status: str = "idle"):
        self.tmp = tmp
        self.leader = leader
        self.leader_status = leader_status
        self.board = RealBoard(tmp / "native")
        self.repo, self.wroot = scratch_repo(tmp / "work")
        self.cfg = tmp / "dispatch.toml"
        self.cfg.write_text(allowlist_text(self.repo, self.wroot))
        self.store = Store(str(tmp / "bridge.db"))
        settings = Settings(hermes_api_url="http://hermes.test", hermes_api_key=UPSTREAM_KEY,
                            db_path=str(tmp / "bridge.db"), multiplex_profiles=True,
                            dispatch_config=str(self.cfg), dispatch_sweep_s=0, cron_poll_s=0, rules_check_s=0)
        self.native = self.board.client()
        self.app = create_app(settings, store=self.store, upstream_transport=httpx.MockTransport(FakeHermes()),
                              kanban_native=self.native)
        self.t = None
        self.app.state.bridge.clock = lambda: self.t if self.t is not None else time.time()
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        self.port = sock.getsockname()[1]
        # F1: /internal/* lives only on the internal listener (its own socket), as in `serve`.
        isock = socket.socket()
        isock.bind(("127.0.0.1", 0))
        self.internal_port = isock.getsockname()[1]
        routed = ListenerRouter(self.app, self.app.state.internal_app, self.internal_port)
        self.server = uvicorn.Server(uvicorn.Config(routed, lifespan="off", log_level="warning", access_log=False))
        self.thread = threading.Thread(target=self.server.run, kwargs={"sockets": [sock, isock]}, daemon=True)
        self.thread.start()
        while not self.server.started:
            time.sleep(0.02)
        self.url = f"http://127.0.0.1:{self.port}"
        self.internal_url = f"http://127.0.0.1:{self.internal_port}"
        ds = self.app.state.bridge.dispatch_store
        (tmp / "cfg").mkdir()
        for scope, name in (("picker", "hermes-picker"), ("leader", "kd-leader")):
            _, tok = ds.create_token(name, scope)
            f = tmp / "cfg" / f"kd-{scope}.token"
            f.write_text(tok)
            f.chmod(0o600)
        u = self.store.get_or_create_user("alice")
        _, self.dev, _ = self.store.redeem_pair_code(self.store.create_pair_code(u["id"], 600), "pixel")
        self.http = httpx.Client(base_url=self.url, headers=auth(self.dev), timeout=30)
        (tmp / "bin").mkdir()
        self.hc = tmp / "bin" / "hc"
        self.hc.write_text(f"#!/bin/sh\nexec {sys.executable} {FAKE_HC} \"$@\"\n")
        self.hc.chmod(0o755)
        self.hc_state = tmp / "hc.json"
        self.leader_up()
        self.leader_log = tmp / "leader.log"
        self.mode = "normal"

    # --------------------------------------------------------- the world
    def env(self) -> dict:
        return {"PATH": f"{self.tmp / 'bin'}:/usr/bin:/bin", "HOME": str(self.tmp / "home"), "LANG": "C.UTF-8",
                **GIT_ENV,
                "KD_BRIDGE_URL": self.internal_url, "KD_PICKER_TOKEN_FILE": str(self.tmp / "cfg" / "kd-picker.token"),
                "KD_HC": str(self.hc), "KD_STATE_FILE": str(self.tmp / "picker-state.json"),
                "KD_FAKE_HC_STATE": str(self.hc_state), "KD_FAKE_LEADER": f"{sys.executable} {LEADER}",
                "KD_LEADER": self.leader, "KD_FAKE_LEADER_MODE": self.mode, "KD_FAKE_LEADER_LOG": str(self.leader_log),
                "KD_CLI": f"{sys.executable} -m hermes_mobile_bridge.cli",
                "HERMES_MOBILE_KD_URL": self.internal_url,
                "HERMES_MOBILE_KD_TOKEN_FILE": str(self.tmp / "cfg" / "kd-leader.token"),
                "HERMES_MOBILE_DB": str(self.tmp / "unused.db"), "HERMES_MOBILE_WIKI_ROOTS": ""}

    def hc_world(self) -> dict:
        try:
            return json.loads(self.hc_state.read_text())
        except (OSError, ValueError):
            return {"terminals": {}, "sent": []}

    def leader_up(self):
        w = self.hc_world()
        w["terminals"][self.leader] = {"state": "live", "status": self.leader_status, "turn": 1, "labels": {"kd_role": "leader"}}
        self.hc_state.write_text(json.dumps(w))

    def set_clock(self, t):
        self.t = t
        self.board.set_clock(t)

    def tick(self) -> str:
        """One cron tick of the picker, then one native dispatcher tick (max_spawn=0)."""
        r = subprocess.run([sys.executable, str(PICKER)], env=self.env(), capture_output=True, text=True, timeout=120)
        assert r.returncode == 0, r.stderr[-2000:]
        out = self.board.tick({"op": "dispatch_once"})[0]
        assert out["spawned"] == 0  # the native dispatcher never starts a worker
        return r.stdout

    def cli(self, *args) -> dict:
        r = subprocess.run([sys.executable, "-m", "hermes_mobile_bridge.cli", "kd", *args], env=self.env(),
                           capture_output=True, text=True, timeout=60)
        return json.loads(r.stdout.splitlines()[0])

    # --------------------------------------------------------- the phone
    def create(self, title="Say hello", **kw) -> str:
        r = self.http.post("/kanban/tasks", json={"title": title, "lane": "ready", "assignee": "@kd",
                                                  "workspace": "kd-scratch", **kw})
        assert r.status_code == 201, r.text
        return r.json()["id"]

    def task(self, tid) -> dict:
        return self.http.get(f"/kanban/tasks/{tid}").json()

    def switch(self, on: bool):
        assert self.http.put("/kanban/dispatch", json={"enabled": on}).status_code == 200

    def lease(self):
        return self.app.state.bridge.dispatch_store.live_lease()

    def close(self):
        self.http.close()
        self.server.should_exit = True
        self.thread.join(10)
        proc = self.native._proc
        if proc is not None and proc.returncode is None:
            proc.kill()
        self.store.close()


@pytest.fixture
def e2e(tmp_path):
    w = E2E(tmp_path)
    yield w
    w.close()
    assert w.board.hits() == [], f"touched the real ~/.hermes or spawned: {w.board.hits()}"


def test_phone_to_done_with_a_merge_gate(e2e):
    tid = e2e.create()
    assert e2e.tick() == ""  # the switch is off by default: nothing happens, silently
    assert e2e.task(tid)["lane"] == "ready" and e2e.hc_world()["sent"] == []
    e2e.switch(True)

    out = e2e.tick()  # claim -> hand off -> the fake leader works and stops at the merge gate
    assert out == ""
    assert e2e.hc_world()["sent"][-1]["text"].startswith(f"KD-DISPATCH {tid} l_")
    d = e2e.task(tid)
    head = git(e2e.repo, "rev-parse", f"kd/{tid}")
    assert d["lane"] == "blocked" and d["needs_you"] is True
    assert d["question"]["text"] == (f"Merge kd/{tid} (1 commit, head {head[:7]}) into main in kd-scratch? "
                                     "Lane says: Done; one commit, tests pass")
    assert [r["label"] for r in d["runs"]] == ["Run 1 · blocked"]
    lane = "kd-" + e2e.app.state.bridge.dispatch_store.leases_for(tid)[0]["id"][-6:]
    events = e2e.http.get(f"/kanban/tasks/{tid}/runs/{d['runs'][0]['id']}/events").json()["items"]
    assert [e["text"] for e in events if e["kind"] == "heartbeat"] == [
        "Claimed by kd-leader", f"Starting in {lane}", "Committed hello.txt; tests pass"]
    assert not (e2e.repo / "hello.txt").exists() and git(e2e.repo, "show", f"kd/{tid}:hello.txt") == f"hello from {tid}"
    assert e2e.lease() is None  # the lease ended at the gate
    lanes = [n for n, t in e2e.hc_world()["terminals"].items() if t["labels"].get("kd_role") == "lane"]
    assert all(e2e.hc_world()["terminals"][n]["state"] == "finished" for n in lanes)  # Q6: no idle lane

    e2e.tick()  # nothing to do while it waits for the owner
    assert e2e.task(tid)["lane"] == "blocked" and len(e2e.hc_world()["sent"]) == 1

    r = e2e.http.post(f"/kanban/tasks/{tid}/approve")
    assert r.json()["lane"] == "ready"
    e2e.tick()  # re-claim with the approved gate -> merge -> Done
    d = e2e.task(tid)
    assert d["lane"] == "done"
    assert (e2e.repo / "hello.txt").read_text() == f"hello from {tid}\n"  # main has the commit
    assert git(e2e.repo, "log", "-1", "--format=%s") == f"Merge kd/{tid}"
    assert d["comments"][-1]["body"] == f"Merged kd/{tid} into main" and d["comments"][-1]["author_kind"] == "agent"
    gates = e2e.store.conn.execute("SELECT kind, status, decided_by FROM kanban_gates WHERE task_id=?", (tid,)).fetchall()
    assert [tuple(g) for g in gates] == [("merge", "executed", "alice")]
    e2e.tick()
    assert e2e.lease() is None and len(e2e.hc_world()["sent"]) == 2  # nothing more claimed


def test_leader_dies_twice_then_try_again(e2e):
    e2e.mode = "die"
    e2e.switch(True)
    e2e.set_clock(T0)
    tid = e2e.create()
    for attempt in (1, 2):
        e2e.leader_up()  # the owner (or t4) restarts the leader
        e2e.tick()  # claim; the leader accepts, then it and its lane vanish
        lease = e2e.lease()
        assert lease is not None and lease["attempt"] == attempt
        e2e.tick()  # alive: leader gone, lane gone (the claim itself stays heartbeated)
        assert e2e.task(tid)["lane"] == "running"
        e2e.set_clock(e2e.t + 901)
        e2e.tick()  # 15 min of "leader gone": the bridge ends it as a failed attempt
        assert e2e.lease() is None
    d = e2e.task(tid)
    assert d["lane"] == "blocked"
    assert d["question"]["text"] == "Dispatch failed 2 times (leader_gone, leader_gone). Try again?"
    e2e.leader_up()
    e2e.tick()
    assert e2e.lease() is None  # blocked: not dispatched
    e2e.mode = "normal"
    e2e.http.post(f"/kanban/tasks/{tid}/approve")
    e2e.tick()
    assert e2e.task(tid)["lane"] == "blocked" and "Merge kd/" in e2e.task(tid)["question"]["text"]


def test_an_idle_leader_reads_online_after_a_picker_tick(e2e):
    """The app's "leader offline" read the leader's token *use*, so an idle leader looked dead.

    The picker ticks every 2 min and asks `hc` anyway: it now says so, even with the switch
    off and no lease, and a leader that is actually gone is never refreshed.
    """
    assert e2e.http.get("/kanban/dispatch").json()["leader"]["seen_at"] is None
    e2e.set_clock(T0)
    assert e2e.tick() == ""  # switch off: silent, but still vouches for the leader
    assert e2e.http.get("/kanban/dispatch").json()["leader"]["seen_at"] == pytest.approx(T0)
    w = e2e.hc_world()  # the leader dies
    w["terminals"].pop(e2e.leader)
    e2e.hc_state.write_text(json.dumps(w))
    for ahead in (120, 301):
        e2e.set_clock(T0 + ahead)
        e2e.tick()
        # not refreshed: the app's 5-minute window expires on its own
        assert e2e.http.get("/kanban/dispatch").json()["leader"]["seen_at"] == pytest.approx(T0)


def test_picker_down_native_reclaim_then_second_attempt(e2e):
    """The gateway's own TTL reclaim (no picker ticks for 15 min) returns the task to Ready."""
    e2e.mode = "hold"
    e2e.switch(True)
    e2e.set_clock(T0)
    tid = e2e.create()
    e2e.tick()
    first = e2e.lease()
    assert first["status"] == "active"
    e2e.set_clock(T0 + 901)
    out = e2e.board.tick({"op": "dispatch_once"})[0]  # only the native dispatcher runs
    assert out["reclaimed"] == 1 and out["spawned"] == 0
    assert e2e.board.tick({"op": "status", "id": tid})[0]["status"] == "ready"
    # The hold-mode lane is still "live" in hc: the picker must not claim beside it.
    out = e2e.tick()
    assert "kd lane(s) alive with no lease" in out
    assert e2e.task(tid)["lane"] == "ready" and e2e.lease() is None
    d = e2e.task(tid)
    assert d["comments"][-1]["body"] == f"Lease expired (no heartbeat for 15 min); back to Ready. Branch kd/{tid} kept."
    w = e2e.hc_world()
    for t in w["terminals"].values():
        if t["labels"].get("kd_role") == "lane":
            t["state"] = "finished"
    e2e.hc_state.write_text(json.dumps(w))
    e2e.tick()
    assert e2e.lease()["attempt"] == 2


def test_a_native_bypass_of_the_gate_is_not_dispatched(e2e):
    e2e.switch(True)
    tid = e2e.create()
    e2e.tick()
    assert e2e.task(tid)["lane"] == "blocked"
    e2e.board.tick({"op": "unblock", "id": tid})  # `hermes kanban unblock` from any shell
    assert e2e.task(tid)["lane"] == "ready"
    e2e.tick()
    d = e2e.task(tid)
    assert d["lane"] == "ready" and d["note"] == "Unblocked outside the app; approve it here"
    assert e2e.lease() is None and len(e2e.hc_world()["sent"]) == 1
    gate = e2e.store.conn.execute("SELECT status FROM kanban_gates WHERE task_id=?", (tid,)).fetchone()
    assert gate["status"] == "pending"  # only the phone's Approve can approve it


def test_kill_switch_stops_the_live_lane_and_new_claims(e2e):
    e2e.mode = "hold"
    e2e.switch(True)
    tid = e2e.create()
    e2e.tick()
    lease = e2e.lease()
    assert lease["status"] == "active"
    e2e.switch(False)
    e2e.tick()  # alive answers cancel_requested; the leader stops the lane and releases
    assert e2e.lease()["cancel_requested_at"] is not None
    r = e2e.cli("release", lease["id"], "--reason", "cancelled", "--client-id", "stop-1")
    assert r["status"] == 200
    d = e2e.task(tid)
    assert d["lane"] == "triage" and d["comments"][-1]["body"] == "Stopped from the phone"
    other = e2e.create("Another")
    e2e.tick()
    assert e2e.task(other)["lane"] == "ready" and e2e.lease() is None


@pytest.mark.parametrize("unsafe", ["max_spawn_1", "auto_decompose_on", "unreadable"])
def test_unsafe_native_config_stops_the_picker(e2e, unsafe):
    """t4 item 2, end to end: the config the sidecar reads (temp HERMES_HOME/config.yaml)."""
    e2e.switch(True)
    tid = e2e.create()
    b = e2e.board
    {"max_spawn_1": lambda: b.set_config(max_spawn=1), "auto_decompose_on": lambda: b.set_config(auto_decompose=True),
     "unreadable": lambda: (b.hermes_home / "config.yaml").write_text("kanban: {max_spawn: [0\n")}[unsafe]()
    e2e.tick()
    assert e2e.lease() is None and e2e.task(tid)["lane"] == "ready" and e2e.hc_world()["sent"] == []
    st = e2e.http.get("/kanban/dispatch").json()
    assert st["enabled"] is False and st["reason"] == "native_unsafe"
    b.set_config()
    e2e.tick()
    assert e2e.task(tid)["lane"] == "blocked"  # dispatched and gated once it is safe


def test_the_leader_refuses_a_lease_whose_allowlist_changed(e2e):
    e2e.switch(True)
    tid = e2e.create()
    r = httpx.post(f"{e2e.internal_url}/internal/kanban/dispatch/claim",
                   headers=auth((e2e.tmp / "cfg" / "kd-picker.token").read_text()), json={"holder": "kd-leader"})
    lease = r.json()["lease"]
    e2e.cfg.write_text(e2e.cfg.read_text() + "\n# edited\n")
    r = subprocess.run([sys.executable, str(LEADER), f"KD-DISPATCH {tid} {lease['id']}"], env=e2e.env(), timeout=60)
    assert r.returncode == 0
    row = e2e.app.state.bridge.dispatch_store.lease(lease["id"])
    assert row["end_reason"] == "failed" and e2e.task(tid)["lane"] == "ready"


def test_leader_cli_never_puts_the_token_in_output(e2e):
    e2e.switch(True)
    tok = (e2e.tmp / "cfg" / "kd-leader.token").read_text()
    r = subprocess.run([sys.executable, "-m", "hermes_mobile_bridge.cli", "kd", "status"], env=e2e.env(),
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0 and tok not in r.stdout + r.stderr and json.loads(r.stdout)["status"] == 200
    assert not os.path.exists(e2e.tmp / "unused.db")  # kd verbs never open a bridge DB


@pytest.mark.parametrize("status", ["idle", "done"])
def test_a_leader_terminal_with_another_name_still_claims(tmp_path, status):
    """Part B regressions: KD_LEADER=kd-leader-scratch was sent as the claim holder (400, silent);
    then `hc send --if idle` refused a leader Claude Code reports as "done" (handoff_failed x2)."""
    w = E2E(tmp_path, leader="kd-leader-scratch", leader_status=status)
    try:
        tid = w.create()
        w.switch(True)
        assert w.tick() == ""
        sent = w.hc_world()["sent"]
        assert sent and sent[-1]["text"].startswith(f"KD-DISPATCH {tid} l_")
        assert w.task(tid)["lane"] == "blocked"  # the fake leader ran to the merge gate
    finally:
        w.close()
    assert w.board.hits() == []


def test_merge_ran_but_lease_ended_before_complete(e2e):
    """t4 part B run 2: a merge that ran (gate-executed) on a lease released before `complete`.
    The next claim sees no approved merge gate; it must complete with no lane and no 2nd merge."""
    e2e.switch(True)
    tid = e2e.create()
    e2e.tick()  # the merge gate
    e2e.http.post(f"/kanban/tasks/{tid}/approve")
    e2e.mode = "merge_then_die"
    e2e.tick()  # merged + gate-executed, then released
    merge_commit = git(e2e.repo, "rev-parse", "main")
    assert git(e2e.repo, "log", "-1", "--format=%s") == f"Merge kd/{tid}"
    assert e2e.task(tid)["lane"] == "ready" and e2e.lease() is None
    lanes_before = {n for n, t in e2e.hc_world()["terminals"].items() if t["labels"].get("kd_role") == "lane"}
    e2e.mode = "normal"
    e2e.tick()  # re-claim: unfinished merge -> complete directly
    d = e2e.task(tid)
    assert d["lane"] == "done"
    assert git(e2e.repo, "rev-parse", "main") == merge_commit  # no second merge
    lanes_after = {n for n, t in e2e.hc_world()["terminals"].items() if t["labels"].get("kd_role") == "lane"}
    assert lanes_after == lanes_before  # no lane started
    leases = e2e.app.state.bridge.dispatch_store.leases_for(tid)
    assert [x["end_reason"] for x in leases] == ["gate", "failed", "completed"]


def test_a_dispatch_line_the_bridge_does_not_back_is_ignored(e2e, tmp_path):
    """t4 part B run 2: the leader must judge KD-DISPATCH by `kd show`, not by hc's sender."""
    env = e2e.env()
    for line in ("KD-DISPATCH t_nope l_000000000000", "KD-DISPATCH t_x l_zz"):
        r = subprocess.run([sys.executable, str(LEADER), *line.split()], env=env, capture_output=True, text=True,
                           timeout=60)
        assert r.returncode == 0
    assert "ignored a KD-DISPATCH the bridge does not back" in e2e.leader_log.read_text()
    assert [n for n, t in e2e.hc_world()["terminals"].items() if t["labels"].get("kd_role") == "lane"] == []
