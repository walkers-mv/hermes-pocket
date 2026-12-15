"""Fake Hermes upstream (no network) + bridge fixtures."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass, field

import httpx
import pytest

from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.config import Settings
from hermes_mobile_bridge.db import Store

UPSTREAM_KEY = "test-upstream-key-0123456789"
SECRET_TEXT = "PURPLE-ELEPHANT-SECRET-42"
SECRET_ARG = "/home/alice/very-private-arg.txt"


def sse(name: str, payload: dict) -> bytes:
    return f"event: {name}\ndata: {json.dumps(payload)}\n\n".encode()


def default_script(session_id: str, run_id: str = "run_abc",
                   final: str = "Hello " + SECRET_TEXT, deltas: list | None = None) -> list[tuple[str, dict]]:
    base = {"session_id": session_id, "run_id": run_id}
    evs = [
        ("run.started", {"user_message": {"role": "user", "content": SECRET_TEXT}}),
        ("message.started", {"message": {"id": "msg_1", "role": "assistant"}}),
        ("tool.started", {"message_id": "msg_1", "tool_name": "read_file", "preview": SECRET_ARG,
                          "args": {"path": SECRET_ARG}}),
        ("tool.completed", {"message_id": "msg_1", "tool_name": "read_file", "preview": SECRET_ARG,
                            "args": {"path": SECRET_ARG}}),
        *[("assistant.delta", {"message_id": "msg_1", "delta": d})
          for d in (deltas if deltas is not None else ["Hel", "lo ", SECRET_TEXT])],
        ("assistant.completed", {"message_id": "msg_1", "content": final}),
        ("run.completed", {"messages": [{"role": "assistant", "content": final}],
                           "usage": {"total_tokens": 3}}),
        ("done", {}),
    ]
    return [(n, {**p, **base, "seq": i + 1, "ts": 0.0}) for i, (n, p) in enumerate(evs)]


class FakeStream(httpx.AsyncByteStream):
    def __init__(self, chunks: list[bytes], hang: bool, owner: "FakeHermes"):
        self.chunks, self.hang, self.owner = chunks, hang, owner

    async def __aiter__(self):
        for i, c in enumerate(self.chunks):
            yield c
            await asyncio.sleep(self.owner.gap_s if i == self.owner.gap_after else 0)
            if self.owner.gate is not None and i == self.owner.gate_after:
                self.owner.streaming.set()
                await self.owner.gate.wait()  # mid-turn until the test releases it
        if self.hang:
            self.owner.streaming.set()
            await asyncio.Event().wait()  # a run that never finishes

    async def aclose(self) -> None:
        self.owner.closed.set()


RUNS_ID = "run_v1abc"  # the fake /v1/runs run id
APPROVAL_ID = "0123456789abcdef0123456789abcdef"  # R1: the fake approval.request's approval_id


def runs_script(final: str = "Hello " + SECRET_TEXT, deltas: list | None = None) -> list[dict]:
    """What Hermes 0.19.0 /v1/runs/{id}/events sends: no seq, no message id."""
    d = deltas if deltas is not None else ["Hel", "lo ", SECRET_TEXT]
    base = {"run_id": RUNS_ID, "timestamp": 1.0}
    return [{**base, **e} for e in (
        {"event": "message.delta", "delta": d[0]},
        {"event": "tool.started", "tool": "read_file", "preview": SECRET_ARG},
        {"event": "tool.completed", "tool": "read_file", "duration": 0.1, "error": False},
        *({"event": "message.delta", "delta": x} for x in d[1:]),
        {"event": "reasoning.available", "text": "thinking about " + SECRET_TEXT},
        {"event": "run.completed", "output": final, "usage": {"total_tokens": 3}},
    )]


class FakeRunStream(httpx.AsyncByteStream):
    """/v1/runs/{id}/events fed from a queue: dict -> `data:` block, None -> close,
    "BREAK" -> the connection drops mid-run."""

    def __init__(self, owner: "FakeHermes"):
        self.owner = owner

    async def __aiter__(self):
        q = self.owner.run_q
        while True:
            self.owner.streaming.set()
            ev = await q.get()
            if ev is None:
                yield b": stream closed\n\n"
                return
            if ev == "BREAK":
                raise httpx.ReadError("connection reset")
            yield f"data: {json.dumps(ev)}\n\n".encode()
            await asyncio.sleep(0)

    async def aclose(self) -> None:
        self.owner.closed.set()


def stamp_profile(base, request: httpx.Request, resp: httpx.Response) -> httpx.Response:
    """R3: what the profile-confirm Hermes patch does, per `base.served_profile`
    (a FakeHermes). Fakes that wrap FakeHermes call this on their own responses."""
    m = re.match(r"/p/([^/]+)/", request.url.path)
    if m and base.served_profile is not None and "X-Hermes-Profile" not in resp.headers:
        resp.headers["X-Hermes-Profile"] = m.group(1) if base.served_profile == "echo" else base.served_profile
    return resp


@dataclass
class FakeHermes:
    requests: list[dict] = field(default_factory=list)
    hang: bool = False
    streaming: asyncio.Event = field(default_factory=asyncio.Event)
    closed: asyncio.Event = field(default_factory=asyncio.Event)
    down: bool = False
    final: str = "Hello " + SECRET_TEXT  # assistant.completed content
    history: list = field(default_factory=list)  # GET .../messages data
    deltas: list | None = None  # assistant.delta chunks (default: "Hel","lo ",SECRET)
    gap_after: int | None = None  # go silent after this stream chunk index...
    gap_s: float = 0.0  # ...for this long (a long tool call)
    gate: asyncio.Event | None = None  # pause the stream after chunk `gate_after` until set
    gate_after: int = 0
    # /v1/runs
    run_q: asyncio.Queue = field(default_factory=asyncio.Queue)
    runs_hold: bool = False  # True: the test feeds run_q itself
    runs_start_status: int = 202
    runs_stop_status: int = 200
    run_status: dict = field(default_factory=lambda: {"status": "running"})  # GET /v1/runs/{id}
    approval_pending: bool = False
    # R1 (patch approval-binding): advertise features.run_approval_binding and answer
    # only `approval_id` == pending_approval_id (else 409 approval_stale). False = an
    # unpatched Hermes (FIFO, no feature).
    approval_binding: bool = True
    pending_approval_id: str = APPROVAL_ID
    # STEER: POST /v1/runs/{id}/steer (the host patch); status 200 = steered.
    steer_status: int = 200
    steers: list = field(default_factory=list)  # (run_id, text) Hermes accepted
    caps_features: dict | None = None  # GET /v1/capabilities features; None = no route (404)
    # SEND (send-safety): count accepted turns; pause or lose the acceptance reply.
    runs_started: int = 0  # POST /v1/runs (and chat/stream) that Hermes accepted
    start_entered: asyncio.Event = field(default_factory=asyncio.Event)  # a turn POST arrived
    start_gate: asyncio.Event | None = None  # hold the acceptance reply until set
    lose_responses: int = 0  # the next N accepted turns' replies are lost (ReadError)
    persist_user: bool = False  # accepted input lands in history (Hermes persists per step)
    reply_after: str | None = None  # ...and so does this assistant reply
    # R3 profile-confirm patch: X-Hermes-Profile on every /p/ response. "echo" = the
    # patched multiplexing Hermes (the prefix's profile); None = unpatched (no header);
    # any other string = Hermes served that profile instead (e.g. multiplexing off).
    served_profile: str | None = "echo"

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        return stamp_profile(self, request, await self._route(request))

    async def _route(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("connection refused", request=request)
        body = json.loads(request.content) if request.content else None
        path = request.url.path
        self.requests.append({"method": request.method, "path": path, "json": body,
                              "auth": request.headers.get("authorization"),
                              "query": dict(request.url.params)})
        if request.headers.get("authorization") != f"Bearer {UPSTREAM_KEY}":
            return httpx.Response(401, json={"error": {"message": "Invalid API key"}})
        if path == "/health" or re.fullmatch(r"/p/[^/]+/health", path):
            return httpx.Response(200, json={"status": "ok", "platform": "hermes-agent", "version": "0.19.0"})
        if path == "/v1/capabilities" and (self.caps_features is not None or self.approval_binding):
            features = dict(self.caps_features or {})
            if self.approval_binding:
                features["run_approval_binding"] = True
            return httpx.Response(200, json={"object": "hermes.api_server.capabilities",
                                             "features": features})
        m = re.fullmatch(r"/p/([^/]+)/api/sessions", path)
        if m and request.method == "GET":
            prof = m.group(1)
            return httpx.Response(200, json={"object": "list", "data": [{"id": f"sess_{prof}"}],
                                             "has_more": False})
        if m and request.method == "POST":
            return httpx.Response(201, json={"object": "hermes.session",
                                             "session": {"id": f"new_{m.group(1)}", **(body or {})}})
        m = re.fullmatch(r"/p/([^/]+)/api/sessions/([^/]+)", path)
        if m and request.method == "GET":  # KANBAN: a run's log handle is checked here
            if m.group(2) == "missing":
                return httpx.Response(404, json={"error": {"code": "session_not_found"}})
            return httpx.Response(200, json={"object": "hermes.session",
                                             "session": {"id": m.group(2), "started_at": 1764320000.0}})
        if m and request.method in ("PATCH", "DELETE"):
            sid = m.group(2)
            if sid == "missing":
                return httpx.Response(404, json={"error": {"code": "session_not_found"}})
            if request.method == "DELETE":
                return httpx.Response(200, json={"object": "hermes.session.deleted", "id": sid,
                                                 "deleted": True})
            return httpx.Response(200, json={"object": "hermes.session",
                                             "session": {"id": sid, **(body or {})}})
        m = re.fullmatch(r"/p/([^/]+)/api/sessions/([^/]+)/messages", path)
        if m:
            if m.group(2) == "missing":
                return httpx.Response(404, json={"error": {"code": "session_not_found"}})
            return httpx.Response(200, json={"object": "list", "session_id": m.group(2),
                                             "data": json.loads(json.dumps(self.history))})
        m = re.fullmatch(r"/p/([^/]+)/v1/runs(?:/([^/]+)(/events|/stop|/approval|/steer)?)?", path)
        if m:
            return await self._runs(request, m.group(2), m.group(3), body)
        m = re.fullmatch(r"/p/([^/]+)/api/sessions/([^/]+)/chat/stream", path)
        if m:
            sid = m.group(2)
            if sid == "missing":
                return httpx.Response(404, json={"error": {"code": "session_not_found"}})
            await self._accept(request, (body or {}).get("message"))
            script = default_script(sid, final=self.final, deltas=self.deltas)
            chunks = [b": keepalive\n\n"] + [sse(n, p) for n, p in script]
            if self.hang:
                chunks = chunks[:6]  # stop mid-turn after the first delta
            return httpx.Response(200, headers={"content-type": "text/event-stream"},
                                  stream=FakeStream(chunks, self.hang, self))
        return httpx.Response(404, json={"error": {"code": "not_found"}})


async def _fake_runs(self, request: httpx.Request, run_id, tail, body) -> httpx.Response:
    if run_id is None and request.method == "POST":
        if self.runs_start_status != 202:
            return httpx.Response(self.runs_start_status, json={"error": {"code": "rate_limited"}})
        await self._accept(request, body.get("input"))
        if not self.runs_hold:
            while not self.run_q.empty():  # a previous run's unread close sentinel
                self.run_q.get_nowait()
            for ev in runs_script(self.final, self.deltas):
                self.run_q.put_nowait(ev)
            self.run_q.put_nowait(None)
        return httpx.Response(202, json={"run_id": RUNS_ID, "status": "started"})
    if run_id != RUNS_ID:
        return httpx.Response(404, json={"error": {"code": "run_not_found"}})
    if tail == "/events":
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=FakeRunStream(self))
    if tail == "/stop":
        if self.runs_stop_status == 200:
            self.run_q.put_nowait({"event": "run.cancelled", "run_id": RUNS_ID, "timestamp": 2.0})
            self.run_q.put_nowait(None)
            return httpx.Response(200, json={"run_id": RUNS_ID, "status": "stopping"})
        return httpx.Response(self.runs_stop_status, json={"error": {"code": "run_not_found"}})
    if tail == "/steer":
        if self.steer_status == 200:
            self.steers.append((run_id, body["text"]))
            return httpx.Response(200, json={"run_id": run_id, "steered": True})
        code = {404: "run_not_found", 409: "run_not_steerable", 400: "empty_steer_text"}.get(
            self.steer_status, "internal_error")
        return httpx.Response(self.steer_status, json={"error": {"code": code}})
    if tail == "/approval":
        if not self.approval_pending:
            return httpx.Response(409, json={"error": {"code": "approval_not_active"}})
        aid = body.get("approval_id") if self.approval_binding else None
        if aid is not None and aid != self.pending_approval_id:
            return httpx.Response(409, json={"error": {"code": "approval_stale"}})
        self.approval_pending = False
        choice = body["choice"]
        self.run_q.put_nowait({"event": "approval.responded", "run_id": RUNS_ID, "choice": choice,
                               **({"approval_id": aid} if aid is not None else {})})
        out = "ran it" if choice != "deny" else "BLOCKED: denied by user"
        self.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": out, "usage": {}})
        self.run_q.put_nowait(None)
        return httpx.Response(200, json={"run_id": RUNS_ID, "choice": choice, "resolved": 1})
    return httpx.Response(200, json={"run_id": RUNS_ID, **self.run_status})


FakeHermes._runs = _fake_runs


async def _accept(self, request: httpx.Request, text) -> None:
    """Hermes has started the turn. Optionally hold, persist, or lose the reply."""
    self.runs_started += 1
    self.start_entered.set()
    if self.persist_user:
        self.history.append({"id": len(self.history) + 1, "role": "user", "content": text})
        if self.reply_after is not None:
            self.history.append({"id": len(self.history) + 1, "role": "assistant", "content": self.reply_after})
    if self.start_gate is not None:
        await self.start_gate.wait()
    if self.lose_responses > 0:
        self.lose_responses -= 1
        raise httpx.ReadError("connection reset after the request was sent", request=request)


FakeHermes._accept = _accept


def _last_turn(self) -> dict:
    """The latest chat-turn request (chat/stream or POST /v1/runs). The bridge also GETs
    the session's counters around a turn (W2-B context meter), so it isn't requests[-1]."""
    return [q for q in self.requests if q["method"] == "POST"
            and (q["path"].endswith("/chat/stream") or q["path"].endswith("/v1/runs"))][-1]


FakeHermes.last_turn = _last_turn


@pytest.fixture(autouse=True)
def _no_real_hermes_home(tmp_path, monkeypatch):
    """No test may read or write the real ~/.hermes or the real backup dir (W3-B writes config)."""
    home = tmp_path / "hermes-home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg-data"))


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def fake() -> FakeHermes:
    return FakeHermes()


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(hermes_api_url="http://hermes.test", hermes_api_key=UPSTREAM_KEY,
                    db_path=str(tmp_path / "bridge.db"), multiplex_profiles=True)


@pytest.fixture
def store(settings) -> Store:
    s = Store(settings.db_path)
    yield s
    s.close()


class RecordingSender:
    """PushSender that records exactly what it was handed. Sends nothing."""
    name = "recording"

    def __init__(self):
        self.calls: list[dict] = []

    async def send(self, event_id, kind, user):
        self.calls.append({"event_id": event_id, "kind": kind, "user": user})


@pytest.fixture
def push() -> RecordingSender:
    return RecordingSender()


@pytest.fixture
def kanban_native():
    """The kanban sidecar stand-in (tests/fake_kanban.py); test_kanban*.py also runs the real one."""
    from fake_kanban import FakeNativeKanban
    return FakeNativeKanban()


@pytest.fixture
def app(settings, store, fake, push, kanban_native):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(fake),
                      push_sender=push, kanban_native=kanban_native)


@pytest.fixture
async def client(app):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bridge") as c:
        yield c


@pytest.fixture
def pair_device(store, client):
    async def _pair(user: str = "alice", profile: str | None = None, name: str = "pixel") -> str:
        u = store.get_or_create_user(user, profile)
        code = store.create_pair_code(u["id"], 600)
        r = await client.post("/pair", json={"code": code, "device_name": name})
        assert r.status_code == 200, r.text
        return r.json()["token"]
    return _pair


def auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def parse_sse(text: str) -> list[dict]:
    out = []
    for block in text.split("\n\n"):
        if not block.strip():
            continue
        ev = {"event": None, "id": None, "data": [], "comment": False}
        for line in block.split("\n"):
            if line.startswith(":"):
                ev["comment"] = True
            elif line.startswith("event: "):
                ev["event"] = line[7:]
            elif line.startswith("id: "):
                ev["id"] = line[4:]
            elif line.startswith("data: "):
                ev["data"].append(line[6:])
        ev["data"] = json.loads("\n".join(ev["data"])) if ev["data"] else None
        out.append(ev)
    return out


# ------------------------------------------------------------ kanban backends
class FakeKanbanBackend:
    """test_kanban*.py: the fake sidecar, with the same knobs as the real board."""
    kind = "fake"

    def __init__(self):
        from fake_kanban import FakeNativeKanban
        self.t = None
        self.client = FakeNativeKanban(clock=lambda: self.t if self.t is not None else __import__("time").time())

    def set_clock(self, t):
        self.t = t

    def set_unsafe(self, on: bool):
        self.client.safety["auto_decompose"] = on

    def add_raw(self, title, created_by=None, assignee=None, tenant=None, triage=True):
        c = self.client
        tid = "t_" + __import__("secrets").token_hex(4)
        c.tasks[tid] = {"id": tid, "title": title, "assignee": assignee, "status": "triage" if triage else "ready",
                        "created_by": created_by, "created_at": c.now(), "tenant": tenant,
                        "workspace_kind": "scratch", "workspace_path": None, "claim_lock": None,
                        "block_kind": None, "block_recurrences": 0, "idempotency_key": None}
        c.ev(tid, "created")
        return tid

    def hits(self):
        return []


class RealKanbanBackend:
    kind = "real"

    def __init__(self, tmp):
        from kanban_real import RealBoard
        self.board = RealBoard(tmp)
        self.client = self.board.client()

    def set_clock(self, t):
        self.board.set_clock(t)

    def set_unsafe(self, on: bool):
        self.board.set_config(auto_decompose=on)

    def add_raw(self, title, created_by=None, assignee=None, tenant=None, triage=True):
        return self.board.tick({"op": "create_raw", "title": title, "created_by": created_by,
                                "assignee": assignee, "tenant": tenant, "triage": triage})[0]

    def hits(self):
        return self.board.hits()


def _hermes_available() -> bool:
    from kanban_real import available
    return available()


@pytest.fixture(params=["fake", pytest.param("real", marks=pytest.mark.skipif(
    not _hermes_available(), reason="Hermes 0.19 not installed"))])
async def kb(request, tmp_path):
    """A kanban backend: the fake sidecar, or the REAL sidecar on a temp native board.
    Teardown fails the test if the real one touched ~/.hermes or spawned anything."""
    b = FakeKanbanBackend() if request.param == "fake" else RealKanbanBackend(tmp_path / "native")
    yield b
    await b.client.aclose()
    assert b.hits() == [], f"touched the real ~/.hermes or spawned: {b.hits()}"
