"""KANBAN contract tests: the v1 suite (docs/design/kanban-api.md) against the v2 ADAPTER
(docs/design/kanban-dispatcher.md v2.2-v2.3), run twice: over the fake sidecar
(tests/fake_kanban.py) and over the REAL sidecar on a temp native board (the installed
kanban_db; no ~/.hermes touched: the `kb` teardown checks the audit log).

Deliberate v2 differences, pinned here: t_ ids; 409 running_is_dispatcher_only;
409 dependency_open; 409 link_cycle; 400 assignee_is_profile; 503 native_kanban_unsafe;
Hermes's loop breaker (a second same-kind block sends the task to Triage); a parentless
Todo is parked in native `scheduled` (v2.2a / D38).
"""

from __future__ import annotations

import logging

import pytest

from conftest import auth

pytestmark = pytest.mark.anyio

LANES = ["triage", "todo", "ready", "running", "blocked", "done"]
SECRET_TITLE = "PURPLE-TITLE-fennel"
SECRET_NOTE = "PURPLE-NOTE-quince"
SECRET_WS = "PURPLE-WS-~/vault"
SECRET_Q = "PURPLE-QUESTION-restart?"
SECRET_COMMENT = "PURPLE-COMMENT-after-6pm"
SECRET_LABEL = "PURPLE-LABEL-run1"
CARD_KEYS = {"id", "board", "lane", "title", "note", "note_kind", "assignee", "workspace",
             "created_at", "updated_at", "moved_at", "blocked_at", "needs_you"}
DETAIL_KEYS = CARD_KEYS | {"question", "links", "runs", "comments", "comments_truncated", "dispatch"}
T0 = 1_800_000_000.0


@pytest.fixture
def kanban_native(kb):
    return kb.client


async def new_task(client, token, **body):
    body.setdefault("title", "A task")
    r = await client.post("/kanban/tasks", headers=auth(token), json=body)
    assert r.status_code == 201, r.text
    return r.json()


async def board(client, token):
    r = await client.get("/kanban/boards/default", headers=auth(token))
    assert r.status_code == 200, r.text
    return r.json()


async def lane(client, token, name, **params):
    r = await client.get(f"/kanban/boards/default/lanes/{name}/tasks", headers=auth(token), params=params)
    assert r.status_code == 200, r.text
    return r.json()


async def move(client, token, tid, body, status=200):
    r = await client.post(f"/kanban/tasks/{tid}/move", headers=auth(token), json=body)
    assert r.status_code == status, r.text
    return r.json()


# ------------------------------------------------------------------ auth
ROUTES = [
    ("GET", "/kanban/boards"), ("GET", "/kanban/boards/default"),
    ("GET", "/kanban/boards/default/lanes/triage/tasks"), ("POST", "/kanban/tasks"),
    ("GET", "/kanban/tasks/t_00000000"), ("PATCH", "/kanban/tasks/t_00000000"),
    ("DELETE", "/kanban/tasks/t_00000000"), ("POST", "/kanban/tasks/t_00000000/move"),
    ("POST", "/kanban/tasks/t_00000000/approve"), ("POST", "/kanban/tasks/t_00000000/deny"),
    ("POST", "/kanban/tasks/t_00000000/links"),
    ("DELETE", "/kanban/tasks/t_00000000/links/depends_on/t_00000001"),
    ("POST", "/kanban/tasks/t_00000000/runs"), ("POST", "/kanban/tasks/t_00000000/comments"),
    ("GET", "/kanban/tasks/t_00000000/comments"),
]


@pytest.mark.parametrize("method,path", ROUTES)
async def test_unpaired_is_401_and_never_reaches_the_board(client, kb, method, path):
    r = await client.request(method, path, json={"title": "x"} if method in ("POST", "PATCH") else None)
    assert r.status_code == 401
    r = await client.request(method, path, headers=auth("not-a-real-token"))
    assert r.status_code == 401
    if kb.kind == "fake":
        assert kb.client.calls == []


# ------------------------------------------------------------------ board
async def test_empty_board_has_six_zero_lanes_and_nothing_seeded(client, pair_device, store, kb):
    token = await pair_device()
    b = await board(client, token)
    assert b["board"] == {"id": "default", "name": "default"} and b["default_lane"] == "running"
    assert [ln["id"] for ln in b["lanes"]] == LANES
    assert [ln["label"] for ln in b["lanes"]] == ["Triage", "Todo", "Ready", "Running", "Blocked", "Done"]
    assert all(ln["count"] == 0 for ln in b["lanes"])
    assert b["blocked"] == {"count": 0, "needs_you": 0, "alert": False}
    for name in LANES:
        assert (await lane(client, token, name)) == {"lane": name, "items": [], "next": None}
    for table in ("kanban_overlay", "kanban_overlay_runs", "kanban_overlay_comments"):
        assert store.conn.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"] == 0, table
    r = await client.get("/kanban/boards", headers=auth(token))
    assert r.json() == {"boards": [{"id": "default", "name": "default"}]}
    assert r.headers["cache-control"] == "no-store"


