"""A1: POST /diagnostics/crash, GET /diagnostics/crashes, /agent/status `crashes` + red alert,
ONE push alert per crash signature per user per day, scrubbing, caps, log redaction."""

from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest

from conftest import auth
from hermes_mobile_bridge import crash

pytestmark = pytest.mark.anyio

FIXTURE = Path(__file__).resolve().parents[2] / "app/modules/hermes-crash/fixtures/scrub.json"
SECRET_MSG = "note text PURPLE-ELEPHANT-SECRET-42"
SECRET_TOKEN = "Bearer hm_SECRETTOKEN0123456789abcdef"
NOW = 1_800_000_000.0


def report(**kw) -> dict:
    r = {"id": "rep_0001abcd", "kind": "native", "app_version": "1.11.3", "version_code": 43,
         "exception": "java.util.regex.PatternSyntaxException", "message": "bad } near index 3",
         "stack": "at io.github.walkersmv.hermes.push.Payload.<clinit>(Payload.kt:12)\nat java.lang.Thread.run(Thread.java:1012)",
         "occurred_at": NOW - 60, "thread": "pool-6-thread-1"}
    r.update(kw)
    return r


@pytest.fixture
def bridge(app):
    b = app.state.bridge
    b.clock = lambda: NOW
    return b


def alerts(store):
    return store.conn.execute("SELECT * FROM notifications WHERE kind='alert'").fetchall()


# ------------------------------------------------------------- pure
@pytest.mark.parametrize("case", json.loads(FIXTURE.read_text())["cases"], ids=lambda c: c["name"])
def test_scrub_fixture(case):
    assert crash.scrub(case["input"]) == case["expected"]


def test_signature_is_exception_plus_top_frame():
    a = crash.signature("X", "at a.b(F.kt:1)\nat c.d(F.kt:2)")
    assert a == crash.signature("X", "\n  at a.b(F.kt:1)\nat other(F.kt:9)")
    assert a != crash.signature("Y", "at a.b(F.kt:1)") and a != crash.signature("X", "at z(F.kt:1)")


def test_parse_validates_and_clamps():
    assert crash.parse(report(occurred_at=NOW + 9999), NOW)["occurred_at"] == NOW
    assert crash.parse(report(exception="Bad Name<script>"), NOW)["exception"] == "Bad_Name_script_"
    assert len(crash.parse(report(message="m" * 5000, stack="s" * 50000), NOW)["stack"]) == crash.STACK_MAX
    for bad in (report(kind="anr"), report(occurred_at="yesterday"), report(occurred_at=float("nan")),
                report(version_code=-1), report(version_code=True), report(app_version="1.0; drop"),
                report(exception=""), report(id="x"), [1, 2]):
        with pytest.raises(crash.Invalid):
            crash.parse(bad, NOW)


# ------------------------------------------------------------- routes
async def test_unpaired_is_401(client):
    assert (await client.post("/diagnostics/crash", json=report())).status_code == 401
    assert (await client.get("/diagnostics/crashes")).status_code == 401


async def test_store_list_and_status(client, bridge, pair_device, store):
    token = await pair_device()
    st = (await client.get("/agent/status", headers=auth(token))).json()
    assert st["crashes"] == {"count_7d": 0, "count_24h": 0, "last": None}
    assert not [a for a in st["alerts"] if a["id"] == "app_crashed"]
    r = await client.post("/diagnostics/crash", headers=auth(token), json=report())
    assert r.status_code == 201, r.text
    assert r.json()["stored"] is True
    old = await client.post("/diagnostics/crash", headers=auth(token),
                            json=report(id="rep_old00001", occurred_at=NOW - 3 * 86400, kind="js",
                                        exception="TypeError", stack="at render (index.bundle:1:2)"))
    assert old.status_code == 201
    await client.post("/diagnostics/crash", headers=auth(token),
                      json=report(id="rep_ancient1", occurred_at=NOW - 10 * 86400))
    st = (await client.get("/agent/status", headers=auth(token))).json()
    assert st["crashes"] == {"count_7d": 2, "count_24h": 1, "last": {
        "app_version": "1.11.3", "exception": "java.util.regex.PatternSyntaxException", "occurred_at": NOW - 60}}
    red = [a for a in st["alerts"] if a["id"] == "app_crashed"]
    assert red and red[0]["level"] == "red" and "PatternSyntaxException" in red[0]["detail"]
    got = (await client.get("/diagnostics/crashes", headers=auth(token))).json()["data"]
    assert [c["kind"] for c in got] == ["native", "js", "native"]
    assert got[0]["top_frame"].startswith("at io.github.walkersmv.hermes.push.Payload")
    assert got[0]["thread"] == "pool-6-thread-1"
    assert "stack" not in got[0] and "message" not in got[0]


