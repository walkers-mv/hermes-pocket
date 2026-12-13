"""W3b-B Agent tab helpers. Everything here is READ-ONLY.

- git_head(): the checkout's HEAD commit, read from .git files directly (no `git`
  subprocess: under the unit's sandbox git may refuse the repo as unsafe).
- PatchChecker: runs `patches/apply-*.sh --check` (each script's --check path only
  reads: it exits before any cp/mv/patch-without-dry-run), with a timeout, in the
  background (A8); requests read its last result.
- read_text_capped(): MEMORY.md / USER.md / SOUL.md, never written, never logged.
- model_config(): default model, fallbacks and api_server model_routes from a
  Hermes config.yaml (read-only).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

import yaml

log = logging.getLogger("hermes_mobile_bridge")

SHA_RE = re.compile(r"^[0-9a-f]{40}([0-9a-f]{24})?$")
MEMORY_MAX_BYTES = 256 * 1024
PATCH_CHECK_TIMEOUT_S = 60.0
PATCH_CHECK_INTERVAL_S = 600.0  # A8: background re-check period
PATCH_CHECK_DELAY_S = 2.0  # A8: first check this long after start-up
PATCH_GLOB = "apply-*.sh"
PATCH_DETAIL_MAX = 200


# ------------------------------------------------------------------ git HEAD
def _git_dir(repo: Path) -> Optional[Path]:
    dot = repo / ".git"
    if dot.is_dir():
        return dot
    if dot.is_file():  # a worktree: "gitdir: /path/to/.git/worktrees/<name>"
        try:
            line = dot.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if line.startswith("gitdir:"):
            p = Path(line[len("gitdir:"):].strip())
            return p if p.is_absolute() else (repo / p).resolve()
    return None


def _read_ref(git_dir: Path, ref: str) -> Optional[str]:
    common = git_dir
    try:
        c = (git_dir / "commondir").read_text(encoding="utf-8").strip()
        common = (git_dir / c).resolve() if not Path(c).is_absolute() else Path(c)
    except OSError:
        pass
    for d in (git_dir, common):
        try:
            v = (d / ref).read_text(encoding="utf-8").strip()
            if SHA_RE.match(v):
                return v
        except OSError:
            continue
    try:
        for line in (common / "packed-refs").read_text(encoding="utf-8").splitlines():
            sha, _, name = line.partition(" ")
            if name.strip() == ref and SHA_RE.match(sha):
                return sha
    except OSError:
        pass
    return None


def git_head(repo: Optional[Path]) -> Optional[str]:
    """HEAD's commit sha of the checkout at `repo` (or an ancestor), or None."""
    if repo is None:
        return None
    for d in (repo, *repo.parents):
        gd = _git_dir(d)
        if gd is None:
            continue
        try:
            head = (gd / "HEAD").read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if head.startswith("ref:"):
            return _read_ref(gd, head[4:].strip())
        return head if SHA_RE.match(head) else None
    return None


def _common_dir(repo: Optional[Path]) -> Optional[Path]:
    """The shared .git dir of the checkout at `repo` (or an ancestor); refs/tags live here."""
    if repo is None:
        return None
    for d in (repo, *repo.parents):
        gd = _git_dir(d)
        if gd is None:
            continue
        try:
            c = (gd / "commondir").read_text(encoding="utf-8").strip()
            return (gd / c).resolve() if not Path(c).is_absolute() else Path(c)
        except OSError:
            return gd
    return None


def branch_head(repo: Optional[Path], branch: str) -> Optional[str]:
    """A2: refs/heads/<branch> of the checkout at `repo`, read-only from files."""
    common = _common_dir(repo)
    if common is None or not branch or ".." in branch or branch.startswith("/"):
        return None
    return _read_ref(common, f"refs/heads/{branch}")


def deploy_tags(repo: Optional[Path], sha: Optional[str], prefix: str = "deploy-") -> list[str]:
    """A2: the lightweight `deploy-*` tags pointing at `sha`, sorted (newest name last)."""
    common = _common_dir(repo)
    if common is None or not sha:
        return []
    found: set[str] = set()
    tags = common / "refs" / "tags"
    try:
        for f in tags.glob(prefix + "*"):
            try:
                if f.is_file() and f.read_text(encoding="utf-8").strip() == sha:
                    found.add(f.name)
            except OSError:
                continue
    except OSError:
        pass
    try:
        for line in (common / "packed-refs").read_text(encoding="utf-8").splitlines():
            v, _, name = line.partition(" ")
            name = name.strip()
            if v == sha and name.startswith("refs/tags/" + prefix):
                found.add(name[len("refs/tags/"):])
    except OSError:
        pass
    return sorted(found)