async def test_unknown_board_and_lane(client, pair_device):
    token = await pair_device()
    assert (await client.get("/kanban/boards/work", headers=auth(token))).status_code == 404
    r = await client.get("/kanban/boards/default/lanes/doing/tasks", headers=auth(token))
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_lane"
    r = await client.post("/kanban/tasks", headers=auth(token), json={"title": "x", "board": "work"})
    assert r.status_code == 404 and r.json()["error"]["code"] == "board_not_found"


async def test_counts_and_blocked_flag(client, pair_device):
    token = await pair_device()
    await new_task(client, token)
    await new_task(client, token, lane="done")
    t = await new_task(client, token, lane="blocked")
    b = await board(client, token)
    assert {ln["id"]: ln["count"] for ln in b["lanes"]} == {
        "triage": 1, "todo": 0, "ready": 0, "running": 0, "blocked": 1, "done": 1}
    assert b["blocked"] == {"count": 1, "needs_you": 0, "alert": True}
    await move(client, token, t["id"], {"lane": "blocked", "question": "ok?"})
    assert (await board(client, token))["blocked"] == {"count": 1, "needs_you": 1, "alert": True}


# ------------------------------------------------------------------ create / patch
async def test_create_defaults_and_shape(client, pair_device):
    token = await pair_device()
    t = await new_task(client, token, title="  Rotate key  ", note="soon", assignee="@ops", workspace="~/lab")
    assert set(t) == DETAIL_KEYS
    assert t["id"].startswith("t_") and t["lane"] == "triage" and t["board"] == "default"
    assert t["title"] == "Rotate key" and t["note"] == "soon" and t["note_kind"] == "info"
    assert t["assignee"] == "@ops" and t["workspace"] == "~/lab"
    assert t["blocked_at"] is None and t["needs_you"] is False and t["question"] is None
    assert t["links"] == [] and t["runs"] == [] and t["comments"] == [] and t["comments_truncated"] is False
    assert t["created_at"] == t["moved_at"] and t["updated_at"] >= t["created_at"]
    for k in ("created_at", "updated_at", "moved_at"):
        assert isinstance(t[k], float)
    got = (await client.get(f"/kanban/tasks/{t['id']}", headers=auth(token))).json()
    assert got == t
    bare = await new_task(client, token, title="bare")
    assert bare["note"] is None and bare["note_kind"] is None and bare["assignee"] is None


@pytest.mark.parametrize("body", [
    {}, {"title": ""}, {"title": "   "}, {"title": 5}, {"title": "x" * 201},
    {"title": "x", "lane": "doing"}, {"title": "x", "note_kind": "heartbeat"},
    {"title": "x", "assignee": "ops"}, {"title": "x", "assignee": "@Ops Team"},
    {"title": "x", "note": "y" * 501}, {"title": "x", "workspace": "y" * 201},
    {"title": "x", "question": "q"}, {"title": "x", "colour": "red"},
])
async def test_create_rejects_bad_bodies(client, pair_device, body):
    token = await pair_device()
    r = await client.post("/kanban/tasks", headers=auth(token), json=body)
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_request", (body, r.text)


async def test_create_rejects_non_object_body(client, pair_device):
    token = await pair_device()
    for raw in (b"[1]", b"nope"):
        r = await client.post("/kanban/tasks", headers={**auth(token), "content-type": "application/json"},
                              content=raw)
        assert r.status_code == 400


async def test_patch_fields_not_lane(client, pair_device):
    token = await pair_device()
    t = await new_task(client, token, note="n", assignee="@ops")
    r = await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(token),
                           json={"title": "Renamed", "note_kind": "warn", "assignee": None, "workspace": "w"})
    assert r.status_code == 200, r.text
    u = r.json()
    assert u["title"] == "Renamed" and u["note"] == "n" and u["note_kind"] == "warn"
    assert u["assignee"] is None and u["workspace"] == "w"
    assert u["moved_at"] == t["moved_at"] and u["updated_at"] >= t["updated_at"]
    u = (await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(token), json={"note": None})).json()
    assert u["note"] is None and u["note_kind"] is None
    for bad in ({"lane": "done"}, {"title": None}, {"title": ""}, {"note_kind": "heartbeat"}):
        r = await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(token), json=bad)
        assert r.status_code == 400, bad
    assert (await client.get(f"/kanban/tasks/{t['id']}", headers=auth(token))).json()["lane"] == "triage"


async def test_delete_archives_and_hides(client, pair_device):
    token = await pair_device()
    a, b = await new_task(client, token), await new_task(client, token)
    await client.post(f"/kanban/tasks/{a['id']}/links", headers=auth(token),
                      json={"type": "depends_on", "task_id": b["id"]})
    await client.post(f"/kanban/tasks/{a['id']}/comments", headers=auth(token), json={"body": "hi"})
    assert (await client.delete(f"/kanban/tasks/{a['id']}", headers=auth(token))).status_code == 204
    assert (await client.get(f"/kanban/tasks/{a['id']}", headers=auth(token))).status_code == 404
    assert (await client.get(f"/kanban/tasks/{b['id']}", headers=auth(token))).json()["links"] == []
    assert [x["id"] for x in (await lane(client, token, "triage"))["items"]] == [b["id"]]
    assert (await client.delete(f"/kanban/tasks/{a['id']}", headers=auth(token))).status_code == 404


