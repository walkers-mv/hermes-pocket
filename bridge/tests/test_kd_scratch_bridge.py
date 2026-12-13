"""The P2 scratch-bridge launcher: own DB, temp native board, no upstream, refuses live paths.

The refusal test never names a real live path: it points the launcher's forbidden list at
temp stand-ins and checks the same code refuses them."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

from kanban_real import available
from test_kanban_dispatch import scratch_repo

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "kd_scratch_bridge.py"
REAL_HOME = Path(os.path.expanduser("~")).resolve()

spec = importlib.util.spec_from_file_location("kd_scratch_bridge", SCRIPT)
ksb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ksb)


def test_forbidden_list_covers_the_live_paths():
    names = {str(p.relative_to(REAL_HOME)) for p in ksb.FORBIDDEN}
    assert names == {".hermes", ".local/share/hermes-mobile", "hermes-mobile", "hermes-mobile-live",
                     ".config/hermes-mobile"}


@pytest.mark.parametrize("which", ["dir", "repo", "wroot"])
def test_refuses_anything_under_a_forbidden_path(tmp_path, monkeypatch, which):
    live = tmp_path / "standin-live"
    live.mkdir()
    monkeypatch.setattr(ksb, "FORBIDDEN", [live])
    repo, wroot = scratch_repo(tmp_path / "w")
    args = {"dir": tmp_path / "d", "repo": repo, "wroot": wroot}
    args[which] = live / "x"
    with pytest.raises(SystemExit, match="refusing"):
        ksb.prepare(args["dir"], args["repo"], args["wroot"])
    assert not (live / "x").exists()


@pytest.mark.skipif(not available(), reason="installed Hermes not found")
def test_starts_on_loopback_with_its_own_db_and_board(tmp_path):
    repo, wroot = scratch_repo(tmp_path / "w")
    d = tmp_path / "run"
    p = subprocess.Popen([sys.executable, str(SCRIPT), "--dir", str(d), "--repo", str(repo), "--worktree-root",
                          str(wroot)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        line = p.stdout.readline()
        info = json.loads((d / "scratch.json").read_text())
        assert json.loads(line)["url"] == info["url"] and info["url"].startswith("http://127.0.0.1:")
        assert info["db"] == str(d.resolve() / "bridge.db")
        for v in info["board_env"].values():
            assert not v.startswith(str(REAL_HOME / ".hermes")), v
        for f in ("picker", "leader", "device"):
            tf = Path(info[f"{f}_token_file"])
            assert tf.stat().st_mode & 0o777 == 0o600
            assert tf.read_text() not in line + (d / "scratch.json").read_text()
        h = {"Authorization": "Bearer " + Path(info["device_token_file"]).read_text()}
        r = None
        for _ in range(100):
            try:
                r = httpx.get(info["url"] + "/kanban/dispatch", headers=h, timeout=5)
                break
            except httpx.ConnectError:
                time.sleep(0.1)
        assert r is not None and r.status_code == 200 and r.json()["enabled"] is False
        board = httpx.get(info["url"] + "/kanban/boards/default", headers=h, timeout=30)
        assert board.status_code == 200, board.text
        assert Path(info["board_env"]["HERMES_KANBAN_DB"]).exists()  # the temp board, made by the sidecar
        pk = {"Authorization": "Bearer " + Path(info["picker_token_file"]).read_text()}
        assert httpx.get(info["internal_url"] + "/internal/kanban/dispatch/state", headers=pk).status_code == 200
        assert httpx.get(info["url"] + "/internal/kanban/dispatch/state", headers=pk).status_code == 404  # F1
        assert httpx.get(info["url"] + "/sessions", headers=h, timeout=30).status_code >= 500  # no upstream
    finally:
        p.terminate()
        p.wait(20)
