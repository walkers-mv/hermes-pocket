"""Kanban sidecar: the bridge's only door into Hermes's native Kanban (design v2.3).

Run by the bridge as a long-lived child, with HERMES'S OWN interpreter:

    ~/.local/share/uv/tools/hermes-agent/bin/python -I kanban_sidecar.py

`-I` keeps this file's directory off sys.path (it can't import the bridge package by
accident) while Hermes's site-packages still import. It is ONE self-contained file on
purpose: nothing from hermes_mobile_bridge, nothing but stdlib + hermes_cli.

Protocol: JSON lines. stdin `{"id", "op", "args"}` -> stdout `{"id", "ok", "result"}` or
`{"id", "ok": false, "error": {"code", "message"}}`. The ops are a FIXED ALLOWLIST (OPS
below); there is no generic SQL op. Every write goes through a kanban_db verb or, where
the dashboard plugin itself does a direct status write, a copy of that write inside
kanban_db.write_txn. Reads are plain SELECTs on kanban_db.connect()'s connection
(Hermes's own pragmas and migrations, never a raw sqlite3.connect of ours).

Version gate: the first thing the process does is check hermes-agent == 0.19.x and that
every function, constant and column used here exists. On a mismatch EVERY op except
schema_check answers `schema_mismatch`: fail closed, never guess.

Paths: whatever kanban_db resolves (HERMES_KANBAN_DB / HERMES_KANBAN_HOME / HERMES_HOME /
HOME, kanban_db.py L370-611). The bridge passes its environment through; tests point all
of them at a temp dir (tests/test_kanban_sidecar.py proves nothing resolves under the
real ~/.hermes).

Logging: NOTHING. stdout and stderr are swapped for /dev/null before Hermes is imported,
so neither our code nor a Hermes logger can put a title, note, question or comment into
journald. Error messages are fixed strings; exceptions are reported by type name only.
"""

from __future__ import annotations

import json
import os
import sys
import time

# ---------------------------------------------------------------- stdio first
_PROTO_OUT = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
_PROTO_IN = os.fdopen(os.dup(0), "r", encoding="utf-8")
_NULL = open(os.devnull, "w")
sys.stdout = _NULL
sys.stderr = _NULL
os.dup2(_NULL.fileno(), 1)
os.dup2(_NULL.fileno(), 2)

import logging  # noqa: E402

logging.disable(logging.CRITICAL)

EXPECTED_VERSION_PREFIX = "0.19."
LANES = ("triage", "todo", "ready", "running", "blocked", "done")
# Native status -> v1 lane (design v2.2). `archived` is never listed.
LANE_OF = {"triage": "triage", "todo": "todo", "scheduled": "todo", "ready": "ready",
           "running": "running", "review": "running", "blocked": "blocked", "done": "done"}
STATUSES_OF = {lane: tuple(s for s, ln in LANE_OF.items() if ln == lane) for lane in LANES}
# Event kinds that change a task's status: moved_at is the latest one (design v2.2).
MOVE_KINDS = ("created", "claimed", "blocked", "block_loop_detected", "dependency_wait", "unblocked",
              "promoted", "promoted_manual", "reclaimed", "completed", "status", "archived", "scheduled",
              "specified", "stale", "timed_out", "gave_up", "crashed", "spawn_failed", "claim_rejected")
NEEDED_FUNCS = ("connect", "write_txn", "get_task", "create_task", "claim_task", "heartbeat_claim",
                "heartbeat_worker", "complete_task", "block_task", "unblock_task", "archive_task",
                "link_tasks", "unlink_tasks", "add_comment", "assign_task", "recompute_ready", "schedule_task",
                "_append_event", "_end_run", "kanban_db_path")
NEEDED_STATUSES = {"triage", "todo", "scheduled", "ready", "running", "blocked", "review", "done", "archived"}
NEEDED_BLOCK_KINDS = {"dependency", "needs_input", "capability", "transient"}
NEEDED_COLUMNS = {
    "tasks": {"id", "title", "assignee", "status", "created_by", "created_at", "workspace_kind",
              "workspace_path", "claim_lock", "claim_expires", "tenant", "idempotency_key",
              "current_run_id", "block_kind", "block_recurrences", "worker_pid", "last_heartbeat_at"},
    "task_links": {"parent_id", "child_id"},
    "task_comments": {"id", "task_id", "author", "body", "created_at"},
    "task_events": {"id", "task_id", "run_id", "kind", "payload", "created_at"},
    "task_runs": {"id", "task_id", "profile", "status", "claim_lock", "started_at", "ended_at", "outcome"},
}
# THE one switch for the Todo mapping (design v2.2a, D38: the owner 29 Nov, "keep it parked").
# False (D38, the default) = every phone Todo is native `scheduled`, open dependencies or
#         not, and an app-managed task never sits in native `todo` after any adapter op
#         (_park_app_todos), so nothing but an explicit move (or Approve) takes it to Ready;
# True  = a phone Todo with an open dependency is native `todo`, which recompute_ready
#         promotes to Ready by itself once every parent is done (the interim mapping).
# A parentless native `todo` would bounce to Ready within one dispatcher tick either way
# (kanban_db.recompute_ready L3393: all() over zero parents is True).
DEPENDENT_TODO_AUTOPROMOTE = False
APP_CREATOR = "hermes-mobile:"  # native created_by of tasks made through the app
COMMENT_MAX = 4000
TITLE_MAX = 200
QUESTION_MAX = 1000


