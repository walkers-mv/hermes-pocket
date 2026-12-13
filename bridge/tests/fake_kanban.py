"""An in-process fake of the kanban sidecar (native/kanban_sidecar.py) for contract tests.

It models the native verbs the sidecar uses (kanban_db.py 0.19.0: create_task, block_task
with the recurrence breaker, unblock_task, schedule_task, complete_task, archive_task,
link/unlink with cycle check and demotion, recompute_ready, add_comment, assign_task) and
the sidecar's own derivations (lanes, moved_at, question, blocked_at, notes facts).

tests/test_kanban.py runs the SAME v1 contract suite against this fake and against the
real sidecar on a temp board, so a divergence between the two fails a test.
"""

from __future__ import annotations

import itertools
import secrets
import time
from typing import Any, Callable, Optional

from hermes_mobile_bridge.native_kanban import NativeRefused, NativeUnavailable

LANES = ("triage", "todo", "ready", "running", "blocked", "done")
LANE_OF = {"triage": "triage", "todo": "todo", "scheduled": "todo", "ready": "ready",
           "running": "running", "review": "running", "blocked": "blocked", "done": "done"}
MOVE_KINDS = {"created", "claimed", "blocked", "block_loop_detected", "dependency_wait", "unblocked",
              "promoted", "promoted_manual", "reclaimed", "completed", "status", "archived", "scheduled",
              "specified", "stale", "timed_out", "gave_up", "crashed", "spawn_failed", "claim_rejected"}
DEPENDENT_TODO_AUTOPROMOTE = False  # D38: keep it parked (sidecar has the same switch)
APP_CREATOR = "hermes-mobile:"


