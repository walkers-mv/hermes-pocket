"""W1-B fake Hermes: cron jobs + a session list, per profile. Shapes follow
api_server.py 0.19.0 (jobs answer {"job": …} / {"jobs": […]} / {"error": "<text>"}),
and everything else is delegated to conftest.FakeHermes."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

import httpx
import pytest

from conftest import UPSTREAM_KEY
from hermes_mobile_bridge.app import create_app

JOB_ID_RE = re.compile(r"[a-f0-9]{12}")


def job(job_id: str, name: str = "Morning brief", **kw) -> dict:
    base = {"id": job_id, "name": name, "prompt": "PRIVATE-PROMPT", "schedule":
            {"kind": "cron", "expr": "0 8 * * *", "display": "0 8 * * *"}, "schedule_display": "0 8 * * *",
            "enabled": True, "state": "scheduled", "paused_at": None, "last_status": None,
            "last_run_at": None, "last_error": None, "next_run_at": "2026-11-28T08:00:00-08:00",
            "deliver": "local", "latest_execution": None, "skills": []}
    return {**base, **kw}


def cron_session(job_id: str, stamp: str, *, started: float, ended: float | None = None,
                 title: str | None = None) -> dict:
    return {"id": f"cron_{job_id}_{stamp}", "source": "cron", "title": title or f"Morning brief · {stamp}",
            "started_at": started, "ended_at": ended, "end_reason": "cron_complete" if ended else None,
            "last_active": ended or started, "message_count": 2, "preview": "run the brief"}


@dataclass
class FakeW1:
    base: object
    jobs: dict = field(default_factory=dict)        # profile -> {job_id: job}
    sessions: dict = field(default_factory=dict)    # profile -> [session]
    messages: dict = field(default_factory=dict)    # session_id -> [message]
    jobs_down: bool = False

    def calls(self, method: str, pattern: str) -> list[dict]:
        return [q for q in self.base.requests if q["method"] == method and re.search(pattern, q["path"])]

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        from conftest import stamp_profile
        return stamp_profile(self.base, request, await self._route(request))  # R3

    async def _route(self, request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        mm = re.fullmatch(r"/p/[^/]+/api/sessions/([^/]+)/messages", path)
        if mm and method == "GET" and mm.group(1) in self.messages:
            self.base.requests.append({"method": method, "path": path, "json": None, "query": {}})
            return httpx.Response(200, json={"object": "list", "session_id": mm.group(1),
                                             "data": self.messages[mm.group(1)]})
        m = re.fullmatch(r"/p/([^/]+)/api/(jobs(?:/([^/]+)(/pause|/resume|/run)?)?|sessions(?:/([^/]+))?)", path)
        if not m or (m.group(2).startswith("sessions") and method != "GET"):
            return await self.base(request)  # session create/rename/delete, messages, runs, ...
        if self.base.down:
            raise httpx.ConnectError("refused", request=request)
        body = json.loads(request.content) if request.content else None
        q = dict(request.url.params)
        self.base.requests.append({"method": method, "path": path, "json": body, "query": q,
                                   "auth": request.headers.get("authorization")})
        if request.headers.get("authorization") != f"Bearer {UPSTREAM_KEY}":
            return httpx.Response(401, json={"error": {"message": "Invalid API key"}})
        prof = m.group(1)
        if m.group(2).startswith("sessions"):
            return self._sessions(prof, m.group(5), q)
        if self.jobs_down:
            return httpx.Response(500, json={"error": "boom"})
        return self._jobs(prof, method, m.group(3), m.group(4), body, q)

    def _sessions(self, prof, sid, q):
        rows = self.sessions.get(prof, [])
        if sid is not None:
            hit = next((s for s in rows if s["id"] == sid), None)
            if hit is None:
                return httpx.Response(404, json={"error": {"code": "session_not_found"}})
            return httpx.Response(200, json={"object": "hermes.session",
                                             "session": {k: v for k, v in hit.items() if k != "preview"}})
        if q.get("source"):
            rows = [s for s in rows if s.get("source") == q["source"]]
        rows = sorted(rows, key=lambda s: s.get("last_active") or 0, reverse=True)
        limit, offset = int(q.get("limit", 50)), int(q.get("offset", 0))
        page = rows[offset:offset + limit]
        return httpx.Response(200, json={"object": "list", "data": json.loads(json.dumps(page)),
                                         "limit": limit, "offset": offset, "has_more": len(page) == limit})

    def _jobs(self, prof, method, job_id, action, body, q):
        jobs = self.jobs.setdefault(prof, {})
        if job_id is None:
            if method == "GET":
                inc = q.get("include_disabled", "").lower() in ("true", "1")
                return httpx.Response(200, json={"jobs": [j for j in jobs.values() if inc or j["enabled"]]})
            if not (body or {}).get("name", "").strip():
                return httpx.Response(400, json={"error": "Name is required"})
            if not (body or {}).get("schedule", "").strip():
                return httpx.Response(400, json={"error": "Schedule is required"})
            new_id = f"{len(jobs) + 1:012x}"
            jobs[new_id] = job(new_id, body["name"], prompt=body.get("prompt", ""),
                               deliver=body.get("deliver", "local"), skills=body.get("skills") or [])
            return httpx.Response(200, json={"job": jobs[new_id]})
        if not JOB_ID_RE.fullmatch(job_id):
            return httpx.Response(400, json={"error": "Invalid job ID format"})
        j = jobs.get(job_id)
        if j is None:
            return httpx.Response(404, json={"error": "Job not found"})
        if action == "/pause":
            j.update(enabled=False, state="paused", paused_at="2026-11-27T21:00:00-08:00")
        elif action == "/resume":
            j.update(enabled=True, state="scheduled", paused_at=None)
        elif action == "/run":
            j.update(next_run_at="2026-11-27T21:00:00-08:00")
        elif method == "PATCH":
            j.update(body)
        elif method == "DELETE":
            del jobs[job_id]
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(200, json={"job": j})


@pytest.fixture
def w1(fake) -> FakeW1:
    return FakeW1(fake)


@pytest.fixture
def app(settings, store, w1, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(w1), push_sender=push)