class Refused(Exception):
    """An expected refusal: (code, fixed message). Never carries user text."""

    def __init__(self, code: str, message: str):
        super().__init__(code)
        self.code, self.message = code, message


# ---------------------------------------------------------------- gate
_K = None          # hermes_cli.kanban_db, once imported
_CONN = None
_GATE: dict = {"ok": False, "version": None, "problems": ["not checked"]}


def _check() -> dict:
    global _K
    problems: list[str] = []
    version = None
    try:
        from importlib import metadata
        version = metadata.version("hermes-agent")
    except Exception:
        problems.append("hermes-agent version unknown")
    if version is not None and not version.startswith(EXPECTED_VERSION_PREFIX):
        problems.append("hermes-agent version not 0.19.x")
    try:
        from hermes_cli import kanban_db as k
        from hermes_cli import profiles as _p  # noqa: F401
        _K = k
    except Exception as exc:
        return {"ok": False, "version": version, "problems": problems + [f"import failed: {type(exc).__name__}"]}
    for name in NEEDED_FUNCS:
        if not callable(getattr(k, name, None)):
            problems.append(f"missing function {name}")
    if not callable(getattr(_p, "profile_exists", None)):
        problems.append("missing function profile_exists")
    if set(getattr(k, "VALID_STATUSES", ())) != NEEDED_STATUSES:
        problems.append("status set changed")
    if not NEEDED_BLOCK_KINDS <= set(getattr(k, "VALID_BLOCK_KINDS", ())):
        problems.append("block kinds changed")
    if not isinstance(getattr(k, "BLOCK_RECURRENCE_LIMIT", None), int):
        problems.append("missing BLOCK_RECURRENCE_LIMIT")
    if not problems:
        try:
            conn = _conn()
            for table, cols in NEEDED_COLUMNS.items():
                have = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
                for c in sorted(cols - have):
                    problems.append(f"missing column {table}.{c}")
        except Exception as exc:
            problems.append(f"connect failed: {type(exc).__name__}")
    return {"ok": not problems, "version": version, "problems": problems}


def _conn():
    """This request's connection. ONE PER OP, closed after it (handle()): kanban_db's
    post-commit _check_file_length_invariant (L2236-2243) leaves a `PRAGMA database_list`
    statement unfinished, which pins a WAL read snapshot, so a long-lived connection
    never sees another process's writes (the gateway dispatcher's reclaims and
    promotions). connect() is cheap after the first open (init cached per process)."""
    global _CONN
    if _CONN is None:
        _CONN = _K.connect()
    return _CONN


def _close_conn() -> None:
    global _CONN
    c, _CONN = _CONN, None
    if c is not None:
        try:
            c.close()
        except Exception:
            pass


# ---------------------------------------------------------------- helpers
def _now() -> int:
    return int(time.time())


def _tenant_sql(alias: str = "t") -> str:
    return f"(({alias}.tenant IS NULL OR {alias}.tenant = 'default') AND ? = 'default' OR {alias}.tenant = ?)"


def _tenant_args(tenant: str) -> tuple:
    return (tenant, tenant)


def _row(conn, tenant: str, task_id: str):
    """The task row, or Refused(task_not_found): outside the tenant and archived alike."""
    if not isinstance(task_id, str):
        raise Refused("task_not_found", "no such task")
    r = conn.execute(f"SELECT * FROM tasks t WHERE t.id = ? AND t.status != 'archived' AND {_tenant_sql()}",
                     (task_id, *_tenant_args(tenant))).fetchone()
    if r is None:
        raise Refused("task_not_found", "no such task")
    return r


def _payload(raw):
    if not raw:
        return {}
    try:
        v = json.loads(raw)
    except ValueError:
        return {}
    return v if isinstance(v, dict) else {}


def _open_parents(conn, task_id: str) -> bool:
    return conn.execute("SELECT 1 FROM task_links l JOIN tasks p ON p.id = l.parent_id "
                        "WHERE l.child_id = ? AND p.status != 'done' LIMIT 1", (task_id,)).fetchone() is not None


_MOVED_SQL = ("(SELECT MAX(e.created_at) FROM task_events e WHERE e.task_id = t.id AND e.kind IN ("
              + ",".join(f"'{k}'" for k in MOVE_KINDS) + ") AND NOT (e.kind = 'blocked' AND e.payload LIKE "
              "'%\"replaced\": true%'))")


