"""Pairing (POST /pair: one-time code -> device token, rate limited) and device
revocation (DELETE /devices/me, DELETE /devices/{id}). Push tokens are in notifications.py."""

from __future__ import annotations

import json
import math
import time
from collections import deque
from typing import Optional

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response

from ..db import Principal, clean_device_name
from .common import Ctx, _err, log

# F3: failed pairings are limited per client address with a sliding window (they decay;
# nobody can lock pairing forever), plus a coarse global window that also recovers.
PAIR_FAIL_WINDOW_S = 900
PAIR_FAIL_MAX = 10            # failures per client address per window
PAIR_GLOBAL_FAIL_MAX = 100    # failures from all addresses per window
PAIR_BODY_MAX = 4096          # bytes; a pair body is {"code", "device_name"}
PAIR_TRACKED_IPS = 4096       # addresses remembered at most (oldest dropped)


def build(ctx: Ctx) -> APIRouter:
    state, store = ctx.state, ctx.store
    principal, read_capped = ctx.principal, ctx.read_capped
    router = APIRouter()

    def prune(q, now: float) -> None:
        while q and q[0] <= now - PAIR_FAIL_WINDOW_S:
            q.popleft()

    def limited(ip: str, now: float) -> Optional[int]:
        """Seconds until this client may try again, or None if it may now."""
        prune(state.pair_failures, now)
        q = state.pair_failures_by_ip.get(ip)
        if q is not None:
            prune(q, now)
            if not q:
                del state.pair_failures_by_ip[ip]
                q = None
        waits = []
        if q is not None and len(q) >= PAIR_FAIL_MAX:
            waits.append(q[-PAIR_FAIL_MAX] + PAIR_FAIL_WINDOW_S - now)
        if len(state.pair_failures) >= PAIR_GLOBAL_FAIL_MAX:
            waits.append(state.pair_failures[-PAIR_GLOBAL_FAIL_MAX] + PAIR_FAIL_WINDOW_S - now)
        return max(1, math.ceil(max(waits))) if waits else None

    def failed(ip: str, now: float) -> None:
        state.pair_failures.append(now)
        by_ip = state.pair_failures_by_ip
        if ip not in by_ip and len(by_ip) >= PAIR_TRACKED_IPS:
            by_ip.pop(next(iter(by_ip)))  # dicts keep insertion order: the oldest address
        by_ip.setdefault(ip, deque()).append(now)

    @router.post("/pair")
    async def pair(request: Request):
        now = time.time()
        ip = request.client.host if request.client else "?"
        wait = limited(ip, now)
        if wait is not None:
            log.warning("pair rate_limited")
            resp = _err(429, "rate_limited", "too many failed pairing attempts; try later")
            resp.headers["Retry-After"] = str(wait)
            return resp
        raw = await read_capped(request, PAIR_BODY_MAX)
        if raw is None:
            failed(ip, now)
            return _err(413, "too_large", f"a pair request is at most {PAIR_BODY_MAX} bytes")
        try:
            body = json.loads(raw) if raw.strip() else None
        except ValueError:
            body = None
        if not isinstance(body, dict) or not isinstance(body.get("code"), str):
            failed(ip, now)  # malformed bodies count too: they are not free probes
            return _err(400, "invalid_request", "body must be {\"code\": str, \"device_name\": str}")
        device_name = clean_device_name(body.get("device_name"))
        result = store.redeem_pair_code(body["code"], device_name)
        if result is None:
            failed(ip, now)
            log.info("pair status=rejected")
            return _err(401, "invalid_code", "pair code invalid, expired, or already used")
        device_id, token, user = result
        log.info("pair status=ok device=%s user=%s", device_id, user["id"])
        return {"token": token, "device_id": device_id, "user": user["name"]}

    # Before /devices/{device_id} (Starlette tries routes in order).
    @router.delete("/devices/me")
    async def revoke_this_device(p: Principal = Depends(principal)):
        """Unpair: the calling device revokes itself (its token stops working at once)."""
        store.revoke_device(p.device_id)
        log.info("device revoked device=%s by=self", p.device_id)
        return {"revoked": True, "device_id": p.device_id}

    @router.delete("/devices/{device_id}", status_code=204)
    async def revoke_device(device_id: str, p: Principal = Depends(principal)):
        """Revoke one of this user's other devices; an admin may also revoke another
        user's device (F5/F11). 409 for the calling device (use DELETE /devices/me);
        unknown ids and, for non-admins, other users' devices are both 404."""
        if not device_id.isdigit() or len(device_id) > 18:
            return _err(404, "device_not_found", "no such device")
        did = int(device_id)
        if did == p.device_id:
            return _err(409, "cannot_revoke_self", "this is the device you are using")
        owner = store.device_owner(did)
        if owner is None or (owner != p.user_id and not p.admin):
            return _err(404, "device_not_found", "no such device")
        if not store.revoke_device(did):
            return _err(404, "device_not_found", "no such device")
        log.info("device revoked device=%s by=%s admin=%s", did, p.device_id, owner != p.user_id)
        return Response(status_code=204)

    return router
