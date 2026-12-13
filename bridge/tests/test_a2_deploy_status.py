"""A2: state outside the checkout (DB default), and `undeployed` comparing the running
commit with the source checkout's main (read-only, from files). Fake git dirs in
tmp_path only."""

from __future__ import annotations

import os
import stat
from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from conftest import auth
from hermes_mobile_bridge import agent as agent_mod
from hermes_mobile_bridge import cli
from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.config import Settings, default_db_path
from hermes_mobile_bridge.db import Store
from test_w3bb import FakeAgent

pytestmark = pytest.mark.anyio
SHA_A, SHA_B, SHA_C = "a" * 40, "b" * 40, "c" * 40


def test_db_defaults_to_the_data_dir(monkeypatch, tmp_path):
    monkeypatch.delenv("HERMES_MOBILE_DB", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    want = str(tmp_path / "xdg" / "hermes-mobile" / "hermes-mobile.db")
    assert default_db_path() == want and Settings.from_env().db_path == want
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "elsewhere.db"))
    assert Settings.from_env().db_path == str(tmp_path / "elsewhere.db")  # env still wins


def test_store_creates_the_data_dir_private(tmp_path):
    path = tmp_path / "share" / "hermes-mobile" / "hermes-mobile.db"
    s = Store(str(path))
    s.close()
    assert path.exists() and stat.S_IMODE(path.parent.stat().st_mode) == 0o700


def test_cli_warns_about_the_old_default(monkeypatch, tmp_path, capsys):
    monkeypatch.delenv("HERMES_MOBILE_DB", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    monkeypatch.chdir(tmp_path)
    Store("hermes-mobile.db").close()  # an old checkout-local DB
    assert cli.main(["devices", "list"]) == 0
    assert "old default" in capsys.readouterr().err
    assert cli.main(["devices", "list"]) == 0  # the new default exists now: no warning
    assert "warning" not in capsys.readouterr().err


@pytest.fixture
def source(tmp_path):
    """~/hermes-mobile: main at SHA_A, tag deploy-20261128-1800 -> SHA_A, plus a
    detached worktree ~/hermes-mobile-live at SHA_A."""
    main = tmp_path / "hermes-mobile"
    g = main / ".git"
    (g / "refs" / "heads").mkdir(parents=True)
    (g / "refs" / "tags").mkdir(parents=True)
    (g / "HEAD").write_text("ref: refs/heads/main\n")
    (g / "refs" / "heads" / "main").write_text(SHA_A + "\n")
    (g / "refs" / "tags" / "deploy-20261128-1800").write_text(SHA_A + "\n")
    (g / "refs" / "tags" / "other").write_text(SHA_A + "\n")
    (g / "packed-refs").write_text(f"# pack-refs\n{SHA_C} refs/tags/deploy-20261101-0900\n")
    wtd = g / "worktrees" / "hermes-mobile-live"
    wtd.mkdir(parents=True)
    (wtd / "HEAD").write_text(SHA_A + "\n")
    (wtd / "commondir").write_text("../..\n")
    live = tmp_path / "hermes-mobile-live"
    (live / "bridge").mkdir(parents=True)
    (live / ".git").write_text(f"gitdir: {wtd}\n")
    return main, live


def test_branch_head_and_deploy_tags(source):
    main, live = source
    assert agent_mod.branch_head(main, "main") == SHA_A
    assert agent_mod.branch_head(live / "bridge", "main") == SHA_A  # via commondir
    assert agent_mod.branch_head(main, "../../etc") is None
    assert agent_mod.deploy_tags(main, SHA_A) == ["deploy-20261128-1800"]  # not "other"
    assert agent_mod.deploy_tags(live, SHA_C) == ["deploy-20261101-0900"]  # packed
    assert agent_mod.deploy_tags(main, SHA_B) == []


@pytest.fixture
def make_app(settings, store, fake, push, source, tmp_path):
    main, live = source

    def _make(**kw):
        s = replace(settings, repo_dir=str(live / "bridge"), source_repo=str(main),
                    patches_dir=str(tmp_path / "no-patches"), cron_poll_s=0, **kw)
        return create_app(s, store=store, upstream_transport=httpx.MockTransport(FakeAgent(fake)),
                          push_sender=push)
    return _make


async def status(app, tok) -> dict:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        r = await c.get("/agent/status", headers=auth(tok))
    assert r.status_code == 200, r.text
    return r.json()


async def test_undeployed_compares_with_cards_phase0(make_app, pair_device, source):
    main, live = source
    tok = await pair_device()
    app = make_app()
    b = (await status(app, tok))["bridge"]
    assert b["commit"] == SHA_A and b["tag"] == "deploy-20261128-1800"
    assert b["branch"] == "main" and b["branch_head"] == SHA_A and b["undeployed"] is False
    # a lane merges into the working checkout: the running code is now behind
    (main / ".git" / "refs" / "heads" / "main").write_text(SHA_B + "\n")
    b = (await status(app, tok))["bridge"]
    assert b["undeployed"] is True and b["branch_head"] == SHA_B and b["commit"] == SHA_A


async def test_moving_the_live_worktree_alone_is_not_undeployed(make_app, pair_device, source):
    """deploy.sh moves ~/hermes-mobile-live before the restart: until the restart the
    running commit is still the old one; it's main that decides."""
    main, live = source
    tok = await pair_device()
    app = make_app()
    (main / ".git" / "worktrees" / "hermes-mobile-live" / "HEAD").write_text(SHA_B + "\n")
    b = (await status(app, tok))["bridge"]
    assert b["commit"] == SHA_A and b["undeployed"] is False


async def test_unreadable_branch_is_an_error_not_undeployed(make_app, pair_device):
    tok = await pair_device()
    body = await status(make_app(source_branch="no-such-branch"), tok)
    assert body["bridge"]["undeployed"] is False and "bridge.branch" in body["errors"]


async def test_status_never_writes_the_source_checkout(make_app, pair_device, source):
    main, _ = source
    before = {p: p.read_bytes() for p in main.rglob("*") if p.is_file()}
    await status(make_app(), await pair_device())
    assert {p: p.read_bytes() for p in main.rglob("*") if p.is_file()} == before
