"""Kanban dispatcher, bridge side (docs/design/kanban-dispatcher.md v1 §3 as amended by v2).

This module holds what the routes (routes/kanban_dispatch.py) build on:
- the allowlist (`~/.config/hermes-mobile/dispatch.toml`, D31): parsed, validated at load,
  FAIL CLOSED (unreadable / invalid -> no claims), with a hard denylist no entry overrides;
- service credentials (`hms_<scope>_…`, sha256-hashed like device tokens, picker|leader);
- the lease and gate store (kanban_leases, kanban_gates, kanban_lease_calls in db.SCHEMA),
  used under the Store's lock so a multi-statement step can't interleave;
- the bridge-composed gate question (the phone shows what is actually being approved).

Nothing here talks to Hermes: the native claim, heartbeat, block, complete and release go
through the sidecar (native_kanban.py), from the routes.
"""

from __future__ import annotations

import hashlib
import json
import os
import pwd
import re
import secrets
import sqlite3
import time
import tomllib
from dataclasses import dataclass, field
from typing import Any, Optional

from .db import Store, hash_secret

SCOPES = ("picker", "leader")
TOKEN_PREFIX = "hms_"
HOLDER = "kd-leader"
LEASE_TTL_S = 900          # the native claim TTL (design v2.4 step 2)
ACCEPT_WINDOW_S = 300      # offered -> active, else handoff_timeout
QUIET_S = 4 * 3600         # Hermes's dispatch_stale_timeout_seconds
LEADER_GONE_S = 900        # a leader reported gone this long = expiry (v1 §4.6)
GATE_KINDS = ("merge", "push", "deploy", "restart", "hermes_config", "other")
INTERNAL_GATE_KINDS = ("retry", "quiet", "violation")
LIVE = ("offered", "active")
FAILURE_REASONS = ("failed", "handoff_failed", "leader_restart", "handoff_timeout", "expired", "leader_gone")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
REF_RE = re.compile(r"^(?!.*\.\.)(?!/)(?!.*//)[A-Za-z0-9._/-]{1,100}(?<!/)(?<!\.lock)$")
SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")
CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
LANE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
LEADER_ALIVE_FLAG = "kd_leader_alive_at"  # bridge_flags: the picker's liveness heartbeat


# ------------------------------------------------------------------ allowlist
class AllowlistError(ValueError):
    """Why the allowlist is refused; never quotes file content beyond a key or repo name."""


@dataclass(frozen=True)
class Repo:
    name: str
    path: str
    base_branch: str
    worktree_root: str
    merge: str  # approve | never

    def public(self) -> dict:
        return {"name": self.name, "path": self.path, "base_branch": self.base_branch,
                "worktree_root": self.worktree_root, "merge": self.merge}


@dataclass
class Allowlist:
    ok: bool
    sha: Optional[str] = None
    error: Optional[str] = None
    failure_limit: int = 2
    daily_claim_cap: int = 6
    repos: dict = field(default_factory=dict)

    def resolve(self, workspace: Optional[str]) -> Optional[Repo]:
        """A task's workspace must equal a repo's name or its exact path."""
        if not self.ok or not workspace:
            return None
        for r in self.repos.values():
            if workspace in (r.name, r.path):
                return r
        return None


def real_home() -> str:
    """The login user's home from the passwd db, never $HOME (a test or a lane can set it)."""
    return pwd.getpwuid(os.getuid()).pw_dir


def denied_roots(home: str) -> tuple[list[str], list[str]]:
    """(prefix-denied, exact-denied). Q5/D36: ~/hermes-mobile stays hard-denied."""
    prefix = [os.path.join(home, p) for p in (".hermes", ".local/share/uv/tools", "hermes-mobile-live",
                                              "hermes-mobile", ".config", ".ssh")]
    return prefix, [home, "/"]


