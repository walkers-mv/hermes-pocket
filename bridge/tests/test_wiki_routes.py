"""WIKI1 tasks 11-13 + 17: wiki routes (wire details, items 1-5).

tmp_path roots only. Fixtures are fake; SECRET_TEXT stands in for content."""

from __future__ import annotations

import hashlib
import logging
import os
import subprocess

import httpx
import pytest

from conftest import SECRET_TEXT, UPSTREAM_KEY, auth
from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.config import Settings
from hermes_mobile_bridge.wiki import RootConfig, derived_id, task_key

pytestmark = pytest.mark.anyio


@pytest.fixture
def base(tmp_path):
    b = tmp_path / "roots"
    for name in ("notes", "exercises", "recipes", "research"):
        (b / name).mkdir(parents=True)
    return b


@pytest.fixture
def settings(tmp_path, base):  # overrides conftest: the same bridge + four tmp roots
    return Settings(hermes_api_url="http://hermes.test", hermes_api_key=UPSTREAM_KEY,
                    db_path=str(tmp_path / "bridge.db"), multiplex_profiles=True,
                    wiki_roots=(RootConfig("notes", str(base / "notes"), owned=True, title="Notes"),
                                RootConfig("exercises", str(base / "exercises")),
                                RootConfig("recipes", str(base / "recipes"), scope="household"),
                                RootConfig("research", str(base / "research"), writable=False)))


