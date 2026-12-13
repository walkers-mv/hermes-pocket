"""KANBAN dispatcher contract tests (P1b; design v1 §3 + v2 §2.4-2.5), over the fake sidecar
AND the real one on a temp native board. httpx.ASGITransport, fake upstream, temp allowlist,
a scratch git repo in tmp. No ~/.hermes, no live service, no LLM.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import subprocess
from pathlib import Path

import httpx
import pytest

from conftest import UPSTREAM_KEY, auth
from hermes_mobile_bridge import kanban_dispatch as kd
from hermes_mobile_bridge.config import Settings

pytestmark = pytest.mark.anyio
T0 = 1_800_000_000.0
SENT = "PURPLE-KD-sentinel"
GIT_ENV = {"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
           "GIT_AUTHOR_EMAIL": "t@example.invalid", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@example.invalid"}


def git(cwd, *args) -> str:
    return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, check=True,
                          env={**os.environ, **GIT_ENV}).stdout.strip()


def scratch_repo(root: Path) -> tuple[Path, Path]:
    repo, wroot = root / "kd-scratch", root / "kd-worktrees"
    repo.mkdir(parents=True)
    wroot.mkdir()
    git(repo, "init", "-q", "-b", "main")
    (repo / "README").write_text("scratch\n")
    git(repo, "add", "README")
    git(repo, "commit", "-q", "-m", "init")
    return repo, wroot


def allowlist_text(repo: Path, wroot: Path, *, failure_limit=2, cap=6, merge="approve") -> str:
    return (f'failure_limit = {failure_limit}\ndaily_claim_cap = {cap}\n\n[[repo]]\nname = "kd-scratch"\n'
            f'path = "{repo}"\nbase_branch = "main"\nworktree_root = "{wroot}"\nmerge = "{merge}"\n')


@pytest.fixture
def scratch(tmp_path):
    repo, wroot = scratch_repo(tmp_path / "work")
    cfg = tmp_path / "dispatch.toml"
    cfg.write_text(allowlist_text(repo, wroot))
    return {"repo": repo, "wroot": wroot, "cfg": cfg}


@pytest.fixture
def settings(tmp_path, scratch) -> Settings:
    return Settings(hermes_api_url="http://hermes.test", hermes_api_key=UPSTREAM_KEY,
                    db_path=str(tmp_path / "bridge.db"), multiplex_profiles=True,
                    dispatch_config=str(scratch["cfg"]), dispatch_sweep_s=0)


@pytest.fixture
def kanban_native(kb):
    return kb.client


class Clock:
    def __init__(self, app, kb):
        self.app, self.kb, self.t = app, kb, T0
        app.state.bridge.clock = lambda: self.t
        kb.set_clock(self.t)

    def set(self, t):
        self.t = t
        self.kb.set_clock(t)

    def advance(self, s):
        self.set(self.t + s)


@pytest.fixture
def clk(app, kb):
    return Clock(app, kb)


@pytest.fixture
async def svc(app):
    """The service side: a loopback client (picker + leader tokens)."""
    ds = app.state.bridge.dispatch_store
    _, picker = ds.create_token("hermes-picker", "picker")
    _, leader = ds.create_token("kd-leader", "leader")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.state.internal_app,
                                                               client=("127.0.0.1", 50000)),
                                 base_url="http://127.0.0.1:8644") as c:
        yield {"c": c, "picker": picker, "leader": leader, "ds": ds}


@pytest.fixture
def switch_on(store):
    store.swap_flag("dispatch_enabled", "1")


async def ready_kd(client, token, title="Do it", workspace="kd-scratch", **kw):
    r = await client.post("/kanban/tasks", headers=auth(token),
                          json={"title": title, "lane": "ready", "assignee": "@kd", "workspace": workspace, **kw})
    assert r.status_code == 201, r.text
    return r.json()


async def claim(svc, key=None, expect=201):
    r = await svc["c"].post("/internal/kanban/dispatch/claim", headers=auth(svc["picker"]),
                            json={"holder": "kd-leader", **({"idempotency_key": key} if key else {})})
    assert r.status_code == expect, r.text
    return r.json() if r.content else None


async def lcall(svc, method, path, body=None, who="leader", expect=200):
    r = await svc["c"].request(method, path, headers=auth(svc[who]), json=body)
    assert r.status_code == expect, r.text
    return r.json() if r.content else None


async def accept(svc, lease, scratch):
    task = lease["task_id"]
    return await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/accept",
                       {"lane_name": "kd-abc123", "branch": f"kd/{task}", "worktree": f"{scratch['wroot']}/{task}",
                        "base_ref": git(scratch["repo"], "rev-parse", "main")})


async def detail(client, token, tid):
    return (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()


async def sweep(app):
    await app.state.bridge.dispatch_sweep() if hasattr(app.state.bridge, "dispatch_sweep") else None


def native_reclaim(kb):
    """The gateway's TTL reclaim: the real dispatcher (max_spawn=0) or the fake's stand-in."""
    if kb.kind == "real":
        out = kb.board.tick({"op": "dispatch_once"})[0]
        assert out["spawned"] == 0
    else:
        kb.client.reclaim_expired()


async def alive(svc, lease_id, seq, leader="working", lane="working", turn=None, expect=200):
    return await lcall(svc, "POST", f"/internal/kanban/leases/{lease_id}/alive",
                       {"seq": seq, "leader": leader, "lane": lane, "lane_turn": turn}, who="picker", expect=expect)


# ------------------------------------------------------------------ credentials
async def test_tokens_never_cross_device_and_service_routes(client, svc, pair_device):
    dev = await pair_device()
    for tok in (svc["picker"], svc["leader"]):
        assert (await client.get("/kanban/boards", headers=auth(tok))).status_code == 401
    r = await svc["c"].get("/internal/kanban/dispatch/state", headers=auth(dev))
    assert r.status_code == 401
    r = await svc["c"].get("/internal/kanban/dispatch/state", headers=auth("hms_picker_nottherealone"))
    assert r.status_code == 401
    tokens = svc["ds"].list_tokens()
    assert all(len(r["name"]) for r in tokens)
    raw = svc["ds"].s.conn.execute("SELECT token_hash FROM service_tokens").fetchall()
    assert svc["picker"] not in {x["token_hash"] for x in raw} and all(len(x["token_hash"]) == 64 for x in raw)


async def test_service_routes_are_loopback_only(app, svc):
    # F1: the tailnet (main) app has no /internal routes at all ...
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 5)),
                                 base_url="http://127.0.0.1:8643") as main:
        r = await main.get("/internal/kanban/dispatch/state", headers=auth(svc["picker"]))
        assert r.status_code == 404
    # ... and the internal app still refuses a non-loopback peer (defence in depth).
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.state.internal_app,
                                                               client=("100.101.1.2", 5)),
                                 base_url="http://100.100.100.100:8643") as tailnet:
        r = await tailnet.get("/internal/kanban/dispatch/state", headers=auth(svc["picker"]))
        assert r.status_code == 403 and r.json()["error"]["code"] == "loopback_only"
    r = await svc["c"].get("/internal/kanban/dispatch/state",
                           headers={**auth(svc["picker"]), "X-Forwarded-For": "1.2.3.4"})
    assert r.status_code == 403


async def test_scope_table(svc, switch_on):
    lid = "l_000000000000"
    leader_only = [("GET", f"/internal/kanban/leases/{lid}"), ("POST", f"/internal/kanban/leases/{lid}/accept"),
                   ("POST", f"/internal/kanban/leases/{lid}/notes"), ("POST", f"/internal/kanban/leases/{lid}/gate"),
                   ("POST", f"/internal/kanban/leases/{lid}/complete"),
                   ("POST", "/internal/kanban/gates/g_000000000000/executed")]
    picker_only = [("POST", "/internal/kanban/dispatch/claim"), ("POST", f"/internal/kanban/leases/{lid}/alive")]
    for m, p in leader_only:
        r = await svc["c"].request(m, p, headers=auth(svc["picker"]), json={})
        assert r.status_code == 403 and r.json()["error"]["code"] == "wrong_scope", p
    for m, p in picker_only:
        r = await svc["c"].request(m, p, headers=auth(svc["leader"]), json={})
        assert r.status_code == 403, p
    r = await svc["c"].post(f"/internal/kanban/leases/{lid}/release", headers=auth(svc["picker"]),
                            json={"client_id": "x", "reason": "failed"})
    assert r.status_code == 403
    for who in ("picker", "leader"):
        assert (await svc["c"].get("/internal/kanban/dispatch/state", headers=auth(svc[who]))).status_code == 200


async def test_revoked_token_and_phone_revoke(client, svc, pair_device):
    dev = await pair_device()
    tokens = {r["name"]: r["id"] for r in svc["ds"].list_tokens()}
    r = await client.post(f"/kanban/dispatch/credentials/{tokens['hermes-picker']}/revoke", headers=auth(dev))
    assert r.status_code == 204
    assert (await svc["c"].get("/internal/kanban/dispatch/state", headers=auth(svc["picker"]))).status_code == 401
    r = await client.post(f"/kanban/dispatch/credentials/{tokens['hermes-picker']}/revoke", headers=auth(dev))
    assert r.status_code == 404


# ------------------------------------------------------------------ claim
async def test_claim_picks_the_oldest_eligible_task_only(client, pair_device, svc, kb, clk, switch_on):
    dev = await pair_device()
    clk.set(T0)
    hermes_kd = kb.add_raw("kd from a chat", created_by="default", assignee="kd", tenant="default", triage=False)
    clk.set(T0 + 1)
    elsewhere = await ready_kd(client, dev, "not allowlisted", workspace="~/random")
    clk.set(T0 + 2)
    held = await ready_kd(client, dev, "held")
    await client.patch(f"/kanban/tasks/{held['id']}", headers=auth(dev), json={"dispatch_hold": True})
    clk.set(T0 + 3)
    parent = await client.post("/kanban/tasks", headers=auth(dev), json={"title": "parent"})
    dep = await ready_kd(client, dev, "dependent")
    await client.post(f"/kanban/tasks/{dep['id']}/links", headers=auth(dev),
                      json={"type": "depends_on", "task_id": parent.json()["id"]})
    clk.set(T0 + 4)
    mine = await client.post("/kanban/tasks", headers=auth(dev), json={"title": "mine", "lane": "ready"})
    clk.set(T0 + 5)
    first = await ready_kd(client, dev, "first")
    clk.set(T0 + 6)
    await ready_kd(client, dev, "second")
    r = await claim(svc)
    assert r["task_id"] == first["id"] and r["lease"]["attempt"] == 1 and r["lease"]["status"] == "offered"
    d = await detail(client, dev, first["id"])
    assert d["lane"] == "running" and d["note"] == "Claimed by kd-leader" and d["note_kind"] == "heartbeat"
    assert [(c["author"], c["author_kind"]) for c in d["comments"]] == [("hermes-picker", "agent")]
    assert [x["label"] for x in d["runs"]] == ["Run 1 · running"]
    # The skipped ones say why, once; Hermes's own kd task is never dispatched.
    assert (await detail(client, dev, hermes_kd))["note"] == "Assigned to kd outside the app; not dispatched"
    assert (await detail(client, dev, elsewhere["id"]))["note"] == "Workspace not on the dispatch allowlist"
    for t in (held, mine.json()):
        assert (await detail(client, dev, t["id"]))["lane"] == "ready"
    assert (await detail(client, dev, dep["id"]))["lane"] == "todo"


async def test_a_task_forced_ready_behind_the_adapters_back_is_not_claimed(client, pair_device, svc, kb, switch_on):
    """t4 item 1: native status alone never makes a task claimable."""
    dev = await pair_device()
    t = await client.post("/kanban/tasks", headers=auth(dev),
                          json={"title": "parked", "lane": "todo", "assignee": "@kd", "workspace": "kd-scratch"})
    tid = t.json()["id"]
    if kb.kind == "real":
        kb.board.tick({"op": "unblock", "id": tid})  # `hermes kanban unblock` from a shell: scheduled -> ready
        assert kb.board.tick({"op": "status", "id": tid})[0]["status"] == "ready"
    else:
        kb.client.unblock(kb.client.tasks[tid])
    assert (await detail(client, dev, tid))["lane"] == "ready"
    assert await claim(svc, expect=204) is None
    d = await detail(client, dev, tid)
    assert d["lane"] == "ready" and d["note"] == "Moved to Ready outside the app; move it to Ready here to dispatch"
    # the owner's explicit move to Ready is what authorises it.
    await client.post(f"/kanban/tasks/{tid}/move", headers=auth(dev), json={"lane": "todo"})
    await client.post(f"/kanban/tasks/{tid}/move", headers=auth(dev), json={"lane": "ready"})
    assert (await claim(svc))["task_id"] == tid


async def test_a_natively_unblocked_gate_is_not_dispatched(client, pair_device, svc, kb, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    g = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "g1", "kind": "push", "params": {"repo": "kd-scratch", "ref": "kd/x", "remote": "origin"},
                     "reason": "wants to push"})
    assert g["lane"] == "blocked"
    if kb.kind == "real":
        kb.board.tick({"op": "unblock", "id": t["id"]})
    else:
        kb.client.unblock(kb.client.tasks[t["id"]])
    assert await claim(svc, expect=204) is None
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "ready" and d["note"] == "Unblocked outside the app; approve it here"


async def test_one_live_lease_box_wide(client, pair_device, svc, switch_on):
    dev = await pair_device()
    await ready_kd(client, dev, "a")
    await ready_kd(client, dev, "b")
    rs = await asyncio.gather(*(svc["c"].post("/internal/kanban/dispatch/claim", headers=auth(svc["picker"]),
                                              json={"holder": "kd-leader"}) for _ in range(2)))
    assert sorted(r.status_code for r in rs) == [201, 409]
    assert (await claim(svc, expect=409)) == {"error": {"code": "lease_active", "message":
                                                        "a lease is live (D32: one lane at a time)"}}
    with pytest.raises(Exception):  # the DB itself refuses a second live lease
        svc["ds"].s.conn.execute("INSERT INTO kanban_leases(id, task_id, profile, holder, status, lock, attempt, "
                                 "claimed_at) VALUES ('l_x', 't', 'default', 'kd-leader', 'active', 'kd:l_x', 1, 0)")


async def test_claim_idempotency_key(client, pair_device, svc, switch_on):
    dev = await pair_device()
    await ready_kd(client, dev)
    a = await claim(svc, key="tick-1")
    b = await claim(svc, key="tick-1")
    assert a == b
    assert svc["ds"].s.conn.execute("SELECT COUNT(*) AS n FROM kanban_leases").fetchone()["n"] == 1


async def test_nothing_eligible_is_204_and_bad_bodies_400(svc, switch_on):
    assert await claim(svc, expect=204) is None
    for body in ({}, {"holder": "t4"}, {"holder": "kd-leader", "idempotency_key": "x y"}, {"holder": "kd-leader", "x": 1}):
        r = await svc["c"].post("/internal/kanban/dispatch/claim", headers=auth(svc["picker"]), json=body)
        assert r.status_code == 400, body


# ------------------------------------------------------------------ kill switch, unsafe config
async def test_kill_switch_is_off_by_default_and_stops_the_live_lease(client, pair_device, svc, store):
    dev = await pair_device()
    await ready_kd(client, dev)
    r = await claim(svc, expect=423)
    assert r["error"] == {"code": "dispatch_disabled", "message": "dispatch is off", "reason": "switched_off"}
    r = await client.put("/kanban/dispatch", headers=auth(dev), json={"enabled": True})
    assert r.status_code == 200 and r.json()["enabled"] is True
    lease = (await claim(svc))["lease"]
    r = await client.put("/kanban/dispatch", headers=auth(dev), json={"enabled": False})
    assert r.json()["enabled"] is False and r.json()["active"]["cancel_requested"] is True
    a = await alive(svc, lease["id"], 1)
    assert a["cancel_requested"] is True
    assert (await claim(svc, expect=423))["error"]["reason"] == "switched_off"


@pytest.mark.parametrize("cfg", ["auto_decompose_on", "max_spawn_1", "max_spawn_unset", "unreadable", "missing"])
async def test_unsafe_native_config_disables_dispatch(client, pair_device, svc, kb, switch_on, cfg):
    """t4 item 2: config.yaml says Hermes could start work by itself -> no claims, fail closed."""
    dev = await pair_device()
    await ready_kd(client, dev)
    if kb.kind == "real":
        b = kb.board
        {"auto_decompose_on": lambda: b.set_config(auto_decompose=True),
         "max_spawn_1": lambda: b.set_config(max_spawn=1),
         "max_spawn_unset": lambda: b.set_config(max_spawn=None),
         "unreadable": lambda: (b.hermes_home / "config.yaml").write_text("kanban: [broken\n"),
         "missing": lambda: (b.hermes_home / "config.yaml").unlink()}[cfg]()
    else:
        s = kb.client.safety
        {"auto_decompose_on": lambda: s.update(auto_decompose=True), "max_spawn_1": lambda: s.update(max_spawn=1),
         "max_spawn_unset": lambda: s.update(max_spawn=None),
         "unreadable": lambda: s.update(readable=False, auto_decompose=True),
         "missing": lambda: s.update(auto_decompose=True, max_spawn=None)}[cfg]()
    st = await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    assert st["enabled"] is False and st["reason"] == "native_unsafe"
    r = await claim(svc, expect=423)
    assert r["error"]["reason"] == "native_unsafe"
    ph = (await client.get("/kanban/dispatch", headers=auth(dev))).json()
    assert ph["enabled"] is False and "native_unsafe" in ph["reasons"]


async def test_a_kd_hermes_profile_disables_dispatch(client, pair_device, svc, kb, switch_on):
    if kb.kind != "fake":
        pytest.skip("a profile dir on the real temp board is covered in test_kanban_sidecar.py")
    kb.client.profiles.add("kd")
    st = await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    assert st["reason"] == "kd_is_a_profile"


def test_cli_dispatch_switch(store, settings, capsys):
    from hermes_mobile_bridge.cli import cmd_dispatch_status, cmd_dispatch_switch
    assert cmd_dispatch_switch(argparse.Namespace(dispatchcmd="on"), store, settings) == 0
    assert store.get_flag("dispatch_enabled") == "1"
    assert cmd_dispatch_switch(argparse.Namespace(dispatchcmd="off"), store, settings) == 0
    assert store.get_flag("dispatch_enabled") == "0"
    cmd_dispatch_status(argparse.Namespace(), store, settings)
    out = capsys.readouterr().out
    assert "switch: off" in out and "allowlist: ok" in out and "repos=kd-scratch" in out


# ------------------------------------------------------------------ allowlist
async def test_allowlist_fails_closed(client, pair_device, svc, scratch, switch_on, tmp_path):
    dev = await pair_device()
    await ready_kd(client, dev)
    cfg = scratch["cfg"]
    for bad in ("not = [toml", 'surprise = 1\n', allowlist_text(scratch["repo"], scratch["repo"] / "wt"),
                allowlist_text(tmp_path, scratch["wroot"])):
        (scratch["repo"] / "wt").mkdir(exist_ok=True)
        cfg.write_text(bad)
        os.utime(cfg, ns=(1, os.stat(cfg).st_mtime_ns + 1000))
        r = await claim(svc, expect=423)
        assert r["error"]["reason"] == "allowlist_invalid", bad
    cfg.unlink()
    assert (await claim(svc, expect=423))["error"]["reason"] == "allowlist_invalid"
    ph = (await client.get("/kanban/dispatch", headers=auth(dev))).json()
    assert ph["allowlist"]["error"] == "allowlist file unreadable" and ph["allowlist"]["repos"] == []


def test_allowlist_validation(scratch, tmp_path):
    repo, wroot = scratch["repo"], scratch["wroot"]
    ok = kd.parse_allowlist(allowlist_text(repo, wroot).encode())
    assert ok.ok and ok.resolve("kd-scratch").path == str(repo) and ok.resolve(str(repo)).name == "kd-scratch"
    assert ok.resolve("~/kd-scratch") is None and len(ok.sha) == 64
    link = tmp_path / "link"
    link.symlink_to(repo)
    notgit = tmp_path / "notgit"
    notgit.mkdir()
    cases = {
        "symlink": allowlist_text(link, wroot), "not git": allowlist_text(notgit, wroot),
        "relative": allowlist_text(Path("rel/path"), wroot),
        "inside": allowlist_text(repo, repo), "merge": allowlist_text(repo, wroot, merge="always"),
        "limit": allowlist_text(repo, wroot, failure_limit=0),
    }
    for name, text in cases.items():
        with pytest.raises(kd.AllowlistError):
            kd.parse_allowlist(text.encode())
    # The hard denylist, against the real home's paths (string checks: nothing there is read).
    home = kd.real_home()
    for p in (f"{home}/.hermes", f"{home}/.hermes/kanban", f"{home}/hermes-mobile", f"{home}/hermes-mobile/bridge",
              f"{home}/hermes-mobile-live", f"{home}/.config/hermes-mobile", f"{home}/.ssh",
              f"{home}/.local/share/uv/tools/hermes-agent", home, "/"):
        with pytest.raises(kd.AllowlistError, match="denylist"):
            kd.parse_allowlist(allowlist_text(Path(p), wroot).encode())
        with pytest.raises(kd.AllowlistError, match="denylist"):
            kd.parse_allowlist(allowlist_text(repo, Path(p)).encode())
    # ~/hermes-mobile-kd1 (a lane worktree) is NOT ~/hermes-mobile: prefix match is per path part.
    assert not kd._is_denied(f"{home}/hermes-mobile-kd1", home)


async def test_daily_claim_cap(client, pair_device, svc, scratch, switch_on, clk):
    scratch["cfg"].write_text(allowlist_text(scratch["repo"], scratch["wroot"], cap=1))
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                {"client_id": "r1", "reason": "handoff_failed"}, who="picker")
    assert (await detail(client, dev, t["id"]))["lane"] == "ready"
    assert (await claim(svc, expect=423))["error"]["reason"] == "daily_cap"
    clk.advance(86400)
    assert (await claim(svc))["task_id"] == t["id"]


# ------------------------------------------------------------------ lease lifecycle
async def test_alive_seq_and_heartbeat_keep_the_claim(client, pair_device, svc, scratch, switch_on, clk, kb):
    dev = await pair_device()
    await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    for i in range(1, 4):
        clk.advance(600)
        assert (await alive(svc, lease["id"], i))["ignored"] is False
        native_reclaim(kb)  # each alive extended the native claim, so nothing is reclaimed
    assert (await alive(svc, lease["id"], 2))["ignored"] is True
    st = await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    assert st["active_lease"]["status"] == "active"


async def test_expiry_attempts_failure_limit_and_try_again(client, pair_device, svc, scratch, switch_on, clk, kb):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    for attempt in (1, 2):
        lease = (await claim(svc))["lease"]
        assert lease["attempt"] == attempt
        await accept(svc, lease, scratch)
        clk.advance(901)  # no alive: the picker (the gateway) is down
        native_reclaim(kb)
        st = await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")  # sweeps
        assert st["active_lease"] is None
        assert svc["ds"].lease(lease["id"])["status"] == "expired"
    d = await detail(client, dev, t["id"])
    bodies = [c["body"] for c in d["comments"]]
    assert sum(b.startswith("Lease expired (no heartbeat for 15 min); back to Ready.") for b in bodies) == 2
    assert d["lane"] == "blocked" and d["needs_you"] is True
    assert d["question"]["text"] == "Dispatch failed 2 times (expired, expired). Try again?"
    assert await claim(svc, expect=204) is None
    r = await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    assert r.json()["lane"] == "ready"
    assert (await claim(svc))["lease"]["attempt"] == 1  # Try again resets the count


async def test_handoff_timeout_and_handoff_failed(client, pair_device, svc, switch_on, clk):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    clk.advance(301)  # never accepted
    await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    assert svc["ds"].lease(lease["id"])["end_reason"] == "handoff_timeout"
    assert (await detail(client, dev, t["id"]))["lane"] == "ready"
    lease = (await claim(svc))["lease"]
    r = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                    {"client_id": "h1", "reason": "handoff_failed"}, who="picker")
    assert r["lease"]["status"] == "released"
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "blocked"  # 2 failures = the limit
    ended = [c["body"] for c in d["comments"] if "back to Ready" in c["body"]]
    assert len(ended) == 2 and not any("kept" in b for b in ended)  # no spawn ever made kd/<task>


async def test_release_comment_says_branch_kept_only_when_it_exists(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    git(scratch["repo"], "branch", f"kd/{t['id']}", "main")  # an earlier attempt's branch
    lease = (await claim(svc))["lease"]
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                {"client_id": "k1", "reason": "handoff_failed"}, who="picker")
    bodies = [c["body"] for c in (await detail(client, dev, t["id"]))["comments"]]
    assert bodies[-1] == f"Attempt 1 ended (handoff_failed); back to Ready. Branch kd/{t['id']} kept."


async def test_leader_gone_for_15_min_is_an_expiry(client, pair_device, svc, scratch, switch_on, clk):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    await alive(svc, lease["id"], 1, leader="gone", lane="gone")
    clk.advance(600)
    await alive(svc, lease["id"], 2, leader="gone", lane="gone")
    assert svc["ds"].lease(lease["id"])["status"] == "active"
    clk.advance(400)
    await alive(svc, lease["id"], 3, leader="gone", lane="gone", expect=200)
    assert svc["ds"].lease(lease["id"])["end_reason"] == "leader_gone"
    assert (await detail(client, dev, t["id"]))["lane"] == "ready"


async def test_quiet_4h_is_a_question_and_stops_the_lane(client, pair_device, svc, scratch, switch_on, clk):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    for i in range(1, 18):  # alive keeps the claim, but the lane's turn never moves
        clk.advance(900)
        a = await alive(svc, lease["id"], i, turn=7)
    assert a["status"] == "gated" and a["cancel_requested"] is True
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "blocked" and d["question"]["text"] == "Lane quiet for 4 h. Keep waiting? (Deny stops it)"
    r = await client.post(f"/kanban/tasks/{t['id']}/deny", headers=auth(dev))
    assert r.json()["lane"] == "triage"


async def test_progress_resets_the_quiet_clock(client, pair_device, svc, scratch, switch_on, clk):
    dev = await pair_device()
    await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    for i in range(1, 25):
        clk.advance(900)
        a = await alive(svc, lease["id"], i, turn=i)  # the lane's turn moves: progress
    assert a["status"] == "active"


async def test_readopt_after_an_outage_longer_than_the_ttl(client, pair_device, svc, scratch, switch_on, clk, kb):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    clk.advance(1000)
    native_reclaim(kb)
    await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    assert svc["ds"].lease(lease["id"])["status"] == "expired"
    a = await alive(svc, lease["id"], 1, lane="working")
    assert a["status"] == "active"
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "running" and "Lease re-adopted" in [c["body"] for c in d["comments"]]
    assert (await detail(client, dev, t["id"]))["runs"][0]["label"].startswith("Run 2")
    # A gone lane is never re-adopted.
    clk.advance(1000)
    native_reclaim(kb)
    await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    await alive(svc, lease["id"], 2, lane="gone", leader="idle", expect=409)


async def test_moving_a_running_task_on_the_phone_ends_the_lease_without_a_failure(
        client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    await client.post(f"/kanban/tasks/{t['id']}/move", headers=auth(dev), json={"lane": "triage"})
    await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    row = svc["ds"].lease(lease["id"])
    assert (row["status"], row["end_reason"]) == ("cancelled", "moved_outside")
    assert svc["ds"].s.kanban_overlay([t["id"]])[t["id"]]["dispatch_attempts"] == 0


# ------------------------------------------------------------------ leader routes
async def test_show_accept_notes_and_timeline(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev, title="Show me")
    lease = (await claim(svc))["lease"]
    s = await lcall(svc, "GET", f"/internal/kanban/leases/{lease['id']}")
    assert s["task"]["title"] == "Show me" and s["repo"]["name"] == "kd-scratch" and s["approved_gates"] == []
    assert s["allowlist_sha"] == lease["allowlist_sha"]
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/notes",
                {"client_id": "n0", "text": "too early"}, expect=409)
    for bad in ({"lane_name": "x y"}, {"branch": "main"}, {"worktree": "/tmp/elsewhere"}, {"base_ref": "HEAD"}):
        body = {"lane_name": "kd-abc123", "branch": f"kd/{t['id']}", "worktree": f"{scratch['wroot']}/{t['id']}",
                "base_ref": git(scratch["repo"], "rev-parse", "main"), **bad}
        await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/accept", body, expect=400)
    a1 = await accept(svc, lease, scratch)
    assert a1["lease"]["status"] == "active" and await accept(svc, lease, scratch) == a1  # idempotent
    for i, txt in enumerate(("Starting", "Tests pass")):
        n = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/notes", {"client_id": f"n{i}", "text": txt})
        assert n == {"cancel_requested": False}
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/notes", {"client_id": "n1", "text": "Tests pass"})
    d = await detail(client, dev, t["id"])
    assert (d["note"], d["note_kind"]) == ("Tests pass", "heartbeat")
    run = d["runs"][0]
    ev = (await client.get(f"/kanban/tasks/{t['id']}/runs/{run['id']}/events", headers=auth(dev))).json()["items"]
    assert [e["text"] for e in ev if e["kind"] == "heartbeat"] == ["Claimed by kd-leader", "Starting", "Tests pass"]


async def test_gate_question_approve_and_pinned_merge(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    base = {"repo": "kd-scratch", "branch": f"kd/{t['id']}", "into": "main", "head_sha": "1a2b3c4d5e", "commits": 3}
    for bad in ({**base, "into": "release"}, {**base, "branch": "kd/other"}, {**base, "repo": "x"},
                {**base, "head_sha": "zz"}, {**base, "extra": 1}):
        await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "bad", "kind": "merge", "params": bad, "reason": "r"}, expect=400)
    g = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "g1", "kind": "merge", "params": base, "reason": "all green"})
    assert g["question"] == (f"Merge kd/{t['id']} (3 commits, head 1a2b3c4) into main in kd-scratch? "
                             "Lane says: all green")
    assert g["lease"]["status"] == "gated"
    again = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                        {"client_id": "g1", "kind": "merge", "params": base, "reason": "all green"})
    assert again == g
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/complete",
                {"client_id": "c1", "summary": "x"}, expect=409)
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "blocked" and d["question"]["text"] == g["question"]
    r = await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    assert r.json()["lane"] == "ready"
    lease2 = (await claim(svc))["lease"]
    s = await lcall(svc, "GET", f"/internal/kanban/leases/{lease2['id']}")
    assert [(x["kind"], x["params"]["head_sha"]) for x in s["approved_gates"]] == [("merge", "1a2b3c4d5e")]
    assert s["attempts"] == [{"lease": lease["id"], "end_reason": "gate", "branch": f"kd/{t['id']}"}]
    await accept(svc, lease2, scratch)
    path = f"/internal/kanban/gates/{g['gate_id']}/executed"
    await lcall(svc, "POST", path, {"lease_id": lease2["id"], "head_sha": "9999999", "result": "merged"}, expect=409)
    ok = await lcall(svc, "POST", path, {"lease_id": lease2["id"], "head_sha": "1a2b3c4d5e", "result": "merged"})
    assert ok["status"] == "executed"
    c = await lcall(svc, "POST", f"/internal/kanban/leases/{lease2['id']}/complete",
                    {"client_id": "c1", "summary": "Merged.", "branch": f"kd/{t['id']}", "commits": ["1a2b3c4d5e"]})
    assert c["lease"]["status"] == "completed"
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "done" and d["comments"][-1]["body"] == "Merged." and d["comments"][-1]["author_kind"] == "agent"


async def test_deny_a_gate_goes_to_triage_and_is_recorded(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    g = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "g", "kind": "restart", "params": {"what": "hermes-gateway"}, "reason": "needs it"})
    assert "The dispatcher never does this itself" in g["question"]
    r = await client.post(f"/kanban/tasks/{t['id']}/deny", headers=auth(dev))
    assert r.json()["lane"] == "triage"
    assert svc["ds"].gate(g["gate_id"])["status"] == "denied"
    assert svc["ds"].gate(g["gate_id"])["decided_by"] == "alice"


async def test_merge_gate_refused_for_a_merge_never_repo(client, pair_device, svc, scratch, switch_on):
    scratch["cfg"].write_text(allowlist_text(scratch["repo"], scratch["wroot"], merge="never"))
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    r = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "g", "kind": "merge", "reason": "r",
                     "params": {"repo": "kd-scratch", "branch": f"kd/{t['id']}", "into": "main",
                                "head_sha": "abcdef1", "commits": 1}}, expect=409)
    assert r["error"]["code"] == "merge_not_allowed"


async def test_stop_from_the_phone_then_cancelled_release(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    assert (await client.post(f"/kanban/tasks/{t['id']}/stop", headers=auth(dev))).status_code == 409
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    r = await client.post(f"/kanban/tasks/{t['id']}/stop", headers=auth(dev))
    assert r.json()["lease"]["cancel_requested"] is True
    n = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/notes", {"client_id": "n", "text": "stopping"})
    assert n["cancel_requested"] is True
    rel = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                      {"client_id": "r", "reason": "cancelled"})
    assert rel["lease"]["status"] == "cancelled"
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "triage" and d["comments"][-1]["body"] == "Stopped from the phone"
    # Ending it again the same way is fine; another way is 409.
    assert (await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                        {"client_id": "r2", "reason": "cancelled"}))["lease"]["status"] == "cancelled"
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                {"client_id": "r3", "reason": "failed"}, expect=409)


async def test_gate_violation_release_blocks_with_the_check(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                {"client_id": "v", "reason": "gate_violation", "detail": "base_branch_moved"})
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "blocked" and d["question"]["text"] == ("Gate check failed: base_branch_moved. "
                                                                "Look before approving.")
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                {"client_id": "v2", "reason": "gate_violation", "detail": "has spaces in it"}, expect=400)


async def test_another_profiles_lease_is_not_found(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    _, other = svc["ds"].create_token("other-leader", "leader", "partner")
    r = await svc["c"].get(f"/internal/kanban/leases/{lease['id']}", headers=auth(other))
    assert r.status_code == 404


async def test_phone_dispatch_status_never_shows_secrets(client, pair_device, svc, switch_on, scratch):
    dev = await pair_device()
    await lcall(svc, "GET", "/internal/kanban/dispatch/state", who="picker")
    r = await client.get("/kanban/dispatch", headers=auth(dev))
    body = r.text
    j = r.json()
    assert j["enabled"] is True and j["allowlist"]["repos"] == [{"name": "kd-scratch", "merge": "approve"}]
    assert j["picker"]["seen_at"] is not None and j["leader"]["seen_at"] is None
    assert {c["scope"] for c in j["credentials"]} == {"picker", "leader"}
    assert svc["picker"] not in body and svc["leader"] not in body and "hms_" not in body
    assert str(scratch["repo"]) not in body
    other = await pair_device(user="partner", profile="partner", name="o")
    assert (await client.get("/kanban/dispatch", headers=auth(other))).status_code == 404


async def test_picker_heartbeat_keeps_an_idle_leader_online(client, pair_device, svc, clk):
    """An idle leader never uses its token, so `seen_at` stalled and the app read "offline"."""
    dev = await pair_device()
    before = (await client.get("/kanban/dispatch", headers=auth(dev))).json()
    assert before["leader"]["seen_at"] is None  # no leader token used yet, and none will be
    assert (await lcall(svc, "POST", "/internal/kanban/leader/seen", {"alive": True}, who="picker")
            )["seen_at"] == pytest.approx(clk.t)
    after = (await client.get("/kanban/dispatch", headers=auth(dev))).json()
    assert after["leader"]["seen_at"] == pytest.approx(clk.t)
    clk.advance(6 * 60)
    # A gone leader must age out of the app's 5-minute window, not be refreshed forever.
    assert (await lcall(svc, "POST", "/internal/kanban/leader/seen", {"alive": False}, who="picker")
            )["seen_at"] == pytest.approx(clk.t - 6 * 60)
    await lcall(svc, "POST", "/internal/kanban/leader/seen", {"alive": True}, who="leader", expect=403)
    await lcall(svc, "POST", "/internal/kanban/leader/seen", {"alive": "yes"}, who="picker", expect=400)


def test_cli_service_tokens(store, settings, capsys):
    from hermes_mobile_bridge.cli import cmd_token_create, cmd_token_list, cmd_token_revoke, cmd_token_rotate
    assert cmd_token_create(argparse.Namespace(name="hermes-picker", scope="picker"), store, settings) == 0
    out = capsys.readouterr()
    token = out.out.strip()
    assert token.startswith("hms_picker_") and token not in out.err
    assert cmd_token_create(argparse.Namespace(name="hermes-picker", scope="picker"), store, settings) == 2
    capsys.readouterr()
    cmd_token_list(argparse.Namespace(), store, settings)
    listing = capsys.readouterr().out
    assert "hermes-picker" in listing and token not in listing
    assert cmd_token_rotate(argparse.Namespace(id=1), store, settings) == 0
    new = capsys.readouterr().out.strip()
    ds = kd.DispatchStore(store)
    assert ds.authenticate(token) is None and ds.authenticate(new).scope == "picker"
    assert cmd_token_revoke(argparse.Namespace(id=1), store, settings) == 0
    assert ds.authenticate(new) is None


# ------------------------------------------------------------------ redaction
async def test_dispatch_logs_carry_no_text_and_no_tokens(client, pair_device, svc, scratch, switch_on, caplog):
    caplog.set_level(logging.DEBUG)
    dev = await pair_device()
    t = await ready_kd(client, dev, title=SENT + "-title")
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/notes", {"client_id": "n", "text": SENT + "-note"})
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/notes",
                {"client_id": "w", "text": SENT + "-warn", "kind": "warn"})
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                {"client_id": "g", "kind": "deploy", "params": {"what": SENT + "-what"}, "reason": SENT + "-reason"})
    await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    lease2 = (await claim(svc))["lease"]
    await accept(svc, lease2, scratch)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease2['id']}/complete",
                {"client_id": "c", "summary": SENT + "-summary"})
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease2['id']}/notes", {"client_id": "x", "text": SENT * 30},
                expect=400)
    text = caplog.text
    assert "kd claim lease=" in text and "kd gate lease=" in text and "kd complete lease=" in text
    assert SENT not in text and svc["picker"] not in text and svc["leader"] not in text
    assert str(scratch["repo"]) not in text


async def test_a_gate_is_not_a_failure(client, pair_device, svc, scratch, switch_on):
    """t4 part B run 2: the retry question said "Dispatch failed 2 times (gate, failed)". A gate
    restarts the failure count, and the question lists failed attempts only."""
    dev = await pair_device()
    t = await ready_kd(client, dev)

    async def release(reason="failed"):
        lease = (await claim(svc))["lease"]
        await accept(svc, lease, scratch)
        await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                    {"client_id": "r" + lease["id"], "reason": reason, "detail": "lane_exited"})

    await release()  # failure 1
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                {"client_id": "g1", "kind": "other", "reason": "which licence?"})
    r = await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    assert r.json()["lane"] == "ready"
    await release()  # failure 1 again: the gate restarted the count
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "ready", d.get("question")
    await release()  # failure 2 = the limit
    d = await detail(client, dev, t["id"])
    assert d["lane"] == "blocked"
    assert d["question"]["text"] == "Dispatch failed 2 times (failed, failed). Try again?"



async def test_show_reports_an_unfinished_merge_until_complete(client, pair_device, svc, scratch, switch_on):
    """part B2 fix 2: an executed merge gate whose lease ended before complete is reported by
    show (so the leader completes with no lane); once a lease completes it is not."""
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    head = "a" * 40
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                {"client_id": "g1", "kind": "merge", "reason": "done",
                 "params": {"repo": "kd-scratch", "branch": f"kd/{t['id']}", "into": "main", "head_sha": head,
                            "commits": 1}})
    await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    lease = (await claim(svc))["lease"]
    show = await lcall(svc, "GET", f"/internal/kanban/leases/{lease['id']}")
    assert show["unfinished_merge"] is None and show["lease"]["holder"] == "kd-leader"
    gid = show["approved_gates"][0]["id"]
    await accept(svc, lease, scratch)
    await lcall(svc, "POST", f"/internal/kanban/gates/{gid}/executed",
                {"lease_id": lease["id"], "head_sha": head, "result": "merged"})
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                {"client_id": "r1", "reason": "failed", "detail": "lane_exited"})
    lease = (await claim(svc))["lease"]
    show = await lcall(svc, "GET", f"/internal/kanban/leases/{lease['id']}")
    assert show["approved_gates"] == []
    assert show["unfinished_merge"]["id"] == gid and show["unfinished_merge"]["params"]["head_sha"] == head
    await accept(svc, lease, scratch)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/complete",
                {"client_id": "c1", "summary": "Merged", "branch": f"kd/{t['id']}", "commits": [head]})
    assert svc["ds"].unfinished_merge(t["id"]) is None


# ------------------------------------------------------------------ KD3-B: phone view + gate push
LEASE_KEYS = {"id", "status", "attempt", "failure_limit", "holder", "lane_name", "branch", "repo", "last_alive_at",
              "last_progress_at", "cancel_requested"}
GATE_KEYS = {"id", "kind", "status", "params", "asked_at", "decided_at"}


async def test_detail_dispatch_is_null_until_a_lease_then_lease_and_gate(client, pair_device, svc, scratch,
                                                                          switch_on, push):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    other = await ready_kd(client, dev, title="never claimed", assignee=None)
    assert (await detail(client, dev, other["id"]))["dispatch"] is None
    assert (await detail(client, dev, t["id"]))["dispatch"] is None
    lease = (await claim(svc))["lease"]
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert set(d) == {"lease", "gate"} and set(d["lease"]) == LEASE_KEYS and d["gate"] is None
    assert d["lease"] == {"id": lease["id"], "status": "offered", "attempt": 1, "failure_limit": 2,
                          "holder": "kd-leader", "lane_name": None, "branch": None, "repo": "kd-scratch",
                          "last_alive_at": d["lease"]["last_alive_at"],
                          "last_progress_at": d["lease"]["last_progress_at"], "cancel_requested": False}
    await accept(svc, lease, scratch)
    base = {"repo": "kd-scratch", "branch": f"kd/{t['id']}", "into": "main", "head_sha": "1a2b3c4d5e", "commits": 3}
    g = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "g1", "kind": "merge", "params": base, "reason": "all green"})
    full = await detail(client, dev, t["id"])
    d = full["dispatch"]
    assert d["lease"]["status"] == "gated" and d["lease"]["lane_name"] == "kd-abc123"
    assert d["lease"]["branch"] == f"kd/{t['id']}"
    assert set(d["gate"]) == GATE_KEYS
    assert d["gate"]["id"] == g["gate_id"] and d["gate"]["kind"] == "merge" and d["gate"]["status"] == "pending"
    assert d["gate"]["params"] == base  # the validated params unchanged: repo/branch/into/head_sha/commits
    assert d["gate"]["decided_at"] is None and isinstance(d["gate"]["asked_at"], float)
    assert "all green" not in str(d)  # the question / lane reason never rides along
    # the other detail-returning routes carry the same field
    r = await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(dev), json={"note": "n"})
    assert r.json()["dispatch"] == d
    # approved: no open gate, so the most recent one on the latest lease (still this lease)
    await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert d["gate"]["status"] == "approved" and d["gate"]["decided_at"] is not None
    # a new lease with no gate yet: gate is null again (gates of older leases are not shown)
    lease2 = (await claim(svc))["lease"]
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert d["lease"]["id"] == lease2["id"] and d["lease"]["attempt"] == 1 and d["gate"] is None  # a gate resets it


async def test_detail_dispatch_shows_an_open_retry_gate_and_cancel(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    for i in range(2):
        lease = (await claim(svc))["lease"]
        await accept(svc, lease, scratch)
        await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                    {"client_id": f"r{i}", "reason": "failed", "detail": "lane_exited"})
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert d["lease"]["status"] == "released" and d["gate"]["kind"] == "retry" and d["gate"]["params"] == {}
    assert d["gate"]["status"] == "pending"
    await client.post(f"/kanban/tasks/{t['id']}/approve", headers=auth(dev))
    lease = (await claim(svc))["lease"]
    await client.post(f"/kanban/tasks/{t['id']}/stop", headers=auth(dev))
    assert (await detail(client, dev, t["id"]))["dispatch"]["lease"]["cancel_requested"] is True


async def test_detail_dispatch_is_null_for_other_profiles(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    partner = await pair_device(user="sam", profile="partner")
    r = await client.post("/kanban/tasks", headers=auth(partner), json={"title": "theirs", "lane": "ready"})
    tid = r.json()["id"]
    # even a lease row recorded for that task (on its own profile) is not shown off the default profile
    svc["ds"].insert_lease(task_id=tid, profile="partner", claim_key=None, attempt=1, repo="kd-scratch",
                           allowlist_sha="x", now=T0)
    assert (await detail(client, partner, tid))["dispatch"] is None
    # and a default-profile view never picks up another profile's lease for the same id
    t = await ready_kd(client, dev)
    svc["ds"].c.execute("UPDATE kanban_leases SET task_id=? WHERE profile='partner'", (t["id"],))
    assert (await detail(client, dev, t["id"]))["dispatch"] is None


async def test_gate_raised_pushes_an_alert_with_only_a_task_link(client, pair_device, svc, scratch, switch_on,
                                                                 push, store, app):
    dev = await pair_device()
    await pair_device(user="sam", profile="partner")
    t = await ready_kd(client, dev, title=SENT + "-title")
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    body = {"client_id": "g", "kind": "deploy", "params": {"what": SENT + "-what"}, "reason": SENT + "-reason"}
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate", body)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate", body)  # an idempotent replay
    await app.state.bridge.notifier.flush()
    assert len(push.calls) == 1  # once, and only to the default profile's user
    call = push.calls[0]
    assert call["kind"] == "alert" and call["user"].name == "alice" and set(call) == {"event_id", "kind", "user"}
    r = await client.get(f"/notifications/{call['event_id']}", headers=auth(dev))
    n = r.json()
    assert n["kind"] == "alert" and n["data"] == {"task_id": t["id"]}
    assert SENT not in r.text and "Lane says" not in r.text


async def test_quiet_gate_pushes_an_alert(client, pair_device, svc, scratch, switch_on, clk, push, app):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    for i in range(1, 18):
        clk.advance(900)
        await alive(svc, lease["id"], i, turn=7)
    await app.state.bridge.notifier.flush()
    assert [c["kind"] for c in push.calls] == ["alert"]
    n = (await client.get(f"/notifications/{push.calls[0]['event_id']}", headers=auth(dev))).json()
    assert n["data"] == {"task_id": t["id"]}
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert d["gate"]["kind"] == "quiet" and d["lease"]["status"] == "gated"


async def test_detail_dispatch_and_gate_push_log_no_text(client, pair_device, svc, scratch, switch_on, caplog, app):
    caplog.set_level(logging.DEBUG)
    dev = await pair_device()
    t = await ready_kd(client, dev, title=SENT + "-title")
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                {"client_id": "g", "kind": "deploy", "params": {"what": SENT + "-what"}, "reason": SENT + "-reason"})
    await app.state.bridge.notifier.flush()
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert d["gate"]["params"] == {"what": SENT + "-what"}  # returned to the device as stored ...
    assert "notify stored event=" in caplog.text and "kd gate lease=" in caplog.text
    assert SENT not in caplog.text  # ... but never logged


async def test_phone_dispatch_active_carries_the_holder(client, pair_device, svc, scratch, switch_on):
    dev = await pair_device()
    assert (await client.get("/kanban/dispatch", headers=auth(dev))).json()["active"] is None
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    a = (await client.get("/kanban/dispatch", headers=auth(dev))).json()["active"]
    assert a["holder"] == "kd-leader" == lease["holder"] and a["task_id"] == t["id"]
    assert set(a) == {"task_id", "holder", "lane_name", "last_alive_at", "last_progress_at", "cancel_requested",
                      "leader_gone_since"}


async def test_violation_block_pushes_an_alert_without_the_check(client, pair_device, svc, scratch, switch_on,
                                                                 push, app, caplog):
    """D39: a failed gate check pushes (own fixed title, data {task_id}); retry blocks never do."""
    caplog.set_level(logging.DEBUG)
    dev = await pair_device()
    await pair_device(user="sam", profile="partner")
    t = await ready_kd(client, dev)
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    check = "PURPLEcheck_sentinel"
    body = {"client_id": "v", "reason": "gate_violation", "detail": check}
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release", body)
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release", body)  # an idempotent replay
    await app.state.bridge.notifier.flush()
    assert len(push.calls) == 1
    call = push.calls[0]
    assert call["kind"] == "alert" and call["user"].name == "alice" and set(call) == {"event_id", "kind", "user"}
    r = await client.get(f"/notifications/{call['event_id']}", headers=auth(dev))
    n = r.json()
    assert n["title"] == "A task was stopped by a safety check" and n["data"] == {"task_id": t["id"]}
    assert check not in r.text and "Gate check failed" not in r.text
    assert check not in caplog.text
    d = (await detail(client, dev, t["id"]))["dispatch"]
    assert d["gate"]["kind"] == "violation" and d["lease"]["status"] == "released"


async def test_retry_blocks_do_not_push(client, pair_device, svc, scratch, switch_on, push, app):
    dev = await pair_device()
    t = await ready_kd(client, dev)
    for i in range(2):
        lease = (await claim(svc))["lease"]
        await accept(svc, lease, scratch)
        await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/release",
                    {"client_id": f"r{i}", "reason": "failed", "detail": "lane_exited"})
    await app.state.bridge.notifier.flush()
    assert (await detail(client, dev, t["id"]))["lane"] == "blocked" and push.calls == []