def _is_denied(path: str, home: str) -> bool:
    prefix, exact = denied_roots(home)
    for cand in {os.path.normpath(path), os.path.realpath(path)}:
        if cand in exact:
            return True
        if any(cand == p or cand.startswith(p + os.sep) for p in prefix):
            return True
    return False


def _within(a: str, b: str) -> bool:
    return a == b or a.startswith(b.rstrip(os.sep) + os.sep)


def parse_allowlist(raw: bytes, *, home: Optional[str] = None) -> Allowlist:
    home = home or real_home()
    sha = hashlib.sha256(raw).hexdigest()
    try:
        doc = tomllib.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        raise AllowlistError("not valid TOML") from None
    unknown = set(doc) - {"failure_limit", "daily_claim_cap", "repo"}
    if unknown:
        raise AllowlistError("unknown top-level key(s): " + ", ".join(sorted(k[:40] for k in unknown)))
    fl, cap = doc.get("failure_limit", 2), doc.get("daily_claim_cap", 6)
    if not isinstance(fl, int) or isinstance(fl, bool) or not 1 <= fl <= 10:
        raise AllowlistError("failure_limit must be 1..10")
    if not isinstance(cap, int) or isinstance(cap, bool) or not 0 <= cap <= 100:
        raise AllowlistError("daily_claim_cap must be 0..100")
    repos: dict[str, Repo] = {}
    entries = doc.get("repo", [])
    if not isinstance(entries, list):
        raise AllowlistError("repo must be an array of tables ([[repo]])")
    for i, e in enumerate(entries):
        where = f"repo #{i + 1}"
        if not isinstance(e, dict):
            raise AllowlistError(f"{where} must be a table")
        extra = set(e) - {"name", "path", "base_branch", "worktree_root", "merge"}
        if extra:
            raise AllowlistError(f"{where}: unknown key(s) " + ", ".join(sorted(k[:40] for k in extra)))
        name = e.get("name")
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise AllowlistError(f"{where}: name must match {NAME_RE.pattern}")
        where = f"repo {name}"
        if name in repos:
            raise AllowlistError(f"{where}: duplicate name")
        path, wroot = e.get("path"), e.get("worktree_root")
        for key, v in (("path", path), ("worktree_root", wroot)):
            if not isinstance(v, str) or not os.path.isabs(v) or os.path.normpath(v) != v:
                raise AllowlistError(f"{where}: {key} must be an absolute, normalised path")
            if _is_denied(v, home):  # before any stat of it
                raise AllowlistError(f"{where}: {key} is on the hard denylist")
            if os.path.realpath(v) != v:
                raise AllowlistError(f"{where}: {key} must not go through a symlink")
            if not os.path.isdir(v):
                raise AllowlistError(f"{where}: {key} is not a directory")
            if os.stat(v).st_uid != os.getuid():
                raise AllowlistError(f"{where}: {key} is not owned by this user")
        if not os.path.exists(os.path.join(path, ".git")):
            raise AllowlistError(f"{where}: path is not a git top-level")
        if _within(wroot, path) or _within(path, wroot):
            raise AllowlistError(f"{where}: worktree_root must be outside path")
        base = e.get("base_branch", "main")
        if not isinstance(base, str) or not REF_RE.match(base):
            raise AllowlistError(f"{where}: base_branch is not a valid branch name")
        merge = e.get("merge", "approve")
        if merge not in ("approve", "never"):
            raise AllowlistError(f"{where}: merge must be approve or never")
        repos[name] = Repo(name, path, base, wroot, merge)
    for a in repos.values():
        for b in repos.values():
            if a is not b and (_within(a.path, b.path) or _within(a.worktree_root, b.path)):
                raise AllowlistError(f"repo {a.name}: overlaps repo {b.name}")
    return Allowlist(True, sha, None, fl, cap, repos)


