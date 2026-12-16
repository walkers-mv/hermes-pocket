"""R1 / R2 / R4: an approval answer is bound to ONE pending approval, never a permanent
grant, and the Inbox can read what it is approving.

R1: `POST /sessions/{sid}/runs/{rid}/approval` forwards `{"choice", "approval_id"}` only
for an approval_id this run's approval.request carried and that is still pending, and
only when Hermes advertises features.run_approval_binding (patch approval-binding).
Stale, answered, expired, unknown or other-run ids: 409 approval_stale, not forwarded.
Hermes without the patch: 409 approval_binding_unavailable, /health approvals.bound
false, the card has no buttons.
R2: only `once` and `deny`, for everyone (the first user is the admin here).
R4: `GET` the same path returns the pending approvals (id, command, description,
expires_at) from bridge state; the push/notification stays content-free.
"""

from __future__ import annotations

import asyncio
import json
import logging

import pytest

from conftest import APPROVAL_ID, RUNS_ID, SECRET_ARG, auth
from test_runs import open_and_drop
from test_runs_path import APPROVE_APP, approval_request, events, settings, upstream  # noqa: F401

pytestmark = pytest.mark.anyio
URL = f"/sessions/s1/runs/{RUNS_ID}/approval"
OTHER_ID = "fedcba9876543210fedcba9876543210"


