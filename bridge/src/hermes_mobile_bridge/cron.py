"""W1-B: cron jobs as the app sees them, and the cron notification producer.

Hermes 0.19.0 has no job run-history route, but every agent cron run is a
session `cron_<job_id>_<YYYYmmdd_HHMMSS>` (source `cron`, title `<job> · <time>`,
end_reason `cron_complete`). So "a job's runs" are those sessions, and "a run
completed" is such a session gaining `ended_at`.

The poller (every 60 s, HERMES_MOBILE_CRON_POLL_S) per profile:
1. GET /api/jobs (with disabled ones) and the newest cron sessions.
2. First pass ever for a profile: record what exists, notify nothing (no backfill).
3. Afterwards: each newly ended cron session -> `brief` or `alert` (the user's
   app_delivery mode) {job_id, session_id}, for every user who opted that job in.
   A run whose final reply is the [SILENT] sentinel is marked seen but announced
   to nobody: the silent watchdogs use it to mean "checked, all fine".
   A job whose last_status turns `error` -> `job_failed` {job_id, session_id?}.
   Dedupe: notifications carry `cron:<session_id>` / `job_failed:<job>:<last_run_at>`
   keys, and the poller's own seen/status tables mean nothing is handled twice.
Seen sessions are recorded whether or not anyone opted in, so turning delivery
on later never backfills old runs.

Logging: ids, counts and statuses only; never job names, prompts or output.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any, Callable, Optional

import httpx

from .db import Store
from .notify import Notifier
from .upstream import Upstream

log = logging.getLogger("hermes_mobile_bridge.cron")

JOB_ID_RE = re.compile(r"^[a-f0-9]{12}$")  # Hermes _JOB_ID_RE
CRON_SESSION_RE = re.compile(r"^cron_([a-f0-9]{12})_")
SESSIONS_PAGE = 200      # Hermes caps GET /api/sessions limit at 200
POLL_SESSIONS = 100      # the poller looks at this many newest cron sessions per tick
SEEN_RETAIN_S = 30 * 86400
BODY_MAX = 280
# The cron prompts' own contract for "nothing worth telling him": a run whose final
# reply is exactly this sentinel is a success signal, not news (see _is_silent).
SILENT_SENTINEL = "silent"


def job_of(session_id: str) -> Optional[str]:
    m = CRON_SESSION_RE.match(session_id)
    return m.group(1) if m else None


def run_summary(s: dict) -> dict:
    """GET /jobs/{id}/runs item, from a Hermes session object."""
    return {"session_id": s.get("id"), "started_at": s.get("started_at"), "ended_at": s.get("ended_at"),
            "end_reason": s.get("end_reason"), "title": s.get("title")}


async def cron_sessions(upstream: Upstream, profile: str, *, limit: int,
                        job_id: Optional[str] = None, max_pages: int = 5) -> Optional[list[dict]]:
    """Newest cron sessions (optionally only `job_id`'s), up to `limit`; None if Hermes fails."""
    out: list[dict] = []
    prefix = f"cron_{job_id}_" if job_id else "cron_"
    for page in range(max_pages):
        try:
            r = await upstream.request("GET", Upstream.path(profile, "/api/sessions"),
                                       params={"source": "cron", "limit": SESSIONS_PAGE if job_id else limit,
                                               "offset": page * (SESSIONS_PAGE if job_id else limit)})
            body = r.json() if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError):
            return None
        data = body.get("data") if isinstance(body, dict) else None
        if not isinstance(data, list):
            return None
        out += [s for s in data if isinstance(s, dict) and isinstance(s.get("id"), str)
                and s["id"].startswith(prefix)]
        if len(out) >= limit or not body.get("has_more") or not job_id:
            break
    return out[:limit]