class AllowlistFile:
    """Re-read on every use, cached on (mtime_ns, size, inode). Fails closed."""

    def __init__(self, path: Optional[str], *, home: Optional[str] = None):
        self.path = os.path.expanduser(path) if path else None
        self.home = home
        self._key: Any = None
        self._value = Allowlist(False, error="not loaded")

    def get(self) -> Allowlist:
        if not self.path:
            return Allowlist(False, error="no allowlist configured")
        try:
            st = os.stat(self.path)
            key = (st.st_mtime_ns, st.st_size, st.st_ino)
            if key == self._key:
                return self._value
            with open(self.path, "rb") as fh:
                raw = fh.read(256 * 1024)
            try:
                value = parse_allowlist(raw, home=self.home)
            except AllowlistError as exc:
                value = Allowlist(False, sha=hashlib.sha256(raw).hexdigest(), error=str(exc))
        except OSError:
            key, value = None, Allowlist(False, error="allowlist file unreadable")
        self._key, self._value = key, value
        return value


# ------------------------------------------------------------------ tokens
def new_service_token(scope: str) -> str:
    return f"{TOKEN_PREFIX}{scope}_{secrets.token_urlsafe(32)}"


@dataclass(frozen=True)
class Service:
    id: int
    name: str
    scope: str
    profile: str


