"""SQLite store: users, devices (token hashes only), pair codes, run log (metadata only),
notifications (content, fetched by the app) and push tokens."""

from __future__ import annotations

import functools
import hashlib
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from typing import Optional

from . import reactions as rx

log = logging.getLogger("hermes_mobile_bridge")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    profile TEXT NOT NULL,
    -- F5: the owner/admin role (safety settings, dispatch, other users' devices).
    is_admin INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at REAL NOT NULL,
    last_seen_at REAL,
    revoked_at REAL
);
CREATE TABLE IF NOT EXISTS pair_codes (
    code_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    used_at REAL
);
-- One row per streamed turn. Metadata only: never message text or tool args.
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    device_id INTEGER NOT NULL REFERENCES devices(id),
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    run_id TEXT,
    started_at REAL NOT NULL,
    first_delta_ms REAL,
    ended_at REAL,
    last_seq INTEGER,
    event_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_run_id ON runs(run_id);
-- Validated card envelopes, so a signed /c/{token}/ URL can re-render one.
-- Same content as the stored Hermes message it came from; no extra exposure.
-- Notifications (M3). Content (title/body/data) lives ONLY here; the phone
-- fetches it over Tailscale after a content-free push ping (notify.py).
-- event_id is random (secrets.token_urlsafe), never the rowid, so it leaks
-- neither how many events exist nor any neighbour's id.
CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at REAL NOT NULL,
    read_at REAL,
    dismissed_at REAL,
    -- Optional idempotency key (e.g. "run:<run row>"): at most one row per key per user.
    dedupe_key TEXT,
    UNIQUE (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS notifications_user_created ON notifications(user_id, created_at);
-- One push token per device. Plaintext (it must be sent to FCM), never logged.
CREATE TABLE IF NOT EXISTS push_tokens (
    device_id INTEGER PRIMARY KEY REFERENCES devices(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    platform TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    device_name TEXT NOT NULL,
    updated_at REAL NOT NULL,
    -- UnifiedPush only, optional: the RFC 8291 subscriber keys (base64url). Stored
    -- for later payload encryption; today's pushes are plaintext {event_id, kind}.
    p256dh TEXT,
    auth TEXT
);
-- /model: a per-session model choice (an id from Hermes GET /v1/models), sent as
-- `model` on /v1/runs. Scoped by user and profile like everything else.
CREATE TABLE IF NOT EXISTS session_models (
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (user_id, profile, session_id)
);
-- /compress rotation: Hermes ended `old_id` and continues in `new_id`. The bridge
-- refuses writes to `old_id` (409 session_rotated) so nothing lands in the ended parent.
CREATE TABLE IF NOT EXISTS session_rotations (
    profile TEXT NOT NULL,
    old_id TEXT NOT NULL,
    new_id TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (profile, old_id)
);
-- W1-B: per-user app delivery for a cron job (off = no row). Bridge-only state.
CREATE TABLE IF NOT EXISTS job_delivery (
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    job_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (user_id, profile, job_id)
);
-- W1-B chat list: per-user pin/archive flags on Hermes sessions.
CREATE TABLE IF NOT EXISTS session_flags (
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    pinned_at REAL,
    archived_at REAL,
    PRIMARY KEY (user_id, profile, session_id)
);
-- W1-B cron poller state, per profile. `cron_seen`: cron sessions already
-- handled (ended); `cron_job_status`: last seen job last_status; a row in
-- `cron_poller` means the first (no-backfill) pass for that profile is done.
CREATE TABLE IF NOT EXISTS cron_poller (
    profile TEXT PRIMARY KEY,
    initialized_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS cron_seen (
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seen_at REAL NOT NULL,
    PRIMARY KEY (profile, session_id)
);
CREATE TABLE IF NOT EXISTS cron_job_status (
    profile TEXT NOT NULL,
    job_id TEXT NOT NULL,
    last_status TEXT,
    last_run_at TEXT,
    PRIMARY KEY (profile, job_id)
);
-- W2-B uploads: metadata only (the file is under the uploads dir). `name` is the
-- sanitized file name, shown to its owner only; never logged.
CREATE TABLE IF NOT EXISTS uploads (
    upload_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS uploads_owner ON uploads(user_id, profile);
-- W3-B: approvals asked on the bridge's runs and how they were answered, for the
-- "you approved <key> N times" suggestions. Pattern keys (Hermes's descriptions,
-- e.g. "recursive delete") only: never the command, never logged.
CREATE TABLE IF NOT EXISTS approval_history (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    approval_index INTEGER NOT NULL,
    keys TEXT NOT NULL,
    asked_at REAL NOT NULL,
    choice TEXT,
    answered_at REAL
);
CREATE INDEX IF NOT EXISTS approval_history_user ON approval_history(user_id, profile, asked_at);
-- W3-B temporary chats: purged (Hermes DELETE + uploads + these rows) on close or at expires_at.
CREATE TABLE IF NOT EXISTS temporary_sessions (
    profile TEXT NOT NULL,
    session_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    PRIMARY KEY (profile, session_id)
);
CREATE INDEX IF NOT EXISTS temporary_sessions_expiry ON temporary_sessions(expires_at);
-- W3b-B library: what this user pinned (kind artifact|upload, item = artifact id / upload id).
CREATE TABLE IF NOT EXISTS library_pins (
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    pinned_at REAL NOT NULL,
    PRIMARY KEY (user_id, profile, kind, item_id)
);
-- W3b-B library: the newest chat seen referencing an artifact (MEDIA:), for session_id.
CREATE TABLE IF NOT EXISTS artifact_sessions (
    profile TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seen_at REAL NOT NULL,
    PRIMARY KEY (profile, artifact_id)
);
-- SEAM (docs/design/artifact-actions-and-state.md §2): a small key/value store per
-- artifact, written by the page through its signed /a/<token>/state URL. `value` is
-- compact JSON. Profile comes from the token, never the request body.
CREATE TABLE IF NOT EXISTS artifact_state (
    profile TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (profile, artifact_id, key)
);
CREATE INDEX IF NOT EXISTS artifact_state_recent ON artifact_state(profile, updated_at);
-- WIKI1: app-side metadata for wiki files (order), keyed by (root, root-relative path),
-- so the app never writes it into files it doesn't own. Not per profile: a household
-- root's order is shared, and a personal root has one owner.
CREATE TABLE IF NOT EXISTS wiki_meta (
    root TEXT NOT NULL,
    path TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (root, path, key)
);
-- HARDEN R1: small bridge-wide state (e.g. the last Block-rules enforcement state,
-- so a push alert fires once per transition, across restarts too).
CREATE TABLE IF NOT EXISTS bridge_flags (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);
-- A1: app crash reports (stack + version, never content; scrubbed by the app and
-- again by crash.parse). Capped at crash.MAX_ROWS rows, oldest dropped.
CREATE TABLE IF NOT EXISTS crash_reports (
    id INTEGER PRIMARY KEY,
    device_id INTEGER NOT NULL REFERENCES devices(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    report_id TEXT,
    kind TEXT NOT NULL,
    thread TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL,
    version_code INTEGER,
    exception TEXT NOT NULL,
    message TEXT NOT NULL,
    stack TEXT NOT NULL,
    signature TEXT NOT NULL,
    occurred_at REAL NOT NULL,
    received_at REAL NOT NULL,
    UNIQUE (device_id, report_id)
);
CREATE INDEX IF NOT EXISTS crash_reports_user_occurred ON crash_reports(user_id, occurred_at);
-- SEND (P1-A): one row per client turn_id, so a re-sent message attaches to its
-- run instead of starting a second one. No message text: only a sha256 of it.
CREATE TABLE IF NOT EXISTS turns (
    user_id INTEGER NOT NULL REFERENCES users(id),
    profile TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    state TEXT NOT NULL,
    run_id TEXT,
    run_row INTEGER,
    message_hash TEXT,
    history_len INTEGER,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (user_id, profile, turn_id)
);
CREATE INDEX IF NOT EXISTS turns_created ON turns(created_at);
CREATE TABLE IF NOT EXISTS cards (
    id TEXT NOT NULL,
    profile TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (id, profile)
);
-- KANBAN v2 (native board, docs/design/kanban-dispatcher.md v2.2): what Hermes's
-- kanban.db has no column for, keyed by the native task id. Never a copy of a native field.
CREATE TABLE IF NOT EXISTS kanban_overlay (
    task_id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    note TEXT,
    note_kind TEXT,
    workspace TEXT,
    opted_in_by INTEGER REFERENCES users(id),
    opted_in_at REAL,
    -- The native move event id at the moment the owner moved the task to Ready (or approved
    -- it, or the dispatcher itself returned it after a failed attempt). The picker only
    -- claims a task whose latest native move IS that event (P1b item 1).
    ready_seq INTEGER,
    ready_by TEXT,
    dispatch_attempts INTEGER NOT NULL DEFAULT 0,
    dispatch_hold INTEGER NOT NULL DEFAULT 0,
    dispatch_warning TEXT,
    updated_at REAL NOT NULL
);
-- KANBAN dispatcher (P1b; design v1 3.2-3.8 as amended by v2). Service credentials are
-- never devices: hms_<scope>_..., sha256 only.
CREATE TABLE IF NOT EXISTS service_tokens (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL CHECK (scope IN ('picker','leader')),
    profile TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at REAL NOT NULL,
    last_used_at REAL,
    revoked_at REAL
);
-- One row per claim. The native claim lock is `lock` (kd:<id>); native expiry is the TTL.
CREATE TABLE IF NOT EXISTS kanban_leases (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    holder TEXT NOT NULL,
    status TEXT NOT NULL,
    lock TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    claim_key TEXT UNIQUE,
    claimed_at REAL NOT NULL,
    accepted_at REAL,
    last_alive_at REAL,
    last_progress_at REAL,
    alive_seq INTEGER NOT NULL DEFAULT 0,
    lane_turn INTEGER,
    native_run_id INTEGER,
    lane_name TEXT,
    branch TEXT,
    worktree TEXT,
    base_ref TEXT,
    repo TEXT,
    allowlist_sha TEXT,
    cancel_requested_at REAL,
    leader_gone_since REAL,
    ended_at REAL,
    end_reason TEXT
);
-- D32: one live lease, box-wide (holder is always kd-leader), enforced by the DB.
CREATE UNIQUE INDEX IF NOT EXISTS kanban_one_live_lease ON kanban_leases(holder)
    WHERE status IN ('offered','active');
CREATE INDEX IF NOT EXISTS kanban_leases_task ON kanban_leases(task_id, claimed_at);
CREATE TABLE IF NOT EXISTS kanban_gates (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    lease_id TEXT,
    profile TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('merge','push','deploy','restart','hermes_config','other',
                                       'retry','quiet','violation')),
    params TEXT NOT NULL,
    question TEXT NOT NULL,
    status TEXT NOT NULL,
    asked_at REAL NOT NULL,
    decided_at REAL,
    decided_by TEXT,
    executed_at REAL,
    result TEXT
);
CREATE INDEX IF NOT EXISTS kanban_gates_task ON kanban_gates(task_id, status);
-- Lease calls with a client_id (notes, gate, complete, release): a retry gets the same answer.
CREATE TABLE IF NOT EXISTS kanban_lease_calls (
    lease_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    op TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (lease_id, client_id)
);
-- author_kind / kind of a native task_comments row (absent = user / comment).
CREATE TABLE IF NOT EXISTS kanban_overlay_comments (
    comment_id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL,
    author_kind TEXT NOT NULL DEFAULT 'user',
    kind TEXT NOT NULL DEFAULT 'comment'
);
-- Runs attached by hand from the phone (v1 POST /runs); shown with id + RUN_ID_OFFSET.
CREATE TABLE IF NOT EXISTS kanban_overlay_runs (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    label TEXT NOT NULL,
    session_id TEXT,
    started_at REAL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS kanban_overlay_runs_task ON kanban_overlay_runs(task_id);
-- Migration map (hermes-mobile kanban migrate-native): bridge k_ ids -> native ids.
CREATE TABLE IF NOT EXISTS kanban_id_map (
    kind TEXT NOT NULL,
    old_id TEXT NOT NULL,
    new_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (kind, old_id)
);
-- RX (docs/plans/2026-12-07-reactions-and-reply.md): annotations keyed by Hermes ids,
-- never message text. One reaction per message per user; reported_at = the turn whose
-- reaction digest carried it was accepted upstream (never reported twice).
CREATE TABLE IF NOT EXISTS reactions (
    id INTEGER PRIMARY KEY,
    profile TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    session_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    reaction TEXT NOT NULL,
    created_at REAL NOT NULL,
    reported_at REAL,
    UNIQUE (profile, user_id, session_id, message_id)
);
-- RX: a sent turn that replied to an earlier message. message_id is the user message
-- Hermes stored for the turn, filled in when the run ends (NULL = never resolved).
CREATE TABLE IF NOT EXISTS replies (
    id INTEGER PRIMARY KEY,
    profile TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    message_id INTEGER,
    reply_to_id INTEGER NOT NULL,
    created_at REAL NOT NULL,
    UNIQUE (profile, user_id, session_id, turn_id)
);
"""

LEGACY_KANBAN_SCHEMA = """
-- KANBAN v1 (RETIRED by v2): the old bridge-owned board. Created only until
-- `hermes-mobile kanban migrate-native` renames it to kanban_*_retired_<date>; read only by
-- that migration. KANBAN v1: the board's own store (nothing upstream is task-shaped). Profile-scoped.
CREATE TABLE IF NOT EXISTS kanban_tasks (
    id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    board TEXT NOT NULL DEFAULT 'default',
    lane TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT,
    note_kind TEXT,
    assignee TEXT,
    workspace TEXT,
    question TEXT,
    question_at REAL,
    created_by INTEGER REFERENCES users(id),
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    moved_at REAL NOT NULL,
    blocked_at REAL
);
CREATE INDEX IF NOT EXISTS kanban_tasks_lane ON kanban_tasks(profile, board, lane, moved_at, id);
CREATE TABLE IF NOT EXISTS kanban_links (
    profile TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES kanban_tasks(id) ON DELETE CASCADE,
    depends_on_id TEXT NOT NULL REFERENCES kanban_tasks(id) ON DELETE CASCADE,
    created_at REAL NOT NULL,
    PRIMARY KEY (task_id, depends_on_id)
);
CREATE INDEX IF NOT EXISTS kanban_links_dep ON kanban_links(depends_on_id);
CREATE TABLE IF NOT EXISTS kanban_runs (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES kanban_tasks(id) ON DELETE CASCADE,
    profile TEXT NOT NULL,
    label TEXT NOT NULL,
    session_id TEXT,
    started_at REAL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS kanban_runs_task ON kanban_runs(task_id);
CREATE TABLE IF NOT EXISTS kanban_comments (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES kanban_tasks(id) ON DELETE CASCADE,
    profile TEXT NOT NULL,
    author TEXT NOT NULL,
    author_kind TEXT NOT NULL DEFAULT 'user',
    kind TEXT NOT NULL DEFAULT 'comment',
    body TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS kanban_comments_task ON kanban_comments(task_id, id);
-- Append-only: a comment row is never rewritten (task delete still cascades).
CREATE TRIGGER IF NOT EXISTS kanban_comments_append_only BEFORE UPDATE ON kanban_comments
BEGIN SELECT RAISE(ABORT, 'kanban comments are append-only'); END;
"""
LEGACY_KANBAN_TABLES = ("kanban_tasks", "kanban_links", "kanban_runs", "kanban_comments")
RUN_ID_OFFSET = 10**9

PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
# Unambiguous alphabet (no 0/O/1/I/L) for codes typed by hand.
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
CODE_LEN = 10
JOB_DELIVERY_MODES = ("off", "brief", "alert")
SESSION_FLAGS = ("pinned", "archived")
KANBAN_LANES = ("triage", "todo", "ready", "running", "blocked", "done")
KANBAN_TASK_FIELDS = ("title", "note", "note_kind", "assignee", "workspace")


def _under(prefix: str, path: str) -> bool:
    """`path` is `prefix` or below it (wiki paths, `/`-separated)."""
    return path == prefix or path.startswith(prefix + "/")


# R7: monitoring credentials (Store.create_monitor_token). The prefix lets principal()
# route a token to the right table and lets an operator tell one from a device token.
MONITOR_TOKEN_PREFIX = "hmon_"
MONITOR_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


def new_monitor_token() -> str:
    return MONITOR_TOKEN_PREFIX + secrets.token_urlsafe(32)


def hash_secret(secret: str) -> str:
    # Tokens and codes are high-entropy random values, so a plain SHA-256 is
    # sufficient (no password-style KDF needed).
    return hashlib.sha256(secret.encode()).hexdigest()


def normalize_code(code: str) -> str:
    return "".join(ch for ch in code.upper() if ch.isalnum())


def clean_device_name(name: object) -> str:
    """F14: a device name is shown in terminals and the app: printable characters only (no
    ESC or other control characters), whitespace runs collapsed, at most 64 characters."""
    text = name if isinstance(name, str) else str(name or "")
    text = "".join(c if c.isprintable() else " " for c in text)
    text = " ".join(text.split())[:64].strip()
    return text or "device"


@dataclass(frozen=True)
class Principal:
    device_id: int
    user_id: int
    user_name: str
    profile: str
    admin: bool = False  # F5: users.is_admin
    # R7: a read-only monitoring credential (monitor_tokens, hmon_...), not a device. It
    # belongs to no user (device_id = user_id = 0, user_name = ""), and principal() lets
    # it reach MONITOR_ROUTES only (403 monitor_scope everywhere else).
    monitor: bool = False


class _Result:
    """A statement's result, fully read while the lock was held.

    Quacks like the bits of sqlite3.Cursor the Store uses (fetchone, fetchall,
    iteration, rowcount, lastrowid), but holds no live cursor, so nothing can
    touch the connection after the lock is released.
    """

    __slots__ = ("_rows", "_pos", "rowcount", "lastrowid")

    def __init__(self, rows: list, rowcount: int, lastrowid: Optional[int]):
        self._rows, self._pos, self.rowcount, self.lastrowid = rows, 0, rowcount, lastrowid

    def fetchone(self):
        if self._pos >= len(self._rows):
            return None
        self._pos += 1
        return self._rows[self._pos - 1]

    def fetchall(self) -> list:
        rest, self._pos = self._rows[self._pos:], len(self._rows)
        return rest

    def __iter__(self):
        while (row := self.fetchone()) is not None:
            yield row


class GuardedConnection:
    """The only way to the SQLite connection (h1). Every call holds the lock.

    The Store is used from the event loop AND from FastAPI's threadpool (sync
    dependencies such as principal() -> authenticate()), and a sqlite3
    connection must not be used by two threads at once: unlocked, concurrent
    requests raised InterfaceError ("bad parameter or other API misuse") and
    turned valid tokens into 401s. This proxy makes that structural: there is
    no cursor() and no raw handle, and execute()/executescript() run under the
    lock and return materialised results. So any code path, including Store
    methods added later and ad-hoc `store.conn.execute(...)`, is serialised.
    """

    def __init__(self, path: str, lock: threading.RLock):
        self._lock = lock
        self._raw = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._raw.row_factory = sqlite3.Row

    def execute(self, sql: str, params=()) -> _Result:
        with self._lock:
            cur = self._raw.execute(sql, params)
            try:
                return _Result(cur.fetchall(), cur.rowcount, cur.lastrowid)
            finally:
                cur.close()

    def executescript(self, script: str) -> None:
        with self._lock:
            self._raw.executescript(script)

    @property
    def in_transaction(self) -> bool:
        with self._lock:
            return self._raw.in_transaction

    def close(self) -> None:
        with self._lock:
            self._raw.close()


def _locked(fn):
    @functools.wraps(fn)
    def wrapper(self, *args, **kwargs):
        with self._lock:
            return fn(self, *args, **kwargs)
    wrapper.__store_locked__ = True
    return wrapper


def _thread_safe(cls):
    """Also hold the lock for the whole of every Store method.

    GuardedConnection already serialises each statement. This keeps a method's
    statements together, so multi-statement methods (BEGIN IMMEDIATE ... COMMIT,
    read-then-write) are atomic within the process. It wraps every method in the
    class body when the class is created, so a method added later is covered
    without anyone remembering to take a lock. tests/test_db_concurrency.py
    checks that, and runs every public method under concurrency. Other
    processes (the CLI) are covered by SQLite's own file locking.
    """
    for name, fn in list(vars(cls).items()):
        if callable(fn) and not name.startswith("__"):
            setattr(cls, name, _locked(fn))
    return cls


@_thread_safe
class Store:
    def __init__(self, path: str):
        self.path = path
        if path != ":memory:" and not path.startswith("file:"):
            # A2: the default lives under ~/.local/share/hermes-mobile, which may not exist yet.
            parent = os.path.dirname(os.path.abspath(path))
            if not os.path.isdir(parent):
                os.makedirs(parent, mode=0o700, exist_ok=True)
        self._lock = threading.RLock()
        self.conn = GuardedConnection(path, self._lock)
        self.conn.execute("PRAGMA foreign_keys=ON")
        if path != ":memory:":
            self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        retired = self.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                                    "AND name LIKE 'kanban_tasks_retired_%'").fetchone()
        if retired is None:  # once migrated, the old board never comes back (empty)
            self.conn.executescript(LEGACY_KANBAN_SCHEMA)
        self._migrate()

    def _migrate(self) -> None:
        """Additive column migrations for DBs created by an older bridge."""
        # F5: the admin role. A DB from before it: the earliest-created user (lowest
        # id) is the owner, so they keep every power they had; everyone else loses the
        # admin-only ones.
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(users)")}
        if "is_admin" not in cols:
            self.conn.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
            self.conn.execute("UPDATE users SET is_admin=1 WHERE id=(SELECT MIN(id) FROM users)")
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(push_tokens)")}
        for col in ("p256dh", "auth"):
            if col not in cols:
                self.conn.execute(f"ALTER TABLE push_tokens ADD COLUMN {col} TEXT")
        # W1-B approval notifications: when they lapse, and when they were answered.
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(notifications)")}
        for col in ("expires_at", "resolved_at"):
            if col not in cols:
                self.conn.execute(f"ALTER TABLE notifications ADD COLUMN {col} REAL")
        # W2-B context meter: the run's prompt tokens (Hermes usage.input_tokens).
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(runs)")}
        if "input_tokens" not in cols:
            self.conn.execute("ALTER TABLE runs ADD COLUMN input_tokens INTEGER")
        # How many model API calls the run made (Hermes session api_call_count delta;
        # NULL = unknown). input_tokens is a sum over calls, so only 1 call is a context size.
        if "api_calls" not in cols:
            self.conn.execute("ALTER TABLE runs ADD COLUMN api_calls INTEGER")
        # R6 (retention): a rendered card remembers the chat it came from, so purging that
        # chat (forget_session) deletes it. Rows written before this have NULL and are
        # left as they are (never guess-deleted); re-reading their chat's history fills
        # the id in (put_card upserts it).
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(cards)")}
        if "session_id" not in cols:
            self.conn.execute("ALTER TABLE cards ADD COLUMN session_id TEXT")
        self.conn.execute("CREATE INDEX IF NOT EXISTS cards_session ON cards(profile, session_id)")

        # R5 (kanban dispatch authorization): what an admin approved for dispatch, exactly.
        # approved_hash = kanban.content_hash() of the task (everything the lane is briefed
        # with) when an admin opted it in / moved it to Ready / approved it; any later change
        # makes the record stale and the picker skips the task. A gate approval records the
        # same hash, so an edit after a merge approval voids that approval too.
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(kanban_overlay)")}
        for col, typ in (("approved_hash", "TEXT"), ("approved_by", "INTEGER"), ("approved_at", "REAL")):
            if col not in cols:
                self.conn.execute(f"ALTER TABLE kanban_overlay ADD COLUMN {col} {typ}")
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(kanban_gates)")}
        if "content_hash" not in cols:
            self.conn.execute("ALTER TABLE kanban_gates ADD COLUMN content_hash TEXT")
        # Devices revoked by an older bridge kept their push rows: drop them.
        self.conn.execute("DELETE FROM push_tokens WHERE device_id IN "
                          "(SELECT id FROM devices WHERE revoked_at IS NOT NULL)")
        # ---- R7 (opsauth): read-only monitoring credentials. Never devices: no user, no
        # profile; `hmon_` + random, sha256 only. Additive (a new table); older code ignores it.
        self.conn.execute(
            "CREATE TABLE IF NOT EXISTS monitor_tokens ("
            " id INTEGER PRIMARY KEY,"
            " name TEXT NOT NULL UNIQUE,"
            " token_hash TEXT NOT NULL UNIQUE,"
            " created_at REAL NOT NULL,"
            " rotated_at REAL,"
            " last_used_at REAL,"
            " revoked_at REAL)")
        # ---- end R7
        # ---- RD-B6 (redesign): per-run tool summary for GET /sessions/{id}/runs. Counts and
        # milliseconds only (never tool names or arguments). Additive; older code ignores them.
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(runs)")}
        for col in ("tool_count", "tool_ms"):
            if col not in cols:
                self.conn.execute(f"ALTER TABLE runs ADD COLUMN {col} INTEGER")
        self.conn.execute("CREATE INDEX IF NOT EXISTS runs_session ON runs(user_id, profile, session_id)")
        # ---- end RD-B6

    def close(self) -> None:
        self.conn.close()

    # users -----------------------------------------------------------------
    def get_or_create_user(self, name: str, profile: Optional[str] = None, *,
                           admin: bool = False) -> sqlite3.Row:
        """The user `name`, created if new. F5: the first user ever is the admin; `admin`
        makes a new user an admin, or promotes an existing one (the CLI is the owner)."""
        if not NAME_RE.match(name):
            raise ValueError(f"invalid user name: {name!r}")
        row = self.conn.execute("SELECT * FROM users WHERE name=?", (name,)).fetchone()
        if row is not None:
            if profile is not None and profile != row["profile"]:
                raise ValueError(
                    f"user {name!r} already maps to profile {row['profile']!r}; refusing to remap"
                )
            if admin and not row["is_admin"]:
                self.conn.execute("UPDATE users SET is_admin=1 WHERE id=?", (row["id"],))
                row = self.conn.execute("SELECT * FROM users WHERE id=?", (row["id"],)).fetchone()
            return row
        profile = profile or "default"
        if not PROFILE_RE.match(profile):
            raise ValueError(f"invalid profile: {profile!r}")
        first = self.conn.execute("SELECT 1 FROM users LIMIT 1").fetchone() is None
        self.conn.execute("INSERT INTO users(name, profile, is_admin) VALUES (?, ?, ?)",
                          (name, profile, 1 if (admin or first) else 0))
        return self.conn.execute("SELECT * FROM users WHERE name=?", (name,)).fetchone()

    def user_count(self) -> int:
        return self.conn.execute("SELECT COUNT(*) AS n FROM users").fetchone()["n"]

    def admin_user_ids(self) -> list[int]:
        return [r["id"] for r in self.conn.execute("SELECT id FROM users WHERE is_admin=1 ORDER BY id")]

    # pairing ---------------------------------------------------------------
    def create_pair_code(self, user_id: int, ttl_s: int, now: Optional[float] = None) -> str:
        now = time.time() if now is None else now
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LEN))
        self.conn.execute(
            "INSERT INTO pair_codes(code_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)",
            (hash_secret(code), user_id, now, now + ttl_s),
        )
        return code

    def redeem_pair_code(
        self, code: str, device_name: str, now: Optional[float] = None
    ) -> Optional[tuple[int, str, sqlite3.Row]]:
        """Atomically consume a code. Returns (device_id, token, user) or None."""
        now = time.time() if now is None else now
        code_hash = hash_secret(normalize_code(code))
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            cur = self.conn.execute(
                "UPDATE pair_codes SET used_at=? "
                "WHERE code_hash=? AND used_at IS NULL AND expires_at>?",
                (now, code_hash, now),
            )
            if cur.rowcount != 1:
                self.conn.execute("ROLLBACK")
                return None
            user_id = self.conn.execute(
                "SELECT user_id FROM pair_codes WHERE code_hash=?", (code_hash,)
            ).fetchone()["user_id"]
            token = secrets.token_urlsafe(32)
            cur = self.conn.execute(
                "INSERT INTO devices(user_id, token_hash, name, created_at) VALUES (?,?,?,?)",
                (user_id, hash_secret(token), device_name, now),
            )
            device_id = cur.lastrowid
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        user = self.conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        return device_id, token, user

    # devices ---------------------------------------------------------------
    def authenticate(self, token: str) -> Optional[Principal]:
        row = self.conn.execute(
            "SELECT d.id AS device_id, u.id AS user_id, u.name, u.profile, u.is_admin "
            "FROM devices d JOIN users u ON u.id=d.user_id "
            "WHERE d.token_hash=? AND d.revoked_at IS NULL",
            (hash_secret(token),),
        ).fetchone()
        if row is None:
            return None
        self.conn.execute(
            "UPDATE devices SET last_seen_at=? WHERE id=?", (time.time(), row["device_id"])
        )
        return Principal(row["device_id"], row["user_id"], row["name"], row["profile"], bool(row["is_admin"]))

    def active_device(self, device_id: int) -> Optional[Principal]:
        """Principal for a device that is still paired (used by signed artifact URLs)."""
        row = self.conn.execute(
            "SELECT d.id AS device_id, u.id AS user_id, u.name, u.profile, u.is_admin "
            "FROM devices d JOIN users u ON u.id=d.user_id "
            "WHERE d.id=? AND d.revoked_at IS NULL",
            (device_id,),
        ).fetchone()
        if row is None:
            return None
        return Principal(row["device_id"], row["user_id"], row["name"], row["profile"], bool(row["is_admin"]))

    def list_devices(self) -> list[sqlite3.Row]:
        return self.conn.execute(
            "SELECT d.id, d.name, u.name AS user, u.profile, u.is_admin, d.created_at, d.last_seen_at, "
            "d.revoked_at FROM devices d JOIN users u ON u.id=d.user_id ORDER BY d.id"
        ).fetchall()

    def revoke_device(self, device_id: int) -> bool:
        """Revoke a device and forget its push endpoint (a revoked phone is never pinged,
        and its endpoint URL, a capability, shouldn't linger in the DB)."""
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            cur = self.conn.execute(
                "UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
                (time.time(), device_id),
            )
            self.conn.execute("DELETE FROM push_tokens WHERE device_id=?", (device_id,))
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        return cur.rowcount == 1

    def user_devices(self, user_id: int) -> list[sqlite3.Row]:
        """This user's paired (not revoked) devices."""
        return self.conn.execute(
            "SELECT id, name, created_at, last_seen_at FROM devices "
            "WHERE user_id=? AND revoked_at IS NULL ORDER BY id", (user_id,)).fetchall()

    def device_owner(self, device_id: int) -> Optional[int]:
        """The user id of an active (not revoked) device, or None."""
        row = self.conn.execute("SELECT user_id FROM devices WHERE id=? AND revoked_at IS NULL",
                                (device_id,)).fetchone()
        return None if row is None else row["user_id"]

    def revoke_user_device(self, user_id: int, device_id: int) -> bool:
        """revoke_device, but only for a device of this user (unknown and foreign look the same)."""
        row = self.conn.execute("SELECT 1 FROM devices WHERE id=? AND user_id=? AND revoked_at IS NULL",
                                (device_id, user_id)).fetchone()
        return row is not None and self.revoke_device(device_id)

    # R7 monitoring credentials ----------------------------------------------
    def create_monitor_token(self, name: str, now: Optional[float] = None) -> tuple[int, str]:
        """A new read-only monitoring token: (id, token). The token is shown once."""
        if not MONITOR_NAME_RE.match(name):
            raise ValueError(f"invalid monitor token name: {name!r}")
        token = new_monitor_token()
        cur = self.conn.execute(
            "INSERT INTO monitor_tokens(name, token_hash, created_at) VALUES (?,?,?)",
            (name, hash_secret(token), time.time() if now is None else now))
        return int(cur.lastrowid), token

    def rotate_monitor_token(self, name: str, now: Optional[float] = None) -> Optional[str]:
        """A fresh secret for the active token `name` (the old one stops working), or None."""
        token = new_monitor_token()
        cur = self.conn.execute(
            "UPDATE monitor_tokens SET token_hash=?, rotated_at=? WHERE name=? AND revoked_at IS NULL",
            (hash_secret(token), time.time() if now is None else now, name))
        return token if cur.rowcount == 1 else None

    def revoke_monitor_token(self, name: str) -> bool:
        """Revoke the active token `name`. Its row stays (listed as revoked); the name is
        then free again: a revoked row is renamed out of the way."""
        row = self.conn.execute("SELECT id FROM monitor_tokens WHERE name=? AND revoked_at IS NULL",
                                (name,)).fetchone()
        if row is None:
            return False
        cur = self.conn.execute("UPDATE monitor_tokens SET revoked_at=?, name=? WHERE id=? AND revoked_at IS NULL",
                                (time.time(), f"{name}~revoked-{row['id']}", row["id"]))
        return cur.rowcount == 1

    def list_monitor_tokens(self) -> list[sqlite3.Row]:
        return self.conn.execute(
            "SELECT id, name, created_at, rotated_at, last_used_at, revoked_at FROM monitor_tokens "
            "ORDER BY id").fetchall()

    def authenticate_monitor(self, token: str) -> Optional[Principal]:
        """R7: a monitoring Principal for an active hmon_ token, else None."""
        if not token.startswith(MONITOR_TOKEN_PREFIX):
            return None
        row = self.conn.execute("SELECT id FROM monitor_tokens WHERE token_hash=? AND revoked_at IS NULL",
                                (hash_secret(token),)).fetchone()
        if row is None:
            return None
        self.conn.execute("UPDATE monitor_tokens SET last_used_at=? WHERE id=?", (time.time(), row["id"]))
        return Principal(0, 0, "", "default", False, monitor=True)

    def token_kind(self, token: str) -> str:
        """R7, for the CLI's check: 'monitor' / 'device' (full privilege) for an ACTIVE
        credential, 'revoked' for a known but revoked one, else 'unknown'. Never logs."""
        h = hash_secret(token)
        for table, kind in (("monitor_tokens", "monitor"), ("devices", "device")):
            row = self.conn.execute(f"SELECT revoked_at FROM {table} WHERE token_hash=?", (h,)).fetchone()
            if row is not None:
                return "revoked" if row["revoked_at"] else kind
        return "unknown"

    # cards -----------------------------------------------------------------
    def put_card(self, profile: str, card_id: str, card_json: str, session_id: Optional[str] = None) -> None:
        """R6: `session_id` is the chat the card came from (forget_session deletes it)."""
        self.conn.execute(
            "INSERT INTO cards(id, profile, json, created_at, session_id) VALUES (?,?,?,?,?) "
            "ON CONFLICT(id, profile) DO UPDATE SET json=excluded.json, "
            "session_id=COALESCE(excluded.session_id, cards.session_id)",
            (card_id, profile, card_json, time.time(), session_id),
        )

    def get_card(self, profile: str, card_id: str) -> Optional[str]:
        row = self.conn.execute("SELECT json FROM cards WHERE id=? AND profile=?",
                                (card_id, profile)).fetchone()
        return row["json"] if row else None

    # run log ---------------------------------------------------------------
    def start_run(self, p: Principal, session_id: str) -> int:
        cur = self.conn.execute(
            "INSERT INTO runs(user_id, device_id, profile, session_id, started_at, status) "
            "VALUES (?,?,?,?,?, 'running')",
            (p.user_id, p.device_id, p.profile, session_id, time.time()),
        )
        return cur.lastrowid

    def update_run(self, run_row: int, **fields) -> None:
        allowed = {"run_id", "first_delta_ms", "ended_at", "last_seq", "event_count", "status", "input_tokens", "api_calls",
                   "tool_count", "tool_ms"}
        assert set(fields) <= allowed, fields
        cols = ", ".join(f"{k}=?" for k in fields)
        self.conn.execute(f"UPDATE runs SET {cols} WHERE id=?", (*fields.values(), run_row))

    ORPHANABLE_RUN_STATUSES = ("running", "streaming")  # "streaming": pre-1.x rows (27 Nov)

    def close_orphaned_runs(self, now: Optional[float] = None) -> int:
        """RUNFIX boot reconcile: close runs rows left open by a bridge that died
        (SIGKILL, OOM, power) before produce()'s finally could write them.

        Safe only at app startup: run buffers live in memory, so no run survives a
        restart and every open row is an orphan. Never call it from the CLI or any
        path that can run beside a live bridge. Idempotent; closed rows untouched.
        ended_at is the reconcile time (when the bridge noticed), not the run's end;
        exclude status='orphaned' from duration stats. Returns rows closed.
        """
        marks = ",".join("?" for _ in self.ORPHANABLE_RUN_STATUSES)
        cur = self.conn.execute(
            f"UPDATE runs SET status='orphaned', ended_at=? WHERE ended_at IS NULL AND status IN ({marks})",
            (time.time() if now is None else now, *self.ORPHANABLE_RUN_STATUSES))
        return cur.rowcount

    def list_runs(self, p: Principal, session_id: str, limit: int) -> list[sqlite3.Row]:
        """RD-B6: this user's runs of one session (profile-scoped), newest first."""
        return self.conn.execute(
            "SELECT id, run_id, started_at, ended_at, status, tool_count FROM runs "
            "WHERE user_id=? AND profile=? AND session_id=? ORDER BY started_at DESC, id DESC LIMIT ?",
            (p.user_id, p.profile, session_id, limit)).fetchall()

    def get_run(self, run_row: int) -> sqlite3.Row:
        return self.conn.execute("SELECT * FROM runs WHERE id=?", (run_row,)).fetchone()

    # SEND (P1-A) turn ids ----------------------------------------------------
    TURN_FIELDS = frozenset({"state", "run_id", "run_row", "message_hash", "history_len", "session_id"})

    def get_turn(self, p: Principal, turn_id: str) -> Optional[sqlite3.Row]:
        """This user's turn row (profile-scoped), or None."""
        return self.conn.execute("SELECT * FROM turns WHERE user_id=? AND profile=? AND turn_id=?",
                                 (p.user_id, p.profile, turn_id)).fetchone()

    def begin_turn(self, p: Principal, turn_id: str, session_id: str, message_hash: str,
                   now: Optional[float] = None, retain_s: float = 7 * 86400) -> None:
        """Mark a turn 'starting' (new, or a retry of one that never reached Hermes)."""
        now = time.time() if now is None else now
        self.conn.execute("DELETE FROM turns WHERE created_at < ?", (now - retain_s,))
        self.conn.execute(
            "INSERT INTO turns(user_id, profile, turn_id, session_id, state, message_hash, created_at, updated_at) "
            "VALUES (?,?,?,?, 'starting', ?,?,?) ON CONFLICT(user_id, profile, turn_id) DO UPDATE SET "
            "state='starting', run_id=NULL, run_row=NULL, history_len=NULL, message_hash=excluded.message_hash, "
            "updated_at=excluded.updated_at",
            (p.user_id, p.profile, turn_id, session_id, message_hash, now, now))

    def update_turn(self, p: Principal, turn_id: str, now: Optional[float] = None, **fields) -> None:
        assert fields and set(fields) <= self.TURN_FIELDS, fields
        cols = ", ".join(f"{k}=?" for k in fields)
        self.conn.execute(f"UPDATE turns SET {cols}, updated_at=? WHERE user_id=? AND profile=? AND turn_id=?",
                          (*fields.values(), time.time() if now is None else now,
                           p.user_id, p.profile, turn_id))

    # RX reactions and replies -------------------------------------------------
    def toggle_reaction(self, p: Principal, session_id: str, message_id: int, reaction: str,
                        now: Optional[float] = None) -> str:
        """Same reaction again clears it ('cleared'); another one replaces it ('set').

        A replacement is new feedback: it is reported again (reported_at reset)."""
        now = time.time() if now is None else now
        key = (p.profile, p.user_id, session_id, message_id)
        row = self.conn.execute("SELECT reaction FROM reactions WHERE profile=? AND user_id=? AND session_id=? "
                                "AND message_id=?", key).fetchone()
        if row is not None and row["reaction"] == reaction:
            self.conn.execute("DELETE FROM reactions WHERE profile=? AND user_id=? AND session_id=? "
                              "AND message_id=?", key)
            return "cleared"
        self.conn.execute(
            "INSERT INTO reactions(profile, user_id, session_id, message_id, reaction, created_at) "
            "VALUES (?,?,?,?,?,?) ON CONFLICT(profile, user_id, session_id, message_id) DO UPDATE SET "
            "reaction=excluded.reaction, created_at=excluded.created_at, reported_at=NULL",
            (*key, reaction, now))
        if row is None:
            # DR-3: at most rx.REACTIONS_PER_SESSION rows per (user, session); the oldest go.
            self.conn.execute(
                "DELETE FROM reactions WHERE id IN (SELECT id FROM reactions WHERE profile=? AND user_id=? "
                "AND session_id=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)",
                (p.profile, p.user_id, session_id, rx.REACTIONS_PER_SESSION))
        return "set"

    def session_reactions(self, p: Principal, session_id: str) -> dict[int, str]:
        rows = self.conn.execute("SELECT message_id, reaction FROM reactions WHERE profile=? AND user_id=? "
                                 "AND session_id=? ORDER BY message_id", (p.profile, p.user_id, session_id))
        return {r["message_id"]: r["reaction"] for r in rows}

    def unreported_reactions(self, p: Principal, session_id: str, kinds: tuple[str, ...],
                             limit: int = rx.DIGEST_MAX) -> list[sqlite3.Row]:
        """The newest `limit` not yet reported, oldest first (DR-3: a bounded read)."""
        marks = ",".join("?" * len(kinds))
        rows = self.conn.execute(
            f"SELECT id, message_id, reaction, created_at FROM reactions WHERE profile=? AND user_id=? "
            f"AND session_id=? AND reported_at IS NULL AND reaction IN ({marks}) "
            f"ORDER BY created_at DESC, id DESC LIMIT ?",
            (p.profile, p.user_id, session_id, *kinds, limit)).fetchall()
        return rows[::-1]

    def mark_reactions_reported_before(self, p: Principal, session_id: str, kinds: tuple[str, ...],
                                       oldest: sqlite3.Row, now: Optional[float] = None) -> int:
        """Mark reported every unreported row older than `oldest` (an unreported_reactions
        row): the ones past the digest cap, dropped and never reported later."""
        now = time.time() if now is None else now
        marks = ",".join("?" * len(kinds))
        return self.conn.execute(
            f"UPDATE reactions SET reported_at=? WHERE profile=? AND user_id=? AND session_id=? "
            f"AND reported_at IS NULL AND reaction IN ({marks}) "
            f"AND (created_at < ? OR (created_at = ? AND id < ?))",
            (now, p.profile, p.user_id, session_id, *kinds,
             oldest["created_at"], oldest["created_at"], oldest["id"])).rowcount

    def mark_reactions_reported(self, p: Principal, ids: list[int], now: Optional[float] = None) -> int:
        if not ids:
            return 0
        now = time.time() if now is None else now
        marks = ",".join("?" * len(ids))
        return self.conn.execute(
            f"UPDATE reactions SET reported_at=? WHERE profile=? AND user_id=? AND reported_at IS NULL "
            f"AND id IN ({marks})", (now, p.profile, p.user_id, *ids)).rowcount

    def put_reply(self, p: Principal, session_id: str, turn_id: str, reply_to_id: int,
                  now: Optional[float] = None) -> None:
        self.conn.execute(
            "INSERT INTO replies(profile, user_id, session_id, turn_id, reply_to_id, created_at) "
            "VALUES (?,?,?,?,?,?) ON CONFLICT(profile, user_id, session_id, turn_id) DO UPDATE SET "
            "reply_to_id=excluded.reply_to_id, message_id=NULL, created_at=excluded.created_at",
            (p.profile, p.user_id, session_id, turn_id, reply_to_id, time.time() if now is None else now))

    def bind_reply(self, p: Principal, session_id: str, turn_id: str, message_id: int) -> bool:
        return self.conn.execute(
            "UPDATE replies SET message_id=? WHERE profile=? AND user_id=? AND session_id=? AND turn_id=?",
            (message_id, p.profile, p.user_id, session_id, turn_id)).rowcount > 0

    def session_replies(self, p: Principal, session_id: str) -> list[sqlite3.Row]:
        """Resolved replies only (message_id known), in message order."""
        return self.conn.execute(
            "SELECT message_id, reply_to_id FROM replies WHERE profile=? AND user_id=? AND session_id=? "
            "AND message_id IS NOT NULL ORDER BY message_id", (p.profile, p.user_id, session_id)).fetchall()

    # per-session model choice -------------------------------------------------
    def last_run_tokens(self, p: Principal, session_id: str) -> Optional[tuple[int, Optional[int]]]:
        """(usage.input_tokens, api_calls) of this user's latest run on the session that
        reported tokens, or None."""
        row = self.conn.execute(
            "SELECT input_tokens, api_calls FROM runs WHERE user_id=? AND profile=? AND session_id=? "
            "AND input_tokens IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1",
            (p.user_id, p.profile, session_id)).fetchone()
        return (row["input_tokens"], row["api_calls"]) if row is not None else None

    def get_session_model(self, p: Principal, session_id: str) -> Optional[str]:
        row = self.conn.execute(
            "SELECT model FROM session_models WHERE user_id=? AND profile=? AND session_id=?",
            (p.user_id, p.profile, session_id)).fetchone()
        return row["model"] if row else None

    def set_session_model(self, p: Principal, session_id: str, model: Optional[str]) -> None:
        if model is None:
            self.conn.execute("DELETE FROM session_models WHERE user_id=? AND profile=? AND session_id=?",
                              (p.user_id, p.profile, session_id))
            return
        self.conn.execute(
            "INSERT INTO session_models(user_id, profile, session_id, model, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(user_id, profile, session_id) DO UPDATE SET model=excluded.model, "
            "updated_at=excluded.updated_at", (p.user_id, p.profile, session_id, model, time.time()))

    # compress rotations ------------------------------------------------------
    def add_rotation(self, profile: str, old_id: str, new_id: str) -> None:
        self.conn.execute(
            "INSERT INTO session_rotations(profile, old_id, new_id, created_at) VALUES (?,?,?,?) "
            "ON CONFLICT(profile, old_id) DO UPDATE SET new_id=excluded.new_id",
            (profile, old_id, new_id, time.time()))

    def rotated_to(self, profile: str, session_id: str) -> Optional[str]:
        """The newest id `session_id` was rotated into (following chains), or None."""
        seen, cur = {session_id}, session_id
        while True:
            row = self.conn.execute("SELECT new_id FROM session_rotations WHERE profile=? AND old_id=?",
                                    (profile, cur)).fetchone()
            if row is None or row["new_id"] in seen:
                return None if cur == session_id else cur
            cur = row["new_id"]
            seen.add(cur)

    # users (lookup only) ---------------------------------------------------
    def get_user(self, name: str) -> Optional[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM users WHERE name=?", (name,)).fetchone()

    def get_user_by_id(self, user_id: int) -> Optional[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()

    def users_with_profile(self, profile: str) -> list[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM users WHERE profile=? ORDER BY id", (profile,)).fetchall()

    # bridge flags (HARDEN R1) ------------------------------------------------
    def get_flag(self, key: str) -> Optional[str]:
        row = self.conn.execute("SELECT value FROM bridge_flags WHERE key=?", (key,)).fetchone()
        return row["value"] if row else None

    def swap_flag(self, key: str, value: str, now: Optional[float] = None) -> bool:
        """Set `key` to `value`; True iff that changed it (one atomic statement, so two
        concurrent callers can't both see the change)."""
        cur = self.conn.execute(
            "INSERT INTO bridge_flags(key, value, updated_at) VALUES (?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at "
            "WHERE bridge_flags.value != excluded.value",
            (key, value, time.time() if now is None else now))
        return cur.rowcount == 1

    # push tokens -----------------------------------------------------------
    def set_push_token(self, p: Principal, *, platform: str, token: str, device_name: str,
                       p256dh: Optional[str] = None, auth: Optional[str] = None) -> bool:
        """Register or rotate this device's push token. True if it replaced a different one."""
        now = time.time()
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            prev = self.conn.execute("SELECT token FROM push_tokens WHERE device_id=?",
                                     (p.device_id,)).fetchone()
            # A token is one app install. If another device row held it (reinstall,
            # re-pair as someone else), that row must stop receiving pings now.
            self.conn.execute("DELETE FROM push_tokens WHERE token=? AND device_id!=?",
                              (token, p.device_id))
            self.conn.execute(
                "INSERT INTO push_tokens(device_id, user_id, platform, token, device_name, updated_at, "
                "p256dh, auth) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET "
                "platform=excluded.platform, token=excluded.token, "
                "device_name=excluded.device_name, updated_at=excluded.updated_at, "
                "p256dh=excluded.p256dh, auth=excluded.auth",
                (p.device_id, p.user_id, platform, token, device_name, now, p256dh, auth))
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        return prev is not None and prev["token"] != token

    def push_tokens_for_user(self, user_id: int) -> list[sqlite3.Row]:
        """Tokens of the user's still-paired devices (a revoked device gets nothing)."""
        return self.conn.execute(
            "SELECT t.device_id, t.platform, t.token FROM push_tokens t "
            "JOIN devices d ON d.id=t.device_id "
            "WHERE t.user_id=? AND d.revoked_at IS NULL ORDER BY t.device_id", (user_id,)).fetchall()

    def delete_device_push_tokens(self, device_id: int) -> int:
        """Remove this device's own push token(s). Scoped by device id only."""
        return self.conn.execute("DELETE FROM push_tokens WHERE device_id=?", (device_id,)).rowcount

    def drop_push_token(self, token: str) -> None:
        self.conn.execute("DELETE FROM push_tokens WHERE token=?", (token,))

    # notifications ---------------------------------------------------------
    def add_notification(self, *, user_id: int, profile: str, kind: str, title: str, body: str,
                         data: dict, dedupe_key: Optional[str] = None,
                         expires_at: Optional[float] = None) -> Optional[str]:
        """Store one notification. Returns its event_id, or None if dedupe_key already exists."""
        event_id = secrets.token_urlsafe(16)  # 128 random bits; not derived from the rowid
        cur = self.conn.execute(
            "INSERT OR IGNORE INTO notifications(event_id, user_id, profile, kind, title, body, data, "
            "created_at, dedupe_key, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (event_id, user_id, profile, kind, title, body, json.dumps(data, ensure_ascii=False),
             time.time(), dedupe_key, expires_at))
        return event_id if cur.rowcount == 1 else None

    def get_notification(self, user_id: int, event_id: str) -> Optional[sqlite3.Row]:
        # Scoped by user in the query itself: another user's id is simply "not found".
        return self.conn.execute("SELECT * FROM notifications WHERE event_id=? AND user_id=?",
                                 (event_id, user_id)).fetchone()

    def list_notifications(self, user_id: int, *, kind: Optional[str] = None,
                           since: Optional[float] = None, limit: int = 50,
                           kinds: Optional[tuple] = None, since_ge: Optional[float] = None) -> list[sqlite3.Row]:
        """Newest first; dismissed ones are left out. Fetches limit+1 so callers can set has_more.
        RD-B1: `kinds` (any of) and `since_ge` (created_at >= since_ge) for Pulse's Today."""
        sql = "SELECT * FROM notifications WHERE user_id=? AND dismissed_at IS NULL"
        args: list = [user_id]
        if kind is not None:
            sql += " AND kind=?"
            args.append(kind)
        if kinds is not None:
            sql += f" AND kind IN ({','.join('?' * len(kinds))})"
            args.extend(kinds)
        if since is not None:
            sql += " AND created_at>?"
            args.append(since)
        if since_ge is not None:
            sql += " AND created_at>=?"
            args.append(since_ge)
        sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
        args.append(limit + 1)
        return self.conn.execute(sql, args).fetchall()

    def count_unread_notifications(self, user_id: int, cap: int = 999) -> int:
        """RD-B5: this user's notifications neither read nor dismissed, at most `cap`
        (the inner LIMIT keeps the count cheap however many there are)."""
        return self.conn.execute(
            "SELECT COUNT(*) FROM (SELECT 1 FROM notifications WHERE user_id=? AND read_at IS NULL "
            "AND dismissed_at IS NULL LIMIT ?)", (user_id, cap)).fetchone()[0]

    def mark_notification(self, user_id: int, event_id: str, field: str) -> Optional[sqlite3.Row]:
        """Set read_at / dismissed_at once (idempotent: the first timestamp is kept)."""
        assert field in ("read_at", "dismissed_at"), field
        self.conn.execute(
            f"UPDATE notifications SET {field}=? WHERE event_id=? AND user_id=? AND {field} IS NULL",
            (time.time(), event_id, user_id))
        return self.get_notification(user_id, event_id)

    def resolve_approvals(self, user_id: int, run_id: str, now: Optional[float] = None,
                          approval_id: Optional[str] = None) -> int:
        """Mark this user's unanswered approval notifications for `run_id` resolved: all of
        them, or (R1) only the one for `approval_id` when Hermes said which was answered."""
        now = time.time() if now is None else now
        sql = ("UPDATE notifications SET resolved_at=? WHERE user_id=? AND kind='approval' "
               "AND resolved_at IS NULL AND json_extract(data, '$.run_id')=?")
        args: tuple = (now, user_id, run_id)
        if approval_id is not None:
            sql += " AND json_extract(data, '$.approval_id')=?"
            args += (approval_id,)
        return self.conn.execute(sql, args).rowcount

    # job app delivery (W1-B) -------------------------------------------------
    def set_job_delivery(self, p: Principal, job_id: str, mode: str) -> None:
        assert mode in JOB_DELIVERY_MODES, mode
        if mode == "off":
            self.conn.execute("DELETE FROM job_delivery WHERE user_id=? AND profile=? AND job_id=?",
                              (p.user_id, p.profile, job_id))
            return
        self.conn.execute(
            "INSERT INTO job_delivery(user_id, profile, job_id, mode, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(user_id, profile, job_id) DO UPDATE SET mode=excluded.mode, "
            "updated_at=excluded.updated_at", (p.user_id, p.profile, job_id, mode, time.time()))

    def job_deliveries(self, p: Principal) -> dict[str, str]:
        """{job_id: mode} for this user and profile (jobs without a row are "off")."""
        return {r["job_id"]: r["mode"] for r in self.conn.execute(
            "SELECT job_id, mode FROM job_delivery WHERE user_id=? AND profile=?", (p.user_id, p.profile))}

    def job_subscribers(self, profile: str, job_id: str) -> list[tuple[int, str]]:
        """[(user_id, mode)] of users in `profile` with app delivery on for the job."""
        return [(r["user_id"], r["mode"]) for r in self.conn.execute(
            "SELECT d.user_id, d.mode FROM job_delivery d JOIN users u ON u.id=d.user_id "
            "WHERE d.profile=? AND d.job_id=? AND u.profile=? ORDER BY d.user_id",
            (profile, job_id, profile))]

    def forget_job(self, profile: str, job_id: str) -> None:
        """A deleted job: drop every user's delivery choice and the poller's status row."""
        self.conn.execute("DELETE FROM job_delivery WHERE profile=? AND job_id=?", (profile, job_id))
        self.conn.execute("DELETE FROM cron_job_status WHERE profile=? AND job_id=?", (profile, job_id))

    # session flags (W1-B chat list) -----------------------------------------
    def set_session_flag(self, p: Principal, session_id: str, flag: str, on: bool) -> None:
        assert flag in SESSION_FLAGS, flag
        col = f"{flag}_at"
        self.conn.execute(
            f"INSERT INTO session_flags(user_id, profile, session_id, {col}) VALUES (?,?,?,?) "
            f"ON CONFLICT(user_id, profile, session_id) DO UPDATE SET {col}=excluded.{col}",
            (p.user_id, p.profile, session_id, time.time() if on else None))
        self.conn.execute("DELETE FROM session_flags WHERE user_id=? AND profile=? AND session_id=? "
                          "AND pinned_at IS NULL AND archived_at IS NULL",
                          (p.user_id, p.profile, session_id))

    def session_flags(self, p: Principal) -> dict[str, dict]:
        """{session_id: {"pinned": bool, "archived": bool}} for this user's flagged sessions."""
        return {r["session_id"]: {"pinned": r["pinned_at"] is not None, "archived": r["archived_at"] is not None}
                for r in self.conn.execute(
                    "SELECT session_id, pinned_at, archived_at FROM session_flags WHERE user_id=? AND profile=?",
                    (p.user_id, p.profile))}

    def flagged_sessions(self, p: Principal, flag: str) -> list[str]:
        """Session ids with `flag` set, most recently flagged first."""
        assert flag in SESSION_FLAGS, flag
        col = f"{flag}_at"
        return [r["session_id"] for r in self.conn.execute(
            f"SELECT session_id FROM session_flags WHERE user_id=? AND profile=? AND {col} IS NOT NULL "
            f"ORDER BY {col} DESC", (p.user_id, p.profile))]

    # cron poller state (W1-B) -------------------------------------------------
    def user_profiles(self) -> list[str]:
        return [r["profile"] for r in self.conn.execute("SELECT DISTINCT profile FROM users ORDER BY profile")]

    def cron_initialized(self, profile: str) -> bool:
        return self.conn.execute("SELECT 1 FROM cron_poller WHERE profile=?", (profile,)).fetchone() is not None

    def cron_mark_initialized(self, profile: str, now: Optional[float] = None) -> None:
        self.conn.execute("INSERT OR IGNORE INTO cron_poller(profile, initialized_at) VALUES (?,?)",
                          (profile, time.time() if now is None else now))

    def cron_unseen(self, profile: str, session_ids: list[str]) -> list[str]:
        """The ids (in the given order) not yet handled by the poller."""
        seen = {r["session_id"] for r in self.conn.execute(
            "SELECT session_id FROM cron_seen WHERE profile=? AND session_id IN (SELECT value FROM json_each(?))",
            (profile, json.dumps(session_ids)))}
        return [s for s in session_ids if s not in seen]

    def cron_mark_seen(self, profile: str, session_ids: list[str], now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        for sid in session_ids:
            self.conn.execute("INSERT OR IGNORE INTO cron_seen(profile, session_id, seen_at) VALUES (?,?,?)",
                              (profile, sid, now))

    def cron_prune_seen(self, before: float) -> int:
        return self.conn.execute("DELETE FROM cron_seen WHERE seen_at<?", (before,)).rowcount

    def cron_job_statuses(self, profile: str) -> dict[str, tuple[Optional[str], Optional[str]]]:
        """{job_id: (last_status, last_run_at)} as the poller last saw them."""
        return {r["job_id"]: (r["last_status"], r["last_run_at"]) for r in self.conn.execute(
            "SELECT job_id, last_status, last_run_at FROM cron_job_status WHERE profile=?", (profile,))}

    def cron_set_job_status(self, profile: str, job_id: str, last_status: Optional[str],
                            last_run_at: Optional[str]) -> None:
        self.conn.execute(
            "INSERT INTO cron_job_status(profile, job_id, last_status, last_run_at) VALUES (?,?,?,?) "
            "ON CONFLICT(profile, job_id) DO UPDATE SET last_status=excluded.last_status, "
            "last_run_at=excluded.last_run_at", (profile, job_id, last_status, last_run_at))

    # uploads (W2-B) ------------------------------------------------------------
    def add_upload(self, p: Principal, *, upload_id: str, session_id: str, name: str, mime: str,
                   kind: str, size: int, now: Optional[float] = None) -> None:
        self.conn.execute(
            "INSERT INTO uploads(upload_id, user_id, profile, session_id, name, mime, kind, size, created_at) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            (upload_id, p.user_id, p.profile, session_id, name, mime, kind, size,
             time.time() if now is None else now))

    def get_upload(self, p: Principal, upload_id: str) -> Optional[sqlite3.Row]:
        """This user's upload in this profile, or None (unknown and foreign look the same)."""
        return self.conn.execute("SELECT * FROM uploads WHERE upload_id=? AND user_id=? AND profile=?",
                                 (upload_id, p.user_id, p.profile)).fetchone()

    def session_uploads(self, profile: str, session_id: str) -> list[tuple[str, str]]:
        """(upload_id, owner user name) for every upload into this session, any user."""
        return [(r["upload_id"], r["name"]) for r in self.conn.execute(
            "SELECT u.upload_id, users.name FROM uploads u JOIN users ON users.id = u.user_id "
            "WHERE u.profile=? AND u.session_id=?", (profile, session_id))]

    def forget_session_uploads(self, profile: str, session_id: str) -> int:
        self.conn.execute("DELETE FROM library_pins WHERE profile=? AND kind='upload' AND item_id IN "
                          "(SELECT upload_id FROM uploads WHERE profile=? AND session_id=?)",
                          (profile, profile, session_id))
        return self.conn.execute("DELETE FROM uploads WHERE profile=? AND session_id=?",
                                 (profile, session_id)).rowcount

    def delete_upload(self, p: Principal, upload_id: str) -> bool:
        self.conn.execute("DELETE FROM library_pins WHERE user_id=? AND profile=? AND kind='upload' "
                          "AND item_id=?", (p.user_id, p.profile, upload_id))
        return self.conn.execute("DELETE FROM uploads WHERE upload_id=? AND user_id=? AND profile=?",
                                 (upload_id, p.user_id, p.profile)).rowcount > 0

    def list_uploads(self, p: Principal) -> list[sqlite3.Row]:
        """This user's uploads in this profile, newest first."""
        return self.conn.execute("SELECT * FROM uploads WHERE user_id=? AND profile=? "
                                 "ORDER BY created_at DESC, upload_id", (p.user_id, p.profile)).fetchall()

    # library (W3b-B) -----------------------------------------------------------
    def set_library_pin(self, p: Principal, kind: str, item_id: str, on: bool,
                        now: Optional[float] = None) -> None:
        if on:
            self.conn.execute(
                "INSERT OR IGNORE INTO library_pins(user_id, profile, kind, item_id, pinned_at) "
                "VALUES (?,?,?,?,?)", (p.user_id, p.profile, kind, item_id, time.time() if now is None else now))
        else:
            self.conn.execute("DELETE FROM library_pins WHERE user_id=? AND profile=? AND kind=? AND item_id=?",
                              (p.user_id, p.profile, kind, item_id))

    def library_pins(self, p: Principal) -> dict[tuple[str, str], float]:
        return {(r["kind"], r["item_id"]): r["pinned_at"] for r in self.conn.execute(
            "SELECT kind, item_id, pinned_at FROM library_pins WHERE user_id=? AND profile=?",
            (p.user_id, p.profile))}

    def note_artifact_sessions(self, profile: str, session_id: str, artifact_ids: list[str],
                               now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        for aid in artifact_ids:
            self.conn.execute(
                "INSERT INTO artifact_sessions(profile, artifact_id, session_id, seen_at) VALUES (?,?,?,?) "
                "ON CONFLICT(profile, artifact_id) DO UPDATE SET session_id=excluded.session_id, "
                "seen_at=excluded.seen_at", (profile, aid, session_id, now))

    def artifact_sessions(self, profile: str) -> dict[str, str]:
        return {r["artifact_id"]: r["session_id"] for r in self.conn.execute(
            "SELECT artifact_id, session_id FROM artifact_sessions WHERE profile=?", (profile,))}

    # artifact state (SEAM) -------------------------------------------------------
    def artifact_state(self, profile: str, artifact_id: str) -> tuple[dict[str, str], Optional[float]]:
        """({key: value JSON text}, newest updated_at or None) for one artifact."""
        rows = self.conn.execute(
            "SELECT key, value, updated_at FROM artifact_state WHERE profile=? AND artifact_id=?",
            (profile, artifact_id)).fetchall()
        return ({r["key"]: r["value"] for r in rows},
                max((r["updated_at"] for r in rows), default=None))

    def set_artifact_state(self, profile: str, artifact_id: str, key: str, value: Optional[str], *,
                           max_keys: int, max_total: int, now: Optional[float] = None) -> bool:
        """Upsert one key (value = JSON text) or delete it (value None). False, and nothing
        written, if the artifact would pass `max_keys` keys or `max_total` bytes, counted
        as the UTF-8 length of every key plus its value. Check and write share the store
        lock, so two concurrent writes cannot both squeeze under the cap."""
        if value is None:
            self.conn.execute("DELETE FROM artifact_state WHERE profile=? AND artifact_id=? AND key=?",
                              (profile, artifact_id, key))
            return True
        others = self.conn.execute(
            "SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(key AS BLOB)) + LENGTH(CAST(value AS BLOB))), 0) "
            "AS bytes FROM artifact_state WHERE profile=? AND artifact_id=? AND key<>?",
            (profile, artifact_id, key)).fetchone()
        size = len(key.encode()) + len(value.encode())
        if others["n"] + 1 > max_keys or others["bytes"] + size > max_total:
            return False
        self.conn.execute(
            "INSERT INTO artifact_state(profile, artifact_id, key, value, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(profile, artifact_id, key) DO UPDATE SET value=excluded.value, "
            "updated_at=excluded.updated_at",
            (profile, artifact_id, key, value, time.time() if now is None else now))
        return True

    def recent_artifact_state(self, profile: str, limit: int = 200) -> list[sqlite3.Row]:
        """The newest state rows of a profile (one indexed query), for the prompt summary."""
        return self.conn.execute(
            "SELECT artifact_id, key, value, updated_at FROM artifact_state WHERE profile=? "
            "ORDER BY updated_at DESC, artifact_id, key LIMIT ?", (profile, limit)).fetchall()

    # wiki (WIKI1) ----------------------------------------------------------------
    def wiki_meta(self, root: str) -> dict[str, dict[str, str]]:
        out: dict[str, dict[str, str]] = {}
        for r in self.conn.execute("SELECT path, key, value FROM wiki_meta WHERE root=?", (root,)):
            out.setdefault(r["path"], {})[r["key"]] = r["value"]
        return out

    def set_wiki_meta(self, root: str, path: str, key: str, value: Optional[str],
                      now: Optional[float] = None) -> None:
        if value is None:
            self.conn.execute("DELETE FROM wiki_meta WHERE root=? AND path=? AND key=?", (root, path, key))
            return
        self.conn.execute(
            "INSERT INTO wiki_meta(root, path, key, value, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(root, path, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            (root, path, key, value, time.time() if now is None else now))

    def move_wiki_meta(self, src_root: str, src: str, dst_root: str, dst: str) -> int:
        """Rows for `src` and everything below it follow the file to `dst`."""
        rows = [r for r in self.conn.execute(
            "SELECT path, key, value, updated_at FROM wiki_meta WHERE root=?", (src_root,))
            if _under(src, r["path"])]
        for r in rows:
            self.conn.execute("DELETE FROM wiki_meta WHERE root=? AND path=? AND key=?",
                              (src_root, r["path"], r["key"]))
        for r in rows:
            self.conn.execute(
                "INSERT OR REPLACE INTO wiki_meta(root, path, key, value, updated_at) VALUES (?,?,?,?,?)",
                (dst_root, dst + r["path"][len(src):], r["key"], r["value"], r["updated_at"]))
        return len(rows)

    def delete_wiki_meta(self, root: str, prefix: str) -> int:
        paths = {r["path"] for r in self.conn.execute("SELECT path FROM wiki_meta WHERE root=?", (root,))
                 if _under(prefix, r["path"])}
        for p in paths:
            self.conn.execute("DELETE FROM wiki_meta WHERE root=? AND path=?", (root, p))
        return len(paths)

    # approval history (W3-B suggestions) ---------------------------------------
    def record_approval_request(self, p: Principal, *, session_id: str, run_id: str, index: int,
                                keys: list[str], now: Optional[float] = None) -> None:
        self.conn.execute(
            "INSERT INTO approval_history(user_id, profile, session_id, run_id, approval_index, "
            "keys, asked_at) VALUES (?,?,?,?,?,?,?)",
            (p.user_id, p.profile, session_id, run_id, index, json.dumps(keys),
             time.time() if now is None else now))

    def record_approval_answer(self, p: Principal, run_id: str, choice: str,
                               now: Optional[float] = None, index: Optional[int] = None) -> int:
        """Mark the answered approval of the run: the one at `index` (R1: answers are bound
        to one approval, not necessarily the oldest), else the oldest unanswered one."""
        by_index = "" if index is None else " AND approval_index=?"
        return self.conn.execute(
            "UPDATE approval_history SET choice=?, answered_at=? WHERE id=(SELECT id FROM approval_history "
            "WHERE user_id=? AND profile=? AND run_id=? AND choice IS NULL" + by_index +
            " ORDER BY approval_index, id LIMIT 1)",
            (choice, time.time() if now is None else now, p.user_id, p.profile, run_id)
            + (() if index is None else (index,))).rowcount

    def approval_counts(self, p: Principal, since: float) -> list[tuple[str, int, float]]:
        """[(pattern key, times approved, last approved at)] since `since`, this user and profile."""
        return [(r["key"], r["n"], r["last_at"]) for r in self.conn.execute(
            "SELECT j.value AS key, COUNT(*) AS n, MAX(h.answered_at) AS last_at "
            "FROM approval_history h, json_each(h.keys) j WHERE h.user_id=? AND h.profile=? "
            "AND h.choice IN ('once','session','always') AND h.answered_at>=? "
            "GROUP BY j.value ORDER BY n DESC, j.value", (p.user_id, p.profile, since))]

    # temporary chats (W3-B) ------------------------------------------------------
    def add_temporary(self, p: Principal, session_id: str, expires_at: float,
                      now: Optional[float] = None) -> None:
        self.conn.execute(
            "INSERT INTO temporary_sessions(profile, session_id, user_id, created_at, expires_at) "
            "VALUES (?,?,?,?,?) ON CONFLICT(profile, session_id) DO UPDATE SET expires_at=excluded.expires_at",
            (p.profile, session_id, p.user_id, time.time() if now is None else now, expires_at))

    def temporary_sessions(self, p: Principal) -> dict[str, float]:
        """{session_id: expires_at} of the temporary chats in this user's profile.

        R6: "temporary" belongs to the session, not to the user who made it: sessions
        are shared by every user of a profile, so all of them see (and get) the same
        restrictions. `user_id` on the row is only who created it."""
        return {r["session_id"]: r["expires_at"] for r in self.conn.execute(
            "SELECT session_id, expires_at FROM temporary_sessions WHERE profile=?", (p.profile,))}

    def get_temporary(self, profile: str, session_id: str) -> Optional[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM temporary_sessions WHERE profile=? AND session_id=?",
                                 (profile, session_id)).fetchone()

    def due_temporary(self, now: float) -> list[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM temporary_sessions WHERE expires_at<=? ORDER BY expires_at",
                                 (now,)).fetchall()

    def forget_session(self, profile: str, session_id: str) -> None:
        """A purged session: drop every bridge row that names it (any user).

        A missing RX table (reactions/replies, rx.missing_table only) is skipped: its rows
        can't exist, and the purge must still finish. Any other error raises as before."""
        # R6: also its rendered cards, turn rows (they hold a hash of the message text),
        # run-log rows, and the notifications that point at it.
        for table in ("session_flags", "session_models", "approval_history", "temporary_sessions",
                      "artifact_sessions", "cards", "turns", "runs"):
            self.conn.execute(f"DELETE FROM {table} WHERE profile=? AND session_id=?", (profile, session_id))
        self.conn.execute("DELETE FROM notifications WHERE profile=? AND json_valid(data) "
                          "AND json_extract(data, '$.session_id')=?", (profile, session_id))
        for table in rx.RX_TABLES:
            try:
                self.conn.execute(f"DELETE FROM {table} WHERE profile=? AND session_id=?", (profile, session_id))
            except sqlite3.OperationalError as exc:
                if not rx.missing_table(exc):
                    raise
                log.warning("forget_session session=%s table=%s kind=%s", session_id, table, rx.UNAVAILABLE)

    # crash reports (A1) ------------------------------------------------------
    def add_crash(self, p: Principal, report: dict, *, max_rows: int, now: Optional[float] = None) -> Optional[int]:
        """Store one report (crash.parse output). None if this device already sent that
        report id (an upload retried after a lost response). Keeps the newest `max_rows`."""
        now = time.time() if now is None else now
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            cur = self.conn.execute(
                "INSERT OR IGNORE INTO crash_reports(device_id, user_id, report_id, kind, thread, app_version, "
                "version_code, exception, message, stack, signature, occurred_at, received_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (p.device_id, p.user_id, report["report_id"], report["kind"], report.get("thread", ""),
                 report["app_version"],
                 report["version_code"], report["exception"], report["message"], report["stack"],
                 report["signature"], report["occurred_at"], now))
            row = cur.lastrowid if cur.rowcount == 1 else None
            self.conn.execute("DELETE FROM crash_reports WHERE id NOT IN "
                              "(SELECT id FROM crash_reports ORDER BY id DESC LIMIT ?)", (max_rows,))
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        return row

    def crash_count(self, user_id: int, since: float) -> int:
        return self.conn.execute("SELECT COUNT(*) AS n FROM crash_reports WHERE user_id=? AND occurred_at>=?",
                                 (user_id, since)).fetchone()["n"]

    def list_crashes(self, user_id: int, limit: int = 50) -> list[sqlite3.Row]:
        """This user's reports (any of their devices), newest crash first."""
        return self.conn.execute("SELECT * FROM crash_reports WHERE user_id=? "
                                 "ORDER BY occurred_at DESC, id DESC LIMIT ?", (user_id, limit)).fetchall()

    # kanban (KANBAN v1) --------------------------------------------------------
    # Every query is keyed by profile: a task id from another profile is "not found".
    def kanban_create_task(self, profile: str, user_id: Optional[int], fields: dict, *,
                           lane: str = "triage", board: str = "default",
                           now: Optional[float] = None) -> sqlite3.Row:
        now = time.time() if now is None else now
        if lane not in KANBAN_LANES:
            raise ValueError("lane")
        tid = "k_" + secrets.token_hex(6)
        self.conn.execute(
            "INSERT INTO kanban_tasks(id, profile, board, lane, title, note, note_kind, assignee, workspace,"
            " created_by, created_at, updated_at, moved_at, blocked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (tid, profile, board, lane, fields["title"], fields.get("note"), fields.get("note_kind"),
             fields.get("assignee"), fields.get("workspace"), user_id, now, now, now,
             now if lane == "blocked" else None))
        return self.kanban_get_task(profile, tid)

    def kanban_get_task(self, profile: str, task_id: str) -> Optional[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM kanban_tasks WHERE profile=? AND id=?",
                                 (profile, task_id)).fetchone()

    def kanban_update_task(self, profile: str, task_id: str, fields: dict,
                           now: Optional[float] = None) -> Optional[sqlite3.Row]:
        """Set any of KANBAN_TASK_FIELDS (None clears). Never the lane: that's a move."""
        now = time.time() if now is None else now
        cols = [c for c in KANBAN_TASK_FIELDS if c in fields]
        sets = "".join(f"{c}=?, " for c in cols)
        cur = self.conn.execute(f"UPDATE kanban_tasks SET {sets}updated_at=? WHERE profile=? AND id=?",
                                (*[fields[c] for c in cols], now, profile, task_id))
        return self.kanban_get_task(profile, task_id) if cur.rowcount else None

    def kanban_move_task(self, profile: str, task_id: str, lane: str, question: Optional[str] = None,
                         now: Optional[float] = None) -> Optional[sqlite3.Row]:
        """Enter `lane`. Same lane = no-op (a question while blocked replaces the pending
        one). Entering blocked sets blocked_at; leaving it clears blocked_at + question."""
        now = time.time() if now is None else now
        if lane not in KANBAN_LANES or (question is not None and lane != "blocked"):
            raise ValueError("lane")
        row = self.kanban_get_task(profile, task_id)
        if row is None:
            return None
        if row["lane"] == lane:
            if question is not None:
                self.conn.execute("UPDATE kanban_tasks SET question=?, question_at=?, updated_at=? WHERE id=?",
                                  (question, now, now, task_id))
        elif lane == "blocked":
            self.conn.execute("UPDATE kanban_tasks SET lane=?, moved_at=?, updated_at=?, blocked_at=?, "
                              "question=?, question_at=? WHERE id=?",
                              (lane, now, now, now, question, now if question is not None else None, task_id))
        else:
            self.conn.execute("UPDATE kanban_tasks SET lane=?, moved_at=?, updated_at=?, blocked_at=NULL, "
                              "question=NULL, question_at=NULL WHERE id=?", (lane, now, now, task_id))
        return self.kanban_get_task(profile, task_id)

    def kanban_resolve(self, profile: str, task_id: str, choice: str, author: str,
                       now: Optional[float] = None) -> tuple[Optional[sqlite3.Row], str]:
        """Answer the pending question: approve -> ready, deny -> triage, plus a decision
        comment, atomically. Returns (row, "ok" | "not_found" | "no_pending_question")."""
        now = time.time() if now is None else now
        target = {"approve": "ready", "deny": "triage"}[choice]
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            row = self.kanban_get_task(profile, task_id)
            if row is None:
                self.conn.execute("ROLLBACK")
                return None, "not_found"
            if row["lane"] != "blocked" or row["question"] is None:
                self.conn.execute("ROLLBACK")
                return row, "no_pending_question"
            self.conn.execute("UPDATE kanban_tasks SET lane=?, moved_at=?, updated_at=?, blocked_at=NULL, "
                              "question=NULL, question_at=NULL WHERE id=?", (target, now, now, task_id))
            self.conn.execute("INSERT INTO kanban_comments(task_id, profile, author, author_kind, kind, body,"
                              " created_at) VALUES (?,?,?,?,?,?,?)",
                              (task_id, profile, author, "user", "decision",
                               "Approved" if choice == "approve" else "Denied", now))
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        return self.kanban_get_task(profile, task_id), "ok"

    def kanban_delete_task(self, profile: str, task_id: str) -> bool:
        return self.conn.execute("DELETE FROM kanban_tasks WHERE profile=? AND id=?",
                                 (profile, task_id)).rowcount == 1

    def kanban_lane_counts(self, profile: str, board: str = "default") -> dict:
        """{lane: count} for all six lanes (zeros included) + "needs_you"."""
        out = {lane: 0 for lane in KANBAN_LANES}
        for r in self.conn.execute("SELECT lane, COUNT(*) AS n FROM kanban_tasks WHERE profile=? AND board=? "
                                   "GROUP BY lane", (profile, board)):
            if r["lane"] in out:
                out[r["lane"]] = r["n"]
        out["needs_you"] = self.conn.execute(
            "SELECT COUNT(*) AS n FROM kanban_tasks WHERE profile=? AND board=? AND lane='blocked' "
            "AND question IS NOT NULL", (profile, board)).fetchone()["n"]
        return out

    def kanban_list_lane(self, profile: str, lane: str, *, board: str = "default", limit: int = 50,
                         before: Optional[tuple[float, str]] = None) -> list[sqlite3.Row]:
        """Newest first (moved_at DESC, id DESC); `before` = the last row's (moved_at, id)."""
        sql, args = "SELECT * FROM kanban_tasks WHERE profile=? AND board=? AND lane=?", [profile, board, lane]
        if before is not None:
            sql += " AND (moved_at < ? OR (moved_at = ? AND id < ?))"
            args += [before[0], before[0], before[1]]
        sql += " ORDER BY moved_at DESC, id DESC LIMIT ?"
        return self.conn.execute(sql, (*args, limit)).fetchall()

    def kanban_add_link(self, profile: str, task_id: str, depends_on_id: str,
                        now: Optional[float] = None) -> bool:
        """task_id depends on depends_on_id. False if either is missing in this profile."""
        now = time.time() if now is None else now
        if task_id == depends_on_id:
            raise ValueError("self")
        n = self.conn.execute("SELECT COUNT(*) AS n FROM kanban_tasks WHERE profile=? AND id IN (?,?)",
                              (profile, task_id, depends_on_id)).fetchone()["n"]
        if n != 2:
            return False
        cur = self.conn.execute("INSERT OR IGNORE INTO kanban_links(profile, task_id, depends_on_id, created_at)"
                                " VALUES (?,?,?,?)", (profile, task_id, depends_on_id, now))
        if cur.rowcount:
            self.conn.execute("UPDATE kanban_tasks SET updated_at=? WHERE profile=? AND id IN (?,?)",
                              (now, profile, task_id, depends_on_id))
        return True

    def kanban_remove_link(self, profile: str, task_id: str, depends_on_id: str) -> bool:
        return self.conn.execute("DELETE FROM kanban_links WHERE profile=? AND task_id=? AND depends_on_id=?",
                                 (profile, task_id, depends_on_id)).rowcount == 1

    def kanban_links(self, profile: str, task_id: str) -> list[sqlite3.Row]:
        """Both directions, other task resolved: (type, id, title, lane), depends_on first."""
        return self.conn.execute(
            "SELECT 'depends_on' AS type, t.id AS id, t.title AS title, t.lane AS lane, l.created_at AS linked_at, 0 AS o FROM kanban_links l "
            "JOIN kanban_tasks t ON t.id = l.depends_on_id WHERE l.profile=? AND l.task_id=? AND t.profile=? "
            "UNION ALL "
            "SELECT 'blocks' AS type, t.id AS id, t.title AS title, t.lane AS lane, l.created_at AS linked_at, 1 AS o FROM kanban_links l "
            "JOIN kanban_tasks t ON t.id = l.task_id WHERE l.profile=? AND l.depends_on_id=? AND t.profile=? "
            "ORDER BY o, linked_at DESC, id DESC",
            (profile, task_id, profile, profile, task_id, profile)).fetchall()

    def kanban_add_run(self, profile: str, task_id: str, label: str, session_id: Optional[str],
                       started_at: Optional[float], now: Optional[float] = None) -> Optional[int]:
        now = time.time() if now is None else now
        if self.kanban_get_task(profile, task_id) is None:
            return None
        cur = self.conn.execute("INSERT INTO kanban_runs(task_id, profile, label, session_id, started_at, "
                                "created_at) VALUES (?,?,?,?,?,?)",
                                (task_id, profile, label, session_id, started_at, now))
        self.conn.execute("UPDATE kanban_tasks SET updated_at=? WHERE id=?", (now, task_id))
        return cur.lastrowid

    def kanban_runs(self, profile: str, task_id: str) -> list[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM kanban_runs WHERE profile=? AND task_id=? "
                                 "ORDER BY created_at DESC, id DESC", (profile, task_id)).fetchall()

    def kanban_add_comment(self, profile: str, task_id: str, author: str, body: str,
                           now: Optional[float] = None) -> Optional[sqlite3.Row]:
        now = time.time() if now is None else now
        if self.kanban_get_task(profile, task_id) is None:
            return None
        cur = self.conn.execute("INSERT INTO kanban_comments(task_id, profile, author, author_kind, kind, body,"
                                " created_at) VALUES (?,?,?,?,?,?,?)",
                                (task_id, profile, author, "user", "comment", body, now))
        self.conn.execute("UPDATE kanban_tasks SET updated_at=? WHERE id=?", (now, task_id))
        return self.conn.execute("SELECT * FROM kanban_comments WHERE id=?", (cur.lastrowid,)).fetchone()

    def kanban_comments(self, profile: str, task_id: str, *, limit: int = 200,
                        before: Optional[int] = None) -> list[sqlite3.Row]:
        """The newest `limit` comments (older than `before`), returned oldest first."""
        sql, args = "SELECT * FROM kanban_comments WHERE profile=? AND task_id=?", [profile, task_id]
        if before is not None:
            sql += " AND id < ?"
            args.append(before)
        rows = self.conn.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
        return rows[::-1]

    # kanban v2 overlay (native board; routes/kanban.py) -------------------------
    def kanban_overlay(self, task_ids: list[str]) -> dict[str, sqlite3.Row]:
        if not task_ids:
            return {}
        q = ",".join("?" * len(task_ids))
        return {r["task_id"]: r for r in
                self.conn.execute(f"SELECT * FROM kanban_overlay WHERE task_id IN ({q})", tuple(task_ids))}

    def kanban_overlay_set(self, profile: str, task_id: str, fields: dict) -> None:
        """Upsert overlay fields (note, note_kind, workspace, opted_in_by, opted_in_at)."""
        allowed = ("note", "note_kind", "workspace", "opted_in_by", "opted_in_at", "ready_seq", "ready_by",
                   "dispatch_attempts", "dispatch_hold", "dispatch_warning",
                   "approved_hash", "approved_by", "approved_at")  # R5
        fields = {k: v for k, v in fields.items() if k in allowed}
        now = time.time()
        self.conn.execute("INSERT OR IGNORE INTO kanban_overlay(task_id, profile, updated_at) VALUES (?,?,?)",
                          (task_id, profile, now))
        sets = "".join(f"{k}=?, " for k in fields)
        self.conn.execute(f"UPDATE kanban_overlay SET {sets}updated_at=? WHERE task_id=?",
                          (*fields.values(), now, task_id))

    def kanban_overlay_touch(self, profile: str, task_id: str) -> None:
        self.kanban_overlay_set(profile, task_id, {})

    def kanban_comment_kinds(self, comment_ids: list[int]) -> dict[int, sqlite3.Row]:
        if not comment_ids:
            return {}
        q = ",".join("?" * len(comment_ids))
        return {r["comment_id"]: r for r in self.conn.execute(
            f"SELECT * FROM kanban_overlay_comments WHERE comment_id IN ({q})", tuple(comment_ids))}

    def kanban_comment_kind_set(self, comment_id: int, task_id: str, author_kind: str, kind: str) -> None:
        self.conn.execute("INSERT OR REPLACE INTO kanban_overlay_comments(comment_id, task_id, author_kind, kind) "
                          "VALUES (?,?,?,?)", (comment_id, task_id, author_kind, kind))

    def kanban_overlay_add_run(self, profile: str, task_id: str, label: str, session_id: Optional[str],
                               started_at: Optional[float]) -> int:
        now = time.time()
        cur = self.conn.execute("INSERT INTO kanban_overlay_runs(task_id, profile, label, session_id, started_at, "
                                "created_at) VALUES (?,?,?,?,?,?)", (task_id, profile, label, session_id,
                                                                     started_at, now))
        self.kanban_overlay_touch(profile, task_id)
        return int(cur.lastrowid) + RUN_ID_OFFSET

    def kanban_overlay_runs(self, profile: str, task_id: str) -> list[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM kanban_overlay_runs WHERE profile=? AND task_id=? "
                                 "ORDER BY created_at DESC, id DESC", (profile, task_id)).fetchall()

    def kanban_map_get(self, kind: str, old_id: str, profile: Optional[str] = None) -> Optional[str]:
        sql, args = "SELECT new_id FROM kanban_id_map WHERE kind=? AND old_id=?", [kind, old_id]
        if profile is not None:
            sql += " AND profile=?"
            args.append(profile)
        r = self.conn.execute(sql, tuple(args)).fetchone()
        return r["new_id"] if r else None

    def kanban_map_set(self, kind: str, old_id: str, new_id: str, profile: str) -> None:
        self.conn.execute("INSERT OR IGNORE INTO kanban_id_map(kind, old_id, new_id, profile, created_at) "
                          "VALUES (?,?,?,?,?)", (kind, old_id, new_id, profile, time.time()))