def _facts(conn, r) -> dict:
    """Everything the adapter shows for one task, derived from the native rows."""
    tid, status = r["id"], r["status"]
    created = float(r["created_at"])
    ev = conn.execute("SELECT MAX(created_at) AS u FROM task_events WHERE task_id = ?", (tid,)).fetchone()
    updated = float(ev["u"]) if ev and ev["u"] is not None else created
    moves = conn.execute(
        "SELECT id, kind, payload, created_at FROM task_events WHERE task_id = ? AND kind IN ("
        + ",".join("?" * len(MOVE_KINDS)) + ") ORDER BY id DESC LIMIT 50", (tid, *MOVE_KINDS)).fetchall()
    real = [m for m in moves if not (m["kind"] == "blocked" and _payload(m["payload"]).get("replaced"))]
    moved = float(real[0]["created_at"]) if real else created
    blocked_at = question = None
    if status == "blocked":
        # The block that put it here: the latest real move must be a `blocked` event.
        if real and real[0]["kind"] == "blocked":
            blocked_at = float(real[0]["created_at"])
            # The question: the latest blocked event's reason (a replacement included),
            # but never one older than the block itself.
            last = next((m for m in moves if m["kind"] == "blocked"), None)
            reason = _payload(last["payload"]).get("reason") if last else None
            if isinstance(reason, str) and reason.strip():
                question = {"text": reason, "asked_at": float(last["created_at"])}
        else:
            blocked_at = moved
    deps = conn.execute("SELECT COUNT(*) AS n, SUM(p.status != 'done') AS open FROM task_links l "
                        "JOIN tasks p ON p.id = l.parent_id WHERE l.child_id = ?", (tid,)).fetchone()
    hb = None
    if r["assignee"] == "kd":
        h = conn.execute("SELECT payload FROM task_events WHERE task_id = ? AND kind = 'heartbeat' "
                         "AND payload IS NOT NULL ORDER BY id DESC LIMIT 1", (tid,)).fetchone()
        note = _payload(h["payload"]).get("note") if h else None
        hb = note if isinstance(note, str) and note.strip() else None
    return {
        "id": tid, "lane": LANE_OF.get(status, "triage"), "status": status, "title": r["title"],
        "assignee": r["assignee"], "created_by": r["created_by"], "tenant": r["tenant"],
        "workspace_kind": r["workspace_kind"], "workspace_path": r["workspace_path"],
        "created_at": created, "updated_at": max(updated, moved), "moved_at": moved,
        "blocked_at": blocked_at, "question": question, "heartbeat_note": hb,
        "loop_broken": status == "triage" and bool(real) and real[0]["kind"] == "block_loop_detected",
        "block_kind": r["block_kind"], "claim_lock": r["claim_lock"],
        "deps": int(deps["n"] or 0), "deps_open": int(deps["open"] or 0),
        # The id of the latest real move event: the adapter records it when the owner moves a
        # task to Ready, so any later native transition (a shell unblock, a reclaim, a
        # claim_task demotion) makes the record stale and the task ineligible (P1b).
        "move_seq": int(real[0]["id"]) if real else 0,
        "move_kind": real[0]["kind"] if real else None,
    }


def _safety() -> dict:
    """The two P0 keys (design v2.5), parsed from config.yaml; only these keys leave."""
    out = {"auto_decompose": True, "max_spawn": None, "dispatch_in_gateway": True, "readable": False}
    try:
        import yaml
        from hermes_constants import get_hermes_home
        path = get_hermes_home() / "config.yaml"
        with open(path, encoding="utf-8") as fh:
            cfg = yaml.safe_load(fh) or {}
        k = cfg.get("kanban") if isinstance(cfg, dict) else None
        k = k if isinstance(k, dict) else {}
        out["auto_decompose"] = bool(k.get("auto_decompose", True))  # Hermes's own default
        ms = k.get("max_spawn")
        out["max_spawn"] = ms if isinstance(ms, int) and not isinstance(ms, bool) else None
        out["dispatch_in_gateway"] = bool(k.get("dispatch_in_gateway", True))
        out["readable"] = True
    except Exception:
        pass  # unreadable config: auto_decompose stays True, so writes are refused (fail safe)
    return out


def _require_safe() -> None:
    if _safety()["auto_decompose"]:
        raise Refused("native_kanban_unsafe", "kanban.auto_decompose is on")


def _profile_exists(name: str) -> bool:
    from hermes_cli.profiles import profile_exists
    try:
        return bool(profile_exists(name))
    except Exception:
        return True  # can't tell: treat as a profile (refuse), never as safe


def _assignee(raw):
    """v1 handle (already stripped of @ by the bridge) -> native assignee, refusing profiles."""
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw:
        raise Refused("invalid_request", "bad assignee")
    if _profile_exists(raw):
        raise Refused("assignee_is_profile", "that assignee is a Hermes profile")
    return raw


