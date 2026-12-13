"""WIKI1 tasks 2-10, 14: the file store (tmp_path roots only; fixtures are fake)."""

from __future__ import annotations

import hashlib
import os
import re

import pytest

from hermes_mobile_bridge import wiki
from hermes_mobile_bridge.wiki import (Audience, MoveCycle, NotFound, ReadOnlyRoot, RootConfig, Stale,
                                       TooLarge, WikiError, WikiStore, derived_id, new_id, page_title,
                                       parse_page, render_page)


# ------------------------------------------------------------ task 2: front matter
def test_round_trip_is_byte_identical_with_unknown_keys_and_crlf():
    text = "---\r\nzeta: 1\r\ntitle: Boiler\r\naffine_id: abc\r\ntags:\r\n  - a\r\n---\r\n# Boiler\r\nbody\r\n"
    p = parse_page(text)
    assert p.meta == {"zeta": "1", "title": "Boiler", "affine_id": "abc", "tags": ""}
    assert p.keys == ["zeta", "title", "affine_id", "tags"]
    assert p.body == "# Boiler\r\nbody\r\n"
    assert render_page(p) == text


def test_no_front_matter_is_all_body():
    for text in ("# Hi\nthere\n", "", "--- not front matter\n", "---\nunclosed: yes\n"):
        p = parse_page(text)
        assert p.meta == {} and p.body == text and render_page(p) == text


def test_a_rule_inside_the_body_is_not_front_matter():
    text = "# Title\n\n---\nkey: value\n---\n"
    p = parse_page(text)
    assert p.meta == {} and p.body == text


def test_set_meta_changes_only_that_line_and_appends_new_keys():
    text = "---\ntitle: Old\nweird line\nx: 1\n---\nbody"
    p = parse_page(text).with_meta("title", "New").with_meta("id", "pg_aaaaaaaaaaaaaaaa")
    assert render_page(p) == "---\ntitle: New\nweird line\nx: 1\nid: pg_aaaaaaaaaaaaaaaa\n---\nbody"
    q = parse_page("body only\n").with_meta("id", "pg_x")
    assert render_page(q) == "---\nid: pg_x\n---\nbody only\n"


def test_with_body_keeps_front_matter_bytes():
    text = "---\r\nb: 2\r\na: 1\r\n---\r\nold"
    assert render_page(parse_page(text).with_body("new")) == "---\r\nb: 2\r\na: 1\r\n---\r\nnew"


# ------------------------------------------------------------ task 3: title + ids
def test_title_rules():
    assert page_title(parse_page("---\ntitle: 'Quoted'\n---\n# H\n"), "stem") == "Quoted"
    assert page_title(parse_page("intro\n# Heading one\n# two\n"), "stem") == "Heading one"
    assert page_title(parse_page("```\n# not a heading\n```\nplain\n"), "my-stem") == "my-stem"
    assert page_title(parse_page("no heading\n"), "my-stem") == "my-stem"


def test_derived_ids_are_stable_and_distinct():
    a = derived_id("recipes", "soup.md")
    assert a == derived_id("recipes", "soup.md")
    assert a != derived_id("recipes", "stew.md") != derived_id("notes", "soup.md")
    assert a == "ph_" + hashlib.sha256(b"recipes/soup.md").hexdigest()[:16]
    assert re.fullmatch(r"^pg_[A-Za-z0-9_-]{16}$", new_id())
    assert new_id() != new_id()


# ------------------------------------------------------------------ fixtures
AUD = Audience("default")
NOW = 1764316800.0


