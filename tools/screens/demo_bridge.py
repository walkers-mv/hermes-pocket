"""Throwaway demo bridge for screenshots: the REAL bridge app (create_app) on a temp DB,
with a scripted, in-process fake Hermes upstream and fictional seed data.

    uv run --project bridge python tools/screens/demo_bridge.py --workdir DIR --port 8743 \
        --cert DIR/server.pem --key DIR/server.key

Never talks to a real Hermes (the upstream is an httpx.MockTransport, no sockets), never
reads ~/.hermes or ~/.config/hermes-mobile: HOME, HERMES_HOME and the XDG dirs are all
pointed into --workdir before the bridge is imported. Listens on 127.0.0.1 only (the
emulator reaches it as 10.0.2.2), over TLS with the harness's throwaway certificate.

When seeding is done it writes DIR/ready.json:
    {"pair_code": "...", "chat_session": "...", "running_session": "...", "inbox_event": "..."}
and keeps serving until SIGTERM/SIGINT. Every name, message and number below is made up.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import signal
import sys
import time
from pathlib import Path


def isolate(workdir: Path) -> None:
    """Point every home/data dir the bridge could touch into the workdir. Before imports."""
    for sub in ("home", "hermes-home", "xdg-data", "xdg-config", "xdg-state", "xdg-cache"):
        (workdir / sub).mkdir(parents=True, exist_ok=True)
    os.environ["HOME"] = str(workdir / "home")
    os.environ["HERMES_HOME"] = str(workdir / "hermes-home")
    os.environ["XDG_DATA_HOME"] = str(workdir / "xdg-data")
    os.environ["XDG_CONFIG_HOME"] = str(workdir / "xdg-config")
    os.environ["XDG_STATE_HOME"] = str(workdir / "xdg-state")
    os.environ["XDG_CACHE_HOME"] = str(workdir / "xdg-cache")
    for k in ("HERMES_API_KEY", "HERMES_API_URL", "HERMES_MOBILE_DB", "HERMES_MOBILE_INTERNAL_TOKEN",
              "GOOGLE_APPLICATION_CREDENTIALS", "HERMES_MOBILE_PUSH_ORIGINS"):
        os.environ.pop(k, None)


UPSTREAM_KEY = "demo-upstream-key-not-a-secret"
NOW = time.time()
H = 3600.0

# ------------------------------------------------------------------ fictional data
CHAT_SID = "20261216_084210_c0ffee"      # history + live run waiting on an approval
RUN_SID = "20261216_091502_beaded"       # a live run mid-tool
SESSIONS = [
    {"id": CHAT_SID, "title": "Greenhouse sensor dashboard", "source": "app",
     "preview": "Add a humidity alert when it drops under 40%", "message_count": 6,
     "started_at": NOW - 3.2 * H, "last_active": NOW - 120},
    {"id": RUN_SID, "title": "Weekly reading list digest", "source": "app",
     "preview": "Summarise the saved articles into a short digest", "message_count": 2,
     "started_at": NOW - 0.4 * H, "last_active": NOW - 60},
    {"id": "20261215_190344_fade01", "title": "Sourdough schedule for Saturday", "source": "app",
     "preview": "Work backwards from a 10am bake", "message_count": 8,
     "started_at": NOW - 20 * H, "last_active": NOW - 14 * H},
    {"id": "20261215_101500_abba42", "title": "Bike commute route options", "source": "app",
     "preview": "Compare the canal path with the hill route", "message_count": 4,
     "started_at": NOW - 30 * H, "last_active": NOW - 26 * H},
    {"id": "20261213_172233_d00d77", "title": "Plan a board-game night", "source": "cli",
     "preview": "Six players, two hours, nothing too heavy", "message_count": 10,
     "started_at": NOW - 75 * H, "last_active": NOW - 72 * H},
    {"id": "20261211_080000_feed99", "title": "Refactor the garden-watering script", "source": "app",
     "preview": "Split the scheduler from the valve driver", "message_count": 12,
     "started_at": NOW - 125 * H, "last_active": NOW - 120 * H},
]

HISTORY = {
    CHAT_SID: [
        {"role": "user", "content": "The greenhouse dashboard shows temperature and soil moisture. "
                                    "Can you add humidity and an alert when it drops under 40%?"},
        {"role": "assistant", "content": "Sure. Plan:\n\n1. Read humidity from the `sensors.csv` export "
                                         "(column `rh_pct`).\n2. Add a third chart next to temperature.\n"
                                         "3. Flag any reading under **40%** in amber and list them under the chart.\n\n"
                                         "I'll start with the data file.",
         "tool_calls": [{"function": {"name": "read_file"}}]},
        {"role": "user", "content": "Sounds good. Keep the colours consistent with the other two charts."},
        {"role": "assistant", "content": "Done: humidity is plotted in the same palette, with a dashed "
                                         "threshold line at 40%. Three readings last night dipped to 37–39%.\n\n"
                                         "| Time | RH % |\n|---|---|\n| 02:10 | 39 |\n| 03:40 | 37 |\n| 04:05 | 38 |"},
        {"role": "user", "content": "Add a humidity alert when it drops under 40% and install the "
                                    "chart library you need."},
    ],
    RUN_SID: [
        {"role": "user", "content": "Summarise the saved articles into a short digest for this week."},
    ],
}

# Live-run scripts (/v1/runs/{id}/events). The stream then stays open: the run is live
# for as long as the demo bridge runs.
RUN_SCRIPTS = {
    CHAT_SID: [
        {"event": "message.delta", "delta": "I'll add the alert rule first, then install the charting package. "},
        {"event": "tool.started", "tool": "write_file", "preview": "dashboard/alerts.py"},
        {"event": "tool.completed", "tool": "write_file", "duration": 0.4, "error": False},
        {"event": "message.delta", "delta": "The alert is in place. Now the chart library:"},
        {"event": "tool.started", "tool": "terminal", "preview": "pip install plotly==5.24.1"},
        {"event": "approval.request", "approval_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
         "command": "pip install plotly==5.24.1",
         "description": "Install a Python package into the project environment",
         "pattern_key": "pip_install", "choices": ["once", "session", "always", "deny"]},
    ],
    RUN_SID: [
        {"event": "message.delta", "delta": "Reading the saved articles. "},
        {"event": "tool.started", "tool": "read_file", "preview": "notes/reading-list.md"},
        {"event": "tool.completed", "tool": "read_file", "duration": 0.2, "error": False},
        {"event": "tool.started", "tool": "web_extract", "preview": "6 saved links"},
    ],
}

JOBS = [
    {"id": "job_morning01", "name": "Morning brief", "prompt": "Weather, calendar and the top three tasks.",
     "schedule": {"kind": "cron", "expr": "0 7 * * *"}, "schedule_display": "Every day at 07:00",
     "next_run_at": NOW + 2.5 * H, "last_run_at": NOW - 21.5 * H, "last_status": "ok",
     "enabled": True, "state": "scheduled", "deliver": "local"},
    {"id": "job_plants02", "name": "Water the seedlings reminder", "prompt": "Remind me to water the seedlings.",
     "schedule": {"kind": "cron", "expr": "30 18 * * *"}, "schedule_display": "Every day at 18:30",
     "next_run_at": NOW + 6 * H, "last_run_at": NOW - 18 * H, "last_status": "ok",
     "enabled": True, "state": "scheduled", "deliver": "local"},
    {"id": "job_backup03", "name": "Weekly photo backup check", "prompt": "Check last night's backup log.",
     "schedule": {"kind": "cron", "expr": "0 9 * * 1"}, "schedule_display": "Mondays at 09:00",
     "next_run_at": NOW + 100 * H, "last_run_at": NOW - 68 * H, "last_status": "error",
     "last_error": "backup log not found", "enabled": True, "state": "scheduled", "deliver": "local"},
]

ARTIFACTS = {
    "greenhouse-dashboard": ("Greenhouse dashboard", "<p>Temperature, soil moisture and humidity, last 24 h.</p>"),
    "sourdough-timeline": ("Sourdough timeline", "<p>Levain 22:00 · mix 07:00 · bake 10:00.</p>"),
    "board-game-shortlist": ("Board-game shortlist", "<p>Six players, under two hours.</p>"),
}

NOTES = [  # (kind, title, body, data, age_s)
    ("brief", "Morning brief", "Mild and dry, 12°C. Two calendar items; seedlings need water tonight.", {}, 1.5 * H),
    ("run_finished", "Sourdough schedule is ready", "Timeline saved to your Library.",
     {"session_id": "20261215_190344_fade01"}, 3 * H),
    ("job_failed", "Weekly photo backup check failed", "The backup log was not found.", {}, 5 * H),
    ("alert", "Greenhouse humidity low", "Relative humidity dipped to 37% at 03:40.", {}, 9 * H),
]

KANBAN = [  # (title, final lane, question)
    ("Order replacement soil sensor", "blocked", "Which size: 10 cm or 20 cm probe?"),
    ("Draft the board-game night invite", "ready", None),
    ("Compare bike lights", "todo", None),
    ("Prune the tomato plants", "triage", None),
]


# ------------------------------------------------------------------ fake Hermes
def make_upstream():
    import httpx

    runs: dict[str, dict] = {}  # run_id -> {"session": sid, "q": asyncio.Queue}

    class Events(httpx.AsyncByteStream):
        def __init__(self, q: asyncio.Queue):
            self.q = q

        async def __aiter__(self):
            while True:
                ev = await self.q.get()
                if ev is None:
                    return
                yield f"data: {json.dumps(ev)}\n\n".encode()

    def ok(body, status=200):
        return httpx.Response(status, json=body)

    async def handler(request: httpx.Request) -> httpx.Response:
        import re
        if request.headers.get("authorization") != f"Bearer {UPSTREAM_KEY}":
            return ok({"error": {"message": "Invalid API key"}}, 401)
        path, method = request.url.path, request.method
        body = json.loads(request.content) if request.content else None
        prof = re.match(r"/p/([^/]+)/", path)
        if path == "/health" or re.fullmatch(r"/p/[^/]+/health", path):
            resp = ok({"status": "ok", "platform": "hermes-agent", "version": "0.19.0"})
        elif path == "/v1/capabilities":
            resp = ok({"object": "hermes.api_server.capabilities", "features": {"run_approval_binding": True}})
        elif re.fullmatch(r"/p/[^/]+/v1/models", path):
            resp = ok({"object": "list", "data": [{"id": "demo-model-large", "object": "model"},
                                                   {"id": "demo-model-small", "object": "model"}]})
        elif re.fullmatch(r"/p/[^/]+/api/sessions", path) and method == "GET":
            resp = ok({"object": "list", "data": SESSIONS, "has_more": False})
        elif re.fullmatch(r"/p/[^/]+/api/sessions", path) and method == "POST":
            sid = time.strftime("%Y%m%d_%H%M%S_") + "0a0a0a"
            resp = ok({"object": "hermes.session", "session": {"id": sid, "title": None,
                                                                "started_at": time.time()}}, 201)
        elif (m := re.fullmatch(r"/p/[^/]+/api/sessions/([^/]+)/messages", path)):
            sid = m.group(1)
            base = next((s["started_at"] for s in SESSIONS if s["id"] == sid), NOW - H)
            rows = [{"id": i + 1, "timestamp": base + 60 * i, "tool_name": None, **r}
                    for i, r in enumerate(HISTORY.get(sid, [
                        {"role": "user", "content": "(an earlier conversation)"},
                        {"role": "assistant", "content": "Here is what I found."}]))]
            resp = ok({"object": "list", "session_id": sid, "data": rows})
        elif (m := re.fullmatch(r"/p/[^/]+/api/sessions/([^/]+)", path)):
            sid = m.group(1)
            s = next((s for s in SESSIONS if s["id"] == sid), {"id": sid, "started_at": NOW})
            resp = ok({"object": "hermes.session", "session": {**s, **(body or {})}})
        elif re.fullmatch(r"/p/[^/]+/api/jobs", path) and method == "GET":
            resp = ok({"jobs": JOBS})
        elif (m := re.fullmatch(r"/p/[^/]+/api/jobs/([^/]+)", path)):
            job = next((j for j in JOBS if j["id"] == m.group(1)), None)
            resp = ok({"job": job}) if job else ok({"error": "job not found"}, 404)
        elif re.fullmatch(r"/p/[^/]+/v1/runs", path) and method == "POST":
            sid = (body or {}).get("session_id")
            rid = f"run_demo{len(runs) + 1:04d}"
            q: asyncio.Queue = asyncio.Queue()
            for ev in RUN_SCRIPTS.get(sid, [{"event": "message.delta", "delta": "Working on it."}]):
                q.put_nowait({**ev, "run_id": rid, "timestamp": time.time()})
            runs[rid] = {"session": sid, "q": q}
            resp = ok({"run_id": rid, "status": "started"}, 202)
        elif (m := re.fullmatch(r"/p/[^/]+/v1/runs/([^/]+)(/events|/stop|/approval|/steer)?", path)):
            run = runs.get(m.group(1))
            if run is None:
                resp = ok({"error": {"code": "run_not_found"}}, 404)
            elif m.group(2) == "/events":
                resp = httpx.Response(200, headers={"content-type": "text/event-stream"},
                                      stream=Events(run["q"]))
            elif m.group(2) in ("/stop", "/approval", "/steer"):
                rid = m.group(1)
                run["q"].put_nowait({"event": "run.completed", "run_id": rid, "output": "Done.", "usage": {}})
                run["q"].put_nowait(None)
                resp = ok({"run_id": rid, "status": "stopping", "resolved": 1, "steered": True})
            else:
                resp = ok({"run_id": m.group(1), "status": "running"})
        else:
            resp = ok({"error": {"code": "not_found"}}, 404)
        if prof:  # what the profile-confirm patch does
            resp.headers["X-Hermes-Profile"] = prof.group(1)
        return resp

    return httpx.MockTransport(handler)


class NullSender:
    name = "log"

    async def send(self, event_id, kind, user):
        return None


# ------------------------------------------------------------------ seeding
async def seed(app, store, base_url: str, ca: str, workdir: Path) -> dict:
    import httpx

    user = store.get_or_create_user("demo", None)
    async with httpx.AsyncClient(base_url=base_url, verify=ca, timeout=20) as c:
        r = await c.post("/pair", json={"code": store.create_pair_code(user["id"], 600),
                                        "device_name": "Desk tablet"})
        r.raise_for_status()
        hdr = {"Authorization": f"Bearer {r.json()['token']}"}

        # Inbox / Today, through the internal listener's route (as on-box cron jobs do).
        notes = []
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.state.internal_app,
                                                                   client=("127.0.0.1", 50000)),
                                     base_url="http://127.0.0.1") as ic:
            for kind, title, body, data, _ in NOTES:
                rr = await ic.post("/internal/notify", json={"user": "demo", "kind": kind, "title": title,
                                                             "body": body, "data": data})
                rr.raise_for_status()
                notes.append(rr.json().get("event_id"))
        # Backdate them so Today reads like a real morning (bridge DB only).
        try:
            for eid, (*_, age) in zip(notes, NOTES):
                store.conn.execute("UPDATE notifications SET created_at=? WHERE event_id=?", (NOW - age, eid))
        except Exception as exc:  # cosmetic only
            print(f"[demo] backdate skipped: {type(exc).__name__}", file=sys.stderr)

        # Kanban (fake sidecar), through the real routes.
        for title, lane, question in KANBAN:
            rr = await c.post("/kanban/tasks", headers=hdr, json={"title": title, "lane": "todo"})
            if rr.status_code != 201:
                print(f"[demo] kanban create {rr.status_code} {rr.text[:200]}", file=sys.stderr)
                continue
            tid = rr.json().get("task", rr.json()).get("id")
            if lane != "todo":
                mv = {"lane": lane, **({"question": question} if question else {})}
                rm = await c.post(f"/kanban/tasks/{tid}/move", headers=hdr, json=mv)
                if rm.status_code != 200:
                    print(f"[demo] kanban move {rm.status_code} {rm.text[:200]}", file=sys.stderr)

        # Two live runs, started from the "Desk tablet" and left detached (the phone sees them
        # as Running / Needs you, exactly as when another device started them).
        # Card capabilities as an app build sends them, so the bridge builds the approval card.
        from hermes_mobile_bridge.cards.model import ACTIONS
        app_hdr = {**hdr, "X-Hermes-App": f"0.0.0; cards=1; render=html; actions={','.join(sorted(ACTIONS))}"}

        async def start(sid: str, until: str, text: str):
            async with c.stream("POST", f"/sessions/{sid}/messages", headers=app_hdr,
                                json={"message": text}) as s:
                if s.status_code != 200:
                    raise RuntimeError(f"run start {sid}: {s.status_code} {(await s.aread())[:200]!r}")
                async for line in s.aiter_lines():
                    if line.startswith("event: ") and line[7:].strip() == until:
                        break

        await start(CHAT_SID, "approval.request", HISTORY[CHAT_SID][-1]["content"])
        await start(RUN_SID, "tool.started", HISTORY[RUN_SID][-1]["content"])
        await asyncio.sleep(1.5)  # let the relay take in the rest of each script

        code = store.create_pair_code(user["id"], 3600)
        pulse = (await c.get("/pulse", headers=hdr)).json()
    print(f"[demo] pulse counts={pulse.get('counts')} errors={pulse.get('errors')}", file=sys.stderr)
    return {"pair_code": code, "chat_session": CHAT_SID, "running_session": RUN_SID,
            "inbox_event": notes[0] if notes else None, "pulse_counts": pulse.get("counts")}


# ------------------------------------------------------------------ main
def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workdir", required=True)
    ap.add_argument("--port", type=int, default=8743)
    ap.add_argument("--cert", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--ca", required=True, help="CA that signed --cert (for the seeding client)")
    args = ap.parse_args()
    workdir = Path(args.workdir).resolve()
    isolate(workdir)

    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge" / "tests"))
    import uvicorn
    from fake_kanban import FakeNativeKanban  # bridge/tests: the in-process kanban sidecar fake
    from hermes_mobile_bridge.app import create_app
    from hermes_mobile_bridge.config import Settings
    from hermes_mobile_bridge.db import Store

    hh = Path(os.environ["HERMES_HOME"])
    (hh / "config.yaml").write_text("approvals:\n  timeout: 1800\n")
    arts = workdir / "artifacts"
    (arts / "default").mkdir(parents=True, exist_ok=True)
    for i, (slug, (title, body)) in enumerate(ARTIFACTS.items()):
        f = arts / "default" / f"{slug}.html"
        f.write_text(f"<!doctype html><html><head><title>{title}</title></head>"
                     f"<body><h1>{title}</h1>{body}</body></html>")
        t = NOW - (i + 1) * 5 * H
        os.utime(f, (t, t))

    settings = Settings(hermes_api_url="http://hermes.demo", hermes_api_key=UPSTREAM_KEY,
                        db_path=str(workdir / "bridge.db"), multiplex_profiles=True,
                        chat_path="runs", artifacts_dir=str(arts), uploads_dir=str(workdir / "uploads"),
                        hermes_config_path=str(hh / "config.yaml"),
                        config_backup_dir=str(workdir / "config-backups"),
                        cron_poll_s=3600.0, rules_check_s=3600.0)
    store = Store(settings.db_path)
    app = create_app(settings, store=store, upstream_transport=make_upstream(),
                     push_sender=NullSender(), kanban_native=FakeNativeKanban())

    config = uvicorn.Config(app, host="127.0.0.1", port=args.port, ssl_certfile=args.cert,
                            ssl_keyfile=args.key, access_log=False, log_level="warning", lifespan="on",
                            timeout_graceful_shutdown=2)
    server = uvicorn.Server(config)

    async def run():
        task = asyncio.create_task(server.serve())
        while not server.started:
            if task.done():
                task.result()
                return
            await asyncio.sleep(0.1)
        try:
            ready = await seed(app, store, f"https://127.0.0.1:{args.port}", args.ca, workdir)
        except Exception as exc:
            print(f"[demo] seeding failed: {exc!r}", file=sys.stderr)
            server.should_exit = True
            await task
            sys.exit(1)
        tmp = workdir / "ready.json.tmp"
        tmp.write_text(json.dumps(ready))
        tmp.replace(workdir / "ready.json")
        print("[demo] ready", file=sys.stderr)
        await task

    signal.signal(signal.SIGTERM, lambda *_: setattr(server, "should_exit", True))
    asyncio.run(run())


if __name__ == "__main__":
    main()
