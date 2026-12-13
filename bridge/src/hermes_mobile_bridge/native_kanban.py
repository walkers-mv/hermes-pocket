"""NativeKanban: the bridge's client for the kanban sidecar (design v2.3).

The bridge venv can't import Hermes and the API server has no kanban route, so the
bridge runs `native/kanban_sidecar.py` under Hermes's own interpreter as ONE long-lived
child and talks JSON lines to it.

- Lazy: nothing starts until the first /kanban call (other tests and a bridge with the
  board unused never spawn it).
- Serialised: one request in flight at a time (a single pipe; writes must be serial
  anyway). Per-request timeout 5 s; a timeout kills the child (its state is unknown).
- Gate: every (re)start runs `schema_check`; a failure keeps the board unavailable and
  is retried after `gate_retry_s`. Unavailable -> callers answer 503
  native_kanban_unavailable, never stale or guessed data.
- Restart on exit with an exponential backoff.
- Logs: op, ms, ok/error code. Never args or results (titles, notes, questions, comments).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Optional

log = logging.getLogger("hermes_mobile_bridge")

SIDECAR = Path(__file__).parent / "native" / "kanban_sidecar.py"
DEFAULT_PYTHON = "~/.local/share/uv/tools/hermes-agent/bin/python"
LINE_LIMIT = 16 * 1024 * 1024


class NativeUnavailable(Exception):
    """The sidecar can't answer (not started, gate failed, crashed, timed out)."""


class NativeRefused(Exception):
    """The sidecar answered with an error code (a refusal or not-found)."""

    def __init__(self, code: str, message: str):
        super().__init__(code)
        self.code, self.message = code, message


class NativeKanban:
    def __init__(self, python: str = DEFAULT_PYTHON, *, script: Path = SIDECAR,
                 env: Optional[dict] = None, argv_prefix: Optional[list[str]] = None,
                 timeout_s: float = 5.0, gate_retry_s: float = 60.0, max_backoff_s: float = 30.0):
        self.python = os.path.expanduser(python)
        self.script = Path(script)
        self.env = env  # None = inherit the bridge's environment (production)
        self.argv_prefix = argv_prefix  # tests: a wrapper that audits the sidecar
        self.timeout_s = timeout_s
        self.gate_retry_s = gate_retry_s
        self.max_backoff_s = max_backoff_s
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._lock = asyncio.Lock()
        self._next_id = 0
        self._retry_at = 0.0
        self._backoff = 0.5
        self.gate: dict = {"ok": None, "version": None, "problems": []}

    # ------------------------------------------------------------ lifecycle
    def status(self) -> dict:
        """For /health-style reporting: never contains board data."""
        state = "stopped" if self._proc is None else "running"
        if self.gate.get("ok") is False:
            state = "unavailable"
        return {"state": state, "version": self.gate.get("version"), "problems": list(self.gate.get("problems") or [])}

    async def _start(self) -> None:
        now = time.monotonic()
        if now < self._retry_at:
            raise NativeUnavailable("backoff")
        argv = [*(self.argv_prefix or [self.python, "-I"]), str(self.script)]
        try:
            self._proc = await asyncio.create_subprocess_exec(
                *argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, env=self.env, limit=LINE_LIMIT)
        except OSError as exc:
            self._fail(f"spawn: {type(exc).__name__}")
            raise NativeUnavailable("spawn failed") from None
        log.info("kanban sidecar started pid=%s", self._proc.pid)
        try:
            gate = await self._roundtrip("schema_check", {})
        except NativeUnavailable:
            self._fail("schema_check: no answer")
            raise
        self.gate = {"ok": bool(gate.get("ok")), "version": gate.get("version"),
                     "problems": [str(p)[:120] for p in gate.get("problems") or []]}
        if not self.gate["ok"]:
            log.warning("kanban sidecar gate failed problems=%s", len(self.gate["problems"]))
            await self._kill()
            self._retry_at = time.monotonic() + self.gate_retry_s
            raise NativeUnavailable("schema gate")
        self._backoff = 0.5

    def _fail(self, why: str) -> None:
        log.warning("kanban sidecar unavailable reason=%s", why.split(":")[0])
        self._retry_at = time.monotonic() + self._backoff
        self._backoff = min(self._backoff * 2, self.max_backoff_s)

    async def _kill(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(proc.wait(), 2.0)
        except asyncio.TimeoutError:
            pass

    async def aclose(self) -> None:
        async with self._lock:
            proc = self._proc
            if proc is not None and proc.returncode is None and proc.stdin is not None:
                try:
                    proc.stdin.close()
                    await asyncio.wait_for(proc.wait(), 2.0)
                except (asyncio.TimeoutError, BrokenPipeError, ConnectionResetError):
                    pass
            await self._kill()

    # ------------------------------------------------------------ calls
    async def _roundtrip(self, op: str, args: dict) -> Any:
        proc = self._proc
        assert proc is not None and proc.stdin is not None and proc.stdout is not None
        self._next_id += 1
        rid = self._next_id
        line = json.dumps({"id": rid, "op": op, "args": args}, ensure_ascii=False) + "\n"
        try:
            proc.stdin.write(line.encode("utf-8"))
            await asyncio.wait_for(proc.stdin.drain(), self.timeout_s)
            while True:
                raw = await asyncio.wait_for(proc.stdout.readline(), self.timeout_s)
                if not raw:
                    raise ConnectionResetError("sidecar closed stdout")
                msg = json.loads(raw)
                if isinstance(msg, dict) and msg.get("id") == rid:
                    break
        except (asyncio.TimeoutError, ConnectionResetError, BrokenPipeError, ValueError, OSError) as exc:
            log.warning("kanban sidecar op=%s failed kind=%s", op, type(exc).__name__)
            await self._kill()
            self._fail(type(exc).__name__)
            raise NativeUnavailable("no answer") from None
        if msg.get("ok"):
            return msg.get("result")
        err = msg.get("error") or {}
        raise NativeRefused(str(err.get("code") or "internal"), str(err.get("message") or ""))

    async def call(self, op: str, **args: Any) -> Any:
        async with self._lock:
            if self._proc is None or self._proc.returncode is not None:
                if self._proc is not None:  # restart at once; _start backs off if starting fails
                    log.warning("kanban sidecar exited code=%s", self._proc.returncode)
                    self._proc = None
                await self._start()
            t0 = time.monotonic()
            code = "ok"
            try:
                return await self._roundtrip(op, args)
            except NativeRefused as exc:
                code = exc.code
                raise
            except NativeUnavailable:
                code = "unavailable"
                raise
            finally:
                log.info("kanban sidecar op=%s ms=%d code=%s", op, (time.monotonic() - t0) * 1000, code)