# ------------------------------------------------------------------ store
class DispatchStore:
    """Dispatch rows in the bridge DB. Every method holds the Store's lock."""

    def __init__(self, store: Store):
        self.s = store
        self.c = store.conn

    def _tx(self):
        return self.s._lock

    # tokens --------------------------------------------------------------
    def create_token(self, name: str, scope: str, profile: str = "default") -> tuple[int, str]:
        if scope not in SCOPES:
            raise ValueError("scope must be picker or leader")
        if not NAME_RE.match(name):
            raise ValueError("bad token name")
        token = new_service_token(scope)
        with self._tx():
            cur = self.c.execute("INSERT INTO service_tokens(name, scope, profile, token_hash, created_at) "
                                 "VALUES (?,?,?,?,?)", (name, scope, profile, hash_secret(token), time.time()))
        return int(cur.lastrowid), token

    def rotate_token(self, token_id: int) -> Optional[str]:
        with self._tx():
            row = self.c.execute("SELECT * FROM service_tokens WHERE id=? AND revoked_at IS NULL",
                                 (token_id,)).fetchone()
            if row is None:
                return None
            token = new_service_token(row["scope"])
            self.c.execute("UPDATE service_tokens SET token_hash=? WHERE id=?", (hash_secret(token), token_id))
        return token

    def revoke_token(self, token_id: int) -> bool:
        with self._tx():
            return self.c.execute("UPDATE service_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
                                  (time.time(), token_id)).rowcount == 1

    def list_tokens(self) -> list:
        return self.c.execute("SELECT id, name, scope, profile, created_at, last_used_at, revoked_at "
                              "FROM service_tokens ORDER BY id").fetchall()

    def authenticate(self, token: str) -> Optional[Service]:
        if not token.startswith(TOKEN_PREFIX):
            return None
        with self._tx():
            row = self.c.execute("SELECT * FROM service_tokens WHERE token_hash=? AND revoked_at IS NULL",
                                 (hash_secret(token),)).fetchone()
            if row is None:
                return None
            self.c.execute("UPDATE service_tokens SET last_used_at=? WHERE id=?", (time.time(), row["id"]))
        return Service(row["id"], row["name"], row["scope"], row["profile"])

    def seen(self, scope: str) -> Optional[float]:
        r = self.c.execute("SELECT MAX(last_used_at) AS t FROM service_tokens WHERE scope=? AND revoked_at IS NULL",
                           (scope,)).fetchone()
        return r["t"] if r else None

    def note_leader_alive(self, t: float) -> None:
        """The picker vouches that `hc` reports the leader live (see `leader_seen`)."""
        self.s.swap_flag(LEADER_ALIVE_FLAG, str(float(t)), t)

    def leader_seen(self) -> Optional[float]:
        """When the leader was last known alive: its own token use, or the picker's vouching.

        `seen("leader")` alone only moves when the leader talks to the bridge, and an idle
        leader never does — so the app's 5-minute "leader offline" test used to fire exactly
        while the leader was healthy and the queue empty. The picker ticks every 2 min and
        already asks `hc` about the leader, so it reports liveness instead of us inferring it
        from credential use. Both sources are honest; take the newer.
        """
        seen, beat = self.seen("leader"), self.s.get_flag(LEADER_ALIVE_FLAG)
        try:
            heart = float(beat) if beat is not None else None
        except ValueError:
            heart = None  # a hand-edited flag is not worth a 500
        stamps = [x for x in (seen, heart) if x is not None]
        return max(stamps) if stamps else None

    # leases --------------------------------------------------------------
    def lease(self, lease_id: str) -> Optional[sqlite3.Row]:
        return self.c.execute("SELECT * FROM kanban_leases WHERE id=?", (lease_id,)).fetchone()

    def live_lease(self) -> Optional[sqlite3.Row]:
        return self.c.execute("SELECT * FROM kanban_leases WHERE status IN ('offered','active') "
                              "ORDER BY claimed_at DESC LIMIT 1").fetchone()

    def lease_by_key(self, key: str) -> Optional[sqlite3.Row]:
        return self.c.execute("SELECT * FROM kanban_leases WHERE claim_key=?", (key,)).fetchone()

    def leases_for(self, task_id: str) -> list:
        return self.c.execute("SELECT * FROM kanban_leases WHERE task_id=? ORDER BY claimed_at", (task_id,)).fetchall()

    def claims_since(self, t: float) -> int:
        return self.c.execute("SELECT COUNT(*) AS n FROM kanban_leases WHERE claimed_at >= ?", (t,)).fetchone()["n"]

    def insert_lease(self, *, task_id: str, profile: str, claim_key: Optional[str], attempt: int, repo: str,
                     allowlist_sha: str, now: float) -> Optional[sqlite3.Row]:
        """The D32 guard is the partial unique index: a second live lease raises -> None."""
        lid = "l_" + secrets.token_hex(6)
        try:
            with self._tx():
                self.c.execute(
                    "INSERT INTO kanban_leases(id, task_id, profile, holder, status, lock, attempt, claim_key, "
                    "claimed_at, last_alive_at, last_progress_at, repo, allowlist_sha) "
                    "VALUES (?,?,?,?, 'offered', ?,?,?,?,?,?,?,?)",
                    (lid, task_id, profile, HOLDER, "kd:" + lid, attempt, claim_key, now, now, now, repo,
                     allowlist_sha))
        except sqlite3.IntegrityError:
            return None
        return self.lease(lid)

    def delete_lease(self, lease_id: str) -> None:
        self.c.execute("DELETE FROM kanban_leases WHERE id=? AND status='offered'", (lease_id,))

    def update_lease(self, lease_id: str, **fields) -> None:
        sets = ", ".join(f"{k}=?" for k in fields)
        self.c.execute(f"UPDATE kanban_leases SET {sets} WHERE id=?", (*fields.values(), lease_id))

    def end_lease(self, lease_id: str, status: str, reason: str, now: float) -> bool:
        with self._tx():
            return self.c.execute(
                "UPDATE kanban_leases SET status=?, end_reason=?, ended_at=? WHERE id=? AND status IN "
                "('offered','active')", (status, reason, now, lease_id)).rowcount == 1

    # idempotent lease calls ---------------------------------------------
    def call_result(self, lease_id: str, client_id: str) -> Optional[dict]:
        r = self.c.execute("SELECT op, response FROM kanban_lease_calls WHERE lease_id=? AND client_id=?",
                           (lease_id, client_id)).fetchone()
        return {"op": r["op"], "response": json.loads(r["response"])} if r else None

    def record_call(self, lease_id: str, client_id: str, op: str, response: dict) -> None:
        self.c.execute("INSERT OR IGNORE INTO kanban_lease_calls(lease_id, client_id, op, response, created_at) "
                       "VALUES (?,?,?,?,?)", (lease_id, client_id, op, json.dumps(response), time.time()))

    # gates ---------------------------------------------------------------
    def add_gate(self, *, task_id: str, lease_id: Optional[str], profile: str, kind: str, params: dict,
                 question: str, now: float) -> str:
        gid = "g_" + secrets.token_hex(6)
        with self._tx():
            # One open question per task: an older pending gate is superseded.
            self.c.execute("UPDATE kanban_gates SET status='superseded', decided_at=? WHERE task_id=? "
                           "AND status='pending'", (now, task_id))
            self.c.execute("INSERT INTO kanban_gates(id, task_id, lease_id, profile, kind, params, question, "
                           "status, asked_at) VALUES (?,?,?,?,?,?,?, 'pending', ?)",
                           (gid, task_id, lease_id, profile, kind, json.dumps(params, sort_keys=True), question,
                            now))
        return gid

    def gate(self, gid: str) -> Optional[sqlite3.Row]:
        return self.c.execute("SELECT * FROM kanban_gates WHERE id=?", (gid,)).fetchone()

    def pending_gate(self, task_id: str) -> Optional[sqlite3.Row]:
        return self.c.execute("SELECT * FROM kanban_gates WHERE task_id=? AND status='pending' "
                              "ORDER BY asked_at DESC LIMIT 1", (task_id,)).fetchone()

    def decide_gate(self, gid: str, status: str, by: str, now: float, content_hash: Optional[str] = None) -> bool:
        """R5: an approval records the task's content hash it was given against."""
        return self.c.execute("UPDATE kanban_gates SET status=?, decided_at=?, decided_by=?, content_hash=? "
                              "WHERE id=? AND status='pending'",
                              (status, now, by, content_hash, gid)).rowcount == 1

    def approved_gates(self, task_id: str) -> list:
        return self.c.execute("SELECT * FROM kanban_gates WHERE task_id=? AND status='approved' "
                              "AND kind IN ('merge','push','deploy','restart','hermes_config','other') "
                              "ORDER BY decided_at", (task_id,)).fetchall()

    def unfinished_merge(self, task_id: str) -> Optional[sqlite3.Row]:
        """The latest executed merge gate of a task whose merge was never followed by a completed
        lease (the lease ended between `gate-executed` and `complete`), else None. A task that
        completed after its merge and was later moved back to Ready is new work, not this."""
        g = self.c.execute("SELECT * FROM kanban_gates WHERE task_id=? AND kind='merge' AND status='executed' "
                           "AND result='merged' ORDER BY executed_at DESC LIMIT 1", (task_id,)).fetchone()
        if g is None:
            return None
        done = self.c.execute("SELECT 1 FROM kanban_leases WHERE task_id=? AND status='completed' AND ended_at >= ?",
                              (task_id, g["executed_at"])).fetchone()
        return None if done else g

    # phone view of a task (GET /kanban/tasks/{id} "dispatch") ---------------
    def task_dispatch(self, task_id: str, profile: str, failure_limit: Optional[int]) -> Optional[dict]:
        """The task's latest lease and its gate, or None if it never had a lease.

        gate = the open (pending) gate of the task, else the most recent gate raised on the
        latest lease, else None. Only ids, states, times and the validated gate params: never
        the question, the reason, notes or lane output."""
        lease = self.c.execute("SELECT * FROM kanban_leases WHERE task_id=? AND profile=? "
                               "ORDER BY claimed_at DESC, rowid DESC LIMIT 1", (task_id, profile)).fetchone()
        if lease is None:
            return None
        g = self.c.execute("SELECT * FROM kanban_gates WHERE task_id=? AND profile=? AND status='pending' "
                           "ORDER BY asked_at DESC, rowid DESC LIMIT 1", (task_id, profile)).fetchone()
        if g is None:
            g = self.c.execute("SELECT * FROM kanban_gates WHERE lease_id=? AND profile=? "
                               "ORDER BY asked_at DESC, rowid DESC LIMIT 1", (lease["id"], profile)).fetchone()
        return {
            "lease": {"id": lease["id"], "status": lease["status"], "attempt": lease["attempt"],
                      "failure_limit": failure_limit, "holder": lease["holder"], "lane_name": lease["lane_name"],
                      "branch": lease["branch"], "repo": lease["repo"], "last_alive_at": lease["last_alive_at"],
                      "last_progress_at": lease["last_progress_at"],
                      "cancel_requested": lease["cancel_requested_at"] is not None},
            "gate": None if g is None else {
                "id": g["id"], "kind": g["kind"], "status": g["status"], "params": json.loads(g["params"]),
                "asked_at": g["asked_at"], "decided_at": g["decided_at"]},
        }

    def mark_executed(self, gid: str, result: str, now: float) -> None:
        self.c.execute("UPDATE kanban_gates SET status='executed', executed_at=?, result=? WHERE id=? "
                       "AND status='approved'", (now, result, gid))


