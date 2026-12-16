"""Runs outlive connections (AGENTS.md: "run lifetime is not connection lifetime").

A `Run` is one agent turn. A background task owns the upstream stream for the
whole turn and appends every chunk it would send the phone (exact bytes, with its
`id: <seq>` line) to the run's bounded buffer. Phones are only readers: the POST
that started the turn and any later `GET .../runs/{run_id}/events` follow the
buffer. A reader going away just leaves the run *detached*; it never stops it.

Lifecycle:   running -> completed | failed | cancelled
Attachment:  attached (>= 1 reader) / detached (0 readers after having had one).
Detached is not a lifecycle state, and not a leak: like the Telegram gateway, the
run always goes to completion and its reply is durable in Hermes history. Only an
explicit cancel stops a run early (runaway protection is Hermes' own agent
timeout). The TTL applies to the *buffer*: a finished run stays resumable for
retain_s, after which resume is 404 and the app refetches messages.
R6: a purged session (temporary chat closed/expired, or any chat deleted) evicts
its runs at once, for every user (RunRegistry.evict_session): no replay after that.

Seq bookkeeping: Hermes events carry `id: <seq>`. Bridge events (card,
artifact.created, bridge.cancelled, error) carry no id. Each is anchored to the
seq written before it and replayed at-least-once: a resume with `after=N` gets the
seqless events anchored at N too, because an SSE client's Last-Event-ID doesn't
move for an event without an id. Those events are idempotent on the client
(cards dedupe by `card.id`).
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections import deque
from dataclasses import dataclass
from typing import Iterable, Optional

TERMINAL = frozenset({"completed", "failed", "cancelled"})
PREVIEW_MAX = 120  # RD-B4: current_tool / current_preview cap

_ID_RE = re.compile(rb"^id: (\d+)$", re.M)


def chunk_seq(chunk: bytes) -> Optional[int]:
    m = _ID_RE.search(chunk)
    return int(m.group(1)) if m else None


@dataclass
class RunLimits:
    max_events: int = 10_000           # per-run buffer cap...
    max_bytes: int = 8 * 1024 * 1024   # ...whichever is hit first
    retain_s: float = 1800.0           # a finished run's buffer is kept this long
    max_finished: int = 16             # and at most this many finished runs' buffers


class Run:
    def __init__(self, *, user_id: int, profile: str, session_id: str, device_id: int, row: int,
                 limits: RunLimits, chat_path: str = "session"):
        self.chat_path = chat_path  # "session" or "runs" (config.Settings.chat_path)
        self.user_id, self.profile, self.session_id = user_id, profile, session_id
        self.device_id, self.row, self.limits = device_id, row, limits
        self.run_id: Optional[str] = None
        self.turn_id: Optional[str] = None  # SEND (P1-A): the app's turn_id, if it sent one
        self.steers = 0  # DR-5: POST /steer calls forwarded for this run
        # R1: approvals Hermes is waiting on, by Hermes's approval_id (oldest first):
        # {approval_id: {"approval_id", "command", "description", "expires_at", "index"}}.
        # Only these ids may be answered; an answer is forwarded with its id.
        self.approvals: dict[str, dict] = {}
        # R1: approval.requests that came without an approval_id (Hermes lacks the
        # approval-binding patch). Those can't be answered from the phone (fail closed).
        self.unbound_approvals = 0
        self.status = "running"
        self.started_at = time.monotonic()
        self.finished_at: Optional[float] = None
        self.readers = 0
        self.detached_at: Optional[float] = None
        # Control queue for the producer task: upstream lines plus sentinels.
        self.queue: asyncio.Queue = asyncio.Queue()
        self.pump: Optional[asyncio.Task] = None
        self.task: Optional[asyncio.Task] = None
        # Buffer: (anchor_seq, seq|None, bytes); `base` = absolute index of entries[0].
        self.entries: deque = deque()
        self.base = 0
        self.size = 0
        self.trimmed_through = 0
        self.last_seq = 0
        self.purged = False  # R6: its session was purged; nothing is buffered from now on
        self._changed = asyncio.Event()
        # RD-B4: progress for /runs?active=1 and Pulse. Memory only: the preview is tool
        # arguments, never persisted or logged.
        self.step = 0            # tool.started events seen
        self.tool_count = 0      # tools finished (tool.completed + tool.failed)
        self.tool_ms = 0         # summed tool durations Hermes reported (RD-B6)
        self.current_tool: Optional[str] = None
        self.current_preview: Optional[str] = None
        self._in_flight = 0
        # Session title for the run lists, fetched once per run (lazily, by the routes).
        self.session_title: Optional[str] = None
        self.title_tried_at: Optional[float] = None

    # ------------------------------------------------------------- lifecycle
    @property
    def done(self) -> bool:
        return self.status in TERMINAL

    @property
    def detached(self) -> bool:
        return not self.done and self.readers == 0 and self.detached_at is not None

    def finish(self, status: str) -> None:
        assert status in TERMINAL, status
        if not self.done:
            self.status = status
            self.finished_at = time.monotonic()
            self.approvals.clear()  # R1: Hermes drops a finished run's queue; so do we
            self.current_tool = self.current_preview = None  # RD-B4: nothing is running now
            self._wake()

    def stop(self, sentinel: object) -> None:
        """Ask the producer to end the run (explicit cancel, or bridge shutdown). Closes upstream."""
        if not self.done:
            self.queue.put_nowait(sentinel)
            if self.pump is not None:
                # Closing the upstream HTTP response is the only cancel signal Hermes
                # offers for session streams (README: Cancellation).
                self.pump.cancel()

    # -------------------------------------------------------------- progress
    def tool_event(self, event: str, payload: Optional[dict]) -> None:
        """RD-B4: count a tool.started / tool.completed / tool.failed the relay forwarded."""
        payload = payload if isinstance(payload, dict) else {}
        name = payload.get("tool_name", payload.get("tool"))
        name = name[:PREVIEW_MAX] if isinstance(name, str) and name else None
        if event == "tool.started":
            self.step += 1
            self._in_flight += 1
            self.current_tool = name
            pv = payload.get("preview")
            self.current_preview = " ".join(pv.split())[:PREVIEW_MAX] or None if isinstance(pv, str) else None
            return
        self.tool_count += 1
        d = payload.get("duration")
        if isinstance(d, (int, float)) and not isinstance(d, bool) and 0 <= d < 86400:
            self.tool_ms += int(d * 1000)
        self._in_flight = max(0, self._in_flight - 1)
        if self._in_flight == 0:
            self.current_tool = self.current_preview = None

    # ------------------------------------------------------------ attachment
    def attach(self) -> Optional[float]:
        """A reader starts. Returns ms the run had been detached, if it was."""
        was = self.detached_at if self.detached else None
        self.readers += 1
        self.detached_at = None
        return None if was is None else (time.monotonic() - was) * 1000

    def detach(self) -> bool:
        """A reader goes away. True if that left a live run with no reader."""
        self.readers = max(0, self.readers - 1)
        if self.readers == 0 and not self.done:
            self.detached_at = time.monotonic()
            return True
        return False

    # ---------------------------------------------------------------- buffer
    def append(self, chunk: bytes) -> None:
        if self.purged:
            return
        seq = chunk_seq(chunk)
        if seq is not None:
            self.last_seq = max(self.last_seq, seq)
        self.entries.append((self.last_seq, seq, chunk))
        self.size += len(chunk)
        while len(self.entries) > self.limits.max_events or (
                self.size > self.limits.max_bytes and len(self.entries) > 1):
            anchor, _, old = self.entries.popleft()
            self.base += 1
            self.size -= len(old)
            self.trimmed_through = max(self.trimmed_through, anchor)
        self._wake()

    def _wake(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()

    def changed(self) -> asyncio.Event:
        return self._changed

    def trimmed_for(self, after: int) -> bool:
        """True when events with seq > after have already been dropped."""
        return after < self.trimmed_through

    def start_index(self, after: int) -> int:
        """Absolute index of the first entry to replay for `after`."""
        for i, (anchor, seq, _) in enumerate(self.entries):
            if (seq is not None and seq > after) or (seq is None and anchor >= after):
                return self.base + i
        return self.base + len(self.entries)

    def read(self, index: int) -> tuple[list[bytes], int, bool]:
        """(chunks from absolute `index`, next index, fell_behind)."""
        if index < self.base:
            return [], index, True
        chunks = [c for _, _, c in list(self.entries)[index - self.base:]]
        return chunks, self.base + len(self.entries), False


    def purge(self) -> None:
        """R6: drop every buffered chunk (the response content) now, and buffer nothing
        more. A reader still following sees `fell_behind` and stops; a resume can no
        longer replay."""
        self.purged = True
        self.base += len(self.entries)
        self.entries.clear()
        self.size = 0
        self.trimmed_through = max(self.trimmed_through, self.last_seq) + 1
        self._wake()

    def usage(self) -> Optional[dict]:
        """`usage` of this run's buffered run.completed event, if it got that far."""
        for _, _, chunk in reversed(self.entries):
            if not chunk.startswith(b"event: run.completed\n"):
                continue
            for line in chunk.split(b"\n"):
                if line.startswith(b"data: "):
                    try:
                        u = json.loads(line[6:]).get("usage")
                    except (ValueError, AttributeError):
                        return None
                    return u if isinstance(u, dict) else None
        return None


