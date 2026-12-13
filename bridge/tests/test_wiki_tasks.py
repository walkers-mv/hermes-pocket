"""WIKI1 task 16: the todo grammar (K15), in lockstep with the app.

Ported case for case from wiki-app @ 39390f0 app/src/lib/__tests__/wikiTasks.test.ts
("case table" + "keys"); its wikiFormat/toggleTaskLine cases are app-only. A change
here needs the same change there (plan, wire details item 6).
"""

from __future__ import annotations

import hashlib

import pytest

from hermes_mobile_bridge.wiki import parse_tasks, task_key

KEY_BUY = "tk_3f9a58394466bcf1"


def test_the_shared_key_vector():
    assert KEY_BUY == "tk_" + hashlib.sha256(b"pg_x\nBuy filters\n0").hexdigest()[:16]
    assert task_key("pg_x", "Buy filters", 0) == KEY_BUY
    assert task_key("pg_x", "Buy filters", 1) == "tk_b0145004508fca4e"
    assert hashlib.sha256("pg_x\nnaïve café ☕\n0".encode()).hexdigest() == \
        "65707707265fa26ab01aa003f01a9ffb3bc500df07e0e26c8d4eb7a91203bffe"  # UTF-8, as the app


def one(line: str):
    items, warnings = parse_tasks("pg_x", line)
    return (items[0] if items else None), warnings


def sub(item: dict, **want):
    assert item is not None
    assert {k: item[k] for k in want} == want


# ----------------------------------------------------------------- case table
def test_undated():
    assert one("- [ ] Buy filters")[0] == {
        "key": KEY_BUY, "line": 0, "text": "Buy filters", "done": False, "date": None, "time": None,
        "alarm": False, "every": None, "weekdays": None, "indent": 0}


def test_due_date():
    sub(one("- [ ] Renew passport @2026-12-10")[0], key="tk_bb5ab905b0917fc4", text="Renew passport",
        date="2026-12-10", time=None, alarm=False)


def test_reminder():
    sub(one("- [ ] Call the plumber @2026-12-02 09:00")[0], key="tk_c41c2295aa86c524", date="2026-12-02",
        time="09:00", alarm=False)


def test_alarm_with_every():
    sub(one("- [ ] Bins out @2026-12-01 19:30! every:week")[0], key="tk_dd30acfbb84a62da", date="2026-12-01",
        time="19:30", alarm=True, every="week", weekdays=None)


def test_done_and_other_bullets():
    sub(one("- [x] Book MOT @2026-11-20 08:00")[0], done=True, text="Book MOT", time="08:00")
    sub(one("* [X] Shout")[0], done=True, text="Shout")
    sub(one("+ [ ] Plus")[0], done=False, text="Plus")


def test_bang_without_a_time_is_ignored_and_warned():
    item, warnings = one("- [ ] Pay rent @2026-12-01!")
    sub(item, date="2026-12-01", time=None, alarm=False, text="Pay rent")
    assert warnings == 1


def test_an_impossible_date_or_time_is_not_a_marker():
    item, warnings = one("- [ ] Odd @2026-02-30")
    sub(item, text="Odd @2026-02-30", date=None)
    assert warnings == 1
    sub(one("- [ ] Late @2026-12-01 24:00")[0], date=None, text="Late @2026-12-01 24:00")
    assert one("- [ ] Leap @2028-02-29")[0]["date"] == "2028-02-29"


def test_an_at_mid_line_is_ordinary_text():
    item, warnings = one("- [ ] Email bob@example.com about @2026-12-01 plans")
    sub(item, date=None, text="Email bob@example.com about @2026-12-01 plans")
    assert warnings == 0


def test_the_marker_needs_whitespace_before_it():
    assert one("- [ ] x@2026-12-01")[0]["date"] is None
    sub(one("- [ ] @2026-12-01")[0], date="2026-12-01", text="")


@pytest.mark.parametrize("e", ["day", "weekday", "week", "month", "year", "3d"])
def test_every_simple_forms(e):
    sub(one(f"- [ ] R @2026-12-01 every:{e}")[0], every=e, weekdays=None)


def test_every_weekday_lists_and_ranges():
    sub(one("- [ ] Exercise @2026-12-02 every:tue,fri")[0], every="tue,fri", weekdays=["tue", "fri"])
    sub(one("- [ ] Walk @2026-12-01 07:00 every:mon..fri")[0], weekdays=["mon", "tue", "wed", "thu", "fri"])
    assert one("- [ ] W @2026-12-01 every:sat,mon..tue")[0]["weekdays"] == ["mon", "tue", "sat"]
    assert one("- [ ] W @2026-12-01 every:mon..sun")[0]["weekdays"] == \
        ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]


def test_a_bad_every_makes_the_whole_tail_plain_text():
    item, warnings = one("- [ ] W @2026-12-01 every:fortnight")
    sub(item, date=None, every=None, text="W @2026-12-01 every:fortnight")
    assert warnings == 1
    assert one("- [ ] W @2026-12-01 every:fri..mon")[0]["date"] is None
    assert one("- [ ] W @2026-12-01 every:0d")[0]["date"] is None
    assert one("- [ ] W @2026-12-01 every:Tue")[0]["date"] is None  # lowercase names only


def test_an_indented_subtask_keeps_its_indent():
    sub(one("    - [ ] Sub")[0], indent=4, text="Sub")


def test_not_tasks():
    assert one("- [ ]x")[0] is None
    assert one("- plain")[0] is None
    assert one("-[ ] tight")[0] is None
    assert parse_tasks("pg_x", "```\n- [ ] in fence @2026-12-01\n```\n~~~md\n- [ ] tilde\n~~~")[0] == []
    assert one("`- [ ] in a span`")[0] is None


def test_a_marker_inside_an_inline_code_span_is_not_a_marker():
    sub(one("- [ ] run `at @2026-12-01`")[0], date=None)


def test_an_unclosed_fence_swallows_the_rest_of_the_page():
    assert [t["text"] for t in parse_tasks("pg_x", "- [ ] a\n```\n- [ ] b")[0]] == ["a"]


def test_whitespace_collapses_case_kept_crlf_works():
    assert one("- [ ]   Buy    filters  ")[0]["key"] == KEY_BUY
    assert [t["text"] for t in parse_tasks("pg_x", "- [ ] Buy filters\r\n- [ ] Two\r\n")[0]] == ["Buy filters", "Two"]
    assert one("- [ ] buy filters")[0]["key"] != KEY_BUY


# ----------------------------------------------------------------- keys
def test_keys_stable_new_and_distinct():
    a = parse_tasks("pg_x", "- [ ] Buy filters @2026-12-01 09:00")[0][0]["key"]
    moved = parse_tasks("pg_x", "# List\n\ntext\n- [x] Buy filters @2026-12-03 18:00!")[0][0]["key"]
    assert moved == a
    assert parse_tasks("pg_x", "- [ ] Buy new filters")[0][0]["key"] != a
    dup = parse_tasks("pg_x", "- [ ] Buy filters\n- [ ] Other\n- [ ] Buy filters")[0]
    assert [t["key"] for t in dup] == [KEY_BUY, task_key("pg_x", "Other", 0), "tk_b0145004508fca4e"]
    assert [t["line"] for t in dup] == [0, 1, 2]
    assert parse_tasks("pg_y", "- [ ] Buy filters")[0][0]["key"] != KEY_BUY


def test_line_numbers_skip_fences_like_the_app():
    body = "x\n\n```\n- [ ] no\n```\n- [ ] yes"
    assert [(t["line"], t["text"]) for t in parse_tasks("pg_x", body)[0]] == [(5, "yes")]
