"""W1-B jobs: proxy to Hermes /api/jobs, runs from cron sessions, schedule preview,
per-user app_delivery. Fake Hermes only (fake_w1.py)."""

from __future__ import annotations

import pytest

from conftest import auth
from fake_w1 import app, cron_session, job, w1  # noqa: F401 - fixtures

pytestmark = pytest.mark.anyio

J1, J2 = "aaaaaaaaaaa1", "bbbbbbbbbbb2"


@pytest.fixture
def jobs(w1):
    w1.jobs["default"] = {J1: job(J1), J2: job(J2, "Paused one", enabled=False, state="paused")}
    w1.sessions["default"] = [
        cron_session(J1, "20261126_080000", started=100.0, ended=110.0),
        cron_session(J1, "20261127_080000", started=200.0, ended=230.0),
        cron_session(J2, "20261127_090000", started=300.0, ended=310.0),
        {"id": "api_1", "source": "api_server", "title": None, "started_at": 50.0, "last_active": 400.0},
    ]
    return w1


ROUTES = [("GET", "/jobs"), ("POST", "/jobs"), ("GET", f"/jobs/{J1}"), ("PATCH", f"/jobs/{J1}"),
          ("DELETE", f"/jobs/{J1}"), ("POST", f"/jobs/{J1}/pause"), ("POST", f"/jobs/{J1}/resume"),
          ("POST", f"/jobs/{J1}/run"), ("GET", f"/jobs/{J1}/runs"), ("POST", "/jobs/schedule-preview"),
          ("PUT", f"/jobs/{J1}/app-delivery")]


@pytest.mark.parametrize("method,path", ROUTES)
async def test_every_jobs_route_needs_a_device_token(client, jobs, method, path):
    r = await client.request(method, path, json={})
    assert r.status_code == 401
    assert not jobs.calls(method, "/api/jobs")


async def test_list_includes_paused_and_app_delivery(client, jobs, pair_device):
    token = await pair_device()
    r = await client.get("/jobs", headers=auth(token))
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"jobs"}
    # The paused (disabled) job is listed, flagged paused, with its Hermes fields.
    assert {j["id"]: (j["app_delivery"], j["paused"], j["enabled"], j["state"]) for j in body["jobs"]} == {
        J1: ("off", False, True, "scheduled"), J2: ("off", True, False, "paused")}
    call = jobs.calls("GET", "/api/jobs$")[0]
    assert call["path"] == "/p/default/api/jobs" and call["query"] == {"include_disabled": "true"}
    # Hermes fields pass through untouched.
    assert body["jobs"][0]["schedule_display"] == "0 8 * * *" and "last_status" in body["jobs"][0]
    # Always asked for, whatever the app sends.
    await client.get("/jobs?include_disabled=false", headers=auth(token))
    assert jobs.calls("GET", "/api/jobs$")[-1]["query"] == {"include_disabled": "true"}


async def test_create_forwards_only_contract_fields(client, jobs, pair_device):
    token = await pair_device()
    r = await client.post("/jobs", headers=auth(token), json={
        "name": "Nightly", "schedule": "0 2 * * *", "prompt": "do it", "skills": ["pdf"],
        "deliver": "local", "origin": {"evil": 1}, "script": "rm -rf /", "workdir": "/"})
    assert r.status_code == 200, r.text
    assert r.json()["job"]["name"] == "Nightly" and r.json()["job"]["app_delivery"] == "off"
    [call] = jobs.calls("POST", "/api/jobs$")
    assert call["json"] == {"name": "Nightly", "schedule": "0 2 * * *", "prompt": "do it",
                            "skills": ["pdf"], "deliver": "local"}


@pytest.mark.parametrize("body", [{}, {"name": "", "schedule": "x", "prompt": ""},
                                  {"name": "a", "schedule": "0 8 * * *"},
                                  {"name": "a", "schedule": "0 8 * * *", "prompt": "", "skills": "pdf"}])
async def test_create_validates_locally(client, jobs, pair_device, body):
    token = await pair_device()
    r = await client.post("/jobs", headers=auth(token), json=body)
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_request"
    assert not jobs.calls("POST", "/api/jobs$")


async def test_hermes_errors_get_the_bridge_shape(client, jobs, pair_device):
    token = await pair_device()
    r = await client.get("/jobs/cccccccccccc", headers=auth(token))
    assert r.status_code == 404 and r.json()["error"] == {"code": "job_not_found", "message": "Job not found"}
    r = await client.get("/jobs/NOT-A-JOB", headers=auth(token))
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_job_id"
    assert not jobs.calls("GET", "NOT-A-JOB")
    jobs.jobs_down = True
    r = await client.get("/jobs", headers=auth(token))
    assert r.status_code == 500 and r.json()["error"]["code"] == "upstream_error"
    jobs.base.down = True
    r = await client.get("/jobs", headers=auth(token))
    assert r.status_code == 502 and r.json()["error"]["code"] == "upstream_unreachable"


