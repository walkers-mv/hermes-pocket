"""A8: the 4 patch --checks run in the background, never on the /agent/status request
path. Fake check scripts in tmp_path (gated on a file so a test controls when a check
finishes); fake Hermes only."""

from __future__ import annotations

import asyncio
import time
from dataclasses import replace

import httpx
import pytest

from conftest import auth
from hermes_mobile_bridge import agent as agent_mod
from hermes_mobile_bridge.app import create_app
from test_w3bb import FakeAgent, write_script

pytestmark = pytest.mark.anyio


@pytest.fixture
def gate(tmp_path):
    return tmp_path / "gate"  # the fake checks block until this file exists


@pytest.fixture
def patches_dir(tmp_path, gate):
    d = tmp_path / "patches"
    d.mkdir()
    count = tmp_path / "patch-runs.log"
    for name in ("cancel", "s1", "s4", "s5"):
        write_script(d, name, f'[[ "$1" == --check ]] || exit 9; echo run >> {count}; '
                              f'for i in $(seq 200); do [[ -e {gate} ]] && break; sleep 0.05; done; '
                              f'cat {tmp_path}/verdict-{name} 2>/dev/null || echo applied; '
                              f'exit "$(cat {tmp_path}/rc-{name} 2>/dev/null || echo 0)"')
    return d


def runs(tmp_path) -> int:
    f = tmp_path / "patch-runs.log"
    return len(f.read_text().splitlines()) if f.exists() else 0


@pytest.fixture
def settings(settings, patches_dir, tmp_path):
    return replace(settings, patches_dir=str(patches_dir), repo_dir=str(tmp_path / "no-repo"), cron_poll_s=0,
                   rules_check_s=0, temporary_sweep_s=0)


@pytest.fixture
def app(settings, store, fake, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(FakeAgent(fake)),
                      push_sender=push)


async def test_status_answers_at_once_while_checks_run(client, app, pair_device, gate, tmp_path):
    tok = await pair_device()
    t0 = time.monotonic()
    r = await client.get("/agent/status", headers=auth(tok))
    assert r.status_code == 200 and time.monotonic() - t0 < 1.0
    b = r.json()
    assert b["patches"] is None and "patches" not in b["errors"]  # checking is not an error
    assert b["patch_check"] == {"state": "checking", "checked_at": None, "running": True}
    # still checking: a second GET neither blocks nor starts a second run
    b = (await client.get("/agent/status", headers=auth(tok))).json()
    assert b["patch_check"]["state"] == "checking"
    await asyncio.sleep(0.3)
    assert runs(tmp_path) == 4
    gate.touch()
    await app.state.bridge.patches.wait_idle()
    b = (await client.get("/agent/status", headers=auth(tok))).json()
    assert b["patch_check"]["state"] == "ok" and b["patch_check"]["running"] is False
    assert b["patch_check"]["checked_at"] <= time.time()
    assert [p["name"] for p in b["patches"]] == ["cancel", "s1", "s4", "s5"]
    assert all(p["applied"] for p in b["patches"])


async def test_last_result_is_served_while_a_recheck_runs(client, app, pair_device, gate, tmp_path):
    tok = await pair_device()
    gate.touch()
    await client.get("/agent/status", headers=auth(tok))
    await app.state.bridge.patches.wait_idle()
    first = (await client.get("/agent/status", headers=auth(tok))).json()
    gate.unlink()
    app.state.bridge.patches.start()  # e.g. the 10-min tick
    await asyncio.sleep(0.1)
    t0 = time.monotonic()
    b = (await client.get("/agent/status", headers=auth(tok))).json()
    assert time.monotonic() - t0 < 1.0
    assert b["patches"] == first["patches"] and b["patch_check"]["running"] is True
    assert b["patch_check"]["state"] == "ok" and b["patch_check"]["checked_at"] == first["patch_check"]["checked_at"]
    gate.touch()
    await app.state.bridge.patches.wait_idle()


async def test_single_flight(patches_dir, gate, tmp_path):
    pc = agent_mod.PatchChecker(patches_dir)
    tasks = [asyncio.create_task(pc.run()) for _ in range(5)]
    await asyncio.sleep(0.2)
    assert pc.start() is pc.start()  # same in-flight task
    gate.touch()
    results = await asyncio.gather(*tasks)
    assert runs(tmp_path) == 4 and pc.runs == 1  # one run per script, shared by all callers
    assert all(r == results[0] for r in results)


async def test_a_dropped_caller_does_not_cancel_the_shared_run(patches_dir, gate, tmp_path):
    pc = agent_mod.PatchChecker(patches_dir)
    t = asyncio.create_task(pc.run())
    await asyncio.sleep(0.2)
    t.cancel()
    await asyncio.gather(t, return_exceptions=True)
    assert pc.running
    gate.touch()
    await pc.wait_idle()
    assert pc.snapshot()["state"] == "ok" and len(pc.result) == 4