# ------------------------------------------------------------------ gates
def validate_params(kind: str, params: Any) -> dict:
    """Per-kind params (v1 §3.8). Raises ValueError naming the field, never its value."""
    if not isinstance(params, dict):
        raise ValueError("params must be an object")

    def s(key: str, rx: re.Pattern = REF_RE, maximum: int = 100) -> str:
        v = params.get(key)
        if not isinstance(v, str) or not v or len(v) > maximum or not rx.match(v):
            raise ValueError(f"params.{key} is missing or malformed")
        return v

    if kind == "merge":
        commits = params.get("commits")
        if not isinstance(commits, int) or isinstance(commits, bool) or not 1 <= commits <= 10000:
            raise ValueError("params.commits must be a positive count")
        out = {"repo": s("repo", NAME_RE, 64), "branch": s("branch"), "into": s("into"),
               "head_sha": s("head_sha", SHA_RE, 40), "commits": commits}
        if set(params) - set(out):
            raise ValueError("unknown params for merge")
        return out
    if kind == "push":
        out = {"repo": s("repo", NAME_RE, 64), "ref": s("ref"), "remote": s("remote")}
        if set(params) - set(out):
            raise ValueError("unknown params for push")
        return out
    if kind in ("deploy", "restart", "hermes_config"):
        what = params.get("what")
        if not isinstance(what, str) or not what.strip() or len(what) > 200:
            raise ValueError("params.what must be 1..200 characters")
        if set(params) - {"what"}:
            raise ValueError(f"unknown params for {kind}")
        return {"what": what.strip()}
    if kind == "other":
        if params:
            raise ValueError("other takes no params")
        return {}
    raise ValueError("kind must be one of " + ", ".join(GATE_KINDS))


def compose_question(kind: str, params: dict, reason: str, *, task_id: str) -> str:
    """The bridge's words for what is being approved, then the lane's reason as a quote."""
    if kind == "merge":
        head = f"Merge {params['branch']} ({params['commits']} commit{'s' if params['commits'] != 1 else ''}, " \
               f"head {params['head_sha'][:7]}) into {params['into']} in {params['repo']}?"
    elif kind == "push":
        head = f"Push {params['ref']} to {params['remote']} in {params['repo']}? (The dispatcher never pushes: " \
               "approving lets the task finish with the exact command for t4/the owner.)"
    elif kind in ("deploy", "restart", "hermes_config"):
        label = {"deploy": "Deploy", "restart": "Restart", "hermes_config": "Change Hermes config"}[kind]
        head = f"{label}: {params['what']}? (The dispatcher never does this itself: approving lets the task " \
               "finish with the exact command for t4/the owner.)"
    else:
        head = "The lane has a question."
    q = f"{head} Lane says: {reason}"
    return q[:1000]