def w(path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


@pytest.fixture
def roots(tmp_path):
    base = tmp_path / "roots"
    for name in ("notes", "exercises", "recipes", "research"):
        (base / name).mkdir(parents=True)
    return {
        "base": base,
        "cfg": (RootConfig("notes", str(base / "notes"), owned=True),
                RootConfig("exercises", str(base / "exercises")),
                RootConfig("recipes", str(base / "recipes"), scope="household"),
                RootConfig("research", str(base / "research"), writable=False)),
    }


@pytest.fixture
def ws(roots, store):
    return WikiStore(roots["cfg"], store, clock=lambda: NOW)


def titles(items):
    return [(i["title"], titles(i["children"])) if i["children"] else i["title"] for i in items]


def find(items, title):
    for i in items:
        if i["title"] == title:
            return i
        got = find(i["children"], title)
        if got:
            return got
    return None


def snapshot(d):
    """Every file under d: relative path -> (bytes, mode, mtime_ns)."""
    out = {}
    for p in sorted(d.rglob("*")):
        if p.is_file() and not p.is_symlink():
            st = p.stat()
            out[str(p.relative_to(d))] = (p.read_bytes(), st.st_mode, st.st_mtime_ns)
    return out


# ------------------------------------------------------------ task 4: scan -> tree
def test_tree_is_the_folder_structure_with_ignored_entries(roots, ws, tmp_path):
    r = roots["base"] / "recipes"
    w(r / "soup.md", "# Leek soup\n")
    w(r / "bread.md", "plain text\n")                 # title falls back to the stem
    w(r / "mains" / "stew.md", "---\ntitle: Beef stew\n---\nbody\n")
    w(r / "mains" / "pie.md", "# Pie\n")
    w(r / "house.md", "# House\n")
    w(r / "house" / "boiler.md", "# Boiler\n")        # <stem>.md + <stem>/ = one node
    w(r / ".obsidian" / "x.md", "# hidden\n")
    w(r / ".git" / "HEAD.md", "# hidden\n")
    w(r / ".stversions" / "old.md", "# hidden\n")
    w(r / "photo.png", "png")
    w(r / "notes.txt", "txt")
    w(r / "soup.sync-conflict-20261128-101010-ABCDEFG.md", "# conflict\n")
    outside = w(tmp_path / "outside" / "evil.md", "# outside\n")
    (r / "evil.md").symlink_to(outside)
    tree = ws.tree(AUD, "recipes")
    assert tree["root"] == "recipes" and tree["writable"] is True
    assert titles(tree["items"]) == ["bread", ("House", ["Boiler"]), "Leek soup", ("mains", ["Beef stew", "Pie"])]
    mains = find(tree["items"], "mains")
    assert mains["folder"] is True and mains["path"] == "mains"
    assert find(tree["items"], "Pie")["path"] == "mains/pie.md"
    assert "folder" not in find(tree["items"], "House")
    assert tree["count"] == 7
    assert tree["sync_conflicts"] == [{"path": "soup.sync-conflict-20261128-101010-ABCDEFG.md"}]
    assert tree["external"] == [{"path": "evil.md"}]
    assert all(set(i) >= {"id", "title", "order", "updated_at", "path", "children"} for i in tree["items"])


def test_reads_never_modify_files(roots, ws):
    r = roots["base"] / "exercises"
    w(r / "a.md", "# A\n- [ ] x @2026-12-01\n")
    w(r / "d" / "b.md", "no front matter\n")
    before = snapshot(roots["base"])
    tree = ws.tree(AUD, "exercises")
    for root in ("notes", "exercises", "recipes", "research"):
        ws.tree(AUD, root)
    ws.get(AUD, find(tree["items"], "A")["id"])
    ws.get(AUD, find(tree["items"], "b")["id"])
    ws.tasks(AUD, undated=True)
    assert snapshot(roots["base"]) == before


def test_symlinks_inside_an_allowed_root_are_read_only(roots, ws):
    base = roots["base"]
    w(base / "research" / "topic.md", "# Topic\n")
    (base / "exercises" / "linked.md").symlink_to(base / "research" / "topic.md")
    (base / "exercises" / "linkdir").symlink_to(base / "research")
    tree = ws.tree(AUD, "exercises")
    linked = find(tree["items"], "Topic")
    assert linked is not None
    page = ws.get(AUD, linked["id"])
    assert page["writable"] is False and page["body"] == "# Topic\n"
    with pytest.raises(WikiError) as e:
        ws.update(AUD, linked["id"], body="x", etag=page["etag"])
    assert e.value.status == 403
    # a household root may not reach into a personal root through a link
    (base / "recipes" / "peek.md").symlink_to(base / "exercises" / "linked.md")
    assert ws.tree(AUD, "recipes")["external"] == [{"path": "peek.md"}]


def test_symlink_loop_terminates(roots, ws):
    d = roots["base"] / "notes" / "d"
    d.mkdir()
    (d / "loop").symlink_to(d)
    w(d / "x.md", "# X\n")
    assert ws.tree(AUD, "notes")["count"] >= 2


def test_order_from_the_db_then_title(roots, ws, store):
    r = roots["base"] / "recipes"
    for n in ("a", "b", "c"):
        w(r / f"{n}.md", f"# {n.upper()}\n")
    store.set_wiki_meta("recipes", "c.md", "order", "1")
    assert titles(ws.tree(AUD, "recipes")["items"]) == ["C", "A", "B"]


def test_missing_root_is_an_empty_tree(tmp_path, store):
    ws = WikiStore((RootConfig("notes", str(tmp_path / "nope"), owned=True),), store)
    tree = ws.tree(AUD, "notes")
    assert tree["items"] == [] and tree["count"] == 0
    assert ws.roots(AUD)[0]["exists"] is False


# ------------------------------------------------------------ task 5: cache
def test_unchanged_tree_reads_each_file_once(roots, ws):
    r = roots["base"] / "notes"
    w(r / "a.md", "# A\n")
    w(r / "x" / "b.md", "# B\n")
    ws.tree(AUD, "notes")
    first = ws.reads
    assert first == 2
    ws.tree(AUD, "notes")
    ws.tasks(AUD, undated=True)
    assert ws.reads == first
    p = r / "x" / "b.md"
    p.write_text("# B2\n")
    os.utime(p, ns=(p.stat().st_mtime_ns + 10**9,) * 2)
    assert find(ws.tree(AUD, "notes")["items"], "B2")
    assert ws.reads == first + 1


# ------------------------------------------------------------ task 6: path safety
def test_symlink_swap_after_scan_is_not_found(roots, ws, tmp_path):
    r = roots["base"] / "notes"
    p = w(r / "a.md", "# A\n")
    pid = ws.tree(AUD, "notes")["items"][0]["id"]
    etag = ws.get(AUD, pid)["etag"]
    outside = w(tmp_path / "outside" / "a.md", "# A\n")
    p.unlink()
    p.symlink_to(outside)
    with pytest.raises(NotFound):
        ws.get(AUD, pid)
    with pytest.raises((NotFound, WikiError)):
        ws.update(AUD, pid, body="pwned", etag=etag)
    assert outside.read_text() == "# A\n"


def test_unknown_ids_and_roots_are_not_found(ws):
    for bad in ("../x", "ph_0000000000000000", "pg_" + "a" * 16, ""):
        with pytest.raises(NotFound):
            ws.get(AUD, bad)
    with pytest.raises(NotFound):
        ws.tree(AUD, "../etc")


# ------------------------------------------------------------ task 7: create
def test_create_in_notes_uses_the_app_layout(roots, ws):
    page = ws.create(AUD, root_id="notes", title="Boiler / Gas!", body="Service due.\n")
    f = roots["base"] / "notes" / "boiler-gas.md"
    assert f.exists() and page["path"] == "boiler-gas.md" and page["root"] == "notes"
    assert oct(f.stat().st_mode & 0o777) == "0o600"
    text = f.read_text()
    assert text.startswith(f"---\nid: {page['id']}\ntitle: Boiler / Gas!\ncreated: {int(NOW)}\n---\n")
    assert PG_ID(page["id"])
    assert page["etag"] == hashlib.sha256(f.read_bytes()).hexdigest()
    assert page["title"] == "Boiler / Gas!" and page["writable"] is True
    again = ws.create(AUD, root_id="notes", title="Boiler: gas")
    assert again["path"] == "boiler-gas-2.md"
    child = ws.create(AUD, title="Pump", parent_id=page["id"])
    assert child["path"] == "boiler-gas/pump.md" and child["parent_id"] == page["id"]
    assert (roots["base"] / "notes" / "boiler-gas" / "pump.md").exists()


def test_create_in_a_plain_root_writes_no_front_matter(roots, ws):
    page = ws.create(AUD, root_id="recipes", title="Leek Soup", body="Leeks.\n")
    f = roots["base"] / "recipes" / "leek-soup.md"
    assert f.read_text() == "# Leek Soup\n\nLeeks.\n"
    assert page["id"] == derived_id("recipes", "leek-soup.md") and page["title"] == "Leek Soup"
    keep = ws.create(AUD, root_id="recipes", title="Stew", body="# Beef stew\nx\n")
    assert (roots["base"] / "recipes" / "stew.md").read_text() == "# Beef stew\nx\n"
    # a plain root never grows a <stem>/ dir under a page
    with pytest.raises(WikiError) as e:
        ws.create(AUD, title="Child", parent_id=keep["id"])
    assert e.value.code == "parent_not_folder"
    (roots["base"] / "recipes" / "mains").mkdir()
    folder = find(ws.tree(AUD, "recipes")["items"], "mains")
    assert ws.create(AUD, title="Pie", parent_id=folder["id"])["path"] == "mains/pie.md"


def test_read_only_root_refuses_every_write(roots, ws):
    r = roots["base"] / "research"
    w(r / "topic.md", "# Topic\n")
    w(r / "sub" / "deep.md", "# Deep\n")
    before = snapshot(roots["base"])
    tree = ws.tree(AUD, "research")
    assert tree["writable"] is False
    pid = find(tree["items"], "Topic")["id"]
    page = ws.get(AUD, pid)
    assert page["writable"] is False
    attempts = [
        lambda: ws.create(AUD, root_id="research", title="New"),
        lambda: ws.create(AUD, title="New", parent_id=find(tree["items"], "sub")["id"]),
        lambda: ws.update(AUD, pid, body="x", etag=page["etag"]),
        lambda: ws.move(AUD, pid, parent_id=None, index=0),
        lambda: ws.move(AUD, pid, parent_id=None, root_id="notes"),
        lambda: ws.delete(AUD, pid),
    ]
    notes_page = ws.create(AUD, root_id="notes", title="Mine")
    attempts.append(lambda: ws.move(AUD, notes_page["id"], parent_id=find(tree["items"], "sub")["id"]))
    attempts.append(lambda: ws.move(AUD, notes_page["id"], parent_id=None, root_id="research"))
    for attempt in attempts:
        with pytest.raises(ReadOnlyRoot) as e:
            attempt()
        assert (e.value.status, e.value.code) == (403, "read_only_root")
    after = snapshot(roots["base"])
    after.pop("notes/mine.md")
    assert after == before


# ------------------------------------------------------------ task 8: update + etag
def test_update_in_notes_keeps_unknown_keys_and_mints_an_id(roots, ws):
    f = w(roots["base"] / "notes" / "hand.md", "---\naffine_id: x1\ntitle: Hand\n---\nold\n")
    pid = ws.tree(AUD, "notes")["items"][0]["id"]
    assert pid == derived_id("notes", "hand.md")
    page = ws.get(AUD, pid)
    out = ws.update(AUD, pid, body="new\n", etag=page["etag"])
    text = f.read_text()
    assert text.startswith("---\naffine_id: x1\ntitle: Hand\nid: pg_") and text.endswith("---\nnew\n")
    assert PG_ID(out["id"]) and out["etag"] == hashlib.sha256(f.read_bytes()).hexdigest()
    assert ws.get(AUD, out["id"])["body"] == "new\n"
    renamed = ws.update(AUD, out["id"], body="new\n", etag=out["etag"], title="Hands")
    assert "title: Hands\n" in f.read_text() and renamed["title"] == "Hands"
    assert f.name == "hand.md"  # D19: the file name stays


def PG_ID(s):
    return re.fullmatch(r"pg_[A-Za-z0-9_-]{16}", s)


def test_update_in_a_plain_root_changes_only_the_body(roots, ws):
    f = w(roots["base"] / "exercises" / "tue.md", "---\r\ntags: [a, b]\r\ndate: 2026-11-25\r\n---\r\nold body\r\n")
    os.chmod(f, 0o644)
    pid = ws.tree(AUD, "exercises")["items"][0]["id"]
    page = ws.get(AUD, pid)
    assert page["body"] == "old body\r\n"
    out = ws.update(AUD, pid, body="new body\n", etag=page["etag"])
    assert f.read_bytes() == b"---\r\ntags: [a, b]\r\ndate: 2026-11-25\r\n---\r\nnew body\n"
    assert out["id"] == pid  # derived ids stay derived: no id: written
    assert oct(f.stat().st_mode & 0o777) == "0o644"  # mode kept
    with pytest.raises(WikiError) as e:
        ws.update(AUD, pid, body="x", etag=out["etag"], title="Renamed")
    assert e.value.code == "rename_not_supported"
    assert out["title"] == "tue"


def test_stale_etag_and_size_limit(roots, ws):
    w(roots["base"] / "notes" / "a.md", "# A\n")
    pid = ws.tree(AUD, "notes")["items"][0]["id"]
    page = ws.get(AUD, pid)
    with pytest.raises(Stale) as e:
        ws.update(AUD, pid, body="x", etag="0" * 64)
    assert e.value.etag == page["etag"] and e.value.status == 409 and e.value.code == "stale"
    with pytest.raises(TooLarge):
        ws.update(AUD, pid, body="x" * (wiki.PAGE_MAX_BYTES + 1), etag=page["etag"])


def test_failed_replace_leaves_the_old_file_and_no_temp(roots, ws, monkeypatch):
    f = w(roots["base"] / "recipes" / "a.md", "# A\nold\n")
    pid = ws.tree(AUD, "recipes")["items"][0]["id"]
    etag = ws.get(AUD, pid)["etag"]

    def boom(*a, **k):
        raise OSError("disk full")
    monkeypatch.setattr(wiki.os, "replace", boom)
    with pytest.raises(OSError):
        ws.update(AUD, pid, body="new\n", etag=etag)
    assert f.read_text() == "# A\nold\n"
    assert sorted(p.name for p in f.parent.iterdir()) == ["a.md"]


def test_first_save_of_a_synthetic_folder_in_notes_creates_its_page(roots, ws):
    w(roots["base"] / "notes" / "house" / "boiler.md", "# Boiler\n")
    folder = ws.tree(AUD, "notes")["items"][0]
    assert folder["folder"] is True
    page = ws.get(AUD, folder["id"])
    assert page["body"] == "" and page["writable"] is True
    out = ws.update(AUD, folder["id"], body="About the house\n", etag=page["etag"])
    assert (roots["base"] / "notes" / "house.md").read_text().endswith("---\nAbout the house\n")
    assert titles(ws.tree(AUD, "notes")["items"]) == [("house", ["Boiler"])]
    assert PG_ID(out["id"])


def test_folder_in_a_plain_root_is_not_a_page(roots, ws):
    w(roots["base"] / "recipes" / "mains" / "pie.md", "# Pie\n")
    folder = ws.tree(AUD, "recipes")["items"][0]
    page = ws.get(AUD, folder["id"])
    assert page["writable"] is False and page["folder"] is True
    with pytest.raises(WikiError) as e:
        ws.update(AUD, folder["id"], body="x", etag=page["etag"])
    assert e.value.code == "folder_not_page"
    assert not (roots["base"] / "recipes" / "mains.md").exists()


# ------------------------------------------------------------ task 9: move + reorder
def test_move_under_another_page_takes_the_subtree(roots, ws):
    house = ws.create(AUD, root_id="notes", title="House")
    boiler = ws.create(AUD, title="Boiler", parent_id=house["id"])
    ws.create(AUD, title="Valve", parent_id=boiler["id"])
    garden = ws.create(AUD, root_id="notes", title="Garden")
    moved = ws.move(AUD, boiler["id"], parent_id=garden["id"])
    n = roots["base"] / "notes"
    assert (n / "garden" / "boiler.md").exists() and (n / "garden" / "boiler" / "valve.md").exists()
    assert not (n / "house" / "boiler.md").exists()
    assert moved["id"] == boiler["id"] and moved["parent_id"] == garden["id"]
    assert titles(ws.tree(AUD, "notes")["items"]) == [("Garden", [("Boiler", ["Valve"])]), "House"]
    to_root = ws.move(AUD, boiler["id"], parent_id=None)
    assert to_root["path"] == "boiler.md" and to_root["parent_id"] is None


def test_move_into_own_descendant_is_a_cycle(roots, ws):
    a = ws.create(AUD, root_id="notes", title="A")
    b = ws.create(AUD, title="B", parent_id=a["id"])
    for target in (a["id"], b["id"]):
        with pytest.raises(MoveCycle) as e:
            ws.move(AUD, a["id"], parent_id=target)
        assert e.value.code == "move_cycle"


def test_move_collision_renames(roots, ws):
    a = ws.create(AUD, root_id="notes", title="A")
    ws.create(AUD, title="Notes", parent_id=a["id"])
    b = ws.create(AUD, root_id="notes", title="Notes")
    out = ws.move(AUD, b["id"], parent_id=a["id"])
    assert out["path"] == "a/notes-2.md"


def test_reorder_sets_the_midpoint_in_the_db_not_the_file(roots, ws, store):
    r = roots["base"] / "recipes"
    for n in ("a", "b", "c"):
        w(r / f"{n}.md", f"# {n.upper()}\n")
    before = snapshot(r)
    items = ws.tree(AUD, "recipes")["items"]
    c = find(items, "C")
    out = ws.move(AUD, c["id"], parent_id=None, index=1)
    assert titles(ws.tree(AUD, "recipes")["items"]) == ["A", "C", "B"]
    assert snapshot(r) == before  # no file touched
    meta = store.wiki_meta("recipes")
    assert float(meta["c.md"]["order"]) == 1.5 and out["order"] == 1.5
    ws.move(AUD, c["id"], parent_id=None, index=0)
    assert titles(ws.tree(AUD, "recipes")["items"]) == ["C", "A", "B"]


def test_move_keeps_db_metadata_with_the_page(roots, ws, store):
    # In notes (owned): R5 refuses moving a page with a sub-folder in recipes/exercises.
    r = roots["base"] / "notes"
    w(r / "old" / "x.md", "# X\n")
    w(r / "old" / "x" / "y.md", "# Y\n")
    w(r / "new.md", "# new\n")
    store.set_wiki_meta("notes", "old/x.md", "order", "7")
    store.set_wiki_meta("notes", "old/x/y.md", "order", "3")
    tree = ws.tree(AUD, "notes")
    ws.move(AUD, find(tree["items"], "X")["id"], parent_id=find(tree["items"], "new")["id"])
    meta = store.wiki_meta("notes")
    assert meta == {"new/x.md": {"order": "7"}, "new/x/y.md": {"order": "3"}}


def test_cross_root_move_at_top_level(roots, ws):
    page = ws.create(AUD, root_id="notes", title="Soup idea", body="leeks\n")
    out = ws.move(AUD, page["id"], parent_id=None, root_id="recipes")
    assert out["root"] == "recipes" and out["path"] == "soup-idea.md"
    assert (roots["base"] / "recipes" / "soup-idea.md").exists()
    assert not (roots["base"] / "notes" / "soup-idea.md").exists()


# ------------------------------------------------------------ task 10: delete to trash
def test_delete_moves_the_subtree_to_the_notes_trash(roots, ws):
    # In notes (owned): R5 refuses a page with a sub-folder in recipes/exercises.
    r = roots["base"] / "notes"
    w(r / "soup.md", "# Soup\n")
    w(r / "soup" / "stock.md", "# Stock\n")
    pid = find(ws.tree(AUD, "notes")["items"], "Soup")["id"]
    ws.delete(AUD, pid)
    assert not (r / "soup.md").exists() and not (r / "soup").exists()
    trash = roots["base"] / "notes" / ".trash" / "notes" / f"{int(NOW)}-soup"
    assert (trash / "soup.md").read_text() == "# Soup\n" and (trash / "soup" / "stock.md").exists()
    assert ws.tree(AUD, "notes")["items"] == []  # .trash is a dotdir
    with pytest.raises(NotFound):
        ws.get(AUD, pid)
    with pytest.raises(NotFound):
        ws.delete(AUD, pid)


def test_delete_without_an_owned_root_is_unavailable(tmp_path, store):
    d = tmp_path / "r"
    w(d / "a.md", "# A\n")
    ws = WikiStore((RootConfig("recipes", str(d), scope="household"),), store)
    pid = ws.tree(AUD, "recipes")["items"][0]["id"]
    with pytest.raises(WikiError) as e:
        ws.delete(AUD, pid)
    assert (e.value.status, e.value.code) == (503, "trash_unavailable")
    assert (d / "a.md").exists()


# ------------------------------------------------------------ scope + task 14
def test_personal_roots_are_profile_scoped_household_is_shared(roots, ws):
    w(roots["base"] / "notes" / "mine.md", "# Mine\n")
    w(roots["base"] / "recipes" / "soup.md", "# Soup\n")
    bob = Audience("bob")
    assert [r["id"] for r in ws.roots(bob)] == ["recipes"]
    assert [r["id"] for r in ws.roots(AUD)] == ["notes", "exercises", "recipes", "research"]
    mine = ws.tree(AUD, "notes")["items"][0]["id"]
    with pytest.raises(NotFound):
        ws.tree(bob, "notes")
    with pytest.raises(NotFound):
        ws.get(bob, mine)
    assert ws.get(bob, ws.tree(bob, "recipes")["items"][0]["id"])["title"] == "Soup"


def test_external_edit_shows_up_and_makes_the_old_etag_stale(roots, ws):
    f = w(roots["base"] / "exercises" / "fri.md", "draft\n")
    pid = ws.tree(AUD, "exercises")["items"][0]["id"]
    old = ws.get(AUD, pid)
    f.write_text("draft, edited by the agent\n")
    os.utime(f, ns=(f.stat().st_mtime_ns + 10**9,) * 2)
    new = ws.get(AUD, pid)
    assert new["body"] == "draft, edited by the agent\n" and new["etag"] != old["etag"]
    with pytest.raises(Stale):
        ws.update(AUD, pid, body="phone", etag=old["etag"])
    assert f.read_text() == "draft, edited by the agent\n"


def test_a_swap_to_a_symlink_between_scan_and_read_reads_nothing(roots, ws, tmp_path, monkeypatch):
    r = roots["base"] / "notes"
    p = w(r / "a.md", "# A\n")
    outside = w(tmp_path / "outside" / "secret.md", f"# {'S' * 5}\n- [ ] leaked @2026-12-01\n")
    real_load = ws._load

    def swap_then_load(path, st, follow=False):
        p.unlink()
        p.symlink_to(outside)
        return real_load(path, st, follow)
    monkeypatch.setattr(ws, "_load", swap_then_load)
    tree = ws.tree(AUD, "notes")
    assert tree["items"][0]["title"] == "a"  # unreadable: the stem, not the outside title
    monkeypatch.setattr(ws, "_load", real_load)
    assert all(t["text"] != "leaked" for t in ws.tasks(AUD, undated=True)["items"])
