#!/usr/bin/env python3
"""A SCRATCH bridge for the P2 supervised run (docs/design/kd-p2-runbook.md). Never the live one.

    cd ~/hermes-mobile-kd1/bridge
    uv run python scripts/kd_scratch_bridge.py --dir ~/kd-scratch-run --repo ~/kd-scratch \
        --worktree-root ~/kd-scratch-wt

What it is: this branch's bridge app on 127.0.0.1:<ephemeral> (phone routes) plus a second
127.0.0.1:<ephemeral> internal listener (/internal/*, as `serve --internal-port`), with
- its OWN SQLite DB (<dir>/bridge.db), never ~/.local/share/hermes-mobile;
- a temp native board: the real installed kanban_db through the sidecar, with HOME,
  HERMES_HOME and every HERMES_KANBAN_* path inside <dir> (the redirection proven in P1a);
  its config.yaml says auto_decompose: false, max_spawn: 0;
- NO upstream Hermes: chat/session routes answer 503 from a stub (it never dials :8642);
- a dispatch.toml allowlisting exactly --repo;
- tokens written 0600 under <dir>/cfg: kd-picker.token, kd-leader.token, device.token
  (user "alice"), never printed;
- the kill switch OFF (turn it on with curl, see the runbook).
It writes <dir>/scratch.json (URLs and file paths, no secrets) and runs until Ctrl-C.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import sys
from pathlib import Path

REAL_HOME = Path(os.path.expanduser("~")).resolve()
FORBIDDEN = [REAL_HOME / ".hermes", REAL_HOME / ".local" / "share" / "hermes-mobile", REAL_HOME / "hermes-mobile",
             REAL_HOME / "hermes-mobile-live", REAL_HOME / ".config" / "hermes-mobile"]


def refuse_path(p: Path, what: str) -> None:
    p = p.resolve()
    for f in FORBIDDEN:
        if p == f or f in p.parents:
            sys.exit(f"kd_scratch_bridge: refusing {what} under {f}")
    if p in (REAL_HOME, Path("/")):
        sys.exit(f"kd_scratch_bridge: refusing {what} = {p}")


def board_env(d: Path) -> dict:
    home, kh = d / "home", d / "kanban-home"
    return {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": str(home), "HERMES_HOME": str(home / ".hermes"),
            "HERMES_KANBAN_HOME": str(kh), "HERMES_KANBAN_DB": str(kh / "kanban.db"),
            "HERMES_KANBAN_WORKSPACES_ROOT": str(kh / "workspaces"),
            "HERMES_KANBAN_ATTACHMENTS_ROOT": str(kh / "attachments")}


def prepare(d: Path, repo: Path, wroot: Path) -> dict:
    """Create the scratch tree; return the paths (no secrets). Idempotent except tokens."""
    for p, what in ((d, "--dir"), (repo, "--repo"), (wroot, "--worktree-root")):
        refuse_path(p, what)
    if not (repo / ".git").exists():
        sys.exit("kd_scratch_bridge: --repo is not a git checkout (git init it first)")
    wroot.mkdir(parents=True, exist_ok=True)
    env = board_env(d)
    hh = Path(env["HERMES_HOME"])
    hh.mkdir(parents=True, exist_ok=True)
    Path(env["HERMES_KANBAN_HOME"]).mkdir(parents=True, exist_ok=True)
    (hh / "config.yaml").write_text("kanban:\n  auto_decompose: false\n  max_spawn: 0\n")
    cfg = d / "cfg"
    cfg.mkdir(mode=0o700, parents=True, exist_ok=True)
    allow = d / "dispatch.toml"
    allow.write_text(f'failure_limit = 2\ndaily_claim_cap = 6\n\n[[repo]]\nname = "kd-scratch"\npath = "{repo}"\n'
                     f'base_branch = "main"\nworktree_root = "{wroot}"\nmerge = "approve"\n')
    return {"dir": str(d), "db": str(d / "bridge.db"), "env": env, "allowlist": str(allow), "cfg": str(cfg),
            "hermes_config": str(hh / "config.yaml")}


def build(paths: dict):
    import httpx

    from hermes_mobile_bridge.app import create_app
    from hermes_mobile_bridge.config import Settings
    from hermes_mobile_bridge.db import Store
    from hermes_mobile_bridge.native_kanban import NativeKanban

    def no_upstream(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={"error": {"message": "scratch bridge: no upstream Hermes"}})

    settings = Settings(hermes_api_url="http://upstream.invalid", hermes_api_key="scratch-no-upstream-key",
                        db_path=paths["db"], multiplex_profiles=True, dispatch_config=paths["allowlist"],
                        cron_poll_s=0, rules_check_s=0, patch_check_s=0, temporary_sweep_s=0,
                        hermes_config_path=paths["hermes_config"], wiki_roots=())
    store = Store(paths["db"])
    app = create_app(settings, store=store, upstream_transport=httpx.MockTransport(no_upstream),
                     kanban_native=NativeKanban(settings.kanban_python, env=paths["env"]))
    return app, store


def write_token(path: Path, tok: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(tok)


def mint_tokens(app, store, cfg: Path) -> None:
    ds = app.state.bridge.dispatch_store
    for scope, name in (("picker", "hermes-picker"), ("leader", "kd-leader-scratch")):
        _, tok = ds.create_token(name, scope)
        write_token(cfg / f"kd-{scope}.token", tok)
    u = store.get_or_create_user("alice")
    _, dev, _ = store.redeem_pair_code(store.create_pair_code(u["id"], 600), "scratch-curl")
    write_token(cfg / "device.token", dev)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="scratch bridge for the kd P2 supervised run")
    ap.add_argument("--dir", required=True)
    ap.add_argument("--repo", required=True)
    ap.add_argument("--worktree-root", required=True)
    ap.add_argument("--port", type=int, default=0, help="default: an ephemeral port")
    a = ap.parse_args(argv)
    d = Path(os.path.expanduser(a.dir)).resolve()
    d.mkdir(parents=True, exist_ok=True)
    paths = prepare(d, Path(os.path.expanduser(a.repo)).resolve(), Path(os.path.expanduser(a.worktree_root)).resolve())
    app, store = build(paths)
    mint_tokens(app, store, Path(paths["cfg"]))
    import uvicorn

    from hermes_mobile_bridge.app import ListenerRouter

    sock = socket.socket()
    sock.bind(("127.0.0.1", a.port))
    url = f"http://127.0.0.1:{sock.getsockname()[1]}"
    isock = socket.socket()
    isock.bind(("127.0.0.1", 0))
    internal_url = f"http://127.0.0.1:{isock.getsockname()[1]}"
    info = {"url": url, "internal_url": internal_url, "db": paths["db"], "allowlist": paths["allowlist"], "board_env": paths["env"],
            "picker_token_file": f"{paths['cfg']}/kd-picker.token",
            "leader_token_file": f"{paths['cfg']}/kd-leader.token",
            "device_token_file": f"{paths['cfg']}/device.token"}
    (d / "scratch.json").write_text(json.dumps(info, indent=1))
    print(json.dumps({"url": url, "internal_url": internal_url, "info": str(d / "scratch.json")}), flush=True)
    routed = ListenerRouter(app, app.state.internal_app, isock.getsockname()[1])
    uvicorn.Server(uvicorn.Config(routed, log_level="warning", access_log=False)).run(sockets=[sock, isock])
    return 0


if __name__ == "__main__":
    sys.exit(main())
