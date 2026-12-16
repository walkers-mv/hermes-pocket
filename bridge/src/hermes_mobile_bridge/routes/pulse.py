"""RD-B1 Pulse: GET /pulse, one cheap aggregation for the Chats header and the Work tab.

Built from the same internal functions as the routes it summarises, never copies of
their logic: approvals = chat.approval_items (GET /approvals, RD-B2), running =
chat.running_items (GET /runs?active=1, RD-B4), blocked = kanban.kanban_needs_you (the
board's needs-you count and blocked lane), today = the notifications store query
(GET /notifications), up_next = jobs.job_call (GET /jobs).

Polled every 10 s per open phone, so: bridge memory and SQLite only, except the kanban
sidecar (local, already serialised) and Hermes's job list, which is cached per profile
for JOBS_TTL_S. A failing part degrades to empty plus a code in `errors`, never a 5xx
for the whole pulse. Logs carry counts only.
"""

from __future__ import annotations

import asyncio
import math
import os
import time
from datetime import datetime
from typing import Any, Optional

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse

from .. import notify
from ..db import Principal
from .common import Ctx, _err, log

CAP_DEFAULT, CAP_MAX = 3, 10
TODAY_KINDS = ("brief", "alert", "job_failed", "run_finished")
JOBS_TTL_S = 30.0        # a good job list is reused this long...
JOBS_FAIL_TTL_S = 10.0   # ...a failed fetch this long (a hanging Hermes isn't asked every poll)
JOBS_WAIT_S = 5.0
KANBAN_WAIT_S = 3.0
UNREAD_CAP = 999


def job_epoch(v: Any) -> Optional[float]:
    """Hermes's next_run_at (ISO 8601, naive = the box's local time, or epoch s) -> epoch s."""
    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
        return float(v)
    if not isinstance(v, str) or not v:
        return None
    try:
        dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.timestamp()  # naive: local time, as Hermes's scheduler means it


def up_next(jobs: list, now: float, since: float, cap: int) -> list[dict]:
    """Enabled jobs due in [now, since + 1 day), soonest first."""
    out = []
    for j in jobs:
        if not isinstance(j, dict) or not isinstance(j.get("id"), str):
            continue
        if j.get("state") == "paused" or j.get("enabled") is False:
            continue
        t = job_epoch(j.get("next_run_at"))
        if t is None or not (now <= t < since + 86400):
            continue
        name = j.get("name") if isinstance(j.get("name"), str) and j["name"].strip() else j["id"]
        out.append({"job_id": j["id"], "name": name[:200], "next_run_at": int(t), "enabled": True})
    out.sort(key=lambda x: (x["next_run_at"], x["job_id"]))
    return out[:cap]


def build(ctx: Ctx) -> APIRouter:
    state, store = ctx.state, ctx.store
    principal, job_call = ctx.principal, ctx.job_call
    approval_items, running_items = ctx.approval_items, ctx.running_items
    kanban_needs_you, KanbanNativeError = ctx.kanban_needs_you, ctx.KanbanNativeError
    router = APIRouter()
    jobs_cache: dict[str, tuple[float, Optional[list]]] = {}  # profile -> (fetched at, jobs | None)

    async def jobs_of(p: Principal) -> Optional[list]:
        """Hermes's job list for the profile (cached), or None when it can't be had."""
        now = time.monotonic()
        hit = jobs_cache.get(p.profile)
        if hit is not None and now - hit[0] < (JOBS_TTL_S if hit[1] is not None else JOBS_FAIL_TTL_S):
            return hit[1]
        try:
            body = await asyncio.wait_for(job_call(p, "GET", params={"include_disabled": "true"}), JOBS_WAIT_S)
        except asyncio.TimeoutError:
            body = None
        jobs = body.get("jobs") if isinstance(body, dict) else None
        jobs = jobs if isinstance(jobs, list) else None
        jobs_cache[p.profile] = (time.monotonic(), jobs)
        return jobs

    def kanban_absent() -> bool:
        native = getattr(state, "kanban_native", None)
        if native is None:
            return True
        py = getattr(native, "python", None)  # the real client: Hermes's interpreter must exist
        return isinstance(py, str) and not os.path.exists(py)

    async def blocked_of(p: Principal, cap: int) -> tuple[list[dict], int, Optional[str]]:
        if kanban_absent():
            return [], 0, None
        try:
            cards, total = await asyncio.wait_for(kanban_needs_you(p, cap), KANBAN_WAIT_S)
        except (KanbanNativeError, asyncio.TimeoutError):
            return [], 0, "kanban_unavailable"
        items = [{"task_id": c["id"], "title": c["title"],
                  "question": c["question"]["text"] if isinstance(c.get("question"), dict) else None}
                 for c in cards]
        return items, total, None

    @router.get("/pulse")
    async def pulse(since: Optional[str] = None, cap: Optional[str] = None, p: Principal = Depends(principal)):
        """?since=<epoch s, default 24 h ago>&cap=<1..10, default 3> -> {needs_you, running,
        today, up_next, counts, errors}."""
        now = state.clock()
        try:
            since_f = float(since) if since not in (None, "") else now - 86400
            n = int(cap) if cap not in (None, "") else CAP_DEFAULT
        except ValueError:
            return _err(400, "invalid_request", "since must be epoch seconds, cap an integer")
        if not math.isfinite(since_f) or since_f < 0:
            return _err(400, "invalid_request", "since must be epoch seconds")
        if not 1 <= n <= CAP_MAX:
            return _err(400, "invalid_request", f"cap must be 1..{CAP_MAX}")
        errors: list[str] = []

        _, approvals = await approval_items(p)
        running = await running_items(p)
        blocked, blocked_total, kerr = await blocked_of(p, n)
        if kerr:
            errors.append(kerr)
        rows = store.list_notifications(p.user_id, kinds=TODAY_KINDS, since_ge=since_f, limit=n)
        today = [notify.public(r, now) for r in rows[:n]]
        jobs = await jobs_of(p)
        if jobs is None:
            errors.append("jobs_unavailable")
        nxt = up_next(jobs or [], now, since_f, n)
        unread = store.count_unread_notifications(p.user_id, UNREAD_CAP)

        log.info("pulse approvals=%s running=%s blocked=%s today=%s up_next=%s errors=%s",
                 len(approvals), len(running), blocked_total, len(today), len(nxt), ",".join(errors) or "-")
        body = {
            "needs_you": {"approvals": approvals[:n], "approvals_total": len(approvals),
                          "blocked": blocked, "blocked_total": blocked_total},
            "running": {"items": running[:n], "total": len(running)},
            "today": {"items": today},
            "up_next": nxt,
            "counts": {"unread": unread, "approvals": len(approvals), "running": len(running),
                       "blocked": blocked_total},
            "errors": errors,
        }
        return JSONResponse(body, headers={"Cache-Control": "no-store"})

    return router
