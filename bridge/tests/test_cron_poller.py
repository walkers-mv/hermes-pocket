"""W1-B cron poller: brief/alert per newly ended cron session, job_failed on a
transition to error, deduped, no backfill at first start. Fake Hermes + fake clock;
the poller's tick() is driven directly (no 60 s sleeps)."""

from __future__ import annotations

import json
import logging

import pytest

from conftest import auth
from fake_w1 import app, cron_session, job, w1  # noqa: F401 - fixtures

pytestmark = pytest.mark.anyio

J1, J2 = "aaaaaaaaaaa1", "bbbbbbbbbbb2"
REPLY = "Today: PRIVATE-BRIEF-TEXT " + "x" * 400


@pytest.fixture
def clock(app):
    t = [1_800_000_000.0]
    app.state.bridge.clock = lambda: t[0]
    return t


@pytest.fixture
def poller(app, clock):
    return app.state.bridge.poller


@pytest.fixture
def hermes(w1):
    w1.jobs["default"] = {J1: job(J1, last_status="ok", last_run_at="2026-11-27T08:00:00-08:00"),
                          J2: job(J2, "Backup", last_status="ok", last_run_at="2026-11-27T02:00:00-08:00")}
    w1.sessions["default"] = [cron_session(J1, "20261127_080000", started=100.0, ended=110.0),
                              cron_session(J2, "20261127_020000", started=50.0, ended=60.0)]
    return w1


def notes(store, kind=None):
    rows = store.conn.execute("SELECT kind, title, body, data, user_id FROM notifications ORDER BY id").fetchall()
    return [dict(r, data=json.loads(r["data"])) for r in rows if kind is None or r["kind"] == kind]


async def opt_in(client, token, job_id, mode):
    r = await client.put(f"/jobs/{job_id}/app-delivery", headers=auth(token), json={"mode": mode})
    assert r.status_code == 200


def new_run(w1, job_id, stamp, started, ended=None):
    s = cron_session(job_id, stamp, started=started, ended=ended)
    w1.sessions["default"].append(s)
    w1.messages[s["id"]] = [{"role": "user", "content": "go"}, {"role": "assistant", "content": REPLY}]
    return s


async def test_first_start_backfills_nothing(client, hermes, poller, pair_device, store, push):
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    hermes.jobs["default"][J2]["last_status"] = "error"  # already failing before we started
    out = await poller.tick()
    assert out["default"]["status"] == "initialized"
    out = await poller.tick()  # nothing new since
    assert out["default"] == {"status": "ok", "runs": 0, "failed": 0}
    assert notes(store) == [] and push.calls == []


async def test_new_run_creates_brief_or_alert_per_opted_in_user(client, hermes, poller, pair_device, store, push):
    alice, bob, other = await pair_device("alice"), await pair_device("bob"), await pair_device("carol")
    await opt_in(client, alice, J1, "brief")
    await opt_in(client, bob, J1, "alert")
    await poller.tick()  # init
    s = new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)
    new_run(hermes, J2, "20261128_020000", started=150.0, ended=160.0)  # nobody opted into J2
    out = await poller.tick()
    assert out["default"]["runs"] == 2
    got = notes(store)
    assert sorted((n["kind"], n["user_id"]) for n in got) == [
        ("alert", store.get_user("bob")["id"]), ("brief", store.get_user("alice")["id"])]
    for n in got:
        assert n["data"] == {"job_id": J1, "session_id": s["id"]}
        assert n["title"] == "Morning brief"
        assert n["body"].startswith("Today: PRIVATE-BRIEF-TEXT") and len(n["body"]) <= 280
    await app_flush(poller)
    assert sorted(c["kind"] for c in push.calls) == ["alert", "brief"]
    assert all(set(c) == {"event_id", "kind", "user"} for c in push.calls)  # content-free ping
    # Dedupe: the same sessions on later ticks create nothing more.
    await poller.tick()
    await poller.tick()
    assert len(notes(store)) == 2


async def app_flush(poller):
    await poller.notifier.flush()


async def test_running_session_is_announced_once_it_ends(client, hermes, poller, pair_device, store):
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    await poller.tick()
    s = new_run(hermes, J1, "20261128_080000", started=200.0)  # still running
    await poller.tick()
    assert notes(store) == []
    s.update(ended_at=260.0, end_reason="cron_complete", last_active=260.0)
    await poller.tick()
    assert [n["data"]["session_id"] for n in notes(store)] == [s["id"]]


async def test_opting_in_later_does_not_backfill_seen_runs(client, hermes, poller, pair_device, store):
    token = await pair_device()
    await poller.tick()
    new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)
    await poller.tick()  # seen while nobody was opted in
    await opt_in(client, token, J1, "brief")
    await poller.tick()
    assert notes(store) == []
    s = new_run(hermes, J1, "20261129_080000", started=300.0, ended=315.0)
    await poller.tick()
    assert [n["data"]["session_id"] for n in notes(store)] == [s["id"]]


