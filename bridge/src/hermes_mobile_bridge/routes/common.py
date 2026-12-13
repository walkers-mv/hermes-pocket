"""What every route module shares: the app's state, the error shape, the access log
(and its path redaction), and `Ctx`, the per-app bundle create_app hands each module.

Logging rule (unchanged by the A4 split): metadata only. Every module logs on the one
"hermes_mobile_bridge" logger, never message text, tool arguments or request bodies.
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import re
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Optional

from fastapi.responses import JSONResponse

from ..artifacts import ArtifactStore
from ..cards import Registry
from ..config import Settings
from ..db import Store
from ..notify import Notifier
from ..runs import Run, RunLimits, RunRegistry
from ..upstream import Upstream
from ..uploads import UploadStore

log = logging.getLogger("hermes_mobile_bridge")

SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")

_EOF = object()
_CANCELLED = object()
_UPSTREAM_ERROR = object()


@dataclass
class Pending:
    """SEND (P1-B): a turn between "accepted by the bridge" and "its Run is registered".

    Put in BridgeState.starting synchronously, before start_turn's first await, so a
    second send gets 409 at once and a Stop has something to land on.
    """
    profile: str
    turn_id: Optional[str]
    cancel: bool = False   # Stop arrived while starting: apply it once the run exists
    sent: bool = False     # the turn request has gone (or may have gone) to Hermes
    outcome: Optional[str] = None  # 'uncertain' when Hermes may have it but never answered
    history_len: Optional[int] = None  # session rows before this turn (reconcile)
    run_id: Optional[str] = None  # Hermes's run id, once /v1/runs answered
    ready: asyncio.Event = field(default_factory=asyncio.Event)


@dataclass
class BridgeState:
    settings: Settings
    store: Store
    upstream: Upstream
    artifacts: ArtifactStore
    cards: Registry
    notifier: Notifier
    uploads: UploadStore
    # The one live run per (user, session); the entry goes when the run is terminal.
    streams: dict[tuple[int, str], Run] = field(default_factory=dict)
    runs: RunRegistry = field(default_factory=RunRegistry)  # by run_id, for resume
    # SEND (P1-B): (user, session) -> a turn that is starting (no Run registered yet).
    starting: dict[tuple[int, str], Pending] = field(default_factory=dict)
    limits: RunLimits = field(default_factory=RunLimits)
    pair_failures: deque = field(default_factory=deque)  # F3: global failure times
    pair_failures_by_ip: dict = field(default_factory=dict)  # F3: client ip -> deque of times
    # Hermes GET /v1/capabilities, cached (commands.py decides from it).
    caps: Optional[dict] = None
    caps_at: float = 0.0
    # (user, session) keys with a transcript command in flight (undo/retry/compress/
    # fork/branch): a send or a second command on that session gets 409 meanwhile.
    ops: set = field(default_factory=set)
    # Wall clock for approval expiry and the cron poller (tests move it).
    clock: Any = time.time
    poller: Optional[Any] = None
    # KANBAN v2: the native-board sidecar client (native_kanban.NativeKanban or a test fake).
    kanban_native: Optional[Any] = None
    # KANBAN dispatcher (routes/kanban_dispatch.py): its store, the allowlist file, the switch.
    dispatch_store: Optional[Any] = None
    dispatch_allow: Optional[Any] = None
    dispatch_set_switch: Optional[Any] = None
    # W3-B: sessions being purged right now (sweep and close don't race).
    purging: set = field(default_factory=set)
    patches: Optional[Any] = None  # W3b-B PatchChecker
    wiki: Optional[Any] = None  # WIKI1 WikiStore


class AccessLogMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        t0 = time.monotonic()
        status = {"code": None}

        async def _send(msg):
            if msg["type"] == "http.response.start":
                status["code"] = msg["status"]
            await send(msg)

        try:
            await self.app(scope, receive, _send)
        finally:
            # Path only (session ids are not content); never query or body.
            log.info("http method=%s path=%s status=%s ms=%.1f", scope["method"],
                     _loggable_path(scope["path"]), status["code"], (time.monotonic() - t0) * 1000)


# F7: routes that enforce a (larger) cap of their own; the global cap skips them.
_OWN_BODY_CAP = re.compile(r"^/sessions/[^/]+/uploads$")


class _BodyTooLarge(Exception):
    pass


class BodyCapMiddleware:
    """F7: refuse request bodies over `max_bytes` (413 `too_large`) on every route without
    its own cap. Pure ASGI, like AccessLogMiddleware: checks Content-Length up front and
    counts streamed (chunked) bytes in receive(), so a body is never buffered past the cap.
    Uploads (_OWN_BODY_CAP) keep their own Content-Length + streamed caps."""

    def __init__(self, app, max_bytes: int):
        self.app = app
        self.max_bytes = max_bytes

    async def _refuse(self, send) -> None:
        body = (b'{"error":{"code":"too_large","message":"request body is larger than '
                + str(self.max_bytes).encode() + b' bytes"}}')
        await send({"type": "http.response.start", "status": 413,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode()),
                                (b"connection", b"close")]})
        await send({"type": "http.response.body", "body": body})

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or self.max_bytes <= 0 or _OWN_BODY_CAP.match(scope["path"]):
            return await self.app(scope, receive, send)
        for k, v in scope.get("headers", ()):
            if k == b"content-length":
                try:
                    declared = int(v)
                except ValueError:
                    declared = None
                if declared is not None and declared > self.max_bytes:
                    log.info("http body_too_large declared=%s", declared)
                    return await self._refuse(send)
        seen = {"n": 0, "tripped": False, "started": False}
        cap = self.max_bytes

        async def _receive():
            if seen["tripped"]:
                raise _BodyTooLarge()
            msg = await receive()
            if msg["type"] == "http.request":
                seen["n"] += len(msg.get("body", b""))
                if seen["n"] > cap:
                    seen["tripped"] = True
                    raise _BodyTooLarge()
            return msg

        async def _send(msg):
            if msg["type"] == "http.response.start":
                seen["started"] = True
            await send(msg)

        try:
            await self.app(scope, _receive, _send)
        except _BodyTooLarge:
            if seen["started"]:
                return
            log.info("http body_too_large streamed=%s", seen["n"])
            return await self._refuse(send)
        if seen["tripped"] and not seen["started"]:
            await self._refuse(send)


class InternalAuthMiddleware:
    """F1: HERMES_MOBILE_INTERNAL_TOKEN, on the internal app only. When set, a request
    must carry `Authorization: Bearer <secret>` (compared in constant time). The
    /internal/kanban/* routes already authenticate an hms_ service token in that same
    header, so one there is passed on to the route's own check instead."""

    def __init__(self, app, token: str):
        self.app = app
        self.token = token.encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not self.token:
            return await self.app(scope, receive, send)
        header = b""
        for k, v in scope.get("headers", ()):
            if k == b"authorization":
                header = v
                break
        scheme, _, presented = header.partition(b" ")
        presented = presented.strip()
        ok = scheme.lower() == b"bearer" and hmac.compare_digest(presented, self.token)
        if not ok and scheme.lower() == b"bearer" and presented.startswith(b"hms_") \
                and scope["path"].startswith("/internal/kanban/"):
            ok = True  # the route requires and checks the service token itself
        if ok:
            return await self.app(scope, receive, send)
        log.warning("internal refused reason=token path=%s", _loggable_path(scope["path"]))
        body = b'{"error":{"code":"unauthorized","message":"internal token required"}}'
        await send({"type": "http.response.start", "status": 401,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode()),
                                (b"www-authenticate", b"Bearer")]})
        await send({"type": "http.response.body", "body": body})


def _loggable_path(path: str) -> str:
    # Artifact names can describe their content, and /a/ paths carry a bearer
    # URL token: log the route shape only.
    if path.startswith("/a/") or path == "/a":
        # SEAM: the state route keeps its name (the P3 proof reads it from this log).
        return "/a/<token>/state" if re.fullmatch(r"/a/[^/]+/state", path) else "/a/<token>/..."
    if path.startswith("/artifacts/"):
        return "/artifacts/<id>"
    if path.startswith("/library/artifact/"):
        return "/library/artifact/<id>/pin"  # W3b-B: artifact names describe content
    if path.startswith("/wiki/tasks/"):
        return "/wiki/tasks/<key>/done"  # WIKI2: a task key is a hash of the todo's words
    if path.startswith("/c/") or path == "/c":
        return "/c/<token>/"
    if path.startswith("/u/") or path == "/u":
        return "/u/<token>/..."  # bearer URL token + a file name
    return path


def _err(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status)


class Ctx:
    """One app's shared objects plus the helpers its route modules export.

    create_app makes it, `core.build` adds the shared helpers (auth dependency,
    upstream calls, capabilities), then each `routes.<area>.build(ctx)` reads what it
    needs and sets the helpers other areas use (`ctx.export`). Build order in
    create_app guarantees a module only reads names set before it is built.
    """

    def __init__(self, state: BridgeState, push_origins: Any):
        self.state = state
        self.settings = state.settings
        self.store = state.store
        self.upstream = state.upstream
        self.artifacts = state.artifacts
        self.registry = state.cards
        self.push_origins = push_origins

    def export(self, *fns) -> None:
        for fn in fns:
            setattr(self, fn.__name__, fn)
