"""Notifications (Inbox), push-token registration, loopback-only POST /internal/notify,
and the relay's approval hooks (`approval_detached`, `resolve_approvals`)."""

from __future__ import annotations

import ipaddress
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import approval_binding as binding
from .. import notify
from ..config import approval_timeout_s, hermes_config_path
from ..db import Principal
from .common import Ctx, _err, log


UNREAD_CAP = 999  # RD-B5


def build(ctx: Ctx) -> APIRouter:
    state, settings, store, push_origins = ctx.state, ctx.settings, ctx.store, ctx.push_origins
    principal, json_body = ctx.principal, ctx.json_body
    router = APIRouter()

    def own_notification(p: Principal, event_id: str):
        # Unknown, malformed and another user's id all look the same: 404, never 403.
        row = store.get_notification(p.user_id, event_id) if notify.EVENT_ID_RE.match(event_id) else None
        if row is None:
            raise HTTPException(404, {"code": "notification_not_found", "message": "no such notification"})
        return row

    @router.post("/devices/push-token")
    async def register_push_token(request: Request, p: Principal = Depends(principal)):
        body = await json_body(request) or {}
        token, platform = body.get("token"), body.get("platform")
        name = body.get("device_name")
        if not isinstance(token, str) or not (1 <= len(token) <= 4096) or not token.isprintable() \
                or platform not in notify.PLATFORMS:
            return _err(400, "invalid_request",
                        "body must be {\"token\": str, \"platform\": \"fcm\"|\"apns\"|\"unifiedpush\", "
                        "\"device_name\": str}")
        if platform == "unifiedpush":
            # The bridge will POST to this URL: only an allowlisted origin (no SSRF).
            problem = notify.check_endpoint(token, push_origins)
            if problem:
                log.info("push_token rejected device=%s platform=unifiedpush reason=%s", p.device_id, problem)
                return _err(400, "invalid_push_endpoint",
                            f"endpoint refused ({problem}); it must be on HERMES_MOBILE_PUSH_ORIGINS")
            keys = notify.check_up_keys(body.get("p256dh"), body.get("auth"))
            if keys:
                return _err(400, "invalid_request", keys)
            up_keys = {"p256dh": body.get("p256dh"), "auth": body.get("auth")}
        elif body.get("p256dh") is not None or body.get("auth") is not None:
            return _err(400, "invalid_request", "p256dh/auth are only for platform unifiedpush")
        else:
            up_keys = {}
        name = (name if isinstance(name, str) and name.strip() else "device")[:64]
        rotated = store.set_push_token(p, platform=platform, token=token, device_name=name, **up_keys)
        # The token itself is never logged.
        log.info("push_token registered device=%s platform=%s rotated=%s", p.device_id, platform, rotated)
        return {"registered": True, "platform": platform, "rotated": rotated}

    @router.delete("/devices/push-token", status_code=204)
    async def delete_push_token(p: Principal = Depends(principal)):
        # Only the calling device's row; idempotent (204 when nothing was stored).
        removed = store.delete_device_push_tokens(p.device_id)
        log.info("push_token deleted device=%s removed=%s", p.device_id, removed)
        return Response(status_code=204)

    @router.get("/notifications")
    async def list_notifications(kind: Optional[str] = None, since: Optional[str] = None,
                                 limit: Optional[str] = None, p: Principal = Depends(principal)):
        if kind is not None and kind not in notify.KINDS:
            return _err(400, "invalid_kind", f"kind must be one of {', '.join(notify.KINDS)}")
        try:
            since_f = float(since) if since not in (None, "") else None
            n = int(limit) if limit not in (None, "") else 50
        except ValueError:
            return _err(400, "invalid_request", "since must be epoch seconds, limit an integer")
        if since_f is not None and since_f != since_f:  # NaN
            return _err(400, "invalid_request", "since must be epoch seconds")
        n = max(1, min(n, 200))
        rows = store.list_notifications(p.user_id, kind=kind, since=since_f, limit=n)
        return {"object": "list", "data": [notify.public(r, state.clock()) for r in rows[:n]], "has_more": len(rows) > n,
                "unread": store.count_unread_notifications(p.user_id, UNREAD_CAP)}  # RD-B5

    @router.get("/notifications/{event_id}")
    async def get_notification(event_id: str, p: Principal = Depends(principal)):
        return notify.public(own_notification(p, event_id), state.clock())

    @router.post("/notifications/{event_id}/read")
    async def read_notification(event_id: str, p: Principal = Depends(principal)):
        own_notification(p, event_id)
        return notify.public(store.mark_notification(p.user_id, event_id, "read_at"), state.clock())

    @router.post("/notifications/{event_id}/dismiss")
    async def dismiss_notification(event_id: str, p: Principal = Depends(principal)):
        own_notification(p, event_id)
        return notify.public(store.mark_notification(p.user_id, event_id, "dismissed_at"), state.clock())

    def loopback_only(request: Request) -> None:
        """Refuse anything that didn't arrive on a loopback socket from a loopback peer.

        Decided from the ASGI connection itself (`client`/`server`), never from a
        header: uvicorn runs with proxy_headers=False, and a request carrying
        forwarding headers is refused outright, because it came through a proxy
        (e.g. `tailscale serve`) even if that proxy sits on this box.
        """
        def is_loopback(addr) -> bool:
            try:
                return addr is not None and ipaddress.ip_address(addr[0]).is_loopback
            except ValueError:
                return False
        forwarded = any(h in request.headers for h in
                        ("x-forwarded-for", "forwarded", "x-real-ip", "tailscale-user-login"))
        if not (is_loopback(request.scope.get("client")) and is_loopback(request.scope.get("server"))) \
                or forwarded:
            log.warning("internal_notify refused reason=not_loopback")
            raise HTTPException(403, {"code": "loopback_only", "message": "this route is local to the box"})

    @router.post("/internal/notify")
    async def internal_notify(request: Request):
        loopback_only(request)
        body = await json_body(request)
        if body is None:
            return _err(400, "invalid_request", "body must be a JSON object")
        user = store.get_user(body["user"]) if isinstance(body.get("user"), str) else None
        if user is None:
            return _err(404, "unknown_user", "no such user")
        data = body.get("data", {})
        if body.get("kind") == "approval":
            # F1: only the relay mints approval requests; a local caller faking one would be
            # a phishing primitive ("Approve security update").
            return _err(400, "invalid_request", "approval notifications come only from the bridge")
        problem = notify.validate(body.get("kind"), body.get("title"), body.get("body", ""), data)
        if problem:
            return _err(400, "invalid_request", problem)
        event_id = state.notifier.create(user_id=user["id"], kind=body["kind"], title=body["title"],
                                         body=body.get("body", ""), data=data)
        return JSONResponse({"event_id": event_id}, status_code=201)

    def approval_detached(p: Principal, session_id: str, run_id: str, req: dict) -> None:
        try:
            # Hermes's approval.request has no deadline field: its timeout is
            # approvals.timeout in config.yaml (read-only, per notification).
            timeout = approval_timeout_s(hermes_config_path(settings.hermes_config_path))
            # R1/R4: Hermes's approval_id, so the Inbox binds its answer to this approval
            # (GET .../runs/{run_id}/approval). Without one (unpatched Hermes) a run-local
            # id that the bridge will never accept an answer for: the user still learns
            # something is waiting, and it can't be approved blind.
            approval_id = binding.valid_approval_id(req.get("approval_id")) \
                or f"{run_id}:{int(req.get('approval_index') or 0)}"
            event_id = state.notifier.approval(user_id=p.user_id, session_id=session_id, run_id=run_id,
                                               approval_id=approval_id, expires_at=state.clock() + timeout)
            log.info("approval detached session=%s run=%s event=%s timeout_s=%s",
                     session_id, run_id, event_id, timeout)
        except Exception as exc:  # noqa: BLE001 - the relay must keep going
            log.warning("approval notify_failed session=%s run=%s kind=%s", session_id, run_id,
                        type(exc).__name__)

    def resolve_approvals(p: Principal, run_id: str, approval_id: Optional[str] = None) -> None:
        try:
            n = store.resolve_approvals(p.user_id, run_id, state.clock(), approval_id=approval_id)
            if n:
                log.info("approval resolved run=%s notifications=%s", run_id, n)
        except Exception as exc:  # noqa: BLE001
            log.warning("approval resolve_failed run=%s kind=%s", run_id, type(exc).__name__)

    ctx.export(approval_detached, resolve_approvals)
    return router