async def test_get_patch_pause_resume_run_delete(client, jobs, pair_device, store):
    token = await pair_device()
    h = auth(token)
    assert (await client.get(f"/jobs/{J1}", headers=h)).json()["job"]["id"] == J1
    r = await client.patch(f"/jobs/{J1}", headers=h, json={"name": "Renamed", "origin": "x", "script": "y"})
    assert r.status_code == 200 and r.json()["job"]["name"] == "Renamed"
    assert jobs.calls("PATCH", f"/api/jobs/{J1}$")[0]["json"] == {"name": "Renamed"}
    assert (await client.patch(f"/jobs/{J1}", headers=h, json={"origin": "x"})).status_code == 400
    paused = (await client.post(f"/jobs/{J1}/pause", headers=h)).json()["job"]
    assert paused["state"] == "paused" and paused["paused"] is True
    assert (await client.get("/jobs", headers=h)).json()["jobs"][0]["paused"] is True  # still listed
    resumed = (await client.post(f"/jobs/{J1}/resume", headers=h)).json()["job"]
    assert resumed["state"] == "scheduled" and resumed["paused"] is False
    assert (await client.post(f"/jobs/{J1}/run", headers=h)).status_code == 200
    assert [c["path"] for c in jobs.calls("POST", f"/api/jobs/{J1}/")] == [
        f"/p/default/api/jobs/{J1}/pause", f"/p/default/api/jobs/{J1}/resume", f"/p/default/api/jobs/{J1}/run"]
    await client.put(f"/jobs/{J1}/app-delivery", headers=h, json={"mode": "brief"})
    r = await client.delete(f"/jobs/{J1}", headers=h)
    assert r.status_code == 200 and r.json() == {"deleted": True, "job_id": J1}
    assert store.job_subscribers("default", J1) == []  # delivery choices go with the job
    assert (await client.get(f"/jobs/{J1}", headers=h)).status_code == 404


async def test_runs_come_from_cron_sessions(client, jobs, pair_device):
    token = await pair_device()
    r = await client.get(f"/jobs/{J1}/runs", headers=auth(token))
    assert r.status_code == 200
    assert r.json()["runs"] == [
        {"session_id": f"cron_{J1}_20261127_080000", "started_at": 200.0, "ended_at": 230.0,
         "end_reason": "cron_complete", "title": "Morning brief · 20261127_080000"},
        {"session_id": f"cron_{J1}_20261126_080000", "started_at": 100.0, "ended_at": 110.0,
         "end_reason": "cron_complete", "title": "Morning brief · 20261126_080000"}]
    assert jobs.calls("GET", "/api/sessions$")[0]["query"]["source"] == "cron"
    r = await client.get(f"/jobs/{J1}/runs?limit=1", headers=auth(token))
    assert [x["session_id"] for x in r.json()["runs"]] == [f"cron_{J1}_20261127_080000"]
    assert (await client.get("/jobs/cccccccccccc/runs", headers=auth(token))).status_code == 404
    assert (await client.get(f"/jobs/{J1}/runs?limit=x", headers=auth(token))).status_code == 400


async def test_runs_page_through_hermes_sessions(client, jobs, pair_device):
    # 250 newer runs of another job push J1's two runs past Hermes's first 200-row page.
    jobs.sessions["default"] += [cron_session(J2, f"x{i:04d}", started=1000.0 + i, ended=1000.5 + i)
                                 for i in range(250)]
    token = await pair_device()
    r = await client.get(f"/jobs/{J1}/runs", headers=auth(token))
    assert len(r.json()["runs"]) == 2
    assert [c["query"]["offset"] for c in jobs.calls("GET", "/api/sessions$")] == ["0", "200"]


async def test_app_delivery_is_per_user_and_validated(client, jobs, pair_device):
    alice, bob = await pair_device("alice"), await pair_device("bob")
    r = await client.put(f"/jobs/{J1}/app-delivery", headers=auth(alice), json={"mode": "alert"})
    assert r.status_code == 200 and r.json() == {"job_id": J1, "mode": "alert", "app_delivery": "alert"}
    async def by(tok):
        return {j["id"]: j["app_delivery"] for j in (await client.get("/jobs", headers=auth(tok))).json()["jobs"]}
    assert await by(alice) == {J1: "alert", J2: "off"} and await by(bob) == {J1: "off", J2: "off"}
    assert (await client.get(f"/jobs/{J1}", headers=auth(alice))).json()["job"]["app_delivery"] == "alert"
    for bad in ({}, {"mode": "loud"}, {"mode": None}):
        assert (await client.put(f"/jobs/{J1}/app-delivery", headers=auth(alice), json=bad)).status_code == 400
    r = await client.put("/jobs/cccccccccccc/app-delivery", headers=auth(alice), json={"mode": "brief"})
    assert r.status_code == 404
    r = await client.put(f"/jobs/{J1}/app-delivery", headers=auth(alice), json={"mode": "off"})
    assert r.json()["app_delivery"] == "off"


async def test_jobs_are_profile_scoped(client, jobs, pair_device):
    guest = await pair_device("guest", "guest")
    r = await client.get(f"/jobs/{J1}", headers=auth(guest))
    assert r.status_code == 404  # the default profile's job doesn't exist for guest
    assert (await client.get("/jobs", headers=auth(guest))).json()["jobs"] == []
    assert (await client.put(f"/jobs/{J1}/app-delivery", headers=auth(guest), json={"mode": "brief"})
            ).status_code == 404
    assert (await client.get(f"/jobs/{J1}/runs", headers=auth(guest))).status_code == 404
    guest_paths = [c["path"] for c in jobs.base.requests if "/api/" in c["path"]]
    assert guest_paths and all(p.startswith("/p/guest/") for p in guest_paths)


async def test_schedule_preview_route(client, jobs, pair_device, app):
    app.state.bridge.clock = lambda: 1_800_000_000.0  # fixed wall clock
    token = await pair_device()
    r = await client.post("/jobs/schedule-preview", headers=auth(token), json={"schedule": "every 2h"})
    body = r.json()
    assert r.status_code == 200 and body["valid"] and body["human"] == "Every 2 hours"
    assert len(body["next_runs"]) == 5
    r = await client.post("/jobs/schedule-preview", headers=auth(token), json={"schedule": "tomorrow at 9"})
    assert r.json()["valid"] is False and r.json()["reason"] and r.json()["next_runs"] == []
    assert (await client.post("/jobs/schedule-preview", headers=auth(token), json={})).status_code == 400
    assert not jobs.calls("POST", "/api/jobs")  # preview never touches Hermes
