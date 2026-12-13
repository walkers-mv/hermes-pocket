"""Approval rules (W3-B): GET/PUT /approval-rules over Hermes's config.yaml, and the
suggestion history the relay records (`record_approval`)."""

from __future__ import annotations

import asyncio
import time
from typing import Optional

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from .. import rules as rules_mod
from ..config import config_backup_dir, hermes_config_path
from ..db import Principal
from ..upstream import Upstream
from .common import Ctx, _err, log


def build(ctx: Ctx) -> APIRouter:
    state, settings, store = ctx.state, ctx.settings, ctx.store
    principal, caps, up_json, json_body = ctx.principal, ctx.caps, ctx.up_json, ctx.json_body
    require_admin = ctx.require_admin
    router = APIRouter()

    # ------------------------------------------------------ approval rules (W3-B)
    RULES_UNAVAILABLE = "Hermes has no live approval rules (S5 patch not applied)"

    def rules_writer() -> rules_mod.Writer:
        return rules_mod.Writer(config_path=hermes_config_path(settings.hermes_config_path),
                                backup_dir=config_backup_dir(settings.config_backup_dir),
                                keep=settings.config_backup_keep)

    async def rules_refused(p: Principal) -> Optional[JSONResponse]:
        """501 unless S5 is live (features.approval_rules {deny, live_reload}): without
        it a Block rule does nothing and removals need a gateway restart, so the
        screen would lie. Rules live in the default profile's config.yaml only."""
        if p.profile != "default":
            return _err(501, "rules_unavailable", "approval rules are only editable for the default profile")
        c = await caps()
        f = c.get("features") if isinstance(c, dict) and isinstance(c.get("features"), dict) else {}
        ar = f.get("approval_rules")
        if not (isinstance(ar, dict) and ar.get("deny") is True and ar.get("live_reload") is True):
            log.info("approval_rules unavailable caps=%s", "none" if c is None else "no_s5")
            return _err(501, "rules_unavailable", RULES_UNAVAILABLE if c is not None else
                        "Hermes capabilities unavailable (upstream unreachable?)")
        return None

    async def approval_patterns(p: Principal) -> list[dict] | JSONResponse:
        got = await up_json("GET", Upstream.path(p.profile, "/v1/approval-patterns"))
        if isinstance(got, JSONResponse):
            return got
        status, body = got
        pats = rules_mod.clean_patterns(body.get("data") if isinstance(body, dict) else None) \
            if status == 200 else None
        if pats is None:
            log.info("approval_patterns unavailable status=%s", status)
            return _err(502, "upstream_bad_response", "Hermes approval pattern list unavailable")
        return pats

    def rules_reply(p: Principal, data: bytes, pats: list[dict]) -> JSONResponse:
        etag = rules_mod.etag_of(data)
        out = rules_mod.view(rules_mod.current(rules_mod.parse(data)), pats)
        counts = store.approval_counts(p, state.clock() - rules_mod.SUGGEST_DAYS * 86400)
        body = {"mode": out["mode"], "cron_mode": out["cron_mode"], "etag": etag,
                "patterns": out["patterns"], "custom": out["custom"],
                "suggestions": rules_mod.suggestions(counts, out)}
        return JSONResponse(body, headers={"ETag": f'"{etag}"', "Cache-Control": "no-store"})

    def read_rules_config() -> bytes | JSONResponse:
        try:
            data, _ = rules_mod.read_config(rules_writer().target())
            rules_mod.parse(data)
        except OSError as exc:
            log.warning("approval_rules config_unreadable kind=%s", type(exc).__name__)
            return _err(503, "config_unavailable", "Hermes config.yaml can't be read")
        except Exception as exc:  # noqa: BLE001 - yaml.YAMLError, UnicodeDecodeError, not a mapping
            log.warning("approval_rules config_unparseable kind=%s", type(exc).__name__)
            return _err(503, "config_unavailable", "Hermes config.yaml can't be parsed")
        return data

    @router.get("/approval-rules")
    async def get_rules(p: Principal = Depends(principal)):
        if (refused := await rules_refused(p)) is not None:
            return refused
        pats = await approval_patterns(p)
        if isinstance(pats, JSONResponse):
            return pats
        data = read_rules_config()
        if isinstance(data, JSONResponse):
            return data
        return rules_reply(p, data, pats)

    @router.put("/approval-rules")
    async def put_rules(request: Request, p: Principal = Depends(principal)):
        """Full desired state; If-Match (the GET etag) is required and authoritative.
        F5: admin only (it can weaken every approval gate)."""
        require_admin(p)
        if (refused := await rules_refused(p)) is not None:
            return refused
        etag = rules_mod.parse_if_match(request.headers.get("if-match"))
        if etag is None:
            return _err(428, "precondition_required", "send If-Match: \"<etag>\" from GET /approval-rules")
        body = await json_body(request)
        if body is None:
            return _err(400, "invalid_request", "body must be {patterns:[{key, rule}], custom:[{glob, rule}], mode?}")
        pats = await approval_patterns(p)
        if isinstance(pats, JSONResponse):
            return pats
        data = read_rules_config()
        if isinstance(data, JSONResponse):
            return data
        try:
            # Validate against what's on disk now (400 before any lock is taken) ...
            rules_mod.desired(body, pats, rules_mod.current(rules_mod.parse(data)))
        except rules_mod.Unsupported as exc:
            return _err(409, exc.code, exc.message)
        except rules_mod.RulesError as exc:
            log.info("approval_rules write status=invalid code=%s", exc.code)
            return _err(400, exc.code, exc.message)

        def make(old: bytes) -> bytes:
            # ... and build the edit from the bytes read under the lock.
            allow, deny, mode = rules_mod.desired(body, pats, rules_mod.current(rules_mod.parse(old)))
            return rules_mod.edit(old, allow, deny, mode)

        t0 = time.monotonic()
        try:
            new, written = await asyncio.to_thread(rules_writer().write, etag, make)
        except rules_mod.Conflict:
            log.info("approval_rules write status=conflict")
            return _err(409, "config_changed", "config.yaml changed since you loaded the rules; reload them")
        except rules_mod.LockHeld:
            log.info("approval_rules write status=locked")
            return _err(423, "config_locked", "another change is being written; retry")
        except rules_mod.Unsupported as exc:
            log.warning("approval_rules write status=unsupported")
            return _err(409, exc.code, exc.message)
        except rules_mod.RulesError as exc:
            return _err(400, exc.code, exc.message)
        except OSError as exc:
            log.warning("approval_rules write status=failed kind=%s", type(exc).__name__)
            return _err(500, "config_write_failed", "config.yaml could not be written; nothing changed")
        cur = rules_mod.current(rules_mod.parse(new))
        # Counts only: globs can be command text.
        log.info("approval_rules write status=ok written=%s allow=%s deny=%s mode=%s ms=%.1f",
                 written, len(cur.allow), len(cur.deny), cur.mode, (time.monotonic() - t0) * 1000)
        return rules_reply(p, new, pats)

    def record_approval(p: Principal, session_id: str, run_id: Optional[str], req: dict) -> None:
        """Suggestion history: the pattern keys asked about (never the command)."""
        try:
            keys = req.get("pattern_keys") if isinstance(req.get("pattern_keys"), list) else \
                [req.get("pattern_key")]
            keys = [k for k in dict.fromkeys(keys) if isinstance(k, str) and 0 < len(k) <= 200]
            if run_id and keys:
                store.record_approval_request(p, session_id=session_id, run_id=run_id,
                                              index=int(req.get("approval_index") or 0), keys=keys,
                                              now=state.clock())
        except Exception as exc:  # noqa: BLE001 - never breaks the relay
            log.warning("approval history_failed run=%s kind=%s", run_id, type(exc).__name__)

    ctx.export(record_approval)
    return router
