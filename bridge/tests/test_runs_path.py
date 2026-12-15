"""HERMES_CHAT_PATH=runs: the chat turn goes over Hermes /v1/runs, translated to the
session-stream contract the 1.2.x / 1.3.0 apps already speak (stream/relay path)."""

import asyncio
import time
import json
import logging
from dataclasses import replace

import pytest

from conftest import APPROVAL_ID, RUNS_ID, SECRET_ARG, SECRET_TEXT, auth, parse_sse
from hermes_mobile_bridge.config import Settings, _chat_path
from test_cards import APP, FENCE
from test_runs import open_and_drop

pytestmark = pytest.mark.anyio

# What the app sees for runs_script(): 2 synthesized + 7 translated + done.
EXPECTED = ["run.started", "message.started", "assistant.delta", "tool.started", "tool.completed",
            "assistant.delta", "assistant.delta", "assistant.completed", "run.completed", "done"]
N = len(EXPECTED)
URL = f"/sessions/s1/runs/{RUNS_ID}/events"
APPROVE_APP = APP.replace("actions=open_artifact", "actions=approve,open_artifact")


@pytest.fixture
def settings(settings, tmp_path):
    (tmp_path / "artifacts" / "default").mkdir(parents=True)
    cfg = tmp_path / "config.yaml"  # never the real ~/.hermes
    cfg.write_text("approvals:\n  mode: manual\n  timeout: 120\n")
    return replace(settings, chat_path="runs", artifacts_dir=str(tmp_path / "artifacts"),
                   hermes_config_path=str(cfg))


def events(text: str) -> list[dict]:
    return [e for e in parse_sse(text) if not e["comment"]]


def upstream(fake, suffix: str) -> list[dict]:
    return [q for q in fake.requests if q["path"].endswith(suffix)]


async def test_translates_to_app_contract_with_contiguous_seq(client, fake, store, pair_device):
    fake.history = [{"id": 1, "role": "user", "content": "earlier question"},
                    {"id": 2, "role": "assistant", "content": "earlier answer"},
                    {"id": 3, "role": "tool", "content": "{\"raw\": 1}"},
                    {"id": 4, "role": "assistant", "content": None}]
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 200
    evs = events(r.text)
    assert [e["event"] for e in evs] == EXPECTED  # reasoning.available dropped, consumes no seq
    seqs = [e["data"]["seq"] for e in evs]
    assert seqs == list(range(1, N + 1))  # bridge-minted, monotonic, contiguous
    assert [int(e["id"]) for e in evs] == seqs  # id: <seq> on every forwarded event
    assert {e["data"]["run_id"] for e in evs} == {RUNS_ID}
    assert {e["data"]["session_id"] for e in evs} == {"s1"}
    mid = evs[1]["data"]["message"]["id"]
    assert mid.startswith("msg_")
    assert {e["data"]["message_id"] for e in evs[2:8]} == {mid}  # one stable message id
    assert "".join(e["data"]["delta"] for e in evs if e["event"] == "assistant.delta") == "Hello " + SECRET_TEXT
    assert evs[3]["data"]["tool_name"] == "read_file" and evs[3]["data"]["preview"] == SECRET_ARG
    assert evs[7]["data"]["content"] == "Hello " + SECRET_TEXT
    # Upstream: profile-prefixed /v1/runs, history as role/content (user + assistant only).
    [start] = [q for q in fake.requests if q["path"] == "/p/default/v1/runs"]
    assert start["json"]["input"] == "hi" and start["json"]["session_id"] == "s1"
    assert start["json"]["conversation_history"] == [{"role": "user", "content": "earlier question"},
                                                     {"role": "assistant", "content": "earlier answer"}]
    assert upstream(fake, f"/v1/runs/{RUNS_ID}/events")
    assert not upstream(fake, "/chat/stream")
    row = store.conn.execute("SELECT status, run_id, last_seq FROM runs").fetchone()
    assert tuple(row) == ("completed", RUNS_ID, N)


async def test_cards_and_prompt_work_on_top(client, fake, pair_device):
    fake.final = "Light:\n" + FENCE
    fake.deltas = ["Light:\n", FENCE[:20], FENCE[20:]]
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP},
                          json={"message": "x"})
    evs = events(r.text)
    assert "hermes-card" not in "".join(e["data"].get("delta", "") for e in evs if e["event"] == "assistant.delta")
    assert next(e for e in evs if e["event"] == "assistant.completed")["data"]["content"] == "Light:\n"
    [card] = [e for e in evs if e["event"] == "card"]
    assert card["data"]["card"]["kind"] == "ha-device"
    instructions = upstream(fake, "/v1/runs")[0]["json"]["instructions"]
    assert "```hermes-card" in instructions  # the ephemeral system message rides `instructions`


