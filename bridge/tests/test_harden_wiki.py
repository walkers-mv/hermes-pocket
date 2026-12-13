"""HARDEN R4 (closing `---` with no newline keeps its front matter) and R5 (no folder
move/delete in non-owned roots; trash purge CLI). tmp_path roots only."""

from __future__ import annotations

import os

import pytest

from hermes_mobile_bridge import wiki
from hermes_mobile_bridge.cli import main
from hermes_mobile_bridge.wiki import Audience, RootConfig, WikiError, WikiStore, parse_page, render_page

from test_wiki_store import AUD, NOW, find, w


@pytest.fixture
def roots(tmp_path):
    base = tmp_path / "roots"
    for name in ("notes", "exercises", "recipes"):
        (base / name).mkdir(parents=True)
    return {"base": base,
            "cfg": (RootConfig("notes", str(base / "notes"), owned=True),
                    RootConfig("exercises", str(base / "exercises")),
                    RootConfig("recipes", str(base / "recipes"), scope="household"))}


@pytest.fixture
def ws(roots, store):
    return WikiStore(roots["cfg"], store, clock=lambda: NOW)


# ------------------------------------------------------------------ R4
def test_r4_reproducer_body_after_bare_closing_delimiter_keeps_front_matter():
    p = parse_page("---\ntitle: x\n---")
    assert p.meta == {"title": "x"} and p.body == ""
    out = render_page(p.with_body("hello"))
    assert out == "---\ntitle: x\n---\nhello"
    again = parse_page(out)
    assert again.meta == {"title": "x"} and again.body == "hello"


def test_r4_crlf_file_gets_a_crlf_newline():
    out = render_page(parse_page("---\r\ntitle: x\r\n---").with_body("hello"))
    assert out == "---\r\ntitle: x\r\n---\r\nhello"
    assert parse_page(out).meta == {"title": "x"}


@pytest.mark.parametrize("text", ["---\ntitle: x\n---", "---\ntitle: x\n---  ", "---\r\na: 1\r\n---",
                                  "---\ntitle: x\n---\n", "---\ntitle: x\n---\nbody"])
def test_r4_unedited_round_trip_is_byte_identical(text):
    assert render_page(parse_page(text)) == text


@pytest.mark.parametrize("root", ["notes", "exercises"])
def test_r4_saving_a_body_through_the_store_keeps_front_matter(roots, ws, root):
    f = w(roots["base"] / root / "x.md", "---\ntitle: x\n---")
    pid = ws.tree(AUD, root)["items"][0]["id"]
    page = ws.get(AUD, pid)
    out = ws.update(AUD, pid, body="hello", etag=page["etag"])
    assert f.read_text().startswith("---\ntitle: x\n") and f.read_text().endswith("---\nhello")
    assert parse_page(f.read_text()).meta["title"] == "x"
    assert ws.get(AUD, out["id"])["body"] == "hello"


# ------------------------------------------------------------------ R5: folders
@pytest.mark.parametrize("root", ["recipes", "exercises"])
def test_r5_folder_delete_in_a_non_owned_root_is_403(roots, ws, root):
    w(roots["base"] / root / "mains" / "pie.md", "# Pie\n")
    folder = ws.tree(AUD, root)["items"][0]
    assert folder["folder"] is True
    with pytest.raises(WikiError) as e:
        ws.delete(AUD, folder["id"])
    assert (e.value.status, e.value.code) == (403, "folder_not_owned")
    assert (roots["base"] / root / "mains" / "pie.md").exists()
    assert not (roots["base"] / "notes" / ".trash").exists()


@pytest.mark.parametrize("dest", ["recipes", "notes"])
def test_r5_folder_move_out_of_a_non_owned_root_is_403(roots, ws, dest):
    r = roots["base"] / "recipes"
    w(r / "mains" / "pie.md", "# Pie\n")
    w(r / "sides" / "peas.md", "# Peas\n")
    items = ws.tree(AUD, "recipes")["items"]
    mains = find(items, "mains")
    with pytest.raises(WikiError) as e:
        if dest == "recipes":
            ws.move(AUD, mains["id"], parent_id=find(items, "sides")["id"])
        else:
            ws.move(AUD, mains["id"], parent_id=None, root_id="notes")
    assert e.value.code == "folder_not_owned"
    assert (r / "mains" / "pie.md").exists()


