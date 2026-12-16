"""KANBAN: the v1 /kanban/* routes (docs/design/kanban-api.md) as an ADAPTER over
Hermes's native Kanban (docs/design/kanban-dispatcher.md v2.2-v2.3).

Every route keeps its v1 path, body and response shape (app 1.11.5 is unchanged). The
board itself lives in ~/.hermes/kanban.db and is reached only through the kanban
sidecar (native_kanban.py); what native has no column for lives in the bridge overlay
(db.py kanban_overlay*). Deliberate differences from v1: native ids (t_…),
409 running_is_dispatcher_only and 409 dependency_open on move, 409 link_cycle,
400 assignee_is_profile, 503 native_kanban_unsafe / native_kanban_unavailable.

Logs carry ids, lanes, counts and codes only: never titles, notes, workspaces,
questions, comments or labels.
"""

from __future__ import annotations

import json
import re
import time
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import kanban as kanban_mod
from ..db import RUN_ID_OFFSET, Principal
from ..native_kanban import NativeRefused, NativeUnavailable
from ..upstream import Upstream
from .common import Ctx, _err, log

# sidecar refusal code -> (HTTP status, code sent to the phone)
REFUSALS = {
    "task_not_found": (404, "task_not_found"),
    "link_target_not_found": (404, "link_target_not_found"),
    "invalid_lane": (400, "invalid_lane"),
    "invalid_request": (400, "invalid_request"),
    "assignee_is_profile": (400, "assignee_is_profile"),
    "running_is_dispatcher_only": (409, "running_is_dispatcher_only"),
    "dependency_open": (409, "dependency_open"),
    "link_cycle": (409, "link_cycle"),
    "no_pending_question": (409, "no_pending_question"),
    "task_running": (409, "task_running"),
    "transition_refused": (409, "transition_refused"),
    "native_kanban_unsafe": (503, "native_kanban_unsafe"),
    "schema_mismatch": (503, "native_kanban_unavailable"),
}
MESSAGES = {
    "running_is_dispatcher_only": "Only the dispatcher moves a task to Running",
    "dependency_open": "A task this one depends on isn't done yet",
    "link_cycle": "That link would make a dependency cycle",
    "assignee_is_profile": "That assignee is a Hermes profile; Hermes would run it with no approval gates",
    "native_kanban_unsafe": "Hermes's kanban auto-decompose is on; the board is read-only until it is off",
    "native_kanban_unavailable": "Kanban unavailable (Hermes's board can't be reached or changed shape)",
    "task_running": "A running task can't be reassigned",
    "transition_refused": "Hermes refused that move",
}


class NativeError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(code)
        self.status, self.code, self.message = status, code, message