# ------------------------------------------------------------------ lanes / moves
async def test_lane_list_newest_first_and_paged(client, pair_device, kb):
    token = await pair_device()
    ids = []
    for i in range(5):
        kb.set_clock(T0 + i)
        ids.append((await new_task(client, token, title=f"t{i}"))["id"])
    kb.set_clock(None)
    page1 = await lane(client, token, "triage", limit="2")
    assert [x["id"] for x in page1["items"]] == ids[::-1][:2] and page1["next"]
    page2 = await lane(client, token, "triage", limit="2", before=page1["next"])
    page3 = await lane(client, token, "triage", limit="2", before=page2["next"])
    assert [x["id"] for x in page2["items"] + page3["items"]] == ids[::-1][2:] and page3["next"] is None
    assert set(page1["items"][0]) == CARD_KEYS
    for bad in ({"limit": "0"}, {"limit": "x"}, {"before": "garbage"}):
        r = await client.get("/kanban/boards/default/lanes/triage/tasks", headers=auth(token), params=bad)
        assert r.status_code == 400, bad


async def test_lane_ties_in_one_second_page_by_id(client, pair_device, kb):
    """Native timestamps are whole seconds: same-second cards still page without loss."""
    token = await pair_device()
    kb.set_clock(T0)
    ids = {(await new_task(client, token, title=f"t{i}"))["id"] for i in range(5)}
    seen, cursor = [], None
    while True:
        page = await lane(client, token, "triage", limit="2", **({"before": cursor} if cursor else {}))
        seen += [x["id"] for x in page["items"]]
        cursor = page["next"]
        if not cursor:
            break
    assert seen == sorted(ids, reverse=True)


async def test_move_between_lanes(client, pair_device, kb):
    token = await pair_device()
    kb.set_clock(T0)
    t = await new_task(client, token)
    tid = t["id"]
    kb.set_clock(T0 + 10)
    m = await move(client, token, tid, {"lane": "todo"})
    assert m["lane"] == "todo" and m["moved_at"] == T0 + 10
    assert [x["id"] for x in (await lane(client, token, "todo"))["items"]] == [tid]
    assert (await lane(client, token, "triage"))["items"] == []
    kb.set_clock(T0 + 20)
    same = await move(client, token, tid, {"lane": "todo"})
    assert same["moved_at"] == m["moved_at"]  # no-op
    blk = await move(client, token, tid, {"lane": "blocked"})
    assert blk["blocked_at"] == T0 + 20 and blk["needs_you"] is False and blk["question"] is None
    kb.set_clock(T0 + 30)
    q = await move(client, token, tid, {"lane": "blocked", "question": "Restart now?"})
    assert q["needs_you"] is True and q["question"] == {"text": "Restart now?", "asked_at": T0 + 30}
    assert q["blocked_at"] == blk["blocked_at"] and q["moved_at"] == blk["moved_at"]  # a replace isn't a move
    kb.set_clock(T0 + 40)
    out = await move(client, token, tid, {"lane": "ready"})
    assert out["lane"] == "ready" and out["blocked_at"] is None and out["question"] is None
    assert out["needs_you"] is False and out["moved_at"] == T0 + 40
    await move(client, token, tid, {"lane": "done", "question": "x"}, 400)
    await move(client, token, tid, {"lane": "nowhere"}, 400)
    await move(client, token, tid, {}, 400)
    done = await move(client, token, tid, {"lane": "done"})
    assert done["lane"] == "done" and done["runs"] == []  # no synthesized "completed" run
    back = await move(client, token, tid, {"lane": "triage"})
    assert back["lane"] == "triage" and back["note"] is None