def test_r5_folder_reorder_in_place_is_still_allowed(roots, ws, store):
    r = roots["base"] / "recipes"
    w(r / "a" / "x.md", "# X\n")
    w(r / "b" / "y.md", "# Y\n")
    b = find(ws.tree(AUD, "recipes")["items"], "b")
    ws.move(AUD, b["id"], parent_id=None, index=0)
    assert [i["title"] for i in ws.tree(AUD, "recipes")["items"]] == ["b", "a"]
    assert (r / "b" / "y.md").exists()


def test_r5_pages_in_non_owned_roots_stay_deletable_and_movable(roots, ws):
    r = roots["base"] / "recipes"
    w(r / "mains" / "pie.md", "# Pie\n")
    w(r / "sides" / "peas.md", "# Peas\n")
    items = ws.tree(AUD, "recipes")["items"]
    ws.move(AUD, find(items, "Pie")["id"], parent_id=find(items, "sides")["id"])
    assert (r / "sides" / "pie.md").exists()
    ws.delete(AUD, find(ws.tree(AUD, "recipes")["items"], "Peas")["id"])
    assert not (r / "sides" / "peas.md").exists()
    assert (roots["base"] / "notes" / ".trash" / "recipes" / f"{int(NOW)}-peas" / "peas.md").exists()


@pytest.mark.parametrize("root", ["recipes", "exercises"])
def test_r5_page_with_subfolder_in_a_non_owned_root_is_403(roots, ws, root):
    r = roots["base"] / root
    w(r / "soup.md", "# Soup\n")
    w(r / "soup" / "stock.md", "# Stock\n")
    w(r / "other" / "z.md", "# Z\n")
    items = ws.tree(AUD, root)["items"]
    soup = find(items, "Soup")
    for act in (lambda: ws.delete(AUD, soup["id"]),
                lambda: ws.move(AUD, soup["id"], parent_id=find(items, "other")["id"]),
                lambda: ws.move(AUD, soup["id"], parent_id=None, root_id="notes")):
        with pytest.raises(WikiError) as e:
            act()
        assert (e.value.status, e.value.code) == (403, "page_has_subfolder")
    assert (r / "soup.md").exists() and (r / "soup" / "stock.md").exists()
    assert not (roots["base"] / "notes" / ".trash").exists()
    # the sub-page itself (no sub-folder of its own) still goes
    ws.delete(AUD, find(ws.tree(AUD, root)["items"], "Stock")["id"])
    assert not (r / "soup" / "stock.md").exists()


def test_r5_page_with_subfolder_in_notes_keeps_the_subtree_behaviour(roots, ws):
    n = roots["base"] / "notes"
    w(n / "soup.md", "# Soup\n")
    w(n / "soup" / "stock.md", "# Stock\n")
    w(n / "garden.md", "# Garden\n")
    items = ws.tree(AUD, "notes")["items"]
    ws.move(AUD, find(items, "Soup")["id"], parent_id=find(items, "Garden")["id"])
    assert (n / "garden" / "soup" / "stock.md").exists()
    ws.delete(AUD, find(ws.tree(AUD, "notes")["items"], "Soup")["id"])
    assert not (n / "garden" / "soup.md").exists() and not (n / "garden" / "soup").exists()


def test_r5_owned_folders_are_unchanged(roots, ws):
    w(roots["base"] / "notes" / "house" / "boiler.md", "# Boiler\n")
    folder = ws.tree(AUD, "notes")["items"][0]
    ws.delete(AUD, folder["id"])
    assert not (roots["base"] / "notes" / "house").exists()


