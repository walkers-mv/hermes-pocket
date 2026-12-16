"""GET /health, the W3b-B Agent tab (/agent/status, recheck, memory, skills) and A1
crash reports (/diagnostics/*). Owns the app's PatchChecker (state.patches)."""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from .. import __version__
from .. import agent as agent_mod
from .. import approval_binding
from .. import crash as crash_mod
from .. import uploads as uploads_mod
from ..cards.model import SCHEMA as CARD_SCHEMA
from ..config import hermes_config_path
from ..db import Principal
from .common import Ctx, _err, log

# Major version of the phone-facing contract, reported by /health. Bump it only
# for changes an older app can't handle (removed/renamed fields, routes or event
# names); additive changes keep it. Apps newer than this bridge treat a higher
# value as "app update needed" (app/src/lib/connectivity.ts).
API_VERSION = 1


def build(ctx: Ctx) -> APIRouter:
    state, settings, store, upstream, registry = ctx.state, ctx.settings, ctx.store, ctx.upstream, ctx.registry
    principal, refresh_caps, caps, command_map = ctx.principal, ctx.refresh_caps, ctx.caps, ctx.command_map
    rules_public, rules_status, up_json, read_capped = (ctx.rules_public, ctx.rules_status, ctx.up_json,
                                                        ctx.read_capped)
    wiki_health, job_call, skills = ctx.wiki_health, ctx.job_call, ctx.skills
    router = APIRouter()

    @router.get("/health")
    async def health(p: Principal = Depends(principal)):
        await refresh_caps()
        cmds = None if p.monitor else await command_map(p, models=True)
        t0 = time.monotonic()
        up: dict[str, Any] = {"reachable": False}
        try:
            resp = await upstream.health()
            up["status_code"] = resp.status_code
            up["reachable"] = resp.status_code == 200
            if resp.status_code == 200:
                up["version"] = (resp.json() or {}).get("version")
        except (httpx.HTTPError, ValueError) as exc:
            up["error"] = type(exc).__name__
        up["latency_ms"] = round((time.monotonic() - t0) * 1000, 1)
        if p.monitor:
            # R7: what monitoring needs, nothing about any user, profile or device.
            return {"status": "ok" if up["reachable"] else "degraded", "api_version": API_VERSION,
                    "bridge": {"version": __version__}, "upstream": up, "credential": "monitor",
                    "rules": rules_public(rules_status())}
        return {
            "status": "ok" if up["reachable"] else "degraded",
            "api_version": API_VERSION,
            "bridge": {"version": __version__},
            "upstream": up,
            "user": p.user_name,
            "admin": p.admin,  # F5: the app hides admin-only settings when false
            "profile": p.profile,
            "cards": {"schema": CARD_SCHEMA, "templates": [t.ref for t in registry.all()]},
            "push": {"sender": state.notifier.sender.name},
            "chat_path": settings.chat_path,  # session | runs (HERMES_CHAT_PATH)
            # Slash commands: {name: {available, reason}}; the app greys out false ones.
            "commands": cmds,
            "wiki": wiki_health(p),  # WIKI1
            # HARDEN R1: {enforced: true|false|null, state, reason, deny_rules}
            "rules": rules_public(rules_status()),
            # R1: {bound: true|false|null, reason}. false = Hermes lacks the approval-binding
            # patch: the bridge refuses every approval answer (approval_binding_unavailable).
            "approvals": approval_binding.health(state.caps),
            # ANYFILE: the app's attach cap and the kinds an upload may come back as.
            "uploads": {"max_bytes": settings.upload_max_bytes, "kinds": list(uploads_mod.KINDS)},
        }

    # ------------------------------------------------------ W3b-B agent tab
    repo_dir = Path(settings.repo_dir).expanduser() if settings.repo_dir else agent_mod.default_repo_dir()
    # TMPDIR for the checks: next to the bridge DB (the unit's ReadWritePaths covers it).
    patch_tmp = (Path(settings.db_path).expanduser().resolve().parent / ".patch-check-tmp"
                 if settings.db_path != ":memory:" else None)
    patches = agent_mod.PatchChecker(Path(settings.patches_dir).expanduser() if settings.patches_dir
                                     else repo_dir / "patches", tmp_dir=patch_tmp,
                                     interval_s=settings.patch_check_s,
                                     initial_delay_s=settings.patch_check_delay_s)
    started_commit = agent_mod.git_head(repo_dir)
    # A2: the live code is a detached worktree at a deploy-* tag; "undeployed" compares it
    # with the branch deploys are cut from, in the working checkout (read-only).
    source_repo = Path(settings.source_repo).expanduser() if settings.source_repo else None
    started_tags = agent_mod.deploy_tags(source_repo or repo_dir, started_commit)
    started_at = time.time()
    state.patches = patches

    async def status_gateway(errors: dict) -> Optional[dict]:
        got = await up_json("GET", "/health/detailed", timeout=5.0)
        if isinstance(got, JSONResponse) or got[0] != 200 or not isinstance(got[1], dict):
            errors["gateway"] = "Hermes /health/detailed unavailable" if isinstance(got, JSONResponse) \
                else f"Hermes /health/detailed status {got[0]}"
            return None
        b = got[1]
        tg = (b.get("platforms") or {}).get("telegram") if isinstance(b.get("platforms"), dict) else None
        tg = tg if isinstance(tg, dict) else {}
        err = tg.get("error_message")
        return {"state": b.get("gateway_state"), "version": b.get("version"),
                "active_agents": b.get("active_agents"), "busy": b.get("gateway_busy"),
                "platforms": {"telegram": {"state": tg.get("state"),
                                           "error": str(err)[:300] if err else None}}}

    def status_patches(errors: dict) -> dict:
        """A8: never waits for a check. Before the first run completes: patches null,
        state "checking" (not an error). If nothing has started one yet (no lifespan, e.g.
        under a bare ASGI transport), kick one off in the background."""
        snap = patches.snapshot()
        if snap["state"] == "checking" and not snap["running"]:
            patches.start()
            snap = patches.snapshot()
        if snap["state"] == "error":
            errors["patches"] = snap["error"]
        return snap

    def patch_check_public(snap: dict) -> dict:
        return {"state": snap["state"], "checked_at": snap["checked_at"], "running": snap["running"]}

    def status_model(p: Principal, errors: dict) -> Optional[dict]:
        path = (Path(hermes_config_path(settings.hermes_config_path)) if p.profile == "default"
                else agent_mod.hermes_home(p.profile) / "config.yaml")
        try:
            return agent_mod.model_config(path)
        except Exception as exc:  # noqa: BLE001
            errors["model"] = f"Hermes config unreadable ({type(exc).__name__})"
            return None

    async def status_jobs(p: Principal, errors: dict) -> Optional[dict]:
        body = await job_call(p, "GET", params={"include_disabled": "true"})
        jobs = body.get("jobs") if isinstance(body, dict) else None
        if not isinstance(jobs, list):
            errors["jobs"] = "Hermes jobs unavailable"
            return None
        paused = sum(1 for j in jobs if isinstance(j, dict)
                     and (j.get("state") == "paused" or j.get("enabled") is False))
        return {"total": len(jobs), "paused": paused}

    @router.get("/agent/status")
    async def agent_status(p: Principal = Depends(principal)):
        """Read-only. A part that fails is null, with a reason under `errors`."""
        errors: dict[str, str] = {}
        if source_repo is not None:
            head = agent_mod.branch_head(source_repo, settings.source_branch)
            if head is None:
                errors["bridge.branch"] = f"can't read {settings.source_branch} in the source checkout"
        else:
            head = agent_mod.git_head(repo_dir)
        bridge = {"version": __version__, "commit": started_commit, "started_at": started_at,
                  "undeployed": bool(head and started_commit and head != started_commit),
                  "tag": started_tags[-1] if started_tags else None,
                  "branch": settings.source_branch if source_repo is not None else None,
                  "branch_head": head if source_repo is not None else None,
                  "chat_path": settings.chat_path}
        if started_commit is None:
            errors["bridge.commit"] = "not running from a git checkout"
        snap = status_patches(errors)
        if p.monitor:
            # R7: bridge/gateway/patch/rules state only: no model, jobs, devices, crashes
            # or user (they're per user, and a monitoring credential belongs to none).
            gateway = await status_gateway(errors)
            await caps()
            rules = rules_public(rules_status())
            alerts = ([{"id": "rules_not_enforced", "level": "red", "title": "Block rules NOT enforced",
                        "detail": rules["reason"]}] if rules["enforced"] is False else [])
            log.info("agent status monitor errors=%s patches=%s", ",".join(sorted(errors)) or "-",
                     snap["state"])
            return {"bridge": bridge, "gateway": gateway, "patches": snap["patches"],
                    "patch_check": patch_check_public(snap), "errors": errors, "rules": rules,
                    "alerts": alerts, "credential": "monitor"}
        gateway, jobs = await asyncio.gather(status_gateway(errors), status_jobs(p, errors))
        devices = [{"id": d["id"], "name": d["name"], "last_seen": d["last_seen_at"],
                    "this_device": d["id"] == p.device_id} for d in store.user_devices(p.user_id)]
        await caps()  # within CAPS_TTL_S, else refetched
        rules = rules_public(rules_status())
        alerts = []
        if rules["enforced"] is False:
            alerts.append({"id": "rules_not_enforced", "level": "red", "title": "Block rules NOT enforced",
                           "detail": rules["reason"]})
        crashes = crash_status(p)
        if crashes["count_24h"]:
            last = crashes["last"]
            alerts.append({"id": "app_crashed", "level": "red", "title": "The app crashed",
                           "detail": f"{crashes['count_24h']} in the last 24 h; last: {last['exception']} "
                                     f"in {last['app_version']}"})
        log.info("agent status errors=%s alerts=%s patches=%s", ",".join(sorted(errors)) or "-",
                 ",".join(a["id"] for a in alerts) or "-", snap["state"])
        return {"bridge": bridge, "gateway": gateway, "patches": snap["patches"],
                "patch_check": patch_check_public(snap),
                "model": status_model(p, errors), "jobs": jobs, "devices": devices, "errors": errors,
                "rules": rules, "alerts": alerts, "crashes": crashes,
                # F5: who this device is; `admin` gates approval rules, dispatch, other users' devices.
                "user": {"name": p.user_name, "profile": p.profile, "admin": p.admin}}

    # ------------------------------------------------------ A1 crash reports
    def crash_status(p: Principal) -> dict:
        now = state.clock()
        rows = store.list_crashes(p.user_id, limit=1)
        last = ({k: rows[0][k] for k in ("app_version", "exception", "occurred_at")} if rows else None)
        return {"count_7d": store.crash_count(p.user_id, now - 7 * 86400),
                "count_24h": store.crash_count(p.user_id, now - 86400), "last": last}

    @router.post("/diagnostics/crash", status_code=201)
    async def post_crash(request: Request, p: Principal = Depends(principal)):
        """One crash report from the app: {id?, kind, app_version, version_code?, exception,
        message?, stack?, occurred_at}. <= 32 KB. Scrubbed again here; only kind, version
        and the signature hash are logged. ONE push alert per signature per user per day."""
        too_big = _err(413, "report_too_large", f"crash reports are limited to {crash_mod.MAX_BODY} bytes")
        try:
            declared = int(request.headers.get("content-length") or 0)
        except ValueError:
            declared = 0
        if declared > crash_mod.MAX_BODY:
            log.info("crash rejected device=%s reason=too_large", p.device_id)
            return too_big
        raw = await read_capped(request, crash_mod.MAX_BODY)
        if raw is None:
            log.info("crash rejected device=%s reason=too_large", p.device_id)
            return too_big
        now = state.clock()
        try:
            report = crash_mod.parse(json.loads(raw), now)
        except (ValueError, crash_mod.Invalid) as exc:
            log.info("crash rejected device=%s reason=invalid", p.device_id)
            msg = str(exc) if isinstance(exc, crash_mod.Invalid) else "body must be JSON"
            return _err(400, "invalid_request", msg)
        row = store.add_crash(p, report, max_rows=crash_mod.MAX_ROWS, now=now)
        log.info("crash stored device=%s kind=%s version=%s sig=%s duplicate=%s", p.device_id,
                 report["kind"], report["app_version"], report["signature"], row is None)
        if row is None:
            return JSONResponse({"stored": False, "duplicate": True}, status_code=200)
        day = time.strftime("%Y-%m-%d", time.gmtime(now))
        try:
            state.notifier.create(user_id=p.user_id, kind="alert", title="Hermes Mobile crashed",
                                  body=f"{report['exception']} in {report['app_version']} "
                                       f"({report['kind']}). See the Agent tab.",
                                  data={"crash_id": row}, dedupe_key=f"crash:{report['signature']}:{day}")
        except Exception as exc:  # noqa: BLE001 - the report is stored either way
            log.warning("crash alert notify_failed user=%s kind=%s", p.user_id, type(exc).__name__)
        return {"stored": True, "id": row, "signature": report["signature"]}

    @router.get("/diagnostics/crashes")
    async def list_crashes(limit: Optional[str] = None, p: Principal = Depends(principal)):
        """This user's recent reports, newest first; no message, no stack (they stay on the box)."""
        if limit is not None and not re.fullmatch(r"[0-9]{1,3}", limit):
            return _err(400, "invalid_request", "limit must be 1..100")
        n = max(1, min(int(limit or 50), 100))
        rows = store.list_crashes(p.user_id, limit=n)
        return {"object": "list", "data": [crash_mod.public(r) for r in rows]}

    @router.post("/agent/status/recheck")
    async def agent_status_recheck(p: Principal = Depends(principal)):
        """A8: force the patch checks now. 200 {patches, patch_check, errors} with the new
        result; 202 (same shape, the last result) if a check is already running."""
        if patches.running:
            snap = patches.snapshot()
            log.info("agent recheck busy")
            return JSONResponse({"patches": snap["patches"], "patch_check": patch_check_public(snap),
                                 "errors": {"patches": snap["error"]} if snap["error"] else {}},
                                status_code=202)
        try:
            await patches.run()
        except Exception:  # noqa: BLE001 - recorded in the snapshot
            pass
        snap = patches.snapshot()
        log.info("agent recheck state=%s", snap["state"])
        return {"patches": snap["patches"], "patch_check": patch_check_public(snap),
                "errors": {"patches": snap["error"]} if snap["error"] else {}}

    MEMORY_FILES = (("memory", "memories/MEMORY.md"), ("user", "memories/USER.md"), ("persona", "SOUL.md"))

    def agent_docs(p: Principal) -> tuple[dict[str, Any], dict[str, str]]:
        """({memory|user|persona: {text, mtime} | None}, errors) for the caller's profile
        (GET /agent/memory, RD-B7 search). Read-only, capped, never logged."""
        home = agent_mod.hermes_home(p.profile)
        out: dict[str, Any] = {}
        errors: dict[str, str] = {}
        for name, rel in MEMORY_FILES:
            try:
                got = agent_mod.read_text_capped(home / rel)
            except (OSError, ValueError) as exc:
                errors[name] = f"unreadable ({type(exc).__name__})"
                got = None
            if got is not None and got["truncated"]:
                errors[name] = f"truncated at {agent_mod.MEMORY_MAX_BYTES} bytes (file is {got['size']})"
            out[name] = {"text": got["text"], "mtime": got["mtime"]} if got else None
        return out, errors

    @router.get("/agent/memory")
    async def agent_memory(p: Principal = Depends(principal)):
        """MEMORY.md, USER.md (<home>/memories/) and SOUL.md (<home>/): {text, mtime} or
        null each, ≤ 256 KB (cut, with an `errors` note). Read-only (D12); never logged."""
        out, errors = agent_docs(p)
        log.info("agent memory present=%s", ",".join(k for k, v in out.items() if v) or "-")
        return {**out, "errors": errors} if errors else out

    @router.get("/agent/skills")
    async def agent_skills(p: Principal = Depends(principal)):
        return await skills(p)


    ctx.export(agent_docs)
    return router
