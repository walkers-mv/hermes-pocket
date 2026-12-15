"""W3-B contract tests: GET/PUT /approval-rules (S5 capability-gated, If-Match, backups,
locks, validation), suggestions from the bridge's approval history, temporary chats
(create, toolset narrowing, close, TTL + startup sweep, no notifications). Fake Hermes
only; the config is a tmp COPY of a structure-only fixture."""

from __future__ import annotations

import asyncio
import fcntl
import hashlib
import json
import logging
import os
import sqlite3
from dataclasses import dataclass, replace
from pathlib import Path

import httpx
import pytest
import yaml

from conftest import APPROVAL_ID, RUNS_ID, SECRET_TEXT, auth, parse_sse
from test_commands import TURNS
from test_runs import open_and_drop
from test_runs_path import approval_request
from test_w2b import FakeW2, drain
from hermes_mobile_bridge.app import create_app

pytestmark = pytest.mark.anyio

FIXTURE = Path(__file__).parent / "fixtures" / "hermes_config.yaml"
SECRET_GLOB = "deploy-" + SECRET_TEXT + " *"

PATTERNS = [
    {"key": "recursive delete", "description": "recursive delete", "hardline": False},
    {"key": "disk copy", "description": "disk copy", "hardline": False},
    {"key": "pipe remote content to a shell", "description": "pipe remote content to a shell",
     "hardline": False},
    {"key": "format filesystem (mkfs)", "description": "format filesystem (mkfs)", "hardline": True},
]

W3_TOOLSETS = [
    {"name": n, "label": n, "description": "", "enabled": en, "configured": True, "tools": [n]}
    for n, en in (("terminal", True), ("web", True), ("memory", True), ("session_search", True),
                  ("skills", True), ("browser", False))
]


@dataclass
class FakeW3(FakeW2):
    s5: bool = True
    toolsets_ok: bool = True
    created: int = 0

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        import re
        path, method = request.url.path, request.method
        if path == "/v1/capabilities":
            resp = await super().__call__(request)
            body = json.loads(resp.content)
            if self.s5:
                body["features"]["approval_rules"] = {"deny": True, "live_reload": True}
            body["features"]["run_approval_binding"] = True  # R1 patch: answers carry approval_id
            return httpx.Response(200, json=body)
        if re.fullmatch(r"/p/[^/]+/v1/approval-patterns", path):
            self.base.requests.append({"method": method, "path": path, "json": None})
            if not self.s5:
                return httpx.Response(404, json={"error": {"code": "not_found"}})
            return httpx.Response(200, json={"object": "list", "data": PATTERNS})
        if re.fullmatch(r"/p/[^/]+/v1/toolsets", path):
            self.base.requests.append({"method": method, "path": path, "json": None})
            if not self.toolsets_ok:
                return httpx.Response(500, json={"error": {"message": "boom"}})
            return httpx.Response(200, json={"object": "list", "data": W3_TOOLSETS})
        m = re.fullmatch(r"/p/([^/]+)/api/sessions", path)
        if m and method == "POST":
            self.base.requests.append({"method": method, "path": path, "json": json.loads(request.content)})
            self.created += 1
            sid = f"tmp{self.created}"
            self.add(m.group(1), sid, [])
            return httpx.Response(201, json={"object": "hermes.session", "session": {"id": sid}})
        m = re.fullmatch(r"/p/([^/]+)/api/sessions/([^/]+)", path)
        if m and method == "DELETE" and (m.group(1), m.group(2)) not in self.sessions:
            self.base.requests.append({"method": method, "path": path, "json": None})
            return httpx.Response(404, json={"error": {"code": "session_not_found"}})
        return await super().__call__(request)


@pytest.fixture
def config_file(tmp_path) -> Path:
    p = tmp_path / "hermes-copy" / "config.yaml"
    p.parent.mkdir()
    p.write_bytes(FIXTURE.read_bytes())
    return p


@pytest.fixture
def backups(tmp_path) -> Path:
    return tmp_path / "backups"


