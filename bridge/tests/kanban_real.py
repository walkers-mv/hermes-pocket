"""A scratch native board for tests: the REAL installed kanban_db, a temp everything.

Every path kanban_db can resolve is pointed into tmp (kanban_db.py 0.19.0 L370-611:
HERMES_KANBAN_DB pins the DB, so the init lock and dispatch lock, which are siblings of it,
follow; HERMES_KANBAN_HOME anchors boards/logs/current; HERMES_KANBAN_WORKSPACES_ROOT and
HERMES_KANBAN_ATTACHMENTS_ROOT pin those; HERMES_HOME and HOME cover config.yaml,
profiles and anything that falls back to Path.home()/.hermes). tests/native/run_sidecar.py
audits every process it runs; `hits()` must stay empty.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Optional

from hermes_mobile_bridge.native_kanban import NativeKanban

HERMES_PY = Path(os.path.expanduser("~/.local/share/uv/tools/hermes-agent/bin/python"))
REAL_HERMES = Path(os.path.expanduser("~")) / ".hermes"  # computed before any HOME override
WRAPPER = Path(__file__).parent / "native" / "run_sidecar.py"


def available() -> bool:
    return HERMES_PY.exists()


class RealBoard:
    def __init__(self, tmp: Path, *, auto_decompose: bool = False, profiles: tuple = ()):
        self.tmp = tmp
        self.home = tmp / "home"
        self.hermes_home = self.home / ".hermes"
        self.kh = tmp / "kanban-home"
        self.hermes_home.mkdir(parents=True, exist_ok=True)
        self.kh.mkdir(parents=True, exist_ok=True)
        self.audit = tmp / "audit.log"
        self.audit.touch()
        self.clock_file = tmp / "clock"
        self.clock_file.write_text("")
        for p in profiles:
            (self.hermes_home / "profiles" / p).mkdir(parents=True, exist_ok=True)
        self.set_config(auto_decompose=auto_decompose)
        self.extra_env: dict = {}

    def set_config(self, *, auto_decompose: bool = False, max_spawn: Optional[int] = 0) -> None:
        lines = ["kanban:", f"  auto_decompose: {'true' if auto_decompose else 'false'}"]
        if max_spawn is not None:
            lines.append(f"  max_spawn: {max_spawn}")
        (self.hermes_home / "config.yaml").write_text("\n".join(lines) + "\n")

    def env(self) -> dict:
        return {
            "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
            "HOME": str(self.home), "HERMES_HOME": str(self.hermes_home),
            "HERMES_KANBAN_HOME": str(self.kh), "HERMES_KANBAN_DB": str(self.kh / "kanban.db"),
            "HERMES_KANBAN_WORKSPACES_ROOT": str(self.kh / "workspaces"),
            "HERMES_KANBAN_ATTACHMENTS_ROOT": str(self.kh / "attachments"),
            "KD_TEST_REAL_HERMES": str(REAL_HERMES), "KD_TEST_AUDIT_LOG": str(self.audit),
            "KD_TEST_CLOCK_FILE": str(self.clock_file), **self.extra_env,
        }

    def client(self, **kw) -> NativeKanban:
        return NativeKanban(str(HERMES_PY), script=WRAPPER, env=self.env(),
                            argv_prefix=[str(HERMES_PY), "-I"], **kw)

    def set_clock(self, t: Optional[float]) -> None:
        self.clock_file.write_text("" if t is None else repr(float(t)))

    def tick(self, *actions: dict):
        """Native helpers on this board (the gateway's stand-in: dispatch_once(max_spawn=0))."""
        r = subprocess.run([str(HERMES_PY), "-I", str(WRAPPER), "tick", json.dumps(list(actions))],
                           env=self.env(), capture_output=True, text=True, timeout=60)
        assert r.returncode == 0, r.stderr[-2000:]
        return json.loads(r.stdout.strip().splitlines()[-1])

    def hits(self) -> list:
        return [json.loads(x) for x in self.audit.read_text().splitlines() if x.strip()]