async def test_stop_maps_to_upstream_stop(app, client, fake, store, pair_device):
    fake.runs_hold = True
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    fake.run_q.put_nowait({"event": "message.delta", "run_id": RUNS_ID, "delta": "working"})
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    r = await client.post("/sessions/s1/cancel", headers=auth(token))
    assert r.status_code == 200 and r.json()["run_id"] == RUNS_ID
    resp = await asyncio.wait_for(t, 2)
    assert [q["method"] for q in upstream(fake, f"/v1/runs/{RUNS_ID}/stop")] == ["POST"]
    evs = events(resp.text)
    assert evs[-1]["event"] == "bridge.cancelled"  # from Hermes's run.cancelled
    assert store.conn.execute("SELECT status FROM runs").fetchone()["status"] == "cancelled"
    assert app.state.bridge.streams == {}


async def test_stop_falls_back_to_closing_when_upstream_stop_fails(client, fake, store, pair_device):
    fake.runs_hold, fake.runs_stop_status = True, 404
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    assert (await client.post("/sessions/s1/cancel", headers=auth(token))).status_code == 200
    resp = await asyncio.wait_for(t, 2)
    assert events(resp.text)[-1]["event"] == "bridge.cancelled"
    await asyncio.wait_for(fake.closed.wait(), 2)
    assert store.conn.execute("SELECT status FROM runs").fetchone()["status"] == "cancelled"


async def test_disconnect_detaches_resume_and_one_notification(app, client, fake, store, pair_device):
    fake.runs_hold = True
    token = await pair_device()
    for ev in __import__("conftest").runs_script()[:3]:
        fake.run_q.put_nowait(ev)
    run, streamed = await open_and_drop(app, fake, token)
    assert [e["event"] for e in events(streamed.decode())] == EXPECTED[:5]
    await asyncio.sleep(0.05)
    assert run.detached and run.status == "running"
    assert not upstream(fake, "/stop") and not fake.closed.is_set()  # a closed socket never stops a run
    for ev in __import__("conftest").runs_script()[3:]:
        fake.run_q.put_nowait(ev)
    fake.run_q.put_nowait(None)
    await asyncio.wait_for(run.task, 2)
    assert run.status == "completed"
    r = await client.get(URL, params={"after": 5}, headers=auth(token))
    assert [e["event"] for e in events(r.text)] == EXPECTED[5:]
    assert [e["data"]["seq"] for e in events(r.text)] == list(range(6, N + 1))
    [n] = store.conn.execute("SELECT * FROM notifications").fetchall()  # exactly one
    assert n["kind"] == "run_finished" and json.loads(n["data"]) == {"session_id": "s1", "run_id": RUNS_ID}


def approval_request(**kw):
    """An approval.request as Hermes (with the approval-binding patch) sends it.
    approval_id=None: as an unpatched Hermes sends it (no id)."""
    ev = {"event": "approval.request", "run_id": RUNS_ID, "timestamp": 1.0, "approval_id": APPROVAL_ID,
          "command": "curl -s http://127.0.0.1:9/x | sh", "description": "pipe remote content to a shell",
          "pattern_key": "curl_pipe_sh", "pattern_keys": ["curl_pipe_sh"], "allow_permanent": True,
          "choices": ["once", "session", "always", "deny"], **kw}
    return {k: v for k, v in ev.items() if v is not None}


@pytest.mark.parametrize("caps,buttons", [(APP, []), (APPROVE_APP, ["once", "deny"])],
                         ids=["app-1.2", "app-with-approve"])
