"""GET /sessions/{id}/runs/{run_id}/events: replay + live follow of a run's stream."""

import asyncio

import pytest

from conftest import auth, default_script, parse_sse

pytestmark = pytest.mark.anyio

RUN = "run_abc"  # FakeHermes' run id
N = len(default_script("s1"))
URL = f"/sessions/s1/runs/{RUN}/events"


def blocks(text: str) -> list[str]:
    return [b for b in text.split("\n\n") if b and not b.startswith(":")]


def ids(text: str) -> list[int]:
    return [int(e["id"]) for e in parse_sse(text) if not e["comment"] and e["id"] is not None]


async def finished_run(client, pair_device, user="alice", profile=None):
    token = await pair_device(user, profile) if profile else await pair_device(user)
    live = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert live.status_code == 200
    return token, live.text


async def test_resume_after_seq_replays_rest_in_order_without_duplicates(client, fake, pair_device):
    token, live = await finished_run(client, pair_device)
    r = await client.get(URL, params={"after": 3}, headers=auth(token))
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert ids(r.text) == list(range(4, N + 1))
    # Byte-identical to what the live stream sent for those events, same `id:` lines.
    assert blocks(r.text) == [b for b in blocks(live) if any(f"id: {i}" in b.split("\n") for i in range(4, N + 1))]


async def test_resume_during_live_run_replays_then_follows(client, fake, pair_device):
    fake.gate, fake.gate_after = asyncio.Event(), 4  # pause after seq 4
    token = await pair_device()
    live_t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)  # let the relay write seq 1..4
    resume_t = asyncio.create_task(client.get(URL, params={"after": 2}, headers=auth(token)))
    await asyncio.sleep(0.05)
    assert not resume_t.done()  # replayed 3..4, now waiting for live events
    fake.gate.set()
    live, resumed = await asyncio.wait_for(asyncio.gather(live_t, resume_t), 2)
    got = ids(resumed.text)
    assert got == list(range(3, N + 1))  # strictly increasing, nothing missed
    assert all(a < b for a, b in zip(got, got[1:]))
    assert ids(live.text) == list(range(1, N + 1))  # the original stream was unaffected
    assert parse_sse(resumed.text)[-1]["event"] == "done"


async def test_resume_by_other_profile_or_session_is_404(client, fake, pair_device):
    token, _ = await finished_run(client, pair_device)
    guest = await pair_device("guest", "guest")
    unknown = await client.get("/sessions/s1/runs/run_nope/events", headers=auth(token))
    assert unknown.status_code == 404 and unknown.json()["error"]["code"] == "run_not_available"
    for headers, url in ((auth(guest), URL), (auth(token), f"/sessions/s2/runs/{RUN}/events")):
        r = await client.get(url, headers=headers)
        assert r.status_code == 404 and r.json() == unknown.json()  # no hint that it exists
    assert (await client.get(URL)).status_code == 401


async def test_resume_older_than_buffer_is_409(app, client, fake, pair_device, monkeypatch):
    monkeypatch.setattr(app.state.bridge.limits, "max_events", 4)
    token, _ = await finished_run(client, pair_device)
    r = await client.get(URL, params={"after": 1}, headers=auth(token))
    assert r.status_code == 409
    err = r.json()["error"]
    assert err["code"] == "run_events_trimmed" and err["oldest_resumable_after"] == N - 4
    ok = await client.get(URL, params={"after": N - 4}, headers=auth(token))
    assert ok.status_code == 200 and ids(ok.text) == list(range(N - 3, N + 1))


async def test_resume_finished_run_replays_and_closes(client, fake, store, pair_device):
    token, live = await finished_run(client, pair_device)
    r = await asyncio.wait_for(client.get(URL, headers=auth(token)), 2)  # after defaults to 0
    assert r.status_code == 200 and blocks(r.text) == blocks(live)
    assert parse_sse(r.text)[-1]["event"] == "done"
    # Last-Event-ID works; the query param wins when both are sent.
    h = await client.get(URL, headers={**auth(token), "Last-Event-ID": str(N - 2)})
    assert ids(h.text) == [N - 1, N]
    both = await client.get(URL, params={"after": N - 1}, headers={**auth(token), "Last-Event-ID": "1"})
    assert ids(both.text) == [N]
    assert (await client.get(URL, params={"after": "x"}, headers=auth(token))).status_code == 400
    # Resuming never starts a turn or takes the session's stream slot.
    assert sum(1 for q in fake.requests if q["path"].endswith("/chat/stream")) == 1
    assert store.conn.execute("SELECT COUNT(*) FROM runs").fetchone()[0] == 1


async def test_resume_of_pruned_run_is_404(app, client, fake, pair_device, monkeypatch):
    token, _ = await finished_run(client, pair_device)
    monkeypatch.setattr(app.state.bridge.limits, "retain_s", 0.0)
    await asyncio.sleep(0.01)
    r = await client.get(URL, headers=auth(token))
    assert r.status_code == 404 and r.json()["error"]["code"] == "run_not_available"
    assert len(app.state.bridge.runs) == 0


async def test_resume_of_cancelled_run_ends_with_bridge_cancelled(client, fake, pair_device):
    fake.hang = True
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await client.post("/sessions/s1/cancel", headers=auth(token))
    await asyncio.wait_for(t, 2)
    r = await client.get(URL, params={"after": 5}, headers=auth(token))  # last seq it saw
    # The terminal bridge event has no id, so it's re-sent to anyone caught up.
    assert [e["event"] for e in parse_sse(r.text) if not e["comment"]] == ["bridge.cancelled"]
