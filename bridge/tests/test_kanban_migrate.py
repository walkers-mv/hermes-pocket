"""`hermes-mobile kanban migrate-native` (design v2.3): temp bridge DB + fake or REAL sidecar
on a temp native board. Never the live DB, never ~/.hermes."""

from __future__ import annotations

import argparse

import pytest

from conftest import auth
from hermes_mobile_bridge.cli import cmd_kanban_migrate
from hermes_mobile_bridge.db import Store
from hermes_mobile_bridge.kanban_migrate import MigrationRefused, migrate
from hermes_mobile_bridge.native_kanban import NativeRefused

pytestmark = pytest.mark.anyio
SECRET = "PURPLE-MIGRATE-title"


@pytest.fixture
def kanban_native(kb):
    return kb.client


def seed(store: Store) -> dict:
    u = store.get_or_create_user("alice")
    p = store.get_or_create_user("partner", "partner")
    a = store.kanban_create_task("default", u["id"], {"title": SECRET, "note": "keep me", "note_kind": "warn",
                                                      "workspace": "~/lab", "assignee": "@ops"})
    b = store.kanban_create_task("default", u["id"], {"title": "Blocked one"}, lane="ready")
    store.kanban_move_task("default", b["id"], "blocked", "Restart now?")
    c = store.kanban_create_task("default", u["id"], {"title": "Was running"}, lane="running")
    d = store.kanban_create_task("default", u["id"], {"title": "Done", "assignee": "@default"}, lane="done")
    e = store.kanban_create_task("default", u["id"], {"title": "Parked"}, lane="todo")
    f = store.kanban_create_task("partner", p["id"], {"title": "Partner's"})
    store.kanban_add_comment("default", a["id"], "alice", "first comment")
    store.kanban_add_comment("default", a["id"], "alice", "second comment")
    store.conn.execute("INSERT INTO kanban_comments(task_id, profile, author, author_kind, kind, body, created_at) "
                       "VALUES (?, 'default', 'alice', 'user', 'decision', 'Approved', 1.0)", (b["id"],))
    store.kanban_add_link("default", a["id"], d["id"])  # a depends on d
    store.kanban_add_run("default", a["id"], "Run by hand", "20261128_101500_ab12cd", 1764320000.0)
    return {k: v["id"] for k, v in zip("abcdef", (a, b, c, d, e, f))}


async def test_refuses_while_auto_decompose_is_on(store, kb):
    ids = seed(store)
    kb.set_unsafe(True)
    with pytest.raises(MigrationRefused):
        await migrate(store, kb.client)
    assert store.conn.execute("SELECT COUNT(*) AS n FROM kanban_tasks").fetchone()["n"] == len(ids)
    assert (await kb.client.call("board_counts", tenant="default"))["counts"]["triage"] == 0


async def test_refuses_when_the_gate_fails(store):
    from fake_kanban import FakeNativeKanban
    seed(store)
    f = FakeNativeKanban()
    f.gate = {"ok": False, "version": "0.20.0", "problems": ["x"]}
    with pytest.raises(MigrationRefused):
        await migrate(store, f)


async def test_dry_run_counts_and_changes_nothing(store, kb):
    seed(store)
    rep = await migrate(store, kb.client, dry_run=True)
    assert (rep["tasks"], rep["comments"], rep["links"], rep["runs"]) == (6, 3, 1, 1)
    assert rep["renamed"] == [] and (await kb.client.call("board_counts", tenant="default"))["counts"] == {
        "triage": 0, "todo": 0, "ready": 0, "running": 0, "blocked": 0, "done": 0}


