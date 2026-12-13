"""`hermes-mobile kanban migrate-native`: move the pre-v2 bridge board onto Hermes's native
Kanban (docs/design/kanban-dispatcher.md v2.3 "Retiring the bridge's kanban tables").

1. Refuses unless the sidecar's schema gate passes and kanban.auto_decompose is false.
2. Each legacy task -> a native task with idempotency_key "bridge:<k_id>" (a re-run finds
   it instead of duplicating), same lane, title, assignee and tenant (= profile); its note,
   note kind and free-text workspace go to the overlay; then its comments, links and
   hand-attached runs. Every copied row is recorded in kanban_id_map, so a re-run after a
   partial failure skips what is done, and a bookmarked k_ id resolves to the native task.
3. Only when every row is copied: renames kanban_{tasks,links,runs,comments} to
   kanban_*_retired_<YYYYMMDD>. NEVER drops anything. A second run finds no legacy
   tables and does nothing.

Differences the migration can't avoid: native timestamps are "now" (the native API has no
way to back-date), a Running task lands in Ready (Running is dispatcher-only), Todo lands
parked (D38), and an assignee that is a Hermes profile is dropped (refused natively, it
would start a worker) with a warn note saying so. Output is counts only: never titles,
notes, comments or labels.
"""

from __future__ import annotations

import time
from typing import Any, Optional

from .db import LEGACY_KANBAN_TABLES, Store
from .native_kanban import NativeRefused

APP_CREATOR = "hermes-mobile:"


class MigrationRefused(Exception):
    pass


def legacy_present(store: Store) -> bool:
    return store.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kanban_tasks'"
                              ).fetchone() is not None


async def migrate(store: Store, native: Any, *, dry_run: bool = False, today: Optional[str] = None) -> dict:
    report = {"tasks": 0, "tasks_existing": 0, "comments": 0, "links": 0, "runs": 0, "renamed": [],
              "assignees_dropped": 0, "running_to_ready": 0, "dry_run": dry_run}
    gate = await native.call("schema_check")
    if not gate.get("ok"):
        raise MigrationRefused("the native kanban schema check failed")
    if (await native.call("safety")).get("auto_decompose"):
        raise MigrationRefused("kanban.auto_decompose is on; turn it off first (design v2.5)")
    if not legacy_present(store):
        return report
    conn = store.conn
    users = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM users")}
    tasks = conn.execute("SELECT * FROM kanban_tasks ORDER BY created_at, id").fetchall()
    if dry_run:
        report["tasks"] = len(tasks)
        report["comments"] = conn.execute("SELECT COUNT(*) AS n FROM kanban_comments").fetchone()["n"]
        report["links"] = conn.execute("SELECT COUNT(*) AS n FROM kanban_links").fetchone()["n"]
        report["runs"] = conn.execute("SELECT COUNT(*) AS n FROM kanban_runs").fetchone()["n"]
        return report

    for t in tasks:
        kid, profile = t["id"], t["profile"]
        new = store.kanban_map_get("task", kid)
        if new is not None:
            report["tasks_existing"] += 1
            continue
        lane = t["lane"]
        notes: dict = {}
        if lane == "running":
            lane = "ready"
            report["running_to_ready"] += 1
        handle = t["assignee"]
        creator = APP_CREATOR + (users.get(t["created_by"]) or "migrated")
        args = dict(tenant=profile, title=t["title"], lane="ready" if lane == "blocked" else lane,
                    created_by=creator, idempotency_key=f"bridge:{kid}")
        try:
            res = await native.call("create", assignee=handle[1:] if handle else None, **args)
        except NativeRefused as exc:
            if exc.code != "assignee_is_profile":
                raise
            res = await native.call("create", assignee=None, **args)
            report["assignees_dropped"] += 1
            notes = {"note": f"Migrated: assignee {handle} is a Hermes profile, so it was dropped",
                     "note_kind": "warn"}
        new = res["id"]
        if res.get("existed"):
            report["tasks_existing"] += 1
        else:
            report["tasks"] += 1
            if t["lane"] == "blocked":
                await native.call("move", tenant=profile, id=new, lane="blocked", question=t["question"])
        over = {k: t[k] for k in ("note", "note_kind", "workspace") if t[k] is not None}
        if notes and over.get("note") is None:
            over.update(notes)
        if handle == "@kd":
            over.update(opted_in_by=None, opted_in_at=None)  # an opt-in is never migrated: re-opt in the app
        store.kanban_overlay_set(profile, new, over)
        store.kanban_map_set("task", kid, new, profile)

    for c in conn.execute("SELECT * FROM kanban_comments ORDER BY id").fetchall():
        if store.kanban_map_get("comment", str(c["id"])) is not None:
            continue
        tid = store.kanban_map_get("task", c["task_id"])
        r = await native.call("comment", tenant=c["profile"], id=tid, author=c["author"], body=c["body"])
        if c["author_kind"] != "user" or c["kind"] != "comment":
            store.kanban_comment_kind_set(r["id"], tid, c["author_kind"], c["kind"])
        store.kanban_map_set("comment", str(c["id"]), str(r["id"]), c["profile"])
        report["comments"] += 1

    for ln in conn.execute("SELECT * FROM kanban_links ORDER BY created_at").fetchall():
        key = f"{ln['task_id']}>{ln['depends_on_id']}"
        if store.kanban_map_get("link", key) is not None:
            continue
        child = store.kanban_map_get("task", ln["task_id"])
        parent = store.kanban_map_get("task", ln["depends_on_id"])
        await native.call("link", tenant=ln["profile"], parent=parent, child=child)
        store.kanban_map_set("link", key, f"{parent}>{child}", ln["profile"])
        report["links"] += 1

    for r in conn.execute("SELECT * FROM kanban_runs ORDER BY id").fetchall():
        if store.kanban_map_get("run", str(r["id"])) is not None:
            continue
        tid = store.kanban_map_get("task", r["task_id"])
        new_run = store.kanban_overlay_add_run(r["profile"], tid, r["label"], r["session_id"], r["started_at"])
        store.kanban_map_set("run", str(r["id"]), str(new_run), r["profile"])
        report["runs"] += 1

    suffix = today or time.strftime("%Y%m%d")
    for table in LEGACY_KANBAN_TABLES:
        target = f"{table}_retired_{suffix}"
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (target,)).fetchone():
            target = f"{target}_{int(time.time())}"
        conn.execute(f"ALTER TABLE {table} RENAME TO {target}")
        report["renamed"].append(target)
    return report
