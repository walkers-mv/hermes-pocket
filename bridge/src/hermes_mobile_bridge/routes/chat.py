"""Chat turns and runs: POST /sessions/{id}/messages (SSE), resume
(GET .../runs/{run_id}/events), cancel, run approval, GET /runs, and the relay that
owns a turn (start_turn -> pump/produce -> the run's buffer; follow = one reader).

Moved as one unit from create_app (A4), unchanged: run lifetime is not connection
lifetime (AGENTS.md); see runs.py for the buffer and the registry.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import re
import secrets
import sqlite3
import time
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse

from .. import approval_binding as binding
from .. import reactions as rx
from .. import rules as rules_mod
from .. import uploads as uploads_mod
from ..artifacts import log_id
from ..artifacts import prompt as artifact_prompt
from ..artifacts import ensure_preview_dir
from ..artifacts import state_summary as artifact_state_summary
from ..cards.model import approval_card
from ..cards.pipeline import event_payload
from ..cards.pipeline import prompt as cards_prompt
from ..config import approval_timeout_s, hermes_config_path
from ..db import Principal
from ..runs import Run
from ..runs_path import RunsTranslator, new_message_id
from ..sse import SSEParser, synthetic
from ..upstream import Upstream
from .common import _CANCELLED, _EOF, _UPSTREAM_ERROR, Ctx, Pending, _err, log
from .sessions import display_title

RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
# SEND (P1-A): the app's id for one user message, the same on every attempt to send it.
TURN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
RECONCILE_TRIES = 3     # lost acceptance reply: look for the turn in history this many times...
RECONCILE_WAIT_S = 1.0  # ...this far apart
TURN_WAIT_S = 30.0
TITLE_RETRY_S = 60.0    # RD-B2/B4: an untitled run's session title is re-asked at most this often
TITLE_WAIT_S = 2.0      # ...and never holds a list route longer than this
APPROVALS_MAX = 50      # RD-B2: cap on GET /approvals items
_TOOL_EVENTS = frozenset({"tool.started", "tool.completed", "tool.failed"})      # a repeat of a turn that is still starting waits this long for it
# httpx errors raised before the request left this process: Hermes cannot have it.
NOT_SENT_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout, httpx.UnsupportedProtocol)
# Idle keepalive: if the phone has been sent nothing for this long (agent mid-tool,
# upstream silent), write an SSE comment so Tailscale/phone power-saving doesn't
# reap the idle socket. Comments carry no event or id, so seq/Last-Event-ID are
# untouched. Independent of Hermes' own keepalives.
KEEPALIVE_S = 10.0
KEEPALIVE = b": keepalive\n\n"

# R2: the phone answers one command, once, or says no. `session`/`always` (Hermes
# persists `always` into command_allowlist) are refused for everyone, admin included:
# permanent policy is the admin rules editor's job (routes/rules.py).
APPROVAL_CHOICES = set(binding.PHONE_CHOICES)
RUNS_STOP_GRACE_S = 15.0  # after /v1/runs/{id}/stop, wait this long for run.cancelled
RUNS_POLL_S = 2.0         # events stream lost: poll GET /v1/runs/{id} this often
MAX_ATTACHMENTS = 10      # per message
STEER_MAX_BYTES = 8192    # DR-5: one steer's UTF-8 text; past it, 413 steer_too_long
STEERS_PER_RUN = 32       # DR-5: steers accepted per run (Hermes concatenates pending ones)
MAX_TOOLSETS = 64         # names per message
TOOLSET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
async def follow(run: Run, since: int, *, resumed: bool):
    """One phone reading a run's buffer: replay from `since`, then tail it live.

    Writes a keepalive when it has sent nothing for KEEPALIVE_S. Going away only
    detaches the reader; the run keeps going (runs.py).
    """
    index = run.start_index(since)
    detached_ms = run.attach()
    if detached_ms is not None:
        log.info("run reattached session=%s run=%s events=%s after=%s detached_ms=%.1f",
                 run.session_id, run.run_id, run.last_seq, since, detached_ms)
    last_write = time.monotonic()
    sent = 0
    end = "completed"
    try:
        while True:
            changed = run.changed()  # take it before reading, so no wake-up is missed
            chunks, index, behind = run.read(index)
            if behind:
                end = "fell_behind"  # the cap trimmed past this reader; it refetches history
                break
            for chunk in chunks:
                yield chunk
                last_write = time.monotonic()
                sent += 1
            if chunks:
                continue
            if run.done:
                break
            idle_left = KEEPALIVE_S - (time.monotonic() - last_write)
            if idle_left <= 0:
                log.debug("sse keepalive session=%s run=%s", run.session_id, run.run_id)
                yield KEEPALIVE
                last_write = time.monotonic()
                continue
            try:
                await asyncio.wait_for(changed.wait(), idle_left)
            except TimeoutError:
                pass
    except (asyncio.CancelledError, GeneratorExit):
        end = "client_disconnected"
        raise
    finally:
        if run.detach():
            log.info("run detached session=%s run=%s events=%s buffered_bytes=%s",
                     run.session_id, run.run_id, run.last_seq, run.size)
        if resumed:
            log.info("resume end session=%s run=%s after=%s sent=%s status=%s",
                     run.session_id, run.run_id, since, sent, end)


def message_hash(message: Any) -> str:
    """sha256 of what Hermes is sent as the user turn (stored instead of the text)."""
    raw = message if isinstance(message, str) else json.dumps(message, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def _content_hash(content: Any) -> Optional[str]:
    if isinstance(content, str):
        return message_hash(content)
    if isinstance(content, list):
        return message_hash(content)
    return None


# Events whose text the card pipeline rewrites (fences and MEDIA: lines removed).
_REWRITTEN = {"assistant.delta", "assistant.completed", "run.completed"}


def _card_event(session_id: str, run_id: Optional[str], message_id: Optional[str],
                after_seq: Optional[int], card: dict) -> bytes:
    # No `seq` of its own: the app drops events whose seq it has already applied,
    # and a card shares its position with the event that produced it. `after_seq`
    # orders it; dedupe cards by `card.id`.
    return synthetic("card", {"session_id": session_id, "run_id": run_id, "message_id": message_id,
                              "after_seq": after_seq, "card": card})


def build(ctx: Ctx) -> APIRouter:
    state, settings, store, upstream = ctx.state, ctx.settings, ctx.store, ctx.upstream
    artifacts, registry = ctx.artifacts, ctx.registry
    principal, valid_session_id, card_pipeline = ctx.principal, ctx.valid_session_id, ctx.card_pipeline
    require, session_guard, stop_upstream_run = ctx.require, ctx.session_guard, ctx.stop_upstream_run
    temporary_row, temporary_refused, temporary_toolsets = (ctx.temporary_row, ctx.temporary_refused,
                                                            ctx.temporary_toolsets)
    approval_detached, resolve_approvals = ctx.approval_detached, ctx.resolve_approvals
    record_approval = ctx.record_approval
    fetch_session = ctx.fetch_session
    refresh_caps = ctx.refresh_caps
    router = APIRouter()

    # ------------------------------------------------ RX reactions and replies
    # Annotations keyed by Hermes ids (never a second history store). A reaction is
    # feedback only: nothing here starts a turn or touches /v1/runs/{id}/approval.
    def rx_unavailable(session_id: str) -> JSONResponse:
        """The RX tables are absent (rx.missing_table): 503, never a bare 500."""
        log.warning("reaction session=%s kind=%s", session_id, rx.UNAVAILABLE)
        return _err(503, rx.UNAVAILABLE, "reactions and replies are unavailable on this bridge right now")

    @router.post("/sessions/{session_id}/reactions")
    async def react(session_id: str, request: Request, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        try:
            body = await request.json()
        except ValueError:
            body = None
        body = body if isinstance(body, dict) else {}
        message_id, reaction = body.get("message_id"), body.get("reaction")
        if not rx.valid_message_id(message_id):
            return _err(400, "bad_message_id", "message_id must be an integer Hermes message id")
        if reaction not in rx.REACTIONS:
            return _err(400, "bad_reaction", "reaction must be one of " + ", ".join(rx.REACTIONS))
        if await fetch_session(p, session_id) is None:
            return _err(404, "unknown_session", "no such session")  # unknown or another profile's
        try:
            result = store.toggle_reaction(p, session_id, message_id, reaction, now=state.clock())
        except sqlite3.OperationalError as exc:
            if not rx.missing_table(exc):
                raise  # a genuine DB error stays a 500
            return rx_unavailable(session_id)
        log.info("reaction session=%s kind=%s", session_id, result)
        return {"message_id": message_id, "reaction": reaction, "state": result}

    @router.get("/sessions/{session_id}/reactions")
    async def reactions(session_id: str, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        try:
            rows = store.session_reactions(p, session_id)
        except sqlite3.OperationalError as exc:
            if not rx.missing_table(exc):
                raise
            return rx_unavailable(session_id)
        return {"reactions": {str(k): v for k, v in rows.items()}}

    @router.get("/sessions/{session_id}/replies")
    async def replies(session_id: str, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        try:
            rows = store.session_replies(p, session_id)
        except sqlite3.OperationalError as exc:
            if not rx.missing_table(exc):
                raise
            return rx_unavailable(session_id)
        return {"items": [{"message_id": r["message_id"], "reply_to_id": r["reply_to_id"]} for r in rows]}

    async def session_messages(p: Principal, session_id: str) -> Optional[list]:
        """Hermes's history rows for this session, or None (never raises)."""
        try:
            r = await upstream.request("GET", Upstream.session_path(p.profile, session_id, "/messages"))
            rows = r.json().get("data") if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError, AttributeError):
            return None
        return rows if isinstance(rows, list) else None

    async def bind_reply(p: Principal, session_id: str, reply_key: str, reply_to_id: int, message) -> None:
        """The run ended: find the user message Hermes stored for this turn and record
        its id. Not found (or any error) leaves message_id NULL. Never raises."""
        bound = False
        try:
            want = message_hash(message)
            rows = await session_messages(p, session_id) or []
            found = None
            for m in reversed(rows):
                if (isinstance(m, dict) and m.get("role") == "user" and rx.valid_message_id(m.get("id"))
                        and m["id"] > reply_to_id and _content_hash(m.get("content")) == want):
                    found = m["id"]
                    break
            if found is not None:
                bound = store.bind_reply(p, session_id, reply_key, found)
        except Exception as exc:  # noqa: BLE001 - metadata never fails a turn
            log.warning("reply bind_failed session=%s kind=%s", session_id, rx.failure_kind(exc))
        log.info("reply session=%s bound=%s", session_id, "yes" if bound else "no")

    def my_live_runs(p: Principal) -> list[Run]:
        """The caller's live runs (user AND profile), from bridge memory only."""
        return [r for r in list(state.streams.values())
                if r.user_id == p.user_id and r.profile == p.profile and not r.done]

    async def fill_titles(p: Principal, runs: list[Run]) -> None:
        """RD-B2/B4: each run's session title, asked of Hermes once per run (then at most
        every TITLE_RETRY_S while untitled), never longer than TITLE_WAIT_S per call."""
        now = time.monotonic()
        todo = {r.session_id: r for r in runs if r.session_title is None
                and (r.title_tried_at is None or now - r.title_tried_at >= TITLE_RETRY_S)}
        if not todo:
            return

        async def one(sid: str) -> Optional[str]:
            try:
                sess = await asyncio.wait_for(fetch_session(p, sid), TITLE_WAIT_S)
            except (asyncio.TimeoutError, Exception):  # noqa: BLE001 - a title is a nicety
                return None
            t = sess.get("title") if isinstance(sess, dict) else None
            return display_title(sess) if isinstance(t, str) and t.strip() else None

        titles = await asyncio.gather(*(one(sid) for sid in todo))
        for sid, title in zip(todo, titles):
            for r in runs:
                if r.session_id == sid:
                    r.title_tried_at = now
                    if title:
                        r.session_title = title

    async def running_items(p: Principal) -> list[dict]:
        """RD-B4: the caller's live runs with progress, newest first (/runs?active=1, Pulse)."""
        runs = my_live_runs(p)
        await fill_titles(p, runs)
        out = []
        for run in runs:
            row = store.get_run(run.row)
            out.append({"session_id": run.session_id, "run_id": run.run_id,
                        "started_at": row["started_at"] if row is not None else None,
                        "detached": run.detached, "last_seq": run.last_seq,
                        "step": run.step, "current_tool": run.current_tool,
                        "current_preview": run.current_preview, "tool_count": run.tool_count,
                        "awaiting_approval": bool(live_approvals(run)) if run.chat_path == "runs" else False,
                        "session_title": run.session_title})
        out.sort(key=lambda r: r["started_at"] or 0, reverse=True)
        return out

    @router.get("/runs")
    async def active_runs(active: Optional[str] = None, p: Principal = Depends(principal)):
        """The caller's live runs (attached or detached), newest first."""
        if active not in (None, "1", "true"):
            return _err(400, "invalid_request", "only active=1 is supported")
        return {"object": "list", "data": await running_items(p)}

    RUN_LIST_MAX = 50

    @router.get("/sessions/{session_id}/runs")
    async def session_runs(session_id: str, limit: Optional[str] = None, p: Principal = Depends(principal)):
        """RD-B6: the caller's runs of this chat, newest first (limit 1..50, default 20):
        [{run_id, started_at, ended_at, status, tool_count, duration_s}]. A live run's
        tool_count comes from memory (its row is written when it ends)."""
        valid_session_id(session_id)
        try:
            n = int(limit) if limit not in (None, "") else 20
        except ValueError:
            return _err(400, "invalid_request", "limit must be an integer")
        if not 1 <= n <= RUN_LIST_MAX:
            return _err(400, "invalid_request", f"limit must be 1..{RUN_LIST_MAX}")
        live = {r.row: r for r in my_live_runs(p) if r.session_id == session_id}
        out = []
        for row in store.list_runs(p, session_id, n):
            run = live.get(row["id"])
            ended = row["ended_at"]
            out.append({"run_id": row["run_id"], "started_at": row["started_at"], "ended_at": ended,
                        "status": row["status"],
                        "tool_count": run.tool_count if run is not None else row["tool_count"],
                        "duration_s": round(ended - row["started_at"], 1) if ended is not None else None})
        log.info("runs list session=%s n=%s", session_id, len(out))
        return out

    @router.get("/sessions/{session_id}/runs/{run_id}/events")
    async def resume_run(session_id: str, run_id: str, request: Request,
                         after: Optional[str] = None, p: Principal = Depends(principal)):
        """Resume a run's stream: replay events with seq > after, then tail it live.

        `after` (query) wins over `Last-Event-ID`; default 0 replays everything.
        Chunks are the exact bytes the live stream sent (same `id: <seq>` lines).
        A reader only: closing it never cancels the run.
        """
        valid_session_id(session_id)
        if not RUN_ID_RE.match(run_id):
            return _err(400, "invalid_run_id", "invalid run id")
        raw = after if after is not None else request.headers.get("last-event-id")
        try:
            since = int(raw) if raw not in (None, "") else 0
        except ValueError:
            since = -1
        if since < 0:
            return _err(400, "invalid_after", "after / Last-Event-ID must be a non-negative integer")
        run = state.runs.get(user_id=p.user_id, profile=p.profile, session_id=session_id, run_id=run_id)
        if run is None:
            # Unknown, pruned and someone else's run are indistinguishable on purpose.
            return _err(404, "run_not_available", "this run can no longer be resumed; refetch history")
        if run.trimmed_for(since):
            log.info("resume trimmed session=%s run=%s after=%s", session_id, run_id, since)
            return JSONResponse({"error": {
                "code": "run_events_trimmed",
                "message": "events after this seq are no longer buffered; refetch history",
                "oldest_resumable_after": run.trimmed_through}}, status_code=409)
        log.info("resume start session=%s run=%s after=%s status=%s", session_id, run_id, since, run.status)
        return StreamingResponse(follow(run, since, resumed=True), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    @router.post("/sessions/{session_id}/cancel")
    async def cancel(session_id: str, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        key = (p.user_id, session_id)
        run = state.streams.get(key)
        pending = state.starting.get(key)
        if (run is None or run.done) and pending is not None:
            # SEND (P1-B): the turn is still starting (no upstream run id yet). Record the
            # Stop; start_turn applies it as soon as the run exists, or never sends it.
            pending.cancel = True
            log.info("cancel pending session=%s sent=%s", session_id, pending.sent)
            return {"cancelled": True, "pending": True, "session_id": session_id, "run_id": None}
        if run is None or run.done:
            return _err(404, "no_active_stream", "no in-flight response for this session")
        await cancel_run(p, run)
        return {"cancelled": True, "pending": False, "session_id": session_id, "run_id": run.run_id}

    async def cancel_run(p: Principal, run: Run) -> None:
        """Stop a registered run: Hermes /v1/runs/{id}/stop, else close the stream."""
        session_id = run.session_id
        if run.chat_path == "runs" and run.run_id:
            # Ask Hermes to stop; it interrupts the agent and sends run.cancelled, which
            # ends our run. If it can't, or doesn't within the grace, close the stream.
            code = await stop_upstream_run(p.profile, run.run_id)
            if code == 200:
                asyncio.get_running_loop().call_later(RUNS_STOP_GRACE_S, run.stop, _CANCELLED)
            else:
                run.stop(_CANCELLED)
            log.info("cancel session=%s run=%s detached=%s upstream_stop=%s",
                     session_id, run.run_id, run.detached, code)
        else:
            run.stop(_CANCELLED)
            log.info("cancel session=%s run=%s detached=%s", session_id, run.run_id, run.detached)

    @router.post("/sessions/{session_id}/steer")
    async def steer(session_id: str, request: Request, p: Principal = Depends(principal)):
        """STEER: add guidance to the session's live run -> /v1/runs/{run_id}/steer.

        Hermes injects the text into the running agent's next tool result: no user
        message in history, no new run, nothing on the relay. The run is the one cancel
        would stop (state.streams / state.starting); the text is never logged.
        """
        valid_session_id(session_id)
        try:
            body = await request.json()
        except ValueError:
            body = None
        text = body.get("text") if isinstance(body, dict) else None
        if not isinstance(text, str) or not text.strip():
            return _err(400, "empty_steer_text", "text must be a non-empty string")
        if len(text) > STEER_MAX_BYTES or len(text.encode("utf-8", "surrogatepass")) > STEER_MAX_BYTES:
            return _err(413, "steer_too_long", f"steer text is limited to {STEER_MAX_BYTES} bytes")
        refused = await require(p, "steer")
        if refused is not None:
            return refused
        key = (p.user_id, session_id)
        run = state.streams.get(key)
        if run is None or run.done:
            if state.starting.get(key) is not None:
                # Accepted but not yet a Hermes run (the gap pending.cancel covers):
                # nothing to steer yet. The app queues the text as a message instead.
                log.info("steer refused session=%s reason=run_not_started", session_id)
                return _err(409, "run_not_started", "the run has not started yet; send it as a message")
            log.info("steer refused session=%s reason=no_active_run", session_id)
            return _err(409, "no_active_run", "no in-flight response for this session")
        if not run.run_id:
            log.info("steer refused session=%s reason=run_not_started", session_id)
            return _err(409, "run_not_started", "the run has not started yet; send it as a message")
        run_id = run.run_id
        if run.steers >= STEERS_PER_RUN:
            # DR-5: Hermes concatenates pending steers into one tool-result note.
            log.info("steer refused session=%s reason=too_many_steers", session_id)
            return _err(429, "too_many_steers", f"at most {STEERS_PER_RUN} steers per response")
        try:
            r = await upstream.request("POST", Upstream.run_path(p.profile, run_id, "/steer"),
                                       json={"text": text})
        except httpx.HTTPError as exc:
            log.warning("steer failed session=%s run=%s kind=%s", session_id, run_id, type(exc).__name__)
            return _err(502, "upstream_error", "Hermes API server unreachable")
        log.info("steer session=%s run=%s status=%s", session_id, run_id, r.status_code)
        if r.status_code == 200:
            run.steers += 1
            return {"steered": True, "session_id": session_id, "run_id": run_id}
        if r.status_code == 404:  # Hermes no longer has it: finished between lookup and steer
            return _err(409, "no_active_run", "no in-flight response for this session")
        if r.status_code == 409:
            try:
                err = (r.json() or {}).get("error") or {}
            except (ValueError, AttributeError):
                err = {}
            code = err.get("code") if isinstance(err, dict) and isinstance(err.get("code"), str) else "run_not_steerable"
            return _err(409, code, "this run can't be steered right now")
        if r.status_code >= 500:
            return _err(502, "upstream_error", "Hermes failed to steer the run")
        return _passthrough(r)

    def lost_reply(pending: Pending, exc: Exception) -> None:
        """The turn request failed. If it may have reached Hermes, the turn is uncertain."""
        if not isinstance(exc, NOT_SENT_ERRORS):
            pending.outcome = "uncertain"

    async def history_len(p: Principal, session_id: str) -> Optional[int]:
        try:
            r = await upstream.request("GET", Upstream.session_path(p.profile, session_id, "/messages"))
            rows = r.json().get("data") if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError, AttributeError):
            return None
        return len(rows) if isinstance(rows, list) else None

    async def open_session_turn(p: Principal, session_id: str, message, system_message, pending: Pending):
        """HERMES_CHAT_PATH=session: POST /api/sessions/{id}/chat/stream."""
        payload: dict[str, Any] = {"message": message}
        if system_message:
            payload["system_message"] = system_message
        if pending.turn_id:
            pending.history_len = await history_len(p, session_id)  # to reconcile a lost reply
        if pending.cancel:
            return _CANCELLED
        pending.sent = True
        try:
            resp = await upstream.open_stream(Upstream.session_path(p.profile, session_id, "/chat/stream"), payload)
        except httpx.HTTPError as exc:
            log.warning("stream open_failed session=%s kind=%s", session_id, type(exc).__name__)
            lost_reply(pending, exc)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        if resp.status_code != 200 or not resp.headers.get("content-type", "").startswith("text/event-stream"):
            return await _rejected(resp, session_id)
        return resp, None

    async def open_runs_turn(p: Principal, session_id: str, message, system_message, pending: Pending, *,
                             model: Optional[str] = None, toolsets: Optional[list] = None):
        """HERMES_CHAT_PATH=runs: POST /v1/runs, then GET its events.

        /v1/runs doesn't load the session's history itself, so pass it as
        conversation_history (role/content of user and assistant turns only; tool
        detail between turns is the accepted cost of D1). With `session_id` Hermes
        persists the turn into that session.
        """
        try:
            hist = await upstream.request("GET", Upstream.session_path(p.profile, session_id, "/messages"))
        except httpx.HTTPError as exc:
            log.warning("stream open_failed session=%s kind=%s", session_id, type(exc).__name__)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        if hist.status_code != 200:
            return _passthrough(hist)
        rows = hist.json().get("data") if isinstance(hist.json(), dict) else None
        pending.history_len = len(rows) if isinstance(rows, list) else None
        history = [{"role": m["role"], "content": m["content"]} for m in (rows or [])
                   if isinstance(m, dict) and m.get("role") in ("user", "assistant")
                   and isinstance(m.get("content"), str) and m["content"]]
        body: dict[str, Any] = {"input": message, "session_id": session_id, "conversation_history": history}
        model = model or store.get_session_model(p, session_id)
        if model:
            # A one-turn override (retry with another model), else /model (S2): an id from GET /v1/models.
            body["model"] = model
        if toolsets:
            body["toolsets"] = toolsets  # S4: Hermes narrows to these (never widens); checked by caller
        if system_message:
            body["instructions"] = system_message
        if pending.cancel:
            return _CANCELLED  # Stop before the turn left: Hermes never sees it
        pending.sent = True
        try:
            started = await upstream.request("POST", Upstream.run_path(p.profile), json=body)
        except httpx.HTTPError as exc:
            log.warning("stream open_failed session=%s kind=%s", session_id, type(exc).__name__)
            lost_reply(pending, exc)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        try:
            run_id = (started.json() or {}).get("run_id") if started.status_code in (200, 202) else None
        except ValueError:
            run_id = None
        if not isinstance(run_id, str) or not RUN_ID_RE.match(run_id):
            log.info("stream rejected session=%s status=%s", session_id, started.status_code)
            # A 4xx (and 503 busy) is Hermes refusing before it starts anything. Any
            # other answer without a run id leaves us unable to say it didn't start.
            if not (400 <= started.status_code < 500 or started.status_code == 503):
                pending.outcome = "uncertain"
            return _passthrough(started) if started.status_code >= 400 else \
                _err(502, "upstream_bad_response", "unexpected upstream response")
        pending.run_id = run_id
        try:
            resp = await upstream.open_stream(Upstream.run_path(p.profile, run_id, "/events"), method="GET")
        except httpx.HTTPError as exc:
            log.warning("stream open_failed session=%s run=%s kind=%s", session_id, run_id, type(exc).__name__)
            await stop_upstream_run(p.profile, run_id)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        if resp.status_code != 200 or not resp.headers.get("content-type", "").startswith("text/event-stream"):
            await stop_upstream_run(p.profile, run_id)
            return await _rejected(resp, session_id)
        log.info("runs start session=%s run=%s history=%s", session_id, run_id, len(history))
        return resp, run_id

    async def _rejected(resp: httpx.Response, session_id: str) -> JSONResponse:
        try:
            raw = await resp.aread()
        finally:
            await resp.aclose()
        log.info("stream rejected session=%s status=%s", session_id, resp.status_code)
        try:
            return JSONResponse(json.loads(raw), status_code=resp.status_code)
        except ValueError:
            return _err(502, "upstream_bad_response", "unexpected upstream response")

    def _passthrough(resp: httpx.Response) -> JSONResponse:
        try:
            return JSONResponse(resp.json(), status_code=resp.status_code)
        except ValueError:
            return _err(502, "upstream_bad_response", "unexpected upstream response")

    async def binding_ok() -> bool:
        """R1: Hermes advertises run_approval_binding (cached caps; re-read once if not)."""
        if binding.binding_live(state.caps):
            return True
        return bool(binding.binding_live(await refresh_caps()))

    def approval_run(session_id: str, run_id: str, p: Principal) -> Run | JSONResponse:
        valid_session_id(session_id)
        if not RUN_ID_RE.match(run_id):
            return _err(400, "invalid_run_id", "invalid run id")
        run = state.runs.get(user_id=p.user_id, profile=p.profile, session_id=session_id, run_id=run_id)
        if run is None:
            # Unknown, pruned and someone else's run look the same (as on resume).
            return _err(404, "run_not_available", "no such run")
        if run.chat_path != "runs":
            return _err(409, "approval_not_supported", "this run has no approval channel")
        return run

    def live_approvals(run: Run) -> list[dict]:
        """Pending approvals of a run, oldest first, without the ones past their deadline
        (Hermes has denied those). Dropped from the run as they lapse."""
        now = state.clock()
        for aid in [a for a, e in run.approvals.items() if e["expires_at"] <= now]:
            run.approvals.pop(aid, None)
        return list(run.approvals.values())

    @router.get("/sessions/{session_id}/runs/{run_id}/approval")
    async def run_approval_pending(session_id: str, run_id: str, p: Principal = Depends(principal)):
        """R4: what this run is waiting on, from bridge state: [{approval_id, command,
        description, expires_at}], oldest first. The Inbox shows the command and binds its
        Approve button to that approval_id. Empty when nothing is pending (or the run is
        gone after a bridge restart); `bound` false when Hermes can't bind answers."""
        run = approval_run(session_id, run_id, p)
        if isinstance(run, JSONResponse):
            return run
        bound = await binding_ok()
        rules = rules_now(p)
        items = [binding.public(e, binding.trigger(e, rules)) for e in live_approvals(run)] \
            if bound and not run.done else []
        log.info("approval pending session=%s run=%s count=%s bound=%s", session_id, run_id, len(items), bound)
        return {"object": "list", "run_id": run_id, "bound": bound, "data": items}

    def rules_now(p: Principal) -> Optional[rules_mod.Current]:
        """RD-B3: the rules in force, from the config GET /approval-rules reads. That route
        serves the default profile only, so other profiles get None (rule null)."""
        if p.profile != "default":
            return None
        return rules_mod.snapshot(hermes_config_path(settings.hermes_config_path))

    async def approval_items(p: Principal) -> tuple[bool, list[dict]]:
        """RD-B2: (bound, every live pending approval of the caller across runs), oldest
        first. Bridge memory only; empty when Hermes can't bind answers (R1: nothing
        answerable to show)."""
        runs = [r for r in my_live_runs(p) if r.chat_path == "runs" and r.run_id]
        pending = [(r, e) for r in runs for e in live_approvals(r)]
        # Polled (Pulse): cached capabilities, read from Hermes only while still unknown
        # (then cached), never re-asked on every poll of an unpatched Hermes.
        live = binding.binding_live(state.caps)
        if live is None and pending:
            live = await binding_ok()
        bound = bool(live)
        if not pending or not bound:
            return bound, []
        await fill_titles(p, list({id(r): r for r, _ in pending}.values()))
        rules = rules_now(p)
        out = []
        for r, e in sorted(pending, key=lambda x: (x[1]["expires_at"], x[1]["index"])):
            item = binding.public(e, binding.trigger(e, rules))
            out.append({"approval_id": item["approval_id"], "session_id": r.session_id, "run_id": r.run_id,
                        "session_title": r.session_title, "command": item["command"],
                        "command_complete": item["command_complete"], "description": item["description"], "expires_at": item["expires_at"],
                        "trigger": item["trigger"]})
        return True, out

    @router.get("/approvals")
    async def pending_approvals(p: Principal = Depends(principal)):
        """RD-B2: {object, bound, data:[{approval_id, session_id, run_id, session_title,
        command, description, expires_at, trigger}]}, at most APPROVALS_MAX, soonest
        deadline first. Counts only in the log."""
        bound, items = await approval_items(p)
        log.info("approvals list count=%s bound=%s", len(items), bound)
        return {"object": "list", "bound": bound, "data": items[:APPROVALS_MAX]}

    @router.post("/sessions/{session_id}/runs/{run_id}/approval")
    async def run_approval(session_id: str, run_id: str, request: Request, p: Principal = Depends(principal)):
        """Answer ONE pending `approval.request` (HERMES_CHAT_PATH=runs) -> /v1/runs/{id}/approval.

        Body {"choice": "once"|"deny", "approval_id": "<id from the card / GET>"}. R2: only
        once/deny, for everyone. R1: the answer is forwarded with its approval_id, and only
        for an approval this run is still waiting on; Hermes (approval-binding patch)
        consumes that id atomically. Anything else is refused, never applied to another
        command: 409 approval_stale (answered, expired, unknown, other run) or 409
        approval_binding_unavailable (Hermes without the patch)."""
        try:
            body = await request.json()
        except ValueError:
            body = None
        choice = body.get("choice") if isinstance(body, dict) else None
        if choice not in APPROVAL_CHOICES:
            return _err(400, "invalid_approval_choice",
                        "choice must be once or deny; permanent rules are set in the admin rules editor")
        run = approval_run(session_id, run_id, p)
        if isinstance(run, JSONResponse):
            return run
        if not await binding_ok():
            log.warning("approval refused session=%s run=%s reason=binding_unavailable", session_id, run_id)
            return _err(409, "approval_binding_unavailable",
                        "Hermes can't bind an answer to one approval (approval-binding patch missing); "
                        "answer it on the box")
        aid = binding.valid_approval_id(body.get("approval_id"))
        if aid is None:
            return _err(400, "invalid_approval_id", "approval_id of the approval you are answering is required")
        entry = next((e for e in live_approvals(run) if e["approval_id"] == aid), None) if not run.done else None
        if entry is None:
            log.info("approval refused session=%s run=%s reason=stale", session_id, run_id)
            return _err(409, "approval_stale", "that approval is no longer waiting (answered, expired or unknown)")
        if choice == "once" and not entry.get("command_complete"):
            # R4 / FIX-F1/F2: nobody can have seen the exact command (none, blank, or cut by a
            # limit), so it can't be approved from the phone. Deny stays possible.
            log.info("approval refused session=%s run=%s reason=incomplete", session_id, run_id)
            return _err(409, "approval_incomplete",
                        "the full command of this approval isn't available, so it can only be denied here")
        try:
            r = await upstream.request("POST", Upstream.run_path(p.profile, run_id, "/approval"),
                                       json={"choice": choice, "approval_id": aid})
        except httpx.HTTPError as exc:
            log.warning("approval failed session=%s run=%s kind=%s", session_id, run_id, type(exc).__name__)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        log.info("approval session=%s run=%s choice=%s status=%s", session_id, run_id, choice, r.status_code)
        if r.status_code == 200:
            run.approvals.pop(aid, None)
            try:
                store.record_approval_answer(p, run_id, choice, now=state.clock(), index=entry["index"])
            except Exception as exc:  # noqa: BLE001
                log.warning("approval history_failed run=%s kind=%s", run_id, type(exc).__name__)
        elif r.status_code in (404, 409):
            # Hermes no longer has it (answered elsewhere, timed out, run ended): stale.
            run.approvals.pop(aid, None)
            return _err(409, "approval_stale", "that approval is no longer waiting (answered, expired or unknown)")
        return _passthrough(r)

    @router.post("/sessions/{session_id}/messages")
    async def send_message(session_id: str, request: Request, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            return _err(400, "missing_message", "body must be {\"message\": ...}")
        message = body.get("message")
        attachments = body.get("attachments")
        if attachments is not None and not (
                isinstance(attachments, list) and len(attachments) <= MAX_ATTACHMENTS
                and all(isinstance(a, str) for a in attachments)):
            return _err(400, "bad_attachment", f"attachments must be a list of at most {MAX_ATTACHMENTS} upload ids")
        if attachments:
            # W2-B: text (possibly empty) plus one note line per file; a list message can't carry it.
            if message is not None and not isinstance(message, str):
                return _err(400, "invalid_request", "with attachments, message must be a string")
        elif not message or not isinstance(message, (str, list)):
            return _err(400, "missing_message", "body must be {\"message\": ...}")
        turn_id = body.get("turn_id")
        if turn_id is not None and not (isinstance(turn_id, str) and TURN_ID_RE.match(turn_id)):
            return _err(400, "invalid_turn_id", "turn_id must be 8-64 of A-Z a-z 0-9 _ -")
        toolsets = None
        if "toolsets" in body and body["toolsets"] is not None:
            toolsets = body["toolsets"]
            if not (isinstance(toolsets, list) and 0 < len(toolsets) <= MAX_TOOLSETS
                    and all(isinstance(t, str) and TOOLSET_NAME_RE.match(t) for t in toolsets)):
                return _err(400, "invalid_toolsets", "toolsets must be a non-empty list of toolset names")
            toolsets = list(dict.fromkeys(toolsets))
            if (refused := await require(p, "tool_toggles")) is not None:
                return refused
        reply_to = None
        if body.get("reply_to") is not None:
            raw = body["reply_to"]
            if not isinstance(raw, dict):
                return _err(400, "invalid_request", "reply_to must be {\"message_id\": int, \"snippet\": str}")
            if not rx.valid_message_id(raw.get("message_id")):
                return _err(400, "bad_message_id", "reply_to.message_id must be an integer Hermes message id")
            if raw.get("snippet") is not None and not isinstance(raw.get("snippet"), str):
                return _err(400, "invalid_request", "reply_to.snippet must be a string")
            # DR-1: the device's snippet is display-only and never read here; the quote
            # in the prompt comes from Hermes's own history row for message_id.
            reply_to = {"message_id": raw["message_id"]}
        refused = session_guard(p, session_id, busy=False)  # never into a compressed-away parent
        if refused is not None:
            return refused
        if attachments:
            notes = attachment_notes(p, session_id, attachments)
            if isinstance(notes, JSONResponse):
                return notes  # nothing sent
            text = (message or "").rstrip()
            message = text + "\n\n" + "\n".join(notes) if text.strip() else "\n".join(notes)
            log.info("message attachments session=%s count=%s", session_id, len(notes))
        return await start_turn(request, p, session_id, message, toolsets=toolsets, turn_id=turn_id,
                                reply_to=reply_to)

    def attachment_notes(p: Principal, session_id: str, ids: list) -> list[str] | JSONResponse:
        """One `Attached: <abs path> (<mime>, <size> B)` line per upload, or 400
        bad_attachment if any id is unknown, foreign, deleted or from another chat."""
        notes = []
        for upload_id in dict.fromkeys(ids):
            row = store.get_upload(p, upload_id) if uploads_mod.UPLOAD_ID_RE.match(upload_id) else None
            path = state.uploads.path_for(p.profile, p.user_name, upload_id, row["name"]) if row else None
            if row is None or path is None or row["session_id"] != session_id:
                log.info("message attachment_rejected session=%s", session_id)
                return _err(400, "bad_attachment", "unknown, deleted or foreign upload_id")
            notes.append(uploads_mod.human_note(path, row["mime"], row["size"]))
        return notes

    async def api_call_count(p: Principal, session_id: str) -> Optional[int]:
        """Hermes's session counter of model API calls (update_token_counts), or None."""
        try:
            r = await upstream.request("GET", Upstream.session_path(p.profile, session_id), timeout=5.0)
            sess = r.json().get("session") if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError, AttributeError):
            return None
        n = sess.get("api_call_count") if isinstance(sess, dict) else None
        return n if isinstance(n, int) and not isinstance(n, bool) else None

    def turn_json(status: int, turn_id: str, session_id: str, st: str, run_id: Optional[str]) -> JSONResponse:
        """A repeat of a turn whose run can't be streamed: Hermes has it (history will)."""
        return JSONResponse({"turn_id": turn_id, "session_id": session_id, "state": st, "run_id": run_id},
                            status_code=status)

    def attach_stream(run: Run, turn_id: str) -> StreamingResponse:
        log.info("turn attached session=%s run=%s status=%s", run.session_id, run.run_id, run.status)
        return StreamingResponse(follow(run, 0, resumed=True), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no",
                                          "X-Bridge-Run-Row": str(run.row), "X-Bridge-Turn": "attached"})

    async def reconcile(p: Principal, session_id: str, msg_hash: Optional[str], before: Optional[int],
                        *, tries: int) -> bool:
        """Did Hermes take this turn although its reply was lost? True once the user turn
        shows up in the session history after `before` rows. Hermes has no way to list
        runs or look one up by session (api_server.py 0.19.0), so this is the only check;
        it persists the turn per agent step, so absence is not proof it wasn't taken."""
        if msg_hash is None or before is None:
            return False
        for i in range(tries):
            if i:
                await asyncio.sleep(RECONCILE_WAIT_S)
            try:
                r = await upstream.request("GET", Upstream.session_path(p.profile, session_id, "/messages"))
                rows = r.json().get("data") if r.status_code == 200 else None
            except (httpx.HTTPError, ValueError, AttributeError):
                rows = None
            if isinstance(rows, list) and any(
                    isinstance(m, dict) and m.get("role") == "user" and _content_hash(m.get("content")) == msg_hash
                    for m in rows[before:]):
                return True
        return False

    async def repeat_turn(p: Principal, session_id: str, turn_id: str):
        """SEND (P1-A): a turn_id the bridge has seen. A response, or None to start it
        (it never reached Hermes)."""
        key = (p.user_id, session_id)
        row = store.get_turn(p, turn_id)
        if row is None:
            return None
        if row["session_id"] != session_id:
            return _err(409, "turn_conflict", "this turn_id belongs to another chat")
        if row["state"] == "starting":
            pending = state.starting.get(key)
            if pending is not None and pending.turn_id == turn_id:
                # The phone gave up on an attempt that is still opening upstream: wait for it.
                try:
                    await asyncio.wait_for(pending.ready.wait(), TURN_WAIT_S)
                except TimeoutError:
                    return _err(503, "turn_pending", "this message is still being started; try again")
                row = store.get_turn(p, turn_id)
            else:
                # Left 'starting' by a bridge that stopped mid-start: nobody knows.
                store.update_turn(p, turn_id, state="uncertain")
                row = store.get_turn(p, turn_id)
        st = row["state"]
        if st == "rejected":
            return None  # Hermes refused it or never got it: safe to start
        run = None
        if row["run_id"]:
            run = state.runs.get(user_id=p.user_id, profile=p.profile, session_id=session_id, run_id=row["run_id"])
        live = state.streams.get(key)
        if run is None and live is not None and getattr(live, "turn_id", None) == turn_id:
            run = live  # session path before the first event named the run
        if run is not None:
            return attach_stream(run, turn_id)
        log.info("turn repeat session=%s state=%s run=%s", session_id, st, row["run_id"])
        if st in ("completed", "accepted"):
            return turn_json(200 if st == "completed" else 202, turn_id, session_id, st, row["run_id"])
        if st == "running":
            # Its Run is gone (bridge restart); Hermes still finishes it, history will have it.
            return turn_json(202, turn_id, session_id, "accepted", row["run_id"])
        if st == "uncertain":
            if await reconcile(p, session_id, row["message_hash"], row["history_len"], tries=1):
                store.update_turn(p, turn_id, state="accepted")
                log.info("turn reconciled session=%s state=accepted", session_id)
                return turn_json(202, turn_id, session_id, "accepted", None)
            return _err(409, "turn_uncertain",
                        "this message may have reached Hermes; check the chat before resending")
        if st == "cancelled":
            return _err(409, "turn_cancelled", "this message was stopped")
        return _err(409, "turn_failed", "this message failed after Hermes took it; check the chat before resending")

    async def start_turn(request: Request, p: Principal, session_id: str, message, *,
                         in_op: bool = False, model: Optional[str] = None,
                         toolsets: Optional[list] = None, turn_id: Optional[str] = None,
                         reply_to: Optional[dict] = None):
        """Start one agent turn and stream it (POST /messages, and /retry after its rewind).

        `in_op`: the caller holds this session's command slot (session_op).
        `turn_id` (SEND P1-A): the app's id for this message; a repeat never starts a
        second run (README: Send safety).
        `reply_to` (RX): {message_id} this message replies to (the quote comes from history).
        """
        key = (p.user_id, session_id)
        if turn_id is not None:
            repeated = await repeat_turn(p, session_id, turn_id)
            if repeated is not None:
                return repeated
        # From here to the reservation there is no await: two sends can't both pass.
        if key in state.streams or key in state.starting or (key in state.ops and not in_op):
            # Includes a detached run: it is still this session's live turn.
            return _err(409, "stream_active", "a response is already streaming for this session")
        pending = Pending(profile=p.profile, turn_id=turn_id)
        state.starting[key] = pending
        msg_hash = message_hash(message) if turn_id is not None else None
        if turn_id is not None:
            store.begin_turn(p, turn_id, session_id, msg_hash)
        log.info("turn starting session=%s keyed=%s", session_id, turn_id is not None)
        final = "rejected"
        try:
            resp = await _start_turn(request, p, session_id, message, pending, in_op=in_op,
                                     model=model, toolsets=toolsets, reply_to=reply_to)
            if pending.cancel and not pending.sent:
                final = "cancelled"
            elif isinstance(resp, StreamingResponse):
                final = "running"
            elif pending.outcome == "uncertain":
                # Hermes may have it. Look for it before saying so; never start it again.
                if await reconcile(p, session_id, msg_hash, pending.history_len, tries=RECONCILE_TRIES):
                    final = "accepted"
                    resp = turn_json(202, turn_id or "", session_id, "accepted", None) if turn_id else resp
                else:
                    final = "uncertain"
                    if turn_id:
                        resp = _err(409, "turn_uncertain",
                                    "this message may have reached Hermes; check the chat before resending")
                log.info("turn lost_reply session=%s state=%s", session_id, final)
            elif pending.run_id is not None:
                final = "failed"  # Hermes took it, then its events couldn't be read (run stopped)
            return resp
        except BaseException:
            final = "uncertain" if pending.sent else "rejected"
            raise
        finally:
            if state.starting.get(key) is pending:
                del state.starting[key]
            if turn_id is not None and final != "running":
                store.update_turn(p, turn_id, state=final, run_id=pending.run_id,
                                  history_len=pending.history_len)
            pending.ready.set()

    def close_run_row(run_row: int, status: str, **fields) -> bool:
        """RUNFIX: the one terminal write of a runs row. Never raises.

        Tries the full write, then (on a DB error) the minimal one, ended_at+status, so
        a transient error still leaves the row terminal. If both fail the row stays
        open until the next boot's reconcile marks it orphaned. Logs metadata only.
        """
        now = time.time()
        try:
            store.update_run(run_row, ended_at=now, status=status, **fields)
            return True
        except Exception as exc:  # noqa: BLE001
            log.warning("run update_failed row=%s status=%s kind=%s; retrying minimal",
                        run_row, status, type(exc).__name__)
        try:
            store.update_run(run_row, ended_at=now, status=status)
            return True
        except Exception as exc:  # noqa: BLE001
            log.error("run update_failed row=%s status=%s kind=%s; left for boot reconcile",
                      run_row, status, type(exc).__name__)
            return False

    async def _start_turn(request: Request, p: Principal, session_id: str, message, pending: Pending, *,
                          in_op: bool, model: Optional[str], toolsets: Optional[list],
                          reply_to: Optional[dict] = None):
        key = (p.user_id, session_id)
        turn_id = pending.turn_id
        temporary = temporary_row(p, session_id) is not None
        if temporary:
            # W3-B: every turn of a temporary chat narrows toolsets (no memory,
            # session_search or skills), on every route that starts one. Fail closed.
            if (refused := await temporary_refused(p)) is not None:
                return refused
            narrowed = await temporary_toolsets(p, toolsets)
            if isinstance(narrowed, JSONResponse):
                return narrowed
            toolsets = narrowed

        t0 = time.monotonic()
        pipeline = card_pipeline(request, p, session_id)
        system_parts = []
        user_dir = artifacts.user_dir(p.profile)
        if user_dir is not None and settings.artifact_prompt:
            saved_state = None
            # F4: page JS writes saved state, so it reaches the prompt only when the operator
            # opts in (HERMES_MOBILE_ARTIFACT_STATE_PROMPT=1), fenced as untrusted data.
            if settings.artifact_state_prompt:
                try:  # SEAM: one indexed query; a failure must never stop the turn
                    saved_state = artifact_state_summary(store.recent_artifact_state(p.profile))
                except Exception as exc:  # noqa: BLE001
                    log.warning("artifact state summary failed session=%s error=%s", session_id,
                                type(exc).__name__)
            ensure_preview_dir(user_dir)  # F12
            system_parts.append(artifact_prompt(user_dir, saved_state))
        if settings.artifact_prompt and pipeline.caps:
            system_parts.append(cards_prompt(registry))  # only apps that can show cards
        # RX: the reaction digest, then the reply context. system_message only, never the
        # user's text; a failure to read or write either never stops the turn.
        digest_rows: list = []
        try:
            digest_rows = store.unreported_reactions(p, session_id, rx.DIGEST_KINDS)
        except Exception as exc:  # noqa: BLE001
            log.warning("digest read_failed session=%s kind=%s", session_id, rx.failure_kind(exc))
        history = await session_messages(p, session_id) if (digest_rows or reply_to) else None
        messages_by_id = rx.message_index(history) if history is not None else None
        # DR-3: with history in hand, a reaction on an id that is not in this session is
        # dropped (marked reported with the rest), never shown.
        digest_shown = [r for r in digest_rows
                        if messages_by_id is None or r["message_id"] in messages_by_id]
        rx_nonce = secrets.token_hex(6)  # F4-style fences for this turn's quoted history
        system_parts.append(rx.digest_block([(r["message_id"], r["reaction"]) for r in digest_shown],
                                            messages_by_id, rx_nonce))
        reply_key = None
        if reply_to is not None:
            # DR-1: quoted from Hermes's history only; an id not found there gets no quote.
            target = (messages_by_id or {}).get(reply_to["message_id"])
            system_parts.append(rx.reply_block(reply_to["message_id"], target, rx_nonce))
            reply_key = turn_id or "rx" + secrets.token_hex(12)  # unkeyed send: a key of our own
            try:
                store.put_reply(p, session_id, reply_key, reply_to["message_id"], now=state.clock())
            except Exception as exc:  # noqa: BLE001
                log.warning("reply write_failed session=%s kind=%s", session_id, rx.failure_kind(exc))
                reply_key = None
        # Appended to Hermes's system prompt for this turn only; never stored.
        system_message = "\n\n".join(x for x in system_parts if x) or None
        runs_path = settings.chat_path == "runs"
        calls_before = await api_call_count(p, session_id)  # context meter (see produce)
        if pending.cancel:
            opened = _CANCELLED
        elif runs_path:
            opened = await open_runs_turn(p, session_id, message, system_message, pending, model=model,
                                          toolsets=toolsets)
        else:
            # Callers refuse model overrides and toolsets on this path first (501).
            assert model is None and toolsets is None
            opened = await open_session_turn(p, session_id, message, system_message, pending)
        if opened is _CANCELLED:
            # SEND (P1-B): Stop arrived before the turn left the bridge. Nothing to stop.
            log.info("turn cancelled_before_send session=%s", session_id)
            return StreamingResponse(iter([synthetic("bridge.cancelled", {"session_id": session_id, "run_id": None})]),
                                     media_type="text/event-stream", headers={"Cache-Control": "no-cache"})
        if isinstance(opened, JSONResponse):
            return opened
        resp, upstream_run_id = opened
        if digest_rows:
            # Accepted upstream: only now are these reported (the oldest beyond the cap
            # are dropped with them, never reported later).
            try:
                now = state.clock()
                store.mark_reactions_reported(p, [r["id"] for r in digest_rows], now=now)
                store.mark_reactions_reported_before(p, session_id, rx.DIGEST_KINDS, digest_rows[0], now=now)
            except Exception as exc:  # noqa: BLE001
                log.warning("digest mark_failed session=%s kind=%s", session_id, rx.failure_kind(exc))
            log.info("digest session=%s entries=%s", session_id, len(digest_shown))

        run_row = store.start_run(p, session_id)
        run: Optional[Run] = None

        def abandon(exc: BaseException) -> None:
            """RUNFIX: start_run wrote a row but no producer owns it yet. Close it."""
            status = "cancelled" if isinstance(exc, asyncio.CancelledError) else "failed"
            log.warning("stream start_failed session=%s row=%s status=%s kind=%s",
                        session_id, run_row, status, type(exc).__name__)
            if run is not None:
                if run.pump is not None:
                    run.pump.cancel()
                run.finish(status)
            close_run_row(run_row, status)
            if run is None or run.pump is None:
                # Nobody will read the upstream response now; don't leak it.
                with contextlib.suppress(Exception):
                    asyncio.get_running_loop().create_task(resp.aclose())

        try:
            run = Run(user_id=p.user_id, profile=p.profile, session_id=session_id, device_id=p.device_id,
                      row=run_row, limits=state.limits, chat_path=settings.chat_path)
            run.turn_id = turn_id
            if turn_id is not None:
                store.update_turn(p, turn_id, state="running", run_row=run_row, run_id=upstream_run_id)
            queue = run.queue
            translator: Optional[RunsTranslator] = None
            if runs_path:
                # The run id is Hermes's own; known before the first event, so the run is
                # resumable (and stoppable) at once.
                translator = RunsTranslator(session_id=session_id, run_id=upstream_run_id,
                                            message_id=new_message_id())
                run.run_id = upstream_run_id
                store.update_run(run_row, run_id=run.run_id)
                state.runs.index(run)
        except BaseException as exc:
            abandon(exc)
            raise

        async def finish_from_status() -> bool:
            """/v1/runs only: our events stream broke but Hermes still has the run
            (it outlives clients). Poll its status and finish from that."""
            assert translator is not None
            log.warning("runs events_lost session=%s run=%s; polling status", session_id, run.run_id)
            while True:
                try:
                    r = await upstream.request("GET", Upstream.run_path(p.profile, run.run_id))
                except httpx.HTTPError:
                    return False
                if r.status_code != 200:
                    return False
                body = r.json()
                events = translator.from_status(body if isinstance(body, dict) else {})
                if events is not None:
                    for ev in events:
                        queue.put_nowait(ev)
                    return True
                await asyncio.sleep(RUNS_POLL_S)

        async def pump() -> None:
            """Upstream -> parsed events on the run's queue (session: as Hermes sent
            them; runs: translated to the session contract by RunsTranslator).

            RUNFIX: always ends by queueing a sentinel of its own (_EOF, or
            _UPSTREAM_ERROR on any failure or cancel), so produce() can never wait
            forever. An exception out of finish_from_status() (a 200 status poll that
            isn't JSON, say) used to escape with no sentinel and orphan the run row.
            """
            parser = SSEParser()
            end = _UPSTREAM_ERROR
            try:
                try:
                    if translator is not None:
                        for ev in translator.start():
                            queue.put_nowait(ev)
                    async for line in resp.aiter_lines():
                        ev = parser.feed_line(line)
                        if ev is None or ev.comment:
                            continue  # Hermes' keepalives aren't relayed; readers send their own
                        if translator is None:
                            queue.put_nowait(ev)
                            continue
                        for out in translator.feed(ev):
                            queue.put_nowait(out)
                        if translator.terminal:
                            break
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - surface as an SSE error
                    log.warning("stream upstream_failed session=%s kind=%s", session_id, type(exc).__name__)
                    if translator is None:
                        return
                if translator is not None and not translator.terminal:
                    if not await finish_from_status():
                        return
                end = _EOF
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - the status poll, or a translator bug
                log.warning("stream upstream_failed session=%s run=%s stage=status kind=%s",
                            session_id, run.run_id, type(exc).__name__)
            finally:
                # A later sentinel is harmless: produce() stops at the first one.
                queue.put_nowait(end)
                try:
                    await resp.aclose()
                except Exception as exc:  # noqa: BLE001 - closing a dead stream
                    log.warning("stream upstream_close_failed session=%s kind=%s",
                                session_id, type(exc).__name__)

        async def produce() -> None:
            """Owns the turn: upstream -> rewritten chunks -> the run's buffer.

            Runs as its own task, so no reader's socket can stop it. Ends only when
            upstream ends or on an explicit cancel (or bridge shutdown); there is no
            bridge-side time limit, as on the Telegram gateway.
            """
            status = "completed"
            last_seq = None
            count = 0
            api_calls = None
            first_delta_ms = None
            try:
                while True:
                    item = await queue.get()
                    if item is _EOF:
                        break
                    if item is _CANCELLED:
                        status = "cancelled"
                        run.append(synthetic("bridge.cancelled", {"session_id": session_id,
                                                                  "run_id": run.run_id}))
                        break
                    if item is _UPSTREAM_ERROR:
                        status = "failed"
                        run.append(synthetic("error", {"session_id": session_id, "run_id": run.run_id,
                                                       "message": "upstream stream failed"}))
                        break
                    ev = item  # an SSEEvent (pump)
                    if ev.event == "bridge.cancelled":  # /v1/runs said run.cancelled
                        status = "cancelled"
                        run.append(ev.encode())
                        break
                    meta = ev.meta()
                    seq = meta.get("seq") if isinstance(meta.get("seq"), int) else None
                    if run.run_id is None and isinstance(meta.get("run_id"), str):
                        run.run_id = meta["run_id"]
                        store.update_run(run_row, run_id=run.run_id)
                        if turn_id is not None:
                            store.update_turn(p, turn_id, run_id=run.run_id)
                        state.runs.index(run)  # resumable from here on
                    if ev.event == "assistant.delta" and first_delta_ms is None:
                        first_delta_ms = round((time.monotonic() - t0) * 1000, 1)
                    if ev.event == "error":
                        status = "failed"
                    count += 1
                    last_seq = seq if seq is not None else last_seq
                    log.debug("sse event=%s session=%s run=%s seq=%s",
                              ev.event, session_id, run.run_id, seq)
                    if ev.event == "approval.request":
                        # Forward it, plus a bridge-authored card (agents can't forge one).
                        run.append(ev.encode(event_id=seq))
                        req = event_payload(ev.data) or {}
                        index = int(req.get("approval_index") or 0)
                        # Hermes's event has no deadline: approvals.timeout (config.yaml, read-only).
                        expires = int(state.clock() + approval_timeout_s(
                            hermes_config_path(settings.hermes_config_path)))
                        # R1: remember exactly what Hermes is waiting on, by its approval_id;
                        # only those ids can be answered. No id = unpatched Hermes = unanswerable.
                        aid = binding.valid_approval_id(req.get("approval_id"))
                        if aid:
                            run.approvals[aid] = binding.pending_entry(req, approval_id=aid, index=index,
                                                                       expires_at=expires)
                        else:
                            run.unbound_approvals += 1
                        log.info("approval request session=%s run=%s seq=%s bound=%s", session_id, run.run_id,
                                 seq, bool(aid))
                        record_approval(p, session_id, run.run_id, req)  # W3-B suggestions
                        if run.detached and run.run_id and not temporary:  # W3-B: no notifications
                            # RELAY HOOK (W1-B): nobody is reading, so ask via the Inbox.
                            # Never raises into the relay: a failure only loses the notification.
                            approval_detached(p, session_id, run.run_id, req)
                        if pipeline.caps:
                            # FIX-F3: a card that can't be built is lost, never the run: the
                            # approval stays pending (GET .../approval, /approvals, Inbox).
                            try:
                                entry = run.approvals.get(aid) if aid else binding.pending_entry(
                                    req, approval_id="", index=index, expires_at=expires)
                                card = approval_card(session_id, run.run_id or "", index, req, expires_at=expires,
                                                     approval_id=aid, trigger=binding.trigger(entry, rules_now(p)))
                                run.append(_card_event(session_id, run.run_id, req.get("message_id"), seq,
                                                       pipeline.deliver(card)))
                            except Exception as exc:  # noqa: BLE001
                                log.warning("approval card_failed session=%s run=%s kind=%s", session_id,
                                            run.run_id, type(exc).__name__)
                        continue
                    if ev.event == "approval.responded" and run.run_id:
                        # R1: with an id, exactly that approval is done (else: unknown which).
                        done_id = binding.valid_approval_id((event_payload(ev.data) or {}).get("approval_id"))
                        if done_id:
                            run.approvals.pop(done_id, None)
                        resolve_approvals(p, run.run_id, done_id)  # RELAY HOOK (W1-B), never raises
                    if ev.event in _TOOL_EVENTS:
                        run.tool_event(ev.event, event_payload(ev.data))  # RD-B4, memory only
                    payload = event_payload(ev.data) if ev.event in _REWRITTEN else None
                    if payload is None:
                        run.append(ev.encode(event_id=seq))
                        continue
                    mid = payload.get("message_id") if isinstance(payload.get("message_id"), str) else ""
                    new_cards: list = []
                    original = None
                    if ev.event == "assistant.delta" and isinstance(payload.get("delta"), str):
                        # Hold back anything that might be a card fence or a MEDIA: line.
                        payload["delta"], new_cards = pipeline.delta(mid, payload["delta"])
                    elif ev.event == "assistant.completed" and isinstance(payload.get("content"), str):
                        original = payload["content"]
                        payload["content"], new_cards = pipeline.completed(mid, original)
                    elif ev.event == "run.completed" and isinstance(payload.get("messages"), list):
                        pipeline.clean_messages(payload["messages"])
                    if ev.event != "assistant.delta" or payload.get("delta"):
                        ev.data_lines = [json.dumps(payload, ensure_ascii=False)]
                        run.append(ev.encode(event_id=seq))
                    for card in new_cards:
                        run.append(_card_event(session_id, run.run_id, mid, seq, card))
                    if original is not None and artifacts.enabled:
                        for art in artifacts.refs(p.profile, original):
                            log.info("artifact created artifact=%s session=%s run=%s",
                                     log_id(art.id), session_id, run.run_id)
                            run.append(synthetic("artifact.created", {
                                "session_id": session_id, "run_id": run.run_id,
                                "message_id": mid, "artifact": art.public()}))
                # Context meter: Hermes adds 1 to the session's api_call_count per model
                # call, so the delta is this run's call count (one run per session at a time).
                calls_after = await api_call_count(p, session_id)
                if isinstance(calls_before, int) and isinstance(calls_after, int) and calls_after > calls_before:
                    api_calls = calls_after - calls_before
            except asyncio.CancelledError:
                status = "cancelled"  # bridge shutdown
                raise
            except Exception as exc:  # noqa: BLE001 - a bridge bug ends the run, never the row
                status = "failed"
                log.warning("stream producer_failed session=%s run=%s kind=%s",
                            session_id, run.run_id, type(exc).__name__)
                run.append(synthetic("error", {"session_id": session_id, "run_id": run.run_id,
                                               "message": "bridge failed while relaying this response"}))
            finally:
                # RUNFIX: nothing in here may skip the row write, and a failed row write
                # may skip nothing after it. Each step is guarded on its own.
                run.pump.cancel()
                if state.streams.get(key) is run:
                    state.streams.pop(key)
                was_detached = run.detached
                run.finish(status)
                try:
                    used = run.usage() or {}
                    tokens = used.get("input_tokens", used.get("prompt_tokens"))
                except Exception:  # noqa: BLE001 - usage is a nicety
                    tokens = None
                if turn_id is not None:
                    try:
                        store.update_turn(p, turn_id, state=status)
                    except Exception as exc:  # noqa: BLE001 - never into the relay
                        log.warning("turn update_failed session=%s kind=%s", session_id, type(exc).__name__)
                close_run_row(run_row, status, last_seq=last_seq, event_count=count,
                              first_delta_ms=first_delta_ms, tool_count=run.tool_count, tool_ms=run.tool_ms,
                              input_tokens=tokens if isinstance(tokens, int) and not isinstance(tokens, bool)
                              and tokens > 0 else None, api_calls=api_calls)
                log.info("stream end session=%s run=%s status=%s events=%s last_seq=%s "
                         "first_delta_ms=%s total_ms=%.1f detached=%s", session_id, run.run_id, status,
                         count, last_seq, first_delta_ms, (time.monotonic() - t0) * 1000, was_detached)
                if was_detached and not temporary:  # W3-B: temporary chats never notify
                    # Nobody saw this run end: tell the phone (content-free push, notify.py).
                    try:
                        state.notifier.run_finished(user_id=p.user_id, run_row=run_row, session_id=session_id,
                                                    run_id=run.run_id, status=status)
                    except Exception as exc:  # noqa: BLE001 - loses the notification, nothing else
                        log.warning("notify run_finished_failed session=%s kind=%s", session_id,
                                    type(exc).__name__)
                if reply_key is not None and reply_to is not None:
                    # Last: the row and readers are settled; a failure here leaves message_id NULL.
                    await bind_reply(p, session_id, reply_key, reply_to["message_id"], message)

        try:
            run.pump = asyncio.create_task(pump())
            run.task = asyncio.create_task(produce())  # from here produce()'s finally owns the row
        except BaseException as exc:
            abandon(exc)
            raise
        state.streams[key] = run
        log.info("stream start session=%s device=%s row=%s", session_id, p.device_id, run_row)
        if pending.cancel:
            # SEND (P1-B): Stop came while Hermes was accepting the turn; the run id is
            # known now (runs path), or closing the stream cancels it (session path).
            log.info("turn cancel_applied session=%s run=%s", session_id, run.run_id)
            # Let the pump start first: a task cancelled before it runs skips its
            # finally, which is what closes the upstream stream (the session-path cancel).
            await asyncio.sleep(0)
            await cancel_run(p, run)
        return StreamingResponse(
            follow(run, 0, resumed=False),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no",
                     "X-Bridge-Run-Row": str(run_row)},
        )


    ctx.export(start_turn, approval_items, running_items)
    return router