async def test_periodic(patches_dir, gate, tmp_path):
    gate.touch()
    pc = agent_mod.PatchChecker(patches_dir, interval_s=0.3, initial_delay_s=0.05)
    loop = asyncio.create_task(pc.loop())
    try:
        await asyncio.sleep(0.15)
        assert pc.snapshot()["state"] in ("checking", "ok")
        for _ in range(100):
            if pc.runs >= 3:
                break
            await asyncio.sleep(0.05)
        assert pc.runs >= 3 and runs(tmp_path) == 4 * pc.runs
    finally:
        loop.cancel()
        await asyncio.gather(loop, return_exceptions=True)
        await pc.aclose()


async def test_loop_does_not_repeat_a_first_run_a_request_already_did(patches_dir, gate, tmp_path):
    gate.touch()
    pc = agent_mod.PatchChecker(patches_dir, interval_s=60, initial_delay_s=0.1)
    await pc.run()  # an early /agent/status kicked it off and it finished
    loop = asyncio.create_task(pc.loop())
    await asyncio.sleep(0.4)
    loop.cancel()
    await asyncio.gather(loop, return_exceptions=True)
    assert pc.runs == 1


async def test_lifespan_starts_the_background_checks(settings, store, fake, push, gate, tmp_path):
    gate.touch()
    app = create_app(replace(settings, patch_check_delay_s=0.0, patch_check_s=0.2), store=store,
                     upstream_transport=httpx.MockTransport(FakeAgent(fake)), push_sender=push)
    async with app.router.lifespan_context(app):
        for _ in range(100):
            if app.state.bridge.patches.runs >= 2:
                break
            await asyncio.sleep(0.05)
        assert app.state.bridge.patches.runs >= 2  # start-up run + at least one periodic
    assert not app.state.bridge.patches.running  # shutdown stopped it


async def test_shutdown_kills_a_running_check(patches_dir, tmp_path):
    pc = agent_mod.PatchChecker(patches_dir)  # gate never opens
    pc.start()
    await asyncio.sleep(0.2)
    t0 = time.monotonic()
    await pc.aclose()
    assert time.monotonic() - t0 < 2.0 and not pc.running


async def test_recheck_returns_the_new_result(client, app, pair_device, gate, tmp_path):
    tok = await pair_device()
    gate.touch()
    await client.get("/agent/status", headers=auth(tok))
    await app.state.bridge.patches.wait_idle()
    before = (await client.get("/agent/status", headers=auth(tok))).json()
    (tmp_path / "verdict-s5").write_text("not applied; would apply cleanly\n")
    (tmp_path / "rc-s5").write_text("3\n")
    await asyncio.sleep(0.01)
    r = await client.post("/agent/status/recheck", headers=auth(tok))
    assert r.status_code == 200, r.text
    b = r.json()
    assert {p["name"]: p["applied"] for p in b["patches"]}["s5"] is False
    assert b["patch_check"]["state"] == "ok" and b["patch_check"]["running"] is False
    assert b["patch_check"]["checked_at"] > before["patch_check"]["checked_at"]
    assert b["errors"] == {}
    assert runs(tmp_path) == 8
    after = (await client.get("/agent/status", headers=auth(tok))).json()
    assert after["patches"] == b["patches"]


async def test_recheck_while_running_is_202(client, app, pair_device, gate, tmp_path):
    tok = await pair_device()
    app.state.bridge.patches.start()
    await asyncio.sleep(0.1)
    t0 = time.monotonic()
    r = await client.post("/agent/status/recheck", headers=auth(tok))
    assert r.status_code == 202 and time.monotonic() - t0 < 1.0
    assert r.json()["patch_check"] == {"state": "checking", "checked_at": None, "running": True}
    gate.touch()
    await app.state.bridge.patches.wait_idle()
    assert runs(tmp_path) == 4  # the 202 didn't start a second run


async def test_recheck_error_when_no_scripts(settings, store, fake, push, pair_device, tmp_path):
    app = create_app(replace(settings, patches_dir=str(tmp_path / "none")), store=store,
                     upstream_transport=httpx.MockTransport(FakeAgent(fake)), push_sender=push)
    tok = await pair_device()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        r = await c.post("/agent/status/recheck", headers=auth(tok))
    assert r.status_code == 200
    b = r.json()
    assert b["patches"] is None and b["patch_check"]["state"] == "error" and "patches" in b["errors"]


async def test_recheck_needs_auth(client):
    assert (await client.post("/agent/status/recheck")).status_code == 401
    assert (await client.post("/agent/status/recheck", headers=auth("nope"))).status_code == 401


async def test_timeout_still_applies_in_the_background(tmp_path):
    d = tmp_path / "slow"
    d.mkdir()
    write_script(d, "slow", "sleep 30")
    pc = agent_mod.PatchChecker(d, timeout_s=0.5)
    pc.start()
    await pc.wait_idle()
    assert pc.snapshot()["patches"] == [{"name": "slow", "applied": False, "detail": "check timed out"}]
