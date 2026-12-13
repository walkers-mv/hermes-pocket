"""The kanban sidecar against the REAL installed kanban_db (Hermes 0.19.0) on a temp board.

Nothing here touches ~/.hermes: every process runs under tests/native/run_sidecar.py,
whose audit hook logs any path under the real ~/.hermes and any process spawn; each test
asserts that log is empty. Covers the v2.2 mapping rows, the recurrence rule, the
version/schema gate, sentinel redaction, and the gateway stand-in dispatch_once(max_spawn=0).
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from hermes_mobile_bridge.native_kanban import NativeKanban, NativeRefused, NativeUnavailable
from kanban_real import HERMES_PY, REAL_HERMES, WRAPPER, RealBoard, available

pytestmark = [pytest.mark.anyio, pytest.mark.skipif(not available(), reason="Hermes 0.19 not installed")]
T0 = 1_800_000_000.0
D = "default"


@pytest.fixture
async def rb(tmp_path):
    b = RealBoard(tmp_path / "native")
    b.c = b.client()
    yield b
    await b.c.aclose()
    assert b.hits() == [], f"touched the real ~/.hermes or spawned: {b.hits()}"


async def create(b, **kw):
    kw.setdefault("tenant", D)
    kw.setdefault("title", "T")
    kw.setdefault("created_by", "hermes-mobile:alice")
    return (await b.c.call("create", **kw))["id"]


async def facts(b, tid, tenant=D):
    return (await b.c.call("get_detail", tenant=tenant, id=tid))["task"]


def status(b, tid):
    return b.tick({"op": "status", "id": tid})[0]


# ------------------------------------------------------------------ path redirection
def test_every_kanban_path_resolves_into_the_temp_dir(tmp_path):
    b = RealBoard(tmp_path / "native")
    paths = b.tick({"op": "paths"})[0]
    real = str(REAL_HERMES)
    for name, p in paths.items():
        assert p.startswith(str(tmp_path)), (name, p)
        assert not (p == real or p.startswith(real + os.sep)), (name, p)
    # The init and dispatch locks are siblings of the pinned DB (kanban_db L1446).
    assert paths["db"] == str(b.kh / "kanban.db")
    b.tick({"op": "create_raw", "title": "x"}, {"op": "dispatch_once"})
    assert (b.kh / "kanban.db.dispatch.lock").exists()
    assert b.hits() == []


def test_the_audit_hook_really_catches_a_touch(tmp_path):
    """Sanity: with KD_TEST_REAL_HERMES pointed at a dir we own, a touch there is logged."""
    b = RealBoard(tmp_path / "native")
    decoy = tmp_path / "decoy-hermes"
    decoy.mkdir()
    b.extra_env["KD_TEST_REAL_HERMES"] = str(decoy)
    b.tick({"op": "touch", "path": str(decoy / "x")})
    assert [h["event"] for h in b.hits()] == ["open"]


def test_the_audit_hook_catches_a_spawn(tmp_path):
    b = RealBoard(tmp_path / "native")
    code = ("import runpy,sys; sys.argv=['w','tick','[]']; "
            "import subprocess; subprocess.run(['/bin/true'])")
    env = b.env()
    r = subprocess.run([str(HERMES_PY), "-I", "-c",
                        f"exec(open({str(WRAPPER)!r}).read().split('SIDECAR =')[0]); {code.split('; ', 1)[1]}"],
                       env=env, capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr[-500:]
    assert {"event": "subprocess.Popen"} in b.hits()


# ------------------------------------------------------------------ gate
async def test_schema_check_passes_on_the_installed_hermes(rb):
    g = await rb.c.call("schema_check")
    assert g == {"ok": True, "version": "0.19.0", "problems": []}
    assert rb.c.status()["state"] == "running"


@pytest.mark.parametrize("env,problem", [
    ({"KD_TEST_FAKE_VERSION": "0.20.1"}, "hermes-agent version not 0.19.x"),
    ({"KD_TEST_DROP_FUNC": "block_task"}, "missing function block_task"),
    ({"KD_TEST_DROP_FUNC": "schedule_task"}, "missing function schedule_task"),
])
async def test_schema_gate_fails_closed(tmp_path, env, problem):
    b = RealBoard(tmp_path / "native")
    b.extra_env.update(env)
    c = b.client(gate_retry_s=3600)
    with pytest.raises(NativeUnavailable):
        await c.call("board_counts", tenant=D)
    st = c.status()
    assert st["state"] == "unavailable" and problem in st["problems"]
    with pytest.raises(NativeUnavailable):  # held off, not re-spawned on every poll
        await c.call("board_counts", tenant=D)
    await c.aclose()
    # And the sidecar itself refuses every op but schema_check, even if asked directly.
    out = raw_session(b, [{"id": 1, "op": "board_counts", "args": {"tenant": D}},
                          {"id": 2, "op": "create", "args": {"tenant": D, "title": "x"}},
                          {"id": 3, "op": "schema_check"}])
    assert [o["error"]["code"] for o in out[:2]] == ["schema_mismatch", "schema_mismatch"]
    assert out[2]["result"]["ok"] is False
    assert b.hits() == []


async def test_a_missing_column_fails_the_gate(tmp_path):
    b = RealBoard(tmp_path / "native")
    b.extra_env["KD_TEST_SHADOW_TASKS"] = "1"
    out = raw_session(b, [{"id": 1, "op": "schema_check"}, {"id": 2, "op": "board_counts", "args": {"tenant": D}}])
    assert out[0]["result"]["ok"] is False
    assert "missing column tasks.block_recurrences" in out[0]["result"]["problems"]
    assert out[1]["error"]["code"] == "schema_mismatch"


def raw_session(b: RealBoard, reqs: list, *, stderr=False):
    r = subprocess.run([str(HERMES_PY), "-I", str(WRAPPER)], input="\n".join(json.dumps(x) for x in reqs) + "\n",
                       env=b.env(), capture_output=True, text=True, timeout=60)
    assert r.returncode == 0
    lines = [json.loads(x) for x in r.stdout.splitlines() if x.strip()]
    return (lines, r.stderr) if stderr else lines


async def test_unknown_ops_and_bad_requests(rb):
    out = raw_session(rb, [{"id": 1, "op": "sql", "args": {"q": "DROP TABLE tasks"}}, {"id": 2},
                           {"id": 3, "op": "list_lane", "args": {"lane": "done"}}, "garbage"])
    assert [o["error"]["code"] for o in out] == ["unknown_op", "invalid_request", "invalid_request",
                                                 "invalid_request"]


# ------------------------------------------------------------------ redaction
SENT = "SENTINEL-7f3a-PRIVATE"


async def test_sidecar_never_prints_payloads(rb):
    reqs = [
        {"id": 1, "op": "create", "args": {"tenant": D, "title": SENT + " title", "created_by": "hermes-mobile:x"}},
        {"id": 2, "op": "create", "args": {"tenant": D, "title": SENT * 50}},              # too long
        {"id": 3, "op": "create", "args": {"tenant": D, "title": SENT, "assignee": "default"}},  # profile
        {"id": 4, "op": "comment", "args": {"tenant": D, "id": "t_nope0000", "author": "s", "body": SENT}},
        {"id": 5, "op": "move", "args": {"tenant": D, "id": "t_nope0000", "lane": "blocked", "question": SENT}},
        {"id": 6, "op": "get_detail", "args": {"tenant": D, "id": {"x": SENT}}},
        {"id": 7, "op": "list_lane", "args": {"tenant": D, "lane": "triage", "before": [SENT, SENT]}},  # internal
    ]
    out, err = raw_session(rb, reqs, stderr=True)
    assert err == ""
    tid = out[0]["result"]["id"]
    out2, err2 = raw_session(rb, [
        {"id": 8, "op": "move", "args": {"tenant": D, "id": tid, "lane": "blocked", "question": SENT + "?"}},
        {"id": 9, "op": "comment", "args": {"tenant": D, "id": tid, "author": "s", "body": SENT}},
        {"id": 10, "op": "resolve", "args": {"tenant": D, "id": tid, "choice": "approve", "author": "s"}},
    ], stderr=True)
    assert err2 == ""
    for o in out[1:] + out2:
        if not o["ok"]:
            assert SENT not in json.dumps(o), o
    assert out[6]["error"] == {"code": "internal", "message": "ValueError"}


async def test_client_logs_are_metadata_only(rb, caplog):
    import logging
    caplog.set_level(logging.DEBUG)
    tid = await create(rb, title=SENT)
    await rb.c.call("move", tenant=D, id=tid, lane="blocked", question=SENT)
    await rb.c.call("comment", tenant=D, id=tid, author="s", body=SENT)
    with pytest.raises(NativeRefused):
        await rb.c.call("create", tenant=D, title=SENT, assignee="default")
    assert "kanban sidecar op=create" in caplog.text and SENT not in caplog.text


# ------------------------------------------------------------------ v2.2 mapping rows
async def test_status_to_lane_mapping_and_archived_hidden(rb):
    ids = {}
    for st in ("triage", "todo", "scheduled", "ready", "running", "review", "blocked", "done", "archived"):
        tid = await create(rb, title=st)
        rb.tick({"op": "raw_set", "id": tid, "set": {"status": st}})
        ids[st] = tid
    counts = (await rb.c.call("board_counts", tenant=D))["counts"]
    assert counts == {"triage": 1, "todo": 2, "ready": 1, "running": 2, "blocked": 1, "done": 1}
    for lane_, sts in {"todo": {"todo", "scheduled"}, "running": {"running", "review"}}.items():
        got = {f["status"] for f in (await rb.c.call("list_lane", tenant=D, lane=lane_))["items"]}
        assert got == sts
    with pytest.raises(NativeRefused) as e:
        await facts(rb, ids["archived"])
    assert e.value.code == "task_not_found"


async def test_create_maps_title_assignee_creator_tenant(rb):
    tid = await create(rb, title="  Hi  ", assignee="kd", created_by="hermes-mobile:alice", tenant="partner")
    s = status(rb, tid)
    assert s["assignee"] == "kd" and s["created_by"] == "hermes-mobile:alice" and s["tenant"] == "partner"
    f = await facts(rb, tid, "partner")
    assert f["title"] == "Hi" and f["lane"] == "triage" and isinstance(f["created_at"], float)
    with pytest.raises(NativeRefused) as e:
        await facts(rb, tid, D)  # another profile: not found, never a leak
    assert e.value.code == "task_not_found"


async def test_tenant_scoping_null_is_default(rb):
    a = rb.tick({"op": "create_raw", "title": "a", "tenant": None})[0]
    b = rb.tick({"op": "create_raw", "title": "b", "tenant": "default"})[0]
    c = rb.tick({"op": "create_raw", "title": "c", "tenant": "partner"})[0]
    d_ids = {f["id"] for f in (await rb.c.call("list_lane", tenant=D, lane="ready"))["items"]}
    p_ids = {f["id"] for f in (await rb.c.call("list_lane", tenant="partner", lane="ready"))["items"]}
    assert d_ids == {a, b} and p_ids == {c}


async def test_workspace_dir_is_shown_free_text_never_written_natively(rb):
    tid = await create(rb)
    s = rb.tick({"op": "status", "id": tid})[0]
    f = await facts(rb, tid)
    assert f["workspace_kind"] == "scratch" and f["workspace_path"] is None and s is not None
    rb.tick({"op": "raw_set", "id": tid, "set": {"workspace_kind": "dir", "workspace_path": "/srv/repo"}})
    f = await facts(rb, tid)
    assert (f["workspace_kind"], f["workspace_path"]) == ("dir", "/srv/repo")


async def test_moved_at_blocked_at_and_question(rb):
    rb.set_clock(T0)
    tid = await create(rb)
    f = await facts(rb, tid)
    assert f["created_at"] == f["moved_at"] == T0
    rb.set_clock(T0 + 5)
    await rb.c.call("edit", tenant=D, id=tid, title="renamed")  # an edit isn't a move
    f = await facts(rb, tid)
    assert f["moved_at"] == T0 and f["updated_at"] == T0 + 5
    rb.set_clock(T0 + 10)
    await rb.c.call("move", tenant=D, id=tid, lane="blocked", question="Q1")
    f = await facts(rb, tid)
    assert (f["moved_at"], f["blocked_at"], f["question"]) == (T0 + 10, T0 + 10, {"text": "Q1", "asked_at": T0 + 10})
    rb.set_clock(T0 + 20)
    await rb.c.call("move", tenant=D, id=tid, lane="blocked", question="Q2")  # replace
    f = await facts(rb, tid)
    assert f["moved_at"] == T0 + 10 and f["question"] == {"text": "Q2", "asked_at": T0 + 20}
    assert status(rb, tid)["status"] == "blocked"
    rb.set_clock(T0 + 30)
    await rb.c.call("move", tenant=D, id=tid, lane="triage")
    f = await facts(rb, tid)
    assert f["moved_at"] == T0 + 30 and f["question"] is None and f["blocked_at"] is None


async def test_move_mapping_to_native_verbs(rb):
    tid = await create(rb)
    # triage -> todo (parentless): parked in scheduled, never promoted
    await rb.c.call("move", tenant=D, id=tid, lane="todo")
    assert status(rb, tid)["status"] == "scheduled"
    rb.tick({"op": "recompute_ready"}, {"op": "dispatch_once"})
    assert status(rb, tid)["status"] == "scheduled"
    # scheduled -> ready: unblock_task
    await rb.c.call("move", tenant=D, id=tid, lane="ready")
    assert status(rb, tid)["status"] == "ready"
    # ready -> blocked without a question: block_task, kind None, sticky
    await rb.c.call("move", tenant=D, id=tid, lane="blocked")
    s = status(rb, tid)
    assert (s["status"], s["block_kind"], s["block_recurrences"]) == ("blocked", None, 1)
    rb.tick({"op": "recompute_ready"}, {"op": "dispatch_once"})
    assert status(rb, tid)["status"] == "blocked"  # sticky: the dispatcher never releases it
    # blocked -> done: complete_task resets the recurrence counter
    await rb.c.call("move", tenant=D, id=tid, lane="done")
    s = status(rb, tid)
    assert (s["status"], s["block_recurrences"]) == ("done", 0)
    # done -> triage: a direct write, like the dashboard's
    await rb.c.call("move", tenant=D, id=tid, lane="triage")
    assert status(rb, tid)["status"] == "triage"
    # triage -> done: hop through ready, then complete_task
    await rb.c.call("move", tenant=D, id=tid, lane="done")
    assert status(rb, tid)["status"] == "done"
    # anything -> running: refused, nothing changes
    with pytest.raises(NativeRefused) as e:
        await rb.c.call("move", tenant=D, id=tid, lane="running")
    assert e.value.code == "running_is_dispatcher_only" and status(rb, tid)["status"] == "done"


async def test_recurrence_rule_second_same_kind_block_goes_to_triage(rb):
    tid = await create(rb, lane="ready")
    await rb.c.call("move", tenant=D, id=tid, lane="blocked", question="Need input?")
    assert status(rb, tid)["block_kind"] == "needs_input"
    await rb.c.call("resolve", tenant=D, id=tid, choice="approve", author="alice")
    assert status(rb, tid)["status"] == "ready"
    await rb.c.call("move", tenant=D, id=tid, lane="blocked", question="Again?")
    s = status(rb, tid)
    assert (s["status"], s["block_recurrences"]) == ("triage", 2)
    f = await facts(rb, tid)
    assert f["loop_broken"] is True and f["lane"] == "triage"
    # A different kind is a fresh count of 1.
    await rb.c.call("move", tenant=D, id=tid, lane="blocked")
    s = status(rb, tid)
    assert (s["status"], s["block_kind"], s["block_recurrences"]) == ("blocked", None, 1)
    assert (await facts(rb, tid))["loop_broken"] is False


async def test_approve_and_deny(rb):
    tid = await create(rb)
    with pytest.raises(NativeRefused) as e:
        await rb.c.call("resolve", tenant=D, id=tid, choice="approve", author="alice")
    assert e.value.code == "no_pending_question"
    await rb.c.call("move", tenant=D, id=tid, lane="blocked", question="Go?")
    r = await rb.c.call("resolve", tenant=D, id=tid, choice="deny", author="alice")
    d = await rb.c.call("get_detail", tenant=D, id=tid)
    assert d["task"]["status"] == "triage"
    assert [(c["id"], c["author"], c["body"]) for c in d["comments"]] == [(r["comment_id"], "alice", "Denied")]


async def test_approve_with_an_open_parent_is_parked(rb):
    parent = await create(rb)
    child = await create(rb, lane="ready")
    await rb.c.call("move", tenant=D, id=child, lane="blocked", question="Go?")
    await rb.c.call("link", tenant=D, parent=parent, child=child)
    await rb.c.call("resolve", tenant=D, id=child, choice="approve", author="alice")
    assert status(rb, child)["status"] == "scheduled"  # D38: never native todo for an app task


async def test_links_cycle_demotion_and_unlink_promotion(rb):
    a, b, c = [await create(rb, lane="ready") for _ in range(3)]
    assert (await rb.c.call("link", tenant=D, parent=a, child=b))["created"] is True
    assert status(rb, b)["status"] == "scheduled"  # demoted (parent open), then parked (D38)
    assert (await rb.c.call("link", tenant=D, parent=a, child=b))["created"] is False
    await rb.c.call("link", tenant=D, parent=b, child=c)
    with pytest.raises(NativeRefused) as e:
        await rb.c.call("link", tenant=D, parent=c, child=a)
    assert e.value.code == "link_cycle"
    with pytest.raises(NativeRefused) as e:
        await rb.c.call("move", tenant=D, id=b, lane="ready")
    assert e.value.code == "dependency_open"
    d = await rb.c.call("get_detail", tenant=D, id=b)
    assert [(x["type"], x["task"]["id"]) for x in d["links"]] == [("depends_on", a), ("blocks", c)]
    await rb.c.call("unlink", tenant=D, parent=a, child=b)
    assert status(rb, b)["status"] == "scheduled"  # parked stays parked (D38)
    h = rb.tick({"op": "create_raw", "title": "hermes", "created_by": "default"})[0]
    await rb.c.call("link", tenant=D, parent=a, child=h)
    assert status(rb, h)["status"] == "todo"  # Hermes's own task: native behaviour
    await rb.c.call("unlink", tenant=D, parent=a, child=h)
    assert status(rb, h)["status"] == "ready"  # recompute_ready on unlink
    with pytest.raises(NativeRefused) as e:
        await rb.c.call("unlink", tenant=D, parent=a, child=b)
    assert e.value.code == "task_not_found"
    other = await create(rb, tenant="partner")
    with pytest.raises(NativeRefused) as e:
        await rb.c.call("link", tenant=D, parent=other, child=a)
    assert e.value.code == "link_target_not_found"


async def test_native_runs_appear_with_their_outcome(rb):
    tid = await create(rb, lane="ready", assignee="kd")
    assert rb.tick({"op": "claim", "id": tid, "claimer": "kd:lease9"}) == ["running"]
    d = await rb.c.call("get_detail", tenant=D, id=tid)
    assert [(r["n"], r["outcome"]) for r in d["runs"]] == [(1, "running")]
    await rb.c.call("move", tenant=D, id=tid, lane="ready")  # direct write: run closed as reclaimed
    d = await rb.c.call("get_detail", tenant=D, id=tid)
    assert [(r["n"], r["outcome"]) for r in d["runs"]] == [(1, "reclaimed")]


async def test_comments_are_native_and_paged(rb):
    tid = await create(rb)
    ids = [(await rb.c.call("comment", tenant=D, id=tid, author="alice", body=f"c{i}"))["id"] for i in range(5)]
    page = await rb.c.call("comments", tenant=D, id=tid, limit=2)
    assert [c["body"] for c in page["items"]] == ["c3", "c4"] and page["more"] is True
    page = await rb.c.call("comments", tenant=D, id=tid, limit=10, before=ids[3])
    assert [c["body"] for c in page["items"]] == ["c0", "c1", "c2"] and page["more"] is False
    d = await rb.c.call("get_detail", tenant=D, id=tid, comments_limit=3)
    assert [c["body"] for c in d["comments"]] == ["c2", "c3", "c4"] and d["comments_truncated"] is True


async def test_sees_writes_from_other_processes(rb):
    """The gateway's dispatcher is another process: its writes must show up on the next poll."""
    tid = await create(rb, lane="ready", assignee="kd")
    assert (await facts(rb, tid))["lane"] == "ready"
    rb.tick({"op": "claim", "id": tid})
    assert (await facts(rb, tid))["lane"] == "running"
    other = rb.tick({"op": "create_raw", "title": "from a chat"})[0]
    assert other in {f["id"] for f in (await rb.c.call("list_lane", tenant=D, lane="ready"))["items"]}


