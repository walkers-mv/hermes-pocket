"""R6 (retention): a temporary chat leaves nothing behind once it is closed or expires.

After close: no run buffer can be resumed, no rendered card URL answers, no bridge
route returns anything of it, and no row in the bridge DB names it or holds its text.
"Temporary" is a session-level property, honored for every user of the profile.
Fake Hermes only."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from dataclasses import replace

import pytest

from conftest import RUNS_ID, SECRET_TEXT, auth, parse_sse
from test_cards import APP, FENCE
from test_w2b import drain
from test_w3b import app, backups, bridge, clock, config_file, hermes, make_temp  # noqa: F401 (fixtures)
from hermes_mobile_bridge.db import Store
from hermes_mobile_bridge.runs import Run, RunLimits, RunRegistry

pytestmark = pytest.mark.anyio


@pytest.fixture
def settings(settings, config_file, backups, tmp_path):  # noqa: F811
    """test_w3b's settings (runs path, uploads) plus an artifacts dir for card URLs."""
    (tmp_path / "artifacts" / "default").mkdir(parents=True)
    return replace(settings, chat_path="runs", hermes_config_path=str(config_file),
                   config_backup_dir=str(backups), uploads_dir=str(tmp_path / "uploads"),
                   artifacts_dir=str(tmp_path / "artifacts"))