def w(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def bump(path):
    os.utime(path, ns=(path.stat().st_mtime_ns + 10**9,) * 2)


async def test_unpaired_is_401_everywhere(client):
    calls = [("GET", "/wiki/roots"), ("GET", "/wiki/tree?root=notes"), ("GET", "/wiki/pages/ph_0000000000000000"),
             ("POST", "/wiki/pages"), ("PUT", "/wiki/pages/ph_0000000000000000"),
             ("POST", "/wiki/pages/ph_0000000000000000/move"), ("DELETE", "/wiki/pages/ph_0000000000000000"),
             ("GET", "/wiki/tasks")]
    for method, path in calls:
        r = await client.request(method, path, json={})
        assert r.status_code == 401, (method, path)
        r = await client.request(method, path, json={}, headers=auth("not-a-token"))
        assert r.status_code == 401, (method, path)


async def test_roots_shape_and_git_dirty(client, pair_device, base):
    git = ["git", "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-C", str(base / "recipes")]
    subprocess.run(["git", "init", "-q", str(base / "recipes")], check=True)
    w(base / "recipes" / "a.md", "# A\n")
    subprocess.run([*git, "add", "a.md"], check=True)
    subprocess.run([*git, "commit", "-qm", "x"], check=True)
    w(base / "recipes" / "a.md", "# A changed\n")
    w(base / "recipes" / "new.md", "# New\n")
    tok = await pair_device()
    r = await client.get("/wiki/roots", headers=auth(tok))
    assert r.status_code == 200
    items = {i["id"]: i for i in r.json()["items"]}
    assert list(items) == ["notes", "exercises", "recipes", "research"]
    assert items["notes"] == {"id": "notes", "title": "Notes", "scope": "personal", "writable": True}
    assert items["recipes"]["scope"] == "household" and items["recipes"]["git"] == {"dirty": 2}
    assert items["research"]["writable"] is False and "git" not in items["research"]


async def test_crud_round_trip(client, pair_device, base):
    tok = await pair_device()
    h = auth(tok)
    r = await client.post("/wiki/pages", json={"root": "notes", "title": "House", "body": "hi\n"}, headers=h)
    assert r.status_code == 201, r.text
    page = r.json()
    assert set(page) >= {"id", "title", "parent_id", "root", "writable", "body", "etag", "created_at",
                         "updated_at", "path"}
    assert page["root"] == "notes" and page["writable"] is True and page["body"] == "hi\n"
    assert r.headers["etag"].strip('"') == page["etag"]
    r = await client.post("/wiki/pages", json={"title": "Boiler", "parent_id": page["id"]}, headers=h)
    child = r.json()
    tree = (await client.get("/wiki/tree?root=notes", headers=h)).json()
    assert tree["root"] == "notes" and tree["writable"] is True and tree["count"] == 2
    assert tree["sync_conflicts"] == []
    top = tree["items"][0]
    assert (top["id"], top["path"], top["children"][0]["id"], top["children"][0]["path"]) == \
        (page["id"], "house.md", child["id"], "house/boiler.md")
    got = await client.get(f"/wiki/pages/{page['id']}", headers=h)
    assert got.status_code == 200 and got.headers["etag"].strip('"') == got.json()["etag"]
    # PUT needs If-Match
    r = await client.put(f"/wiki/pages/{page['id']}", json={"body": "new\n"}, headers=h)
    assert r.status_code == 428
    r = await client.put(f"/wiki/pages/{page['id']}", json={"body": "new\n"},
                         headers={**h, "If-Match": '"' + "0" * 64 + '"'})
    assert r.status_code == 409 and r.json()["error"]["code"] == "stale"
    assert r.json()["etag"] == page["etag"]
    r = await client.put(f"/wiki/pages/{page['id']}", json={"body": "new\n", "title": "Home"},
                         headers={**h, "If-Match": f'"{page["etag"]}"'})
    assert r.status_code == 200 and r.json()["body"] == "new\n" and r.json()["title"] == "Home"
    assert r.headers["etag"].strip('"') == r.json()["etag"] != page["etag"]
    # move: to the top level, then reorder
    r = await client.post(f"/wiki/pages/{child['id']}/move", json={"parent_id": None, "index": 0}, headers=h)
    assert r.status_code == 200 and r.json()["parent_id"] is None
    assert [i["title"] for i in (await client.get("/wiki/tree?root=notes", headers=h)).json()["items"]] == \
        ["Boiler", "Home"]
    r = await client.post(f"/wiki/pages/{child['id']}/move", json={"parent_id": child["id"]}, headers=h)
    assert r.status_code == 400 and r.json()["error"]["code"] == "move_cycle"
    # delete -> trash
    r = await client.delete(f"/wiki/pages/{child['id']}", headers=h)
    assert r.status_code == 204
    assert (await client.get(f"/wiki/pages/{child['id']}", headers=h)).status_code == 404
    assert (await client.delete(f"/wiki/pages/{child['id']}", headers=h)).status_code == 404
    assert list((base / "notes" / ".trash" / "notes").iterdir())


async def test_bad_requests(client, pair_device):
    h = auth(await pair_device())
    assert (await client.get("/wiki/tree?root=nope", headers=h)).json()["error"]["code"] == "root_not_found"
    assert (await client.get("/wiki/tree", headers=h)).status_code == 400
    r = await client.post("/wiki/pages", json={"root": "notes"}, headers=h)
    assert r.status_code == 400
    r = await client.post("/wiki/pages", content=b"not json", headers={**h, "Content-Type": "application/json"})
    assert r.status_code == 400
    r = await client.post("/wiki/pages", json={"root": "notes", "title": "x" * 300}, headers=h)
    assert r.status_code == 400
    r = await client.get("/wiki/tasks?from=12/01/2026", headers=h)
    assert r.status_code == 400


async def test_read_only_root_is_403_and_untouched(client, pair_device, base):
    f = w(base / "research" / "topic.md", "---\ntags: [ml]\n---\n# Topic\nSee [[other]].\n")
    before = (f.read_bytes(), f.stat().st_mtime_ns)
    h = auth(await pair_device())
    tree = (await client.get("/wiki/tree?root=research", headers=h)).json()
    assert tree["writable"] is False
    pid = tree["items"][0]["id"]
    page = (await client.get(f"/wiki/pages/{pid}", headers=h)).json()
    assert page["writable"] is False
    for method, path, body, extra in [
        ("POST", "/wiki/pages", {"root": "research", "title": "New"}, {}),
        ("PUT", f"/wiki/pages/{pid}", {"body": "x"}, {"If-Match": f'"{page["etag"]}"'}),
        ("POST", f"/wiki/pages/{pid}/move", {"parent_id": None, "index": 0}, {}),
        ("DELETE", f"/wiki/pages/{pid}", None, {}),
    ]:
        r = await client.request(method, path, json=body, headers={**h, **extra})
        assert r.status_code == 403, (method, path)
        assert r.json()["error"]["code"] == "read_only_root"
    # the device stays paired: 403 is not an auth failure
    assert (await client.get("/wiki/roots", headers=h)).status_code == 200
    assert (f.read_bytes(), f.stat().st_mtime_ns) == before
    assert sorted(p.name for p in (base / "research").iterdir()) == ["topic.md"]


async def test_disabled_wiki_is_503_and_health_says_so(tmp_path, store, fake, push):
    s = Settings(hermes_api_url="http://hermes.test", hermes_api_key=UPSTREAM_KEY,
                 db_path=str(tmp_path / "bridge.db"), multiplex_profiles=True)
    app = create_app(s, store=store, upstream_transport=httpx.MockTransport(fake), push_sender=push)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bridge") as c:
        u = store.get_or_create_user("alice")
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600),
                                           "device_name": "p"})).json()["token"]
        for path in ("/wiki/roots", "/wiki/tree?root=notes", "/wiki/tasks"):
            r = await c.get(path, headers=auth(tok))
            assert r.status_code == 503 and r.json()["error"]["code"] == "wiki_unavailable"
        health = (await c.get("/health", headers=auth(tok))).json()
        assert health["wiki"] == {"available": False, "reason": "disabled"}