# ------------------------------------------------------------------ refusals
async def test_profile_assignees_refused_kd_allowed(tmp_path):
    b = RealBoard(tmp_path / "native", profiles=("partner",))
    c = b.client()
    for name in ("default", "partner", "Default"):
        with pytest.raises(NativeRefused) as e:
            await c.call("create", tenant=D, title="x", assignee=name.lower())
        assert e.value.code == "assignee_is_profile"
    assert (await c.call("profile_exists", name="kd")) == {"exists": False}
    tid = (await c.call("create", tenant=D, title="x", assignee="kd"))["id"]
    with pytest.raises(NativeRefused) as e:
        await c.call("edit", tenant=D, id=tid, assignee="partner")
    assert e.value.code == "assignee_is_profile"
    await c.aclose()
    assert b.hits() == []


async def test_unsafe_config_refuses_writes_and_unreadable_config_counts_as_unsafe(rb):
    tid = await create(rb)
    rb.set_config(auto_decompose=True)
    assert (await rb.c.call("safety"))["auto_decompose"] is True
    for op, kw in (("create", {"title": "x"}), ("move", {"id": tid, "lane": "done"}),
                   ("edit", {"id": tid, "title": "y"}), ("link", {"parent": tid, "child": tid})):
        with pytest.raises(NativeRefused) as e:
            await rb.c.call(op, tenant=D, **kw)
        assert e.value.code == "native_kanban_unsafe", op
    (rb.hermes_home / "config.yaml").write_text("kanban: [not, a, mapping\n")
    s = await rb.c.call("safety")
    assert s["auto_decompose"] is True and s["readable"] is False
    (rb.hermes_home / "config.yaml").unlink()
    assert (await rb.c.call("safety"))["auto_decompose"] is True  # Hermes's default is on
    rb.set_config(auto_decompose=False)
    assert (await rb.c.call("safety")) == {"auto_decompose": False, "max_spawn": 0, "dispatch_in_gateway": True,
                                            "readable": True}