class RunRegistry:
    """Runs by (user_id, run_id), for resume. Finished runs' buffers are pruned after retain_s."""

    def __init__(self) -> None:
        self._runs: dict[tuple[int, str], Run] = {}

    def index(self, run: Run) -> None:
        self.prune()
        assert run.run_id is not None
        if run.purged:
            return  # R6: its session is gone
        self._runs[(run.user_id, run.run_id)] = run

    def get(self, *, user_id: int, profile: str, session_id: str, run_id: str) -> Optional[Run]:
        """The caller's run, or None: unknown, pruned and someone else's look the same."""
        self.prune()
        run = self._runs.get((user_id, run_id))
        if run is None or run.profile != profile or run.session_id != session_id:
            return None
        return run

    def prune(self, now: Optional[float] = None) -> None:
        now = time.monotonic() if now is None else now
        finished = sorted((r.finished_at, k) for k, r in self._runs.items() if r.done)
        drop = {k for t, k in finished if now - t > self._runs[k].limits.retain_s}
        if finished:
            keep = self._runs[finished[-1][1]].limits.max_finished
            drop |= {k for _, k in finished[:max(0, len(finished) - keep)]}
        for k in drop:
            del self._runs[k]

    def latest(self, *, user_id: int, profile: str, session_id: str) -> Optional[Run]:
        """The caller's most recently started run on this session that is still registered."""
        self.prune()
        mine = [r for (uid, _), r in self._runs.items()
                if uid == user_id and r.profile == profile and r.session_id == session_id]
        return max(mine, key=lambda r: r.started_at, default=None)

    def evict_session(self, profile: str, session_id: str, extra: Iterable[Run] = ()) -> int:
        """R6: forget every run of this session (all users) and purge their buffers now,
        instead of keeping them for retain_s. `extra` are runs not indexed yet (no run
        id): purged too. A live one keeps running upstream but buffers nothing more and
        can't be indexed again. Returns how many runs were purged."""
        keys = [k for k, r in self._runs.items() if r.profile == profile and r.session_id == session_id]
        runs = {id(r): r for r in (self._runs.pop(k) for k in keys)}
        runs.update({id(r): r for r in extra if r.profile == profile and r.session_id == session_id})
        for run in runs.values():
            run.purge()
        return len(runs)

    def live(self) -> list[Run]:
        return [r for r in self._runs.values() if not r.done]

    def __len__(self) -> int:
        return len(self._runs)