def build(ctx: Ctx) -> APIRouter:
    store, upstream = ctx.store, ctx.upstream
    principal, valid_session_id, require_admin = ctx.principal, ctx.valid_session_id, ctx.require_admin
    router = APIRouter()
    KANBAN_NO_STORE = {"Cache-Control": "no-store"}

    def native():
        return ctx.state.kanban_native

    async def call(op: str, **args: Any) -> Any:
        try:
            return await native().call(op, **args)
        except NativeUnavailable:
            raise NativeError(503, "native_kanban_unavailable", MESSAGES["native_kanban_unavailable"]) from None
        except NativeRefused as exc:
            status, code = REFUSALS.get(exc.code, (500, "native_kanban_error"))
            raise NativeError(status, code, MESSAGES.get(code, exc.message or "kanban error")) from None

    def kanban_json(payload: Any, status: int = 200) -> JSONResponse:
        return JSONResponse(payload, status_code=status, headers=KANBAN_NO_STORE)

    def fail(op: str, e: NativeError) -> JSONResponse:
        log.info("kanban op=%s status=%s code=%s", op, e.status, e.code)
        return JSONResponse({"error": {"code": e.code, "message": e.message}}, status_code=e.status,
                            headers=KANBAN_NO_STORE)

    def kanban_board(board_id: str) -> None:
        if board_id != kanban_mod.BOARD:
            raise HTTPException(404, {"code": "board_not_found", "message": "unknown board"})

    def resolve_id(p: Principal, task_id: str) -> str:
        """Validated native id; a migrated k_ id answers as its native task (v2.3 step 3)."""
        if not kanban_mod.TASK_ID_RE.match(task_id):
            raise NativeError(404, "task_not_found", "no such task")
        if kanban_mod.LEGACY_ID_RE.match(task_id):
            new = store.kanban_map_get("task", task_id, p.profile)
            if new is None:
                raise NativeError(404, "task_not_found", "no such task")
            return new
        return task_id

    async def kanban_body(request: Request) -> dict:
        raw = await request.body()
        if not raw.strip():
            return {}
        try:
            body = json.loads(raw)
        except ValueError:
            raise HTTPException(400, {"code": "invalid_request", "message": "body must be JSON"}) from None
        if not isinstance(body, dict):
            raise HTTPException(400, {"code": "invalid_request", "message": "body must be a JSON object"})
        return body

    async def raw_detail(p: Principal, task_id: str) -> dict:
        return await call("get_detail", tenant=p.profile, id=task_id,
                          comments_limit=kanban_mod.COMMENTS_IN_DETAIL)

    def compose(p: Principal, d: dict) -> dict:
        tid = d["task"]["id"]
        ov = store.kanban_overlay([tid]).get(tid)
        kinds = store.kanban_comment_kinds([c["id"] for c in d["comments"]])
        out = kanban_mod.detail(d, ov, store.kanban_overlay_runs(p.profile, tid), kinds, RUN_ID_OFFSET)
        out["dispatch"] = dispatch_of(p, tid)  # KD3-B: on every device detail response
        return out

    def dispatch_of(p: Principal, tid: str) -> Optional[dict]:
        """KD3-B: the task's latest dispatch lease + gate (kanban_dispatch.py), default profile only
        like every other dispatch route; other profiles and never-leased tasks get null."""
        ds = getattr(ctx.state, "dispatch_store", None)
        if p.profile != "default" or ds is None:
            return None
        allow = getattr(ctx.state, "dispatch_allow", None)
        a = allow.get() if allow is not None else None
        return ds.task_dispatch(tid, p.profile, a.failure_limit if a is not None and a.ok else None)

    async def kanban_detail(p: Principal, task_id: str) -> dict:
        return compose(p, await raw_detail(p, task_id))

    def authorize_ready(p: Principal, d: dict, by: str) -> None:
        """the owner's explicit Ready (a move, a create into Ready, an Approve that lands in
        Ready) is recorded against the native move event that made it. The dispatcher
        claims only a task whose latest native move is still that event (P1b item 1)."""
        f = d["task"]
        if f["lane"] == "ready":
            store.kanban_overlay_set(p.profile, f["id"], {"ready_seq": f["move_seq"], "ready_by": by,
                                                          "dispatch_warning": None})

    # ---------------------------------------------------------------- R5 dispatch approval
    # Opting a task into dispatch, moving a dispatch task to Ready and answering its gates
    # are owner decisions (403 admin_required for everyone else). Each admin decision stamps
    # the task's content hash; any later change by anyone else voids it (kanban.approval_problem,
    # re-checked by the picker at claim time). An admin's own edit keeps a still-valid stamp.
    def is_kd(f: dict) -> bool:
        return f.get("assignee") == kanban_mod.DISPATCH_ASSIGNEE

    def pending_gate(tid: str):
        ds = getattr(ctx.state, "dispatch_store", None)
        return ds.pending_gate(tid) if ds is not None else None

    def stamp_approval(p: Principal, d: dict) -> None:
        if not p.admin:  # callers check; never let a non-admin stamp by accident
            return
        tid = d["task"]["id"]
        store.kanban_overlay_set(p.profile, tid, {
            "approved_hash": kanban_mod.task_content_hash(store, p.profile, d), "approved_by": p.user_id,
            "approved_at": time.time(), "dispatch_warning": None})
        log.info("kanban op=dispatch_approval task=%s by=user:%s", tid, p.user_id)

    async def approvals_held(p: Principal, tids: list[str]) -> list[str]:
        """The tasks among `tids` an admin's change should keep approved: dispatch tasks whose
        stamp is valid right now. Empty for a non-admin (their change voids it)."""
        if not p.admin:
            return []
        held = []
        for t in tids:
            d = await raw_detail(p, t)
            if is_kd(d["task"]) and kanban_mod.approval_problem(store, p.profile, d) is None:
                held.append(t)
        return held

    async def restamp(p: Principal, tids: list[str]) -> None:
        for t in tids:
            stamp_approval(p, await raw_detail(p, t))

    async def kanban_detail_profile(profile: str, task_id: str) -> dict:
        d = await call("get_detail", tenant=profile, id=task_id, comments_limit=kanban_mod.COMMENTS_IN_DETAIL)
        tid = d["task"]["id"]
        ov = store.kanban_overlay([tid]).get(tid)
        kinds = store.kanban_comment_kinds([c["id"] for c in d["comments"]])
        return kanban_mod.detail(d, ov, store.kanban_overlay_runs(profile, tid), kinds, RUN_ID_OFFSET)

    async def kanban_needs_you(p: Principal, limit: int) -> tuple[list[dict], int]:
        """RD-B1: (blocked tasks with a question for the user, newest first, at most
        `limit`; how many there are). Same native calls and card mapping as the board and
        lane routes; raises NativeError like them."""
        counts = await call("board_counts", tenant=p.profile)
        total = int(counts.get("needs_you") or 0)
        if total == 0 or limit <= 0:
            return [], total
        res = await call("list_lane", tenant=p.profile, lane="blocked", limit=200, before=None)
        facts = res["items"]
        ovs = store.kanban_overlay([f["id"] for f in facts])
        out = []
        for f in facts:
            c = kanban_mod.card(f, ovs.get(f["id"]))
            if c["needs_you"]:
                q = f.get("question")  # the lane card carries no question text; the facts do
                c["question"] = {"text": q["text"], "asked_at": q["asked_at"]} if isinstance(q, dict) else None
                out.append(c)
        return out[:limit], total

    ctx.export(kanban_detail_profile, kanban_needs_you)
    ctx.kanban_call = call
    ctx.KanbanNativeError = NativeError

    def kanban_invalid(op: str, exc: Exception) -> JSONResponse:
        log.info("kanban op=%s status=400", op)
        return _err(400, "invalid_request", str(exc))

    def native_assignee(handle: Optional[str]) -> Optional[str]:
        return handle[1:] if handle else None

    def opt_in_fields(p: Principal, handle: Optional[str]) -> dict:
        """@kd set through the app is the dispatch opt-in record (design v2.4 step 1)."""
        if handle == "@" + kanban_mod.DISPATCH_ASSIGNEE:
            return {"opted_in_by": p.user_id, "opted_in_at": time.time()}
        return {"opted_in_by": None, "opted_in_at": None}

    @router.get("/kanban/boards")
    async def kanban_boards(p: Principal = Depends(principal)):
        return kanban_json({"boards": [{"id": kanban_mod.BOARD, "name": kanban_mod.BOARD}]})

    @router.get("/kanban/boards/{board_id}")
    async def kanban_board_get(board_id: str, p: Principal = Depends(principal)):
        kanban_board(board_id)
        try:
            res = await call("board_counts", tenant=p.profile)
        except NativeError as e:
            return fail("board", e)
        counts = {**res["counts"], "needs_you": res["needs_you"]}
        log.info("kanban op=board blocked=%s needs_you=%s", counts["blocked"], counts["needs_you"])
        return kanban_json(kanban_mod.board_out(counts))

    @router.get("/kanban/boards/{board_id}/lanes/{lane}/tasks")
    async def kanban_lane_tasks(board_id: str, lane: str, limit: Optional[str] = None,
                                before: Optional[str] = None, p: Principal = Depends(principal)):
        kanban_board(board_id)
        if lane not in kanban_mod.LANE_LABELS:
            return _err(400, "invalid_lane", "unknown lane")
        try:
            n = kanban_mod.limit_param(limit, 50, 200)
            cursor = kanban_mod.lane_cursor(before)
        except kanban_mod.Invalid as exc:
            return kanban_invalid("lane", exc)
        try:
            res = await call("list_lane", tenant=p.profile, lane=lane, limit=n + 1,
                             before=list(cursor) if cursor else None)
        except NativeError as e:
            return fail("lane", e)
        facts = res["items"]
        more = len(facts) > n
        facts = facts[:n]
        ovs = store.kanban_overlay([f["id"] for f in facts])
        items = [kanban_mod.card(f, ovs.get(f["id"])) for f in facts]
        log.info("kanban op=lane lane=%s n=%s more=%s", lane, len(items), more)
        return kanban_json({"lane": lane, "items": items,
                            "next": kanban_mod.make_cursor(items[-1]) if more else None})

    @router.post("/kanban/tasks", status_code=201)
    async def kanban_create(request: Request, p: Principal = Depends(principal)):
        body = await kanban_body(request)
        try:
            fields, lane, board_id = kanban_mod.create_body(body)
        except kanban_mod.Invalid as exc:
            return kanban_invalid("create", exc)
        kanban_board(board_id)
        if fields.get("assignee") == "@" + kanban_mod.DISPATCH_ASSIGNEE:
            require_admin(p)  # R5: opting into dispatch is an owner decision
        try:
            res = await call("create", tenant=p.profile, title=fields["title"], lane=lane,
                             assignee=native_assignee(fields.get("assignee")),
                             created_by=kanban_mod.APP_CREATOR + p.user_name)
            tid = res["id"]
            over = {k: fields[k] for k in ("note", "note_kind", "workspace") if fields.get(k) is not None}
            if fields.get("assignee"):
                over.update(opt_in_fields(p, fields["assignee"]))
            store.kanban_overlay_set(p.profile, tid, over)
            d = await raw_detail(p, tid)
            authorize_ready(p, d, p.user_name)
            if is_kd(d["task"]):
                stamp_approval(p, d)
            out = compose(p, d)
        except NativeError as e:
            return fail("create", e)
        log.info("kanban op=create task=%s lane=%s", tid, lane)
        return kanban_json(out, 201)

    @router.get("/kanban/tasks/{task_id}")
    async def kanban_get(task_id: str, p: Principal = Depends(principal)):
        try:
            return kanban_json(await kanban_detail(p, resolve_id(p, task_id)))
        except NativeError as e:
            return fail("get", e)

    @router.patch("/kanban/tasks/{task_id}")
    async def kanban_patch(task_id: str, request: Request, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            d0 = await raw_detail(p, tid)  # 404 before the body is looked at, as in v1
            body = await kanban_body(request)
            ov = store.kanban_overlay([tid]).get(tid)
            current = {"note": ov["note"] if ov else None, "note_kind": ov["note_kind"] if ov else None}
            try:
                fields = kanban_mod.patch_body(body, current)
            except kanban_mod.Invalid as exc:
                return kanban_invalid("update", exc)
            opting_in = fields.get("assignee") == "@" + kanban_mod.DISPATCH_ASSIGNEE
            if opting_in:
                require_admin(p)  # R5: opting into dispatch is an owner decision
            if (fields.get("dispatch_hold") is False and ov is not None and ov["dispatch_hold"]
                    and is_kd(d0["task"])):
                require_admin(p)  # R5: releasing a hold lets the dispatcher take it again
            held = await approvals_held(p, [tid])
            native_args: dict = {}
            if "title" in fields:
                native_args["title"] = fields["title"]
            if "assignee" in fields:
                native_args["assignee"] = native_assignee(fields["assignee"])
            if native_args:
                await call("edit", tenant=p.profile, id=tid, **native_args)
            over = {k: fields[k] for k in ("note", "note_kind", "workspace") if k in fields}
            if "dispatch_hold" in fields:
                over["dispatch_hold"] = 1 if fields["dispatch_hold"] else 0
            if "assignee" in fields:
                over.update(opt_in_fields(p, fields["assignee"]))
            store.kanban_overlay_set(p.profile, tid, over)
            d = await raw_detail(p, tid)
            if is_kd(d["task"]) and (opting_in or tid in held):
                stamp_approval(p, d)
            out = compose(p, d)
        except NativeError as e:
            return fail("update", e)
        log.info("kanban op=update task=%s fields=%s", tid, ",".join(sorted(fields)))
        return kanban_json(out)

    @router.delete("/kanban/tasks/{task_id}", status_code=204)
    async def kanban_delete(task_id: str, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            await call("archive", tenant=p.profile, id=tid)  # recoverable; never a hard delete
        except NativeError as e:
            return fail("delete", e)
        log.info("kanban op=delete task=%s", tid)
        return Response(status_code=204)

    @router.post("/kanban/tasks/{task_id}/move")
    async def kanban_move(task_id: str, request: Request, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            d0 = await raw_detail(p, tid)
            before = d0["task"]["lane"]
            body = await kanban_body(request)
            try:
                lane, question = kanban_mod.move_body(body)
            except kanban_mod.Invalid as exc:
                return kanban_invalid("move", exc)
            if lane == "ready" and is_kd(d0["task"]):
                require_admin(p)  # R5: sending a dispatch task to Ready is the dispatch approval
            await call("move", tenant=p.profile, id=tid, lane=lane, question=question)
            d = await raw_detail(p, tid)
            if lane == "ready":
                authorize_ready(p, d, p.user_name)
                if is_kd(d["task"]):
                    stamp_approval(p, d)
            out = compose(p, d)
        except NativeError as e:
            return fail("move", e)
        log.info("kanban op=move task=%s from=%s to=%s landed=%s question=%s", tid, before, lane, out["lane"],
                 question is not None)
        return kanban_json(out)

    async def kanban_resolve(task_id: str, choice: str, request: Request, p: Principal) -> JSONResponse:
        try:
            tid = resolve_id(p, task_id)
            d0 = await raw_detail(p, tid)
            body = await kanban_body(request)
            if body:
                return kanban_invalid(choice, kanban_mod.Invalid("approve/deny take no fields"))
            if is_kd(d0["task"]) or pending_gate(tid) is not None:
                require_admin(p)  # R5: a dispatch task's questions and gates (merge, ...) are the owner's
            res = await call("resolve", tenant=p.profile, id=tid, choice=choice, author=p.user_name)
            store.kanban_comment_kind_set(res["comment_id"], tid, "user", "decision")
            d = await raw_detail(p, tid)
            hook = getattr(ctx, "kanban_decision_hook", None)
            if hook is not None:  # the dispatcher's gates (routes/kanban_dispatch.py)
                hook(p, tid, choice, kanban_mod.task_content_hash(store, p.profile, d))
            if choice == "approve":
                authorize_ready(p, d, p.user_name)
                if is_kd(d["task"]):
                    stamp_approval(p, d)
            out = compose(p, d)
        except NativeError as e:
            return fail(choice, e)
        log.info("kanban op=%s task=%s to=%s", choice, tid, out["lane"])
        return kanban_json(out)

    @router.post("/kanban/tasks/{task_id}/approve")
    async def kanban_approve(task_id: str, request: Request, p: Principal = Depends(principal)):
        return await kanban_resolve(task_id, "approve", request, p)

    @router.post("/kanban/tasks/{task_id}/deny")
    async def kanban_deny(task_id: str, request: Request, p: Principal = Depends(principal)):
        return await kanban_resolve(task_id, "deny", request, p)

    @router.post("/kanban/tasks/{task_id}/links", status_code=201)
    async def kanban_link(task_id: str, request: Request, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            await raw_detail(p, tid)
            body = await kanban_body(request)
            try:
                kind, other = kanban_mod.link_body(body)
                if other == tid or other == task_id:
                    raise kanban_mod.Invalid("a task can't link to itself")
            except kanban_mod.Invalid as exc:
                return kanban_invalid("link", exc)
            try:
                other = resolve_id(p, other)
            except NativeError:
                return fail("link", NativeError(404, "link_target_not_found", "no such task"))
            # A depends_on B = native (parent B, child A); A blocks B = (parent A, child B).
            parent, child = (other, tid) if kind == "depends_on" else (tid, other)
            if kind == "blocks":  # the target is the child: a missing target is the target's 404
                try:
                    await raw_detail(p, other)
                except NativeError as e:
                    if e.code == "task_not_found":
                        raise NativeError(404, "link_target_not_found", "no such task") from None
                    raise
            held = await approvals_held(p, [tid])
            try:
                held += await approvals_held(p, [other])
            except NativeError:
                pass  # a missing target is the link call's own 404 below
            await call("link", tenant=p.profile, parent=parent, child=child)
            store.kanban_overlay_touch(p.profile, tid)
            await restamp(p, held)
            out = await kanban_detail(p, tid)
        except NativeError as e:
            return fail("link", e)
        log.info("kanban op=link task=%s type=%s other=%s", tid, kind, other)
        return kanban_json(out, 201)

    @router.delete("/kanban/tasks/{task_id}/links/{kind}/{other_id}", status_code=204)
    async def kanban_unlink(task_id: str, kind: str, other_id: str, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            await raw_detail(p, tid)
            if kind not in kanban_mod.LINK_TYPES:
                return _err(400, "invalid_request", "type must be depends_on or blocks")
            other = resolve_id(p, other_id)
            parent, child = (other, tid) if kind == "depends_on" else (tid, other)
            held = await approvals_held(p, [tid])
            try:
                held += await approvals_held(p, [other])
            except NativeError:
                pass  # an archived/missing other task has nothing to keep
            await call("unlink", tenant=p.profile, parent=parent, child=child)
            await restamp(p, held)
        except NativeError as e:
            return fail("unlink", e)
        log.info("kanban op=unlink task=%s type=%s other=%s", tid, kind, other)
        return Response(status_code=204)

    @router.post("/kanban/tasks/{task_id}/runs", status_code=201)
    async def kanban_add_run(task_id: str, request: Request, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            await raw_detail(p, tid)
            held = await approvals_held(p, [tid])
        except NativeError as e:
            return fail("run", e)
        body = await kanban_body(request)
        try:
            label, sid = kanban_mod.run_body(body)
        except kanban_mod.Invalid as exc:
            return kanban_invalid("run", exc)
        started_at = None
        if sid is not None:
            valid_session_id(sid)
            try:
                resp = await upstream.request("GET", Upstream.session_path(p.profile, sid))
            except httpx.HTTPError as exc:
                log.warning("kanban op=run upstream_error kind=%s", type(exc).__name__)
                return _err(502, "upstream_unreachable", "Hermes API server unreachable")
            if resp.status_code == 404:
                log.info("kanban op=run task=%s status=400 session_not_found", tid)
                return _err(400, "session_not_found", "no such Hermes session")
            if resp.status_code != 200:
                log.warning("kanban op=run upstream_status=%s", resp.status_code)
                return _err(502, "upstream_unreachable", "Hermes session lookup failed")
            try:
                sess = (resp.json() or {}).get("session") or {}
            except ValueError:
                sess = {}
            st = sess.get("started_at") if isinstance(sess, dict) else None
            started_at = float(st) if isinstance(st, (int, float)) and not isinstance(st, bool) else None
        run_id = store.kanban_overlay_add_run(p.profile, tid, label, sid, started_at)
        try:
            await restamp(p, held)
            out = await kanban_detail(p, tid)
        except NativeError as e:
            return fail("run", e)
        log.info("kanban op=run task=%s run=%s session=%s", tid, run_id, sid or "-")
        return kanban_json(out, 201)

    @router.post("/kanban/tasks/{task_id}/comments", status_code=201)
    async def kanban_comment(task_id: str, request: Request, p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            await raw_detail(p, tid)
            body = await kanban_body(request)
            try:
                text = kanban_mod.comment_body(body)
            except kanban_mod.Invalid as exc:
                return kanban_invalid("comment", exc)
            held = await approvals_held(p, [tid])
            c = await call("comment", tenant=p.profile, id=tid, author=p.user_name, body=text)
            await restamp(p, held)
        except NativeError as e:
            return fail("comment", e)
        log.info("kanban op=comment task=%s comment=%s", tid, c["id"])
        return kanban_json(kanban_mod.native_comment_out(c, {}), 201)

    @router.get("/kanban/tasks/{task_id}/comments")
    async def kanban_comment_list(task_id: str, limit: Optional[str] = None, before: Optional[str] = None,
                                  p: Principal = Depends(principal)):
        try:
            tid = resolve_id(p, task_id)
            await raw_detail(p, tid)
            try:
                n = kanban_mod.limit_param(limit, 50, 200)
                if before not in (None, "") and not re.fullmatch(r"[0-9]{1,18}", before):
                    raise kanban_mod.Invalid("before must be a comment id")
            except kanban_mod.Invalid as exc:
                return kanban_invalid("comments", exc)
            res = await call("comments", tenant=p.profile, id=tid, limit=n,
                             before=int(before) if before else None)
        except NativeError as e:
            return fail("comments", e)
        rows = res["items"]
        kinds = store.kanban_comment_kinds([c["id"] for c in rows])
        return kanban_json({"items": [kanban_mod.native_comment_out(c, kinds) for c in rows],
                            "next": rows[0]["id"] if res["more"] and rows else None})

    return router