class CronPoller:
    def __init__(self, store: Store, upstream: Upstream, notifier: Notifier, *,
                 profiles: Callable[[], list[str]], clock: Callable[[], float] = time.time):
        self.store, self.upstream, self.notifier = store, upstream, notifier
        self.profiles, self.clock = profiles, clock

    async def run(self, interval_s: float) -> None:
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - one bad tick must not stop the poller
                log.warning("cron poll failed kind=%s", type(exc).__name__)
            await asyncio.sleep(interval_s)

    async def tick(self) -> dict[str, dict]:
        """One pass over every served profile. Returns per-profile counts (for tests/logs)."""
        out = {}
        for profile in self.profiles():
            out[profile] = await self.tick_profile(profile)
        self.store.cron_prune_seen(self.clock() - SEEN_RETAIN_S)
        return out

    async def _get_jobs(self, profile: str) -> Optional[list[dict]]:
        try:
            r = await self.upstream.request("GET", Upstream.path(profile, "/api/jobs"),
                                            params={"include_disabled": "true"})
            body = r.json() if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError):
            return None
        jobs = body.get("jobs") if isinstance(body, dict) else None
        return [j for j in jobs if isinstance(j, dict) and isinstance(j.get("id"), str)] \
            if isinstance(jobs, list) else None

    async def tick_profile(self, profile: str) -> dict:
        jobs = await self._get_jobs(profile)
        sessions = await cron_sessions(self.upstream, profile, limit=POLL_SESSIONS)
        if jobs is None or sessions is None:
            log.warning("cron poll upstream_unavailable profile=%s", profile)
            return {"status": "upstream_unavailable"}
        by_id = {j["id"]: j for j in jobs}
        ended = [s for s in sessions if s.get("ended_at") is not None and job_of(s["id"])]
        ended.sort(key=lambda s: (s.get("started_at") or 0, s["id"]))  # oldest first
        statuses = self.store.cron_job_statuses(profile)
        now = self.clock()
        if not self.store.cron_initialized(profile):
            # First start: remember the present, announce none of it.
            self.store.cron_mark_seen(profile, [s["id"] for s in ended], now)
            for j in jobs:
                self.store.cron_set_job_status(profile, j["id"], j.get("last_status"), j.get("last_run_at"))
            self.store.cron_mark_initialized(profile, now)
            log.info("cron poll initialized profile=%s jobs=%s sessions=%s", profile, len(jobs), len(ended))
            return {"status": "initialized", "runs": 0, "failed": 0}

        new = self.store.cron_unseen(profile, [s["id"] for s in ended])
        new_set = set(new)
        runs = 0
        for s in ended:
            if s["id"] not in new_set:
                continue
            job_id = job_of(s["id"])
            runs += await self._announce_run(profile, job_id, by_id.get(job_id), s)
            self.store.cron_mark_seen(profile, [s["id"]], now)

        failed = 0
        for j in jobs:
            cur, run_at = j.get("last_status"), j.get("last_run_at")
            prev = statuses.get(j["id"])
            if cur == "error" and (prev is None or prev[0] != "error"):
                failed += self._announce_failure(profile, j, sessions)
            if prev != (cur, run_at):
                self.store.cron_set_job_status(profile, j["id"], cur, run_at)
        if new or failed:
            log.info("cron poll profile=%s new_runs=%s notified_runs=%s job_failed=%s",
                     profile, len(new), runs, failed)
        return {"status": "ok", "runs": runs, "failed": failed}

    async def _announce_run(self, profile: str, job_id: str, job: Optional[dict], s: dict) -> int:
        subs = self.store.job_subscribers(profile, job_id)
        if not subs:
            return 0
        reply = await self._last_reply(profile, s["id"])
        if _is_silent(reply):
            # A silent watchdog said [SILENT]: the run is success, not news. The
            # caller still marks it seen, so it is never announced on a later tick.
            return 0
        title = _job_name(job)
        body = reply or "Scheduled run finished. Open it to see the result."
        n = 0
        for user_id, mode in subs:
            if self.notifier.create(user_id=user_id, kind=mode, title=title, body=body,
                                    data={"job_id": job_id, "session_id": s["id"]},
                                    dedupe_key=f"cron:{s['id']}"):
                n += 1
        return n

    def _announce_failure(self, profile: str, job: dict, sessions: list[dict]) -> int:
        subs = self.store.job_subscribers(profile, job["id"])
        if not subs:
            return 0
        mine = [s for s in sessions if job_of(s["id"]) == job["id"]]
        latest = max(mine, key=lambda s: s.get("started_at") or 0, default=None)
        data = {"job_id": job["id"]}
        if latest is not None:
            data["session_id"] = latest["id"]
        n = 0
        for user_id, _mode in subs:
            if self.notifier.create(user_id=user_id, kind="job_failed", title=f"{_job_name(job)} failed",
                                    body="The scheduled job's last run failed. Open it to see why.",
                                    data=data, dedupe_key=f"job_failed:{job['id']}:{job.get('last_run_at')}"):
                n += 1
        return n

    async def _last_reply(self, profile: str, session_id: str) -> Optional[str]:
        """The run's final assistant text, shortened, for the notification body (stored, never logged)."""
        try:
            r = await self.upstream.request("GET", Upstream.session_path(profile, session_id, "/messages"))
            rows = r.json().get("data") if r.status_code == 200 else None
        except (httpx.HTTPError, ValueError, AttributeError):
            return None
        if not isinstance(rows, list):
            return None
        for m in reversed(rows):
            if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("content"), str) \
                    and m["content"].strip():
                text = " ".join(m["content"].split())
                return text if len(text) <= BODY_MAX else text[:BODY_MAX - 1] + "…"
        return None


def _is_silent(reply: Optional[str]) -> bool:
    """True when the run's final reply is the prompts' [SILENT] sentinel.

    Several watchdogs ("reply with exactly [SILENT] and nothing else") speak only
    when something is wrong; without this every healthy run would buzz the phone.
    Formatting decoration still counts — the point is to recognise a deliberate
    "nothing to report", not to police markdown.
    """
    if not isinstance(reply, str):
        return False
    return " ".join(reply.split()).strip("*_`~ ").strip().lower() in (f"[{SILENT_SENTINEL}]",
                                                                      SILENT_SENTINEL)


def _job_name(job: Optional[dict[str, Any]]) -> str:
    name = job.get("name") if isinstance(job, dict) else None
    name = name.strip() if isinstance(name, str) else ""
    return (name or "Scheduled job")[:150]
