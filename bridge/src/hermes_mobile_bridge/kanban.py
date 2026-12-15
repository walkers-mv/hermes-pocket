"""KANBAN: request validation and response shapes (docs/design/kanban-api.md, v1 shapes).

Since v2 (docs/design/kanban-dispatcher.md v2.2-v2.3) the board is Hermes's NATIVE
Kanban: routes/kanban.py is an adapter that gets native facts from the sidecar
(native_kanban.py) and merges the bridge overlay (db.py kanban_overlay*) into the SAME
JSON shapes app 1.11.5 parses. `card()` / `detail()` below are that merge.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from typing import Any, Optional

from .db import KANBAN_LANES

BOARD = "default"
LANE_LABELS = {"triage": "Triage", "todo": "Todo", "ready": "Ready", "running": "Running",
               "blocked": "Blocked", "done": "Done"}
DEFAULT_LANE = "running"
# heartbeat is reserved for a future dispatcher; the phone can't write it.
CLIENT_NOTE_KINDS = ("info", "warn")
LINK_TYPES = ("depends_on", "blocks")
ASSIGNEE_RE = re.compile(r"^@[a-z0-9][a-z0-9_-]{0,31}$")
# Native ids are t_ + 8 hex (kanban_db._new_task_id); k_ + 12 hex are pre-v2 bridge ids,
# resolved through the migration map.
TASK_ID_RE = re.compile(r"^(?:t_[0-9a-f]{4,32}|k_[0-9a-f]{12})$")
LEGACY_ID_RE = re.compile(r"^k_[0-9a-f]{12}$")
CURSOR_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?):(t_[0-9a-f]{4,32})$")
APP_CREATOR = "hermes-mobile:"  # native created_by prefix for tasks made through the app
DISPATCH_ASSIGNEE = "kd"  # the control-plane lane (design v2.4); never a Hermes profile
LOOP_NOTE = "Blocked again: sent to Triage by Hermes's loop breaker"
LIMITS = {"title": 200, "note": 500, "workspace": 200, "question": 1000, "body": 4000, "label": 200}
COMMENTS_IN_DETAIL = 200


class Invalid(ValueError):
    """A 400 invalid_request; the message names the field, never its value."""


def _text(body: dict, key: str, *, required: bool = False, nullable: bool = True) -> Optional[str]:
    v = body.get(key)
    if v is None:
        if required or (not nullable and key in body):
            raise Invalid(f"{key} is required")
        return None
    if not isinstance(v, str):
        raise Invalid(f"{key} must be a string")
    v = v.strip()
    if not v:
        if required or not nullable:
            raise Invalid(f"{key} must not be empty")
        return None
    if len(v) > LIMITS[key]:
        raise Invalid(f"{key} must be at most {LIMITS[key]} characters")
    return v


def _only(body: dict, allowed: tuple[str, ...]) -> None:
    extra = sorted(set(body) - set(allowed))
    if extra:
        raise Invalid(f"unknown field(s): {', '.join(k[:40] for k in extra[:5])}")


def lane(value: Any) -> str:
    if value not in KANBAN_LANES:
        raise Invalid("lane must be one of " + ", ".join(KANBAN_LANES))
    return value


def task_fields(body: dict, *, create: bool) -> dict:
    """The editable fields present in `body`, validated (None = clear)."""
    out: dict = {}
    if create or "title" in body:
        out["title"] = _text(body, "title", required=True)
    for key in ("note", "workspace"):
        if key in body:
            out[key] = _text(body, key)
    if "note_kind" in body:
        nk = body["note_kind"]
        if nk is not None and nk not in CLIENT_NOTE_KINDS:
            raise Invalid("note_kind must be info or warn")
        out["note_kind"] = nk
    if "assignee" in body:
        a = body["assignee"]
        if a is not None and (not isinstance(a, str) or not ASSIGNEE_RE.match(a)):
            raise Invalid("assignee must be a handle like @ops, or null")
        out["assignee"] = a
    return out


def create_body(body: dict) -> tuple[dict, str, str]:
    _only(body, ("title", "lane", "note", "note_kind", "assignee", "workspace", "board"))
    fields = task_fields(body, create=True)
    if fields.get("note") is not None and fields.get("note_kind") is None:
        fields["note_kind"] = "info"
    return fields, lane(body.get("lane", "triage")), body.get("board", BOARD)


def patch_body(body: dict, current: Any) -> dict:
    _only(body, ("title", "note", "note_kind", "assignee", "workspace", "dispatch_hold"))
    fields = task_fields(body, create=False)
    if "dispatch_hold" in body:
        if not isinstance(body["dispatch_hold"], bool):
            raise Invalid("dispatch_hold must be true or false")
        fields["dispatch_hold"] = body["dispatch_hold"]
    note = fields["note"] if "note" in fields else current["note"]
    kind = fields["note_kind"] if "note_kind" in fields else current["note_kind"]
    if note is None and "note" in fields:
        fields["note_kind"] = None  # no note, no kind
    elif note is not None and kind is None:
        fields["note_kind"] = "info"
    return fields


def move_body(body: dict) -> tuple[str, Optional[str]]:
    _only(body, ("lane", "question"))
    target = lane(body.get("lane"))
    q = _text(body, "question", nullable=True)
    if q is not None and target != "blocked":
        raise Invalid("question is only allowed when moving to blocked")
    return target, q


def link_body(body: dict) -> tuple[str, str]:
    _only(body, ("type", "task_id"))
    if body.get("type") not in LINK_TYPES:
        raise Invalid("type must be depends_on or blocks")
    other = body.get("task_id")
    if not isinstance(other, str) or not TASK_ID_RE.match(other):
        raise Invalid("task_id must be a task id")
    return body["type"], other


def run_body(body: dict) -> tuple[str, Optional[str]]:
    _only(body, ("label", "session_id"))
    label = _text(body, "label", required=True)
    sid = body.get("session_id")
    if sid is not None and not isinstance(sid, str):
        raise Invalid("session_id must be a string")
    return label, sid or None


def comment_body(body: dict) -> str:
    _only(body, ("body",))
    return _text(body, "body", required=True)


def limit_param(raw: Optional[str], default: int, maximum: int) -> int:
    if raw in (None, ""):
        return default
    if not re.fullmatch(r"[0-9]{1,6}", raw) or int(raw) < 1:
        raise Invalid(f"limit must be 1..{maximum}")
    return min(int(raw), maximum)


def lane_cursor(raw: Optional[str]) -> Optional[tuple[float, str]]:
    if raw in (None, ""):
        return None
    m = CURSOR_RE.match(raw)
    if not m:
        raise Invalid("before must be a cursor from next")
    return float(m.group(1)), m.group(2)


def make_cursor(row: Any) -> str:
    return f"{row['moved_at']!r}:{row['id']}"


# ------------------------------------------------------------------ shapes
def task_out(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"], "board": row["board"], "lane": row["lane"], "title": row["title"],
        "note": row["note"], "note_kind": row["note_kind"], "assignee": row["assignee"],
        "workspace": row["workspace"], "created_at": row["created_at"], "updated_at": row["updated_at"],
        "moved_at": row["moved_at"], "blocked_at": row["blocked_at"],
        "needs_you": row["lane"] == "blocked" and row["question"] is not None,
    }


def comment_out(row: sqlite3.Row) -> dict:
    return {"id": row["id"], "author": row["author"], "author_kind": row["author_kind"], "kind": row["kind"],
            "body": row["body"], "created_at": row["created_at"]}


def run_out(row: sqlite3.Row) -> dict:
    return {"id": row["id"], "label": row["label"], "created_at": row["created_at"],
            "started_at": row["started_at"],
            "log": {"session_id": row["session_id"]} if row["session_id"] else None}


def detail_out(row: sqlite3.Row, links: list, runs: list, comments: list, truncated: bool) -> dict:
    out = task_out(row)
    out["question"] = ({"text": row["question"], "asked_at": row["question_at"]}
                       if out["needs_you"] else None)
    out["links"] = [{"type": r["type"], "task": {"id": r["id"], "title": r["title"], "lane": r["lane"]}}
                    for r in links]
    out["runs"] = [run_out(r) for r in runs]
    out["comments"] = [comment_out(r) for r in comments]
    out["comments_truncated"] = truncated
    return out


def board_out(counts: dict) -> dict:
    return {
        "board": {"id": BOARD, "name": BOARD},
        "default_lane": DEFAULT_LANE,
        "lanes": [{"id": ln, "label": LANE_LABELS[ln], "count": counts[ln]} for ln in KANBAN_LANES],
        "blocked": {"count": counts["blocked"], "needs_you": counts["needs_you"],
                    "alert": counts["blocked"] > 0},
    }


# ------------------------------------------------------------------ native -> v1
def note_for(f: dict, ov: Any) -> tuple[Optional[str], Optional[str]]:
    """The card's note: the phone's overlay note, except where Hermes has something the
    user must see (the loop breaker; a dispatched task's heartbeat). With no overlay note,
    native states with no v1 lane of their own say so, and tasks made outside the app
    say who made them (N5: the board shows every native task, labelled by creator)."""
    note = ov["note"] if ov is not None else None
    kind = ov["note_kind"] if ov is not None else None
    if f.get("loop_broken"):
        return LOOP_NOTE, "warn"
    if f.get("heartbeat_note") and f.get("status") == "running":
        return f["heartbeat_note"][:500], "heartbeat"
    warning = ov["dispatch_warning"] if ov is not None else None
    if warning and f.get("assignee") == DISPATCH_ASSIGNEE:
        return warning[:500], "warn"
    if note is not None:
        return note, kind or "info"
    status = f.get("status")
    if status == "review":
        return "In review", "info"
    creator = f.get("created_by") or ""
    if creator.startswith(APP_CREATOR):
        # An app task in `scheduled` is just parked in Todo (D38). Factual only: it will
        # not move by itself.
        if status == "scheduled" and f.get("deps") and not f.get("deps_open"):
            return "Dependencies done", "info"
        return None, None
    if status == "scheduled":
        return "Scheduled", "info"
    return f"Created by {creator[:64] or 'Hermes'}", "info"


def card(f: dict, ov: Any) -> dict:
    """One native task (sidecar facts) + its overlay row -> the v1 Task shape."""
    note, kind = note_for(f, ov)
    workspace = ov["workspace"] if ov is not None and ov["workspace"] else None
    if workspace is None and f.get("workspace_kind") in ("dir", "worktree") and f.get("workspace_path"):
        workspace = f["workspace_path"][:200]
    updated = float(f["updated_at"])
    if ov is not None and ov["updated_at"]:
        updated = max(updated, float(ov["updated_at"]))
    lane_ = f["lane"]
    return {
        "id": f["id"], "board": BOARD, "lane": lane_, "title": f["title"],
        "note": note, "note_kind": kind,
        "assignee": f"@{f['assignee']}" if f.get("assignee") else None,
        "workspace": workspace, "created_at": float(f["created_at"]), "updated_at": updated,
        "moved_at": float(f["moved_at"]),
        "blocked_at": float(f["blocked_at"]) if lane_ == "blocked" and f.get("blocked_at") is not None else None,
        "needs_you": lane_ == "blocked" and f.get("question") is not None,
    }


def native_run_out(r: dict) -> dict:
    return {"id": r["id"], "label": f"Run {r['n']} · {r['outcome'] or 'running'}",
            "created_at": r["started_at"] or 0.0, "started_at": r["started_at"], "log": None}


def overlay_run_out(r: Any, offset: int) -> dict:
    return {"id": r["id"] + offset, "label": r["label"], "created_at": r["created_at"],
            "started_at": r["started_at"],
            "log": {"session_id": r["session_id"]} if r["session_id"] else None}


def native_comment_out(c: dict, kinds: dict) -> dict:
    k = kinds.get(c["id"])
    return {"id": c["id"], "author": c["author"], "author_kind": k["author_kind"] if k is not None else "user",
            "kind": k["kind"] if k is not None else "comment", "body": c["body"], "created_at": c["created_at"]}


def detail(d: dict, ov: Any, overlay_runs: list, kinds: dict, offset: int) -> dict:
    """The sidecar's get_detail + overlay -> the v1 Task detail shape."""
    f = d["task"]
    out = card(f, ov)
    q = f.get("question")
    out["question"] = {"text": q["text"], "asked_at": q["asked_at"]} if out["needs_you"] and q else None
    out["links"] = d["links"]
    runs = [native_run_out(r) for r in d["runs"]] + [overlay_run_out(r, offset) for r in overlay_runs]
    runs.sort(key=lambda r: (r["created_at"], r["id"]), reverse=True)
    out["runs"] = runs
    out["comments"] = [native_comment_out(c, kinds) for c in d["comments"]]
    out["comments_truncated"] = bool(d["comments_truncated"])
    return out


# ------------------------------------------------------------------ R5 dispatch approval
def content_hash(d: dict, ov: Any, overlay_runs: list, kinds: dict) -> str:
    """R5: a hash of everything a dispatched lane is briefed with (`kd show` prints the task
    detail as BOARD DATA), minus what only the system writes. An admin's dispatch approval
    records it; the picker dispatches only while it still matches.

    In: title, assignee, the overlay note and workspace (the repo is resolved from it), the
    native workspace, links (other task's id and title; not its lane, which moves as
    dependencies finish), user-added runs (label, session), and the ids of every comment not
    written by the dispatcher itself (agent comments are excluded: they are the dispatcher's
    own claim/attempt notes). Out: lanes, moves, heartbeats, native runs, warnings, holds."""
    f = d["task"]
    doc = {
        "title": f.get("title"), "assignee": f.get("assignee"),
        "note": ov["note"] if ov is not None else None,
        "workspace": ov["workspace"] if ov is not None else None,
        "workspace_kind": f.get("workspace_kind"), "workspace_path": f.get("workspace_path"),
        "links": sorted([ln["type"], ln["task"]["id"], ln["task"]["title"]] for ln in d.get("links", [])),
        "runs": sorted([r["id"], r["label"], r["session_id"]] for r in overlay_runs),
        "comments": sorted(c["id"] for c in d.get("comments", [])
                           if (kinds.get(c["id"]) is None or kinds[c["id"]]["author_kind"] != "agent")),
    }
    return hashlib.sha256(json.dumps(doc, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def task_content_hash(store: Any, profile: str, d: dict) -> str:
    """content_hash() of a sidecar get_detail `d` with the bridge's own overlay rows."""
    tid = d["task"]["id"]
    return content_hash(d, store.kanban_overlay([tid]).get(tid), store.kanban_overlay_runs(profile, tid),
                        store.kanban_comment_kinds([c["id"] for c in d.get("comments", [])]))


NOT_APPROVED = "Not approved for dispatch by an admin; an admin must move it to Ready here"
CHANGED_SINCE_APPROVAL = "Changed after an admin approved it; an admin must move it to Ready again"


def approval_problem(store: Any, profile: str, d: dict) -> Optional[str]:
    """R5: None if an admin's dispatch approval covers this task exactly as it is now (the
    approver is still an admin and the content hash matches), else the warning to show."""
    tid = d["task"]["id"]
    ov = store.kanban_overlay([tid]).get(tid)
    if ov is None or ov["approved_by"] is None or not ov["approved_hash"]:
        return NOT_APPROVED
    if ov["approved_by"] not in store.admin_user_ids():
        return NOT_APPROVED
    if ov["approved_hash"] != task_content_hash(store, profile, d):
        return CHANGED_SINCE_APPROVAL
    return None