def default_repo_dir() -> Path:
    # <repo>/bridge/src/hermes_mobile_bridge/agent.py when run from the checkout.
    return Path(__file__).resolve().parents[3]


# ------------------------------------------------------------------ patches
class PatchChecker:
    """`<dir>/apply-*.sh --check`, all at once. Exit 0 = applied, 3 = not applied (would
    apply cleanly), anything else = mismatch/refused/error.

    A8: the checks never run on a request path. `loop()` (started by the app's lifespan)
    runs them `initial_delay_s` after start-up and then every `interval_s`; `snapshot()`
    answers at once from the last result. `run()` is single-flight: a caller that
    arrives while a check is running joins it instead of starting another."""

    def __init__(self, patches_dir: Optional[Path], *, tmp_dir: Optional[Path] = None,
                 interval_s: float = PATCH_CHECK_INTERVAL_S, initial_delay_s: float = PATCH_CHECK_DELAY_S,
                 timeout_s: float = PATCH_CHECK_TIMEOUT_S, wall=time.time):
        self.dir = patches_dir
        # GNU `patch --dry-run` still writes temp files under $TMPDIR (default /tmp). The
        # bridge unit's PrivateTmp=yes makes /tmp writable today; this private dir under
        # the bridge's own writable path keeps the checks honest without it (otherwise
        # every check reads "not applied").
        self.tmp_dir = tmp_dir
        self.interval_s = interval_s
        self.initial_delay_s = initial_delay_s
        self.timeout_s = timeout_s
        self.wall = wall
        self.result: Optional[list[dict]] = None  # last completed run (None: never, or it failed)
        self.error: Optional[str] = None          # why the last completed run failed
        self.checked_at: Optional[float] = None   # wall time the last run completed
        self.runs = 0                              # completed runs (tests, logs)
        self._task: Optional[asyncio.Task] = None

    def scripts(self) -> list[Path]:
        if self.dir is None or not self.dir.is_dir():
            return []
        return sorted(p for p in self.dir.glob(PATCH_GLOB) if p.is_file())

    @property
    def running(self) -> bool:
        return self._task is not None and not self._task.done()

    def start(self) -> asyncio.Task:
        """The in-flight run, or a new one. Never two at once."""
        if not self.running:
            self._task = asyncio.get_running_loop().create_task(self._run())
        return self._task

    async def run(self) -> list[dict]:
        """Wait for a run (joining one in flight) and return its result; raises if it failed.
        shield(): a cancelled caller (e.g. a dropped request) doesn't kill the shared run."""
        await asyncio.shield(self.start())
        if self.result is None:
            raise FileNotFoundError(self.error or "patch check failed")
        return self.result

    async def _run(self) -> None:
        t0 = time.monotonic()
        try:
            scripts = self.scripts()
            if not scripts:
                raise FileNotFoundError("no patch scripts found")
            self.result = list(await asyncio.gather(*(self._one(s) for s in scripts)))
            self.error = None
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - reported via snapshot()
            self.result, self.error = None, f"patch check unavailable ({type(exc).__name__})"
        self.checked_at = self.wall()
        self.runs += 1
        log.info("patch checks done n=%s ok=%s ms=%.0f", len(self.result or []), self.error is None,
                 (time.monotonic() - t0) * 1000)

    def snapshot(self) -> dict:
        """{state, patches, checked_at, running, error}. state: "checking" before the first
        run completes, then "ok" or "error" (the last completed run's outcome)."""
        if self.checked_at is None:
            state = "checking"
        else:
            state = "ok" if self.error is None else "error"
        return {"state": state, "patches": self.result, "checked_at": self.checked_at,
                "running": self.running, "error": self.error}

    async def loop(self) -> None:
        """Background schedule: once shortly after start-up, then every interval_s."""
        await asyncio.sleep(self.initial_delay_s)
        first = True
        while True:
            try:
                # A request may already have kicked off (or finished) the first run.
                if not first or self.checked_at is None or self.running:
                    await self.run()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - already recorded in snapshot()
                pass
            first = False
            if self.interval_s <= 0:
                return
            await asyncio.sleep(self.interval_s)

    async def wait_idle(self) -> None:
        """Wait for the in-flight run, if any (never starts one)."""
        if self._task is not None:
            await asyncio.gather(asyncio.shield(self._task), return_exceptions=True)

    async def aclose(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)

    async def _one(self, script: Path) -> dict:
        name = script.name[len("apply-"):-len(".sh")]
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}  # the import must not write .pyc
        if self.tmp_dir is not None:
            try:
                self.tmp_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
                env["TMPDIR"] = str(self.tmp_dir)
            except OSError as exc:
                log.warning("patch check tmpdir unavailable error=%s", type(exc).__name__)
        t0 = time.monotonic()
        try:
            proc = await asyncio.create_subprocess_exec(
                "bash", str(script), "--check", stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=env,
                start_new_session=True)
        except OSError as exc:
            log.warning("patch check name=%s error=%s", name, type(exc).__name__)
            return {"name": name, "applied": False, "detail": f"could not run ({type(exc).__name__})"}
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), self.timeout_s)
        except asyncio.TimeoutError:
            try:
                os.killpg(proc.pid, 9)
            except ProcessLookupError:
                pass
            await proc.wait()
            log.warning("patch check name=%s timeout", name)
            return {"name": name, "applied": False, "detail": "check timed out"}
        except asyncio.CancelledError:  # bridge shutdown: don't leave the script behind
            try:
                os.killpg(proc.pid, 9)
            except ProcessLookupError:
                pass
            raise
        rc = proc.returncode
        lines = [ln.strip() for ln in out.decode("utf-8", "replace").splitlines() if ln.strip()]
        detail = (lines[-1] if lines else f"exit {rc}")[:PATCH_DETAIL_MAX]
        log.info("patch check name=%s rc=%s ms=%.0f", name, rc, (time.monotonic() - t0) * 1000)
        return {"name": name, "applied": rc == 0, "detail": detail}