@pytest.fixture
def settings(settings, config_file, backups, tmp_path):
    return replace(settings, chat_path="runs", hermes_config_path=str(config_file),
                   config_backup_dir=str(backups), uploads_dir=str(tmp_path / "uploads"))


@pytest.fixture
def hermes(fake) -> FakeW3:
    h = FakeW3(fake)
    h.add("default", "s1", TURNS)
    return h


@pytest.fixture
def app(settings, store, hermes, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)


@pytest.fixture
def bridge(app):
    return app.state.bridge


@pytest.fixture
def clock(bridge):
    t = [1_800_000_000.0]
    bridge.clock = lambda: t[0]
    return t


def etag(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def full(rules_body: dict) -> dict:
    """GET shape -> a PUT body that changes nothing."""
    return {"patterns": [{"key": p["key"], "rule": p["rule"]} for p in rules_body["patterns"]
                         if not p["hardline"]],
            "custom": [{"glob": c["glob"], "rule": c["rule"]} for c in rules_body["custom"]]}


async def get_rules(client, token):
    r = await client.get("/approval-rules", headers=auth(token))
    assert r.status_code == 200, r.text
    return r


async def put_rules(client, token, body, tag):
    headers = auth(token)
    if tag is not None:
        headers["If-Match"] = f'"{tag}"'
    return await client.put("/approval-rules", headers=headers, json=body)


# ----------------------------------------------------------------- rules: GET
async def test_get_rules_shape_and_etag(client, pair_device, config_file):
    token = await pair_device()
    r = await get_rules(client, token)
    body = r.json()
    assert set(body) == {"mode", "cron_mode", "etag", "patterns", "custom", "suggestions"}
    assert body["mode"] == "smart" and body["cron_mode"] == "deny"
    assert body["etag"] == etag(config_file) and r.headers["etag"] == f'"{body["etag"]}"'
    assert body["patterns"][0] == {"key": "recursive delete", "description": "recursive delete",
                                   "hardline": False, "rule": "ask"}
    assert body["patterns"][3]["hardline"] is True and body["patterns"][3]["rule"] == "block"
    assert body["custom"] == [] and body["suggestions"] == []


async def test_rules_need_a_device_token(client):
    assert (await client.get("/approval-rules")).status_code == 401
    assert (await client.put("/approval-rules", json={})).status_code == 401


async def test_without_s5_get_and_put_are_501_and_nothing_is_written(client, hermes, pair_device, config_file,
                                                                      backups):
    hermes.s5 = False
    token = await pair_device()
    r = await client.get("/approval-rules", headers=auth(token))
    assert r.status_code == 501 and r.json()["error"]["code"] == "rules_unavailable"
    assert "S5" in r.json()["error"]["message"]
    r = await put_rules(client, token, {"patterns": [], "custom": []}, etag(config_file))
    assert r.status_code == 501
    assert config_file.read_bytes() == FIXTURE.read_bytes() and not backups.exists()


async def test_partial_capability_is_not_enough(client, hermes, pair_device, bridge):
    token = await pair_device()
    orig = FakeW3.__call__

    async def half(self, request):
        resp = await orig(self, request)
        if request.url.path == "/v1/capabilities":
            body = json.loads(resp.content)
            body["features"]["approval_rules"] = {"deny": True}  # no live_reload
            return httpx.Response(200, json=body)
        return resp
    FakeW3.__call__ = half
    try:
        bridge.caps = None
        assert (await client.get("/approval-rules", headers=auth(token))).status_code == 501
    finally:
        FakeW3.__call__ = orig


async def test_rules_refused_for_non_default_profiles(client, pair_device):
    token = await pair_device("guest", "guest")
    assert (await client.get("/approval-rules", headers=auth(token))).status_code == 501


# ----------------------------------------------------------------- rules: PUT
async def test_put_writes_only_the_lists_with_backup_and_new_etag(client, pair_device, config_file, backups):
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    before = config_file.read_bytes()
    body = {"patterns": [{"key": "recursive delete", "rule": "auto"}, {"key": "disk copy", "rule": "block"}],
            "custom": [{"glob": "podman *", "rule": "auto"}], "mode": "manual"}
    r = await put_rules(client, token, body, got["etag"])
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["etag"] == etag(config_file) != got["etag"] and r.headers["etag"] == f'"{out["etag"]}"'
    assert out["mode"] == "manual"
    assert {p["key"]: p["rule"] for p in out["patterns"]} == {
        "recursive delete": "auto", "disk copy": "block", "pipe remote content to a shell": "ask",
        "format filesystem (mkfs)": "block"}
    assert out["custom"] == [{"glob": "podman *", "rule": "auto"}]
    old_doc, new_doc = yaml.safe_load(before), yaml.safe_load(config_file.read_bytes())
    assert new_doc.pop("command_allowlist") == ["recursive delete", "podman *"]
    assert new_doc.pop("command_denylist") == ["disk copy"]
    assert new_doc["approvals"].pop("mode") == "manual"
    old_doc.pop("command_allowlist")
    old_doc["approvals"].pop("mode")
    assert new_doc == old_doc
    [bak] = list(backups.glob("config.yaml.*.bak"))
    assert bak.read_bytes() == before


async def test_put_with_no_change_is_byte_identical_and_takes_no_backup(client, pair_device, config_file,
                                                                         backups):
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    r = await put_rules(client, token, {**full(got), "mode": "smart"}, got["etag"])
    assert r.status_code == 200 and r.json()["etag"] == got["etag"]
    assert config_file.read_bytes() == FIXTURE.read_bytes()
    assert not list(backups.glob("*.bak")) if backups.exists() else True


async def test_patterns_left_out_mean_ask(client, pair_device, config_file):
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    r = await put_rules(client, token, {"patterns": [{"key": "disk copy", "rule": "auto"}], "custom": []},
                        got["etag"])
    r = await put_rules(client, token, {"patterns": [], "custom": []}, r.json()["etag"])
    assert r.status_code == 200
    assert all(p["rule"] == "ask" for p in r.json()["patterns"] if not p["hardline"])
    assert config_file.read_bytes() == FIXTURE.read_bytes()  # back to the original bytes


async def test_if_match_is_required(client, pair_device, config_file):
    token = await pair_device()
    for tag in (None, "*"):
        headers = auth(token) | ({"If-Match": tag} if tag else {})
        r = await client.put("/approval-rules", headers=headers, json={"patterns": [], "custom": [],
                                                                       "etag": etag(config_file)})
        assert r.status_code == 428 and r.json()["error"]["code"] == "precondition_required"


async def test_stale_etag_is_409_and_file_untouched(client, pair_device, config_file):
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    config_file.write_bytes(config_file.read_bytes() + b"# edited elsewhere\n")
    edited = config_file.read_bytes()
    r = await put_rules(client, token, {"patterns": [{"key": "disk copy", "rule": "auto"}], "custom": []},
                        got["etag"])
    assert r.status_code == 409 and r.json()["error"]["code"] == "config_changed"
    assert config_file.read_bytes() == edited


async def test_lock_held_is_423(client, pair_device, config_file, backups, bridge, monkeypatch):
    from hermes_mobile_bridge import rules
    monkeypatch.setattr(rules, "LOCK_WAIT_S", 0.1)
    monkeypatch.setattr(rules.Writer, "lock_wait_s", 0.1)
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    backups.mkdir(exist_ok=True)
    fd = os.open(backups / ".config.lock", os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    try:
        r = await put_rules(client, token, {"patterns": [{"key": "disk copy", "rule": "auto"}], "custom": []},
                            got["etag"])
    finally:
        os.close(fd)
    assert r.status_code == 423 and r.json()["error"]["code"] == "config_locked"
    assert config_file.read_bytes() == FIXTURE.read_bytes()


@pytest.mark.parametrize("body,code", [
    ({"patterns": [{"key": "format filesystem (mkfs)", "rule": "auto"}], "custom": []}, "hardline_locked"),
    ({"patterns": [], "custom": [{"glob": "*", "rule": "auto"}]}, "invalid_glob"),
    ({"patterns": [], "custom": [{"glob": "", "rule": "block"}]}, "invalid_glob"),
    ({"patterns": [], "custom": [{"glob": "ls *", "rule": "ask"}]}, "invalid_custom_rule"),
    ({"patterns": [], "custom": [], "mode": "auto"}, "invalid_mode"),
    ({"patterns": [{"key": "made up", "rule": "auto"}], "custom": []}, "unknown_pattern"),
])
async def test_validation_is_400_and_writes_nothing(client, pair_device, config_file, body, code):
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    r = await put_rules(client, token, body, got["etag"])
    assert r.status_code == 400 and r.json()["error"]["code"] == code
    assert config_file.read_bytes() == FIXTURE.read_bytes()


async def test_unsupported_config_shape_is_refused(client, pair_device, config_file):
    config_file.write_bytes(b"base: &b\n  - x\ncommand_allowlist: *b\napprovals:\n  mode: smart\n")
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    r = await put_rules(client, token, {"patterns": [{"key": "disk copy", "rule": "auto"}], "custom": []},
                        got["etag"])
    assert r.status_code == 409 and r.json()["error"]["code"] == "config_unsupported"


async def test_rules_logs_carry_no_globs(client, pair_device, config_file, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    got = (await get_rules(client, token)).json()
    r = await put_rules(client, token, {"patterns": [], "custom": [{"glob": SECRET_GLOB, "rule": "block"}]},
                        got["etag"])
    assert r.status_code == 200
    assert SECRET_TEXT in config_file.read_text()
    assert SECRET_TEXT not in caplog.text and "approval_rules write status=ok" in caplog.text


# --------------------------------------------------------------- suggestions
async def test_suggestions_come_from_answered_approvals_on_the_bridge(app, client, fake, store, pair_device,
                                                                      clock):
    token = await pair_device()
    for i in range(3):
        fake.streaming.clear()
        fake.runs_hold, fake.approval_pending = True, True
        fake.run_q.put_nowait(approval_request(pattern_key="disk copy", pattern_keys=["disk copy"]))
        # ASGITransport buffers a response: run the turn as a task (as test_runs_path does).
        t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"}))
        await asyncio.wait_for(fake.streaming.wait(), 2)
        await asyncio.sleep(0.05)
        r = await client.post(f"/sessions/s1/runs/{RUNS_ID}/approval", headers=auth(token),
                              json={"choice": "once", "approval_id": APPROVAL_ID})
        assert r.status_code == 200
        assert (await asyncio.wait_for(t, 2)).status_code == 200
        while not fake.run_q.empty():
            fake.run_q.get_nowait()
    got = (await get_rules(client, token)).json()
    assert got["suggestions"] == [{"key": "disk copy", "count": 3, "days": 30, "last_at": clock[0]}]
    row = store.conn.execute("SELECT keys FROM approval_history LIMIT 1").fetchone()
    assert json.loads(row["keys"]) == ["disk copy"]  # the key only, never the command
    assert "curl" not in json.dumps([dict(r) for r in store.conn.execute("SELECT * FROM approval_history")])
    # Accepting it (Auto) makes it go away; nothing was auto-applied before that.
    r = await put_rules(client, token, {"patterns": [{"key": "disk copy", "rule": "auto"}], "custom": []},
                        got["etag"])
    assert r.json()["suggestions"] == []


async def test_denials_and_old_answers_dont_count(client, store, pair_device, clock):
    token = await pair_device()
    p = store.authenticate(token)
    now = clock[0]
    for i, (choice, at) in enumerate([("deny", now)] * 3 + [("once", now - 31 * 86400)] * 3):
        store.record_approval_request(p, session_id="s1", run_id=f"r{i}", index=1, keys=["recursive delete"])
        store.record_approval_answer(p, f"r{i}", choice, now=at)
    assert (await get_rules(client, token)).json()["suggestions"] == []


# ------------------------------------------------------------ temporary chats
async def make_temp(client, token, **kw):
    r = await client.post("/sessions", headers=auth(token), json={"temporary": True, **kw})
    assert r.status_code == 201, r.text
    return r.json()


async def test_create_temporary_returns_flag_and_epoch_expiry(client, pair_device, clock, store):
    token = await pair_device()
    out = await make_temp(client, token)
    sess = out["session"]
    assert sess["temporary"] is True and sess["expires_at"] == int(clock[0] + 24 * 3600)
    assert out["temporary"] is True and isinstance(out["expires_at"], int)
    out2 = await make_temp(client, token, ttl_hours=2)
    assert out2["expires_at"] == int(clock[0] + 7200)
    listed = (await client.get("/sessions", headers=auth(token))).json()["data"]
    assert listed  # the fake's list is fixed; the flag comes from the bridge's row
    plain = await client.post("/sessions", headers=auth(token), json={})
    assert plain.status_code == 201 and "temporary" not in plain.json()


async def test_get_sessions_marks_temporary(client, hermes, fake, pair_device, store, clock):
    token = await pair_device()
    out = await make_temp(client, token)
    orig = fake.__class__.__call__

    async def listing(self, request):
        if request.method == "GET" and request.url.path == "/p/default/api/sessions":
            return httpx.Response(200, json={"object": "list", "has_more": False,
                                             "data": [{"id": out["session"]["id"]}, {"id": "s1"}]})
        return await orig(self, request)
    fake.__class__.__call__ = listing
    try:
        data = (await client.get("/sessions", headers=auth(token))).json()["data"]
    finally:
        fake.__class__.__call__ = orig
    assert [(d["temporary"], d["expires_at"]) for d in data] == [(True, out["expires_at"]), (False, None)]


@pytest.mark.parametrize("ttl", [0, -1, 169, "24", True])
async def test_bad_ttl_is_400(client, pair_device, ttl):
    token = await pair_device()
    r = await client.post("/sessions", headers=auth(token), json={"temporary": True, "ttl_hours": ttl})
    assert r.status_code == 400


async def test_temporary_needs_runs_and_s4(app, settings, store, hermes, push, pair_device, client):
    hermes.s4 = False
    token = await pair_device()
    r = await client.post("/sessions", headers=auth(token), json={"temporary": True})
    assert r.status_code == 501 and r.json()["error"]["code"] == "temporary_unavailable"
    assert hermes.created == 0  # nothing created in Hermes


async def test_temporary_turns_drop_memory_session_search_and_skills(client, hermes, fake, pair_device):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    r = await client.post(f"/sessions/{sid}/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 200
    assert fake.last_turn()["json"]["toolsets"] == ["terminal", "web"]
    drain(fake)
    # A requested list is intersected, never widened.
    r = await client.post(f"/sessions/{sid}/messages", headers=auth(token),
                          json={"message": "hi", "toolsets": ["web", "memory", "browser"]})
    assert r.status_code == 200 and fake.last_turn()["json"]["toolsets"] == ["web"]
    drain(fake)
    r = await client.post(f"/sessions/{sid}/messages", headers=auth(token),
                          json={"message": "hi", "toolsets": ["memory"]})
    assert r.status_code == 400
    # A normal chat is unchanged.
    await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert "toolsets" not in fake.last_turn()["json"]


async def test_temporary_turn_fails_closed_without_the_toolset_list(client, hermes, fake, pair_device):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    hermes.toolsets_ok = False
    before = len([q for q in fake.requests if q["path"].endswith("/v1/runs")])
    r = await client.post(f"/sessions/{sid}/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 502
    assert len([q for q in fake.requests if q["path"].endswith("/v1/runs")]) == before


@pytest.mark.parametrize("path,body", [("compress", {}), ("fork", {}), ("branch", {"message_id": 1}),
                                       ("remember", {"message_id": 1}), ("save-skill", {"message_id": 1})])
async def test_copying_and_memory_actions_are_refused(client, pair_device, path, body):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    r = await client.post(f"/sessions/{sid}/{path}", headers=auth(token), json=body)
    assert r.status_code == 409 and r.json()["error"]["code"] == "temporary_chat"


async def test_close_purges_in_hermes_uploads_and_rows(client, hermes, fake, store, pair_device, tmp_path):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    up = await client.post(f"/sessions/{sid}/uploads", headers=auth(token),
                           files={"file": ("a.png", b"\x89PNG\r\n\x1a\n" + bytes(64), "image/png")})
    assert up.status_code == 201
    await client.put(f"/sessions/{sid}/pin", headers=auth(token))
    r = await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert r.status_code == 204 and r.content == b""
    assert [q for q in fake.requests if q["method"] == "DELETE"][-1]["path"] == f"/p/default/api/sessions/{sid}"
    assert ("default", sid) not in hermes.sessions
    assert store.get_temporary("default", sid) is None and store.session_flags(store.authenticate(token)) == {}
    assert not list((tmp_path / "uploads").rglob("a.png"))
    again = await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert again.status_code == 404


@pytest.mark.parametrize("dropped", ["reactions", "replies"])
async def test_close_purges_with_a_missing_rx_table(client, hermes, fake, store, pair_device, caplog, dropped):
    """t54: forget_session skips ONLY the missing RX table; the other rows still go."""
    token = await pair_device()
    p = store.authenticate(token)
    sid = (await make_temp(client, token))["session"]["id"]
    await client.put(f"/sessions/{sid}/pin", headers=auth(token))
    other = "replies" if dropped == "reactions" else "reactions"
    if other == "reactions":
        store.toggle_reaction(p, sid, 1, "up")
    else:
        store.put_reply(p, sid, "turn-x-0001", 1)
    store.conn.execute(f"DROP TABLE {dropped}")
    caplog.set_level(logging.WARNING, logger="hermes_mobile_bridge")
    r = await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert r.status_code == 204
    assert ("default", sid) not in hermes.sessions
    assert store.get_temporary("default", sid) is None and store.session_flags(p) == {}
    assert store.conn.execute(f"SELECT COUNT(*) FROM {other}").fetchone()[0] == 0  # the present one is purged
    warnings = [m.getMessage() for m in caplog.records if m.getMessage().startswith("forget_session")]
    assert warnings == [f"forget_session session={sid} table={dropped} kind=reactions_unavailable"]


@pytest.mark.parametrize("message", ["database disk image is malformed", "database is locked"])
def test_forget_session_genuine_db_error_still_raises(store, monkeypatch, message):
    real = store.conn.execute

    def execute(sql, *a, **k):
        if sql.startswith("DELETE FROM reactions"):
            raise sqlite3.OperationalError(message)
        return real(sql, *a, **k)
    monkeypatch.setattr(store.conn, "execute", execute)
    with pytest.raises(sqlite3.OperationalError, match=message):
        store.forget_session("default", "sX")


async def test_close_never_deletes_a_normal_chat(client, hermes, fake, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/close", headers=auth(token))
    assert r.status_code == 404
    assert not [q for q in fake.requests if q["method"] == "DELETE"]
    assert ("default", "s1") in hermes.sessions


async def test_close_is_per_session_not_per_user(client, store, pair_device):
    """R6: sessions are shared by a profile's users, so "temporary" is the session's: any
    of them may close it (test_retention.py covers the rest)."""
    token = await pair_device()
    other = await pair_device("rachel")  # same profile, another user
    sid = (await make_temp(client, token))["session"]["id"]
    assert (await client.post(f"/sessions/{sid}/close", headers=auth(other))).status_code == 204
    assert store.get_temporary("default", sid) is None


async def test_close_keeps_the_row_when_hermes_is_down(client, fake, store, pair_device):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    fake.down = True
    r = await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert r.status_code == 502
    assert store.get_temporary("default", sid) is not None  # the sweep retries it


async def test_close_cancels_a_live_turn_first(client, bridge, fake, store, pair_device):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    fake.runs_hold = True
    fake.streaming.clear()
    t = asyncio.create_task(client.post(f"/sessions/{sid}/messages", headers=auth(token), json={"message": "hi"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    assert (store.authenticate(token).user_id, sid) in bridge.streams
    r = await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert r.status_code == 204
    assert (await asyncio.wait_for(t, 5)).status_code == 200
    assert any(q["path"].endswith(f"/v1/runs/{RUNS_ID}/stop") for q in fake.requests)
    assert store.get_temporary("default", sid) is None


async def test_ttl_sweep_purges_due_chats_only(app, client, bridge, hermes, store, pair_device, clock):
    token = await pair_device()
    short = (await make_temp(client, token, ttl_hours=1))["session"]["id"]
    long = (await make_temp(client, token, ttl_hours=48))["session"]["id"]
    clock[0] += 3601
    # Drive the sweeper the lifespan runs (startup sweep, then periodic).
    async with app.router.lifespan_context(app):
        for _ in range(100):
            if store.get_temporary("default", short) is None:
                break
            await asyncio.sleep(0.01)
    assert store.get_temporary("default", short) is None and ("default", short) not in hermes.sessions
    assert store.get_temporary("default", long) is not None and ("default", long) in hermes.sessions


async def test_startup_sweep_catches_chats_that_expired_while_down(settings, store, hermes, push, pair_device,
                                                                   client):
    token = await pair_device()
    p = store.authenticate(token)
    hermes.add("default", "gone_while_down", [])
    store.add_temporary(p, "gone_while_down", 1.0)  # long expired
    store.add_temporary(p, "already_deleted", 1.0)  # Hermes 404 = purged too
    fresh = create_app(replace(settings, temporary_sweep_s=0), store=store,
                       upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    async with fresh.router.lifespan_context(fresh):
        for _ in range(100):
            if not store.due_temporary(1e12):
                break
            await asyncio.sleep(0.01)
    assert store.due_temporary(1e12) == []
    assert ("default", "gone_while_down") not in hermes.sessions


async def test_detached_temporary_runs_send_no_notifications(app, client, bridge, fake, store, push,
                                                             pair_device):
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    fake.runs_hold, fake.approval_pending = True, True
    await open_and_drop(app, fake, token, session=sid)  # the phone locks mid-turn
    run = bridge.streams[(store.authenticate(token).user_id, sid)]
    assert run.detached
    fake.run_q.put_nowait(approval_request())
    fake.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": "ok", "usage": {}})
    fake.run_q.put_nowait(None)
    await asyncio.wait_for(run.task, 5)
    await bridge.notifier.flush()
    assert push.calls == []
    assert store.conn.execute("SELECT COUNT(*) FROM notifications").fetchone()[0] == 0


async def test_temporary_logs_carry_no_content(client, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    sid = (await make_temp(client, token, title="title " + SECRET_TEXT))["session"]["id"]
    await client.post(f"/sessions/{sid}/messages", headers=auth(token), json={"message": SECRET_TEXT})
    await client.post(f"/sessions/{sid}/close", headers=auth(token))
    assert SECRET_TEXT not in caplog.text
    assert "temporary created" in caplog.text and "temporary purged" in caplog.text


async def test_close_while_a_turn_is_starting_stops_it_first(client, hermes, fake, store, pair_device):
    """SEND (P1-B): close lands while Hermes is still accepting the turn: the Stop is
    recorded, applied once the run exists, and only then is the chat purged."""
    token = await pair_device()
    sid = (await make_temp(client, token))["session"]["id"]
    fake.runs_hold = True
    fake.start_gate = asyncio.Event()
    t = asyncio.create_task(client.post(f"/sessions/{sid}/messages", headers=auth(token),
                                        json={"message": "hi", "turn_id": "turn_temp_close1"}))
    await asyncio.wait_for(fake.start_entered.wait(), 2)
    closing = asyncio.create_task(client.post(f"/sessions/{sid}/close", headers=auth(token)))
    await asyncio.sleep(0.05)
    fake.start_gate.set()
    r = await asyncio.wait_for(closing, 5)
    assert r.status_code == 204
    sent = await asyncio.wait_for(t, 5)
    assert [e for e in parse_sse(sent.text) if not e["comment"]][-1]["event"] == "bridge.cancelled"
    assert [q for q in fake.requests if q["path"].endswith("/stop")]
    assert fake.runs_started == 1
    assert store.get_temporary("default", sid) is None