async def test_health_reports_wiki_available(client, pair_device):
    health = (await client.get("/health", headers=auth(await pair_device()))).json()
    assert health["wiki"] == {"available": True, "reason": None}


# ------------------------------------------------------------ task 12: profiles
async def test_profile_isolation(client, pair_device, base):
    a = auth(await pair_device("alice"))
    b = auth(await pair_device("bob", profile="bob", name="bobs-phone"))
    mine = (await client.post("/wiki/pages", json={"root": "notes", "title": "Diary"}, headers=a)).json()
    w(base / "notes" / "todo.md", "- [ ] private thing @2026-12-01\n")
    w(base / "recipes" / "soup.md", "- [ ] buy leeks @2026-12-01\n")
    assert [i["id"] for i in (await client.get("/wiki/roots", headers=b)).json()["items"]] == ["recipes"]
    assert (await client.get("/wiki/tree?root=notes", headers=b)).status_code == 404
    for method, path, body, extra in [
        ("GET", f"/wiki/pages/{mine['id']}", None, {}),
        ("PUT", f"/wiki/pages/{mine['id']}", {"body": "x"}, {"If-Match": f'"{mine["etag"]}"'}),
        ("POST", f"/wiki/pages/{mine['id']}/move", {"parent_id": None, "index": 0}, {}),
        ("DELETE", f"/wiki/pages/{mine['id']}", None, {}),
        ("POST", "/wiki/pages", {"root": "notes", "title": "Sneaky"}, {}),
        ("POST", "/wiki/pages", {"title": "Sneaky", "parent_id": mine["id"]}, {}),
    ]:
        r = await client.request(method, path, json=body, headers={**b, **extra})
        assert r.status_code == 404, (method, path)
    assert (base / "notes" / "diary.md").exists() and not (base / "notes" / "sneaky.md").exists()
    texts_b = [t["text"] for t in (await client.get("/wiki/tasks", headers=b)).json()["items"]]
    assert texts_b == ["buy leeks"]
    texts_a = [t["text"] for t in (await client.get("/wiki/tasks", headers=a)).json()["items"]]
    assert sorted(texts_a) == ["buy leeks", "private thing"]
    # household is shared: bob can edit the recipe
    soup = (await client.get("/wiki/tree?root=recipes", headers=b)).json()["items"][0]
    page = (await client.get(f"/wiki/pages/{soup['id']}", headers=b)).json()
    r = await client.put(f"/wiki/pages/{soup['id']}", json={"body": "- [x] buy leeks @2026-12-01\n"},
                         headers={**b, "If-Match": f'"{page["etag"]}"'})
    assert r.status_code == 200