async def live_run(client, fake, token, *reqs, app_caps=APPROVE_APP):
    """A turn whose stream is open with `reqs` approval.requests delivered."""
    fake.runs_hold, fake.approval_pending = True, True
    for r in reqs:
        fake.run_q.put_nowait(r)
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": app_caps},
                                        json={"message": "run it"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    return t


def finish(fake):
    fake.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": "ok", "usage": {}})
    fake.run_q.put_nowait(None)


# ------------------------------------------------------------------- R2
@pytest.mark.parametrize("choice", ["session", "always", "approve", "", None, 1])
async def test_only_once_and_deny_even_for_the_admin(client, fake, pair_device, choice):
    token = await pair_device()  # first user = admin
    assert (await client.get("/health", headers=auth(token))).json()["admin"] is True
    t = await live_run(client, fake, token, approval_request())
    r = await client.post(URL, headers=auth(token), json={"choice": choice, "approval_id": APPROVAL_ID})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_approval_choice"
    assert not upstream(fake, "/approval") and fake.approval_pending
    finish(fake)
    await asyncio.wait_for(t, 2)


# ------------------------------------------------------------------- R1
async def test_answer_goes_to_the_approval_the_user_saw_not_the_oldest(client, fake, pair_device):
    # Two approvals pending; the phone answers the NEWER one. Hermes must get that id.
    token = await pair_device()
    fake.pending_approval_id = OTHER_ID
    t = await live_run(client, fake, token,
                       approval_request(command="rm -rf build"),
                       approval_request(approval_id=OTHER_ID, command="git push --force"))
    pending = (await client.get(URL, headers=auth(token))).json()
    assert [(a["approval_id"], a["command"]) for a in pending["data"]] == [
        (APPROVAL_ID, "rm -rf build"), (OTHER_ID, "git push --force")]
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": OTHER_ID})
    assert r.status_code == 200
    assert upstream(fake, "/approval")[-1]["json"] == {"choice": "once", "approval_id": OTHER_ID}
    evs = events((await asyncio.wait_for(t, 2)).text)
    cards = [e["data"]["card"] for e in evs if e["event"] == "card"]
    assert [{b["action"]["approval_id"] for b in c["actions"]} for c in cards] == [{APPROVAL_ID}, {OTHER_ID}]
    responded = next(e for e in evs if e["event"] == "approval.responded")
    assert responded["data"]["approval_id"] == OTHER_ID


async def test_stale_unknown_and_replayed_ids_are_refused_not_forwarded(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request())
    for aid in (OTHER_ID, "x" * 20):  # never seen on this run
        r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": aid})
        assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    for aid in ("short", "has space in it!!", 7, None):  # malformed / missing
        r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": aid})
        assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_approval_id"
    assert not upstream(fake, "/approval") and fake.approval_pending
    r = await client.post(URL, headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 200
    # Replay (double tap, stale UI): consumed, refused before it reaches Hermes.
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert [q["json"]["choice"] for q in upstream(fake, "/approval")] == ["deny"]
    await asyncio.wait_for(t, 2)


async def test_hermes_saying_stale_is_stale_and_forgotten(client, fake, pair_device):
    # The bridge saw the id, but Hermes already let it go (answered on the box, timed out).
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request())
    fake.pending_approval_id = OTHER_ID  # Hermes now waits on something else
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert (await client.get(URL, headers=auth(token))).json()["data"] == []
    assert fake.approval_pending  # nothing else got approved
    finish(fake)
    await asyncio.wait_for(t, 2)


async def test_expired_approval_is_refused_and_not_listed(app, client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request())
    [a] = (await client.get(URL, headers=auth(token))).json()["data"]
    app.state.bridge.clock = lambda: a["expires_at"]  # Hermes denies at its timeout
    assert (await client.get(URL, headers=auth(token))).json()["data"] == []
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert not upstream(fake, "/approval")
    finish(fake)
    await asyncio.wait_for(t, 2)


async def test_answer_after_the_run_ended_is_stale(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request())
    finish(fake)
    await asyncio.wait_for(t, 2)
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert (await client.get(URL, headers=auth(token))).json()["data"] == []
    assert not upstream(fake, "/approval")


# ------------------------------------------------------- R1: fail closed without the patch
async def test_unpatched_hermes_fails_closed(client, fake, pair_device):
    fake.approval_binding = False  # no features.run_approval_binding, FIFO resolve, no ids
    token = await pair_device()
    health = (await client.get("/health", headers=auth(token))).json()
    assert health["approvals"]["bound"] is None  # no /v1/capabilities at all here
    fake.caps_features = {"session_resources": True}  # reachable, but unpatched
    health = (await client.get("/health", headers=auth(token))).json()
    assert health["approvals"]["bound"] is False and "approval-binding" in health["approvals"]["reason"]
    t = await live_run(client, fake, token, approval_request(approval_id=None))
    for body in ({"choice": "once"}, {"choice": "deny", "approval_id": APPROVAL_ID}):
        r = await client.post(URL, headers=auth(token), json=body)
        assert r.status_code == 409 and r.json()["error"]["code"] == "approval_binding_unavailable"
    got = (await client.get(URL, headers=auth(token))).json()
    assert got["bound"] is False and got["data"] == []
    assert not upstream(fake, "/approval") and fake.approval_pending
    finish(fake)
    evs = events((await asyncio.wait_for(t, 2)).text)
    [card] = [e["data"]["card"] for e in evs if e["event"] == "card"]
    assert card["kind"] == "approval" and card.get("actions", []) == []  # nothing to tap


async def test_patched_caps_but_event_without_id_is_still_unanswerable(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request(approval_id=None))
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert not upstream(fake, "/approval")
    finish(fake)
    await asyncio.wait_for(t, 2)


async def test_health_reports_binding(client, pair_device):
    health = (await client.get("/health", headers=auth(await pair_device()))).json()
    assert health["approvals"]["bound"] is True


# ------------------------------------------------------------------- R4
async def test_pending_read_is_scoped_and_bound(client, fake, pair_device):
    token = await pair_device()
    guest = await pair_device("guest", "guest")
    t = await live_run(client, fake, token, approval_request(command="rm -rf build", description="recursive delete"))
    got = (await client.get(URL, headers=auth(token))).json()
    assert got["bound"] is True and got["run_id"] == RUNS_ID
    [a] = got["data"]
    assert a["approval_id"] == APPROVAL_ID and a["command"] == "rm -rf build"
    assert a["description"] == "recursive delete" and isinstance(a["expires_at"], int)
    assert set(a) == {"approval_id", "command", "command_complete", "description", "expires_at", "trigger"}
    assert (await client.get(URL, headers=auth(guest))).status_code == 404
    assert (await client.get(URL)).status_code == 401
    assert (await client.get("/sessions/s1/runs/bad id/approval", headers=auth(token))).status_code in (400, 404)
    await client.post(URL, headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert (await client.get(URL, headers=auth(token))).json()["data"] == []
    await asyncio.wait_for(t, 2)


async def test_detached_notification_is_content_free_and_bound(app, client, fake, store, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    fake.runs_hold, fake.approval_pending = True, True
    await open_and_drop(app, fake, token)
    fake.run_q.put_nowait(approval_request(command=f"cat {SECRET_ARG}"))
    for _ in range(200):
        rows = store.conn.execute("SELECT * FROM notifications WHERE kind='approval'").fetchall()
        if rows:
            break
        await asyncio.sleep(0.01)
    [row] = rows
    data = json.loads(row["data"])
    assert data["approval_id"] == APPROVAL_ID and SECRET_ARG not in json.dumps(dict(row))
    # The Inbox reads the command from the bridge, by that id.
    [a] = (await client.get(URL, headers=auth(token))).json()["data"]
    assert a["approval_id"] == data["approval_id"] and a["command"] == f"cat {SECRET_ARG}"
    r = await client.post(URL, headers=auth(token), json={"choice": "deny", "approval_id": data["approval_id"]})
    assert r.status_code == 200
    run = app.state.bridge.runs.get(user_id=store.get_user("alice")["id"], profile="default",
                                    session_id="s1", run_id=RUNS_ID)
    await asyncio.wait_for(run.task, 2)
    n = (await client.get(f"/notifications/{row['event_id']}", headers=auth(token))).json()
    assert n["state"] == "resolved"
    text = "\n".join(r.getMessage() for r in caplog.records if not r.name.startswith(("httpx", "httpcore")))
    assert SECRET_ARG not in text  # metadata only, never the command


async def test_only_the_answered_notification_is_resolved(store, pair_device):
    await pair_device()
    uid = store.get_user("alice")["id"]
    for aid in (APPROVAL_ID, OTHER_ID):
        store.conn.execute(
            "INSERT INTO notifications(event_id, user_id, profile, kind, title, body, data, created_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (f"evt_{aid[:16]}", uid, "default", "approval", "Approval needed", "",
             json.dumps({"session_id": "s1", "run_id": RUNS_ID, "approval_id": aid}), 1.0))
    assert store.resolve_approvals(uid, RUNS_ID, 2.0, approval_id=OTHER_ID) == 1
    left = store.conn.execute("SELECT json_extract(data, '$.approval_id') a FROM notifications "
                              "WHERE resolved_at IS NULL").fetchall()
    assert [r["a"] for r in left] == [APPROVAL_ID]
