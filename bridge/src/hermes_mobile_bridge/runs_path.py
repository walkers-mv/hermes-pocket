"""HERMES_CHAT_PATH=runs: translate Hermes `/v1/runs` events to the app's contract.

`/v1/runs/{id}/events` sends `data: {"event": ..., "run_id": ..., "timestamp": ...}`
blocks with no `event:` line, no seq, no message id, and no run.started /
message.started / tool.failed (api_server.py, Hermes 0.19.0). Apps 1.2.x / 1.3.0
speak the session-stream contract, so the bridge mints it here:

- a monotonic, contiguous `seq` per run on every forwarded event (`id: <seq>`);
- synthesized `run.started` and `message.started`, with one stable bridge
  message id for the turn;
- `message.delta` -> `assistant.delta {message_id, delta}`;
- `tool.started` / `tool.completed` keep their names (`tool.completed` with
  `error: true` becomes `tool.failed`), with `tool` renamed `tool_name`;
- `run.completed` -> `assistant.completed {message_id, content}` + `run.completed`
  + `done`; `run.failed` -> `error` + `done`; `run.cancelled` -> `bridge.cancelled`
  (no id, as on the session path);
- `approval.request` / `approval.responded` are forwarded (with seq) for apps
  that know them; the bridge adds an approval card in app.py.

`reasoning.available` and anything unknown are dropped (they aren't in the app
contract), and consume no seq.
"""

from __future__ import annotations

import json
import time
import uuid
from typing import Any, Optional

from .sse import SSEEvent

# Fields of approval.request worth showing. `command`/`description` are already
# redacted by Hermes (_redact_approval_command / redact_sensitive_text).
# `approval_id` (R1, Hermes patch approval-binding) names the one pending approval
# an answer may resolve.
APPROVAL_FIELDS = ("approval_id", "command", "description", "pattern_key", "pattern_keys", "choices",
                   "smart_denied", "allow_permanent")


def new_message_id() -> str:
    return "msg_" + uuid.uuid4().hex[:16]


class RunsTranslator:
    def __init__(self, *, session_id: str, run_id: str, message_id: str):
        self.session_id, self.run_id, self.message_id = session_id, run_id, message_id
        self.seq = 0
        self.terminal = False
        self.approvals = 0  # approval.request count, for stable card ids

    def _ev(self, name: str, payload: dict, ts: Optional[float] = None, *, seq: bool = True) -> SSEEvent:
        body: dict[str, Any] = {**payload, "session_id": self.session_id, "run_id": self.run_id}
        if seq:
            self.seq += 1
            body["seq"] = self.seq
        body["ts"] = ts if isinstance(ts, (int, float)) else time.time()
        return SSEEvent(event=name, data_lines=[json.dumps(body, ensure_ascii=False)])

    def start(self) -> list[SSEEvent]:
        return [self._ev("run.started", {}),
                self._ev("message.started", {"message": {"id": self.message_id, "role": "assistant"}})]

    def _done(self, content: str, usage: Any, ts: Optional[float]) -> list[SSEEvent]:
        self.terminal = True
        mid = self.message_id
        return [self._ev("assistant.completed", {"message_id": mid, "content": content}, ts),
                self._ev("run.completed", {"messages": [{"role": "assistant", "content": content}],
                                           "usage": usage if isinstance(usage, dict) else {}}, ts),
                self._ev("done", {}, ts)]

    def _failed(self, error: Any, ts: Optional[float]) -> list[SSEEvent]:
        self.terminal = True
        msg = error if isinstance(error, str) and error else "agent run failed"
        return [self._ev("error", {"message_id": self.message_id, "message": msg}, ts),
                self._ev("done", {}, ts)]

    def _cancelled(self) -> list[SSEEvent]:
        self.terminal = True
        return [SSEEvent(event="bridge.cancelled",
                         data_lines=[json.dumps({"session_id": self.session_id, "run_id": self.run_id})])]

    def feed(self, sse: SSEEvent) -> list[SSEEvent]:
        """One upstream SSE block -> zero or more app-contract events."""
        if self.terminal or not sse.data_lines:
            return []
        try:
            up = json.loads(sse.data)
        except ValueError:
            return []
        if not isinstance(up, dict):
            return []
        name = up.get("event") if isinstance(up.get("event"), str) else sse.event
        ts = up.get("timestamp")
        mid = self.message_id
        if name == "message.delta":
            delta = up.get("delta")
            return [self._ev("assistant.delta", {"message_id": mid, "delta": delta}, ts)] if isinstance(delta, str) else []
        if name == "tool.started":
            return [self._ev("tool.started", {"message_id": mid, "tool_name": up.get("tool"),
                                              "preview": up.get("preview")}, ts)]
        if name == "tool.completed":
            failed = bool(up.get("error"))
            return [self._ev("tool.failed" if failed else "tool.completed",
                             {"message_id": mid, "tool_name": up.get("tool"), "duration": up.get("duration")}, ts)]
        if name == "approval.request":
            self.approvals += 1
            body = {k: up[k] for k in APPROVAL_FIELDS if k in up}
            return [self._ev("approval.request", {"message_id": mid, "approval_index": self.approvals, **body}, ts)]
        if name == "approval.responded":
            body = {"message_id": mid, "choice": up.get("choice")}
            if isinstance(up.get("approval_id"), str):
                body["approval_id"] = up["approval_id"]  # R1: which approval was answered
            return [self._ev("approval.responded", body, ts)]
        if name == "run.completed":
            out = up.get("output")
            return self._done(out if isinstance(out, str) else "", up.get("usage"), ts)
        if name == "run.failed":
            return self._failed(up.get("error"), ts)
        if name == "run.cancelled":
            return self._cancelled()
        return []  # reasoning.available and anything new: not in the app contract

    def from_status(self, status: dict) -> Optional[list[SSEEvent]]:
        """Events lost (our upstream stream broke): finish from GET /v1/runs/{id}.

        None while the run is still going.
        """
        st = status.get("status")
        if st == "completed":
            out = status.get("output")
            return self._done(out if isinstance(out, str) else "", status.get("usage"), None)
        if st == "failed":
            return self._failed(status.get("error"), None)
        if st == "cancelled":
            return self._cancelled()
        return None
