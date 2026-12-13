"""WIKI2: POST /wiki/tasks/{key}/done and GET /wiki/search (plan "Wave 2 contracts").

tmp_path roots only. Fixtures are fake; SECRET_TEXT stands in for content."""

from __future__ import annotations

import logging
import os
import stat

import pytest

from conftest import SECRET_TEXT, UPSTREAM_KEY, auth
from hermes_mobile_bridge.config import Settings
from hermes_mobile_bridge.wiki import RootConfig, derived_id, snippet, task_key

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


def w(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode()
    path.write_bytes(data)
    return path


def bump(path):
    os.utime(path, ns=(path.stat().st_mtime_ns + 10**9,) * 2)


def done(client, h, key, value=True, **extra):
    return client.post(f"/wiki/tasks/{key}/done", json={"done": value, **extra}, headers=h)


def byte_diff(a: bytes, b: bytes) -> list[int]:
    assert len(a) == len(b)
    return [i for i in range(len(a)) if a[i] != b[i]]


# ------------------------------------------------------------ done
TRICKY = (
    "---\r\n"
    "title: Weird page\r\n"
    "tags: [a, b]\r\n"
    "unknown_key:   spaced   \r\n"
    "---\r\n"
    "# Heading with - [ ] fake\r\n"
    "\r\n"
    "- [ ] Buy filters\r\n"
    "  * [ ]   Buy   filters   @2026-12-02 09:00! every:tue,fri  \r\n"
    "```\r\n"
    "- [ ] Buy filters\r\n"
    "```\r\n"
    "+ [X] Done thing `- [ ] code` @2026-11-20\r\n"
    "- [ ] Buy filters\r\n"
    "trailing text, no newline, ünïcödé ✓"
)


async def test_done_changes_exactly_one_character_of_the_file(client, pair_device, base):
    h = auth(await pair_device())
    f = w(base / "exercises" / "weird.md", TRICKY)
    os.chmod(f, 0o640)
    pid = derived_id("exercises", "weird.md")
    before = f.read_bytes()
    # the second of three identical "Buy filters" lines outside the fence (index 1)
    key = task_key(pid, "Buy filters", 1)
    r = await done(client, h, key)
    assert r.status_code == 200, r.text
    after = f.read_bytes()
    diff = byte_diff(before, after)
    assert len(diff) == 1
    i = diff[0]
    assert before[i:i + 1] == b" " and after[i:i + 1] == b"x"
    assert after == before.replace(b"  * [ ]   Buy", b"  * [x]   Buy", 1)
    assert stat.S_IMODE(f.stat().st_mode) == 0o640  # mode kept
    body = r.json()
    assert body == {"key": key, "done": True, "changed": True, "page_id": pid, "root": "exercises",
                    "etag": __import__("hashlib").sha256(after).hexdigest()}
    # the key survives the tick: untick it, and the file is byte-identical to the start
    r = await done(client, h, key, False)
    assert r.status_code == 200 and r.json()["changed"] is True
    assert f.read_bytes() == before
    # untick an [X] (uppercase) line: one character again
    kx = task_key(pid, "Done thing `- [ ] code`", 0)
    r = await done(client, h, kx, False)
    assert r.status_code == 200
    d = byte_diff(before, f.read_bytes())
    assert len(d) == 1 and before[d[0]:d[0] + 1] == b"X" and f.read_bytes()[d[0]:d[0] + 1] == b" "
    # no temp file left behind
    assert sorted(p.name for p in f.parent.iterdir()) == ["weird.md"]


async def test_done_in_an_owned_notes_page_keeps_front_matter(client, pair_device, base):
    h = auth(await pair_device())
    page = (await client.post("/wiki/pages", json={"root": "notes", "title": "House",
                                                    "body": "- [ ] Call plumber @2026-12-02 09:00\n"},
                              headers=h)).json()
    f = base / "notes" / "house.md"
    before = f.read_bytes()
    r = await done(client, h, task_key(page["id"], "Call plumber", 0))
    assert r.status_code == 200
    assert len(byte_diff(before, f.read_bytes())) == 1
    # the page etag moved with it: a PUT with the new etag works, with the old one is stale
    assert r.json()["etag"] == (await client.get(f"/wiki/pages/{page['id']}", headers=h)).json()["etag"]


async def test_done_finds_the_line_by_key_after_it_moved(client, pair_device, base):
    h = auth(await pair_device())
    f = w(base / "notes" / "todo.md", "- [ ] One\n- [ ] Two\n")
    pid = derived_id("notes", "todo.md")
    key = task_key(pid, "Two", 0)
    assert key in [t["key"] for t in (await client.get("/wiki/tasks?undated=1", headers=h)).json()["items"]]
    f.write_text("# Moved around\n\n- [ ] Zero\n- [ ] Two\n- [ ] One\n")  # a hand edit
    bump(f)
    r = await done(client, h, key)
    assert r.status_code == 200 and r.json()["changed"] is True
    assert f.read_text() == "# Moved around\n\n- [ ] Zero\n- [x] Two\n- [ ] One\n"


async def test_done_is_a_no_op_when_already_in_that_state(client, pair_device, base):
    h = auth(await pair_device())
    f = w(base / "notes" / "todo.md", "- [x] Done\n- [ ] Open\n")
    pid = derived_id("notes", "todo.md")
    st = f.stat()
    for key, value in ((task_key(pid, "Done", 0), True), (task_key(pid, "Open", 0), False)):
        r = await done(client, h, key, value)
        assert r.status_code == 200 and r.json()["changed"] is False
    st2 = f.stat()
    assert (st2.st_ino, st2.st_mtime_ns) == (st.st_ino, st.st_mtime_ns)  # not even rewritten


async def test_done_409_task_moved_when_the_words_changed(client, pair_device, base):
    h = auth(await pair_device())
    f = w(base / "notes" / "todo.md", "- [ ] Buy filters\n")
    pid = derived_id("notes", "todo.md")
    key = task_key(pid, "Buy filters", 0)
    await client.get("/wiki/tasks?undated=1", headers=h)  # the phone synced this key
    f.write_text("- [ ] Buy two filters\n")
    bump(f)
    before = f.read_bytes()
    r = await done(client, h, key)
    assert r.status_code == 409
    assert r.json() == {"error": {"code": "task_moved", "message": r.json()["error"]["message"]}, "page_id": pid}
    assert f.read_bytes() == before
    # a bridge that never saw the key (restart) still answers 409 when the phone names the page
    client._transport.app.state.bridge.wiki._seen_keys.clear()
    assert (await done(client, h, key)).status_code == 404
    r = await done(client, h, key, page_id=pid)
    assert r.status_code == 409 and r.json()["page_id"] == pid


async def test_done_unknown_bad_key_bad_body(client, pair_device, base):
    h = auth(await pair_device())
    w(base / "notes" / "todo.md", "- [ ] One\n")
    r = await done(client, h, "tk_0123456789abcdef")
    assert r.status_code == 404 and r.json()["error"]["code"] == "task_not_found"
    assert (await done(client, h, "not-a-key")).status_code == 404
    key = task_key(derived_id("notes", "todo.md"), "One", 0)
    for bad in ({"done": "yes"}, {"done": 1}, {}, {"done": True, "page_id": 7}):
        r = await client.post(f"/wiki/tasks/{key}/done", json=bad, headers=h)
        assert r.status_code == 400, bad
    r = await client.post(f"/wiki/tasks/{key}/done", content=b"nope", headers=h)
    assert r.status_code == 400
    # page_id naming a page that doesn't exist (or isn't the caller's) is still 404
    r = await done(client, h, "tk_0123456789abcdef", page_id="ph_0000000000000000")
    assert r.status_code == 404


async def test_done_in_a_read_only_root_is_403_and_untouched(client, pair_device, base):
    h = auth(await pair_device())
    f = w(base / "research" / "r.md", "- [ ] Read paper\n")
    before = f.read_bytes()
    r = await done(client, h, task_key(derived_id("research", "r.md"), "Read paper", 0))
    assert r.status_code == 403 and r.json()["error"]["code"] == "read_only_root"
    assert f.read_bytes() == before


async def test_done_through_a_symlinked_page_is_403(client, pair_device, base):
    h = auth(await pair_device())
    real = w(base / "recipes" / "soup.md", "- [ ] buy leeks\n")
    (base / "notes" / "soup-link.md").symlink_to(real)
    key = task_key(derived_id("notes", "soup-link.md"), "buy leeks", 0)
    r = await done(client, h, key)
    assert r.status_code == 403 and r.json()["error"]["code"] == "read_only_page"
    assert real.read_text() == "- [ ] buy leeks\n"


async def test_done_profile_isolation(client, pair_device, base):
    a = auth(await pair_device("alice"))
    b = auth(await pair_device("bob", profile="bob", name="bobs-phone"))
    mine = w(base / "notes" / "todo.md", "- [ ] private thing\n")
    soup = w(base / "recipes" / "soup.md", "- [ ] buy leeks\n")
    k_mine = task_key(derived_id("notes", "todo.md"), "private thing", 0)
    await client.get("/wiki/tasks?undated=1", headers=a)  # a has seen the key
    r = await done(client, b, k_mine)
    assert r.status_code == 404
    r = await done(client, b, k_mine, page_id=derived_id("notes", "todo.md"))
    assert r.status_code == 404  # not 409: b can't learn a's page exists
    assert mine.read_text() == "- [ ] private thing\n"
    r = await done(client, b, task_key(derived_id("recipes", "soup.md"), "buy leeks", 0))
    assert r.status_code == 200 and soup.read_text() == "- [x] buy leeks\n"


async def test_done_writes_under_the_page_lock(client, pair_device, base, monkeypatch):
    """Ticking re-reads the file under the store lock: a hand edit between the phone's
    sync and the tick is preserved, and the tick lands on the right line."""
    h = auth(await pair_device())
    f = w(base / "notes" / "todo.md", "- [ ] A\n- [ ] B\n")
    pid = derived_id("notes", "todo.md")
    ws = client._transport.app.state.bridge.wiki
    real_scan = ws._scan
    edited = {"done": False}

    def scan_then_edit(r):
        out = real_scan(r)
        if not edited["done"] and r.id == "notes":
            edited["done"] = True  # an agent edit lands after the scan, before the write
            f.write_text("- [ ] New first line\n- [ ] A\n- [ ] B\n")
            bump(f)
        return out

    monkeypatch.setattr(ws, "_scan", scan_then_edit)
    r = await done(client, h, task_key(pid, "B", 0))
    assert r.status_code == 200
    assert f.read_text() == "- [ ] New first line\n- [ ] A\n- [x] B\n"


# ------------------------------------------------------------ search
async def seed(base):
    w(base / "notes" / "boiler.md", "---\nid: pg_AAAAAAAAAAAAAAAA\ntitle: Boiler\n---\nService the boiler in May.\n")
    w(base / "notes" / "house" / "garden.md", "# Garden\n\nThe Boiler cupboard key is in the shed.\n")
    w(base / "recipes" / "soup.md", "# Leek soup\n\n" + "filler words " * 40 + "add the BOILED leeks " +
      "more filler " * 40)
    w(base / "research" / "heat-pumps.md", "---\ntags: [energy]\n---\n# Heat pumps\n\nvs a gas boiler.\n")
    w(base / "exercises" / "nothing.md", "# Nothing here\n")
    w(base / "notes" / "boilerplate" / "x.md", "# X\n")  # a folder titled "boilerplate"


async def test_search_across_all_roots_case_insensitive(client, pair_device, base):
    h = auth(await pair_device())
    await seed(base)
    r = await client.get("/wiki/search?q=BoIl", headers=h)
    assert r.status_code == 200
    body = r.json()
    got = [(i["root"], i["path"], i["title"]) for i in body["items"]]
    # title hits first (root order, then path), then body hits
    assert got == [("notes", "boiler.md", "Boiler"), ("notes", "boilerplate", "boilerplate"),
                   ("notes", "house/garden.md", "Garden"), ("recipes", "soup.md", "Leek soup"),
                   ("research", "heat-pumps.md", "Heat pumps")]
    assert body["count"] == 5 and body["truncated"] is False
    first = body["items"][0]
    assert first == {"id": "pg_AAAAAAAAAAAAAAAA", "root": "notes", "title": "Boiler", "path": "boiler.md",
                     "snippet": "Service the boiler in May."}
    assert body["items"][1]["folder"] is True
    soup = body["items"][3]
    assert len(soup["snippet"]) <= 160 and "BOILED" in soup["snippet"]
    assert soup["snippet"].startswith("…") and soup["snippet"].endswith("…")
    assert all(len(i["snippet"]) <= 160 for i in body["items"])
    # front matter is not searched
    assert (await client.get("/wiki/search?q=energy", headers=h)).json()["count"] == 0


async def test_search_root_filter_limit_and_validation(client, pair_device, base):
    h = auth(await pair_device())
    await seed(base)
    for i in range(230):
        w(base / "exercises" / f"e{i:03}.md", f"# Ex {i}\nzebra\n")
    r = (await client.get("/wiki/search?q=boil&root=research", headers=h)).json()
    assert [i["root"] for i in r["items"]] == ["research"]
    r = (await client.get("/wiki/search?q=zebra", headers=h)).json()
    assert len(r["items"]) == 50 and r["count"] == 230 and r["truncated"] is True
    r = (await client.get("/wiki/search?q=zebra&limit=5", headers=h)).json()
    assert len(r["items"]) == 5
    r = (await client.get("/wiki/search?q=zebra&limit=1000", headers=h)).json()
    assert len(r["items"]) == 200  # capped
    for bad in ("", "?q=", "?q=a", "?q=%20a%20", "?q=ab&limit=0", "?q=ab&limit=x", "?q=ab&limit=-1",
                "?q=" + "a" * 201):
        res = await client.get("/wiki/search" + bad, headers=h)
        assert res.status_code == 400, bad
        assert res.json()["error"]["code"] == "invalid_request"
    assert (await client.get("/wiki/search?q=ab&root=nope", headers=h)).status_code == 404


async def test_search_is_served_from_the_scan_cache(client, pair_device, base):
    h = auth(await pair_device())
    await seed(base)
    ws = client._transport.app.state.bridge.wiki
    await client.get("/wiki/tree?root=notes", headers=h)
    await client.get("/wiki/search?q=boil", headers=h)
    reads = ws.reads
    await client.get("/wiki/search?q=leek", headers=h)
    assert ws.reads == reads
    f = base / "exercises" / "nothing.md"
    f.write_text("# Nothing here\nnow a boiler\n")
    bump(f)
    r = (await client.get("/wiki/search?q=boil&root=exercises", headers=h)).json()
    assert [i["path"] for i in r["items"]] == ["nothing.md"] and ws.reads == reads + 1


async def test_search_profile_isolation(client, pair_device, base):
    await pair_device("alice")
    b = auth(await pair_device("bob", profile="bob", name="bobs-phone"))
    await seed(base)
    r = (await client.get("/wiki/search?q=boil", headers=b)).json()
    assert [i["root"] for i in r["items"]] == ["recipes"]
    assert (await client.get("/wiki/search?q=boil&root=notes", headers=b)).status_code == 404


def test_snippet_rules():
    assert snippet("short  text\n\nhere", "text") == "short text here"
    long = "a " * 200 + "NEEDLE" + " b" * 200
    s = snippet(long, "needle")
    assert len(s) == 160 and "NEEDLE" in s and s.startswith("…") and s.endswith("…")
    s = snippet("NEEDLE" + " b" * 200, "needle")
    assert s.startswith("NEEDLE") and s.endswith("…") and len(s) == 160
    s = snippet("a " * 200 + "NEEDLE", "needle")
    assert s.endswith("NEEDLE") and s.startswith("…") and len(s) == 160
    assert len(snippet("x" * 500, None)) == 160
    s = snippet("ß" * 300 + " Strasse", "strasse")  # casefold-only matches still give a snippet
    assert len(s) <= 160


async def test_unpaired_is_401(client):
    for method, path in (("POST", "/wiki/tasks/tk_0123456789abcdef/done"), ("GET", "/wiki/search?q=ab")):
        assert (await client.request(method, path, json={"done": True})).status_code == 401
        assert (await client.request(method, path, json={"done": True},
                                     headers=auth("not-a-token"))).status_code == 401


# ------------------------------------------------------------ redaction
async def test_logs_never_carry_q_titles_snippets_paths_or_keys(client, pair_device, base, caplog):
    caplog.set_level(logging.DEBUG)
    h = auth(await pair_device())
    secret_q = SECRET_TEXT[:12]
    w(base / "notes" / f"{SECRET_TEXT.lower()}.md", f"# Title {SECRET_TEXT}\n- [ ] {SECRET_TEXT}\n")
    w(base / "research" / "r.md", f"# R\nbody {SECRET_TEXT}\n- [ ] {SECRET_TEXT} too\n")
    pid = derived_id("notes", f"{SECRET_TEXT.lower()}.md")
    key = task_key(pid, SECRET_TEXT, 0)
    ro_key = task_key(derived_id("research", "r.md"), f"{SECRET_TEXT} too", 0)
    r = await client.get(f"/wiki/search?q={secret_q}", headers=h)
    assert r.status_code == 200 and r.json()["count"] == 2
    await client.get(f"/wiki/search?q={secret_q}&root=research&limit=3", headers=h)
    await client.get("/wiki/search?q=x", headers=h)  # 400
    assert (await done(client, h, key)).status_code == 200
    assert (await done(client, h, key, False)).status_code == 200
    assert (await done(client, h, ro_key)).status_code == 403
    assert (await done(client, h, "tk_0123456789abcdef")).status_code == 404
    (base / "notes" / f"{SECRET_TEXT.lower()}.md").write_text(f"- [ ] {SECRET_TEXT} edited\n")
    bump(base / "notes" / f"{SECRET_TEXT.lower()}.md")
    assert (await done(client, h, key)).status_code == 409
    # Everything but httpx's own client-side "HTTP Request: <url>" line (that's the
    # test's client, not the bridge; the bridge's access line logs the path only).
    logged = "\n".join(r.getMessage() + " " + repr(r.args) for r in caplog.records if r.name != "httpx")
    assert "path=/wiki/search " in logged and "path=/wiki/tasks/<key>/done " in logged
    assert "op=search" in logged and "op=done" in logged
    for needle in (SECRET_TEXT, SECRET_TEXT.lower(), secret_q, key, ro_key, key[3:], "Title"):
        assert needle not in logged, needle