async def test_silent_run_is_never_announced(client, hermes, poller, pair_device, store, push):
    """A watchdog that reports [SILENT] is success: no Inbox row, no push, still seen."""
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    await poller.tick()  # init
    for stamp, started, text in (("20261128_080000", 200.0, "[SILENT]"),
                                 ("20261128_090000", 300.0, "**[SILENT]**\n")):
        s = new_run(hermes, J1, stamp, started=started, ended=started + 15)
        hermes.messages[s["id"]] = [{"role": "user", "content": "check"},
                                    {"role": "assistant", "content": text}]
        out = await poller.tick()
        assert out["default"]["runs"] == 0
    assert notes(store) == [] and push.calls == []
    await poller.tick()  # seen-marked, so nothing resurfaces
    assert notes(store) == []
    # A real report from the same job still lands.
    s = new_run(hermes, J1, "20261128_100000", started=400.0, ended=415.0)
    await poller.tick()
    assert [n["data"]["session_id"] for n in notes(store)] == [s["id"]]


async def test_reply_that_merely_mentions_silent_is_still_announced(client, hermes, poller,
                                                                    pair_device, store):
    """Only the bare sentinel counts — [SILENT] inside a real report is not silence."""
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    await poller.tick()
    s = new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)
    hermes.messages[s["id"]] = [{"role": "assistant",
                                 "content": "[SILENT] — wait, no: disk is at 94% on masterbath."}]
    await poller.tick()
    assert [n["data"]["session_id"] for n in notes(store)] == [s["id"]]


async def test_transition_to_error_creates_one_job_failed(client, hermes, poller, pair_device, store):
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    await poller.tick()
    s = new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)
    hermes.jobs["default"][J1].update(last_status="error", last_run_at="2026-11-28T08:00:00-08:00")
    await poller.tick()
    failed = notes(store, "job_failed")
    assert len(failed) == 1 and failed[0]["data"] == {"job_id": J1, "session_id": s["id"]}
    assert failed[0]["title"] == "Morning brief failed"
    await poller.tick()  # still error, same run: no repeat
    hermes.jobs["default"][J1]["last_run_at"] = "2026-11-29T08:00:00-08:00"
    await poller.tick()  # error -> error is not a transition
    assert len(notes(store, "job_failed")) == 1
    hermes.jobs["default"][J1].update(last_status="ok", last_run_at="2026-11-30T08:00:00-08:00")
    await poller.tick()
    hermes.jobs["default"][J1].update(last_status="error", last_run_at="2026-12-01T08:00:00-08:00")
    await poller.tick()  # ok -> error again: a new transition
    assert len(notes(store, "job_failed")) == 2


async def test_job_failed_without_a_session(client, hermes, poller, pair_device, store):
    # A no-agent (script) job has no cron session: job_failed carries only job_id.
    hermes.jobs["default"]["ccccccccccc3"] = job("ccccccccccc3", "Script", last_status="ok")
    token = await pair_device()
    await opt_in(client, token, "ccccccccccc3", "alert")
    await poller.tick()
    hermes.jobs["default"]["ccccccccccc3"].update(last_status="error", last_run_at="t2")
    await poller.tick()
    assert [n["data"] for n in notes(store, "job_failed")] == [{"job_id": "ccccccccccc3"}]


async def test_failed_job_is_not_announced_to_users_who_did_not_opt_in(hermes, poller, pair_device, store):
    await pair_device()
    await poller.tick()
    hermes.jobs["default"][J1].update(last_status="error", last_run_at="t2")
    await poller.tick()
    assert notes(store) == []


async def test_upstream_down_skips_the_tick_and_recovers(client, hermes, poller, pair_device, store):
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    await poller.tick()
    s = new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)
    hermes.base.down = True
    assert (await poller.tick())["default"]["status"] == "upstream_unavailable"
    hermes.base.down = False
    await poller.tick()
    assert [n["data"]["session_id"] for n in notes(store)] == [s["id"]]


async def test_profiles_are_polled_separately(client, hermes, poller, pair_device, store):
    alice, guest = await pair_device("alice"), await pair_device("guest", "guest")
    hermes.jobs["guest"] = {J1: job(J1, "Guest job")}  # same id, other profile
    hermes.sessions["guest"] = []
    await opt_in(client, guest, J1, "brief")
    await poller.tick()
    new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)  # a default-profile run
    await poller.tick()
    assert notes(store) == []  # guest opted into guest's J1, not default's
    assert {c["path"].split("/")[2] for c in hermes.base.requests if "/api/" in c["path"]} == {"default", "guest"}


async def test_seen_rows_are_pruned_on_the_fake_clock(hermes, poller, pair_device, store, clock):
    await pair_device()
    await poller.tick()
    assert store.conn.execute("SELECT COUNT(*) FROM cron_seen").fetchone()[0] == 2
    clock[0] += 31 * 86400
    hermes.sessions["default"] = []  # Hermes no longer lists them
    await poller.tick()
    assert store.conn.execute("SELECT COUNT(*) FROM cron_seen").fetchone()[0] == 0


async def test_poller_logs_no_content(client, hermes, poller, pair_device, store, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    await opt_in(client, token, J1, "brief")
    await poller.tick()
    new_run(hermes, J1, "20261128_080000", started=200.0, ended=215.0)
    hermes.jobs["default"][J1].update(last_status="error", last_run_at="t2")
    await poller.tick()
    text = caplog.text
    assert "cron poll" in text
    for secret in ("PRIVATE-BRIEF-TEXT", "PRIVATE-PROMPT", "Morning brief"):
        assert secret not in text
