"""W1-B schedule preview: is a cron job schedule valid, what does it mean, when does it run next?

Covers the two recurring formats Hermes's cron/jobs.py `parse_schedule` accepts:

- `every N m|h|d` (and the long unit spellings parse_duration takes). Like
  Hermes `compute_next_run` with no previous run, the first run is now + N.
- a 5-field cron expression of digits, `*`, `-`, `,`, `/` (Hermes's own field
  regex, so no month/day names). Semantics follow croniter, which Hermes uses:
  when both day-of-month and day-of-week are restricted, a day matching either
  runs (Vixie cron); day-of-week 0 and 7 are both Sunday.

Anything else (Hermes's one-shot durations and timestamps, 6-field cron, natural
language) is `valid: false` with a reason. No natural-language parsing in W1.
Times are in `tz` (Hermes's configured timezone; server local by default).
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, tzinfo
from typing import Optional

PREVIEW_RUNS = 5
SEARCH_DAYS = 366 * 5  # a cron that never fires in 5 years (e.g. Feb 30) is invalid

_EVERY_RE = re.compile(r"^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$", re.I)
_FIELD_RE = re.compile(r"^[\d*\-,/]+$")
# (name, low, high)
_FIELDS = (("minute", 0, 59), ("hour", 0, 23), ("day of month", 1, 31), ("month", 1, 12),
           ("day of week", 0, 7))
_DAYS = ("Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday")
_MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August", "September",
           "October", "November", "December")


def preview(schedule: object, *, now: datetime) -> dict:
    """{valid, human, next_runs[5], reason?}. `now` must be timezone-aware."""
    if not isinstance(schedule, str) or not schedule.strip():
        return _invalid("schedule must be a non-empty string")
    text = " ".join(schedule.split())
    if len(text) > 200:
        return _invalid("schedule is too long")
    if text.lower().startswith("every "):
        return _every(text, now)
    parts = text.split(" ")
    if all(_FIELD_RE.match(p) for p in parts):
        if len(parts) != 5:
            return _invalid(f"cron needs exactly 5 fields (minute hour day month weekday), got {len(parts)}")
        return _cron(parts, now)
    return _invalid("use a 5-field cron expression (e.g. '0 9 * * *') or 'every N m|h|d' (e.g. 'every 2h')")


def _invalid(reason: str) -> dict:
    return {"valid": False, "human": None, "next_runs": [], "reason": reason}


def _every(text: str, now: datetime) -> dict:
    m = _EVERY_RE.match(text)
    if not m:
        return _invalid("interval must look like 'every 30m', 'every 2h' or 'every 1d'")
    minutes = int(m.group(1)) * {"m": 1, "h": 60, "d": 1440}[m.group(2)[0].lower()]
    if minutes <= 0:
        return _invalid("interval must be at least 1 minute")
    if minutes > 366 * 1440:
        return _invalid("interval must be at most 366 days")
    step = timedelta(minutes=minutes)
    runs = [(now + step * (k + 1)).isoformat(timespec="seconds") for k in range(PREVIEW_RUNS)]
    return {"valid": True, "human": "Every " + _span(minutes), "next_runs": runs}


def _span(minutes: int) -> str:
    for size, unit in ((1440, "day"), (60, "hour"), (1, "minute")):
        if minutes % size == 0:
            n = minutes // size
            return unit if n == 1 else f"{n} {unit}s"
    return f"{minutes} minutes"  # unreachable


def _parse_field(raw: str, name: str, lo: int, hi: int) -> tuple[Optional[set[int]], Optional[str]]:
    values: set[int] = set()
    for item in raw.split(","):
        if not item:
            return None, f"{name}: empty list item"
        base, _, step_s = item.partition("/")
        step = 1
        if step_s or item.endswith("/"):
            if not step_s.isdigit() or int(step_s) == 0:
                return None, f"{name}: step must be a positive number"
            step = int(step_s)
        if base == "*":
            a, b = lo, hi
        elif "-" in base:
            a_s, _, b_s = base.partition("-")
            if not a_s.isdigit() or not b_s.isdigit():
                return None, f"{name}: bad range '{base}'"
            a, b = int(a_s), int(b_s)
            if a > b:
                return None, f"{name}: range start is after its end"
        elif base.isdigit():
            a = int(base)
            b = hi if step_s else a  # "5/15" = from 5, every 15
        else:
            return None, f"{name}: can't read '{item}'"
        if a < lo or b > hi:
            return None, f"{name} must be {lo}-{hi}"
        values.update(range(a, b + 1, step))
    return values, None


def _cron(parts: list[str], now: datetime) -> dict:
    sets = []
    for raw, (name, lo, hi) in zip(parts, _FIELDS):
        vals, err = _parse_field(raw, name, lo, hi)
        if err:
            return _invalid(err)
        sets.append(vals)
    minutes, hours, doms, months, dows = sets
    dows = {d % 7 for d in dows}
    dom_star, dow_star = parts[2] == "*", parts[4] == "*"
    runs = _next_runs(minutes, hours, doms, months, dows, dom_star, dow_star, now)
    if not runs:
        return _invalid("this schedule never runs")
    return {"valid": True, "human": _human(parts, minutes, hours, doms, months, dows),
            "next_runs": [r.isoformat(timespec="seconds") for r in runs]}


def _day_matches(day: datetime, doms, months, dows, dom_star: bool, dow_star: bool) -> bool:
    if day.month not in months:
        return False
    dom_ok, dow_ok = day.day in doms, (day.isoweekday() % 7) in dows
    if dom_star:
        return dow_ok  # all days when dow is '*' too
    if dow_star:
        return dom_ok
    return dom_ok or dow_ok  # both restricted: either (Vixie cron / croniter)


def _next_runs(minutes, hours, doms, months, dows, dom_star, dow_star, now: datetime) -> list[datetime]:
    tz: Optional[tzinfo] = now.tzinfo
    out: list[datetime] = []
    day0 = now.replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=None)
    hm = sorted((h, m) for h in hours for m in minutes)
    for i in range(SEARCH_DAYS):
        day = day0 + timedelta(days=i)
        if not _day_matches(day, doms, months, dows, dom_star, dow_star):
            continue
        for h, m in hm:
            local = day.replace(hour=h, minute=m).replace(tzinfo=tz)
            # Round-trip through UTC so a wall time in a DST gap/overlap normalises.
            when = local.astimezone(tz) if tz is not None else local
            if when > now:
                out.append(when)
                if len(out) == PREVIEW_RUNS:
                    return out
    return out


# ------------------------------------------------------------------ human text
def _hm(h: int, m: int) -> str:
    return f"{h:02d}:{m:02d}"


def _list(items: list[str]) -> str:
    return items[0] if len(items) == 1 else ", ".join(items[:-1]) + " and " + items[-1]


def _human(parts, minutes, hours, doms, months, dows) -> str:
    raw_min, raw_hour, raw_dom, raw_mon, raw_dow = parts
    # Time of day.
    if raw_min == "*" and raw_hour == "*":
        when = "every minute"
    elif raw_min.startswith("*/") and raw_hour == "*":
        when = f"every {raw_min[2:]} minutes"
    elif raw_hour == "*" and len(minutes) == 1:
        when = f"every hour at :{min(minutes):02d}"
    elif raw_hour.startswith("*/") and len(minutes) == 1:
        n = int(raw_hour[2:])
        when = (f"every {n} hours" if n != 1 else "every hour") + \
               (f" at :{min(minutes):02d}" if min(minutes) else "")
    elif len(hours) * len(minutes) <= 4 and all(p.isdigit() for p in f"{raw_min},{raw_hour}".split(",")):
        when = "at " + _list([_hm(h, m) for h in sorted(hours) for m in sorted(minutes)])
    else:
        return f"Cron: {' '.join(parts)}"
    # Days.
    if raw_dom == "*" and raw_mon == "*" and raw_dow == "*":
        days = "every day" if when.startswith("at") else ""
    elif raw_dom == "*" and raw_mon == "*":
        if dows == {1, 2, 3, 4, 5}:
            days = "on weekdays"
        elif dows == {0, 6}:
            days = "on weekends"
        else:
            days = "every " + _list([_DAYS[d] for d in sorted(dows, key=lambda d: (d + 6) % 7)])
    elif raw_dow == "*" and raw_mon == "*" and all(p.isdigit() for p in raw_dom.split(",")):
        days = "on day " + _list([str(d) for d in sorted(doms)]) + " of every month"
    elif raw_dow == "*" and all(p.isdigit() for p in raw_dom.split(",")) and \
            all(p.isdigit() for p in raw_mon.split(",")):
        days = "on " + _list([f"{_MONTHS[mo - 1]} {d}" for mo in sorted(months) for d in sorted(doms)])
    else:
        return f"Cron: {' '.join(parts)}"
    text = f"{days} {when}".strip() if days else when
    return text[0].upper() + text[1:]
