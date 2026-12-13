"""Slash commands (S2, F1.1) and message actions (W2-B): skills, models, per-chat
model, usage, undo, retry, compress, fork, branch, the context meter, toolsets,
edit & resend, remember, save-skill. Exports `skills` (the Agent tab reuses it)."""

from __future__ import annotations

import json
import re
import time
from typing import Any, Optional

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from .. import agent as agent_mod
from .. import commands, model_prices
from ..config import context_cache_path, context_lengths, hermes_config_path
from ..db import Principal
from ..upstream import Upstream
from .common import SESSION_ID_RE, Ctx, _err, log

COMPRESS_TIMEOUT_S = 600.0  # /compress runs a summarisation LLM call upstream
SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$")


def build(ctx: Ctx) -> APIRouter:
    state, settings, store = ctx.state, ctx.settings, ctx.store
    principal, valid_session_id, json_body, up_json = (ctx.principal, ctx.valid_session_id, ctx.json_body,
                                                       ctx.up_json)
    require, session_guard, session_op = ctx.require, ctx.session_guard, ctx.session_op
    fetch_models, command_map = ctx.fetch_models, ctx.command_map
    temporary_blocked, purge_session_uploads, start_turn = (ctx.temporary_blocked, ctx.purge_session_uploads,
                                                            ctx.start_turn)
    router = APIRouter()

    # ------------------------------------------------- slash commands (S2, F1.1)
    async def active_messages(p: Principal, session_id: str):
        """(resolved session id, active message rows) or an error response."""
        got = await up_json("GET", Upstream.session_path(p.profile, session_id, "/messages"))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        if status != 200 or not isinstance(body, dict) or not isinstance(body.get("data"), list):
            return JSONResponse(body, status_code=status if status >= 400 else 502)
        return (body.get("session_id") if isinstance(body.get("session_id"), str) else session_id,
                [m for m in body["data"] if isinstance(m, dict)])

    async def rewind(p: Principal, session_id: str, message_id: int):
        return await up_json("POST", Upstream.session_path(p.profile, session_id, "/rewind"),
                             json={"message_id": message_id})

    def last_user(rows: list) -> Optional[dict]:
        return next((m for m in reversed(rows) if m.get("role") == "user"
                     and isinstance(m.get("id"), int)), None)

    @router.get("/skills")
    async def skills(p: Principal = Depends(principal)):
        if (refused := await require(p, "skills")) is not None:
            return refused
        got = await up_json("GET", Upstream.path(p.profile, "/v1/skills"))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        if status != 200:
            return JSONResponse(body, status_code=status)
        data = commands.skill_list(body.get("data") if isinstance(body, dict) else None)
        return {"object": "list", "data": data}

    @router.get("/models")
    async def models(p: Principal = Depends(principal)):
        data, err = await fetch_models(p)
        if data is None:
            return _err(502, "upstream_unreachable", f"Hermes model list unavailable ({err})")
        # MP: same items, same order, plus provider/price from Hermes's own files.
        config = (hermes_config_path(settings.hermes_config_path) if p.profile == "default"
                  else str(agent_mod.hermes_home(p.profile) / "config.yaml"))
        items, pricing = model_prices.annotate(
            commands.model_choices(data), config,
            model_prices.catalogue_path(settings.openrouter_catalogue_path))
        return {"object": "list", "data": items,
                "selectable": (await command_map(p, models=True))["model"], "pricing": pricing}

    @router.get("/sessions/{session_id}/model")
    async def get_model(session_id: str, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        return {"session_id": session_id, "model": store.get_session_model(p, session_id)}

    @router.post("/sessions/{session_id}/model")
    async def set_model(session_id: str, request: Request, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        body = await json_body(request)
        if body is None or "model" not in body or not (body["model"] is None or isinstance(body["model"], str)):
            return _err(400, "invalid_request", "body must be {\"model\": str | null}")
        if (refused := await require(p, "model")) is not None:
            return refused
        if (refused := session_guard(p, session_id, busy=False)) is not None:
            return refused
        got = await up_json("GET", Upstream.session_path(p.profile, session_id))
        if isinstance(got, JSONResponse):
            return got
        if got[0] != 200:  # unknown, or another profile's: Hermes says 404
            return JSONResponse(got[1], status_code=got[0])
        model = body["model"].strip() if isinstance(body["model"], str) else None
        if model:
            data, err = await fetch_models(p)
            if data is None:
                return _err(502, "upstream_unreachable", f"Hermes model list unavailable ({err})")
            if model not in {m["id"] for m in commands.model_choices(data)}:
                return _err(400, "unknown_model", "not one of GET /models")
        store.set_session_model(p, session_id, model or None)
        log.info("command model session=%s set=%s", session_id, bool(model))
        return {"session_id": session_id, "model": model or None}

    @router.get("/sessions/{session_id}/usage")
    async def usage(session_id: str, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        if (refused := await require(p, "usage")) is not None:
            return refused
        got = await up_json("GET", Upstream.session_path(p.profile, session_id))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        if status != 200:
            return JSONResponse(body, status_code=status)
        sess = body.get("session") if isinstance(body, dict) and isinstance(body.get("session"), dict) else {}
        run = state.runs.latest(user_id=p.user_id, profile=p.profile, session_id=session_id)
        return {
            "session_id": session_id,
            "session": {k: sess.get(k) for k in commands.USAGE_FIELDS},
            "model_choice": store.get_session_model(p, session_id),
            # From the bridge's run registry (kept for HERMES_MOBILE_RUN_RETAIN_S).
            "last_run": None if run is None else {
                "run_id": run.run_id, "status": run.status, "usage": run.usage()},
        }

    @router.post("/sessions/{session_id}/undo")
    async def undo(session_id: str, p: Principal = Depends(principal)):
        """Rewind to the last user message: it and everything after go (soft delete)."""
        valid_session_id(session_id)
        if (refused := await require(p, "undo")) is not None:
            return refused
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        async with session_op(p, session_id):
            got = await active_messages(p, session_id)
            if isinstance(got, JSONResponse):
                return got
            resolved, rows = got
            target = last_user(rows)
            if target is None:
                return _err(409, "nothing_to_undo", "no user message to undo")
            res = await rewind(p, resolved, target["id"])
            if isinstance(res, JSONResponse):
                return res
            log.info("command undo session=%s status=%s", session_id, res[0])
            return JSONResponse(res[1], status_code=res[0])

    @router.post("/sessions/{session_id}/retry")
    async def retry(session_id: str, request: Request, p: Principal = Depends(principal)):
        """Rewind the last exchange, then send that user message again as a new turn.

        Streams exactly like POST /messages. If the rewind succeeds but the new turn
        can't start, the error carries `rewound: true` and `message_text` so the app can
        put the text back in the composer.
        """
        valid_session_id(session_id)
        body = await json_body(request) or {}
        model = body.get("model")
        if model is not None and not (isinstance(model, str) and model.strip()):
            return _err(400, "invalid_request", "body must be {\"model\"?: str}")
        if (refused := await require(p, "retry")) is not None:
            return refused
        if model is not None:
            model = model.strip()
            if (refused := await check_model(p, model)) is not None:
                return refused
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        async with session_op(p, session_id):
            got = await active_messages(p, session_id)
            if isinstance(got, JSONResponse):
                return got
            resolved, rows = got
            target = last_user(rows)
            if target is None or not target.get("content"):
                return _err(409, "nothing_to_retry", "no user message to retry")
            res = await rewind(p, resolved, target["id"])
            if isinstance(res, JSONResponse):
                return res
            if res[0] != 200:
                return JSONResponse(res[1], status_code=res[0])
            log.info("command retry session=%s rewound=%s", session_id,
                     (res[1] or {}).get("rewound_count") if isinstance(res[1], dict) else None)
            log.info("command retry session=%s model_override=%s", session_id, model is not None)
            resp = await start_turn(request, p, session_id, target["content"], in_op=True, model=model)
        return rewound_failure(resp, target["content"])

    def rewound_failure(resp, text: str):
        """After a rewind, a turn that can't start says so and hands the text back."""
        if isinstance(resp, JSONResponse) and resp.status_code >= 400:
            body = json.loads(resp.body)
            if isinstance(body, dict) and isinstance(body.get("error"), dict):
                body["error"].update(rewound=True, message_text=text)
            return JSONResponse(body, status_code=resp.status_code)
        return resp

    async def check_model(p: Principal, model: str) -> Optional[JSONResponse]:
        """A one-turn model override: needs /model to be available, and an id from GET /models."""
        if (refused := await require(p, "model")) is not None:
            return refused
        data, err = await fetch_models(p)
        if data is None:
            return _err(502, "upstream_unreachable", f"Hermes model list unavailable ({err})")
        if model not in {m["id"] for m in commands.model_choices(data)}:
            return _err(400, "unknown_model", "not one of GET /models")
        return None

    @router.post("/sessions/{session_id}/compress")
    async def compress(session_id: str, request: Request, p: Principal = Depends(principal)):
        valid_session_id(session_id)
        if (refused := temporary_blocked(p, session_id, "compress")) is not None:
            return refused  # a rotation would move the chat out from under its purge
        body = await json_body(request) or {}
        if (refused := await require(p, "compress")) is not None:
            return refused
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        payload = {k: body[k] for k in ("focus_topic", "keep_last", "preview") if k in body}
        async with session_op(p, session_id):
            t0 = time.monotonic()
            res = await up_json("POST", Upstream.session_path(p.profile, session_id, "/compress"),
                                json=payload, timeout=COMPRESS_TIMEOUT_S)
            if isinstance(res, JSONResponse):
                return res
            status, out = res
            if status == 200 and isinstance(out, dict):
                new_id = out.get("session_id")
                rotated = isinstance(new_id, str) and new_id != session_id and SESSION_ID_RE.match(new_id)
                if rotated:
                    # Hermes ended the parent; never write into it again (S1 finding).
                    for old in {session_id, out.get("previous_session_id")}:
                        if isinstance(old, str) and old != new_id:
                            store.add_rotation(p.profile, old, new_id)
                    choice = store.get_session_model(p, session_id)
                    if choice:
                        store.set_session_model(p, new_id, choice)
                log.info("command compress session=%s status=%s compressed=%s rotated=%s ms=%.1f",
                         session_id, status, out.get("compressed"), bool(rotated),
                         (time.monotonic() - t0) * 1000)
            else:
                log.info("command compress session=%s status=%s", session_id, status)
            return JSONResponse(out, status_code=status)

    async def do_fork(p: Principal, session_id: str, title) -> JSONResponse | tuple[int, Any]:
        payload = {"title": title.strip()} if isinstance(title, str) and title.strip() else {}
        return await up_json("POST", Upstream.session_path(p.profile, session_id, "/fork"), json=payload)

    @router.post("/sessions/{session_id}/fork")
    async def fork(session_id: str, request: Request, p: Principal = Depends(principal)):
        """F1.1: a true copy of the whole chat (S1's marker fix); the source stays usable."""
        valid_session_id(session_id)
        if (refused := temporary_blocked(p, session_id, "fork")) is not None:
            return refused  # a fork would be a permanent copy
        body = await json_body(request) or {}
        if (refused := await require(p, "fork")) is not None:
            return refused
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        async with session_op(p, session_id):
            res = await do_fork(p, session_id, body.get("title"))
        if isinstance(res, JSONResponse):
            return res
        log.info("command fork session=%s status=%s", session_id, res[0])
        return JSONResponse(res[1], status_code=res[0])

    @router.post("/sessions/{session_id}/branch")
    async def branch(session_id: str, request: Request, p: Principal = Depends(principal)):
        """Branch at a user message: fork, then rewind the FORK to that message.

        The new chat holds everything before `message_id` (a user message id from
        GET /messages); the source is not changed. The response's `rewind.target_message`
        is the cut message, for the composer.
        """
        valid_session_id(session_id)
        if (refused := temporary_blocked(p, session_id, "branch")) is not None:
            return refused
        body = await json_body(request) or {}
        mid = body.get("message_id")
        if isinstance(mid, bool) or not isinstance(mid, int) or mid <= 0:
            return _err(400, "invalid_message_id", "body must be {\"message_id\": positive int, \"title\"?: str}")
        if (refused := await require(p, "branch")) is not None:
            return refused
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        async with session_op(p, session_id):
            got = await active_messages(p, session_id)
            if isinstance(got, JSONResponse):
                return got
            _, rows = got
            idx = next((i for i, m in enumerate(rows) if m.get("id") == mid), None)
            if idx is None:
                return _err(404, "message_not_found", "no such message in this session")
            if rows[idx].get("role") != "user":
                return _err(400, "invalid_branch_target", "branch at a user message")
            res = await do_fork(p, session_id, body.get("title"))
            if isinstance(res, JSONResponse):
                return res
            status, forked = res
            sess = forked.get("session") if isinstance(forked, dict) else None
            fork_id = sess.get("id") if isinstance(sess, dict) else None
            if status != 201 or not isinstance(fork_id, str) or not SESSION_ID_RE.match(fork_id):
                return JSONResponse(forked, status_code=status if status >= 400 else 502)

            async def discard(code: str, msg: str, http: int = 502) -> JSONResponse:
                # Don't leave a half-made branch (a full copy) behind.
                gone = await up_json("DELETE", Upstream.session_path(p.profile, fork_id))
                if not isinstance(gone, JSONResponse) and gone[0] == 200:
                    purge_session_uploads(p.profile, fork_id)  # none expected; a fork is brand new
                log.warning("command branch session=%s fork=%s failed=%s", session_id, fork_id, code)
                return _err(http, code, msg)

            # Fork copies the active rows in order with new ids: map by position.
            got = await active_messages(p, fork_id)
            if isinstance(got, JSONResponse):
                return await discard("branch_failed", "could not read the new chat")
            _, frows = got
            twin = frows[idx] if idx < len(frows) else None
            if twin is None or twin.get("role") != "user" or twin.get("content") != rows[idx].get("content") \
                    or not isinstance(twin.get("id"), int):
                return await discard("branch_failed", "the new chat doesn't match the source")
            rw = await rewind(p, fork_id, twin["id"])
            if isinstance(rw, JSONResponse) or rw[0] != 200:
                return await discard("branch_failed", "could not rewind the new chat")
        log.info("command branch session=%s fork=%s at_index=%s rewound=%s", session_id, fork_id, idx,
                 rw[1].get("rewound_count") if isinstance(rw[1], dict) else None)
        return JSONResponse({**forked, "branched_from": {"session_id": session_id, "message_id": mid},
                             "rewind": rw[1]}, status_code=201)

    # ----------------------------------------------------- context meter, tools
    @router.get("/sessions/{session_id}/context")
    async def context(session_id: str, p: Principal = Depends(principal)):
        """{used_tokens, context_window, percent, model, reason}: the last run's prompt
        tokens (Hermes usage.input_tokens) over the model's entry in Hermes's
        context_length_cache.yaml (read-only), percent clamped 0..100. Only a run that made
        exactly one model call gives a true figure; otherwise used/percent are null and
        `reason` says why (no_run, multi_call, call_count_unknown, context_window_unknown)."""
        valid_session_id(session_id)
        got = await up_json("GET", Upstream.session_path(p.profile, session_id))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        if status != 200:
            return JSONResponse(body, status_code=status)
        sess = body.get("session") if isinstance(body, dict) and isinstance(body.get("session"), dict) else {}
        model = store.get_session_model(p, session_id) or (sess.get("model") if isinstance(sess.get("model"), str)
                                                           else None)
        window = context_window(model) if model else None
        last = store.last_run_tokens(p, session_id)
        used, reason = None, None
        if last is None:
            reason = "no_run"
        elif last[1] == 1:
            used = last[0]  # one call: its prompt IS the context size
        elif last[1] is None:
            reason = "call_count_unknown"
        else:
            # usage.input_tokens sums every call's prompt; the last call's alone isn't
            # exposed by Hermes (no per-call event; messages.token_count is never set).
            reason = "multi_call"
        if window is None and reason is None:
            reason = "context_window_unknown"
        percent = max(0.0, min(100.0, round(used * 100.0 / window, 1))) if used is not None and window else None
        return {"session_id": session_id, "used_tokens": used, "context_window": window,
                "percent": percent, "model": model, "reason": reason}

    def context_window(model: str) -> Optional[int]:
        """The cache is keyed `<model>@<base_url>`: one value across every base URL
        for this model, else unknown (None), rather than guessing a provider."""
        found = {n for k, n in context_lengths(context_cache_path(settings.context_cache_path)).items()
                 if k.rpartition("@")[0] == model}
        return found.pop() if len(found) == 1 else None

    @router.get("/toolsets")
    async def toolsets(p: Principal = Depends(principal)):
        got = await up_json("GET", Upstream.path(p.profile, "/v1/toolsets"))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        if status != 200:
            return JSONResponse(body, status_code=status)
        return {"object": "list",
                "data": commands.toolset_list(body.get("data") if isinstance(body, dict) else None)}

    # ------------------------------------------------- message actions (W2-B)
    def int_message_id(body: dict) -> Optional[int]:
        mid = body.get("message_id")
        return mid if isinstance(mid, int) and not isinstance(mid, bool) and mid > 0 else None

    @router.post("/sessions/{session_id}/edit")
    async def edit(session_id: str, request: Request, p: Principal = Depends(principal)):
        """Edit & resend: rewind to user message `message_id` (it and everything after
        go, S1 soft delete), then a new run with `text`. Streams like POST /messages."""
        valid_session_id(session_id)
        body = await json_body(request) or {}
        mid, text = int_message_id(body), body.get("text")
        if mid is None or not isinstance(text, str) or not text.strip():
            return _err(400, "invalid_request", "body must be {\"message_id\": positive int, \"text\": str}")
        if (refused := await require(p, "edit")) is not None:
            return refused
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        async with session_op(p, session_id):
            got = await active_messages(p, session_id)
            if isinstance(got, JSONResponse):
                return got
            resolved, rows = got
            target = next((m for m in rows if m.get("id") == mid), None)
            if target is None:
                return _err(404, "message_not_found", "no such message in this session")
            if target.get("role") != "user":
                return _err(400, "invalid_edit_target", "edit a user message")
            res = await rewind(p, resolved, mid)
            if isinstance(res, JSONResponse):
                return res
            if res[0] != 200:
                return JSONResponse(res[1], status_code=res[0])
            log.info("command edit session=%s rewound=%s", session_id,
                     res[1].get("rewound_count") if isinstance(res[1], dict) else None)
            resp = await start_turn(request, p, session_id, text, in_op=True)
        return rewound_failure(resp, text)

    async def instruction_turn(request: Request, p: Principal, session_id: str, action: str, make):
        """remember / save-skill: an explicit, VISIBLE user turn asking the agent to use
        its own memory/skill tools. The bridge writes nothing itself."""
        valid_session_id(session_id)
        if (refused := temporary_blocked(p, session_id, action.replace("_", " "))) is not None:
            return refused  # memory and skills are off in a temporary chat
        body = await json_body(request) or {}
        mid = int_message_id(body)
        if mid is None:
            return _err(400, "invalid_message_id", "body must be {\"message_id\": positive int, ...}")
        name = body.get("name")
        if action == "save_skill" and name is not None and not (isinstance(name, str)
                                                               and SKILL_NAME_RE.match(name.strip())):
            return _err(400, "invalid_skill_name", "name: letters, digits, space, . _ - (max 64)")
        if (refused := session_guard(p, session_id)) is not None:
            return refused
        got = await active_messages(p, session_id)
        if isinstance(got, JSONResponse):
            return got
        _, rows = got
        target = next((m for m in rows if m.get("id") == mid), None)
        if target is None:
            return _err(404, "message_not_found", "no such message in this session")
        content = target.get("content")
        if target.get("role") not in ("user", "assistant") or not isinstance(content, str) or not content.strip():
            return _err(400, "invalid_message", "pick a user or assistant message with text")
        log.info("command %s session=%s", action, session_id)
        return await start_turn(request, p, session_id, make(content.strip(), name.strip() if name else None))

    @router.post("/sessions/{session_id}/remember")
    async def remember(session_id: str, request: Request, p: Principal = Depends(principal)):
        return await instruction_turn(request, p, session_id, "remember",
                                      lambda text, _n: f"Please save this to memory:\n\n{text}")

    @router.post("/sessions/{session_id}/save-skill")
    async def save_skill(session_id: str, request: Request, p: Principal = Depends(principal)):
        return await instruction_turn(
            request, p, session_id, "save_skill",
            lambda text, n: (f"Please save this as a skill named {n}:\n\n{text}" if n
                             else f"Please save this as a skill:\n\n{text}"))


    ctx.export(skills)
    return router
