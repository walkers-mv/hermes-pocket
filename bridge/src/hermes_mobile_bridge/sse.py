"""Incremental SSE framing for passthrough. Parses only what metadata logging needs."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Optional


@dataclass
class SSEEvent:
    event: str = "message"
    data_lines: list[str] = field(default_factory=list)
    comment: bool = False

    @property
    def data(self) -> str:
        return "\n".join(self.data_lines)

    def meta(self) -> dict:
        """Envelope fields Hermes puts in every payload. Never returns content."""
        try:
            payload = json.loads(self.data) if self.data_lines else {}
        except ValueError:
            return {}
        if not isinstance(payload, dict):
            return {}
        out = {}
        for key in ("run_id", "session_id", "seq"):
            if key in payload:
                out[key] = payload[key]
        return out

    def encode(self, event_id: Optional[int] = None) -> bytes:
        if self.comment:
            return b": keepalive\n\n"
        lines = [f"event: {self.event}"]
        if event_id is not None:
            # Lets EventSource clients send Last-Event-ID = Hermes seq.
            lines.append(f"id: {event_id}")
        lines.extend(f"data: {d}" for d in self.data_lines)
        return ("\n".join(lines) + "\n\n").encode()


class SSEParser:
    def __init__(self) -> None:
        self._cur: Optional[SSEEvent] = None

    def feed_line(self, line: str) -> Optional[SSEEvent]:
        """Feed one line (without terminator). Returns an event when a block ends."""
        if line == "":
            ev, self._cur = self._cur, None
            return ev
        cur = self._cur or SSEEvent()
        self._cur = cur
        if line.startswith(":"):
            cur.comment = True
        elif line.startswith("event:"):
            cur.event = line[6:].strip()
        elif line.startswith("data:"):
            value = line[5:]
            cur.data_lines.append(value[1:] if value.startswith(" ") else value)
        # id:/retry: from upstream are ignored; we re-derive id from seq.
        return None


def synthetic(event: str, payload: dict) -> bytes:
    return SSEEvent(event=event, data_lines=[json.dumps(payload)]).encode()