# ------------------------------------------------------------------ the gateway stand-in
async def test_dispatch_once_max_spawn_0_skips_kd_and_spawns_nothing(rb):
    kd = await create(rb, lane="ready", assignee="kd")
    prof = rb.tick({"op": "create_raw", "title": "a profile task", "assignee": "default"})[0]
    for _ in range(2):
        out = rb.tick({"op": "dispatch_once"})[0]
        assert out["spawned"] == 0
    assert status(rb, kd)["status"] == "ready" and status(rb, prof)["status"] == "ready"
    # hits() (checked by the fixture) proves no Popen/exec happened in any of those ticks.


async def test_expired_kd_claim_is_reclaimed_to_ready(rb):
    rb.set_clock(T0)
    tid = await create(rb, lane="ready", assignee="kd")
    rb.tick({"op": "claim", "id": tid, "claimer": "kd:lease1", "ttl": 900})
    rb.set_clock(T0 + 901)
    out = rb.tick({"op": "dispatch_once"})[0]
    assert out["reclaimed"] == 1 and out["spawned"] == 0
    assert status(rb, tid)["status"] == "ready"
    assert rb.tick({"op": "runs", "id": tid})[0][-1]["outcome"] == "reclaimed"


# ------------------------------------------------------------------ the client
async def test_client_timeout_kills_and_backs_off(tmp_path):
    hang = tmp_path / "hang.py"
    hang.write_text("import sys,json\nfor l in sys.stdin:\n"
                    "    r=json.loads(l)\n"
                    "    if r['op']=='schema_check':\n"
                    "        print(json.dumps({'id':r['id'],'ok':True,'result':{'ok':True,'version':'0.19.0',"
                    "'problems':[]}}),flush=True)\n"
                    "    else:\n        import time; time.sleep(60)\n")
    c = NativeKanban(sys.executable, script=hang, timeout_s=0.5, env={"PATH": "/usr/bin:/bin"})
    with pytest.raises(NativeUnavailable):
        await c.call("board_counts", tenant=D)
    assert c._proc is None
    with pytest.raises(NativeUnavailable):  # within the backoff window: no respawn
        await c.call("board_counts", tenant=D)
    await asyncio.sleep(0.6)
    with pytest.raises(NativeUnavailable):  # respawned, times out again
        await c.call("board_counts", tenant=D)
    await c.aclose()


async def test_client_restarts_after_the_sidecar_exits(rb):
    await rb.c.call("board_counts", tenant=D)
    pid = rb.c._proc.pid
    rb.c._proc.kill()
    await rb.c._proc.wait()
    await rb.c.call("board_counts", tenant=D)  # the next call restarts it at once
    assert rb.c._proc.pid != pid


def test_sidecar_is_self_contained():
    src = (Path(__file__).parents[1] / "src" / "hermes_mobile_bridge" / "native" / "kanban_sidecar.py").read_text()
    code = src.split('"""', 2)[2]
    assert "hermes_mobile_bridge" not in code
    assert "sqlite3.connect" not in code and "import sqlite3" not in code
    for line in src.splitlines():
        s = line.strip()
        if s.startswith(("import ", "from ")):
            mod = s.split()[1].split(".")[0]
            assert mod in {"json", "os", "sys", "time", "logging", "yaml", "hermes_cli", "hermes_constants",
                           "importlib", "__future__"}, s