def _direct_status(conn, task_id: str, new_status: str, *, check_parents: bool = True) -> bool:
    """The dashboard plugin's _set_status_direct (plugins/kanban/dashboard/plugin_api.py
    L979-1078), copied so a free move maps to native the same way the dashboard does."""
    k = _K
    with k.write_txn(conn):
        prev = conn.execute("SELECT status, current_run_id FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if prev is None:
            return False
        if new_status == "ready" and check_parents:
            ps = conn.execute("SELECT t.status FROM tasks t JOIN task_links l ON l.parent_id = t.id "
                              "WHERE l.child_id = ?", (task_id,)).fetchall()
            if ps and not all(p["status"] == "done" for p in ps):
                return False
        was_running = prev["status"] == "running"
        reopening = prev["status"] in {"done", "archived"} and new_status not in {"done", "archived"}
        cur = conn.execute(
            "UPDATE tasks SET status = ?, "
            "  claim_lock = CASE WHEN ? = 'running' THEN claim_lock ELSE NULL END, "
            "  claim_expires = CASE WHEN ? = 'running' THEN claim_expires ELSE NULL END, "
            "  worker_pid = CASE WHEN ? = 'running' THEN worker_pid ELSE NULL END "
            "WHERE id = ?", (new_status, new_status, new_status, new_status, task_id))
        if cur.rowcount != 1:
            return False
        run_id = None
        if was_running and new_status != "running" and prev["current_run_id"]:
            run_id = k._end_run(conn, task_id, outcome="reclaimed", status="reclaimed",
                                summary=f"status changed to {new_status} (hermes-mobile)")
        conn.execute("INSERT INTO task_events (task_id, run_id, kind, payload, created_at) "
                     "VALUES (?, ?, 'status', ?, ?)",
                     (task_id, run_id, json.dumps({"status": new_status}), _now()))
        if reopening:
            for row in conn.execute("SELECT child_id FROM task_links WHERE parent_id = ? ORDER BY child_id",
                                    (task_id,)).fetchall():
                d = conn.execute("UPDATE tasks SET status = 'todo' WHERE id = ? AND status = 'ready'",
                                 (row["child_id"],))
                if d.rowcount == 1:
                    conn.execute("INSERT INTO task_events (task_id, kind, payload, created_at) "
                                 "VALUES (?, 'status', ?, ?)",
                                 (row["child_id"], json.dumps({"status": "todo", "reason": "parent_reopened",
                                                               "parent": task_id}), _now()))
    if new_status in {"done", "ready"}:
        k.recompute_ready(conn)
    return True


def _park_app_todos(conn, ids) -> None:
    """D38: an app-managed task found in native `todo` (a link demoted it, a parent was
    reopened, Approve landed it behind an open parent) is parked in `scheduled`, so
    recompute_ready can never move it to Ready on its own. Hermes's own tasks keep
    native behaviour."""
    if DEPENDENT_TODO_AUTOPROMOTE:
        return
    for tid in ids:
        r = conn.execute("SELECT status, created_by FROM tasks WHERE id = ?", (tid,)).fetchone()
        if r is not None and r["status"] == "todo" and (r["created_by"] or "").startswith(APP_CREATOR):
            _K.schedule_task(conn, tid)


def _children(conn, tid: str) -> list:
    return [r["child_id"] for r in conn.execute("SELECT child_id FROM task_links WHERE parent_id = ?", (tid,))]


def _text(v, maximum: int, field: str):
    if not isinstance(v, str) or not v.strip() or len(v.strip()) > maximum:
        raise Refused("invalid_request", f"bad {field}")
    return v.strip()


# ---------------------------------------------------------------- ops: reads
def op_schema_check(a: dict) -> dict:
    return dict(_GATE)


def op_safety(a: dict) -> dict:
    s = _safety()
    return {"auto_decompose": s["auto_decompose"], "max_spawn": s["max_spawn"],
            "dispatch_in_gateway": s["dispatch_in_gateway"], "readable": s["readable"]}


def op_profile_exists(a: dict) -> dict:
    return {"exists": _profile_exists(str(a.get("name") or ""))}


def op_board_counts(a: dict) -> dict:
    conn, tenant = _conn(), a["tenant"]
    counts = {ln: 0 for ln in LANES}
    for r in conn.execute(f"SELECT t.status, COUNT(*) AS n FROM tasks t WHERE {_tenant_sql()} GROUP BY t.status",
                          _tenant_args(tenant)):
        ln = LANE_OF.get(r["status"])
        if ln:
            counts[ln] += r["n"]
    needs = 0
    for r in conn.execute(f"SELECT * FROM tasks t WHERE t.status = 'blocked' AND {_tenant_sql()}",
                          _tenant_args(tenant)):
        if _facts(conn, r)["question"] is not None:
            needs += 1
    return {"counts": counts, "needs_you": needs}


def op_list_lane(a: dict) -> dict:
    conn, tenant, lane = _conn(), a["tenant"], a["lane"]
    if lane not in LANES:
        raise Refused("invalid_lane", "unknown lane")
    limit = max(1, min(int(a.get("limit") or 50), 201))
    sts = STATUSES_OF[lane]
    sql = (f"SELECT t.*, COALESCE({_MOVED_SQL}, t.created_at) AS moved FROM tasks t "
           f"WHERE t.status IN ({','.join('?' * len(sts))}) AND {_tenant_sql()}")
    args: list = [*sts, *_tenant_args(tenant)]
    before = a.get("before")
    if before:
        sql += " AND (moved < ? OR (moved = ? AND t.id < ?))"
        args += [float(before[0]), float(before[0]), str(before[1])]
    sql += " ORDER BY moved DESC, t.id DESC LIMIT ?"
    rows = conn.execute(sql, (*args, limit)).fetchall()
    return {"items": [_facts(conn, r) for r in rows]}


def op_get_detail(a: dict) -> dict:
    conn, tenant = _conn(), a["tenant"]
    r = _row(conn, tenant, a["id"])
    tid = r["id"]
    facts = _facts(conn, r)
    links = []
    for typ, sql in (("depends_on", "SELECT l.parent_id AS other FROM task_links l WHERE l.child_id = ?"),
                     ("blocks", "SELECT l.child_id AS other FROM task_links l WHERE l.parent_id = ?")):
        found = []
        for lr in conn.execute(sql, (tid,)).fetchall():
            o = conn.execute(f"SELECT t.id, t.title, t.status FROM tasks t WHERE t.id = ? "
                             f"AND t.status != 'archived' AND {_tenant_sql()}",
                             (lr["other"], *_tenant_args(tenant))).fetchone()
            if o is None:
                continue
            parent, child = (o["id"], tid) if typ == "depends_on" else (tid, o["id"])
            ev = conn.execute("SELECT MAX(id) AS i FROM task_events WHERE task_id = ? AND kind = 'linked' "
                              "AND payload LIKE ?", (child, f'%"parent": "{parent}"%')).fetchone()
            found.append(((ev["i"] or 0), o["id"], {"type": typ, "task": {
                "id": o["id"], "title": o["title"], "lane": LANE_OF.get(o["status"], "triage")}}))
        found.sort(key=lambda x: (x[0], x[1]), reverse=True)
        links += [f[2] for f in found]
    runs = []
    rows = conn.execute("SELECT id, status, outcome, started_at, ended_at FROM task_runs WHERE task_id = ? "
                        "ORDER BY id ASC", (tid,)).fetchall()
    for n, rr in enumerate(rows, 1):
        runs.append({"id": rr["id"], "n": n, "outcome": rr["outcome"] or rr["status"],
                     "started_at": float(rr["started_at"]) if rr["started_at"] is not None else None,
                     "ended_at": float(rr["ended_at"]) if rr["ended_at"] is not None else None})
    runs.reverse()
    climit = int(a.get("comments_limit") or 200)
    cs = conn.execute("SELECT id, author, body, created_at FROM task_comments WHERE task_id = ? "
                      "ORDER BY id DESC LIMIT ?", (tid, climit + 1)).fetchall()
    truncated = len(cs) > climit
    cs = list(reversed(cs[:climit]))
    return {"task": facts, "links": links, "runs": runs,
            "comments": [_comment(c) for c in cs], "comments_truncated": truncated}


def _comment(c) -> dict:
    return {"id": c["id"], "author": c["author"], "body": c["body"], "created_at": float(c["created_at"])}


def op_comments(a: dict) -> dict:
    conn = _conn()
    r = _row(conn, a["tenant"], a["id"])
    limit = max(1, min(int(a.get("limit") or 50), 200))
    sql, args = "SELECT id, author, body, created_at FROM task_comments WHERE task_id = ?", [r["id"]]
    if a.get("before") is not None:
        sql += " AND id < ?"
        args.append(int(a["before"]))
    rows = conn.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit + 1)).fetchall()
    more = len(rows) > limit
    rows = list(reversed(rows[:limit]))
    return {"items": [_comment(c) for c in rows], "more": more}