async def test_running_is_dispatcher_only(client, pair_device):
    token = await pair_device()
    t = await new_task(client, token)
    r = await move(client, token, t["id"], {"lane": "running"}, 409)
    assert r["error"]["code"] == "running_is_dispatcher_only"
    r = await client.post("/kanban/tasks", headers=auth(token), json={"title": "x", "lane": "running"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "running_is_dispatcher_only"
    assert (await board(client, token))["lanes"][3]["count"] == 0


async def test_loop_breaker_second_same_kind_block_goes_to_triage(client, pair_device):
    """Hermes's recurrence rule (BLOCK_RECURRENCE_LIMIT = 2) is the D30 loop guard (N4)."""
    token = await pair_device()
    tid = (await new_task(client, token, note="mine"))["id"]
    await move(client, token, tid, {"lane": "blocked", "question": "First?"})
    assert (await client.post(f"/kanban/tasks/{tid}/approve", headers=auth(token))).json()["lane"] == "ready"
    again = await move(client, token, tid, {"lane": "blocked", "question": "Second?"})
    assert again["lane"] == "triage" and again["needs_you"] is False
    assert again["note"] == "Blocked again: sent to Triage by Hermes's loop breaker"
    assert again["note_kind"] == "warn"
    # A different kind (no question) still blocks normally once more.
    other = await move(client, token, tid, {"lane": "blocked"})
    assert other["lane"] == "blocked" and other["note"] == "mine"


# ------------------------------------------------------------------ todo parking (v2.2a)
async def test_parentless_todo_is_parked_not_ready(client, pair_device, kb):
    token = await pair_device()
    t = await new_task(client, token, lane="todo")
    assert t["lane"] == "todo" and t["note"] is None
    t2 = await new_task(client, token)
    assert (await move(client, token, t2["id"], {"lane": "todo"}))["lane"] == "todo"
    if kb.kind == "real":
        assert kb.board.tick({"op": "status", "id": t["id"]})[0]["status"] == "scheduled"
        kb.board.tick({"op": "recompute_ready"}, {"op": "dispatch_once"}, {"op": "dispatch_once"})
    else:
        kb.client.recompute()
    for x in (t, t2):
        assert (await client.get(f"/kanban/tasks/{x['id']}", headers=auth(token))).json()["lane"] == "todo"


async def test_dependent_todo_stays_parked_after_its_parent_finishes(client, pair_device, kb):
    """D38 (the owner): a phone Todo is parked, dependencies or not. When the parent is done the
    card says so (factual note) but stays in Todo until an explicit move to Ready."""
    token = await pair_device()
    parent = await new_task(client, token, lane="ready")
    child = await new_task(client, token)
    await client.post(f"/kanban/tasks/{child['id']}/links", headers=auth(token),
                      json={"type": "depends_on", "task_id": parent["id"]})
    t = await move(client, token, child["id"], {"lane": "todo"})
    assert t["lane"] == "todo" and t["note"] is None
    r = await move(client, token, child["id"], {"lane": "ready"}, 409)
    assert r["error"]["code"] == "dependency_open"
    await move(client, token, parent["id"], {"lane": "done"})
    if kb.kind == "real":
        assert kb.board.tick({"op": "status", "id": child["id"]})[0]["status"] == "scheduled"
        kb.board.tick({"op": "recompute_ready"}, {"op": "dispatch_once"}, {"op": "dispatch_once"})
    else:
        kb.client.recompute()
    d = (await client.get(f"/kanban/tasks/{child['id']}", headers=auth(token))).json()
    assert d["lane"] == "todo" and (d["note"], d["note_kind"]) == ("Dependencies done", "info")
    assert (await move(client, token, child["id"], {"lane": "ready"}))["lane"] == "ready"


async def test_app_tasks_never_land_in_self_promoting_todo(client, pair_device, kb):
    """D38: link demotion, a reopened parent, and Approve behind an open parent all park
    an app task in `scheduled`; none of them can reach Ready on their own."""
    token = await pair_device()
    parent = await new_task(client, token, lane="done")
    child = await new_task(client, token, lane="ready")
    await client.post(f"/kanban/tasks/{child['id']}/links", headers=auth(token),
                      json={"type": "depends_on", "task_id": parent["id"]})
    assert (await client.get(f"/kanban/tasks/{child['id']}", headers=auth(token))).json()["lane"] == "ready"
    await move(client, token, parent["id"], {"lane": "triage"})  # reopen: native demotes the child
    other = await new_task(client, token)
    blocked = await new_task(client, token, lane="ready")
    await move(client, token, blocked["id"], {"lane": "blocked", "question": "Go?"})
    await client.post(f"/kanban/tasks/{blocked['id']}/links", headers=auth(token),
                      json={"type": "depends_on", "task_id": other["id"]})
    a = (await client.post(f"/kanban/tasks/{blocked['id']}/approve", headers=auth(token))).json()
    assert a["lane"] == "todo"
    for tid in (child["id"], blocked["id"]):
        assert (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()["lane"] == "todo"
        if kb.kind == "real":
            assert kb.board.tick({"op": "status", "id": tid})[0]["status"] == "scheduled"
    await move(client, token, parent["id"], {"lane": "done"})
    await move(client, token, other["id"], {"lane": "done"})
    if kb.kind == "real":
        kb.board.tick({"op": "recompute_ready"}, {"op": "dispatch_once"})
    else:
        kb.client.recompute()
    for tid in (child["id"], blocked["id"]):
        d = (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()
        assert d["lane"] == "todo" and d["note"] == "Dependencies done"


async def test_hermes_created_todo_keeps_native_behaviour(client, pair_device, kb):
    if kb.kind != "real":
        pytest.skip("native recompute on a Hermes-created task")
    token = await pair_device()
    parent = await new_task(client, token, lane="ready")
    tid = kb.add_raw("Hermes child", created_by="default", tenant=None, triage=False)
    await client.post(f"/kanban/tasks/{tid}/links", headers=auth(token),
                      json={"type": "depends_on", "task_id": parent["id"]})
    assert kb.board.tick({"op": "status", "id": tid})[0]["status"] == "todo"  # not parked
    d = (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()
    assert d["lane"] == "todo" and d["note"] == "Created by default"
    await move(client, token, parent["id"], {"lane": "done"})
    assert (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()["lane"] == "ready"


# ------------------------------------------------------------------ approve / deny
async def blocked_with_question(client, token):
    t = await new_task(client, token)
    r = await move(client, token, t["id"], {"lane": "blocked", "question": "OK to restart?"})
    assert r["needs_you"] is True
    return t["id"]


@pytest.mark.parametrize("choice,target,word", [("approve", "ready", "Approved"), ("deny", "triage", "Denied")])
async def test_approve_deny_unblocks(client, pair_device, choice, target, word):
    token = await pair_device()
    tid = await blocked_with_question(client, token)
    r = await client.post(f"/kanban/tasks/{tid}/{choice}", headers=auth(token))
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["lane"] == target and d["blocked_at"] is None and d["question"] is None and not d["needs_you"]
    assert [(c["kind"], c["body"], c["author"], c["author_kind"]) for c in d["comments"]] == [
        ("decision", word, "alice", "user")]
    b = await board(client, token)
    assert b["blocked"] == {"count": 0, "needs_you": 0, "alert": False}
    assert [x["id"] for x in (await lane(client, token, target))["items"]] == [tid]
    r = await client.post(f"/kanban/tasks/{tid}/{choice}", headers=auth(token))
    assert r.status_code == 409 and r.json()["error"]["code"] == "no_pending_question"


async def test_approve_needs_a_pending_question(client, pair_device):
    token = await pair_device()
    t = await new_task(client, token, lane="blocked")
    for choice in ("approve", "deny"):
        r = await client.post(f"/kanban/tasks/{t['id']}/{choice}", headers=auth(token))
        assert r.status_code == 409
    tid = await blocked_with_question(client, token)
    r = await client.post(f"/kanban/tasks/{tid}/approve", headers=auth(token), json={"lane": "done"})
    assert r.status_code == 400
    assert (await client.post("/kanban/tasks/t_ffffffff/approve", headers=auth(token))).status_code == 404


# ------------------------------------------------------------------ links
async def test_links_resolve_both_directions(client, pair_device):
    token = await pair_device()
    a = await new_task(client, token, title="Deploy")
    b = await new_task(client, token, title="Back up", lane="done")
    c = await new_task(client, token, title="Announce", lane="todo")
    r = await client.post(f"/kanban/tasks/{a['id']}/links", headers=auth(token),
                          json={"type": "depends_on", "task_id": b["id"]})
    assert r.status_code == 201, r.text
    r = await client.post(f"/kanban/tasks/{a['id']}/links", headers=auth(token),
                          json={"type": "blocks", "task_id": c["id"]})
    links = r.json()["links"]
    assert links == [{"type": "depends_on", "task": {"id": b["id"], "title": "Back up", "lane": "done"}},
                     {"type": "blocks", "task": {"id": c["id"], "title": "Announce", "lane": "todo"}}]
    bl = (await client.get(f"/kanban/tasks/{b['id']}", headers=auth(token))).json()["links"]
    assert bl == [{"type": "blocks", "task": {"id": a["id"], "title": "Deploy", "lane": "triage"}}]
    cl = (await client.get(f"/kanban/tasks/{c['id']}", headers=auth(token))).json()["links"]
    assert cl == [{"type": "depends_on", "task": {"id": a["id"], "title": "Deploy", "lane": "triage"}}]
    await client.patch(f"/kanban/tasks/{b['id']}", headers=auth(token), json={"title": "Back up v2"})
    al = (await client.get(f"/kanban/tasks/{a['id']}", headers=auth(token))).json()["links"]
    assert al[0]["task"]["title"] == "Back up v2"
    r = await client.post(f"/kanban/tasks/{b['id']}/links", headers=auth(token),
                          json={"type": "blocks", "task_id": a["id"]})
    assert r.status_code == 201 and len(r.json()["links"]) == 1
    for bad in ({"type": "relates", "task_id": b["id"]}, {"type": "blocks", "task_id": "nope"},
                {"type": "blocks", "task_id": a["id"]}):
        r = await client.post(f"/kanban/tasks/{a['id']}/links", headers=auth(token), json=bad)
        assert r.status_code == 400, bad
    for other in ("t_ffffffff", "k_ffffffffffff"):
        for typ in ("blocks", "depends_on"):
            r = await client.post(f"/kanban/tasks/{a['id']}/links", headers=auth(token),
                                  json={"type": typ, "task_id": other})
            assert r.status_code == 404 and r.json()["error"]["code"] == "link_target_not_found"
    r = await client.delete(f"/kanban/tasks/{a['id']}/links/blocks/{c['id']}", headers=auth(token))
    assert r.status_code == 204
    assert (await client.get(f"/kanban/tasks/{c['id']}", headers=auth(token))).json()["links"] == []
    r = await client.delete(f"/kanban/tasks/{a['id']}/links/blocks/{c['id']}", headers=auth(token))
    assert r.status_code == 404
    r = await client.delete(f"/kanban/tasks/{a['id']}/links/relates/{c['id']}", headers=auth(token))
    assert r.status_code == 400


async def test_link_cycle_is_409(client, pair_device):
    token = await pair_device()
    a, b, c = [await new_task(client, token) for _ in range(3)]
    for x, y in ((a, b), (b, c)):
        r = await client.post(f"/kanban/tasks/{x['id']}/links", headers=auth(token),
                              json={"type": "depends_on", "task_id": y["id"]})
        assert r.status_code == 201
    r = await client.post(f"/kanban/tasks/{c['id']}/links", headers=auth(token),
                          json={"type": "depends_on", "task_id": a["id"]})
    assert r.status_code == 409 and r.json()["error"]["code"] == "link_cycle"
    r = await client.post(f"/kanban/tasks/{a['id']}/links", headers=auth(token),
                          json={"type": "blocks", "task_id": c["id"]})
    assert r.status_code == 409 and r.json()["error"]["code"] == "link_cycle"


async def test_linking_a_ready_task_to_an_open_parent_demotes_it(client, pair_device):
    token = await pair_device()
    parent = await new_task(client, token)
    child = await new_task(client, token, lane="ready")
    r = await client.post(f"/kanban/tasks/{child['id']}/links", headers=auth(token),
                          json={"type": "depends_on", "task_id": parent["id"]})
    assert r.json()["lane"] == "todo"


# ------------------------------------------------------------------ runs
async def test_runs_attach_a_real_session(client, pair_device, fake):
    token = await pair_device()
    t = await new_task(client, token)
    r = await client.post(f"/kanban/tasks/{t['id']}/runs", headers=auth(token),
                          json={"label": "Run 1", "session_id": "20261128_101500_ab12cd"})
    assert r.status_code == 201, r.text
    runs = r.json()["runs"]
    assert len(runs) == 1 and runs[0]["label"] == "Run 1" and runs[0]["started_at"] == 1764320000.0
    assert runs[0]["log"] == {"session_id": "20261128_101500_ab12cd"} and runs[0]["id"] > 10**9
    assert any(q["method"] == "GET" and q["path"] == "/p/default/api/sessions/20261128_101500_ab12cd"
               for q in fake.requests)
    r = await client.post(f"/kanban/tasks/{t['id']}/runs", headers=auth(token), json={"label": "Run 2"})
    runs = r.json()["runs"]
    assert [x["label"] for x in runs] == ["Run 2", "Run 1"] and runs[0]["log"] is None
    assert runs[0]["started_at"] is None
    r = await client.post(f"/kanban/tasks/{t['id']}/runs", headers=auth(token),
                          json={"label": "x", "session_id": "missing"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "session_not_found"
    r = await client.post(f"/kanban/tasks/{t['id']}/runs", headers=auth(token),
                          json={"label": "x", "session_id": "../etc"})
    assert r.status_code == 400
    for bad in ({}, {"label": ""}, {"label": "x", "status": "ok"}):
        r = await client.post(f"/kanban/tasks/{t['id']}/runs", headers=auth(token), json=bad)
        assert r.status_code == 400, bad
    fake.down = True
    r = await client.post(f"/kanban/tasks/{t['id']}/runs", headers=auth(token),
                          json={"label": "x", "session_id": "s1"})
    assert r.status_code == 502
    assert len((await client.get(f"/kanban/tasks/{t['id']}", headers=auth(token))).json()["runs"]) == 2


async def test_a_native_block_with_a_reason_shows_as_a_run(client, pair_device):
    """block_task synthesizes an ended run for a never-claimed task with a reason."""
    token = await pair_device()
    tid = await blocked_with_question(client, token)
    runs = (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()["runs"]
    assert [(r["label"], r["log"]) for r in runs] == [("Run 1 · blocked", None)] and runs[0]["id"] < 10**9


# ------------------------------------------------------------------ comments
async def test_comments_append_only(client, pair_device):
    token = await pair_device()
    tid = (await new_task(client, token))["id"]
    r = await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token), json={"body": " first "})
    assert r.status_code == 201
    c1 = r.json()
    assert c1["body"] == "first" and c1["author"] == "alice" and c1["author_kind"] == "user"
    assert c1["kind"] == "comment" and set(c1) == {"id", "author", "author_kind", "kind", "body", "created_at"}
    r = await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token),
                          json={"body": "second", "author": "@coder"})
    assert r.status_code == 400
    await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token), json={"body": "second"})
    d = (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()
    assert [c["body"] for c in d["comments"]] == ["first", "second"]
    for method in ("PATCH", "PUT", "DELETE"):
        r = await client.request(method, f"/kanban/tasks/{tid}/comments", headers=auth(token))
        assert r.status_code == 405, method
    for bad in ({}, {"body": ""}, {"body": "x" * 4001}, {"body": 3}):
        r = await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token), json=bad)
        assert r.status_code == 400, bad


async def test_comments_paging_and_detail_truncation(client, pair_device):
    token = await pair_device()
    tid = (await new_task(client, token))["id"]
    for i in range(205):
        r = await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token), json={"body": f"c{i}"})
        assert r.status_code == 201
    d = (await client.get(f"/kanban/tasks/{tid}", headers=auth(token))).json()
    assert d["comments_truncated"] is True and len(d["comments"]) == 200
    assert d["comments"][0]["body"] == "c5" and d["comments"][-1]["body"] == "c204"
    page = (await client.get(f"/kanban/tasks/{tid}/comments", headers=auth(token), params={"limit": "3"})).json()
    assert [c["body"] for c in page["items"]] == ["c202", "c203", "c204"] and page["next"]
    older = (await client.get(f"/kanban/tasks/{tid}/comments", headers=auth(token),
                              params={"limit": "3", "before": str(page["next"])})).json()
    assert [c["body"] for c in older["items"]] == ["c199", "c200", "c201"]
    first = (await client.get(f"/kanban/tasks/{tid}/comments", headers=auth(token),
                              params={"limit": "200", "before": str(d["comments"][0]["id"])})).json()
    assert [c["body"] for c in first["items"]] == ["c0", "c1", "c2", "c3", "c4"] and first["next"] is None
    r = await client.get(f"/kanban/tasks/{tid}/comments", headers=auth(token), params={"before": "x"})
    assert r.status_code == 400


