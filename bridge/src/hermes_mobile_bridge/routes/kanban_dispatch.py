"""KANBAN dispatcher routes (docs/design/kanban-dispatcher.md v1 §3, amended by v2 §2.4-2.5).

Two surfaces:
- SERVICE routes `/internal/kanban/*`: loopback only (same rule as /internal/notify), a
  service token (`hms_picker_…` / `hms_leader_…`) with the scope the table in v1 §3.2 gives,
  never a device token. Every lease route acts on a lease, never on an arbitrary task.
- PHONE routes (device auth): the dispatch status + kill switch, stop, credential revoke,
  a native run's timeline.

The native claim (lock `kd:<lease>`), heartbeat, block, complete and release go through the
sidecar. The bridge decides eligibility from ITS OWN records only (P1b item 1): the app
opt-in (`@kd` set through the app) and the owner's explicit Ready (the native move event the
adapter recorded), never native status alone. Approvals live in `kanban_gates`, written by
the phone's approve route, never inferred from a native unblock (v2.5).

Logs: metadata only (`kd <op> lease=… task=… status=…`). Never note text, questions,
summaries, titles, workspace paths, or a token beyond its `hms_` prefix.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import ipaddress
import json
import re
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import kanban as kanban_mod
from .. import kanban_dispatch as kd
from ..agent import _git_dir as git_dir, _read_ref as read_ref
from ..db import Principal
from ..native_kanban import NativeRefused, NativeUnavailable
from .common import Ctx, log

NO_STORE = {"Cache-Control": "no-store"}
TIMELINE = "kd-leader"
PICKER = "hermes-picker"
ENDINGS = {  # lease-ending call -> (lease status, end_reason) it leaves behind
    ("gate", None): ("gated", "gate"),
    ("complete", None): ("completed", "completed"),
    ("release", "failed"): ("released", "failed"),
    ("release", "handoff_failed"): ("released", "handoff_failed"),
    ("release", "leader_restart"): ("released", "leader_restart"),
    ("release", "cancelled"): ("cancelled", "cancelled"),
    ("release", "gate_violation"): ("released", "gate_violation"),
}


class Fail(Exception):
    def __init__(self, status: int, code: str, message: str, **extra):
        super().__init__(code)
        self.status, self.code, self.message, self.extra = status, code, message, extra


def _json(payload: Any, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status, headers=NO_STORE)


def _fail(e: Fail) -> JSONResponse:
    return _json({"error": {"code": e.code, "message": e.message, **e.extra}}, e.status)


def build(ctx: Ctx) -> APIRouter:
    state, store, settings = ctx.state, ctx.store, ctx.settings
    principal, require_admin = ctx.principal, ctx.require_admin
    ds = kd.DispatchStore(store)
    allow = kd.AllowlistFile(settings.dispatch_config)
    state.dispatch_store, state.dispatch_allow = ds, allow
    dlock = asyncio.Lock()  # one dispatch step at a time (claim, sweep, lease calls)
    router = APIRouter()

    def now() -> float:
        return float(state.clock())

    async def native(op: str, **args: Any) -> Any:
        try:
            return await state.kanban_native.call(op, **args)
        except NativeUnavailable:
            raise Fail(503, "native_kanban_unavailable", "Kanban unavailable") from None
        except NativeRefused as exc:
            if exc.code == "native_kanban_unsafe":
                raise Fail(423, "dispatch_disabled", "dispatch is off", reason="native_unsafe") from None
            if exc.code == "lock_lost":
                raise Fail(409, "lease_not_active", "the native claim is gone") from None
            if exc.code == "task_not_found":
                raise Fail(404, "task_not_found", "no such task") from None
            raise Fail(409, exc.code, "Hermes refused that step") from None

    # ------------------------------------------------------------ auth
    def loopback_only(request: Request) -> None:
        def is_loopback(addr) -> bool:
            try:
                return addr is not None and ipaddress.ip_address(addr[0]).is_loopback
            except ValueError:
                return False
        forwarded = any(h in request.headers for h in
                        ("x-forwarded-for", "forwarded", "x-real-ip", "tailscale-user-login"))
        if not (is_loopback(request.scope.get("client")) and is_loopback(request.scope.get("server"))) \
                or forwarded:
            log.warning("kd refused reason=not_loopback path=%s", request.url.path.split("/")[3:4])
            raise HTTPException(403, {"code": "loopback_only", "message": "this route is local to the box"})

    def service(*scopes: str):
        def dep(request: Request) -> kd.Service:
            loopback_only(request)
            scheme, _, token = request.headers.get("authorization", "").partition(" ")
            svc = ds.authenticate(token.strip()) if scheme.lower() == "bearer" else None
            if svc is None:
                raise HTTPException(401, {"code": "unauthorized", "message": "service token required"},
                                    headers={"WWW-Authenticate": "Bearer"})
            if svc.scope not in scopes:
                log.info("kd refused reason=scope scope=%s", svc.scope)
                raise HTTPException(403, {"code": "wrong_scope", "message": "this credential can't do that"})
            return svc
        return dep

    async def body_of(request: Request) -> dict:
        raw = await request.body()
        if not raw.strip():
            return {}
        try:
            b = json.loads(raw)
        except ValueError:
            raise Fail(400, "invalid_request", "body must be JSON") from None
        if not isinstance(b, dict):
            raise Fail(400, "invalid_request", "body must be a JSON object")
        return b

    def only(b: dict, *keys: str) -> None:
        extra = set(b) - set(keys)
        if extra:
            raise Fail(400, "invalid_request", "unknown field(s): " + ", ".join(sorted(k[:40] for k in extra)[:5]))

    def text(b: dict, key: str, maximum: int, *, required: bool = True) -> Optional[str]:
        v = b.get(key)
        if v is None and not required:
            return None
        if not isinstance(v, str) or not v.strip() or len(v.strip()) > maximum:
            raise Fail(400, "invalid_request", f"{key} must be 1..{maximum} characters")
        return v.strip()

    def client_id(b: dict) -> str:
        v = b.get("client_id")
        if not isinstance(v, str) or not kd.CLIENT_ID_RE.match(v):
            raise Fail(400, "invalid_request", "client_id is required")
        return v

    # ------------------------------------------------------------ state
    async def safety() -> dict:
        try:
            s = await state.kanban_native.call("safety")
            kd_profile = (await state.kanban_native.call("profile_exists", name="kd"))["exists"]
            return {**s, "kd_is_profile": kd_profile, "available": True}
        except (NativeUnavailable, NativeRefused):
            return {"available": False, "auto_decompose": True, "max_spawn": None, "readable": False,
                    "kd_is_profile": False}

    def day_start() -> float:
        t = dt.datetime.fromtimestamp(now())
        return t.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()

    async def enabled_state() -> dict:
        """Every reason dispatch is off, first one wins. Fails closed everywhere (P1b item 2)."""
        a = allow.get()
        s = await safety()
        reasons = []
        if store.get_flag("dispatch_enabled") != "1":
            reasons.append("switched_off")
        if not s["available"]:
            reasons.append("native_unavailable")
        elif not s["readable"] or s["auto_decompose"] is not False or s["max_spawn"] != 0:
            reasons.append("native_unsafe")
        elif s["kd_is_profile"]:
            reasons.append("kd_is_a_profile")
        if not a.ok:
            reasons.append("allowlist_invalid")
        elif ds.claims_since(day_start()) >= a.daily_claim_cap:
            reasons.append("daily_cap")
        return {"enabled": not reasons, "reason": reasons[0] if reasons else None, "reasons": reasons,
                "allowlist": a, "safety": s}

    def lease_out(lease) -> dict:
        return {"id": lease["id"], "task_id": lease["task_id"], "status": lease["status"], "holder": lease["holder"],
                "attempt": lease["attempt"], "claimed_at": lease["claimed_at"], "accepted_at": lease["accepted_at"],
                "expires_at": (lease["last_alive_at"] or lease["claimed_at"]) + kd.LEASE_TTL_S,
                "cancel_requested": lease["cancel_requested_at"] is not None, "lane_name": lease["lane_name"],
                "branch": lease["branch"], "repo": lease["repo"], "allowlist_sha": lease["allowlist_sha"],
                "end_reason": lease["end_reason"]}

    async def agent_comment(profile: str, task_id: str, body: str, author: str = TIMELINE) -> None:
        try:
            c = await native("comment", tenant=profile, id=task_id, author=author, body=body)
            store.kanban_comment_kind_set(c["id"], task_id, "agent", "comment")
        except Fail:
            pass  # a comment is never worth failing a state change for

    def overlay(task_id: str):
        return store.kanban_overlay([task_id]).get(task_id)

    def warn(profile: str, task_id: str, message: Optional[str]) -> None:
        ov = overlay(task_id)
        if (ov["dispatch_warning"] if ov is not None else None) != message:
            store.kanban_overlay_set(profile, task_id, {"dispatch_warning": message})

    async def facts(profile: str, task_id: str) -> Optional[dict]:
        try:
            return (await native("get_detail", tenant=profile, id=task_id, comments_limit=1))["task"]
        except Fail as e:
            if e.code == "task_not_found":
                return None
            raise

    # ------------------------------------------------------------ failure / expiry
    def branch_exists(lease, branch: str) -> bool:
        """kd/<task> exists in the lease's repo (read from the .git files, no git subprocess).
        A handoff that failed before any spawn never created it, so the comment must not say
        it was kept."""
        a = allow.get()
        repo = a.repos.get(lease["repo"]) if a.ok and lease["repo"] else None
        if repo is None:
            return False
        gd = git_dir(Path(repo.path))
        return gd is not None and read_ref(gd, f"refs/heads/{branch}") is not None

    # Leases that ended as failures (fail_lease: expired/released). Gated, completed and cancelled
    # leases are not failures and never appear in the "Dispatch failed N times (...)" question.
    FAILED_STATUSES = ("released", "expired")

    async def fail_lease(lease, reason: str, *, release_native: bool) -> None:
        """A failed attempt: end the lease, put the task back in Ready (counted), and at the
        failure limit block it with a Try again? question (v2.4 step 4)."""
        status = "expired" if reason in ("expired", "leader_gone") else "released"
        if not ds.end_lease(lease["id"], status, reason, now()):
            return
        profile, tid = lease["profile"], lease["task_id"]
        if release_native:
            try:
                await native("release", tenant=profile, id=tid, lock=lease["lock"], to="ready")
            except Fail:
                pass  # the claim is already gone: the native side moved on
        ov = overlay(tid)
        attempts = (ov["dispatch_attempts"] if ov is not None else 0) + 1
        store.kanban_overlay_set(profile, tid, {"dispatch_attempts": attempts})
        branch = f"kd/{tid}"
        kept = f" Branch {branch} kept." if branch_exists(lease, branch) else ""
        if reason == "expired":
            await agent_comment(profile, tid, f"Lease expired (no heartbeat for 15 min); back to Ready.{kept}",
                                PICKER)
        else:
            await agent_comment(profile, tid, f"Attempt {attempts} ended ({reason}); back to Ready.{kept}")
        f = await facts(profile, tid)
        log.info("kd fail lease=%s task=%s reason=%s attempts=%s lane=%s", lease["id"], tid, reason, attempts,
                 f["lane"] if f else "-")
        if f is None or f["status"] != "ready":
            return
        limit = allow.get().failure_limit if allow.get().ok else 2
        if attempts >= limit:
            failed = [r for r in ds.leases_for(tid) if r["status"] in FAILED_STATUSES]
            reasons = ", ".join(r["end_reason"] or "?" for r in failed[-attempts:])
            q = f"Dispatch failed {attempts} times ({reasons}). Try again?"
            await native("block", tenant=profile, id=tid, kind="transient", reason=q)
            ds.add_gate(task_id=tid, lease_id=lease["id"], profile=profile, kind="retry", params={},
                        question=q, now=now())
            log.info("kd failure_limit task=%s attempts=%s", tid, attempts)
        else:
            # The dispatcher's own return to Ready: this one may be claimed again.
            store.kanban_overlay_set(profile, tid, {"ready_seq": f["move_seq"], "ready_by": "kd-dispatcher"})

    def gate_alert(profile: str, task_id: str, gate_id: str, *, violation: bool = False) -> None:
        """Push an `alert` to the profile's users: a lease went gated (or a gate check failed,
        D39) and the task is Blocked. Retry (failure-limit) blocks do not push."""
        push = state.notifier.kd_violation if violation else state.notifier.kd_gate
        for u in store.users_with_profile(profile):
            try:
                push(user_id=u["id"], task_id=task_id, gate_id=gate_id)
            except Exception as exc:  # noqa: BLE001 - the gate stands whether or not the push goes
                log.warning("kd gate_alert notify_failed user=%s gate=%s kind=%s", u["id"], gate_id,
                            type(exc).__name__)

    async def quiet_gate(lease) -> None:
        q = "Lane quiet for 4 h. Keep waiting? (Deny stops it)"
        profile, tid = lease["profile"], lease["task_id"]
        try:
            await native("block", tenant=profile, id=tid, lock=lease["lock"], kind="needs_input", reason=q)
        except Fail:
            return
        ds.update_lease(lease["id"], cancel_requested_at=now())
        ds.end_lease(lease["id"], "gated", "quiet", now())
        gid = ds.add_gate(task_id=tid, lease_id=lease["id"], profile=profile, kind="quiet", params={},
                          question=q, now=now())
        gate_alert(profile, tid, gid)
        log.info("kd quiet lease=%s task=%s", lease["id"], tid)

    async def sweep_locked() -> None:
        lease = ds.live_lease()
        if lease is None:
            return
        if store.get_flag("dispatch_enabled") != "1" and lease["cancel_requested_at"] is None:
            ds.update_lease(lease["id"], cancel_requested_at=now())  # kill switch: stop the live lane
        f = await facts(lease["profile"], lease["task_id"])
        t = now()
        if f is None:
            ds.end_lease(lease["id"], "cancelled", "task_gone", t)
        elif f["status"] != "running" or f["claim_lock"] != lease["lock"]:
            if f["status"] == "ready":
                await fail_lease(lease, "expired", release_native=False)  # the native TTL reclaim
            else:
                ds.end_lease(lease["id"], "cancelled", "moved_outside", t)
                log.info("kd lease=%s ended reason=moved_outside lane=%s", lease["id"], f["lane"])
        elif lease["status"] == "offered" and t - lease["claimed_at"] > kd.ACCEPT_WINDOW_S:
            await fail_lease(lease, "handoff_timeout", release_native=True)
        elif lease["leader_gone_since"] is not None and t - lease["leader_gone_since"] > kd.LEADER_GONE_S:
            await fail_lease(lease, "leader_gone", release_native=True)
        elif lease["status"] == "active" and t - (lease["last_progress_at"] or t) > kd.QUIET_S:
            await quiet_gate(lease)

    async def dispatch_sweep() -> None:
        async with dlock:
            try:
                await sweep_locked()
            except Fail as e:
                log.info("kd sweep skipped code=%s", e.code)

    async def dispatch_sweeper() -> None:
        while True:
            await asyncio.sleep(settings.dispatch_sweep_s)
            await dispatch_sweep()

    ctx.export(dispatch_sweep, dispatch_sweeper)

    # ------------------------------------------------------------ decisions (from the adapter)
    def kanban_decision_hook(p: Principal, task_id: str, choice: str, content_hash: Optional[str] = None) -> None:
        g = ds.pending_gate(task_id)
        if g is None:
            return
        # R5: the adapter lets only an admin get here; the hash is what the approval covers.
        ds.decide_gate(g["id"], "approved" if choice == "approve" else "denied", p.user_name, now(),
                       content_hash if choice == "approve" else None)
        if choice == "approve" and g["kind"] == "retry":
            store.kanban_overlay_set(p.profile, task_id, {"dispatch_attempts": 0})
        log.info("kd gate=%s kind=%s decision=%s", g["id"], g["kind"], choice)

    ctx.kanban_decision_hook = kanban_decision_hook

    # ------------------------------------------------------------ eligibility
    def eligible(f: dict, a: kd.Allowlist) -> tuple[Optional[kd.Repo], Optional[str]]:
        """(repo, None) if the bridge's own records say this task may be claimed now, else
        (None, the warning to show once, or None to skip quietly)."""
        ov = overlay(f["id"])
        if ov is None or ov["opted_in_by"] is None:
            return None, "Assigned to kd outside the app; not dispatched"
        if ov["dispatch_hold"]:
            return None, None
        if ds.pending_gate(f["id"]) is not None:
            return None, "Unblocked outside the app; approve it here"
        if ov["ready_seq"] is None or ov["ready_seq"] != f["move_seq"]:
            return None, "Moved to Ready outside the app; move it to Ready here to dispatch"
        if f.get("deps_open"):
            return None, None
        repo = a.resolve(ov["workspace"])
        if repo is None:
            return None, "Workspace not on the dispatch allowlist"
        if ov["dispatch_attempts"] >= a.failure_limit:
            return None, None
        return repo, None

    async def task_now(profile: str, task_id: str) -> dict:
        """The task's detail exactly as `kd show` sees it (same comment window)."""
        return await native("get_detail", tenant=profile, id=task_id, comments_limit=kanban_mod.COMMENTS_IN_DETAIL)

    async def approval_problem(profile: str, task_id: str) -> tuple[Optional[str], Optional[str]]:
        """R5, re-checked by the dispatcher itself (never a stored flag): (warning, hash now).
        warning is None only while an admin's approval covers the task as it is now."""
        d = await task_now(profile, task_id)
        return (kanban_mod.approval_problem(store, profile, d),
                kanban_mod.task_content_hash(store, profile, d))

    # ------------------------------------------------------------ service routes
    @router.get("/internal/kanban/dispatch/state")
    async def dispatch_state(svc: kd.Service = Depends(service("picker", "leader"))):
        await dispatch_sweep()
        st = await enabled_state()
        lease = ds.live_lease()
        return _json({"enabled": st["enabled"], "reason": st["reason"], "profile": svc.profile,
                      "active_lease": lease_out(lease) if lease is not None else None})

    @router.post("/internal/kanban/leader/seen")
    async def leader_seen(request: Request, svc: kd.Service = Depends(service("picker"))):
        """The picker ticks every 2 min and knows from `hc` whether the leader is live; say so.

        An idle leader makes no bridge calls, so its token's `last_used_at` stalls and the app
        read "leader offline" precisely while the leader was healthy. Only `alive: true` moves
        the mark: a gone leader must still age out of the app's 5-minute window.
        """
        try:
            b = await body_of(request)
            only(b, "alive")
            if not isinstance(b.get("alive"), bool):
                raise Fail(400, "invalid_request", "alive must be true or false")
            if b["alive"]:
                ds.note_leader_alive(now())
            return _json({"seen_at": ds.leader_seen()})
        except Fail as e:
            return _fail(e)

    @router.post("/internal/kanban/dispatch/claim")
    async def dispatch_claim(request: Request, svc: kd.Service = Depends(service("picker"))):
        try:
            b = await body_of(request)
            only(b, "holder", "idempotency_key")
            if b.get("holder") != kd.HOLDER:
                raise Fail(400, "invalid_request", "holder must be kd-leader")
            key = b.get("idempotency_key")
            if key is not None and (not isinstance(key, str) or not kd.CLIENT_ID_RE.match(key)):
                raise Fail(400, "invalid_request", "idempotency_key is malformed")
            async with dlock:
                if key and (old := ds.lease_by_key(key)) is not None:
                    return _json({"lease": lease_out(old), "task_id": old["task_id"]}, 201)
                await sweep_locked()
                st = await enabled_state()
                if not st["enabled"]:
                    log.info("kd claim status=423 reason=%s", st["reason"])
                    raise Fail(423, "dispatch_disabled", "dispatch is off", reason=st["reason"])
                if ds.live_lease() is not None:
                    raise Fail(409, "lease_active", "a lease is live (D32: one lane at a time)")
                a: kd.Allowlist = st["allowlist"]
                for f in (await native("candidates", tenant=svc.profile))["items"]:
                    repo, warning = eligible(f, a)
                    if repo is None:
                        if warning is not None:
                            warn(svc.profile, f["id"], warning)
                        continue
                    warning, _ = await approval_problem(svc.profile, f["id"])
                    if warning is not None:  # R5: no admin approval of this content
                        warn(svc.profile, f["id"], warning)
                        log.info("kd claim skip task=%s reason=approval", f["id"])
                        continue
                    ov = overlay(f["id"])
                    lease = ds.insert_lease(task_id=f["id"], profile=svc.profile, claim_key=key,
                                            attempt=ov["dispatch_attempts"] + 1, repo=repo.name,
                                            allowlist_sha=a.sha, now=now())
                    if lease is None:
                        raise Fail(409, "lease_active", "a lease is live (D32: one lane at a time)")
                    try:
                        r = await native("claim", tenant=svc.profile, id=f["id"], lock=lease["lock"],
                                         ttl=kd.LEASE_TTL_S)
                    except Fail:
                        ds.delete_lease(lease["id"])
                        raise
                    if not r["claimed"]:
                        ds.delete_lease(lease["id"])
                        continue
                    ds.update_lease(lease["id"], native_run_id=r.get("run_id"))
                    warn(svc.profile, f["id"], None)
                    await native("heartbeat", tenant=svc.profile, id=f["id"], lock=lease["lock"],
                                 note="Claimed by kd-leader", ttl=kd.LEASE_TTL_S)
                    await agent_comment(svc.profile, f["id"], f"Claimed (lease {lease['id']}, attempt "
                                                              f"{lease['attempt']})", PICKER)
                    lease = ds.lease(lease["id"])
                    log.info("kd claim lease=%s task=%s attempt=%s status=201", lease["id"], f["id"],
                             lease["attempt"])
                    return _json({"lease": lease_out(lease), "task_id": f["id"]}, 201)
            log.info("kd claim status=204")
            return Response(status_code=204)
        except Fail as e:
            return _fail(e)

    def own_lease(svc: kd.Service, lease_id: str):
        lease = ds.lease(lease_id) if re.fullmatch(r"l_[0-9a-f]{12}", lease_id) else None
        if lease is None or lease["profile"] != svc.profile:
            raise Fail(404, "lease_not_found", "no such lease")
        return lease

    def live(lease, *states: str):
        if lease["status"] not in (states or kd.LIVE):
            raise Fail(409, "lease_not_active", "that lease has ended", lease_status=lease["status"])
        return lease

    @router.post("/internal/kanban/leases/{lease_id}/alive")
    async def lease_alive(lease_id: str, request: Request, svc: kd.Service = Depends(service("picker"))):
        try:
            b = await body_of(request)
            only(b, "seq", "leader", "lane", "lane_turn")
            seq = b.get("seq")
            if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0:
                raise Fail(400, "invalid_request", "seq must be a non-negative integer")
            leader, lane = b.get("leader"), b.get("lane")
            if leader not in ("idle", "working", "blocked", "gone") or lane not in ("idle", "working", "gone", None):
                raise Fail(400, "invalid_request", "leader / lane status is malformed")
            turn = b.get("lane_turn")
            if turn is not None and (not isinstance(turn, int) or isinstance(turn, bool)):
                raise Fail(400, "invalid_request", "lane_turn must be an integer")
            async with dlock:
                lease = own_lease(svc, lease_id)
                if lease["status"] == "expired" and lane in ("idle", "working"):
                    if await readopt(lease):
                        lease = ds.lease(lease_id)
                lease = live(lease)
                if seq <= lease["alive_seq"]:
                    return _json({"status": lease["status"], "cancel_requested": lease["cancel_requested_at"]
                                  is not None, "ignored": True})
                t = now()
                await native("heartbeat", tenant=svc.profile, id=lease["task_id"], lock=lease["lock"],
                             ttl=kd.LEASE_TTL_S)
                fields: dict = {"alive_seq": seq, "last_alive_at": t}
                if leader == "gone":
                    fields["leader_gone_since"] = lease["leader_gone_since"] or t
                else:
                    fields["leader_gone_since"] = None
                if turn is not None and turn != lease["lane_turn"]:
                    fields["lane_turn"] = turn
                    if lease["lane_turn"] is not None:
                        fields["last_progress_at"] = t
                ds.update_lease(lease_id, **fields)
                await sweep_locked()  # a lost claim (held=False) ends the lease here
                lease = ds.lease(lease_id)
                log.info("kd alive lease=%s leader=%s lane=%s seq=%s status=%s", lease_id, leader, lane or "-",
                         seq, lease["status"])
                return _json({"status": lease["status"], "cancel_requested":
                              lease["cancel_requested_at"] is not None, "ignored": False})
        except Fail as e:
            return _fail(e)

    async def readopt(lease) -> bool:
        """An `alive` for an expired lease whose lane is still working (a gateway outage
        longer than the TTL): re-claim natively with the same lock (v1 §3.3)."""
        if ds.live_lease() is not None or ds.leases_for(lease["task_id"])[-1]["id"] != lease["id"]:
            return False
        if lease["end_reason"] != "expired":
            return False
        f = await facts(lease["profile"], lease["task_id"])
        if f is None or f["status"] != "ready" or f["claim_lock"] is not None or ds.pending_gate(f["id"]):
            return False
        try:
            r = await native("claim", tenant=lease["profile"], id=f["id"], lock=lease["lock"], ttl=kd.LEASE_TTL_S)
        except Fail:
            return False
        if not r["claimed"]:
            return False
        ds.update_lease(lease["id"], status="active" if lease["accepted_at"] else "offered", end_reason=None,
                        ended_at=None, native_run_id=r.get("run_id"), last_alive_at=now())
        ov = overlay(f["id"])
        store.kanban_overlay_set(lease["profile"], f["id"],
                                 {"dispatch_attempts": max(0, (ov["dispatch_attempts"] if ov else 1) - 1)})
        await agent_comment(lease["profile"], f["id"], "Lease re-adopted", PICKER)
        log.info("kd readopt lease=%s task=%s", lease["id"], f["id"])
        return True

    @router.get("/internal/kanban/leases/{lease_id}")
    async def lease_show(lease_id: str, svc: kd.Service = Depends(service("leader"))):
        try:
            lease = own_lease(svc, lease_id)
            a = allow.get()
            repo = a.repos.get(lease["repo"]) if a.ok else None
            problem, current = await approval_problem(svc.profile, lease["task_id"])
            if problem is not None and lease["status"] == "offered":
                # R5: changed between the claim and the briefing; never brief a lane with it.
                log.info("kd show lease=%s status=409 reason=approval_stale", lease_id)
                raise Fail(409, "approval_stale", "the task changed since an admin approved it")
            try:
                task = await ctx.kanban_detail_profile(svc.profile, lease["task_id"])
            except ctx.KanbanNativeError as e:
                raise Fail(e.status, e.code, e.message) from None
            # R5: a gate approval covers the task content it was given on; after any change
            # it is void (the lane asks again).
            approved = ds.approved_gates(lease["task_id"])
            gates = [{"id": g["id"], "kind": g["kind"], "params": json.loads(g["params"]),
                      "decided_at": g["decided_at"]} for g in approved if g["content_hash"] == current]
            if len(gates) != len(approved):
                log.info("kd show lease=%s voided_gates=%s", lease_id, len(approved) - len(gates))
            attempts = [{"lease": x["id"], "end_reason": x["end_reason"], "branch": x["branch"]}
                        for x in ds.leases_for(lease["task_id"]) if x["id"] != lease_id]
            um = ds.unfinished_merge(lease["task_id"])
            unfinished = None if um is None else {"id": um["id"], "kind": "merge", "params": json.loads(um["params"]),
                                                  "executed_at": um["executed_at"], "result": um["result"]}
            return _json({"lease": lease_out(lease), "task": task, "repo": repo.public() if repo else None,
                          "allowlist_ok": a.ok, "allowlist_sha": a.sha, "attempts": attempts,
                          "approved_gates": gates, "unfinished_merge": unfinished})
        except Fail as e:
            return _fail(e)

    @router.post("/internal/kanban/leases/{lease_id}/accept")
    async def lease_accept(lease_id: str, request: Request, svc: kd.Service = Depends(service("leader"))):
        try:
            b = await body_of(request)
            only(b, "lane_name", "branch", "worktree", "base_ref")
            async with dlock:
                lease = own_lease(svc, lease_id)
                want = {"lane_name": b.get("lane_name"), "branch": b.get("branch"), "worktree": b.get("worktree"),
                        "base_ref": b.get("base_ref")}
                if lease["status"] == "active":
                    if all(lease[k] == v for k, v in want.items()):
                        return _json({"lease": lease_out(lease)})
                    raise Fail(409, "lease_not_active", "already accepted differently")
                live(lease, "offered")
                a = allow.get()
                repo = a.repos.get(lease["repo"]) if a.ok else None
                if repo is None or a.sha != lease["allowlist_sha"]:
                    raise Fail(409, "allowlist_changed", "the allowlist changed since the claim")
                problem, _ = await approval_problem(svc.profile, lease["task_id"])
                if problem is not None:  # R5: changed since the claim; give the task back
                    await fail_lease(lease, "approval_stale", release_native=True)
                    warn(svc.profile, lease["task_id"], problem)
                    raise Fail(409, "approval_stale", "the task changed since an admin approved it")
                if not isinstance(want["lane_name"], str) or not kd.LANE_NAME_RE.match(want["lane_name"]):
                    raise Fail(400, "invalid_request", "lane_name is malformed")
                if want["branch"] != f"kd/{lease['task_id']}":
                    raise Fail(400, "invalid_request", "branch must be kd/<task id>")
                wt = want["worktree"]
                if not isinstance(wt, str) or not wt.startswith(repo.worktree_root.rstrip("/") + "/") or ".." in wt:
                    raise Fail(400, "invalid_request", "worktree must be under the repo's worktree_root")
                if not isinstance(want["base_ref"], str) or not kd.SHA_RE.match(want["base_ref"]):
                    raise Fail(400, "invalid_request", "base_ref must be a commit sha")
                ds.update_lease(lease_id, status="active", accepted_at=now(), last_progress_at=now(), **want)
                lease = ds.lease(lease_id)
                log.info("kd accept lease=%s task=%s", lease_id, lease["task_id"])
                return _json({"lease": lease_out(lease)})
        except Fail as e:
            return _fail(e)

    async def ending_call(svc, lease_id: str, b: dict, op: str, reason: Optional[str], run) -> JSONResponse:
        cid = client_id(b)
        async with dlock:
            lease = own_lease(svc, lease_id)
            prev = ds.call_result(lease_id, cid)
            if prev is not None:
                return _json(prev["response"])
            if lease["status"] not in kd.LIVE:
                st, er = ENDINGS[(op, reason)]
                if lease["status"] == st and lease["end_reason"] == er:
                    return _json({"lease": lease_out(lease)})
                raise Fail(409, "lease_ended", "that lease already ended another way", lease_status=lease["status"])
            live(lease, "active") if op != "release" else live(lease)
            out = await run(lease)
            ds.record_call(lease_id, cid, op, out)
            return _json(out)

    @router.post("/internal/kanban/leases/{lease_id}/notes")
    async def lease_notes(lease_id: str, request: Request, svc: kd.Service = Depends(service("leader"))):
        try:
            b = await body_of(request)
            only(b, "client_id", "text", "kind")
            cid = client_id(b)
            note = text(b, "text", 500)
            kind = b.get("kind", "heartbeat")
            if kind not in ("heartbeat", "warn"):
                raise Fail(400, "invalid_request", "kind must be heartbeat or warn")
            async with dlock:
                lease = own_lease(svc, lease_id)
                prev = ds.call_result(lease_id, cid)
                if prev is not None:
                    return _json(prev["response"])
                live(lease, "active")
                held = (await native("heartbeat", tenant=svc.profile, id=lease["task_id"], lock=lease["lock"],
                                     note=note, ttl=kd.LEASE_TTL_S))["held"]
                if not held:
                    await sweep_locked()
                    raise Fail(409, "lease_not_active", "the native claim is gone")
                if kind == "warn":
                    warn(svc.profile, lease["task_id"], note)
                ds.update_lease(lease_id, last_progress_at=now(), last_alive_at=now())
                lease = ds.lease(lease_id)
                out = {"cancel_requested": lease["cancel_requested_at"] is not None}
                ds.record_call(lease_id, cid, "notes", out)
                log.info("kd note lease=%s kind=%s", lease_id, kind)
                return _json(out)
        except Fail as e:
            return _fail(e)

    @router.post("/internal/kanban/leases/{lease_id}/gate")
    async def lease_gate(lease_id: str, request: Request, svc: kd.Service = Depends(service("leader"))):
        try:
            b = await body_of(request)
            only(b, "client_id", "kind", "params", "reason")
            kind = b.get("kind")
            try:
                params = kd.validate_params(kind, b.get("params", {}))
            except ValueError as exc:
                raise Fail(400, "invalid_request", str(exc)) from None
            reason = text(b, "reason", 500)

            async def run(lease):
                if kind in ("merge", "push") and params["repo"] != lease["repo"]:
                    raise Fail(400, "invalid_request", "params.repo must be the lease's repo")
                if kind == "merge":
                    a = allow.get()
                    repo = a.repos.get(lease["repo"]) if a.ok else None
                    if params["branch"] != f"kd/{lease['task_id']}" or repo is None \
                            or params["into"] != repo.base_branch:
                        raise Fail(400, "invalid_request", "a merge gate is only kd/<task> into the base branch")
                    if repo.merge != "approve":
                        raise Fail(409, "merge_not_allowed", "this repo's allowlist entry says merge = never")
                q = kd.compose_question(kind, params, reason, task_id=lease["task_id"])
                res = await native("block", tenant=svc.profile, id=lease["task_id"], lock=lease["lock"],
                                   kind="needs_input" if kind == "other" else "capability", reason=q)
                ds.end_lease(lease["id"], "gated", "gate", now())
                # A gate is the lane doing its job, not a failure: the failure count restarts.
                store.kanban_overlay_set(svc.profile, lease["task_id"], {"dispatch_attempts": 0})
                gid = ds.add_gate(task_id=lease["task_id"], lease_id=lease["id"], profile=svc.profile, kind=kind,
                                  params=params, question=q, now=now())
                if res["lane"] != "blocked":  # Hermes's loop breaker sent it to Triage instead
                    ds.decide_gate(gid, "superseded", "loop-breaker", now())
                else:
                    gate_alert(svc.profile, lease["task_id"], gid)
                log.info("kd gate lease=%s task=%s kind=%s lane=%s", lease["id"], lease["task_id"], kind, res["lane"])
                return {"gate_id": gid, "question": q, "lane": res["lane"], "lease": lease_out(ds.lease(lease["id"]))}

            return await ending_call(svc, lease_id, b, "gate", None, run)
        except Fail as e:
            return _fail(e)

    @router.post("/internal/kanban/gates/{gate_id}/executed")
    async def gate_executed(gate_id: str, request: Request, svc: kd.Service = Depends(service("leader"))):
        try:
            b = await body_of(request)
            only(b, "lease_id", "head_sha", "result")
            result = text(b, "result", 200)
            async with dlock:
                g = ds.gate(gate_id) if re.fullmatch(r"g_[0-9a-f]{12}", gate_id) else None
                if g is None or g["profile"] != svc.profile:
                    raise Fail(404, "gate_not_found", "no such gate")
                lease = own_lease(svc, str(b.get("lease_id") or ""))
                live(lease, "active")
                if lease["task_id"] != g["task_id"]:
                    raise Fail(409, "gate_not_for_lease", "that gate belongs to another task")
                if g["status"] == "executed":
                    return _json({"gate_id": gate_id, "status": "executed"})
                if g["status"] != "approved" or g["kind"] != "merge":
                    raise Fail(409, "gate_not_approved", "only an approved merge gate can be executed")
                if b.get("head_sha") != json.loads(g["params"])["head_sha"]:
                    raise Fail(409, "gate_sha_mismatch", "the branch moved since the approval; ask again")
                ds.mark_executed(gate_id, result, now())
                log.info("kd gate_executed gate=%s lease=%s", gate_id, lease["id"])
                return _json({"gate_id": gate_id, "status": "executed"})
        except Fail as e:
            return _fail(e)

    @router.post("/internal/kanban/leases/{lease_id}/complete")
    async def lease_complete(lease_id: str, request: Request, svc: kd.Service = Depends(service("leader"))):
        try:
            b = await body_of(request)
            only(b, "client_id", "summary", "branch", "commits")
            summary = text(b, "summary", 4000)
            commits = b.get("commits", [])
            if not isinstance(commits, list) or len(commits) > 200 or not all(
                    isinstance(c, str) and kd.SHA_RE.match(c) for c in commits):
                raise Fail(400, "invalid_request", "commits must be a list of shas")

            async def run(lease):
                if b.get("branch") not in (None, f"kd/{lease['task_id']}"):
                    raise Fail(400, "invalid_request", "branch must be kd/<task id>")
                await native("complete", tenant=svc.profile, id=lease["task_id"], lock=lease["lock"],
                             summary=summary, metadata={"branch": f"kd/{lease['task_id']}", "commits": commits,
                                                        "lease": lease["id"]})
                ds.end_lease(lease["id"], "completed", "completed", now())
                store.kanban_overlay_set(svc.profile, lease["task_id"], {"dispatch_attempts": 0})
                await agent_comment(svc.profile, lease["task_id"], summary)
                log.info("kd complete lease=%s task=%s commits=%s", lease["id"], lease["task_id"], len(commits))
                return {"lease": lease_out(ds.lease(lease["id"]))}

            return await ending_call(svc, lease_id, b, "complete", None, run)
        except Fail as e:
            return _fail(e)

    @router.post("/internal/kanban/leases/{lease_id}/release")
    async def lease_release(lease_id: str, request: Request, svc: kd.Service = Depends(service("picker", "leader"))):
        try:
            b = await body_of(request)
            only(b, "client_id", "reason", "detail")
            reason = b.get("reason")
            if reason not in ("failed", "handoff_failed", "cancelled", "gate_violation", "leader_restart"):
                raise Fail(400, "invalid_request", "reason is not one of the release reasons")
            if svc.scope == "picker" and reason != "handoff_failed":
                raise HTTPException(403, {"code": "wrong_scope", "message": "the picker may only report handoff_failed"})
            detail = text(b, "detail", 200, required=False)
            if detail is not None and not re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", detail):
                raise Fail(400, "invalid_request", "detail must be a short code like lane_exited")

            async def run(lease):
                tid = lease["task_id"]
                if reason == "cancelled":
                    await native("release", tenant=svc.profile, id=tid, lock=lease["lock"], to="triage")
                    ds.end_lease(lease["id"], "cancelled", "cancelled", now())
                    await agent_comment(svc.profile, tid, "Stopped from the phone")
                elif reason == "gate_violation":
                    q = f"Gate check failed: {detail or 'unknown'}. Look before approving."
                    await native("block", tenant=svc.profile, id=tid, lock=lease["lock"], kind="needs_input",
                                 reason=q)
                    ds.end_lease(lease["id"], "released", "gate_violation", now())
                    gid = ds.add_gate(task_id=tid, lease_id=lease["id"], profile=svc.profile, kind="violation",
                                      params={"check": detail or "unknown"}, question=q, now=now())
                    gate_alert(svc.profile, tid, gid, violation=True)
                else:
                    await fail_lease(lease, reason, release_native=True)
                log.info("kd release lease=%s task=%s reason=%s", lease["id"], tid, reason)
                return {"lease": lease_out(ds.lease(lease["id"]))}

            return await ending_call(svc, lease_id, b, "release", reason, run)
        except Fail as e:
            return _fail(e)

    # ------------------------------------------------------------ phone routes
    def default_only(p: Principal) -> None:
        if p.profile != "default":
            raise HTTPException(404, {"code": "not_found", "message": "dispatch is only on the default profile"})

    @router.get("/kanban/dispatch")
    async def phone_dispatch(p: Principal = Depends(principal)):
        default_only(p)
        await dispatch_sweep()
        st = await enabled_state()
        a: kd.Allowlist = st["allowlist"]
        lease = ds.live_lease()
        s = st["safety"]
        return _json({
            "enabled": st["enabled"], "switched_on": store.get_flag("dispatch_enabled") == "1",
            "reason": st["reason"], "reasons": st["reasons"],
            "leader": {"seen_at": ds.leader_seen()}, "picker": {"seen_at": ds.seen("picker")},
            "active": None if lease is None else {
                "task_id": lease["task_id"], "holder": lease["holder"], "lane_name": lease["lane_name"],
                "last_alive_at": lease["last_alive_at"],
                "last_progress_at": lease["last_progress_at"], "cancel_requested": lease["cancel_requested_at"]
                is not None, "leader_gone_since": lease["leader_gone_since"]},
            "allowlist": {"sha": a.sha, "error": a.error,
                          "repos": [{"name": r.name, "merge": r.merge} for r in a.repos.values()]},
            "claims_today": ds.claims_since(day_start()), "daily_claim_cap": a.daily_claim_cap,
            "native": {"auto_decompose": s.get("auto_decompose"), "max_spawn": s.get("max_spawn"),
                       "readable": s.get("readable"), "available": s.get("available")},
            "credentials": [{"id": r["id"], "name": r["name"], "scope": r["scope"], "last_used_at": r["last_used_at"],
                             "revoked_at": r["revoked_at"]} for r in ds.list_tokens()],
        })

    @router.put("/kanban/dispatch")
    async def phone_dispatch_set(request: Request, p: Principal = Depends(principal)):
        default_only(p)
        require_admin(p)  # F5: autonomous dispatch is an owner decision
        try:
            b = await body_of(request)
            only(b, "enabled")
            if not isinstance(b.get("enabled"), bool):
                raise Fail(400, "invalid_request", "enabled must be true or false")
        except Fail as e:
            return _fail(e)
        set_switch(b["enabled"], p.user_name, now())
        await dispatch_sweep()
        log.info("kd switch enabled=%s by=user:%s", b["enabled"], p.user_id)
        return await phone_dispatch(p)

    def set_switch(on: bool, by: str, t: float) -> None:
        store.swap_flag("dispatch_enabled", "1" if on else "0", t)
        store.swap_flag("dispatch_enabled_by", f"{by}@{int(t)}", t)
        lease = ds.live_lease()
        if not on and lease is not None and lease["cancel_requested_at"] is None:
            ds.update_lease(lease["id"], cancel_requested_at=t)

    state.dispatch_set_switch = set_switch

    @router.post("/kanban/tasks/{task_id}/stop")
    async def phone_stop(task_id: str, p: Principal = Depends(principal)):
        default_only(p)
        lease = ds.live_lease()
        if lease is None or lease["task_id"] != task_id or lease["profile"] != p.profile:
            return _json({"error": {"code": "no_live_lease", "message": "nothing is running this task"}}, 409)
        ds.update_lease(lease["id"], cancel_requested_at=now())
        log.info("kd stop lease=%s task=%s", lease["id"], task_id)
        return _json({"lease": lease_out(ds.lease(lease["id"]))})

    @router.post("/kanban/dispatch/credentials/{token_id}/revoke")
    async def phone_revoke(token_id: int, p: Principal = Depends(principal)):
        default_only(p)
        require_admin(p)  # F5: service credentials are box configuration
        if not ds.revoke_token(token_id):
            return _json({"error": {"code": "credential_not_found", "message": "no active credential"}}, 404)
        log.info("kd credential_revoked id=%s by=user:%s", token_id, p.user_id)
        return Response(status_code=204)

    @router.get("/kanban/tasks/{task_id}/runs/{run_id}/events")
    async def phone_run_events(task_id: str, run_id: int, p: Principal = Depends(principal)):
        try:
            res = await native("run_events", tenant=p.profile, id=task_id, run_id=run_id)
        except Fail as e:
            return _fail(e)
        return _json({"items": res["items"]})

    return router