# ---------------------------------------------------------------- ops: writes
def op_create(a: dict) -> dict:
    _require_safe()
    conn, k = _conn(), _K
    title = _text(a.get("title"), TITLE_MAX, "title")
    lane = a.get("lane", "triage")
    if lane not in LANES:
        raise Refused("invalid_lane", "unknown lane")
    if lane == "running":
        raise Refused("running_is_dispatcher_only", "only the dispatcher moves a task to Running")
    assignee = _assignee(a.get("assignee"))
    key = a.get("idempotency_key")
    key = key if isinstance(key, str) and key else None
    if key:  # a re-run (migration): the task exists already, leave it where it is now
        old = conn.execute("SELECT id FROM tasks WHERE idempotency_key = ? AND status != 'archived' "
                           "ORDER BY created_at DESC LIMIT 1", (key,)).fetchone()
        if old is not None:
            return {"id": old["id"], "existed": True}
    tid = k.create_task(conn, title=title, assignee=assignee, created_by=str(a.get("created_by") or "hermes-mobile"),
                        tenant=a["tenant"], triage=(lane == "triage"), idempotency_key=key)
    if lane not in ("triage", "ready"):
        _move(conn, a["tenant"], tid, lane, None)
    return {"id": tid, "existed": False}


def op_edit(a: dict) -> dict:
    _require_safe()
    conn, k = _conn(), _K
    r = _row(conn, a["tenant"], a["id"])
    if "title" in a:
        title = _text(a["title"], TITLE_MAX, "title")
        with k.write_txn(conn):
            conn.execute("UPDATE tasks SET title = ? WHERE id = ?", (title, r["id"]))
            conn.execute("INSERT INTO task_events (task_id, kind, payload, created_at) VALUES (?, 'edited', NULL, ?)",
                         (r["id"], _now()))
    if "assignee" in a:
        assignee = _assignee(a["assignee"])
        try:
            ok = k.assign_task(conn, r["id"], assignee)
        except RuntimeError:
            raise Refused("task_running", "a running task can't be reassigned") from None
        if not ok:
            raise Refused("task_not_found", "no such task")
    return {"id": r["id"]}