# ------------------------------------------------------------------ isolation
async def test_profile_isolation_404(client, pair_device):
    a = await pair_device()
    b = await pair_device(user="partner", profile="partner", name="other")
    t = await new_task(client, a, lane="blocked")
    await move(client, a, t["id"], {"lane": "blocked", "question": "q"})
    mine = await new_task(client, b)
    tid = t["id"]
    for method, path, body in [
        ("GET", f"/kanban/tasks/{tid}", None), ("PATCH", f"/kanban/tasks/{tid}", {"title": "x"}),
        ("DELETE", f"/kanban/tasks/{tid}", None), ("POST", f"/kanban/tasks/{tid}/move", {"lane": "done"}),
        ("POST", f"/kanban/tasks/{tid}/approve", None), ("POST", f"/kanban/tasks/{tid}/deny", None),
        ("POST", f"/kanban/tasks/{tid}/links", {"type": "blocks", "task_id": mine["id"]}),
        ("DELETE", f"/kanban/tasks/{tid}/links/blocks/{mine['id']}", None),
        ("POST", f"/kanban/tasks/{tid}/runs", {"label": "x"}),
        ("POST", f"/kanban/tasks/{tid}/comments", {"body": "x"}),
        ("GET", f"/kanban/tasks/{tid}/comments", None),
    ]:
        r = await client.request(method, path, headers=auth(b), json=body)
        assert r.status_code == 404 and r.json()["error"]["code"] == "task_not_found", (method, path)
    for typ in ("depends_on", "blocks"):
        r = await client.post(f"/kanban/tasks/{mine['id']}/links", headers=auth(b),
                              json={"type": typ, "task_id": tid})
        assert r.status_code == 404 and r.json()["error"]["code"] == "link_target_not_found"
    bb = await board(client, b)
    assert {ln["id"]: ln["count"] for ln in bb["lanes"]} == {
        "triage": 1, "todo": 0, "ready": 0, "running": 0, "blocked": 0, "done": 0}
    assert bb["blocked"]["alert"] is False
    assert (await lane(client, b, "blocked"))["items"] == []
    got = (await client.get(f"/kanban/tasks/{tid}", headers=auth(a))).json()
    assert got["lane"] == "blocked" and got["needs_you"] is True and got["comments"] == []
    assert [x["id"] for x in (await lane(client, a, "triage"))["items"]] == []