async def test_migrates_everything_then_retires_the_tables(store, kb, client, pair_device, settings):
    ids = seed(store)
    rep = await migrate(store, kb.client, today="20261130")
    assert (rep["tasks"], rep["comments"], rep["links"], rep["runs"]) == (6, 3, 1, 1)
    assert rep["running_to_ready"] == 1 and rep["assignees_dropped"] == 1
    assert rep["renamed"] == [f"{t}_retired_20261130" for t in
                              ("kanban_tasks", "kanban_links", "kanban_runs", "kanban_comments")]
    # Never dropped: every old row is still there, under the retired name.
    assert store.conn.execute("SELECT COUNT(*) AS n FROM kanban_tasks_retired_20261130").fetchone()["n"] == 6
    assert store.conn.execute("SELECT 1 FROM sqlite_master WHERE name='kanban_tasks'").fetchone() is None
    # A fresh Store on the same file doesn't bring the old board back.
    s2 = Store(settings.db_path)
    assert s2.conn.execute("SELECT 1 FROM sqlite_master WHERE name='kanban_tasks'").fetchone() is None
    s2.close()

    token = await pair_device()
    get = lambda tid, tok=token: client.get(f"/kanban/tasks/{tid}", headers=auth(tok))  # noqa: E731
    a = (await get(ids["a"])).json()  # the old k_ id answers with the native task
    assert a["id"].startswith("t_") and a["title"] == SECRET and a["lane"] == "triage"
    assert (a["note"], a["note_kind"], a["workspace"], a["assignee"]) == ("keep me", "warn", "~/lab", "@ops")
    assert [c["body"] for c in a["comments"]] == ["first comment", "second comment"]
    assert [(x["type"], x["task"]["lane"]) for x in a["links"]] == [("depends_on", "done")]
    assert [(r["label"], r["log"]) for r in a["runs"]] == [("Run by hand", {"session_id": "20261128_101500_ab12cd"})]
    b = (await get(ids["b"])).json()
    assert b["lane"] == "blocked" and b["question"]["text"] == "Restart now?"
    assert [(c["kind"], c["body"]) for c in b["comments"]] == [("decision", "Approved")]
    assert (await get(ids["c"])).json()["lane"] == "ready"
    d = (await get(ids["d"])).json()
    assert d["lane"] == "done" and d["assignee"] is None and d["note_kind"] == "warn"
    assert (await get(ids["e"])).json()["lane"] == "todo"
    partner = await pair_device(user="partner", name="o")
    assert (await get(ids["f"], partner)).json()["title"] == "Partner's"
    assert (await get(ids["f"])).status_code == 404  # still isolated by profile

    # A second run: nothing to do, nothing duplicated.
    rep2 = await migrate(store, kb.client)
    assert (rep2["tasks"], rep2["comments"], rep2["renamed"]) == (0, 0, [])
    counts = (await kb.client.call("board_counts", tenant="default"))["counts"]
    assert sum(counts.values()) == 5


async def test_a_failed_run_resumes_without_duplicates(store, kb):
    seed(store)
    real_call = kb.client.call
    state = {"n": 0}

    async def flaky(op, **kw):
        if op == "link" and state["n"] == 0:
            state["n"] += 1
            raise NativeRefused("internal", "boom")
        return await real_call(op, **kw)

    kb.client.call = flaky
    with pytest.raises(NativeRefused):
        await migrate(store, kb.client)
    assert store.conn.execute("SELECT 1 FROM sqlite_master WHERE name='kanban_tasks'").fetchone() is not None
    rep = await migrate(store, kb.client, today="20261130")
    assert (rep["tasks"], rep["tasks_existing"], rep["comments"], rep["links"]) == (0, 6, 0, 1)
    counts = (await real_call("board_counts", tenant="default"))["counts"]
    assert sum(counts.values()) == 5 and len(rep["renamed"]) == 4


async def test_idempotency_key_dedupes_even_without_the_map(store, kb):
    """If the map write were lost after a native create, the native idempotency key still dedupes."""
    seed(store)
    await migrate(store, kb.client)
    r = await kb.client.call("create", tenant="default", title="again", lane="triage",
                             idempotency_key=f"bridge:{store.kanban_map_get('task', 'x') or 'nope'}")
    assert r["existed"] is False
    old = store.conn.execute("SELECT old_id FROM kanban_id_map WHERE kind='task' LIMIT 1").fetchone()["old_id"]
    r = await kb.client.call("create", tenant="default", title="dup", lane="triage", idempotency_key=f"bridge:{old}")
    assert r["existed"] is True


def test_cli_prints_counts_only(store, settings, capsys):
    from fake_kanban import FakeNativeKanban
    seed(store)
    f = FakeNativeKanban()
    assert cmd_kanban_migrate(argparse.Namespace(dry_run=False), store, settings, native=f) == 0
    out = capsys.readouterr()
    assert "copied 6 task(s)" in out.out and "retired (renamed, not dropped)" in out.out
    assert SECRET not in out.out + out.err and "comment" not in out.out.split("copied")[0]
    assert cmd_kanban_migrate(argparse.Namespace(dry_run=False), store, settings, native=f) == 0
    assert "nothing to retire" in capsys.readouterr().out
    f.safety["auto_decompose"] = True
    assert cmd_kanban_migrate(argparse.Namespace(dry_run=False), store, settings, native=f) == 2
