"""S2 slash commands + F1.1 fork: contract tests against a stateful fake Hermes,
with the S1 patch present (rewind/compress routes, fork marker) and absent."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field, replace

import httpx
import pytest

from conftest import RUNS_ID, SECRET_TEXT, auth, parse_sse
from hermes_mobile_bridge import commands
from hermes_mobile_bridge.app import create_app

pytestmark = pytest.mark.anyio

ALL = list(commands.COMMANDS)
S1_ONLY = ["undo", "retry", "compress", "fork", "branch", "edit"]


@dataclass
class FakeS1:
    """Wraps conftest.FakeHermes: owns sessions and the command routes, delegates the rest
    (/v1/runs, chat/stream) to it. Shapes follow api_server.py 0.19.0 + the S1 patch."""
    base: object
    s1: bool = True
    s4: bool = True  # /v1/runs accepts per-request toolsets (features.run_toolsets)
    steer: bool = True  # POST /v1/runs/{id}/steer (features.run_steer, hermes-0.19.0-steer)
    rotate: bool = False  # compress: rotate to a new id instead of in place
    models: list = field(default_factory=lambda: [
        {"id": "hermes-agent", "object": "model", "root": "hermes-agent", "parent": None},
        {"id": "glm-5.2", "object": "model", "root": "glm-5.2", "parent": "hermes-agent"}])
    sessions: dict = field(default_factory=dict)  # (profile, sid) -> {"rows": [...], "end": str|None}
    next_mid: int = 100
    fork_corrupt: bool = False  # fork copies rows wrong (branch must clean up)

    def add(self, profile: str, sid: str, turns: list[tuple[str, str]]) -> list[dict]:
        rows = []
        for role, content in turns:
            self.next_mid += 1
            rows.append({"id": self.next_mid, "session_id": sid, "role": role, "content": content,
                         "active": True})
        self.sessions[(profile, sid)] = {"rows": rows, "end": None}
        return rows

    def active(self, profile, sid):
        return [m for m in self.sessions[(profile, sid)]["rows"] if m["active"]]

    def calls(self, method: str, suffix: str) -> list[dict]:
        return [q for q in self.base.requests if q["method"] == method and q["path"].endswith(suffix)]

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        from conftest import stamp_profile
        return stamp_profile(self.base, request, await self._route(request))  # R3

    async def _route(self, request: httpx.Request) -> httpx.Response:
        import re
        path, method = request.url.path, request.method
        if self.base.down:
            raise httpx.ConnectError("refused", request=request)
        if path == "/v1/capabilities":
            self.base.requests.append({"method": method, "path": path, "json": None})
            feats = {"session_resources": True, "session_fork": True, "skills_api": True}
            if self.s1:
                feats |= {"session_rewind": True, "session_compress": True}
            if self.s4:
                feats |= {"run_toolsets": True}
            if self.steer:
                feats |= {"run_steer": True}
            return httpx.Response(200, json={"object": "hermes.api_server.capabilities", "features": feats})
        m = re.fullmatch(r"/p/([^/]+)/(v1/skills|v1/models|api/sessions/([^/]+)(/messages|/rewind|/compress|/fork)?)",
                         path)
        if not m:
            return await self.base(request)  # /v1/runs, chat/stream, ...
        body = json.loads(request.content) if request.content else None
        self.base.requests.append({"method": method, "path": path, "json": body})
        prof, what, sid, tail = m.group(1), m.group(2), m.group(3), m.group(4)
        if what == "v1/skills":
            return httpx.Response(200, json={"object": "list", "data": [
                {"name": "pdf", "description": "Read PDFs", "category": "docs", "path": "/home/x/skills/pdf"}]})
        if what == "v1/models":
            return httpx.Response(200, json={"object": "list", "data": self.models})
        if tail in ("/rewind", "/compress") and not self.s1:
            return httpx.Response(404, json={"error": {"code": "not_found"}})  # aiohttp: no route
        key = (prof, sid)
        if key not in self.sessions:
            return httpx.Response(404, json={"error": {"code": "session_not_found"}})
        sess = self.sessions[key]
        if tail is None and method == "GET":
            return httpx.Response(200, json={"object": "hermes.session", "session": {
                "id": sid, "model": "hermes-agent", "message_count": len(self.active(*key)),
                "input_tokens": 1200, "output_tokens": 300, "estimated_cost_usd": 0.01,
                "title": "secret title " + SECRET_TEXT}})
        if tail is None and method == "DELETE":
            del self.sessions[key]
            return httpx.Response(200, json={"object": "hermes.session.deleted", "id": sid, "deleted": True})
        if tail == "/messages":
            return httpx.Response(200, json={"object": "list", "session_id": sid, "data": [
                {k: v for k, v in r.items() if k != "active"} for r in self.active(*key)]})
        if tail == "/rewind":
            mid = (body or {}).get("message_id")
            rows = sess["rows"]
            idx = next((i for i, r in enumerate(rows) if r["id"] == mid and r["active"]), None)
            if idx is None:
                return httpx.Response(404, json={"error": {"code": "message_not_found"}})
            if rows[idx]["role"] != "user":
                return httpx.Response(400, json={"error": {"code": "invalid_rewind_target"}})
            n = 0
            for r in rows[idx:]:
                n += r["active"]
                r["active"] = False
            head = [r for r in rows[:idx] if r["active"]]
            return httpx.Response(200, json={"object": "hermes.session.rewind", "session_id": sid,
                                             "rewound_count": n, "target_message": rows[idx],
                                             "new_head_id": head[-1]["id"] if head else None})
        if tail == "/compress":
            before = len(self.active(*key))
            if (body or {}).get("preview"):
                return httpx.Response(200, json={"object": "hermes.session.compress", "compressed": False,
                                                 "session_id": sid, "previous_session_id": sid, "preview": True})
            if self.rotate:
                new = sid + "_c"
                sess["end"] = "compression"
                self.add(prof, new, [("assistant", "summary")])
                return httpx.Response(200, json={"object": "hermes.session.compress", "compressed": True,
                                                 "session_id": new, "previous_session_id": sid,
                                                 "rotated": True, "in_place": False,
                                                 "messages_before": before, "messages_after": 1})
            for r in sess["rows"]:
                r["active"] = False
            self.sessions[key]["rows"].append({"id": 999, "session_id": sid, "role": "assistant",
                                               "content": "summary", "active": True})
            return httpx.Response(200, json={"object": "hermes.session.compress", "compressed": True,
                                             "session_id": sid, "previous_session_id": sid,
                                             "rotated": False, "in_place": True,
                                             "messages_before": before, "messages_after": 1})
        if tail == "/fork":
            fid = f"fork{self.next_mid}"
            copied = [(r["role"], r["content"]) for r in self.active(*key)]
            if self.fork_corrupt:
                copied = copied[1:]
            sess["end"] = "branched"
            self.add(prof, fid, copied)
            title = (body or {}).get("title") or "fork"
            return httpx.Response(201, json={"object": "hermes.session", "session": {
                "id": fid, "parent_session_id": sid, "title": title}})
        return httpx.Response(404, json={"error": {"code": "not_found"}})


TURNS = [("user", "first " + SECRET_TEXT), ("assistant", "a1"), ("user", "second " + SECRET_TEXT),
         ("tool", "{}"), ("assistant", "a2")]


@pytest.fixture
def settings(settings):
    return replace(settings, chat_path="runs")


@pytest.fixture
def hermes(fake) -> FakeS1:
    h = FakeS1(fake)
    h.add("default", "s1", TURNS)
    h.add("guest", "g1", [("user", "guest q"), ("assistant", "guest a")])
    return h


@pytest.fixture
def app(settings, store, hermes, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)


@pytest.fixture
def bridge(app):
    return app.state.bridge


def evs(text):
    return [e for e in parse_sse(text) if not e["comment"]]


# --------------------------------------------------------------- capabilities
async def test_health_reports_every_command_available_with_s1(client, pair_device):
    r = await client.get("/health", headers=auth(await pair_device()))
    cmds = r.json()["commands"]
    assert list(cmds) == ALL
    assert all(c == {"available": True, "reason": None} for c in cmds.values()), cmds


async def test_health_without_s1_greys_out_rewind_commands_with_reasons(client, hermes, pair_device):
    hermes.s1 = False
    cmds = (await client.get("/health", headers=auth(await pair_device()))).json()["commands"]
    for c in S1_ONLY:
        assert cmds[c]["available"] is False and "S1" in cmds[c]["reason"], (c, cmds[c])
    assert "transcript" in cmds["fork"]["reason"]  # D3b: stock fork hides the source
    for c in ("new", "usage", "skills", "model"):
        assert cmds[c]["available"] is True, c


async def test_health_reflects_a_capability_change_without_restart(client, hermes, pair_device):
    token = await pair_device()
    assert (await client.get("/health", headers=auth(token))).json()["commands"]["undo"]["available"]
    hermes.s1 = False  # e.g. `hermes update` dropped the local patch
    assert not (await client.get("/health", headers=auth(token))).json()["commands"]["undo"]["available"]


async def test_model_needs_runs_path_and_more_than_one_model(app, settings, store, hermes, push, pair_device,
                                                             client):
    token = await pair_device()
    hermes.models = hermes.models[:1]
    cmd = (await client.get("/health", headers=auth(token))).json()["commands"]["model"]
    assert cmd["available"] is False and "model_routes" in cmd["reason"]
    session_app = create_app(replace(settings, chat_path="session"), store=store,
                             upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=session_app), base_url="http://b") as c2:
        cmd = (await c2.get("/health", headers=auth(token))).json()["commands"]["model"]
        assert cmd["available"] is False and "HERMES_CHAT_PATH=runs" in cmd["reason"]
        r = await c2.post("/sessions/s1/model", headers=auth(token), json={"model": "glm-5.2"})
        assert r.status_code == 501 and r.json()["error"]["code"] == "command_unavailable"


async def test_upstream_down_means_nothing_is_claimed(client, fake, pair_device):
    token = await pair_device()
    fake.down = True
    cmds = (await client.get("/health", headers=auth(token))).json()["commands"]
    assert all(c["available"] is False for c in cmds.values())


@pytest.mark.parametrize("method,path,body", [
    ("GET", "/skills", None), ("GET", "/models", None), ("GET", "/sessions/s1/model", None),
    ("POST", "/sessions/s1/model", {"model": "glm-5.2"}), ("GET", "/sessions/s1/usage", None),
    ("POST", "/sessions/s1/undo", None), ("POST", "/sessions/s1/retry", None),
    ("POST", "/sessions/s1/compress", {}), ("POST", "/sessions/s1/fork", {}),
    ("POST", "/sessions/s1/branch", {"message_id": 1})])
async def test_every_new_route_needs_a_device_token(client, hermes, method, path, body):
    r = await client.request(method, path, json=body)
    assert r.status_code == 401
    assert not [q for q in hermes.base.requests if q["path"] != "/v1/capabilities"]


@pytest.mark.parametrize("path,body", [("/sessions/s1/undo", None), ("/sessions/s1/retry", None),
                                       ("/sessions/s1/compress", {}), ("/sessions/s1/fork", {}),
                                       ("/sessions/s1/branch", {"message_id": 101})])
async def test_s1_routes_refused_501_without_s1_and_never_reach_hermes(client, hermes, pair_device, path, body):
    hermes.s1 = False
    r = await client.post(path, headers=auth(await pair_device()), json=body)
    assert r.status_code == 501
    err = r.json()["error"]
    assert err["code"] == "command_unavailable" and "S1" in err["message"]
    assert not [q for q in hermes.base.requests if q["method"] == "POST"]


# ------------------------------------------------------------- skills, models
async def test_skills_proxies_names_and_descriptions_only(client, hermes, pair_device):
    r = await client.get("/skills", headers=auth(await pair_device()))
    assert r.status_code == 200
    assert r.json() == {"object": "list", "data": [{"name": "pdf", "description": "Read PDFs",
                                                    "category": "docs"}]}
    assert hermes.calls("GET", "/p/default/v1/skills")


async def test_models_list_and_per_session_choice_is_sent_on_v1_runs(client, hermes, fake, pair_device):
    token = await pair_device()
    r = await client.get("/models", headers=auth(token))
    assert [m["id"] for m in r.json()["data"]] == ["hermes-agent", "glm-5.2"]
    assert r.json()["data"][0]["default"] is True and r.json()["selectable"]["available"]
    r = await client.post("/sessions/s1/model", headers=auth(token), json={"model": "glm-5.2"})
    assert r.status_code == 200 and r.json() == {"session_id": "s1", "model": "glm-5.2"}
    assert (await client.get("/sessions/s1/model", headers=auth(token))).json()["model"] == "glm-5.2"
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 200
    [start] = [q for q in fake.requests if q["path"] == "/p/default/v1/runs"]
    assert start["json"]["model"] == "glm-5.2"
    # Clearing it goes back to the box default (no `model` sent).
    await client.post("/sessions/s1/model", headers=auth(token), json={"model": None})
    while not fake.run_q.empty():  # the fake leaves its close marker after run.completed
        fake.run_q.get_nowait()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "again"})
    starts = [q for q in fake.requests if q["path"] == "/p/default/v1/runs"]
    assert "model" not in starts[-1]["json"]


async def test_unknown_model_is_400_and_not_stored(client, store, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/model", headers=auth(token), json={"model": "gpt-9"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "unknown_model"
    assert (await client.get("/sessions/s1/model", headers=auth(token))).json()["model"] is None
    r = await client.post("/sessions/s1/model", headers=auth(token), json={"model": 3})
    assert r.status_code == 400


async def test_model_choice_is_per_user(client, pair_device):
    a, b = await pair_device("alice"), await pair_device("other")
    await client.post("/sessions/s1/model", headers=auth(a), json={"model": "glm-5.2"})
    assert (await client.get("/sessions/s1/model", headers=auth(b))).json()["model"] is None


# ---------------------------------------------------------------------- usage
async def test_usage_reports_session_counters_and_last_run(client, pair_device):
    token = await pair_device()
    r = await client.get("/sessions/s1/usage", headers=auth(token))
    body = r.json()
    assert r.status_code == 200 and body["last_run"] is None
    assert body["session"]["input_tokens"] == 1200 and body["session"]["estimated_cost_usd"] == 0.01
    assert "title" not in body["session"]
    await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    body = (await client.get("/sessions/s1/usage", headers=auth(token))).json()
    assert body["last_run"] == {"run_id": RUNS_ID, "status": "completed", "usage": {"total_tokens": 3}}


# ----------------------------------------------------------------------- undo
async def test_undo_rewinds_to_the_last_user_message(client, hermes, pair_device):
    r = await client.post("/sessions/s1/undo", headers=auth(await pair_device()))
    assert r.status_code == 200 and r.json()["rewound_count"] == 3
    [call] = hermes.calls("POST", "/p/default/api/sessions/s1/rewind")
    assert call["json"] == {"message_id": 103}  # "second ..." (TURNS[2])
    assert [m["content"] for m in hermes.active("default", "s1")] == ["first " + SECRET_TEXT, "a1"]


async def test_undo_with_nothing_to_undo_is_409(client, hermes, pair_device):
    hermes.add("default", "empty", [])
    r = await client.post("/sessions/empty/undo", headers=auth(await pair_device()))
    assert r.status_code == 409 and r.json()["error"]["code"] == "nothing_to_undo"


@pytest.mark.parametrize("path,body", [("/sessions/s1/undo", None), ("/sessions/s1/retry", None),
                                       ("/sessions/s1/compress", {}), ("/sessions/s1/fork", {}),
                                       ("/sessions/s1/branch", {"message_id": 101})])
async def test_commands_409_while_a_run_is_active(client, bridge, store, hermes, pair_device, path, body):
    token = await pair_device()
    uid = store.get_user("alice")["id"]
    bridge.streams[(uid, "s1")] = object()  # a live (maybe detached) run
    r = await client.post(path, headers=auth(token), json=body)
    assert r.status_code == 409 and r.json()["error"]["code"] == "stream_active"
    assert not [q for q in hermes.base.requests if q["method"] == "POST"]


async def test_send_is_refused_while_a_command_holds_the_session(client, bridge, store, pair_device):
    token = await pair_device()
    bridge.ops.add((store.get_user("alice")["id"], "s1"))
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"})
    assert r.status_code == 409


# ---------------------------------------------------------------------- retry
async def test_retry_rewinds_then_resends_the_same_message_as_a_streamed_run(client, hermes, fake,
                                                                             pair_device):
    r = await client.post("/sessions/s1/retry", headers=auth(await pair_device()))
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    names = [e["event"] for e in evs(r.text)]
    assert names[0] == "run.started" and names[-1] == "done"
    [rw] = hermes.calls("POST", "/api/sessions/s1/rewind")
    [start] = [q for q in fake.requests if q["path"] == "/p/default/v1/runs"]
    assert start["json"]["input"] == "second " + SECRET_TEXT
    # The history sent with the new run no longer holds the rewound exchange.
    assert start["json"]["conversation_history"] == [{"role": "user", "content": "first " + SECRET_TEXT},
                                                     {"role": "assistant", "content": "a1"}]
    assert fake.requests.index(rw) < fake.requests.index(start)


async def test_retry_start_failure_says_it_rewound_and_returns_the_text(client, fake, pair_device):
    fake.runs_start_status = 429
    r = await client.post("/sessions/s1/retry", headers=auth(await pair_device()))
    assert r.status_code == 429
    err = r.json()["error"]
    assert err["rewound"] is True and err["message_text"] == "second " + SECRET_TEXT


# ------------------------------------------------------------------- compress
async def test_compress_in_place_keeps_the_id(client, hermes, store, pair_device):
    r = await client.post("/sessions/s1/compress", headers=auth(await pair_device()),
                          json={"focus_topic": "x", "keep_last": 1, "junk": 1})
    assert r.status_code == 200 and r.json()["session_id"] == "s1"
    [call] = hermes.calls("POST", "/api/sessions/s1/compress")
    assert call["json"] == {"focus_topic": "x", "keep_last": 1}
    assert store.rotated_to("default", "s1") is None


async def test_compress_rotation_returns_new_id_and_refuses_the_ended_parent(client, hermes, fake, pair_device):
    hermes.rotate = True
    token = await pair_device()
    await client.post("/sessions/s1/model", headers=auth(token), json={"model": "glm-5.2"})
    r = await client.post("/sessions/s1/compress", headers=auth(token), json={})
    assert r.status_code == 200 and r.json()["session_id"] == "s1_c" and r.json()["rotated"]
    n_before = len(fake.requests)
    for path, body in [("/sessions/s1/messages", {"message": "x"}), ("/sessions/s1/undo", None),
                       ("/sessions/s1/retry", None), ("/sessions/s1/compress", {}),
                       ("/sessions/s1/fork", {}), ("/sessions/s1/branch", {"message_id": 101}),
                       ("/sessions/s1/model", {"model": "glm-5.2"})]:
        r = await client.post(path, headers=auth(token), json=body)
        assert r.status_code == 409, path
        assert r.json()["error"] == {"code": "session_rotated", "session_id": "s1_c",
                                     "message": r.json()["error"]["message"]}, path
    # Nothing at all was written upstream for the old id.
    assert not [q for q in fake.requests[n_before:] if q["method"] in ("POST", "PATCH", "DELETE")]
    # The new id works, and carries the model choice over.
    assert (await client.get("/sessions/s1_c/model", headers=auth(token))).json()["model"] == "glm-5.2"
    r = await client.post("/sessions/s1_c/messages", headers=auth(token), json={"message": "y"})
    assert r.status_code == 200
    [start] = [q for q in fake.requests if q["path"] == "/p/default/v1/runs"]
    assert start["json"]["session_id"] == "s1_c" and start["json"]["model"] == "glm-5.2"


async def test_rotation_chains_are_followed(client, hermes, pair_device):
    hermes.rotate = True
    token = await pair_device()
    await client.post("/sessions/s1/compress", headers=auth(token), json={})
    await client.post("/sessions/s1_c/compress", headers=auth(token), json={})
    r = await client.post("/sessions/s1/undo", headers=auth(token))
    assert r.json()["error"]["session_id"] == "s1_c_c"


# ------------------------------------------------------------------ fork/branch
async def test_fork_copies_the_chat_and_leaves_the_source_intact(client, hermes, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/fork", headers=auth(token), json={"title": " Plan B ", "id": "evil"})
    assert r.status_code == 201
    fid = r.json()["session"]["id"]
    [call] = hermes.calls("POST", "/api/sessions/s1/fork")
    assert call["json"] == {"title": "Plan B"}  # the id is always Hermes's
    src = [m["content"] for m in hermes.active("default", "s1")]
    assert [m["content"] for m in hermes.active("default", fid)] == src and len(src) == len(TURNS)


async def test_branch_forks_then_rewinds_only_the_fork(client, hermes, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/branch", headers=auth(token), json={"message_id": 103})
    assert r.status_code == 201, r.text
    body = r.json()
    fid = body["session"]["id"]
    assert body["branched_from"] == {"session_id": "s1", "message_id": 103}
    assert body["rewind"]["target_message"]["content"] == "second " + SECRET_TEXT
    assert [m["content"] for m in hermes.active("default", fid)] == ["first " + SECRET_TEXT, "a1"]
    assert len(hermes.active("default", "s1")) == len(TURNS)  # source unchanged
    assert not hermes.calls("POST", "/api/sessions/s1/rewind")


async def test_branch_target_must_be_a_user_message_in_the_session(client, hermes, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/branch", headers=auth(token), json={"message_id": 102})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_branch_target"
    r = await client.post("/sessions/s1/branch", headers=auth(token), json={"message_id": 5555})
    assert r.status_code == 404
    r = await client.post("/sessions/s1/branch", headers=auth(token), json={"message_id": "103"})
    assert r.status_code == 400
    assert not hermes.calls("POST", "/fork")


async def test_branch_cleans_up_a_fork_that_does_not_match(client, hermes, pair_device):
    hermes.fork_corrupt = True
    r = await client.post("/sessions/s1/branch", headers=auth(await pair_device()), json={"message_id": 103})
    assert r.status_code == 502 and r.json()["error"]["code"] == "branch_failed"
    [delete] = [q for q in hermes.base.requests if q["method"] == "DELETE"]
    assert ("default", delete["path"].rsplit("/", 1)[1]) not in hermes.sessions
    assert len(hermes.active("default", "s1")) == len(TURNS)


# --------------------------------------------------- profile isolation, logs
@pytest.mark.parametrize("method,path,body", [
    ("POST", "/sessions/g1/model", {"model": "glm-5.2"}), ("GET", "/sessions/g1/usage", None),
    ("POST", "/sessions/g1/undo", None), ("POST", "/sessions/g1/retry", None),
    ("POST", "/sessions/g1/compress", {}), ("POST", "/sessions/g1/fork", {}),
    ("POST", "/sessions/g1/branch", {"message_id": 1})])
async def test_another_profiles_session_is_404(client, hermes, pair_device, method, path, body):
    token = await pair_device()  # profile "default"; g1 lives in "guest"
    r = await client.request(method, path, headers=auth(token), json=body)
    assert r.status_code == 404, (path, r.text)
    assert len(hermes.sessions[("guest", "g1")]["rows"]) == 2
    assert all(r["active"] for r in hermes.sessions[("guest", "g1")]["rows"])
    assert not [q for q in hermes.base.requests if "/p/guest/" in q["path"]]


async def test_guest_reaches_only_its_own_profile(client, hermes, pair_device):
    token = await pair_device("guest", "guest")
    r = await client.post("/sessions/g1/undo", headers=auth(token))
    assert r.status_code == 200
    assert hermes.calls("POST", "/p/guest/api/sessions/g1/rewind")
    assert (await client.post("/sessions/s1/undo", headers=auth(token))).status_code == 404


async def test_command_logs_carry_no_message_text(client, hermes, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    hermes.rotate = True
    token = await pair_device()
    await client.post("/sessions/s1/branch", headers=auth(token), json={"message_id": 103, "title": SECRET_TEXT})
    await client.post("/sessions/s1/fork", headers=auth(token), json={"title": SECRET_TEXT})
    await client.post("/sessions/s1/retry", headers=auth(token))
    await client.post("/sessions/s1/undo", headers=auth(token))
    await client.get("/sessions/s1/usage", headers=auth(token))
    await client.post("/sessions/s1/compress", headers=auth(token), json={"focus_topic": SECRET_TEXT})
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "command" in text and SECRET_TEXT not in text and "secret title" not in text