async def test_default_profile_sees_untenanted_native_tasks(client, pair_device, kb):
    """N5: the board shows every native task in the profile's tenant (NULL = default),
    labelled by creator; another profile sees none of them."""
    a = await pair_device()
    b = await pair_device(user="partner", profile="partner", name="other")
    tid = kb.add_raw("From a chat", created_by="default", tenant=None)
    other = kb.add_raw("Partner's", created_by="partner", tenant="partner")
    items = (await lane(client, a, "triage"))["items"]
    assert [(x["id"], x["note"], x["note_kind"]) for x in items] == [(tid, "Created by default", "info")]
    assert [x["id"] for x in (await lane(client, b, "triage"))["items"]] == [other]
    anon = kb.add_raw("No creator", created_by=None, tenant="default")
    d = (await client.get(f"/kanban/tasks/{anon}", headers=auth(a))).json()
    assert d["note"] == "Created by Hermes"


async def test_a_revoked_device_is_401(client, pair_device, store):
    token = await pair_device()
    await new_task(client, token)
    for d in store.list_devices():
        store.revoke_device(d["id"])
    assert (await client.get("/kanban/boards/default", headers=auth(token))).status_code == 401


# ------------------------------------------------------------------ refusals
async def test_assignee_that_is_a_hermes_profile_is_refused(client, pair_device, kb):
    token = await pair_device()
    for handle in ("@default",):
        r = await client.post("/kanban/tasks", headers=auth(token), json={"title": "x", "assignee": handle})
        assert r.status_code == 400 and r.json()["error"]["code"] == "assignee_is_profile"
    t = await new_task(client, token, assignee="@kd")
    assert t["assignee"] == "@kd"
    r = await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(token), json={"assignee": "@default"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "assignee_is_profile"
    assert (await client.get(f"/kanban/tasks/{t['id']}", headers=auth(token))).json()["assignee"] == "@kd"
    assert (await board(client, token))["lanes"][0]["count"] == 1


async def test_writes_refused_while_auto_decompose_is_on(client, pair_device, kb):
    token = await pair_device()
    t = await new_task(client, token)
    kb.set_unsafe(True)
    r = await client.post("/kanban/tasks", headers=auth(token), json={"title": "x"})
    assert r.status_code == 503 and r.json()["error"]["code"] == "native_kanban_unsafe"
    for path, body in ((f"/kanban/tasks/{t['id']}/move", {"lane": "done"}),):
        r = await client.post(path, headers=auth(token), json=body)
        assert r.status_code == 503 and r.json()["error"]["code"] == "native_kanban_unsafe"
    r = await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(token), json={"title": "y"})
    assert r.status_code == 503
    # Reads still work.
    assert (await board(client, token))["lanes"][0]["count"] == 1
    kb.set_unsafe(False)
    assert (await move(client, token, t["id"], {"lane": "done"}))["lane"] == "done"


