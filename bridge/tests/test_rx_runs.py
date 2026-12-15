"""RX on HERMES_CHAT_PATH=runs: a reaction can never approve anything, up/down start no
/v1/runs, and the digest and reply block ride `instructions`, never `input`."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import pytest

from conftest import APPROVAL_ID, RUNS_ID, auth
from test_runs_path import approval_request

pytestmark = pytest.mark.anyio


@pytest.fixture
def settings(settings):
    return replace(settings, chat_path="runs")


def run_starts(fake) -> list[dict]:
    return [q for q in fake.requests if q["method"] == "POST" and q["path"].endswith("/v1/runs")]


def approvals(fake) -> list[dict]:
    return [q for q in fake.requests if q["path"].endswith("/approval")]


async def wait_for(pred, n=300):
    for _ in range(n):
        if pred():
            return True
        await asyncio.sleep(0.01)
    return False


@pytest.mark.parametrize("reaction", ["up", "down", "yes", "no", "too_long"])
async def test_reaction_never_answers_a_pending_approval(app, client, fake, store, pair_device, reaction):
    token = await pair_device()
    fake.runs_hold, fake.approval_pending = True, True
    fake.run_q.put_nowait(approval_request())
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "do it"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    assert await wait_for(lambda: store.conn.execute("SELECT COUNT(*) FROM approval_history").fetchone()[0])
    before = len(fake.requests)

    r = await client.post("/sessions/s1/reactions", headers=auth(token),
                          json={"message_id": 1, "reaction": reaction})
    assert r.status_code == 200 and r.json()["state"] == "set"
    await asyncio.sleep(0.05)
    assert fake.approval_pending is True  # still waiting for its one real channel
    assert approvals(fake) == []
    assert [q["path"] for q in fake.requests[before:]] == ["/p/default/api/sessions/s1"]  # lookup only
    assert len(run_starts(fake)) == 1  # the turn that asked; no second run
    run = app.state.bridge.streams[(store.get_user("alice")["id"], "s1")]
    assert not run.done

    # The approval card's own route still answers it.
    a = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert a.status_code == 200 and fake.approval_pending is False
    await asyncio.wait_for(t, 2)


async def test_up_down_start_no_run(client, fake, pair_device):
    token = await pair_device()
    for reaction in ("up", "down", "up"):
        await client.post("/sessions/s1/reactions", headers=auth(token), json={"message_id": 3, "reaction": reaction})
    assert run_starts(fake) == [] and fake.runs_started == 0
    assert all(q["method"] == "GET" for q in fake.requests)


async def test_digest_and_reply_ride_instructions_not_input(client, fake, store, pair_device):
    token = await pair_device()
    fake.persist_user = True
    fake.history = [{"id": 1, "role": "assistant", "content": "Shall I deploy?"}]
    await client.post("/sessions/s1/reactions", headers=auth(token), json={"message_id": 1, "reaction": "up"})
    r = await client.post("/sessions/s1/messages", headers=auth(token),
                          json={"message": "Yes", "turn_id": "turn-runs-0001",
                                "reply_to": {"message_id": 1, "snippet": "Shall I deploy?"}})
    assert r.status_code == 200
    [body] = run_starts(fake)
    body = body["json"]
    assert json.dumps(body["input"]) == json.dumps("Yes")
    assert "- 👍 on message 1: \"Shall I deploy?\"" in body["instructions"]
    assert "reply to the earlier assistant message 1. Its opening text" in body["instructions"]
    assert "\nShall I deploy?\n<<<END UNTRUSTED QUOTED MESSAGE " in body["instructions"]
    assert all("[Reply context]" not in (h["content"] or "") for h in body["conversation_history"])
    assert await wait_for(lambda: store.conn.execute(
        "SELECT message_id FROM replies").fetchone()["message_id"] == 2)
    got = (await client.get("/sessions/s1/replies", headers=auth(token))).json()
    assert got == {"items": [{"message_id": 2, "reply_to_id": 1}]}


async def test_rejected_run_leaves_digest_unreported(client, fake, store, pair_device):
    token = await pair_device()
    await client.post("/sessions/s1/reactions", headers=auth(token), json={"message_id": 1, "reaction": "down"})
    fake.runs_start_status = 429
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 429
    assert store.conn.execute("SELECT reported_at FROM reactions").fetchone()["reported_at"] is None
    fake.runs_start_status = 202
    assert (await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})).status_code == 200
    assert store.conn.execute("SELECT reported_at FROM reactions").fetchone()["reported_at"] is not None