def db_text(store: Store) -> str:
    """Every row of every bridge table, as one string (for "is it anywhere?" checks)."""
    tables = [r["name"] for r in store.conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    out = []
    for t in tables:
        for row in store.conn.execute(f"SELECT * FROM {t}"):
            out.append(f"{t}: {json.dumps([row[k] for k in row.keys()], default=str)}")
    return "\n".join(out)


async def temp_turn(client, fake, token, sid, turn_id="turn_retention_01"):
    """One completed turn in `sid` that leaves a card and the secret text in the run buffer."""
    fake.final = "Kitchen " + SECRET_TEXT + "\n" + FENCE
    fake.deltas = [fake.final]
    r = await client.post(f"/sessions/{sid}/messages", headers={**auth(token), "X-Hermes-App": APP},
                          json={"message": "kitchen " + SECRET_TEXT, "turn_id": turn_id})
    assert r.status_code == 200, r.text
    drain(fake)
    events = [e for e in parse_sse(r.text) if not e["comment"]]
    cards = [e["data"]["card"] for e in events if e["event"] == "card"]
    assert cards and cards[0]["render"]["url"].startswith("/c/")
    return cards[0]


async def test_close_leaves_nothing_reachable_or_stored(client, bridge, hermes, fake, store, pair_device):  # noqa: F811
    token = await pair_device()
    p = store.authenticate(token)
    sid = (await make_temp(client, token))["session"]["id"]
    card = await temp_turn(client, fake, token, sid)
    url = card["render"]["url"]
    # Everything that could leak afterwards, present beforehand (so the test can fail).
    resume = await client.get(f"/sessions/{sid}/runs/{RUNS_ID}/events", headers=auth(token))
    assert resume.status_code == 200 and SECRET_TEXT in resume.text
    assert (await client.get(url)).status_code == 200
    store.add_notification(user_id=p.user_id, profile="default", kind="run_finished", title="t",
                           body="b", data={"session_id": sid})  # e.g. one written by an older bridge
    store.toggle_reaction(p, sid, 1, "up")
    await client.put(f"/sessions/{sid}/pin", headers=auth(token))
    run = bridge.runs.get(user_id=p.user_id, profile="default", session_id=sid, run_id=RUNS_ID)
    assert run is not None and run.done and run.entries
    text = db_text(store)
    assert sid in text and card["id"] in text

    r = await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert r.status_code == 204

    # Bridge routes: nothing of it answers any more.
    gone = await client.get(f"/sessions/{sid}/runs/{RUNS_ID}/events", headers=auth(token))
    assert gone.status_code == 404 and gone.json()["error"]["code"] == "run_not_available"
    assert (await client.get(url)).status_code == 404
    assert (await client.get("/runs?active=1", headers=auth(token))).json()["data"] == []
    notes = await client.get("/notifications", headers=auth(token))
    assert notes.status_code == 200 and sid not in notes.text
    lib = await client.get("/library", headers=auth(token))
    assert sid not in lib.text and SECRET_TEXT not in lib.text
    # A repeated send of the same turn_id can't re-attach to the old run either.
    assert bridge.runs.latest(user_id=p.user_id, profile="default", session_id=sid) is None
    # The in-memory buffer itself is emptied, not just unindexed.
    assert not run.entries and run.size == 0 and run.purged
    # The bridge DB: no row names the chat, holds its text, or its card.
    text = db_text(store)
    assert sid not in text and SECRET_TEXT not in text and card["id"] not in text


async def test_ttl_expiry_evicts_run_buffers_and_cards_too(app, client, bridge, fake, store, pair_device, clock):  # noqa: F811
    token = await pair_device()
    sid = (await make_temp(client, token, ttl_hours=1))["session"]["id"]
    card = await temp_turn(client, fake, token, sid)
    clock[0] += 3601
    async with app.router.lifespan_context(app):
        for _ in range(100):
            if store.get_temporary("default", sid) is None:
                break
            await asyncio.sleep(0.01)
    assert store.get_temporary("default", sid) is None
    assert (await client.get(f"/sessions/{sid}/runs/{RUNS_ID}/events", headers=auth(token))).status_code == 404
    assert (await client.get(card["render"]["url"])).status_code == 404
    text = db_text(store)
    assert sid not in text and SECRET_TEXT not in text


async def test_deleting_a_chat_evicts_its_buffers_and_cards(client, bridge, hermes, fake, store, pair_device):  # noqa: F811
    """DELETE /sessions/{id} (any chat, temporary or not) cleans up the same way."""
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    card = await temp_turn(client, fake, token, sid)
    r = await client.delete(f"/sessions/{sid}", headers=auth(token))
    assert r.status_code == 200
    assert (await client.get(f"/sessions/{sid}/runs/{RUNS_ID}/events", headers=auth(token))).status_code == 404
    assert (await client.get(card["render"]["url"])).status_code == 404
    text = db_text(store)
    assert sid not in text and SECRET_TEXT not in text


async def test_purge_is_profile_scoped(client, bridge, hermes, fake, store, pair_device):  # noqa: F811
    """Another chat's buffer, card and rows are untouched by a close."""
    token = await pair_device()
    keep = await temp_turn(client, fake, token, "s1", turn_id="turn_retention_keep")
    sid = (await make_temp(client, token))["session"]["id"]
    assert (await client.post(f"/sessions/{sid}/close", headers=auth(token))).status_code == 204
    assert (await client.get(keep["render"]["url"])).status_code == 200
    assert (await client.get(f"/sessions/s1/runs/{RUNS_ID}/events", headers=auth(token))).status_code == 200


# ------------------------------------------------- temporary is per session (R6 c)
async def test_temporary_is_honored_for_every_user_of_the_profile(client, hermes, fake, store, pair_device):  # noqa: F811
    alice = await pair_device()
    bob = await pair_device("bob")  # same profile, another user
    out = await make_temp(client, alice)
    sid = out["session"]["id"]
    orig = fake.__class__.__call__

    async def listing(self, request):
        if request.method == "GET" and request.url.path == "/p/default/api/sessions":
            import httpx
            return httpx.Response(200, json={"object": "list", "has_more": False, "data": [{"id": sid}]})
        return await orig(self, request)
    fake.__class__.__call__ = listing
    try:
        data = (await client.get("/sessions", headers=auth(bob))).json()["data"]
    finally:
        fake.__class__.__call__ = orig
    assert data[0]["temporary"] is True and data[0]["expires_at"] == out["expires_at"]
    # bob's turns are narrowed too (no memory / session_search / skills)...
    r = await client.post(f"/sessions/{sid}/messages", headers=auth(bob), json={"message": "hi"})
    assert r.status_code == 200 and fake.last_turn()["json"]["toolsets"] == ["terminal", "web"]
    drain(fake)
    # ...the copying / memory actions are refused for him...
    r = await client.post(f"/sessions/{sid}/compress", headers=auth(bob), json={})
    assert r.status_code == 409 and r.json()["error"]["code"] == "temporary_chat"
    # ...and he can close it, which purges it for everyone (his run buffer included).
    assert (await client.post(f"/sessions/{sid}/close", headers=auth(bob))).status_code == 204
    assert store.get_temporary("default", sid) is None and ("default", sid) not in hermes.sessions
    assert (await client.get(f"/sessions/{sid}/runs/{RUNS_ID}/events", headers=auth(bob))).status_code == 404


async def test_another_profile_cannot_see_or_close_it(client, settings, store, pair_device):  # noqa: F811
    alice = await pair_device()
    sid = (await make_temp(client, alice))["session"]["id"]
    p = store.authenticate(alice)
    other = replace(p, profile="work")
    assert sid not in store.temporary_sessions(other)
    assert store.get_temporary("work", sid) is None


async def test_close_stops_every_users_live_turn(client, bridge, fake, store, pair_device):  # noqa: F811
    alice = await pair_device()
    bob = await pair_device("bob")
    sid = (await make_temp(client, alice))["session"]["id"]
    fake.runs_hold = True
    fake.streaming.clear()
    t = asyncio.create_task(client.post(f"/sessions/{sid}/messages", headers=auth(bob), json={"message": "hi"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    assert (store.authenticate(bob).user_id, sid) in bridge.streams
    r = await client.post(f"/sessions/{sid}/close", headers=auth(alice))  # alice closes bob's turn
    assert r.status_code == 204
    assert (await asyncio.wait_for(t, 5)).status_code == 200
    assert any(q["path"].endswith(f"/v1/runs/{RUNS_ID}/stop") for q in fake.requests)
    assert store.get_temporary("default", sid) is None
    assert bridge.runs.latest(user_id=store.authenticate(bob).user_id, profile="default", session_id=sid) is None


# ---------------------------------------------------------------- units
def _run(session_id="s", user_id=1, run_id="r1") -> Run:
    run = Run(user_id=user_id, profile="default", session_id=session_id, device_id=1, row=1, limits=RunLimits())
    run.run_id = run_id
    return run


async def test_evict_session_purges_buffers_for_all_users_and_blocks_reindex():
    reg = RunRegistry()
    a, b, other = _run(user_id=1, run_id="r1"), _run(user_id=2, run_id="r2"), _run("t", run_id="r3")
    for r in (a, b, other):
        r.append(b"id: 1\ndata: secret\n\n")
        reg.index(r)
    a.finish("completed")
    unindexed = _run(run_id=None)  # a live session-path run that hasn't named its run yet
    unindexed.append(b"data: secret\n\n")
    assert reg.evict_session("default", "s", extra=[unindexed, other]) == 3
    assert len(reg) == 1 and reg.get(user_id=1, profile="default", session_id="t", run_id="r3") is other
    for r in (a, b, unindexed):
        assert r.purged and not r.entries and r.size == 0
        assert r.read(0)[2]  # a reader still following falls behind and stops
    assert other.entries  # another session's buffer is kept
    b.append(b"id: 2\ndata: more\n\n")  # a live run keeps going upstream: nothing is kept
    assert not b.entries
    unindexed.run_id = "r4"
    reg.index(unindexed)
    assert reg.get(user_id=1, profile="default", session_id="s", run_id="r4") is None


def test_forget_session_deletes_cards_turns_runs_and_notifications(store):
    u = store.get_or_create_user("alice", "default")
    store.conn.execute("INSERT INTO devices(user_id, token_hash, name, created_at) VALUES (?,?,?,?)",
                       (u["id"], "h", "pixel", 1.0))
    from hermes_mobile_bridge.db import Principal
    p = Principal(device_id=1, user_id=u["id"], user_name="alice", profile="default")
    store.put_card("default", "c_1", '{"x": 1}', session_id="sA")
    store.put_card("default", "c_2", '{"x": 2}', session_id="sB")
    store.put_card("default", "c_legacy", '{"x": 3}')  # no session id (pre-R6 row)
    store.begin_turn(p, "turn_aaaaaaaa", "sA", "hash")
    store.start_run(p, "sA")
    store.add_notification(user_id=u["id"], profile="default", kind="run_finished", title="t", body="b",
                           data={"session_id": "sA"})
    store.add_notification(user_id=u["id"], profile="default", kind="run_finished", title="t", body="b",
                           data={"session_id": "sB"})
    store.forget_session("default", "sA")
    assert store.get_card("default", "c_1") is None
    assert store.get_card("default", "c_2") is not None
    assert store.get_card("default", "c_legacy") is not None  # never guess-deleted
    assert store.get_turn(p, "turn_aaaaaaaa") is None
    assert store.conn.execute("SELECT COUNT(*) FROM runs WHERE session_id='sA'").fetchone()[0] == 0
    left = [json.loads(r["data"])["session_id"] for r in store.conn.execute("SELECT data FROM notifications")]
    assert left == ["sB"]


def test_put_card_backfills_a_legacy_rows_session(store):
    store.put_card("default", "c_1", '{"x": 1}')
    store.put_card("default", "c_1", '{"x": 1}', session_id="sA")  # its chat's history was re-read
    store.put_card("default", "c_1", '{"x": 1}')  # an untagged write never clears it
    store.forget_session("default", "sA")
    assert store.get_card("default", "c_1") is None


def test_migration_adds_cards_session_id_and_keeps_old_rows(tmp_path):
    path = str(tmp_path / "old.db")
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE cards (id TEXT NOT NULL, profile TEXT NOT NULL, json TEXT NOT NULL, "
                 "created_at REAL NOT NULL, PRIMARY KEY (id, profile))")
    conn.execute("INSERT INTO cards VALUES ('c_old', 'default', '{}', 1.0)")
    conn.commit()
    conn.close()
    s = Store(path)
    try:
        cols = {r["name"] for r in s.conn.execute("PRAGMA table_info(cards)")}
        assert "session_id" in cols
        assert s.get_card("default", "c_old") == "{}"
        s.forget_session("default", "anything")
        assert s.get_card("default", "c_old") == "{}"
    finally:
        s.close()
    Store(path).close()  # idempotent on a second open