async def test_unavailable_sidecar_is_503_not_stale_data(client, pair_device, kb):
    if kb.kind != "fake":
        pytest.skip("the real gate failure is in test_kanban_sidecar.py")
    token = await pair_device()
    kb.client.down = True
    for method, path in (("GET", "/kanban/boards/default"), ("GET", "/kanban/boards/default/lanes/ready/tasks"),
                         ("GET", "/kanban/tasks/t_00000000")):
        r = await client.request(method, path, headers=auth(token))
        assert r.status_code == 503 and r.json()["error"]["code"] == "native_kanban_unavailable", path
    r = await client.post("/kanban/tasks", headers=auth(token), json={"title": "x"})
    assert r.status_code == 503
    kb.client.down = False
    kb.client.gate = {"ok": False, "version": "0.20.0", "problems": ["x"]}
    r = await client.get("/kanban/boards/default", headers=auth(token))
    assert r.status_code == 503 and r.json()["error"]["code"] == "native_kanban_unavailable"


async def test_kd_heartbeat_note_wins_for_dispatched_tasks(client, pair_device, kb):
    if kb.kind != "real":
        pytest.skip("needs a native claim + heartbeat")
    token = await pair_device()
    t = await new_task(client, token, lane="ready", assignee="@kd", note="phone note")
    assert kb.board.tick({"op": "claim", "id": t["id"], "claimer": "kd:lease1"}) == ["running"]
    kb.board.tick({"op": "heartbeat_note", "id": t["id"], "note": "tests pass"})
    d = (await client.get(f"/kanban/tasks/{t['id']}", headers=auth(token))).json()
    assert d["lane"] == "running" and d["note"] == "tests pass" and d["note_kind"] == "heartbeat"
    assert [r["label"] for r in d["runs"]] == ["Run 1 · running"]
    r = await client.patch(f"/kanban/tasks/{t['id']}", headers=auth(token), json={"assignee": "@ops"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "task_running"


async def test_kd_task_parked_in_todo_is_never_claimable(client, pair_device, kb):
    if kb.kind != "real":
        pytest.skip("needs native claim_task")
    token = await pair_device()
    t = await new_task(client, token, assignee="@kd", lane="todo")
    for _ in range(2):
        out = kb.board.tick({"op": "dispatch_once"}, {"op": "claim", "id": t["id"]})
        assert out[0]["spawned"] == 0 and out[1] is None
    assert (await client.get(f"/kanban/tasks/{t['id']}", headers=auth(token))).json()["lane"] == "todo"
    assert kb.board.tick({"op": "status", "id": t["id"]})[0]["status"] == "scheduled"


# ------------------------------------------------------------------ migrated ids
async def test_a_migrated_k_id_answers_with_the_native_task(client, pair_device, store):
    token = await pair_device()
    t = await new_task(client, token)
    store.kanban_map_set("task", "k_0123456789ab", t["id"], "default")
    d = (await client.get("/kanban/tasks/k_0123456789ab", headers=auth(token))).json()
    assert d["id"] == t["id"]
    other = await pair_device(user="partner", profile="partner", name="o")
    assert (await client.get("/kanban/tasks/k_0123456789ab", headers=auth(other))).status_code == 404


# ------------------------------------------------------------------ redaction
async def test_logs_never_carry_titles_notes_questions_comments(client, pair_device, caplog, kb):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    t = await new_task(client, token, title=SECRET_TITLE, note=SECRET_NOTE, workspace=SECRET_WS)
    other = await new_task(client, token, title=SECRET_TITLE + "-2")
    tid = t["id"]
    await client.patch(f"/kanban/tasks/{tid}", headers=auth(token),
                       json={"title": SECRET_TITLE + "-3", "note": SECRET_NOTE + "-2"})
    await client.post(f"/kanban/tasks/{tid}/move", headers=auth(token), json={"lane": "blocked", "question": SECRET_Q})
    await client.post(f"/kanban/tasks/{tid}/move", headers=auth(token), json={"lane": "done", "question": SECRET_Q})
    await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token), json={"body": SECRET_COMMENT})
    await client.post(f"/kanban/tasks/{tid}/comments", headers=auth(token), json={"body": SECRET_COMMENT * 200})
    await client.post(f"/kanban/tasks/{tid}/runs", headers=auth(token),
                      json={"label": SECRET_LABEL, "session_id": "sess1"})
    await client.post(f"/kanban/tasks/{tid}/links", headers=auth(token),
                      json={"type": "depends_on", "task_id": other["id"]})
    await client.post(f"/kanban/tasks/{tid}/approve", headers=auth(token))
    await client.get(f"/kanban/tasks/{tid}", headers=auth(token))
    await client.get("/kanban/boards/default", headers=auth(token))
    await client.get("/kanban/boards/default/lanes/ready/tasks", headers=auth(token))
    await client.post("/kanban/tasks", headers=auth(token), json={"title": SECRET_TITLE * 50})
    await client.post("/kanban/tasks", headers=auth(token), json={"title": SECRET_TITLE, "assignee": "@default"})
    text = caplog.text
    assert "kanban op=create" in text and "kanban op=approve" in text and "kanban op=comment" in text
    if kb.kind == "real":
        assert "kanban sidecar op=" in text
    assert "PURPLE" not in text
