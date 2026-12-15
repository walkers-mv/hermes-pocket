"""Helpers every route area uses, built once per app: the device-auth dependency
(`principal`), id checks, upstream calls, the Hermes capabilities cache (and the
HARDEN R1 Block-rules enforcement status it drives), command availability, the
per-session busy guard. Moved verbatim from create_app (A4); not a router.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager
from typing import Optional

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from .. import commands
from .. import rules as rules_mod
from ..cards import parse_caps
from ..cards.pipeline import CardPipeline
from ..config import hermes_config_path
from ..db import MONITOR_TOKEN_PREFIX, Principal
from ..upstream import Upstream
from .common import SESSION_ID_RE, Ctx, _err, log

# R7: the only (method, path) pairs a monitoring credential (hmon_…) may call. Both
# answer a reduced, identity-free body for it (routes/health.py).
MONITOR_ROUTES = frozenset({("GET", "/health"), ("GET", "/agent/status")})

CAPS_TTL_S = 60.0         # re-read Hermes /v1/capabilities at most this often (and on /health)


def build(ctx: Ctx) -> None:
    state, settings, store, upstream = ctx.state, ctx.settings, ctx.store, ctx.upstream
    artifacts, registry = ctx.artifacts, ctx.registry

    # ------------------------------------------------------------------ auth
    def principal(request: Request) -> Principal:
        header = request.headers.get("authorization", "")
        scheme, _, token = header.partition(" ")
        token = token.strip()
        # A service credential (hms_…) is never a device: refused without a DB lookup.
        # R7: a monitoring credential (hmon_…) is looked up in its own table only.
        p = None
        if scheme.lower() == "bearer" and token and not token.startswith("hms_"):
            p = (store.authenticate_monitor(token) if token.startswith(MONITOR_TOKEN_PREFIX)
                 else store.authenticate(token))
        if p is None:
            raise HTTPException(
                401,
                {"code": "unauthorized", "message": "pair this device first"},
                headers={"WWW-Authenticate": "Bearer"},
            )
        if p.monitor:
            monitor_guard(request)
        profile_guard(p)
        return p

    def monitor_guard(request: Request) -> None:
        """R7: a monitoring credential reaches MONITOR_ROUTES only, by method + the matched
        route's path template (an allowlist here, in the one auth dependency, so a new route
        is closed to it by default; no matched route = refused). Everything else: 403
        monitor_scope."""
        template = getattr(request.scope.get("route"), "path", None)
        if (request.method, template) not in MONITOR_ROUTES:
            log.info("monitor_scope refused method=%s", request.method)
            raise HTTPException(403, {"code": "monitor_scope",
                                      "message": "a monitoring token can only read /health and /agent/status"})

    def profile_guard(p: Principal) -> None:
        if p.profile != "default" and not settings.multiplex_profiles:
            # Without multiplexing, Hermes ignores /p/<profile>/ and would
            # serve the default profile: fail closed rather than leak.
            # This is only the operator's word (the env var). R3: upstream.py
            # also requires Hermes itself to confirm the served profile on every
            # call (X-Hermes-Profile, profile-confirm patch) -> profile_unconfirmed.
            raise HTTPException(
                503,
                {
                    "code": "profile_isolation_unavailable",
                    "message": "set HERMES_MULTIPLEX_PROFILES=1 once gateway.multiplex_profiles is on",
                },
            )

    def require_admin(p: Principal) -> None:
        """F5: owner-only actions (safety settings, dispatch, other users' devices).
        403 admin_required for everyone else; `hermes-mobile pair --admin` grants it."""
        if not p.admin:
            log.info("admin_required refused user=%s", p.user_id)
            raise HTTPException(403, {"code": "admin_required",
                                      "message": "only an admin device can change this"})

    def valid_session_id(session_id: str) -> str:
        if not SESSION_ID_RE.match(session_id) or ".." in session_id:
            raise HTTPException(400, {"code": "invalid_session_id", "message": "invalid session id"})
        return session_id

    def card_pipeline(request: Request, p: Principal, session_id: str) -> CardPipeline:
        # Capabilities are per request: the bridge shapes cards for this app build.
        return CardPipeline(profile=p.profile, session_id=session_id,
                            caps=parse_caps(request.headers.get("x-hermes-app")),
                            artifacts=artifacts, registry=registry, store=store, device_id=p.device_id)

    async def proxy_json(method: str, path: str, *, params=None, json=None) -> JSONResponse:
        try:
            resp = await upstream.request(method, path, params=params, json=json)
        except httpx.HTTPError as exc:
            log.warning("upstream error method=%s kind=%s", method, type(exc).__name__)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        try:
            body = resp.json()
        except ValueError:
            body = {"error": {"code": "upstream_bad_response", "message": "non-JSON upstream response"}}
        return JSONResponse(body, status_code=resp.status_code)

    # ---------------------------------------------------------- capabilities
    async def refresh_caps() -> Optional[dict]:
        try:
            r = await upstream.request("GET", "/v1/capabilities", timeout=5.0)
            body = r.json() if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError) as exc:
            log.warning("capabilities fetch failed kind=%s", type(exc).__name__)
            body = None
        if isinstance(body, dict):
            state.caps, state.caps_at = body, time.monotonic()
        elif state.caps is not None and time.monotonic() - state.caps_at > CAPS_TTL_S:
            state.caps = None  # stale and unconfirmable: report unavailable, don't guess
        rules_status()
        return state.caps

    # ------------------------------------------- HARDEN R1: Block rules enforced?
    RULES_FLAG = "rules_enforcement"

    def rules_status() -> dict:
        """Current enforcement (rules_mod.enforcement) from the cached caps, and the
        transition alert: ONE `alert` push per change into not_enforced (the state is
        kept in the DB, so a restart doesn't re-alert). `unknown` changes nothing."""
        st = rules_mod.enforcement(state.caps, hermes_config_path(settings.hermes_config_path))
        if st["state"] == "unknown":
            return st
        flag = "not_enforced" if st["state"] == "not_enforced" else "enforced"
        try:
            changed = store.swap_flag(RULES_FLAG, flag, state.clock())
        except Exception as exc:  # noqa: BLE001 - status must still be reported
            log.warning("rules enforcement flag_failed kind=%s", type(exc).__name__)
            return st
        if changed:
            log.warning("rules enforcement changed state=%s deny_rules=%s", flag, st["deny_rules"])
            if flag == "not_enforced":
                rules_alert(st)
        return st

    def rules_public(st: dict) -> dict:
        return {k: st[k] for k in ("enforced", "state", "reason", "deny_rules")}

    def rules_alert(st: dict) -> None:
        # Rules live in the default profile's config.yaml: alert its users.
        for u in store.users_with_profile("default"):
            try:
                state.notifier.create(user_id=u["id"], kind="alert", title="Block rules NOT enforced",
                                      body=st["reason"], data={})
            except Exception as exc:  # noqa: BLE001
                log.warning("rules alert notify_failed user=%s kind=%s", u["id"], type(exc).__name__)

    async def rules_checker() -> None:
        while True:
            await asyncio.sleep(settings.rules_check_s)
            try:
                await refresh_caps()
            except Exception as exc:  # noqa: BLE001 - keep checking
                log.warning("rules check_failed kind=%s", type(exc).__name__)

    async def caps() -> Optional[dict]:
        if state.caps is None or time.monotonic() - state.caps_at > CAPS_TTL_S:
            await refresh_caps()
        return state.caps

    async def fetch_models(p: Principal) -> tuple[Optional[list], Optional[str]]:
        """(GET /p/{profile}/v1/models data, error)."""
        try:
            r = await upstream.request("GET", Upstream.path(p.profile, "/v1/models"), timeout=5.0)
        except httpx.HTTPError as exc:
            return None, type(exc).__name__
        try:
            data = r.json().get("data") if r.status_code == 200 else None
        except (ValueError, AttributeError):
            data = None
        return (data, None) if isinstance(data, list) else (None, f"status {r.status_code}")

    async def command_map(p: Principal, *, models: bool) -> dict:
        m, merr = await fetch_models(p) if models and settings.chat_path == "runs" else (None, None)
        return commands.command_map(await caps(), chat_path=settings.chat_path, models=m, models_error=merr)

    async def require(p: Principal, command: str) -> Optional[JSONResponse]:
        """501 command_unavailable (with the reason) unless this box can do `command`."""
        cmd = (await command_map(p, models=command == "model"))[command]
        if cmd["available"]:
            return None
        log.info("command unavailable command=%s", command)
        return JSONResponse({"error": {"code": "command_unavailable", "command": command,
                                       "message": cmd["reason"]}}, status_code=501)

    def session_guard(p: Principal, session_id: str, *, busy: bool = True) -> Optional[JSONResponse]:
        """Refuse writes to a session /compress rotated away from, and (busy=True)
        to one with a live run or a command in flight."""
        new_id = store.rotated_to(p.profile, session_id)
        if new_id is not None:
            return JSONResponse({"error": {
                "code": "session_rotated", "session_id": new_id,
                "message": "this chat was compressed into a new session; use session_id"}}, status_code=409)
        key = (p.user_id, session_id)
        if busy and (key in state.streams or key in state.ops or key in state.starting):
            return _err(409, "stream_active", "a response or command is in progress for this session")
        return None

    @asynccontextmanager
    async def session_op(p: Principal, session_id: str):
        key = (p.user_id, session_id)
        state.ops.add(key)
        try:
            yield
        finally:
            state.ops.discard(key)

    async def json_body(request: Request) -> Optional[dict]:
        try:
            body = await request.json()
        except ValueError:
            return None
        return body if isinstance(body, dict) else None

    async def stop_upstream_run(profile: str, run_id: str) -> Optional[int]:
        try:
            r = await upstream.request("POST", Upstream.run_path(profile, run_id, "/stop"))
        except httpx.HTTPError:
            return None
        return r.status_code

    async def up_json(method: str, path: str, *, json=None, timeout=None):
        """(status, body) from Hermes, or a 502 JSONResponse if it can't be reached."""
        try:
            r = await upstream.request(method, path, json=json, timeout=timeout)
        except httpx.HTTPError as exc:
            log.warning("upstream error method=%s kind=%s", method, type(exc).__name__)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        try:
            return r.status_code, r.json()
        except ValueError:
            return _err(502, "upstream_bad_response", "non-JSON upstream response")

    async def read_capped(request: Request, cap: int) -> Optional[bytes]:
        """The whole body, or None once it passes `cap` (stops reading there)."""
        chunks, n = [], 0
        async for chunk in request.stream():
            n += len(chunk)
            if n > cap:
                return None
            chunks.append(chunk)
        return b"".join(chunks)


    ctx.export(principal, profile_guard, require_admin, valid_session_id, card_pipeline, proxy_json, refresh_caps,
               rules_status, rules_public, rules_alert, rules_checker, caps, fetch_models, command_map,
               require, session_guard, session_op, json_body, stop_upstream_run, up_json, read_capped)