async def test_no_red_alert_when_last_crash_is_older_than_a_day(client, bridge, pair_device):
    token = await pair_device()
    await client.post("/diagnostics/crash", headers=auth(token), json=report(occurred_at=NOW - 2 * 86400))
    st = (await client.get("/agent/status", headers=auth(token))).json()
    assert st["crashes"]["count_7d"] == 1 and st["crashes"]["count_24h"] == 0
    assert not [a for a in st["alerts"] if a["id"] == "app_crashed"]


async def test_retry_of_same_report_is_not_stored_twice(client, bridge, pair_device, store):
    token = await pair_device()
    assert (await client.post("/diagnostics/crash", headers=auth(token), json=report())).status_code == 201
    r = await client.post("/diagnostics/crash", headers=auth(token), json=report())
    assert r.status_code == 200 and r.json() == {"stored": False, "duplicate": True}
    assert len(store.list_crashes(store.get_user("alice")["id"])) == 1


async def test_one_push_per_signature_per_day(client, bridge, pair_device, push, store):
    token = await pair_device()
    for i in range(3):  # same bug three times today: one alert
        await client.post("/diagnostics/crash", headers=auth(token), json=report(id=f"rep_same{i:04d}"))
    await client.post("/diagnostics/crash", headers=auth(token),  # a different bug: its own alert
                      json=report(id="rep_other001", exception="java.lang.NoSuchMethodException"))
    bridge.clock = lambda: NOW + 86400  # next day, same bug: alerted again
    await client.post("/diagnostics/crash", headers=auth(token), json=report(id="rep_next0001"))
    await bridge.notifier.flush()
    got = alerts(store)
    assert len(got) == 3 and all(a["title"] == "Hermes Mobile crashed" for a in got)
    assert [c["kind"] for c in push.calls] == ["alert"] * 3
    assert all(SECRET_MSG not in a["body"] and "bad }" not in a["body"] for a in got)


async def test_too_large_is_413_and_bad_body_400(client, bridge, pair_device, store):
    token = await pair_device()
    r = await client.post("/diagnostics/crash", headers=auth(token),
                          json=report(stack="x" * (crash.MAX_BODY + 10)))
    assert r.status_code == 413 and r.json()["error"]["code"] == "report_too_large"
    r = await client.post("/diagnostics/crash", headers={**auth(token), "content-type": "application/json"},
                          content=b"{not json")
    assert r.status_code == 400
    r = await client.post("/diagnostics/crash", headers=auth(token), json=report(kind="anr"))
    assert r.status_code == 400
    assert store.conn.execute("SELECT COUNT(*) AS n FROM crash_reports").fetchone()["n"] == 0


async def test_cap_keeps_newest_rows(client, bridge, pair_device, store):
    token = await pair_device()
    p = store.authenticate(token)
    for i in range(crash.MAX_ROWS + 5):
        store.add_crash(p, crash.parse(report(id=f"rep_cap{i:05d}"), NOW), max_rows=crash.MAX_ROWS)
    rows = store.conn.execute("SELECT report_id FROM crash_reports ORDER BY id").fetchall()
    assert len(rows) == crash.MAX_ROWS and rows[0]["report_id"] == "rep_cap00005"


async def test_users_are_isolated(client, bridge, pair_device):
    a = await pair_device()
    b = await pair_device(user="partner", profile="partner", name="other")
    await client.post("/diagnostics/crash", headers=auth(a), json=report())
    assert (await client.get("/diagnostics/crashes", headers=auth(b))).json()["data"] == []
    st = (await client.get("/agent/status", headers=auth(b))).json()
    assert st["crashes"]["count_7d"] == 0 and st["crashes"]["last"] is None


async def test_stored_text_is_rescrubbed(client, bridge, pair_device, store):
    token = await pair_device()
    await client.post("/diagnostics/crash", headers=auth(token), json=report(
        message=f"auth failed {SECRET_TOKEN} at https://box.test/u/up_secret123/x.png?sig=abc",
        stack=f"at a.b(F.kt:1) {SECRET_TOKEN}"))
    row = store.conn.execute("SELECT message, stack FROM crash_reports").fetchone()
    assert "SECRETTOKEN" not in row["message"] + row["stack"]
    assert "up_secret123" not in row["message"] and "sig=abc" not in row["message"]


async def test_logs_never_carry_message_or_stack(client, bridge, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    await client.post("/diagnostics/crash", headers=auth(token), json=report(
        message=SECRET_MSG, stack=f"at SecretFrame{SECRET_MSG.replace(' ', '')}(F.kt:1)",
        exception="com.example.SecretExceptionNAME"))
    await client.post("/diagnostics/crash", headers=auth(token), json=report(id="rep_bad00001", kind="bad",
                                                                              message=SECRET_MSG))
    await client.get("/agent/status", headers=auth(token))
    await client.get("/diagnostics/crashes", headers=auth(token))
    await bridge.notifier.flush()
    text = caplog.text
    assert "crash stored" in text and "crash rejected" in text
    for needle in ("PURPLE", "SecretFrame", "SecretExceptionNAME", "bad }"):
        assert needle not in text, needle
