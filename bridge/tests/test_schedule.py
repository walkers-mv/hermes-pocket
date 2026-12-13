"""W1-B schedule preview (pure). Expected times were cross-checked once against
croniter (what Hermes uses) for the same `now`; the bridge doesn't depend on it."""

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from hermes_mobile_bridge.schedule import preview

LA = ZoneInfo("America/Los_Angeles")
NOW = datetime(2026, 11, 27, 21, 5, 7, tzinfo=LA)


@pytest.mark.parametrize("expr,human,first_two", [
    ("0 8 * * *", "Every day at 08:00", ["2026-11-28T08:00:00-08:00", "2026-11-29T08:00:00-08:00"]),
    ("0 */6 * * *", "Every 6 hours", ["2026-11-28T00:00:00-08:00", "2026-11-28T06:00:00-08:00"]),
    ("*/10 * * * *", "Every 10 minutes", ["2026-11-27T21:10:00-08:00", "2026-11-27T21:20:00-08:00"]),
    ("0 9 * * 6", "Every Saturday at 09:00", ["2026-11-28T09:00:00-08:00", "2026-12-05T09:00:00-08:00"]),
    ("30 8,20 * * *", "Every day at 08:30 and 20:30", ["2026-11-28T08:30:00-08:00", "2026-11-28T20:30:00-08:00"]),
    ("0 9 * * 1-5", "On weekdays at 09:00", ["2026-11-30T09:00:00-08:00", "2026-12-01T09:00:00-08:00"]),
    ("0 0 * * 7", "Every Sunday at 00:00", ["2026-11-29T00:00:00-08:00", "2026-12-06T00:00:00-08:00"]),
    ("0 0 1 * *", "On day 1 of every month at 00:00", ["2026-12-01T00:00:00-08:00", "2027-01-01T00:00:00-08:00"]),
    ("5/15 2-4 * * *", "Cron: 5/15 2-4 * * *", ["2026-11-28T02:05:00-08:00", "2026-11-28T02:20:00-08:00"]),
    # dom AND dow restricted: either matches (13th, or any Friday).
    ("0 9 13 * 5", "Cron: 0 9 13 * 5", ["2026-12-04T09:00:00-08:00", "2026-12-11T09:00:00-08:00"]),
])
def test_cron(expr, human, first_two):
    r = preview(expr, now=NOW)
    assert r["valid"] and r["human"] == human and r["next_runs"][:2] == first_two
    assert len(r["next_runs"]) == 5 and "reason" not in r


def test_cron_crosses_dst_on_wall_clock():
    # croniter itself reports 2027-03-31T23:00-07:00 here (a DST artifact); Hermes fires
    # at local midnight, which is what the preview shows.
    r = preview("0 0 1 * *", now=NOW)
    assert r["next_runs"][4] == "2027-04-01T00:00:00-07:00"


def test_every():
    r = preview("every 2h", now=NOW)
    assert r["valid"] and r["human"] == "Every 2 hours"
    assert r["next_runs"][:2] == ["2026-11-27T23:05:07-08:00", "2026-11-28T01:05:07-08:00"]
    assert preview("every 4320m", now=NOW)["human"] == "Every 3 days"
    assert preview("EVERY 1 day", now=NOW)["human"] == "Every day"
    assert preview("every 90 minutes", now=NOW)["human"] == "Every 90 minutes"


def test_rare_schedule_gives_fewer_runs():
    r = preview("0 0 29 2 *", now=NOW)
    assert r["valid"] and r["next_runs"][0] == "2028-02-29T00:00:00-08:00" and 1 <= len(r["next_runs"]) < 5


@pytest.mark.parametrize("bad,why", [
    ("", "non-empty"), (None, "non-empty"), (5, "non-empty"),
    ("30m", "5-field"), ("2026-12-01T09:00", "5-field"), ("tomorrow at 9", "5-field"),
    ("0 9 * * * *", "exactly 5"), ("0 9 * *", "exactly 5"),
    ("61 * * * *", "minute must be 0-59"), ("0 24 * * *", "hour"), ("0 0 0 * *", "day of month"),
    ("0 0 * 13 *", "month"), ("0 0 * * 8", "day of week"), ("*/0 * * * *", "step"),
    ("5-1 * * * *", "range"), ("0 0 30 2 *", "never runs"),
    ("every 0m", "at least 1 minute"), ("every soon", "interval must look like"), ("every 400d", "at most"),
])
def test_invalid(bad, why):
    r = preview(bad, now=NOW)
    assert r["valid"] is False and why in r["reason"] and r["next_runs"] == [] and r["human"] is None
