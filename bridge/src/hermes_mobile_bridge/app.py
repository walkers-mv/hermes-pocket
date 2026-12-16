"""FastAPI bridge: pairing, device auth, and a profile-scoped proxy to Hermes.

create_app is the single entry point. It makes the app's state, lifespan (cron
poller, temporary-chat sweep, rules check, patch-check loop; shutdown stops runs),
exception handler and access-log middleware, then builds the shared helpers
(routes/core.py) and includes one APIRouter per area from routes/ (A4 split).

Logging rule: metadata only (event type, session id, run id, seq, timing,
status). Never message text, never tool arguments, never request bodies.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Any, Optional

import httpx
from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from . import __version__
from . import notify
from .artifacts import ArtifactStore
from .cards import Registry
from .config import Settings
from .cron import CronPoller
from .native_kanban import NativeKanban
from .db import Store
from .notify import Notifier, PushSender, make_sender
from .runs import RunLimits
from .upstream import Upstream
from .uploads import UploadStore
from .routes import (cards, chat, core, devices, health, jobs, kanban, kanban_dispatch, library, notifications, pulse,
                     rules, search, sessions, wiki)
from .routes import commands as commands_routes
from .routes.common import (_CANCELLED, _UPSTREAM_ERROR, AccessLogMiddleware, BodyCapMiddleware, BridgeState,
                            Ctx, InternalAuthMiddleware, _err, log, _loggable_path)
from .routes.health import API_VERSION
from .routes.sessions import display_title

# Re-exported for tests and tools that import them from here.
__all__ = ["create_app", "ROUTE_AREAS", "API_VERSION", "AccessLogMiddleware", "BridgeState", "display_title",
           "_UPSTREAM_ERROR", "_err", "_loggable_path"]

# One router per area. The order matters twice: build(ctx) may only read helpers an
# earlier area exported (sessions -> fetch_session, temporary_*; jobs -> job_call;
# cards -> upload_view; notifications -> approval hooks; rules -> record_approval;
# chat -> start_turn, approval_items, running_items; commands -> skills; wiki -> wiki_health;
# kanban -> kanban_needs_you; library -> library_items, library_view; health -> agent_docs;
# pulse reads jobs, chat and kanban; search reads library, commands and health), and Starlette tries
# routes in this order where paths overlap (sessions' GET /sessions/{id}/messages
# before chat's POST; notifications' /devices/push-token before devices'
# /devices/{device_id}). tests/test_route_table.py pins both the table and the overlaps.
ROUTE_AREAS = (sessions, jobs, cards, notifications, rules, chat, commands_routes, devices, library, wiki,
               health, kanban, kanban_dispatch, pulse, search)

# F1: routes under this prefix live on a separate ASGI app (app.state.internal_app) that
# `hermes-mobile serve` mounts only on the loopback --internal-port listener. The main
# app has no such routes at all, so /internal/* is a plain 404 on the tailnet listener,
# whatever the client address or headers.
INTERNAL_PREFIX = "/internal/"


def _split(router: APIRouter) -> tuple[APIRouter, APIRouter]:
    """(public routes, /internal/* routes) of one area's router, order kept."""
    public, internal = APIRouter(), APIRouter()
    for r in router.routes:
        (internal if getattr(r, "path", "").startswith(INTERNAL_PREFIX) else public).routes.append(r)
    return public, internal


def create_app(
    settings: Optional[Settings] = None,
    *,
    store: Optional[Store] = None,
    upstream_transport: Optional[httpx.AsyncBaseTransport] = None,
    push_sender: Optional[PushSender] = None,
    kanban_native: Optional[Any] = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    store = store or Store(settings.db_path)
    upstream = Upstream(
        settings.hermes_api_url,
        settings.hermes_api_key,
        timeout_s=settings.upstream_timeout_s,
        transport=upstream_transport,
    )
    artifacts = ArtifactStore(settings.artifacts_dir, url_ttl_s=settings.artifact_url_ttl_s)
    registry = Registry()
    push_origins = notify.parse_origins(settings.push_origins)
    state = BridgeState(settings=settings, store=store, upstream=upstream, artifacts=artifacts,
                        uploads=UploadStore(settings.uploads_dir),
                        cards=registry, notifier=Notifier(store, push_sender or make_sender(store, push_origins)),
                        limits=RunLimits(max_events=settings.run_buffer_events,
                                         max_bytes=settings.run_buffer_bytes,
                                         retain_s=settings.run_retain_s))

    # KANBAN v2: lazy, so a bridge whose board is never opened never starts the sidecar.
    state.kanban_native = kanban_native or NativeKanban(settings.kanban_python)

    def served_profiles() -> list[str]:
        # Same rule as profile_guard: never poll a profile the bridge won't serve.
        return [pr for pr in store.user_profiles() if pr == "default" or settings.multiplex_profiles]

    state.poller = CronPoller(store, upstream, state.notifier, profiles=served_profiles,
                              clock=lambda: state.clock())

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        # RUNFIX: rows a killed bridge left open. Before serving, so no live run exists yet.
        try:
            closed = store.close_orphaned_runs()
            if closed:
                log.info("runs reconciled orphaned=%s", closed)
        except Exception as exc:  # noqa: BLE001 - never block startup on bookkeeping
            log.warning("runs reconcile_failed kind=%s", type(exc).__name__)
        await refresh_caps()  # best effort; /health and the command routes retry
        poll_task = (asyncio.create_task(state.poller.run(settings.cron_poll_s))
                     if settings.cron_poll_s > 0 else None)
        # W3-B: the startup sweep catches temporary chats whose TTL passed while the
        # bridge was down; then the periodic sweep (if enabled) keeps going.
        sweep_task = asyncio.create_task(temporary_sweeper())
        rules_task = asyncio.create_task(rules_checker()) if settings.rules_check_s > 0 else None
        # A8: patch --checks run here (shortly after start-up, then every patch_check_s),
        # never on the /agent/status request path.
        patch_task = asyncio.create_task(state.patches.loop()) if state.patches is not None else None
        kd_task = asyncio.create_task(dispatch_sweeper()) if settings.dispatch_sweep_s > 0 else None
        yield
        if kd_task is not None:
            kd_task.cancel()
            await asyncio.gather(kd_task, return_exceptions=True)
        if patch_task is not None:
            patch_task.cancel()
            await asyncio.gather(patch_task, return_exceptions=True)
            await state.patches.aclose()
        sweep_task.cancel()
        await asyncio.gather(sweep_task, return_exceptions=True)
        if rules_task is not None:
            rules_task.cancel()
            await asyncio.gather(rules_task, return_exceptions=True)
        if poll_task is not None:
            poll_task.cancel()
            await asyncio.gather(poll_task, return_exceptions=True)
        # Shutdown is the one time the bridge itself ends runs: it can't keep them.
        runs = list(state.streams.values())
        for run in runs:
            run.stop(_CANCELLED)
        for run in runs:
            if run.task is not None:
                await asyncio.gather(run.task, return_exceptions=True)
        await state.notifier.drain()
        await state.kanban_native.aclose()
        await upstream.aclose()

    # F6: no unauthenticated route map unless the operator asks (HERMES_MOBILE_API_DOCS=1).
    docs = settings.api_docs
    app = FastAPI(title="hermes-mobile-bridge", version=__version__, lifespan=lifespan,
                  docs_url="/docs" if docs else None, redoc_url="/redoc" if docs else None,
                  openapi_url="/openapi.json" if docs else None)
    # F1: the loopback listener's app. No lifespan of its own (the main app's runs once
    # per process and owns the shared state), no docs.
    internal = FastAPI(title="hermes-mobile-bridge-internal", version=__version__,
                       docs_url=None, redoc_url=None, openapi_url=None)
    app.state.internal_app = internal

    async def _http_exc(_req: Request, exc: HTTPException):
        detail = exc.detail if isinstance(exc.detail, dict) else {"code": "error", "message": str(exc.detail)}
        return JSONResponse({"error": detail}, status_code=exc.status_code, headers=exc.headers)

    for a in (app, internal):
        a.state.bridge = state
        a.add_exception_handler(HTTPException, _http_exc)
        # Pure ASGI middleware (not BaseHTTPMiddleware): BaseHTTPMiddleware wraps
        # receive() and would hide http.disconnect from streaming responses, which
        # breaks upstream cancellation when the phone goes away. Added inner-first:
        # the access log (outermost) also records the body cap's 413s.
        a.add_middleware(BodyCapMiddleware, max_bytes=settings.max_body_bytes)
        if a is internal:
            a.add_middleware(InternalAuthMiddleware, token=settings.internal_token)
        a.add_middleware(AccessLogMiddleware)

    ctx = Ctx(state, push_origins)
    core.build(ctx)  # principal (auth dependency), upstream helpers, capabilities cache
    for area in ROUTE_AREAS:
        public, private = _split(area.build(ctx))
        app.include_router(public)
        internal.include_router(private)
    refresh_caps, rules_checker, temporary_sweeper = ctx.refresh_caps, ctx.rules_checker, ctx.temporary_sweeper
    dispatch_sweeper = ctx.dispatch_sweeper

    return app


class ListenerRouter:
    """F1: one ASGI app per listener, chosen by the socket the connection was accepted
    on (scope["server"], the LOCAL address: (host, port) of the listener, which a client
    can't choose), never by the client address or a header. Requests that arrived on
    `internal_port` go to the internal app; everything else (and the lifespan) to the
    main app."""

    def __init__(self, main: Any, internal: Any, internal_port: int):
        self.main, self.internal, self.internal_port = main, internal, internal_port

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            server = scope.get("server")
            if self.internal_port and server is not None and server[1] == self.internal_port:
                return await self.internal(scope, receive, send)
        return await self.main(scope, receive, send)