# ------------------------------------------------------------------ memory
def hermes_home(profile: str) -> Path:
    home = Path(os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes"))
    return home if profile == "default" else home / "profiles" / profile


def read_text_capped(path: Path, cap: int = MEMORY_MAX_BYTES) -> Optional[dict]:
    """{text, mtime, size, truncated} or None if missing. Opened read-only; at most
    `cap` bytes are read (cut on a UTF-8 boundary)."""
    try:
        with open(path, "rb") as f:
            st = os.fstat(f.fileno())
            data = f.read(cap + 1)
    except FileNotFoundError:
        return None
    truncated = len(data) > cap
    data = data[:cap]
    text = data.decode("utf-8", "ignore" if truncated else "replace")
    return {"text": text, "mtime": st.st_mtime, "size": st.st_size, "truncated": truncated}


# ------------------------------------------------------------------ model
def _model_entry(x: Any) -> Optional[dict]:
    if isinstance(x, dict) and isinstance(x.get("model"), str):
        return {"model": x["model"], "provider": x.get("provider") if isinstance(x.get("provider"), str) else None}
    if isinstance(x, str) and x.strip():
        return {"model": x.strip(), "provider": None}
    return None


def model_config(config_path: Path) -> dict:
    """{default, provider, fallbacks: [{model, provider}], routes: {alias: {model, provider}}}.
    Hermes 0.19.0 keeps fallbacks in `fallback_providers` (a list, or a JSON string of
    one; hermes_cli/fallback_config.py) and the legacy single `fallback_model`; routes
    in platforms.api_server.extra.model_routes (api_server.py _parse_model_routes)."""
    with open(config_path, encoding="utf-8") as f:
        cfg = yaml.safe_load(f) or {}
    if not isinstance(cfg, dict):
        raise ValueError("config is not a mapping")
    m = cfg.get("model")
    default = provider = None
    if isinstance(m, dict):
        default = m.get("default") if isinstance(m.get("default"), str) else None
        provider = m.get("provider") if isinstance(m.get("provider"), str) else None
    elif isinstance(m, str):
        default = m
    raw = cfg.get("fallback_providers")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = []
    fallbacks = [e for e in (_model_entry(x) for x in (raw if isinstance(raw, list) else [])) if e]
    legacy = _model_entry(cfg.get("fallback_model"))
    if legacy and legacy not in fallbacks:
        fallbacks.append(legacy)
    routes: dict[str, dict] = {}
    try:
        rr = cfg["platforms"]["api_server"]["extra"]["model_routes"]
    except (KeyError, TypeError):
        rr = None
    if isinstance(rr, dict):
        for alias, v in rr.items():
            e = _model_entry(v)
            if isinstance(alias, str) and e:
                routes[alias] = e
    return {"default": default, "provider": provider, "fallbacks": fallbacks, "routes": routes}