# ------------------------------------------------------------ task 17: tasks
async def test_tasks_route_filters_and_follows_hand_edits(client, pair_device, base):
    h = auth(await pair_device())
    w(base / "notes" / "house.md", "# House\n- [ ] Buy filters\n- [ ] Call plumber @2026-12-02 09:00\n")
    w(base / "notes" / "house" / "garden.md", "- [x] Mow @2026-11-20\n- [ ] Plant @2026-12-20\n")
    w(base / "exercises" / "habit.md", "- [ ] Exercise @2026-12-02 every:tue,fri\n- [ ] Odd @2026-02-30\n")
    w(base / "notes" / ".trash" / "notes" / "1-old" / "old.md", "- [ ] Trashed @2026-12-02\n")
    w(base / "research" / "r.md", "```\n- [ ] fenced @2026-12-02\n```\n")
    r = await client.get("/wiki/tasks", headers=h)
    body = r.json()
    assert r.status_code == 200 and body["warnings"] == 1
    assert [t["text"] for t in body["items"]] == ["Mow", "Exercise", "Call plumber", "Plant"]
    plumber = body["items"][2]
    house_id = derived_id("notes", "house.md")
    assert plumber == {"key": task_key(house_id, "Call plumber", 0), "line": 2, "text": "Call plumber",
                       "done": False, "date": "2026-12-02", "time": "09:00", "alarm": False, "every": None,
                       "weekdays": None, "indent": 0, "page_id": house_id, "page_title": "House",
                       "root": "notes", "scope": "personal"}
    assert body["items"][1]["weekdays"] == ["tue", "fri"] and body["items"][1]["root"] == "exercises"
    q = (await client.get("/wiki/tasks?from=2026-12-01&to=2026-12-10&open=1", headers=h)).json()
    assert [t["text"] for t in q["items"]] == ["Exercise", "Call plumber"] and q["count"] == 2
    u = (await client.get("/wiki/tasks?open=1&undated=1&root=notes", headers=h)).json()
    assert [t["text"] for t in u["items"]] == ["Call plumber", "Plant", "Buy filters"]
    # one scan: a second call reads no file
    ws = client._transport.app.state.bridge.wiki
    reads = ws.reads
    await client.get("/wiki/tasks", headers=h)
    assert ws.reads == reads
    # a hand edit to a marker shows on the next call
    f = base / "notes" / "house.md"
    f.write_text("# House\n- [ ] Buy filters @2026-12-05 18:30!\n")
    bump(f)
    got = (await client.get("/wiki/tasks?from=2026-12-05&to=2026-12-05", headers=h)).json()["items"]
    assert [(t["text"], t["time"], t["alarm"], t["key"]) for t in got] == \
        [("Buy filters", "18:30", True, task_key(house_id, "Buy filters", 0))]


# ------------------------------------------------------------ task 13 (+17): redaction
async def test_logs_never_carry_titles_bodies_task_text_or_file_names(client, pair_device, base, caplog):
    caplog.set_level(logging.DEBUG)
    h = auth(await pair_device())
    title = f"Title {SECRET_TEXT}"
    page = (await client.post("/wiki/pages", json={"root": "notes", "title": title,
                                                    "body": f"{SECRET_TEXT}\n- [ ] {SECRET_TEXT} @2026-12-01\n"},
                              headers=h)).json()
    w(base / "recipes" / f"{SECRET_TEXT.lower()}.md", f"# {SECRET_TEXT}\n")
    w(base / "recipes" / f"x.sync-conflict-{SECRET_TEXT}.md", "c\n")
    await client.get("/wiki/roots", headers=h)
    await client.get("/wiki/tree?root=notes", headers=h)
    tree = (await client.get("/wiki/tree?root=recipes", headers=h)).json()
    await client.get(f"/wiki/pages/{page['id']}", headers=h)
    upd = await client.put(f"/wiki/pages/{page['id']}", json={"body": f"more {SECRET_TEXT}", "title": title + "!"},
                           headers={**h, "If-Match": f'"{page["etag"]}"'})
    await client.put(f"/wiki/pages/{page['id']}", json={"body": SECRET_TEXT},
                     headers={**h, "If-Match": f'"{page["etag"]}"'})  # stale
    await client.post(f"/wiki/pages/{page['id']}/move", json={"parent_id": None, "root": "recipes"}, headers=h)
    await client.get("/wiki/tasks?undated=1", headers=h)
    rid = tree["items"][0]["id"]
    await client.post("/wiki/pages", json={"root": "research", "title": title}, headers=h)  # 403
    await client.delete(f"/wiki/pages/{rid}", headers=h)
    assert upd.status_code == 200
    slug = "title-" + SECRET_TEXT.lower()
    logged = "\n".join(r.getMessage() + " " + repr(r.args) for r in caplog.records)
    assert "wiki" in logged  # the routes do log (metadata)
    for needle in (SECRET_TEXT, SECRET_TEXT.lower(), slug, "sync-conflict"):
        assert needle not in logged, needle
