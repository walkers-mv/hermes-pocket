import re
import shutil
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest

from conftest import auth
from hermes_mobile_bridge.artifacts import CSP, KIT_DIR, KIT_FILES, KIT_TEMPLATE, preview_dir, prompt

pytestmark = pytest.mark.anyio

TYPES = {"hermes.css": "text/css", "hermes.js": "text/javascript", "template.html": "text/html",
         "fixture-grow.html": "text/html"}


@pytest.fixture
def settings(settings, tmp_path):
    (tmp_path / "artifacts" / "default").mkdir(parents=True)
    return replace(settings, artifacts_dir=str(tmp_path / "artifacts"))


@pytest.mark.parametrize("name", sorted(KIT_FILES))
async def test_kit_served_without_auth_and_locked_down(client, name):
    r = await client.get(f"/kit/v1/{name}")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith(TYPES[name])
    assert r.headers["content-security-policy"] == CSP
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.text == (KIT_DIR / name).read_text()


@pytest.mark.parametrize("bad", ["nope.css", "..%2Fapp.py", "template.htm", "HERMES.CSS"])
async def test_kit_unknown_files_404(client, bad):
    assert (await client.get(f"/kit/v1/{bad}")).status_code == 404
    assert (await client.get("/kit/v2/hermes.css")).status_code == 404


def test_kit_has_no_external_references():
    # The viewer would block them anyway; the kit must not depend on any.
    for name in KIT_FILES:
        text = (KIT_DIR / name).read_text()
        urls = set(re.findall(r"https?://[^\s\"')]+", text))
        assert urls <= {"http://www.w3.org/2000/svg"}, (name, urls)
        assert "@import" not in text, name
        assert not re.search(r"\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write", text), name


def test_template_uses_root_relative_kit_links():
    t = KIT_TEMPLATE.read_text()
    assert '<link rel="stylesheet" href="/kit/v1/hermes.css">' in t
    assert '<script src="/kit/v1/hermes.js" defer></script>' in t
    assert 'name="viewport"' in t and "data-chart=" in t


def test_css_braces_balance():
    css = re.sub(r"/\*.*?\*/", "", (KIT_DIR / "hermes.css").read_text(), flags=re.S)
    assert css.count("{") == css.count("}")


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_js_parses():
    subprocess.run(["node", "--check", str(KIT_DIR / "hermes.js")], check=True)


def test_prompt_points_at_template_and_kit(tmp_path):
    text = prompt(tmp_path / "default")
    assert str(KIT_TEMPLATE) in text and KIT_TEMPLATE.is_file()
    assert "/kit/v1/hermes.css" in text and "/kit/v1/hermes.js" in text
    assert f"{tmp_path}/default/<slug>.html" in text


def test_prompt_sends_scratch_work_to_a_private_preview_dir(tmp_path):
    # A live run left a preview webroot/ of symlinks inside the bridge checkout.
    # F12: not a shared /tmp path either: <artifacts root>/.preview/<profile>, mode 700.
    text = prompt(tmp_path / "default")
    pdir = preview_dir(tmp_path / "default")
    assert pdir == tmp_path / ".preview" / "default"
    assert "/tmp/hermes-artifact-preview" not in text
    assert f"{pdir}/<slug>/" in text and "mkdir -p -m 700" in text and "127.0.0.1 only" in text
    assert "stop any server you start" in text
    assert "read-only" in text and str(KIT_DIR) in text


async def test_artifact_from_template_resolves_kit_same_origin(client, settings, pair_device):
    # The template, saved as an artifact, links root-relative kit paths: they
    # must resolve on the same origin as /a/{token}/ with no credentials.
    (Path(settings.artifacts_dir) / "default" / "t.html").write_text(KIT_TEMPLATE.read_text())
    token = await pair_device()
    url = (await client.get("/artifacts/t.html", headers=auth(token))).json()["url"]
    page = await client.get(url)
    assert page.status_code == 200
    for href in re.findall(r'(?:href|src)="(/kit/[^"]+)"', page.text):
        assert (await client.get(href)).status_code == 200, href


HARNESS = Path(__file__).parent / "js" / "chart_harness.js"
WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
STEPS = [4200, 6100, 3900, 8800, 7200, 11000, 5600]