def _move(conn, tenant: str, tid: str, lane: str, question) -> None:
    k = _K
    r = _row(conn, tenant, tid)
    status = r["status"]
    current = LANE_OF.get(status)
    kind = "needs_input" if question else None
    if lane == current:
        if lane == "blocked" and question:
            with k.write_txn(conn):  # replace the pending question; not a move (moved_at unchanged)
                k._append_event(conn, tid, "blocked", {"reason": question, "kind": "needs_input",
                                                       "replaced": True})
        return
    if lane == "running":
        raise Refused("running_is_dispatcher_only", "only the dispatcher moves a task to Running")
    if lane == "ready":
        if _open_parents(conn, tid):
            raise Refused("dependency_open", "a task it depends on isn't done")
        ok = k.unblock_task(conn, tid) if status in ("blocked", "scheduled") else _direct_status(conn, tid, "ready")
    elif lane == "triage":
        ok = _direct_status(conn, tid, "triage")
    elif lane == "todo":
        # Native `todo` means "waiting on a parent": recompute_ready (every dispatcher
        # tick) promotes a parentless todo to ready within a minute. So a phone Todo with
        # no open dependency parks the task in `scheduled` (schedule_task: never promoted,
        # never dispatched); with an open dependency it is native todo, which promotes
        # itself when the parents finish. Both show in the Todo lane.
        if DEPENDENT_TODO_AUTOPROMOTE and _open_parents(conn, tid):
            ok = _direct_status(conn, tid, "todo")
        else:
            if status not in ("todo", "ready", "running", "blocked"):
                _direct_status(conn, tid, "todo")  # schedule_task only leaves these
            ok = k.schedule_task(conn, tid)
    elif lane == "blocked":
        if status not in ("running", "ready"):
            # block_task only leaves running/ready: hop through ready first. A ready task
            # with an open parent can't be claimed (claim_task re-checks), so the hop is safe.
            _direct_status(conn, tid, "ready", check_parents=False)
        ok = k.block_task(conn, tid, reason=question, kind=kind)
    elif lane == "done":
        if status not in ("running", "ready", "blocked"):
            _direct_status(conn, tid, "ready", check_parents=False)
        ok = k.complete_task(conn, tid)  # no summary: a summary would synthesize a run row
    else:
        raise Refused("invalid_lane", "unknown lane")
    if not ok:
        raise Refused("transition_refused", "Hermes refused that move")


def op_move(a: dict) -> dict:
    _require_safe()
    lane = a.get("lane")
    q = a.get("question")
    if q is not None:
        q = _text(q, QUESTION_MAX, "question")
    conn = _conn()
    _move(conn, a["tenant"], a["id"], lane, q)
    _park_app_todos(conn, [a["id"], *_children(conn, a["id"])])  # a reopened parent demotes children
    return {"id": a["id"]}


def op_resolve(a: dict) -> dict:
    _require_safe()
    conn, k = _conn(), _K
    r = _row(conn, a["tenant"], a["id"])
    choice = a.get("choice")
    if choice not in ("approve", "deny"):
        raise Refused("invalid_request", "bad choice")
    if r["status"] != "blocked" or _facts(conn, r)["question"] is None:
        raise Refused("no_pending_question", "this task is not waiting on an answer")
    ok = k.unblock_task(conn, r["id"]) if choice == "approve" else _direct_status(conn, r["id"], "triage")
    if not ok:
        raise Refused("transition_refused", "Hermes refused that move")
    _park_app_todos(conn, [r["id"]])
    cid = k.add_comment(conn, r["id"], _text(a.get("author"), 64, "author"),
                        "Approved" if choice == "approve" else "Denied")
    return {"id": r["id"], "comment_id": cid}