@pytest.mark.anyio
async def test_r5_route_returns_403_folder_not_owned(tmp_path, monkeypatch):
    # Through the HTTP route: the error shape the app sees.
    import httpx
    from dataclasses import replace
    from hermes_mobile_bridge.app import create_app
    from hermes_mobile_bridge.config import Settings
    from hermes_mobile_bridge.db import Store
    from conftest import FakeHermes, RecordingSender, auth

    base = tmp_path / "roots"
    w(base / "recipes" / "mains" / "pie.md", "# Pie\n")
    (base / "notes").mkdir()
    settings = Settings(hermes_api_url="http://hermes.test", hermes_api_key="k" * 20,
                        db_path=str(tmp_path / "b.db"), multiplex_profiles=True,
                        wiki_roots=(RootConfig("notes", str(base / "notes"), owned=True),
                                    RootConfig("recipes", str(base / "recipes"), scope="household")))
    store = Store(settings.db_path)
    app = create_app(settings, store=store, upstream_transport=httpx.MockTransport(FakeHermes()),
                     push_sender=RecordingSender())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        u = store.get_or_create_user("alice", None)
        tok = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600),
                                           "device_name": "p"})).json()["token"]
        tree = (await c.get("/wiki/tree", params={"root": "recipes"}, headers=auth(tok))).json()
        fid = tree["items"][0]["id"]
        r = await c.delete(f"/wiki/pages/{fid}", headers=auth(tok))
        assert r.status_code == 403 and r.json()["error"]["code"] == "folder_not_owned"
    store.close()


# ------------------------------------------------------------------ R5: trash purge
def _trashed(trash, root, at, stem, files):
    d = trash / root / f"{int(at)}-{stem}"
    for rel, text in files.items():
        w(d / rel, text)
    return d


def test_purge_removes_only_old_entries_and_counts(tmp_path):
    trash = tmp_path / "notes" / ".trash"
    old = _trashed(trash, "recipes", NOW - 40 * 86400, "soup", {"soup.md": "aaaa", "soup/stock.md": "bb"})
    new = _trashed(trash, "notes", NOW - 5 * 86400, "idea", {"idea.md": "c"})
    dry = wiki.purge_trash(trash, 30 * 86400, now=NOW, dry_run=True)
    assert (dry.entries, dry.files, dry.bytes, dry.kept) == (1, 2, 6, 1)
    assert old.exists()
    done = wiki.purge_trash(trash, 30 * 86400, now=NOW)
    assert (done.entries, done.files, done.bytes, done.kept) == (1, 2, 6, 1)
    assert not old.exists() and new.exists()


def test_purge_never_follows_symlinks(tmp_path):
    outside = w(tmp_path / "precious" / "keep.md", "keep")
    trash = tmp_path / "notes" / ".trash"
    d = _trashed(trash, "recipes", NOW - 99 * 86400, "x", {"x.md": "x"})
    os.symlink(outside.parent, d / "link")
    os.symlink(outside.parent, trash / "recipes" / f"{int(NOW - 99 * 86400)}-y")
    wiki.purge_trash(trash, 30 * 86400, now=NOW)
    assert outside.read_text() == "keep" and not d.exists()


def test_purge_missing_trash_is_zero(tmp_path):
    c = wiki.purge_trash(tmp_path / "nope", 1, now=NOW)
    assert (c.entries, c.kept) == (0, 0)


@pytest.mark.parametrize("bad", ["30", "0d", "-1d", "1w", ""])
def test_parse_duration_rejects(bad):
    with pytest.raises(ValueError):
        wiki.parse_duration(bad)


def test_cli_trash_prints_counts_only(tmp_path, monkeypatch, capsys):
    notes = tmp_path / "notes"
    trash = notes / ".trash"
    import time
    _trashed(trash, "recipes", time.time() - 40 * 86400, "secret-title", {"secret-title.md": "zz"})
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "cli.db"))
    monkeypatch.setenv("HERMES_MOBILE_WIKI_ROOTS",
                       '[{"id": "notes", "path": "%s", "owned": true}]' % notes)
    assert main(["wiki", "trash", "--older-than", "30d", "--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "would remove 1 trashed item(s): 1 file(s), 2 bytes" in out and "secret" not in out
    assert any(trash.rglob("*.md"))
    assert main(["wiki", "trash", "--older-than", "30d"]) == 0
    assert "removed 1" in capsys.readouterr().out
    assert not any(trash.rglob("*.md"))
    assert main(["wiki", "trash", "--older-than", "soon"]) == 2
