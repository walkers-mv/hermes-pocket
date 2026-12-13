"""Cron jobs: a profile-scoped proxy to Hermes /api/jobs plus the bridge's own
per-user app delivery mode and the schedule preview."""

from __future__ import annotations

from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse

from .. import cron
from .. import schedule as schedule_mod
from ..db import Principal
from ..upstream import Upstream
from .common import Ctx, _err, log


def build(ctx: Ctx) -> APIRouter:
    state, settings, store, upstream = ctx.state, ctx.settings, ctx.store, ctx.upstream
    principal, json_body = ctx.principal, ctx.json_body
    router = APIRouter()

    JOB_CREATE_FIELDS = ("name", "schedule", "prompt", "skills", "deliver")
    # Hermes _UPDATE_ALLOWED_FIELDS minus the legacy singular `skill`.
    JOB_PATCH_FIELDS = ("name", "schedule", "prompt", "deliver", "skills", "repeat", "enabled")

    def valid_job_id(job_id: str) -> str:
        if not cron.JOB_ID_RE.match(job_id):
            raise HTTPException(400, {"code": "invalid_job_id", "message": "invalid job id"})
        return job_id

    def job_path(p: Principal, job_id: Optional[str] = None, tail: str = "") -> str:
        return Upstream.path(p.profile, "/api/jobs" + (f"/{job_id}{tail}" if job_id else ""))

    def job_error(status: int, body: Any) -> JSONResponse:
        """Hermes's jobs API answers {"error": "<text>"}: give the bridge's error shape."""
        err = body.get("error") if isinstance(body, dict) else None
        if isinstance(err, dict):
            return JSONResponse(body, status_code=status)
        code = {400: "invalid_job", 404: "job_not_found", 501: "jobs_unavailable"}.get(status, "upstream_error")
        return _err(status, code, err if isinstance(err, str) else "Hermes jobs API error")

    def with_delivery(job: Any, modes: dict) -> Any:
        """Add `app_delivery` (this user's, default off) and `paused` (Hermes pauses by
        disabling: state "paused" / enabled false) to a Hermes job object."""
        if isinstance(job, dict) and isinstance(job.get("id"), str):
            job["app_delivery"] = modes.get(job["id"], "off")
            job["paused"] = job.get("state") == "paused" or job.get("enabled") is False
        return job

    async def job_call(p: Principal, method: str, job_id: Optional[str] = None, tail: str = "",
                       *, json_body_=None, params=None):
        try:
            r = await upstream.request(method, job_path(p, job_id, tail), json=json_body_, params=params)
        except httpx.HTTPError as exc:
            log.warning("upstream error method=%s kind=%s", method, type(exc).__name__)
            return _err(502, "upstream_unreachable", "Hermes API server unreachable")
        try:
            body = r.json()
        except ValueError:
            return _err(502, "upstream_bad_response", "non-JSON upstream response")
        if r.status_code != 200:
            log.info("job call method=%s job=%s tail=%s status=%s", method, job_id, tail or "-", r.status_code)
            return job_error(r.status_code, body)
        return body

    def job_reply(p: Principal, body) -> Any:
        if isinstance(body, JSONResponse):
            return body
        job = body.get("job") if isinstance(body, dict) else None
        if not isinstance(job, dict):
            return _err(502, "upstream_bad_response", "unexpected upstream response")
        return {"job": with_delivery(job, store.job_deliveries(p))}

    @router.get("/jobs")
    async def list_jobs(p: Principal = Depends(principal)):
        # Hermes hides disabled jobs, and pausing disables a job: always ask for them,
        # so the app can show Paused (live 27 Nov: 22 jobs without the flag, 24 with).
        body = await job_call(p, "GET", params={"include_disabled": "true"})
        if isinstance(body, JSONResponse):
            return body
        jobs = body.get("jobs") if isinstance(body, dict) else None
        if not isinstance(jobs, list):
            return _err(502, "upstream_bad_response", "unexpected upstream response")
        modes = store.job_deliveries(p)
        return {"jobs": [with_delivery(j, modes) for j in jobs]}

    @router.post("/jobs/schedule-preview")
    async def schedule_preview(request: Request, p: Principal = Depends(principal)):
        body = await json_body(request)
        if body is None or "schedule" not in body:
            return _err(400, "invalid_request", "body must be {\"schedule\": str}")
        return schedule_mod.preview(body["schedule"], now=schedule_now())

    def schedule_now():
        from datetime import datetime
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
        now = datetime.fromtimestamp(state.clock()).astimezone()
        if settings.schedule_tz:
            try:
                return now.astimezone(ZoneInfo(settings.schedule_tz))
            except (ZoneInfoNotFoundError, ValueError):
                log.warning("schedule tz_invalid; using server local time")
        return now

    @router.post("/jobs")
    async def create_job(request: Request, p: Principal = Depends(principal)):
        body = await json_body(request)
        if body is None:
            return _err(400, "invalid_request", "body must be {name, schedule, prompt, skills?, deliver?}")
        payload = {k: body[k] for k in JOB_CREATE_FIELDS if k in body}
        for k in ("name", "schedule", "prompt"):
            if not isinstance(payload.get(k), str) or (k != "prompt" and not payload[k].strip()):
                return _err(400, "invalid_request", f"{k} must be a non-empty string" if k != "prompt"
                            else "prompt must be a string")
        if "skills" in payload and not (isinstance(payload["skills"], list)
                                        and all(isinstance(x, str) for x in payload["skills"])):
            return _err(400, "invalid_request", "skills must be a list of strings")
        if "deliver" in payload and not isinstance(payload["deliver"], str):
            return _err(400, "invalid_request", "deliver must be a string")
        res = job_reply(p, await job_call(p, "POST", json_body_=payload))
        log.info("job create status=%s", getattr(res, "status_code", 200))
        return res

    @router.get("/jobs/{job_id}")
    async def get_job(job_id: str, p: Principal = Depends(principal)):
        return job_reply(p, await job_call(p, "GET", valid_job_id(job_id)))

    @router.patch("/jobs/{job_id}")
    async def update_job(job_id: str, request: Request, p: Principal = Depends(principal)):
        valid_job_id(job_id)
        body = await json_body(request)
        payload = {k: body[k] for k in JOB_PATCH_FIELDS if k in body} if body else {}
        if not payload:
            return _err(400, "invalid_request", f"body may set {', '.join(JOB_PATCH_FIELDS)}")
        res = job_reply(p, await job_call(p, "PATCH", job_id, json_body_=payload))
        log.info("job update job=%s fields=%s status=%s", job_id, ",".join(sorted(payload)),
                 getattr(res, "status_code", 200))
        return res

    @router.delete("/jobs/{job_id}")
    async def delete_job(job_id: str, p: Principal = Depends(principal)):
        valid_job_id(job_id)
        body = await job_call(p, "DELETE", job_id)
        if isinstance(body, JSONResponse):
            return body
        store.forget_job(p.profile, job_id)
        log.info("job delete job=%s", job_id)
        return {"deleted": True, "job_id": job_id}

    async def job_action(job_id: str, action: str, p: Principal):
        valid_job_id(job_id)
        res = job_reply(p, await job_call(p, "POST", job_id, f"/{action}"))
        log.info("job %s job=%s status=%s", action, job_id, getattr(res, "status_code", 200))
        return res

    @router.post("/jobs/{job_id}/pause")
    async def pause_job(job_id: str, p: Principal = Depends(principal)):
        return await job_action(job_id, "pause", p)

    @router.post("/jobs/{job_id}/resume")
    async def resume_job(job_id: str, p: Principal = Depends(principal)):
        return await job_action(job_id, "resume", p)

    @router.post("/jobs/{job_id}/run")
    async def run_job(job_id: str, p: Principal = Depends(principal)):
        return await job_action(job_id, "run", p)

    @router.get("/jobs/{job_id}/runs")
    async def job_runs(job_id: str, limit: Optional[str] = None, p: Principal = Depends(principal)):
        """The job's runs = its cron sessions `cron_<id>_*`, newest first. The log of
        one run is GET /sessions/{session_id}/messages."""
        valid_job_id(job_id)
        try:
            n = max(1, min(int(limit) if limit not in (None, "") else 20, 100))
        except ValueError:
            return _err(400, "invalid_request", "limit must be an integer")
        got = await job_call(p, "GET", job_id)  # 404 for an unknown job, as everywhere
        if isinstance(got, JSONResponse):
            return got
        rows = await cron.cron_sessions(upstream, p.profile, limit=n, job_id=job_id)
        if rows is None:
            return _err(502, "upstream_unreachable", "Hermes session list unavailable")
        rows.sort(key=lambda r: r.get("started_at") or 0, reverse=True)
        return {"runs": [cron.run_summary(r) for r in rows]}

    @router.put("/jobs/{job_id}/app-delivery")
    async def set_app_delivery(job_id: str, request: Request, p: Principal = Depends(principal)):
        valid_job_id(job_id)
        body = await json_body(request)
        mode = body.get("mode") if body else None
        if mode not in ("off", "brief", "alert"):
            return _err(400, "invalid_request", "body must be {\"mode\": \"off\"|\"brief\"|\"alert\"}")
        got = await job_call(p, "GET", job_id)
        if isinstance(got, JSONResponse):
            return got
        store.set_job_delivery(p, job_id, mode)
        log.info("job app_delivery job=%s mode=%s", job_id, mode)
        return {"job_id": job_id, "mode": mode, "app_delivery": mode}

    ctx.export(job_call)
    return router