def op_archive(a: dict) -> dict:
    conn, k = _conn(), _K
    r = _row(conn, a["tenant"], a["id"])
    if not k.archive_task(conn, r["id"]):
        raise Refused("task_not_found", "no such task")
    return {"id": r["id"]}


def op_link(a: dict) -> dict:
    _require_safe()
    conn, k = _conn(), _K
    child = _row(conn, a["tenant"], a["child"])
    try:
        parent = _row(conn, a["tenant"], a["parent"])
    except Refused:
        raise Refused("link_target_not_found", "no such task") from None
    if parent["id"] == child["id"]:
        raise Refused("invalid_request", "a task can't link to itself")
    exists = conn.execute("SELECT 1 FROM task_links WHERE parent_id = ? AND child_id = ?",
                          (parent["id"], child["id"])).fetchone()
    if exists:
        return {"created": False}
    try:
        k.link_tasks(conn, parent["id"], child["id"])
    except ValueError:
        raise Refused("link_cycle", "that link would make a cycle") from None
    _park_app_todos(conn, [child["id"]])  # link_tasks demotes a ready child to todo
    return {"created": True}


def op_unlink(a: dict) -> dict:
    conn, k = _conn(), _K
    child = _row(conn, a["tenant"], a["child"])
    try:
        parent = _row(conn, a["tenant"], a["parent"])
    except Refused:
        raise Refused("task_not_found", "no such link") from None
    if not k.unlink_tasks(conn, parent["id"], child["id"]):
        raise Refused("task_not_found", "no such link")
    _park_app_todos(conn, [child["id"]])
    return {"removed": True}


def op_comment(a: dict) -> dict:
    conn, k = _conn(), _K
    r = _row(conn, a["tenant"], a["id"])
    cid = k.add_comment(conn, r["id"], _text(a.get("author"), 64, "author"),
                        _text(a.get("body"), COMMENT_MAX, "body"))
    c = conn.execute("SELECT id, author, body, created_at FROM task_comments WHERE id = ?", (cid,)).fetchone()
    return _comment(c)


# ---------------------------------------------------------------- ops: dispatch (P1b)
DISPATCH_ASSIGNEE = "kd"
LOCK_PREFIX = "kd:"


def _locked_row(conn, tenant: str, tid: str, lock):
    r = _row(conn, tenant, tid)
    if not isinstance(lock, str) or not lock.startswith(LOCK_PREFIX):
        raise Refused("invalid_request", "bad lock")
    if r["status"] != "running" or r["claim_lock"] != lock:
        raise Refused("lock_lost", "the claim is gone")
    return r


def op_candidates(a: dict) -> dict:
    """Ready, unclaimed `kd` tasks in the tenant, oldest move first (design v1 3.4 step 6).
    The bridge decides eligibility from its own overlay; this is only the native side."""
    conn = _conn()
    rows = conn.execute(
        f"SELECT t.*, COALESCE({_MOVED_SQL}, t.created_at) AS moved FROM tasks t WHERE t.status = 'ready' "
        f"AND t.assignee = ? AND t.claim_lock IS NULL AND {_tenant_sql()} ORDER BY moved ASC, t.id ASC LIMIT 50",
        (DISPATCH_ASSIGNEE, *_tenant_args(a["tenant"]))).fetchall()
    return {"items": [_facts(conn, r) for r in rows]}


def op_claim(a: dict) -> dict:
    s = _safety()
    if s["auto_decompose"] or s["max_spawn"] != 0:
        raise Refused("native_kanban_unsafe", "kanban config would let Hermes start work on its own")
    if _profile_exists(DISPATCH_ASSIGNEE):
        raise Refused("assignee_is_profile", "a Hermes profile named kd exists")
    conn, k = _conn(), _K
    r = _row(conn, a["tenant"], a["id"])
    lock = a.get("lock")
    if not isinstance(lock, str) or not lock.startswith(LOCK_PREFIX):
        raise Refused("invalid_request", "bad lock")
    if r["assignee"] != DISPATCH_ASSIGNEE:
        raise Refused("not_dispatchable", "not assigned to kd")
    t = k.claim_task(conn, r["id"], ttl_seconds=int(a.get("ttl") or 900), claimer=lock)
    if t is None:
        return {"claimed": False}
    run = conn.execute("SELECT current_run_id FROM tasks WHERE id = ?", (r["id"],)).fetchone()
    return {"claimed": True, "run_id": run["current_run_id"]}


def op_heartbeat(a: dict) -> dict:
    conn, k = _conn(), _K
    try:
        r = _locked_row(conn, a["tenant"], a["id"], a.get("lock"))
    except Refused as e:
        if e.code == "lock_lost":
            return {"held": False}
        raise
    held = k.heartbeat_claim(conn, r["id"], ttl_seconds=int(a.get("ttl") or 900), claimer=a["lock"])
    note = a.get("note")
    if held:
        k.heartbeat_worker(conn, r["id"], note=_text(note, 500, "note") if note is not None else None)
    return {"held": bool(held)}


