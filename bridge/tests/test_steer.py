"""STEER: POST /sessions/{id}/steer -> Hermes POST /v1/runs/{run_id}/steer (host patch
hermes-0.19.0-steer), plus /health commands.steer. HERMES_CHAT_PATH=runs, fake upstream."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import replace

import httpx
import pytest

from conftest import RUNS_ID, auth, parse_sse, runs_script
from hermes_mobile_bridge import commands
from hermes_mobile_bridge.app import create_app
from test_runs_path import EXPECTED, N

pytestmark = pytest.mark.anyio

STEER_TEXT = "ZEBRA-STEER-ORANGE-7781 actually use the staging db"
URL = "/sessions/s1/steer"


@pytest.fixture
def settings(settings):
    return replace(settings, chat_path="runs")


@pytest.fixture
def fake(fake):
    fake.caps_features = {"session_resources": True, "run_steer": True}
    return fake


def events(text: str) -> list[dict]:
    return [e for e in parse_sse(text) if not e["comment"]]


def calls(fake, suffix: str) -> list[dict]:
    return [q for q in fake.requests if q["path"].endswith(suffix)]


async def live_run(client, fake, token) -> asyncio.Task:
    """A runs-path turn held mid-run (the test feeds fake.run_q)."""
    fake.runs_hold = True
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    return t


async def finish(fake, t) -> list[dict]:
    for ev in runs_script():
        fake.run_q.put_nowait(ev)
    fake.run_q.put_nowait(None)
    return events((await asyncio.wait_for(t, 2)).text)


async def test_unpaired_is_401_and_nothing_reaches_hermes(client, fake):
    for headers in ({}, {"Authorization": "Bearer nope"}):
        r = await client.post(URL, headers=headers, json={"text": STEER_TEXT})
        assert r.status_code == 401
    assert not calls(fake, "/steer")


async def test_steer_200_forwards_once_and_leaves_relay_and_history_alone(client, fake, store, pair_device):
    fake.persist_user = True  # the turn's user message lands in Hermes history on accept
    token = await pair_device()
    t = await live_run(client, fake, token)
    before = (await client.get("/sessions/s1/messages", headers=auth(token))).json()["data"]
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == 200
    assert r.json() == {"steered": True, "session_id": "s1", "run_id": RUNS_ID}
    assert fake.steers == [(RUNS_ID, STEER_TEXT)]  # exactly one, the right run id
    [up] = calls(fake, "/steer")
    assert up["path"] == f"/p/default/v1/runs/{RUNS_ID}/steer" and up["json"] == {"text": STEER_TEXT}
    assert up["auth"] == "Bearer test-upstream-key-0123456789"  # the env key, not the device token
    # The relay is untouched: same events, contiguous seq, nothing synthesized for the steer.
    evs = await finish(fake, t)
    assert [e["event"] for e in evs] == EXPECTED
    assert [e["data"]["seq"] for e in evs] == list(range(1, N + 1))
    assert STEER_TEXT not in str([e["data"] for e in evs])
    assert tuple(store.conn.execute("SELECT status, last_seq FROM runs").fetchone()) == ("completed", N)
    # No user message, no new turn: history is what the turn itself wrote.
    after = (await client.get("/sessions/s1/messages", headers=auth(token))).json()["data"]
    assert after == before and [m["role"] for m in after] == ["user"]
    assert fake.runs_started == 1 and len(calls(fake, "/v1/runs")) == 1


async def test_blank_text_is_400(client, fake, pair_device):
    token = await pair_device()
    for body in ({"text": ""}, {"text": "  \n"}, {}, {"text": 3}, None):
        r = await client.post(URL, headers=auth(token), json=body)
        assert r.status_code == 400 and r.json()["error"]["code"] == "empty_steer_text", body
    assert not calls(fake, "/steer")


async def test_no_active_run_is_409(client, fake, pair_device):
    token = await pair_device()
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == 409 and r.json()["error"]["code"] == "no_active_run"
    # Another user's live run is not this user's run.
    t = await live_run(client, fake, token)
    guest = await pair_device("guest2")
    r = await client.post(URL, headers=auth(guest), json={"text": STEER_TEXT})
    assert r.status_code == 409 and r.json()["error"]["code"] == "no_active_run"
    assert not calls(fake, "/steer")
    await finish(fake, t)
    # Finished: nothing to steer any more.
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == 409 and r.json()["error"]["code"] == "no_active_run"
    assert not calls(fake, "/steer")


async def test_run_not_started_is_409(client, fake, pair_device):
    fake.runs_hold = True
    fake.start_gate = asyncio.Event()  # Hermes hasn't answered POST /v1/runs yet: no run id
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"}))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == 409 and r.json()["error"]["code"] == "run_not_started"
    assert not calls(fake, "/steer")
    fake.start_gate.set()
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await finish(fake, t)


@pytest.mark.parametrize("status,want_status,want_code", [
    (404, 409, "no_active_run"),        # Hermes: run_not_found
    (409, 409, "run_not_steerable"),    # passed through with Hermes's code
    (500, 502, "upstream_error"),
    (503, 502, "upstream_error"),
])
async def test_upstream_errors_map(client, fake, pair_device, status, want_status, want_code):
    fake.steer_status = status
    token = await pair_device()
    t = await live_run(client, fake, token)
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == want_status and r.json()["error"]["code"] == want_code
    evs = await finish(fake, t)  # a failed steer doesn't disturb the run either
    assert [e["event"] for e in evs] == EXPECTED


async def test_upstream_unreachable_is_502(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token)
    await client.get("/health", headers=auth(token))  # caps cached before Hermes goes away
    fake.down = True
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == 502 and r.json()["error"]["code"] == "upstream_error"
    fake.down = False
    await finish(fake, t)


async def test_steer_text_never_logged(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    t = await live_run(client, fake, token)
    assert (await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})).status_code == 200
    fake.steer_status = 500
    assert (await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})).status_code == 502
    await finish(fake, t)
    assert (await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})).status_code == 409
    assert "steer session=s1" in caplog.text  # metadata is logged...
    assert "ZEBRA-STEER-ORANGE" not in caplog.text  # ...the text never is
    assert "staging db" not in caplog.text


# ------------------------------------------------------------------ /health commands
async def test_health_steer_available_with_run_steer(client, pair_device):
    cmds = (await client.get("/health", headers=auth(await pair_device()))).json()["commands"]
    assert cmds["steer"] == {"available": True, "reason": None}


async def test_health_steer_unavailable_without_patch_and_route_refuses(client, fake, pair_device):
    fake.caps_features = {"session_resources": True}  # unpatched host
    token = await pair_device()
    cmds = (await client.get("/health", headers=auth(token))).json()["commands"]
    assert cmds["steer"] == {"available": False, "reason": "host needs the steer patch (hermes-0.19.0-steer)"}
    t = await live_run(client, fake, token)
    r = await client.post(URL, headers=auth(token), json={"text": STEER_TEXT})
    assert r.status_code == 501 and r.json()["error"]["code"] == "command_unavailable"
    assert r.json()["error"]["command"] == "steer"
    assert not calls(fake, "/steer")
    await finish(fake, t)


async def test_health_steer_unavailable_when_caps_unreadable(client, fake, pair_device):
    fake.caps_features, fake.approval_binding = None, False  # no /v1/capabilities
    cmds = (await client.get("/health", headers=auth(await pair_device()))).json()["commands"]
    assert cmds["steer"]["available"] is False and cmds["steer"]["reason"] == commands.NO_CAPS


async def test_health_steer_unavailable_on_session_path(settings, store, fake, push, pair_device):
    app = create_app(replace(settings, chat_path="session"), store=store,
                     upstream_transport=httpx.MockTransport(fake), push_sender=push)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        token = await pair_device()
        cmds = (await c.get("/health", headers=auth(token))).json()["commands"]
        assert cmds["steer"] == {"available": False, "reason": commands.STEER_SESSION_PATH}
        r = await c.post(URL, headers=auth(token), json={"text": STEER_TEXT})
        assert r.status_code == 501
    assert not calls(fake, "/steer")


def test_command_map_steer_unit():
    on = {"features": {"run_steer": True}}
    assert commands.command_map(on, chat_path="runs")["steer"]["available"] is True
    assert commands.command_map(on, chat_path="session")["steer"]["reason"] == commands.STEER_SESSION_PATH
    assert commands.command_map({"features": {"run_steer": "yes"}}, chat_path="runs")["steer"]["reason"] \
        == commands.NO_STEER
    assert commands.command_map(None, chat_path="runs")["steer"]["reason"] == commands.NO_CAPS


# ------------------------------------------------------------ DR-5: size and count
async def test_steer_text_over_8_kib_is_413_and_never_forwarded(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token)
    for text in ("x" * 8193, "é" * 4097):  # chars or UTF-8 bytes over the cap
        r = await client.post(URL, headers=auth(token), json={"text": text})
        assert r.status_code == 413 and r.json()["error"]["code"] == "steer_too_long"
    assert not calls(fake, "/steer")
    r = await client.post(URL, headers=auth(token), json={"text": "y" * 8192})
    assert r.status_code == 200
    await finish(fake, t)


async def test_steers_per_run_are_capped(client, fake, pair_device):
    from hermes_mobile_bridge.routes.chat import STEERS_PER_RUN
    token = await pair_device()
    t = await live_run(client, fake, token)
    for _ in range(STEERS_PER_RUN):
        assert (await client.post(URL, headers=auth(token), json={"text": "go"})).status_code == 200
    r = await client.post(URL, headers=auth(token), json={"text": "go"})
    assert r.status_code == 429 and r.json()["error"]["code"] == "too_many_steers"
    assert len(fake.steers) == STEERS_PER_RUN
    await finish(fake, t)
