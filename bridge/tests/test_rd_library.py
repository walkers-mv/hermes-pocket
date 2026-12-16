"""Redesign lane `bridge` (PLAN.md §3 C5): B7 GET /search, B8 GET /library/recent,
B9 preview_text on artifact items. tmp_path roots, artifacts and Hermes home only."""

from __future__ import annotations

import logging
import os
from dataclasses import replace

import httpx
import pytest

from conftest import FakeHermes, auth
from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.artifacts import visible_text
from hermes_mobile_bridge.wiki import RootConfig

pytestmark = pytest.mark.anyio

QUERY = "zebracorn"  # never logged


@pytest.fixture
def base(tmp_path):
    b = tmp_path / "roots"
    for name in ("notes", "household"):
        (b / name).mkdir(parents=True)
    return b


@pytest.fixture
def settings(settings, tmp_path, base):
    (tmp_path / "artifacts" / "default").mkdir(parents=True)
    (tmp_path / "artifacts" / "guest").mkdir(parents=True)
    return replace(settings, artifacts_dir=str(tmp_path / "artifacts"),
                   wiki_roots=(RootConfig("notes", str(base / "notes"), owned=True, title="Notes"),
                               RootConfig("household", str(base / "household"), scope="household")))


@pytest.fixture
def fake() -> FakeHermes:
    return FakeHermes(caps_features={"skills_api": True})


@pytest.fixture
def app(settings, store, fake, push, kanban_native):
    async def transport(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/v1/skills"):
            fake.requests.append({"method": "GET", "path": request.url.path})
            if fake.down:
                raise httpx.ConnectError("refused", request=request)
            return httpx.Response(200, json={"object": "list", "data": [
                {"name": "zebracorn-tamer", "description": "Wrangles things", "category": "fun"},
                {"name": "pdf", "description": f"Read PDFs about {QUERY}s", "category": "docs"},
                {"name": "other", "description": "nothing"}]})
        return await fake(request)
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(transport), push_sender=push,
                      kanban_native=kanban_native)


def page(dirpath, name, body, mtime):
    p = dirpath / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body)
    os.utime(p, (mtime, mtime))
    return p


def logs(caplog) -> str:
    """The bridge's own log lines (the test client's httpx logger prints its URLs)."""
    return "\n".join(r.getMessage() for r in caplog.records if r.name.startswith("hermes_mobile_bridge"))


# ------------------------------------------------------------------ B9
def test_b9_visible_text_strips_scripts_styles_head_and_caps():
    html = ("<!doctype html><html><head><title>Hidden title</title><style>body{color:red}</style>"
            "<script>var secret='TOKEN-123';</script></head><body><h1>Weekly&nbsp;report</h1>"
            "<p>Sales <b>up</b><br>3%</p><script type=module>alert(1)</script><noscript>nojs</noscript>"
            "<svg><text>svgtext</text></svg><!-- comment --></body></html>")
    assert visible_text(html) == "Weekly report Sales up 3%"
    assert len(visible_text("<p>" + "word " * 200)) == 200
    assert visible_text("<script>unterminated") == ""
    assert visible_text("") == ""


async def test_b9_library_pages_carry_preview_text(app, client, pair_device, tmp_path):
    token = await pair_device()
    d = tmp_path / "artifacts" / "default"
    p = page(d, "report.html", "<title>Report</title><script>leak()</script><p>Quarterly numbers</p>", 1000)
    items = (await client.get("/library", headers=auth(token))).json()["items"]
    [it] = items
    assert it["preview_text"] == "Quarterly numbers"
    # Cached by mtime: a rewrite with a new mtime is picked up.
    p.write_text("<p>Revised numbers</p>")
    os.utime(p, (2000, 2000))
    [it] = (await client.get("/library", headers=auth(token))).json()["items"]
    assert it["preview_text"] == "Revised numbers"
    # Bounded read: text past the first 64 KB is never looked at.
    p.write_text("<p>" + "a " * 40000 + "TAILMARK</p>")
    os.utime(p, (3000, 3000))
    [it] = (await client.get("/library", headers=auth(token))).json()["items"]
    assert "TAILMARK" not in it["preview_text"] and len(it["preview_text"]) <= 200


# ------------------------------------------------------------------ B7
@pytest.fixture
def corpus(tmp_path, base, monkeypatch):
    d = tmp_path / "artifacts" / "default"
    page(d, "zebracorn-chart.html", "<title>Zebracorn chart</title><p>A chart</p>", 3000)
    page(d, "notes.html", f"<title>Notes</title><p>mentions {QUERY} in passing</p>", 2000)
    page(d, "plain.html", "<title>Plain</title><script>var x='zebracorn';</script><p>nothing</p>", 4000)
    page(tmp_path / "artifacts" / "guest", "guest-zebracorn.html", "<title>Guest zebracorn</title>", 5000)
    page(base / "notes", "ideas.md", f"# Ideas\n\nA {QUERY} sanctuary.\n", 1500)
    page(base / "notes", "zebracorn.md", "# Zebracorn facts\n\nThey are fast.\n", 2500)
    page(base / "household", "shopping.md", f"# Shopping\n\n{QUERY} food\n", 1200)
    home = tmp_path / "hermes-home"
    page(home / "memories", "MEMORY.md", f"The user keeps a {QUERY} named Bo.\n", 1100)
    page(home / "memories", "USER.md", "Likes tea.\n", 1100)
    return tmp_path