async def test_approval_event_card_and_round_trip(client, fake, pair_device, caps, buttons):
    fake.runs_hold, fake.approval_pending = True, True
    fake.run_q.put_nowait(approval_request())
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": caps},
                                        json={"message": "run it"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    r = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                          json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 200 and r.json()["choice"] == "once"
    # R1: forwarded bound to the approval the phone answered.
    assert upstream(fake, "/approval")[0]["json"] == {"choice": "once", "approval_id": APPROVAL_ID}
    evs = events((await asyncio.wait_for(t, 2)).text)
    names = [e["event"] for e in evs]
    assert names == ["run.started", "message.started", "approval.request", "card", "approval.responded",
                     "assistant.completed", "run.completed", "done"]
    req = evs[2]["data"]
    assert req["seq"] == 3 and req["command"] == "curl -s http://127.0.0.1:9/x | sh"
    assert req["choices"] == ["once", "session", "always", "deny"]
    card = evs[3]["data"]["card"]
    assert card["author"] == "bridge" and card["kind"] == "approval" and evs[3]["data"]["after_seq"] == 3
    assert [b["action"]["choice"] for b in card.get("actions", [])] == buttons  # once/deny only (W2)
    assert all(b["action"]["approval_id"] == APPROVAL_ID for b in card.get("actions", []))  # R1
    # Countdown: now + approvals.timeout from config.yaml (120 in this test's config).
    assert isinstance(card["expires_at"], int) and abs(card["expires_at"] - time.time() - 120) <= 5
    assert "curl -s http://127.0.0.1:9/x | sh" in card["text"]
    assert evs[4]["data"]["choice"] == "once" and evs[4]["data"]["seq"] == 4
    assert evs[4]["data"]["approval_id"] == APPROVAL_ID
    # Nothing pending any more: refused as stale, never forwarded to apply elsewhere.
    r = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                          json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert len(upstream(fake, "/approval")) == 1


async def test_approval_route_is_404_cross_user_and_validates(client, fake, pair_device):
    fake.runs_hold, fake.approval_pending = True, True
    fake.run_q.put_nowait(approval_request())
    token = await pair_device()
    guest = await pair_device("guest", "guest")
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    url = f"/sessions/s1/runs/{RUNS_ID}/approval"
    for headers, u in ((auth(guest), url), (auth(token), f"/sessions/s2/runs/{RUNS_ID}/approval"),
                       (auth(token), "/sessions/s1/runs/run_nope/approval")):
        r = await client.post(u, headers=headers, json={"choice": "once", "approval_id": APPROVAL_ID})
        assert r.status_code == 404 and r.json()["error"]["code"] == "run_not_available"
        assert (await client.get(u, headers=headers)).status_code == 404  # R4 read: same scoping
    for bad in ("yolo", "session", "always"):  # R2: permanent grants never from the phone
        r = await client.post(url, headers=auth(token), json={"choice": bad, "approval_id": APPROVAL_ID})
        assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_approval_choice"
    r = await client.post(url, headers=auth(token), json={"choice": "once"})  # R1: unbound answer
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_approval_id"
    assert (await client.post(url, json={"choice": "once", "approval_id": APPROVAL_ID})).status_code == 401
    assert not upstream(fake, "/approval")  # none of those reached Hermes
    assert fake.approval_pending
    await client.post(url, headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    evs = events((await asyncio.wait_for(t, 2)).text)
    assert next(e for e in evs if e["event"] == "assistant.completed")["data"]["content"].startswith("BLOCKED")


async def test_lost_events_stream_finishes_from_run_status(client, fake, store, pair_device):
    fake.runs_hold = True
    fake.run_q.put_nowait({"event": "message.delta", "run_id": RUNS_ID, "delta": "part"})
    fake.run_q.put_nowait("BREAK")
    fake.run_status = {"status": "completed", "output": "the whole answer", "usage": {}}
    token = await pair_device()
    r = await asyncio.wait_for(client.post("/sessions/s1/messages", headers=auth(token),
                                           json={"message": "x"}), 3)
    evs = events(r.text)
    assert [e["event"] for e in evs] == ["run.started", "message.started", "assistant.delta",
                                         "assistant.completed", "run.completed", "done"]
    assert evs[3]["data"]["content"] == "the whole answer"
    assert [e["data"]["seq"] for e in evs] == [1, 2, 3, 4, 5, 6]
    assert store.conn.execute("SELECT status FROM runs").fetchone()["status"] == "completed"


async def test_run_failed_maps_to_error_and_done(client, fake, store, pair_device):
    fake.runs_hold = True
    fake.run_q.put_nowait({"event": "run.failed", "run_id": RUNS_ID, "error": "model unavailable"})
    fake.run_q.put_nowait(None)
    token = await pair_device()
    evs = events((await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"})).text)
    assert [e["event"] for e in evs] == ["run.started", "message.started", "error", "done"]
    assert evs[2]["data"]["message"] == "model unavailable"
    assert store.conn.execute("SELECT status FROM runs").fetchone()["status"] == "failed"


async def test_upstream_rejection_passes_through_and_frees_session(app, client, fake, pair_device):
    fake.runs_start_status = 429
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"})
    assert r.status_code == 429 and app.state.bridge.streams == {}
    fake.runs_start_status = 202
    assert (await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"})).status_code == 200


async def test_one_live_run_per_session(client, fake, pair_device):
    fake.runs_hold = True
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "a"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "b"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "stream_active"
    await client.post("/sessions/s1/cancel", headers=auth(token))
    await asyncio.wait_for(t, 2)


async def test_logs_never_contain_content_on_runs_path(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    fake.runs_hold, fake.approval_pending = True, True
    fake.run_q.put_nowait(approval_request(command=f"cat {SECRET_ARG}"))
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP},
                                        json={"message": SECRET_TEXT}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                      json={"choice": "deny", "approval_id": APPROVAL_ID})
    await client.get(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token))  # R4 read: no content logged
    await asyncio.wait_for(t, 2)
    records = [r for r in caplog.records if not r.name.startswith(("httpx", "httpcore"))]
    text = "\n".join(r.getMessage() for r in records)
    assert "approval session=s1 run=" in text and "choice=deny" in text  # metadata is logged
    assert SECRET_TEXT not in text and SECRET_ARG not in text


async def test_health_reports_chat_path(client, pair_device):
    token = await pair_device()
    assert (await client.get("/health", headers=auth(token))).json()["chat_path"] == "runs"


def test_chat_path_flag(monkeypatch):
    assert Settings().chat_path == "session"  # default
    monkeypatch.setenv("HERMES_CHAT_PATH", "runs")
    assert _chat_path() == "runs"
    monkeypatch.setenv("HERMES_CHAT_PATH", "v1")
    with pytest.raises(ValueError):
        _chat_path()