def op_block(a: dict) -> dict:
    """A gate, a question or the failure limit (design v2.4 steps 4-5). With a lock, only
    the lease's own claim can block; without one (the failure limit), only a Ready task."""
    conn, k = _conn(), _K
    kind = a.get("kind")
    if kind not in ("capability", "needs_input", "transient"):
        raise Refused("invalid_request", "bad block kind")
    reason = _text(a.get("reason"), QUESTION_MAX, "reason")
    if a.get("lock") is not None:
        r = _locked_row(conn, a["tenant"], a["id"], a["lock"])
    else:
        r = _row(conn, a["tenant"], a["id"])
        if r["status"] != "ready":
            raise Refused("transition_refused", "Hermes refused that move")
    if not k.block_task(conn, r["id"], reason=reason, kind=kind):
        raise Refused("transition_refused", "Hermes refused that move")
    return {"lane": LANE_OF.get(_row(conn, a["tenant"], r["id"])["status"])}


def op_complete(a: dict) -> dict:
    conn, k = _conn(), _K
    r = _locked_row(conn, a["tenant"], a["id"], a.get("lock"))
    md = a.get("metadata") if isinstance(a.get("metadata"), dict) else None
    ok = k.complete_task(conn, r["id"], result=_text(a.get("summary"), COMMENT_MAX, "summary"),
                         summary=_text(a.get("summary"), COMMENT_MAX, "summary"), metadata=md)
    if not ok:
        raise Refused("transition_refused", "Hermes refused that move")
    return {"lane": "done"}


def op_release(a: dict) -> dict:
    """End the lease's claim: back to Ready (a failed attempt) or Triage (stopped). The
    dashboard's direct write closes the native run as `reclaimed`."""
    conn = _conn()
    r = _locked_row(conn, a["tenant"], a["id"], a.get("lock"))
    to = a.get("to")
    if to not in ("ready", "triage"):
        raise Refused("invalid_request", "bad target")
    if not _direct_status(conn, r["id"], to):
        _direct_status(conn, r["id"], "triage")  # an open parent appeared meanwhile: send to a human
    return {"lane": LANE_OF.get(_row(conn, a["tenant"], r["id"])["status"])}


def op_run_events(a: dict) -> dict:
    """A native run's timeline: its heartbeat notes (design v2.4 step 3)."""
    conn = _conn()
    r = _row(conn, a["tenant"], a["id"])
    rows = conn.execute("SELECT id, kind, payload, created_at FROM task_events WHERE task_id = ? AND run_id = ? "
                        "ORDER BY id", (r["id"], int(a["run_id"]))).fetchall()
    out = []
    for e in rows:
        note = _payload(e["payload"]).get("note") if e["kind"] == "heartbeat" else None
        if e["kind"] == "heartbeat" and not note:
            continue
        out.append({"id": e["id"], "kind": e["kind"], "text": note, "created_at": float(e["created_at"])})
    return {"items": out}


OPS = {
    "schema_check": op_schema_check, "safety": op_safety, "profile_exists": op_profile_exists,
    "board_counts": op_board_counts, "list_lane": op_list_lane, "get_detail": op_get_detail,
    "comments": op_comments, "create": op_create, "edit": op_edit, "move": op_move,
    "resolve": op_resolve, "archive": op_archive, "link": op_link, "unlink": op_unlink,
    "comment": op_comment,
    "candidates": op_candidates, "claim": op_claim, "heartbeat": op_heartbeat, "block": op_block,
    "complete": op_complete, "release": op_release, "run_events": op_run_events,
}
UNGATED = {"schema_check"}


def handle(req) -> dict:
    rid = req.get("id") if isinstance(req, dict) else None
    try:
        if not isinstance(req, dict) or not isinstance(req.get("op"), str):
            raise Refused("invalid_request", "bad request")
        op = OPS.get(req["op"])
        if op is None:
            raise Refused("unknown_op", "no such op")
        if req["op"] not in UNGATED and not _GATE["ok"]:
            raise Refused("schema_mismatch", "native kanban schema check failed")
        args = req.get("args") or {}
        if not isinstance(args, dict):
            raise Refused("invalid_request", "bad args")
        if req["op"] not in ("schema_check", "safety", "profile_exists") and not isinstance(args.get("tenant"), str):
            raise Refused("invalid_request", "tenant is required")
        return {"id": rid, "ok": True, "result": op(args)}
    except Refused as r:
        return {"id": rid, "ok": False, "error": {"code": r.code, "message": r.message}}
    except Exception as exc:  # never the message: it could quote task text
        return {"id": rid, "ok": False, "error": {"code": "internal", "message": type(exc).__name__}}
    finally:
        _close_conn()


def main() -> int:
    global _GATE
    _GATE = _check()
    _close_conn()
    for line in _PROTO_IN:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            req = None
        _PROTO_OUT.write(json.dumps(handle(req), ensure_ascii=False) + "\n")
        _PROTO_OUT.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
