"""Sessions: the chat list (filters, pin/archive, display titles), create/rename/
delete, message history, and W3-B temporary chats (TTL sweep, close)."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response

from .. import commands
from ..db import Principal
from ..runs import Run
from ..upstream import Upstream
from .common import _CANCELLED, SESSION_ID_RE, Ctx, _err, log

# W3-B temporary chats: never these toolsets (D9). Hermes has no read-only split of
# `skills` (skills_list + skill_view + skill_manage), so all of it goes.
TEMPORARY_OFF_TOOLSETS = frozenset({"memory", "session_search", "skills"})
TEMPORARY_TTL_MAX_H = 168.0
TEMPORARY_CLOSE_WAIT_S = 20.0  # close: how long to wait for a cancelled run to end

DISPLAY_TITLE_MAX = 60


def display_title(sess: dict) -> str:
    """The session title, else its first user message cut to 60 chars (no LLM)."""
    title = sess.get("title")
    if isinstance(title, str) and title.strip():
        return title.strip()
    text = sess.get("preview")
    if isinstance(text, str):
        text = " ".join(text.split())
        if text.endswith("...") and len(text) == DISPLAY_TITLE_MAX + 3:
            text = text[:-3] + "…"  # Hermes's own 60-char preview, already cut
        elif len(text) > DISPLAY_TITLE_MAX:
            text = text[:DISPLAY_TITLE_MAX].rstrip() + "…"
        if text:
            return text
    return "New chat"


def build(ctx: Ctx) -> APIRouter:
    state, settings, store, upstream, artifacts = ctx.state, ctx.settings, ctx.store, ctx.upstream, ctx.artifacts
    principal, valid_session_id, proxy_json, card_pipeline = (ctx.principal, ctx.valid_session_id,
                                                              ctx.proxy_json, ctx.card_pipeline)
    command_map, up_json, stop_upstream_run = ctx.command_map, ctx.up_json, ctx.stop_upstream_run
    router = APIRouter()

    # ------------------------------------------------------------- chat list
    SESSION_FILTERS = ("all", "pinned", "cron", "archived")
    FLAGGED_MAX = 100  # pinned/archived lists are built from at most this many ids

    def decorate(p: Principal, rows: list, flags: dict) -> list:
        temps = store.temporary_sessions(p)
        for srow in rows:
            if isinstance(srow, dict):
                f = flags.get(srow.get("id"), {})
                srow["pinned"] = bool(f.get("pinned"))
                srow["archived"] = bool(f.get("archived"))
                srow["display_title"] = display_title(srow)
                exp = temps.get(srow.get("id"))
                srow["temporary"] = exp is not None  # W3-B
                srow["expires_at"] = int(exp) if exp is not None else None  # epoch seconds
        return rows

    @router.get("/sessions")
    async def list_sessions(request: Request, p: Principal = Depends(principal)):
        """Hermes's list plus `pinned`, `archived`, `display_title`, and ?filter=.

        all (default) = not archived; cron = Hermes source=cron; pinned / archived
        are built from the bridge's flags (newest-flagged first, offset/limit applied
        here). For all/cron, paging is Hermes's, so a page can come back shorter
        than `limit` after archived rows are dropped; `has_more` is Hermes's.
        """
        flt = request.query_params.get("filter") or "all"
        if flt not in SESSION_FILTERS:
            return _err(400, "invalid_filter", f"filter must be one of {', '.join(SESSION_FILTERS)}")
        try:
            limit = int(request.query_params.get("limit") or 50)
            offset = int(request.query_params.get("offset") or 0)
        except ValueError:
            return _err(400, "invalid_request", "limit and offset must be integers")
        limit, offset = max(1, min(limit, 200)), max(0, offset)
        flags = store.session_flags(p)
        if flt in ("pinned", "archived"):
            ids = [sid for sid in store.flagged_sessions(p, flt)
                   if flt == "archived" or not flags[sid]["archived"]][:FLAGGED_MAX]
            rows = await asyncio.gather(*(fetch_session(p, sid) for sid in ids))
            found = [r for r in rows if isinstance(r, dict)]
            found.sort(key=lambda r: r.get("last_active") or r.get("started_at") or 0, reverse=True)
            page = found[offset:offset + limit]
            await fill_previews(p, page)
            return {"object": "list", "data": decorate(p, page, flags), "limit": limit, "offset": offset,
                    "has_more": len(found) > offset + limit, "filter": flt}
        params: dict[str, Any] = {"limit": limit, "offset": offset}
        if flt == "cron":
            params["source"] = "cron"
        resp = await proxy_json("GET", Upstream.path(p.profile, "/api/sessions"), params=params)
        if resp.status_code != 200:
            return resp
        body = json.loads(resp.body)
        data = body.get("data") if isinstance(body, dict) else None
        if isinstance(data, list):
            if flt == "all":
                data = [r for r in data if not (isinstance(r, dict) and flags.get(r.get("id"), {}).get("archived"))]
            body["data"] = decorate(p, data, flags)
            body["filter"] = flt
        return JSONResponse(body, status_code=200)

    async def fetch_session(p: Principal, session_id: str) -> Optional[dict]:
        try:
            r = await upstream.request("GET", Upstream.session_path(p.profile, session_id))
            body = r.json() if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError):
            return None
        sess = body.get("session") if isinstance(body, dict) else None
        return sess if isinstance(sess, dict) else None

    async def fill_previews(p: Principal, rows: list) -> None:
        """GET /api/sessions/{id} has no `preview`: read the first user message for untitled rows."""
        async def one(r: dict) -> None:
            if r.get("title") or r.get("preview"):
                return
            try:
                m = await upstream.request("GET", Upstream.session_path(p.profile, r["id"], "/messages"))
                msgs = m.json().get("data") if m.status_code == 200 else None
            except (httpx.HTTPError, ValueError, AttributeError):
                return
            first = next((x.get("content") for x in (msgs or []) if isinstance(x, dict)
                          and x.get("role") == "user" and isinstance(x.get("content"), str)), None)
            if first:
                r["preview"] = first
        await asyncio.gather(*(one(r) for r in rows if isinstance(r.get("id"), str)))

    async def flag_route(session_id: str, flag: str, on: bool, p: Principal):
        valid_session_id(session_id)
        if on and await fetch_session(p, session_id) is None:
            # Unknown, and another profile's, are both "not found".
            return _err(404, "session_not_found", "no such session")
        store.set_session_flag(p, session_id, flag, on)
        log.info("session flag session=%s flag=%s on=%s", session_id, flag, on)
        f = store.session_flags(p).get(session_id, {})
        return {"session_id": session_id, "pinned": bool(f.get("pinned")), "archived": bool(f.get("archived"))}

    @router.put("/sessions/{session_id}/pin")
    async def pin(session_id: str, p: Principal = Depends(principal)):
        return await flag_route(session_id, "pinned", True, p)

    @router.delete("/sessions/{session_id}/pin")
    async def unpin(session_id: str, p: Principal = Depends(principal)):
        return await flag_route(session_id, "pinned", False, p)

    @router.put("/sessions/{session_id}/archive")
    async def archive(session_id: str, p: Principal = Depends(principal)):
        return await flag_route(session_id, "archived", True, p)

    @router.delete("/sessions/{session_id}/archive")
    async def unarchive(session_id: str, p: Principal = Depends(principal)):
        return await flag_route(session_id, "archived", False, p)

    @router.post("/sessions")
    async def create_session(request: Request, p: Principal = Depends(principal)):
        try:
            body = await request.json()
        except ValueError:
            body = {}
        body = body if isinstance(body, dict) else {}
        # Only fields the app may set. The id is always minted by Hermes.
        payload = {k: body[k] for k in ("title",) if isinstance(body.get(k), str)}
        temporary = body.get("temporary")
        if temporary not in (None, False, True):
            return _err(400, "invalid_request", "temporary must be a boolean")
        if not temporary:
            if body.get("ttl_hours") is not None:
                return _err(400, "invalid_request", "ttl_hours is only for temporary chats")
            return await proxy_json("POST", Upstream.path(p.profile, "/api/sessions"), json=payload)
        ttl = body.get("ttl_hours", settings.temporary_ttl_hours)
        if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not (0 < ttl <= TEMPORARY_TTL_MAX_H):
            return _err(400, "invalid_ttl", f"ttl_hours must be a number in (0, {TEMPORARY_TTL_MAX_H:g}]")
        if (refused := await temporary_refused(p)) is not None:
            return refused  # nothing created
        resp = await proxy_json("POST", Upstream.path(p.profile, "/api/sessions"), json=payload)
        out = json.loads(resp.body)
        sess = out.get("session") if isinstance(out, dict) else None
        sid = sess.get("id") if isinstance(sess, dict) else None
        if resp.status_code not in (200, 201) or not isinstance(sid, str) or not SESSION_ID_RE.match(sid):
            return resp
        expires = int(state.clock() + float(ttl) * 3600)
        store.add_temporary(p, sid, expires, now=state.clock())
        log.info("temporary created session=%s ttl_h=%s", sid, ttl)
        sess.update(temporary=True, expires_at=expires)
        out.update(temporary=True, expires_at=expires)
        return JSONResponse(out, status_code=resp.status_code)

    @router.patch("/sessions/{session_id}")
    async def rename_session(session_id: str, request: Request, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        try:
            body = await request.json()
        except ValueError:
            body = None
        title = body.get("title") if isinstance(body, dict) else None
        if not isinstance(title, str) or not title.strip():
            return _err(400, "invalid_title", "body must be {\"title\": non-empty str}")
        # Only the title is forwarded (never end_reason etc.). Never log it.
        resp = await proxy_json("PATCH", Upstream.session_path(p.profile, session_id),
                                json={"title": title.strip()})
        log.info("session rename session=%s status=%s", session_id, resp.status_code)
        return resp

    @router.delete("/sessions/{session_id}")
    async def delete_session(session_id: str, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        active = state.streams.get((p.user_id, session_id))
        if active is not None or (p.user_id, session_id) in state.starting:
            return _err(409, "stream_active", "cancel the in-flight response before deleting")
        resp = await proxy_json("DELETE", Upstream.session_path(p.profile, session_id))
        if resp.status_code == 200:
            purge_session_state(p.profile, session_id)  # R6: every bridge trace of it
        log.info("session delete session=%s status=%s", session_id, resp.status_code)
        return resp

    def purge_session_uploads(profile: str, session_id: str) -> None:
        """The session is gone: so are the files uploaded into it (every user's)."""
        owned = store.session_uploads(profile, session_id)
        for upload_id, user in owned:
            state.uploads.delete(profile, user, upload_id)
        store.forget_session_uploads(profile, session_id)
        if owned:
            log.info("uploads purged session=%s count=%s", session_id, len(owned))

    def purge_session_state(profile: str, session_id: str) -> None:
        """R6: the session is gone in Hermes: drop everything the bridge kept of it, for
        every user: uploads, DB rows (flags, cards, turns, runs, notifications, ...),
        and the run buffers a resume could replay (now, not after retain_s)."""
        purge_session_uploads(profile, session_id)
        store.forget_session(profile, session_id)
        n = state.runs.evict_session(profile, session_id, extra=list(state.streams.values()))
        if n:
            log.info("runs evicted session=%s count=%s", session_id, n)

    @router.get("/sessions/{session_id}/messages")
    async def session_messages(session_id: str, request: Request, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        resp = await proxy_json("GET", Upstream.session_path(p.profile, session_id, "/messages"))
        if resp.status_code != 200:
            return resp
        body = json.loads(resp.body)
        if isinstance(body, dict) and isinstance(body.get("data"), list):
            if artifacts.enabled:
                # Additive: assistant messages that reference an artifact get `artifacts`.
                artifacts.annotate_messages(p.profile, body["data"])
            # Everyone gets clean text; card-capable apps also get `cards`.
            card_pipeline(request, p, session_id).annotate(body["data"])
        return JSONResponse(body, status_code=200)

    # ------------------------------------------------------ temporary chats (W3-B)
    def temporary_row(p: Principal, session_id: str):
        """R6: a session-level property: temporary for every user of the profile (the
        session is shared), not just for the user who created it."""
        return store.get_temporary(p.profile, session_id)

    async def temporary_refused(p: Principal) -> Optional[JSONResponse]:
        """A temporary chat's turns must narrow toolsets, so it needs runs + S4."""
        cmd = (await command_map(p, models=False))["tool_toggles"]
        if cmd["available"]:
            return None
        return JSONResponse({"error": {"code": "temporary_unavailable",
                                       "message": f"temporary chats need per-request toolsets: {cmd['reason']}"}},
                            status_code=501)

    async def temporary_toolsets(p: Principal, requested: Optional[list]) -> list | JSONResponse:
        """Enabled api_server toolsets minus memory/session_search/skills (∩ requested).
        Fails closed: no list, no turn."""
        got = await up_json("GET", Upstream.path(p.profile, "/v1/toolsets"))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        data = body.get("data") if status == 200 and isinstance(body, dict) else None
        if not isinstance(data, list):
            return _err(502, "upstream_bad_response", "Hermes toolset list unavailable; not sending")
        allowed = [t["name"] for t in commands.toolset_list(data)
                   if t["enabled"] and t["name"] not in TEMPORARY_OFF_TOOLSETS]
        if requested is not None:
            allowed = [t for t in allowed if t in set(requested)]
        if not allowed:
            return _err(400, "invalid_toolsets", "no toolsets left for this temporary chat")
        return allowed

    def temporary_blocked(p: Principal, session_id: str, what: str) -> Optional[JSONResponse]:
        if temporary_row(p, session_id) is None:
            return None
        log.info("temporary refused session=%s action=%s", session_id, what)
        return _err(409, "temporary_chat", f"{what} isn't available in a temporary chat")

    async def purge_temporary(profile: str, session_id: str, *, reason: str) -> bool:
        """DELETE in Hermes (404 = already gone), uploads, then the bridge's rows.
        False = Hermes couldn't be reached or refused; the row stays for the next sweep."""
        key = (profile, session_id)
        if key in state.purging:
            return False
        state.purging.add(key)
        try:
            try:
                r = await upstream.request("DELETE", Upstream.session_path(profile, session_id))
                code = r.status_code
            except httpx.HTTPError as exc:
                log.warning("temporary purge_failed session=%s reason=%s kind=%s", session_id, reason,
                            type(exc).__name__)
                return False
            if code not in (200, 204, 404):
                log.warning("temporary purge_failed session=%s reason=%s status=%s", session_id, reason, code)
                return False
            purge_session_state(profile, session_id)
            log.info("temporary purged session=%s reason=%s upstream=%s", session_id, reason, code)
            return True
        finally:
            state.purging.discard(key)

    def live_run(profile: str, session_id: str) -> Optional[Run]:
        return next((r for r in state.streams.values()
                     if r.profile == profile and r.session_id == session_id and not r.done), None)

    def starting_turn(profile: str, session_id: str) -> bool:
        return any(sid == session_id and pend.profile == profile for (_, sid), pend in state.starting.items())

    async def sweep_temporary() -> int:
        n = 0
        for row in store.due_temporary(state.clock()):
            if live_run(row["profile"], row["session_id"]) is not None or \
                    starting_turn(row["profile"], row["session_id"]):
                continue  # a turn is still running (or starting): purge it next time round
            if row["profile"] != "default" and not settings.multiplex_profiles:
                continue  # never address a profile the bridge won't serve
            n += await purge_temporary(row["profile"], row["session_id"], reason="ttl")
        return n

    async def temporary_sweeper() -> None:
        try:
            await sweep_temporary()  # startup sweep
        except Exception as exc:  # noqa: BLE001
            log.warning("temporary sweep_failed kind=%s", type(exc).__name__)
        if settings.temporary_sweep_s <= 0:
            return
        while True:
            await asyncio.sleep(settings.temporary_sweep_s)
            try:
                await sweep_temporary()
            except Exception as exc:  # noqa: BLE001
                log.warning("temporary sweep_failed kind=%s", type(exc).__name__)

    @router.post("/sessions/{session_id}/close")
    async def close_session(session_id: str, p: Principal = Depends(principal)):
        """Close a temporary chat: cancel any live turn, then purge it. 204; 404 when
        it isn't (or is no longer) a temporary chat in this user's profile.

        R6: any user of the profile may close it (the session is shared, and any of
        them could DELETE it anyway), and every user's turn on it is stopped first."""
        valid_session_id(session_id)
        if temporary_row(p, session_id) is None:
            return _err(404, "temporary_session_not_found", "no such temporary chat (already purged?)")
        pendings = [pend for (_, sid), pend in list(state.starting.items())
                    if sid == session_id and pend.profile == p.profile]
        for pending in pendings:
            # SEND (P1-B): a turn still starting gets the Stop, then we wait for it to settle.
            pending.cancel = True
        for pending in pendings:
            try:
                await asyncio.wait_for(pending.ready.wait(), TEMPORARY_CLOSE_WAIT_S)
            except TimeoutError:
                return _err(409, "stream_active", "a turn is still starting; try again")
        live = [r for r in list(state.streams.values())
                if r.profile == p.profile and r.session_id == session_id and not r.done]
        for run in live:
            if run.chat_path == "runs" and run.run_id:
                await stop_upstream_run(p.profile, run.run_id)
            run.stop(_CANCELLED)
        tasks = {r.task for r in live if r.task is not None}
        if tasks:
            await asyncio.wait(tasks, timeout=TEMPORARY_CLOSE_WAIT_S)
        for run in live:
            log.info("temporary close cancelled session=%s run=%s", session_id, run.run_id)
        if not await purge_temporary(p.profile, session_id, reason="closed"):
            return _err(502, "upstream_unreachable", "couldn't delete it in Hermes yet; it will be retried")
        return Response(status_code=204)


    ctx.export(fetch_session, purge_session_uploads, temporary_row, temporary_refused, temporary_toolsets,
               temporary_blocked, temporary_sweeper)
    return router