async def test_b7_search_types_order_and_shape(client, pair_device, corpus, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    r = await client.get("/search", params={"q": QUERY}, headers=auth(token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["truncated"] is False and body["errors"] == []
    got = [(i["type"], i["id"]) for i in body["items"]]
    # Title hits first (newest first), then the rest newest first. The script-only
    # mention in plain.html is not visible text: no hit; another profile's page: no hit.
    titles = [x for x in got[:3]]
    assert set(titles) == {("artifact", "zebracorn-chart.html"), ("note", got[1][1]), ("skill", "zebracorn-tamer")}
    assert ("artifact", "plain.html") not in got and ("artifact", "guest-zebracorn.html") not in got
    assert ("agent", "memory") in got and ("agent", "user") not in got
    assert ("skill", "pdf") in got and ("skill", "other") not in got
    art = next(i for i in body["items"] if i["id"] == "zebracorn-chart.html")
    assert set(art) == {"type", "id", "title", "snippet", "updated_at", "session_id", "url", "url_expires_at"}
    assert art["url"].startswith("/a/") and art["snippet"] == "A chart" and art["updated_at"] == 3000
    note = next(i for i in body["items"] if i["type"] == "note" and i["title"] == "Ideas")
    assert set(note) == {"type", "id", "title", "snippet", "updated_at", "root", "path"}
    assert QUERY in note["snippet"] and note["root"] == "notes" and note["path"] == "ideas.md"
    mem = next(i for i in body["items"] if i["type"] == "agent")
    assert mem["title"] == "Memory" and QUERY in mem["snippet"]
    assert QUERY not in logs(caplog) and "Ideas" not in logs(caplog)

    only = (await client.get("/search", params={"q": QUERY, "types": "note"}, headers=auth(token))).json()
    assert {i["type"] for i in only["items"]} == {"note"}
    two = (await client.get("/search", params={"q": QUERY, "limit": "2"}, headers=auth(token))).json()
    assert len(two["items"]) == 2 and two["truncated"] is True


async def test_b7_other_profile_sees_its_own(client, pair_device, corpus):
    guest = await pair_device("gina", "guest")
    body = (await client.get("/search", params={"q": QUERY, "types": "artifact,agent"}, headers=auth(guest))).json()
    assert [(i["type"], i["id"]) for i in body["items"]] == [("artifact", "guest-zebracorn.html")]


@pytest.mark.parametrize("params", [{"q": "z"}, {"q": "x" * 201}, {"q": "  "}, {}, {"q": "ok", "types": "nope"},
                                    {"q": "ok", "types": ","}, {"q": "ok", "limit": "0"}, {"q": "ok", "limit": "51"},
                                    {"q": "ok", "limit": "x"}])
async def test_b7_validation_is_400(client, pair_device, params):
    token = await pair_device()
    r = await client.get("/search", params=params, headers=auth(token))
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_request"


async def test_b7_unauthenticated_and_skills_down(client, fake, pair_device, corpus):
    assert (await client.get("/search", params={"q": QUERY})).status_code == 401
    token = await pair_device()
    fake.down = True
    body = (await client.get("/search", params={"q": QUERY}, headers=auth(token))).json()
    assert "skill_unavailable" in body["errors"] and any(i["type"] == "note" for i in body["items"])


# ------------------------------------------------------------------ B8
async def test_b8_recent_is_mixed_newest_first(client, pair_device, corpus):
    token = await pair_device()
    body = (await client.get("/library/recent", headers=auth(token))).json()
    got = [(i["type"], i["updated_at"]) for i in body["items"]]
    assert [t for _, t in got] == sorted((t for _, t in got), reverse=True)
    assert {t for t, _ in got} == {"artifact", "note"}  # skills: no mtime, omitted
    assert got[0] == ("artifact", 4000)
    note = next(i for i in body["items"] if i["type"] == "note")
    assert set(note) == {"type", "id", "title", "preview", "updated_at", "root", "path"}
    art = next(i for i in body["items"] if i["type"] == "artifact")
    assert set(art) == {"type", "id", "title", "preview", "updated_at", "session_id", "url", "url_expires_at"}
    assert art["preview"] == "nothing"  # plain.html's visible text, script stripped
    three = (await client.get("/library/recent", params={"limit": "3"}, headers=auth(token))).json()
    assert [(i["type"], i["updated_at"]) for i in three["items"]] == got[:3]
    for bad in ("0", "41", "x"):
        assert (await client.get("/library/recent", params={"limit": bad}, headers=auth(token))).status_code == 400
    assert (await client.get("/library/recent")).status_code == 401
