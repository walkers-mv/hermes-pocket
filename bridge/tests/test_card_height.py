"""Card height reporting (render.HEIGHT_JS), run in node against a fake DOM.

This proves the page-side logic: what is measured, when, and that each change after
load reaches the app as a navigation (the only post-load signal react-native-webview
14 delivers). It cannot prove WebView sizing on a device. See the fixture
/kit/v1/fixture-grow.html for the in-browser check.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from hermes_mobile_bridge.artifacts import KIT_DIR
from hermes_mobile_bridge.cards.render import HEIGHT_JS, MERGE_JS, STYLE, page

HARNESS = Path(__file__).parent / "js" / "height_harness.js"
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def merge(*cases):
    out = subprocess.run(["node", str(HARNESS), "merge", json.dumps(cases)], input=MERGE_JS,
                         capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def run(tmp_path, scenario):
    js = tmp_path / "height.js"
    js.write_text(HEIGHT_JS)
    out = subprocess.run(["node", str(HARNESS), str(js), json.dumps(scenario)],
                         capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


@needs_node
def test_merge_takes_the_max_of_the_measurements():
    # args: prev height, prev content, body.scrollHeight, body rect, doc.scrollHeight, frame
    assert merge([0, 0, 300, 299.6, 300, 120]) == [[300, 300]]         # body overflows the frame
    assert merge([0, 0, 300, 300.2, 300, 800]) == [[301, 301]]         # rect rounds up
    assert merge([0, 0, 300, 300, 340, 120]) == [[340, 300]]           # something overflows body


@needs_node
def test_merge_ignores_the_frame_floor_and_never_shrinks_unless_content_did():
    # documentElement.scrollHeight == frame (no overflow): it is the frame, not content.
    assert merge([0, 0, 200, 200, 800, 800]) == [[200, 200]]
    # The frame caught up with an overflow; content unchanged -> keep, no 340/300 loop.
    assert merge([340, 300, 300, 300, 340, 340]) == [[340, 300]]
    # Content genuinely shrank -> shrink.
    assert merge([340, 300, 180, 180, 340, 340]) == [[180, 180]]


@needs_node
def test_growth_after_load_without_resize_is_reported_as_a_navigation(tmp_path):
    r = run(tmp_path, {"body": 300, "vh": 116, "steps": [
        {"name": "grow", "body": 520, "ro": True},
        {"name": "frame_follows", "vh": 520, "resize": True},
        {"name": "idle"},
    ]})
    log = {e["step"]: e for e in r["log"]}
    assert log["dcl"]["title"] == "h:300" and log["dcl"]["navs"] == []   # no navigation mid-load
    assert log["after_timers"]["navs"] == ["#h:300"]                      # one report right after load
    assert log["grow"]["title"] == "h:520" and log["grow"]["navs"][-1] == "#h:520"
    assert log["grow"]["rafQueued"] == 1                                  # two callbacks, one frame
    # Frame resized to match: nothing changes, so no new title and no new navigation.
    assert log["frame_follows"]["navs"] == log["grow"]["navs"]
    assert r["titles"] == ["h:300", "h:520"]


@needs_node
def test_shrink_is_reported(tmp_path):
    r = run(tmp_path, {"body": 400, "vh": 400, "steps": [{"name": "shrink", "body": 250, "ro": True}]})
    assert r["log"][-1]["title"] == "h:250" and r["navs"][-1] == "#h:250"


@needs_node
def test_without_resize_observer_fallback_passes_still_measure(tmp_path):
    r = run(tmp_path, {"body": 300, "vh": 116, "resizeObserver": False,
                       "steps": [{"name": "rotate", "body": 360, "resize": True}]})
    assert r["log"][-1]["title"] == "h:360"


def test_page_has_bottom_breathing_room():
    assert "body{padding-bottom:4px}" in STYLE and ".hc{padding:12px 14px 14px;" in STYLE


def test_fixture_uses_the_production_snippet_and_chrome():
    f = (KIT_DIR / "fixture-grow.html").read_text()
    assert HEIGHT_JS in f and STYLE in f and 'href="hermes-action:b0"' in f
    # Same page the bridge renders, plus only the growth script.
    assert f.count("<script") == page({"body": []}).count("<script") + 1