def render_chart(spec: dict) -> dict:
    import json as _json

    out = subprocess.run(["node", str(HARNESS), str(KIT_DIR / "hermes.js"), _json.dumps(spec)],
                         check=True, capture_output=True, text=True)
    return _json.loads(out.stdout)


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_chart_target_line_labels_and_axis():
    r = render_chart({"type": "bar", "labels": WEEK,
                      "series": [{"name": "Steps", "values": STEPS}],
                      "target": 7000, "targetLabel": "Goal"})
    assert r["bars"] == 7
    assert r["targetLines"] == 1
    assert r["xLabels"] == WEEK                     # all 7 fit: none skipped
    assert r["yLabels"] == ["0", "6k", "12k"]       # one scale; 11,000 -> 12k, not 20k
    assert r["legend"] == ["Steps", "Goal 7,000"]   # target gets a legend entry


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_chart_thins_labels_only_when_crowded_and_small_axes_stay_plain():
    r = render_chart({"type": "line", "labels": [str(d) for d in range(1, 32)],
                      "series": [{"values": list(range(31))}]})
    assert 6 <= len(r["xLabels"]) < 31 and r["xLabels"][0] == "1"
    assert r["targetLines"] == 0 and r["legend"] == []   # one series, no target: no legend
    r = render_chart({"type": "bar", "labels": ["a", "b"], "series": [{"values": [12, 22]}]})
    assert r["yLabels"] == ["0", "12.5", "25"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_chart_currency_prefix():
    # Live run: "unit":"£" rendered the axis as "50£", and the legend said "Budget 40".
    r = render_chart({"type": "bar", "labels": ["Sep", "Oct", "Nov"],
                      "series": [{"name": "Coffee", "values": [38.2, 44.9, 31.75]}],
                      "target": 40, "targetLabel": "Budget", "prefix": "£"})
    assert r["yLabels"] == ["£0", "£25", "£50"]
    assert r["legend"] == ["Coffee", "Budget £40"]
    assert "Coffee · Oct: £44.9" in r["tooltips"] and "Budget: £40" in r["tooltips"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_chart_prefix_with_negatives_large_values_and_unit():
    r = render_chart({"type": "bar", "labels": ["a", "b"], "series": [{"values": [-5, 10]}],
                      "prefix": "$"})
    assert r["yLabels"][0] == "-$5" and "a: -$5" in r["tooltips"]
    r = render_chart({"type": "line", "labels": ["a", "b"], "series": [{"values": [12000, 18000]}],
                      "prefix": "€"})
    assert r["yLabels"] == ["€0", "€10k", "€20k"]
    r = render_chart({"type": "bar", "labels": ["a"], "series": [{"values": [40]}], "unit": "%"})
    assert r["yLabels"] == ["0%", "20%", "40%"]   # suffix-only behaviour unchanged


async def test_favicon_is_answered_not_404(client):
    # WebViews request the origin's /favicon.ico for every card/artifact page.
    r = await client.get("/favicon.ico")  # public, like the kit: no auth
    assert r.status_code == 204 and r.content == b""
    assert "max-age" in r.headers["cache-control"]


def test_template_and_card_pages_declare_an_empty_icon():
    from hermes_mobile_bridge.cards.render import page
    icon = '<link rel="icon" href="data:,">'
    assert icon in KIT_TEMPLATE.read_text()
    card = {"v": 1, "id": "c_x", "kind": "text", "author": "bridge", "title": "t",
            "body": [{"type": "text", "text": "hi"}]}
    assert icon in page(card)
    assert "img-src 'self' data:" in CSP  # the inline icon is allowed by the page CSP


@pytest.mark.parametrize("name", sorted(KIT_FILES))
async def test_kit_revalidates_with_content_etag(client, name):
    import hashlib
    r = await client.get(f"/kit/v1/{name}")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-cache"
    etag = r.headers["etag"]
    # Strong, quoted, derived from the bytes (not mtime).
    assert etag.startswith('"') and not etag.startswith("W/")
    assert etag.strip('"') == hashlib.sha256((KIT_DIR / name).read_bytes()).hexdigest()[:32]
    # Same tag -> 304, no body, same caching + security headers.
    r2 = await client.get(f"/kit/v1/{name}", headers={"If-None-Match": etag})
    assert r2.status_code == 304 and r2.content == b""
    assert r2.headers["etag"] == etag and r2.headers["cache-control"] == "no-cache"
    assert r2.headers["content-security-policy"] == CSP
    assert r2.headers["x-content-type-options"] == "nosniff"
    # A different tag -> full 200.
    r3 = await client.get(f"/kit/v1/{name}", headers={"If-None-Match": '"0000"'})
    assert r3.status_code == 200 and r3.text == (KIT_DIR / name).read_text()
    assert r3.headers["etag"] == etag


async def test_favicon_cache_unchanged(client):
    r = await client.get("/favicon.ico")
    assert r.status_code == 204 and r.headers["cache-control"] == "public, max-age=604800"