class FakeNativeKanban:
    def __init__(self, clock: Optional[Callable[[], float]] = None):
        self.clock = clock or time.time
        self.tasks: dict[str, dict] = {}
        self.events: list[dict] = []
        self.links: dict[tuple[str, str], int] = {}  # (parent, child) -> order
        self.comments: list[dict] = []
        self.runs: list[dict] = []
        self.profiles = {"default"}
        self.safety = {"auto_decompose": False, "max_spawn": 0, "dispatch_in_gateway": True, "readable": True}
        self.gate = {"ok": True, "version": "0.19.0", "problems": []}
        self.down = False
        self.calls: list[str] = []
        self._ids = itertools.count(1)

    # ---------------------------------------------------------- plumbing
    def status(self) -> dict:
        return {"state": "running", "version": "0.19.0", "problems": []}

    async def aclose(self) -> None:
        pass

    async def call(self, op: str, **args: Any) -> Any:
        self.calls.append(op)
        if self.down:
            raise NativeUnavailable("down")
        if not self.gate["ok"] and op != "schema_check":
            raise NativeRefused("schema_mismatch", "native kanban schema check failed")
        fn = getattr(self, "op_" + op, None)
        if fn is None:
            raise NativeRefused("unknown_op", "no such op")
        return fn(**args)

    def now(self) -> int:
        return int(self.clock())

    def ev(self, tid: str, kind: str, payload: Optional[dict] = None, run_id=None) -> None:
        self.events.append({"id": next(self._ids), "task_id": tid, "kind": kind, "payload": payload or {},
                            "created_at": self.now(), "run_id": run_id})

    def row(self, tenant: str, tid) -> dict:
        t = self.tasks.get(tid) if isinstance(tid, str) else None
        if t is None or t["status"] == "archived" or not self._in(t, tenant):
            raise NativeRefused("task_not_found", "no such task")
        return t

    @staticmethod
    def _in(t: dict, tenant: str) -> bool:
        return t["tenant"] == tenant or (tenant == "default" and t["tenant"] in (None, "default"))

    def parents(self, tid: str) -> list[dict]:
        return [self.tasks[p] for (p, c) in self.links if c == tid]

    def open_parents(self, tid: str) -> bool:
        return any(p["status"] != "done" for p in self.parents(tid))

    def require_safe(self) -> None:
        if self.safety["auto_decompose"]:
            raise NativeRefused("native_kanban_unsafe", "kanban.auto_decompose is on")

    def assignee(self, raw):
        if raw is None:
            return None
        if raw in self.profiles:
            raise NativeRefused("assignee_is_profile", "that assignee is a Hermes profile")
        return raw

    # ---------------------------------------------------------- native verbs
    def _end_or_synth_run(self, t: dict, outcome: str, reason) -> None:
        if t.get("run") is not None:
            r = t.pop("run")
            r.update(outcome=outcome, status=outcome, ended_at=float(self.now()))
        elif reason:
            self.runs.append({"id": next(self._ids), "task_id": t["id"], "outcome": outcome, "status": outcome,
                              "started_at": float(self.now()), "ended_at": float(self.now())})

    def block(self, t: dict, reason, kind) -> bool:
        if t["status"] not in ("running", "ready"):
            return False
        rec = t["block_recurrences"] + 1 if t["block_kind"] == kind else 1
        t["claim_lock"] = None
        t["block_kind"] = kind
        self._end_or_synth_run(t, "blocked", reason)
        if rec >= 2:
            t["status"], t["block_recurrences"] = "triage", rec
            self.ev(t["id"], "block_loop_detected", {"reason": reason, "kind": kind, "recurrences": rec})
        else:
            t["status"], t["block_recurrences"] = "blocked", rec
            self.ev(t["id"], "blocked", {"reason": reason, "kind": kind, "recurrences": rec})
        return True

    def unblock(self, t: dict) -> bool:
        if t["status"] not in ("blocked", "scheduled"):
            return False
        t["status"] = "todo" if self.open_parents(t["id"]) else "ready"
        self.ev(t["id"], "unblocked", {"status": "todo"} if t["status"] == "todo" else None)
        return True

    def schedule(self, t: dict) -> bool:
        if t["status"] not in ("todo", "ready", "running", "blocked"):
            return False
        t["status"], t["claim_lock"] = "scheduled", None
        self._end_or_synth_run(t, "scheduled", None)
        self.ev(t["id"], "scheduled", {"reason": None})
        return True

    def complete(self, t: dict) -> bool:
        if t["status"] not in ("running", "ready", "blocked"):
            return False
        t.update(status="done", claim_lock=None, block_kind=None, block_recurrences=0)
        self._end_or_synth_run(t, "completed", None)
        self.ev(t["id"], "completed", {"result_len": 0, "summary": None})
        self.recompute()
        return True

    def direct(self, t: dict, new: str, *, check_parents: bool = True) -> bool:
        if new == "ready" and check_parents and self.open_parents(t["id"]):
            return False
        prev = t["status"]
        t["status"] = new
        if new != "running":
            t["claim_lock"] = None
            if prev == "running" and t.get("run") is not None:
                self._end_or_synth_run(t, "reclaimed", None)
        self.ev(t["id"], "status", {"status": new})
        if prev in ("done", "archived") and new not in ("done", "archived"):
            for (p, c) in list(self.links):
                if p == t["id"] and self.tasks[c]["status"] == "ready":
                    self.tasks[c]["status"] = "todo"
                    self.ev(c, "status", {"status": "todo", "reason": "parent_reopened", "parent": p})
        if new in ("done", "ready"):
            self.recompute()
        return True

    def _sticky(self, tid: str) -> bool:
        last = [e for e in self.events if e["task_id"] == tid and e["kind"] in ("blocked", "unblocked")]
        return bool(last) and last[-1]["kind"] == "blocked"

    def recompute(self) -> int:
        n = 0
        for t in self.tasks.values():
            if t["status"] not in ("todo", "blocked"):
                continue
            if t["status"] == "blocked" and self._sticky(t["id"]):
                continue
            if all(p["status"] in ("done", "archived") for p in self.parents(t["id"])):
                t["status"] = "ready"
                self.ev(t["id"], "promoted")
                n += 1
        return n

    def park(self, ids) -> None:
        if DEPENDENT_TODO_AUTOPROMOTE:
            return
        for tid in ids:
            t = self.tasks.get(tid)
            if t and t["status"] == "todo" and (t["created_by"] or "").startswith(APP_CREATOR):
                self.schedule(t)

    def children(self, tid: str) -> list:
        return [c for (p, c) in self.links if p == tid]

    # ---------------------------------------------------------- facts
    def facts(self, t: dict) -> dict:
        evs = [e for e in self.events if e["task_id"] == t["id"]]
        moves = [e for e in evs if e["kind"] in MOVE_KINDS]
        real = [e for e in moves if not (e["kind"] == "blocked" and e["payload"].get("replaced"))]
        created = float(t["created_at"])
        moved = float(real[-1]["created_at"]) if real else created
        updated = max([float(e["created_at"]) for e in evs] + [created, moved])
        blocked_at = question = None
        if t["status"] == "blocked":
            if real and real[-1]["kind"] == "blocked":
                blocked_at = float(real[-1]["created_at"])
                last = [e for e in moves if e["kind"] == "blocked"][-1]
                reason = last["payload"].get("reason")
                if isinstance(reason, str) and reason.strip():
                    question = {"text": reason, "asked_at": float(last["created_at"])}
            else:
                blocked_at = moved
        ps = self.parents(t["id"])
        hb = None
        if t["assignee"] == "kd":
            hbs = [e for e in evs if e["kind"] == "heartbeat" and e["payload"].get("note")]
            hb = hbs[-1]["payload"]["note"] if hbs else None
        return {"id": t["id"], "lane": LANE_OF.get(t["status"], "triage"), "status": t["status"],
                "title": t["title"], "assignee": t["assignee"], "created_by": t["created_by"],
                "tenant": t["tenant"], "workspace_kind": t["workspace_kind"], "workspace_path": t["workspace_path"],
                "created_at": created, "updated_at": updated, "moved_at": moved, "blocked_at": blocked_at,
                "question": question, "heartbeat_note": hb,
                "loop_broken": t["status"] == "triage" and bool(real) and real[-1]["kind"] == "block_loop_detected",
                "block_kind": t["block_kind"], "claim_lock": t["claim_lock"],
                "deps": len(ps), "deps_open": sum(p["status"] != "done" for p in ps),
                "move_seq": real[-1]["id"] if real else 0, "move_kind": real[-1]["kind"] if real else None}

    # ---------------------------------------------------------- ops
    def op_schema_check(self) -> dict:
        return dict(self.gate)

    def op_safety(self) -> dict:
        return dict(self.safety)

    def op_profile_exists(self, name: str) -> dict:
        return {"exists": name in self.profiles}

    def op_board_counts(self, tenant: str) -> dict:
        counts = {ln: 0 for ln in LANES}
        needs = 0
        for t in self.tasks.values():
            if self._in(t, tenant) and t["status"] in LANE_OF:
                counts[LANE_OF[t["status"]]] += 1
                if t["status"] == "blocked" and self.facts(t)["question"] is not None:
                    needs += 1
        return {"counts": counts, "needs_you": needs}

    def op_list_lane(self, tenant: str, lane: str, limit: int = 50, before=None) -> dict:
        if lane not in LANES:
            raise NativeRefused("invalid_lane", "unknown lane")
        fs = [self.facts(t) for t in self.tasks.values() if self._in(t, tenant) and LANE_OF.get(t["status"]) == lane]
        fs.sort(key=lambda f: (f["moved_at"], f["id"]), reverse=True)
        if before:
            fs = [f for f in fs if (f["moved_at"], f["id"]) < (float(before[0]), before[1])]
        return {"items": fs[:limit]}

    def _comments(self, tid: str) -> list[dict]:
        return [c for c in self.comments if c["task_id"] == tid]

    @staticmethod
    def _c(c: dict) -> dict:
        return {"id": c["id"], "author": c["author"], "body": c["body"], "created_at": c["created_at"]}

    def op_get_detail(self, tenant: str, id: str, comments_limit: int = 200) -> dict:
        t = self.row(tenant, id)
        links = []
        for typ in ("depends_on", "blocks"):
            found = []
            for (p, c), order in self.links.items():
                other = p if typ == "depends_on" and c == t["id"] else c if typ == "blocks" and p == t["id"] else None
                if other is None:
                    continue
                o = self.tasks[other]
                if o["status"] == "archived" or not self._in(o, tenant):
                    continue
                found.append((order, o["id"], {"type": typ, "task": {"id": o["id"], "title": o["title"],
                                                                     "lane": LANE_OF.get(o["status"], "triage")}}))
            found.sort(key=lambda x: (x[0], x[1]), reverse=True)
            links += [f[2] for f in found]
        runs = [r for r in self.runs if r["task_id"] == t["id"]]
        runs_out = [{"id": r["id"], "n": n, "outcome": r["outcome"] or r["status"], "started_at": r["started_at"],
                     "ended_at": r["ended_at"]} for n, r in enumerate(runs, 1)][::-1]
        cs = self._comments(t["id"])
        return {"task": self.facts(t), "links": links, "runs": runs_out,
                "comments": [self._c(c) for c in cs[-comments_limit:]],
                "comments_truncated": len(cs) > comments_limit}

    def op_comments(self, tenant: str, id: str, limit: int = 50, before=None) -> dict:
        t = self.row(tenant, id)
        cs = [c for c in self._comments(t["id"]) if before is None or c["id"] < before]
        return {"items": [self._c(c) for c in cs[-limit:]], "more": len(cs) > limit}

    def op_create(self, tenant: str, title: str, lane: str = "triage", assignee=None, created_by=None,
                  idempotency_key=None) -> dict:
        self.require_safe()
        if lane == "running":
            raise NativeRefused("running_is_dispatcher_only", "only the dispatcher moves a task to Running")
        a = self.assignee(assignee)
        if idempotency_key:
            for t in self.tasks.values():
                if t["idempotency_key"] == idempotency_key and t["status"] != "archived":
                    return {"id": t["id"], "existed": True}
        tid = "t_" + secrets.token_hex(4)
        status = "triage" if lane == "triage" else "ready"
        self.tasks[tid] = {"id": tid, "title": title.strip(), "assignee": a, "status": status,
                           "created_by": created_by or "hermes-mobile", "created_at": self.now(), "tenant": tenant,
                           "workspace_kind": "scratch", "workspace_path": None, "claim_lock": None,
                           "block_kind": None, "block_recurrences": 0, "idempotency_key": idempotency_key}
        self.ev(tid, "created", {"status": status})
        if lane not in ("triage", "ready"):
            self._move(tenant, tid, lane, None)
        return {"id": tid, "existed": False}

    def op_edit(self, tenant: str, id: str, **a) -> dict:
        self.require_safe()
        t = self.row(tenant, id)
        if "title" in a:
            t["title"] = a["title"].strip()
            self.ev(t["id"], "edited")
        if "assignee" in a:
            new = self.assignee(a["assignee"])
            if t["claim_lock"] is not None and t["status"] == "running":
                raise NativeRefused("task_running", "a running task can't be reassigned")
            t["assignee"] = new
            self.ev(t["id"], "assigned", {"assignee": new})
        return {"id": t["id"]}

    def _move(self, tenant: str, tid: str, lane: str, question) -> None:
        t = self.row(tenant, tid)
        cur = LANE_OF.get(t["status"])
        if lane == cur:
            if lane == "blocked" and question:
                self.ev(tid, "blocked", {"reason": question, "kind": "needs_input", "replaced": True})
            return
        if lane == "running":
            raise NativeRefused("running_is_dispatcher_only", "only the dispatcher moves a task to Running")
        if lane == "ready":
            if self.open_parents(tid):
                raise NativeRefused("dependency_open", "a task it depends on isn't done")
            ok = self.unblock(t) if t["status"] in ("blocked", "scheduled") else self.direct(t, "ready")
        elif lane == "triage":
            ok = self.direct(t, "triage")
        elif lane == "todo":
            if DEPENDENT_TODO_AUTOPROMOTE and self.open_parents(tid):
                ok = self.direct(t, "todo")
            else:
                if t["status"] not in ("todo", "ready", "running", "blocked"):
                    self.direct(t, "todo")
                ok = self.schedule(t)
        elif lane == "blocked":
            if t["status"] not in ("running", "ready"):
                self.direct(t, "ready", check_parents=False)
            ok = self.block(t, question, "needs_input" if question else None)
        elif lane == "done":
            if t["status"] not in ("running", "ready", "blocked"):
                self.direct(t, "ready", check_parents=False)
            ok = self.complete(t)
        else:
            raise NativeRefused("invalid_lane", "unknown lane")
        if not ok:
            raise NativeRefused("transition_refused", "Hermes refused that move")

    def op_move(self, tenant: str, id: str, lane: str, question=None) -> dict:
        self.require_safe()
        self._move(tenant, id, lane, question.strip() if question else None)
        self.park([id, *self.children(id)])
        return {"id": id}

    def op_resolve(self, tenant: str, id: str, choice: str, author: str) -> dict:
        self.require_safe()
        t = self.row(tenant, id)
        if t["status"] != "blocked" or self.facts(t)["question"] is None:
            raise NativeRefused("no_pending_question", "this task is not waiting on an answer")
        self.unblock(t) if choice == "approve" else self.direct(t, "triage")
        self.park([t["id"]])
        c = self._add_comment(t["id"], author, "Approved" if choice == "approve" else "Denied")
        return {"id": t["id"], "comment_id": c["id"]}

    def op_archive(self, tenant: str, id: str) -> dict:
        t = self.row(tenant, id)
        t.update(status="archived", claim_lock=None)
        self.ev(t["id"], "archived")
        return {"id": t["id"]}

    def _cycle(self, parent: str, child: str) -> bool:
        stack, seen = [child], set()
        while stack:
            n = stack.pop()
            if n == parent:
                return True
            if n in seen:
                continue
            seen.add(n)
            stack += [c for (p, c) in self.links if p == n]
        return False

    def op_link(self, tenant: str, parent: str, child: str) -> dict:
        self.require_safe()
        c = self.row(tenant, child)
        try:
            p = self.row(tenant, parent)
        except NativeRefused:
            raise NativeRefused("link_target_not_found", "no such task") from None
        if (p["id"], c["id"]) in self.links:
            return {"created": False}
        if self._cycle(p["id"], c["id"]):
            raise NativeRefused("link_cycle", "that link would make a cycle")
        self.links[(p["id"], c["id"])] = next(self._ids)
        if p["status"] != "done" and c["status"] == "ready":
            c["status"] = "todo"
        self.ev(c["id"], "linked", {"parent": p["id"], "child": c["id"]})
        self.park([c["id"]])
        return {"created": True}

    def op_unlink(self, tenant: str, parent: str, child: str) -> dict:
        c = self.row(tenant, child)
        try:
            p = self.row(tenant, parent)
        except NativeRefused:
            raise NativeRefused("task_not_found", "no such link") from None
        if self.links.pop((p["id"], c["id"]), None) is None:
            raise NativeRefused("task_not_found", "no such link")
        self.ev(c["id"], "unlinked", {"parent": p["id"], "child": c["id"]})
        self.recompute()
        self.park([c["id"]])
        return {"removed": True}

    def _add_comment(self, tid: str, author: str, body: str) -> dict:
        c = {"id": next(self._ids), "task_id": tid, "author": author, "body": body.strip(),
             "created_at": float(self.now())}
        self.comments.append(c)
        self.ev(tid, "commented", {"author": author, "len": len(body)})
        return c

    def op_comment(self, tenant: str, id: str, author: str, body: str) -> dict:
        t = self.row(tenant, id)
        return self._c(self._add_comment(t["id"], author, body))

    # ---------------------------------------------------------- dispatch ops (P1b)
    def safety_ok(self) -> bool:
        return not self.safety["auto_decompose"] and self.safety["max_spawn"] == 0

    def locked(self, tenant, tid, lock) -> dict:
        t = self.row(tenant, tid)
        if not isinstance(lock, str) or not lock.startswith("kd:"):
            raise NativeRefused("invalid_request", "bad lock")
        if t["status"] != "running" or t["claim_lock"] != lock:
            raise NativeRefused("lock_lost", "the claim is gone")
        return t

    def op_candidates(self, tenant: str) -> dict:
        fs = [self.facts(t) for t in self.tasks.values() if self._in(t, tenant) and t["status"] == "ready"
              and t["assignee"] == "kd" and t["claim_lock"] is None]
        fs.sort(key=lambda f: (f["moved_at"], f["id"]))
        return {"items": fs}

    def op_claim(self, tenant: str, id: str, lock: str, ttl: int = 900) -> dict:
        if not self.safety_ok():
            raise NativeRefused("native_kanban_unsafe", "kanban config would let Hermes start work on its own")
        if "kd" in self.profiles:
            raise NativeRefused("assignee_is_profile", "a Hermes profile named kd exists")
        t = self.row(tenant, id)
        if t["assignee"] != "kd":
            raise NativeRefused("not_dispatchable", "not assigned to kd")
        if t["status"] != "ready" or t["claim_lock"] is not None:
            return {"claimed": False}
        if any(p["status"] not in ("done", "archived") for p in self.parents(id)):
            t["status"] = "todo"
            self.ev(id, "claim_rejected", {"reason": "parents_not_done"})
            return {"claimed": False}
        run = {"id": next(self._ids), "task_id": id, "outcome": None, "status": "running",
               "started_at": float(self.now()), "ended_at": None}
        self.runs.append(run)
        t.update(status="running", claim_lock=lock, run=run, expires=self.now() + ttl)
        self.ev(id, "claimed", {"lock": lock, "run_id": run["id"]}, run_id=run["id"])
        return {"claimed": True, "run_id": run["id"]}

    def op_heartbeat(self, tenant: str, id: str, lock: str, note=None, ttl: int = 900) -> dict:
        try:
            t = self.locked(tenant, id, lock)
        except NativeRefused as e:
            if e.code == "lock_lost":
                return {"held": False}
            raise
        t["expires"] = self.now() + ttl
        self.ev(id, "heartbeat", {"note": note} if note else None, run_id=t["run"]["id"])
        return {"held": True}

    def op_block(self, tenant: str, id: str, kind: str, reason: str, lock=None) -> dict:
        if lock is not None:
            t = self.locked(tenant, id, lock)
        else:
            t = self.row(tenant, id)
            if t["status"] != "ready":
                raise NativeRefused("transition_refused", "Hermes refused that move")
        self.block(t, reason, kind)
        return {"lane": LANE_OF[t["status"]]}

    def op_complete(self, tenant: str, id: str, lock: str, summary: str, metadata=None) -> dict:
        t = self.locked(tenant, id, lock)
        self.complete(t)
        return {"lane": "done"}

    def op_release(self, tenant: str, id: str, lock: str, to: str) -> dict:
        t = self.locked(tenant, id, lock)
        if not self.direct(t, to):
            self.direct(t, "triage")
        return {"lane": LANE_OF[t["status"]]}

    def op_run_events(self, tenant: str, id: str, run_id: int) -> dict:
        self.row(tenant, id)
        return {"items": [{"id": e["id"], "kind": e["kind"], "text": e["payload"].get("note"),
                           "created_at": float(e["created_at"])} for e in self.events
                          if e["task_id"] == id and e.get("run_id") == run_id
                          and not (e["kind"] == "heartbeat" and not e["payload"].get("note"))]}

    def reclaim_expired(self) -> int:
        """Stand-in for kanban_db.release_stale_claims (the gateway's TTL reclaim)."""
        n = 0
        for t in self.tasks.values():
            if t["status"] == "running" and t.get("expires") is not None and t["expires"] < self.now():
                t.update(status="ready", claim_lock=None)
                self._end_or_synth_run(t, "reclaimed", None)
                self.ev(t["id"], "reclaimed")
                n += 1
        return n
