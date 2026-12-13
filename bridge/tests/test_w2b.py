"""W2-B contract tests: uploads + attachments, context meter, toolsets + per-message tool
toggles (S4), edit, retry model override, remember, save-skill. Fake Hermes only."""

from __future__ import annotations

import json
import logging
import os
import re
import stat
from dataclasses import dataclass, field, replace

import httpx
import pytest

from conftest import RUNS_ID, SECRET_TEXT, auth, parse_sse
from test_commands import TURNS, FakeS1
from hermes_mobile_bridge.app import create_app

pytestmark = pytest.mark.anyio

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + bytes(range(64))
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 60
PDF = b"%PDF-1.7\n" + b"1 0 obj <<>> endobj\n" * 4
HEIC = b"\x00\x00\x00\x18ftypheic" + b"\x00" * 40
SECRET_FILE_TEXT = "file body " + SECRET_TEXT
SECRET_NAME = "tax-return-" + SECRET_TEXT + ".png"
APP_NOTE_RE = re.compile(r"/([A-Za-z0-9_-]{16,})/[^/]+ \(")  # the app's history -> thumbnail regex

TOOLSETS = [
    {"name": "terminal", "label": "Terminal", "description": "Run commands", "enabled": True,
     "configured": True, "tools": ["terminal"]},
    {"name": "web", "label": "Web", "description": "Search", "enabled": False, "configured": False,
     "tools": ["web_search"]},
    {"bogus": 1},
]


@dataclass
class FakeW2(FakeS1):
    """FakeS1 + GET /v1/toolsets + the session's api_call_count, which Hermes bumps by 1
    per model call (conversation_loop.py update_token_counts(api_call_count=1))."""
    calls_per_run: int | None = 1  # None: Hermes reports no counter
    api_calls: dict = field(default_factory=dict)  # (profile, sid) -> count

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if re.fullmatch(r"/p/[^/]+/v1/toolsets", path):
            self.base.requests.append({"method": request.method, "path": path, "json": None})
            return httpx.Response(200, json={"object": "list", "platform": "api_server", "data": TOOLSETS})
        m = re.fullmatch(r"/p/([^/]+)/v1/runs", path)
        if m and request.method == "POST" and self.calls_per_run is not None:
            sid = json.loads(request.content).get("session_id")
            key = (m.group(1), sid)
            self.api_calls[key] = self.api_calls.get(key, 0) + self.calls_per_run
        resp = await super().__call__(request)
        m = re.fullmatch(r"/p/([^/]+)/api/sessions/([^/]+)", path)
        if m and request.method == "GET" and resp.status_code == 200 and self.calls_per_run is not None:
            body = json.loads(resp.content)
            body["session"]["api_call_count"] = self.api_calls.get((m.group(1), m.group(2)), 0)
            return httpx.Response(200, json=body)
        return resp


@pytest.fixture
def uploads_dir(tmp_path):
    return tmp_path / "uploads"


@pytest.fixture
def cache_file(tmp_path):
    p = tmp_path / "context_length_cache.yaml"
    p.write_text("context_lengths:\n  hermes-agent@https://ollama.com/v1: 200000\n"
                 "  hermes-agent@https://ollama.com/v1/: 200000\n  glm-5.2@https://ollama.com/v1: 1000000\n"
                 "  glm-5.2@http://other/v1: 128000\n")
    return p


@pytest.fixture
def settings(settings, uploads_dir, cache_file):
    return replace(settings, chat_path="runs", uploads_dir=str(uploads_dir), context_cache_path=str(cache_file))


@pytest.fixture
def hermes(fake) -> FakeW2:
    h = FakeW2(fake)
    h.add("default", "s1", TURNS)  # ids 101 user, 102 assistant, 103 user, 104 tool, 105 assistant
    h.add("guest", "g1", [("user", "guest q"), ("assistant", "guest a")])
    return h


@pytest.fixture
def app(settings, store, hermes, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)


@pytest.fixture
def bridge(app):
    return app.state.bridge


def run_starts(fake) -> list[dict]:
    return [q for q in fake.requests if q["method"] == "POST" and q["path"].endswith("/v1/runs")]


def drain(fake) -> None:
    while not fake.run_q.empty():  # the fake leaves its close marker behind
        fake.run_q.get_nowait()


async def upload(client, token, data=PNG, name="photo.png", mime="image/png", session="s1", field="file"):
    return await client.post(f"/sessions/{session}/uploads", headers=auth(token),
                             files={field: (name, data, mime)})


def files_under(root) -> list:
    return [os.path.join(d, f) for d, _, fs in os.walk(root) for f in fs] if os.path.exists(root) else []


# ------------------------------------------------------------------- uploads
async def test_upload_stores_per_profile_and_user_and_serves_via_signed_url(client, uploads_dir, pair_device):
    token = await pair_device()
    r = await upload(client, token)
    assert r.status_code == 201, r.text
    up = r.json()
    assert set(up) == {"upload_id", "kind", "size", "name", "mime", "url", "url_expires_at"}
    assert up["kind"] == "image" and up["mime"] == "image/png" and up["size"] == len(PNG)
    assert up["name"] == "photo.png" and re.fullmatch(r"[A-Za-z0-9_-]{16,}", up["upload_id"])
    path = uploads_dir / "default" / "alice" / up["upload_id"] / "photo.png"
    assert path.read_bytes() == PNG
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert re.fullmatch(rf"/u/[^/]+/photo\.png", up["url"])
    info = (await client.get(f"/uploads/{up['upload_id']}", headers=auth(token))).json()
    assert {k: info[k] for k in ("upload_id", "kind", "size", "name", "mime")} == \
        {k: up[k] for k in ("upload_id", "kind", "size", "name", "mime")}
    f = await client.get(info["url"])  # no Authorization: the signed URL is the credential
    assert f.status_code == 200 and f.content == PNG
    assert f.headers["content-type"] == "image/png"
    assert f.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in f.headers["content-security-policy"]


@pytest.mark.parametrize("data,name,mime,kind,want_mime,want_name", [
    (JPEG, "IMG_1.JPG", "image/jpeg", "image", "image/jpeg", "IMG_1.jpg"),
    (JPEG, "x.jpg", "image/jpg", "image", "image/jpeg", "x.jpg"),
    (HEIC, "IMG_2.HEIC", "image/heic", "image", "image/heic", "IMG_2.heic"),
    (PDF, "doc", "application/pdf", "pdf", "application/pdf", "doc.pdf"),
    (b"# notes\nhello\n", "notes.md", "text/markdown", "text", "text/markdown", "notes.md"),
    ("caf\u00e9,1\n".encode(), "t.csv", "text/csv; charset=utf-8", "text", "text/csv", "t.csv"),
    (PNG, "image.exe", "image/png", "image", "image/png", "image.exe.png"),
])
async def test_allowlisted_types_are_sniffed_and_named(client, pair_device, data, name, mime, kind,
                                                       want_mime, want_name):
    r = await upload(client, await pair_device(), data=data, name=name, mime=mime)
    assert r.status_code == 201, r.text
    assert (r.json()["kind"], r.json()["mime"], r.json()["name"]) == (kind, want_mime, want_name)


async def test_text_is_always_served_as_plain_text(client, pair_device):
    token = await pair_device()
    up = (await upload(client, token, data=b"<script>alert(1)</script>", name="x.md", mime="text/markdown")).json()
    assert up["mime"] == "text/markdown"  # stored as metadata
    f = await client.get(up["url"])
    assert f.headers["content-type"] == "text/plain; charset=utf-8"
    assert f.headers["content-disposition"] == "inline"


@pytest.mark.parametrize("data,mime,want", [
    (PDF, "image/png", ("file", "application/octet-stream")),       # declared image, really a PDF
    (PNG, "application/pdf", ("file", "application/octet-stream")),  # declared PDF, really a PNG
    (b"\x00\x01binary\xff", "text/plain", ("file", "application/octet-stream")),  # declared text, not text
    (b"\xff\xfe\xfd not utf8", "text/plain", ("file", "application/octet-stream")),
    (b"<html><script>1</script></html>", "text/html", ("text", "text/html")),  # served text/plain
    (b"<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml", ("file", "application/octet-stream")),
    (b"PK\x03\x04zip", "application/zip", ("archive", "application/zip")),
    (b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 20, "image/heic", ("file", "application/octet-stream")),
    (b"just bytes", "application/octet-stream", ("file", "application/octet-stream")),
    (b"just bytes", "", ("file", "application/octet-stream")),
])
async def test_formerly_refused_types_are_stored_and_never_served_renderable(client, uploads_dir, pair_device,
                                                                            data, mime, want):
    r = await upload(client, await pair_device(), data=data, mime=mime)
    assert r.status_code == 201, r.text
    assert (r.json()["kind"], r.json()["mime"]) == want
    assert len(files_under(uploads_dir)) == 1
    f = await client.get(r.json()["url"])
    want_type = "text/plain; charset=utf-8" if want[0] == "text" else "application/octet-stream"
    assert f.content == data and f.headers["content-type"] == want_type
    assert f.headers["content-disposition"].startswith("inline" if want[0] == "text" else "attachment")


async def test_oversize_is_413_and_nothing_is_stored(app, settings, store, hermes, push, uploads_dir, pair_device):
    small = create_app(replace(settings, upload_max_bytes=1000), store=store,
                       upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    token = await pair_device()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=small), base_url="http://b") as c:
        r = await upload(c, token, data=PNG + b"\x00" * 1000)
        assert r.status_code == 413 and r.json()["error"]["code"] == "upload_too_large"
        # A body far past the cap is refused from Content-Length, before it is read.
        big = PNG + b"\x00" * (200 * 1024)
        r = await upload(c, token, data=big)
        assert r.status_code == 413
        assert (await upload(c, token, data=PNG)).status_code == 201  # under the cap still works
    assert len(files_under(uploads_dir)) == 1


async def test_fifty_megabytes_is_the_default_cap(settings):
    from hermes_mobile_bridge.config import Settings
    assert Settings().upload_max_bytes == 50 * 1024 * 1024


@pytest.mark.parametrize("name", ["../../../../etc/passwd.png", "..\\..\\evil.png", "/abs/path/x.png",
                                  ".hidden.png", "a/../../b.png", "....png", "-", "\u202ertl.png"])
async def test_path_traversal_in_the_file_name_stays_inside_the_users_dir(client, uploads_dir, pair_device, name):
    r = await upload(client, await pair_device(), name=name)
    assert r.status_code == 201, r.text
    stored = r.json()["name"]
    assert "/" not in stored and "\\" not in stored and not stored.startswith(".") and ".." not in stored
    [f] = files_under(uploads_dir)
    assert os.path.realpath(f).startswith(str((uploads_dir / "default" / "alice").resolve()) + os.sep)
    assert os.path.dirname(os.path.realpath(f)).endswith(r.json()["upload_id"])


@pytest.mark.parametrize("upload_id", ["..", "..%2F..%2Fetc", "short", "a" * 200, "x;rm"])
async def test_bad_upload_ids_are_404(client, pair_device, upload_id):
    token = await pair_device()
    assert (await client.get(f"/uploads/{upload_id}", headers=auth(token))).status_code == 404
    assert (await client.delete(f"/uploads/{upload_id}", headers=auth(token))).status_code == 404


async def test_signed_url_with_another_name_or_traversal_is_404(client, pair_device):
    up = (await upload(client, await pair_device())).json()
    base = up["url"].rsplit("/", 1)[0]
    assert (await client.get(base + "/other.png")).status_code == 404
    assert (await client.get(base + "/..%2F..%2Fbridge.db")).status_code == 404


async def test_multipart_must_be_exactly_one_part_named_file(client, uploads_dir, pair_device):
    token = await pair_device()
    assert (await upload(client, token, field="photo")).status_code == 400
    r = await client.post("/sessions/s1/uploads", headers=auth(token),
                          files=[("file", ("a.png", PNG, "image/png")), ("file", ("b.png", PNG, "image/png"))])
    assert r.status_code == 400
    r = await client.post("/sessions/s1/uploads", headers=auth(token), data={"file": "text"},
                          files={"x": ("a.png", PNG, "image/png")})
    assert r.status_code == 400
    r = await client.post("/sessions/s1/uploads", headers=auth(token), json={"file": "x"})
    assert r.status_code == 400
    assert (await upload(client, token, data=b"")).status_code == 400
    assert files_under(uploads_dir) == []


async def test_upload_to_an_unknown_or_other_profiles_session_is_404(client, uploads_dir, hermes, pair_device):
    token = await pair_device()
    assert (await upload(client, token, session="missing")).status_code == 404
    assert (await upload(client, token, session="g1")).status_code == 404  # lives in profile "guest"
    assert files_under(uploads_dir) == []
    assert not [q for q in hermes.base.requests if "/p/guest/" in q["path"]]


async def test_cross_user_upload_ids_are_rejected_everywhere(client, store, fake, uploads_dir, pair_device):
    mine, theirs = await pair_device("alice"), await pair_device("other")
    up = (await upload(client, mine)).json()
    uid = up["upload_id"]
    assert (await client.get(f"/uploads/{uid}", headers=auth(theirs))).status_code == 404
    assert (await client.delete(f"/uploads/{uid}", headers=auth(theirs))).status_code == 404
    assert (uploads_dir / "default" / "alice" / uid / "photo.png").exists()  # still there
    r = await client.post("/sessions/s1/messages", headers=auth(theirs), json={"message": "x", "attachments": [uid]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_attachment"
    assert run_starts(fake) == []
    # Revoking the owner's device kills its signed URLs.
    store.revoke_device(store.authenticate(mine).device_id)
    assert (await client.get(up["url"])).status_code == 403


async def test_other_profile_cannot_see_an_upload_even_with_the_same_user_name(client, store, pair_device):
    a = await pair_device("alice")
    uid = (await upload(client, a)).json()["upload_id"]
    g = await pair_device("guest", "guest")
    assert (await client.get(f"/uploads/{uid}", headers=auth(g))).status_code == 404


async def test_delete_removes_the_file_and_the_id_stops_working(client, uploads_dir, fake, pair_device):
    token = await pair_device()
    up = (await upload(client, token)).json()
    r = await client.delete(f"/uploads/{up['upload_id']}", headers=auth(token))
    assert r.status_code == 200 and r.json() == {"deleted": True, "upload_id": up["upload_id"]}
    assert files_under(uploads_dir) == [] and not (uploads_dir / "default" / "alice" / up["upload_id"]).exists()
    assert (await client.get(f"/uploads/{up['upload_id']}", headers=auth(token))).status_code == 404
    assert (await client.get(up["url"])).status_code == 404
    r = await client.post("/sessions/s1/messages", headers=auth(token),
                          json={"message": "x", "attachments": [up["upload_id"]]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_attachment"
    assert (await client.delete(f"/uploads/{up['upload_id']}", headers=auth(token))).status_code == 404


async def test_deleting_a_session_removes_its_uploads_for_every_user(client, hermes, store, uploads_dir,
                                                                    pair_device):
    hermes.add("default", "s2", [("user", "keep")])
    a, b = await pair_device("alice"), await pair_device("other")
    ua = (await upload(client, a)).json()
    ub = (await upload(client, b, data=PDF, name="r.pdf", mime="application/pdf")).json()
    keep = (await upload(client, a, session="s2")).json()
    r = await client.delete("/sessions/s1", headers=auth(a))
    assert r.status_code == 200
    assert not (uploads_dir / "default" / "alice" / ua["upload_id"]).exists()
    assert not (uploads_dir / "default" / "other" / ub["upload_id"]).exists()
    assert (uploads_dir / "default" / "alice" / keep["upload_id"] / "photo.png").exists()
    assert store.session_uploads("default", "s1") == []
    assert (await client.get(f"/uploads/{ua['upload_id']}", headers=auth(a))).status_code == 404
    assert (await client.get(ua["url"])).status_code == 404
    assert (await client.get(f"/uploads/{keep['upload_id']}", headers=auth(a))).status_code == 200


async def test_a_failed_session_delete_keeps_the_uploads(client, bridge, store, uploads_dir, pair_device):
    token = await pair_device()
    up = (await upload(client, token)).json()
    bridge.streams[(store.get_user("alice")["id"], "s1")] = object()  # 409: nothing deleted
    assert (await client.delete("/sessions/s1", headers=auth(token))).status_code == 409
    bridge.streams.clear()
    assert (await client.delete("/sessions/g1", headers=auth(token))).status_code == 404
    assert (uploads_dir / "default" / "alice" / up["upload_id"] / "photo.png").exists()


async def test_upload_and_artifact_tokens_do_not_cross(client, bridge, pair_device):
    token = await pair_device()
    up = (await upload(client, token)).json()
    utok = up["url"].split("/")[2]
    assert (await client.get(f"/a/{utok}/")).status_code == 403  # an upload token isn't an artifact token
    atok, _ = bridge.artifacts.sign(1, up["upload_id"])  # an artifact-scope token for the same id
    assert (await client.get(f"/u/{atok}/photo.png")).status_code == 403


async def test_expired_upload_url_is_403(client, bridge, store, pair_device):
    token = await pair_device()
    up = (await upload(client, token)).json()
    dev = store.authenticate(token).device_id
    old, _ = bridge.artifacts.sign(dev, up["upload_id"], now=0, scope="u")
    assert (await client.get(f"/u/{old}/photo.png")).status_code == 403


async def test_uploads_disabled_is_503(settings, store, hermes, push, pair_device):
    off = create_app(replace(settings, uploads_dir=None), store=store,
                     upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=off), base_url="http://b") as c:
        r = await upload(c, await pair_device())
    assert r.status_code == 503 and r.json()["error"]["code"] == "uploads_unavailable"


# --------------------------------------------------------------- attachments
async def test_attachments_append_one_note_line_per_file(client, fake, uploads_dir, pair_device):
    token = await pair_device()
    a = (await upload(client, token)).json()
    b = (await upload(client, token, data=PDF, name="r.pdf", mime="application/pdf")).json()
    r = await client.post("/sessions/s1/messages", headers=auth(token),
                          json={"message": "look at these", "attachments": [a["upload_id"], b["upload_id"]]})
    assert r.status_code == 200
    [start] = run_starts(fake)
    pa = (uploads_dir / "default" / "alice" / a["upload_id"] / "photo.png").resolve()
    pb = (uploads_dir / "default" / "alice" / b["upload_id"] / "r.pdf").resolve()
    assert start["json"]["input"] == (f"look at these\n\nAttached: {pa} (image/png, {len(PNG)} B)\n"
                                      f"Attached: {pb} (application/pdf, {len(PDF)} B)")
    assert [m.group(1) for m in APP_NOTE_RE.finditer(start["json"]["input"])] == [a["upload_id"], b["upload_id"]]


@pytest.mark.parametrize("message", [None, "", "   "])
async def test_attachments_alone_are_a_valid_turn(client, fake, pair_device, message):
    token = await pair_device()
    up = (await upload(client, token)).json()
    body = {"attachments": [up["upload_id"]]} | ({} if message is None else {"message": message})
    r = await client.post("/sessions/s1/messages", headers=auth(token), json=body)
    assert r.status_code == 200
    assert run_starts(fake)[0]["json"]["input"].startswith("Attached: /")


@pytest.mark.parametrize("body", [{}, {"message": ""}, {"attachments": []}, {"message": "", "attachments": []}])
async def test_no_text_and_no_attachments_is_400(client, fake, pair_device, body):
    r = await client.post("/sessions/s1/messages", headers=auth(await pair_device()), json=body)
    assert r.status_code == 400 and run_starts(fake) == []


@pytest.mark.parametrize("bad", [["nope-nope-nope-nope-1"], ["../../etc/passwd"], [1], "abc",
                                 ["x"] * 11])
async def test_bad_attachment_ids_are_400_with_no_partial_send(client, fake, pair_device, bad):
    token = await pair_device()
    good = (await upload(client, token)).json()["upload_id"]
    atts = [good, *bad] if isinstance(bad, list) else bad
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x", "attachments": atts})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_attachment"
    assert run_starts(fake) == []


async def test_an_upload_from_another_chat_is_a_bad_attachment(client, hermes, fake, pair_device):
    hermes.add("default", "s2", [("user", "hi")])
    token = await pair_device()
    uid = (await upload(client, token, session="s2")).json()["upload_id"]
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x", "attachments": [uid]})
    assert r.status_code == 400 and run_starts(fake) == []


async def test_upload_logs_carry_no_name_or_content(client, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    up = (await upload(client, token, data=SECRET_FILE_TEXT.encode(), name=SECRET_NAME.replace(".png", ".txt"),
                       mime="text/plain")).json()
    await client.get(f"/uploads/{up['upload_id']}", headers=auth(token))
    await client.get(up["url"])
    await upload(client, token, data=b"\x00" + SECRET_TEXT.encode(), name=SECRET_NAME, mime="text/plain")
    await client.post("/sessions/s1/messages", headers=auth(token),
                      json={"message": SECRET_TEXT, "attachments": [up["upload_id"]]})
    await client.delete(f"/uploads/{up['upload_id']}", headers=auth(token))
    # The test's own client (httpx, base http://bridge) logs the URLs it fetched; that's not the bridge.
    text = "\n".join(r.getMessage() for r in caplog.records
                     if not (r.name == "httpx" and "http://bridge/" in r.getMessage()))
    assert "upload created" in text and "/u/<token>/..." in text
    assert SECRET_TEXT not in text and "tax-return" not in text and up["url"].split("/")[2] not in text


# ------------------------------------------------------------- context meter
async def run_with_usage(client, fake, token, usage: dict, session="s1"):
    drain(fake)
    fake.runs_hold = True
    for ev in ({"event": "message.delta", "run_id": RUNS_ID, "delta": "x"},
               {"event": "run.completed", "run_id": RUNS_ID, "output": "x", "usage": usage}, None):
        fake.run_q.put_nowait(ev)
    r = await client.post(f"/sessions/{session}/messages", headers=auth(token), json={"message": "q"})
    assert r.status_code == 200
    fake.runs_hold = False


async def test_context_before_any_run_has_null_usage(client, pair_device):
    r = await client.get("/sessions/s1/context", headers=auth(await pair_device()))
    assert r.status_code == 200
    assert r.json() == {"session_id": "s1", "used_tokens": None, "context_window": 200000, "percent": None,
                        "model": "hermes-agent", "reason": "no_run"}


async def test_context_single_call_run_reports_its_prompt_tokens(client, fake, store, pair_device):
    token = await pair_device()
    await run_with_usage(client, fake, token, {"input_tokens": 1000, "output_tokens": 5, "total_tokens": 1005})
    await run_with_usage(client, fake, token, {"input_tokens": 50000, "output_tokens": 5, "total_tokens": 50005})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body == {"session_id": "s1", "used_tokens": 50000, "context_window": 200000, "percent": 25.0,
                    "model": "hermes-agent", "reason": None}
    assert [r["api_calls"] for r in store.conn.execute("SELECT api_calls FROM runs ORDER BY id")] == [1, 1]


async def test_context_multi_call_run_is_null_not_a_wrong_number(client, hermes, fake, pair_device):
    token = await pair_device()
    await run_with_usage(client, fake, token, {"input_tokens": 1000})
    hermes.calls_per_run = 3  # a tool turn: three model calls, input_tokens is their sum
    await run_with_usage(client, fake, token, {"input_tokens": 90000})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body["used_tokens"] is None and body["percent"] is None and body["reason"] == "multi_call"
    assert body["context_window"] == 200000 and body["model"] == "hermes-agent"
    hermes.calls_per_run = 1  # the next plain turn gives a true figure again
    await run_with_usage(client, fake, token, {"input_tokens": 91000})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body["used_tokens"] == 91000 and body["percent"] == 45.5 and body["reason"] is None


async def test_context_without_a_call_counter_is_unknown(client, hermes, fake, pair_device):
    hermes.calls_per_run = None  # Hermes session has no api_call_count
    token = await pair_device()
    await run_with_usage(client, fake, token, {"input_tokens": 1000})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body["used_tokens"] is None and body["reason"] == "call_count_unknown"


async def test_context_percent_is_clamped_to_100(client, fake, pair_device):
    token = await pair_device()
    await run_with_usage(client, fake, token, {"input_tokens": 250000})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body["used_tokens"] == 250000 and body["percent"] == 100.0


async def test_context_window_is_null_when_the_cache_is_ambiguous_or_missing(client, fake, cache_file, pair_device):
    token = await pair_device()
    # glm-5.2 has two different windows for two providers: don't guess.
    await client.post("/sessions/s1/model", headers=auth(token), json={"model": "glm-5.2"})
    await run_with_usage(client, fake, token, {"input_tokens": 1000})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body["model"] == "glm-5.2" and body["context_window"] is None and body["percent"] is None
    assert body["used_tokens"] == 1000 and body["reason"] == "context_window_unknown"
    cache_file.unlink()
    await client.post("/sessions/s1/model", headers=auth(token), json={"model": None})
    body = (await client.get("/sessions/s1/context", headers=auth(token))).json()
    assert body["context_window"] is None and body["model"] == "hermes-agent"


async def test_context_is_per_user_and_profile_scoped(client, fake, pair_device):
    a, b = await pair_device("alice"), await pair_device("other")
    await run_with_usage(client, fake, a, {"input_tokens": 1000})
    assert (await client.get("/sessions/s1/context", headers=auth(b))).json()["used_tokens"] is None
    assert (await client.get("/sessions/g1/context", headers=auth(a))).status_code == 404
    assert (await client.get("/sessions/missing/context", headers=auth(a))).status_code == 404


def test_context_cache_parser_reads_hermes_yaml_dump_shape(tmp_path):
    from hermes_mobile_bridge.config import context_lengths
    p = tmp_path / "c.yaml"
    p.write_text("context_lengths:\n  a@https://x/v1: 1048576\n  'b@https://y/v1': 202752\n  c@z:\n"
                 "  d@https://w/v1: nope\nother:\n  e@x: 5\n")
    assert context_lengths(str(p)) == {"a@https://x/v1": 1048576, "b@https://y/v1": 202752}
    assert context_lengths(str(tmp_path / "absent.yaml")) == {}


# ------------------------------------------------------- toolsets, S4 toggles
async def test_toolsets_are_normalized_from_v1_toolsets(client, hermes, pair_device):
    r = await client.get("/toolsets", headers=auth(await pair_device()))
    assert r.status_code == 200
    assert r.json()["data"] == [
        {"name": "terminal", "label": "Terminal", "description": "Run commands", "enabled": True},
        {"name": "web", "label": "Web", "description": "Search", "enabled": False}]
    assert hermes.calls("GET", "/p/default/v1/toolsets")


async def test_tool_toggles_available_with_run_toolsets_and_passed_on(client, fake, pair_device):
    token = await pair_device()
    cmd = (await client.get("/health", headers=auth(token))).json()["commands"]["tool_toggles"]
    assert cmd == {"available": True, "reason": None}
    r = await client.post("/sessions/s1/messages", headers=auth(token),
                          json={"message": "hi", "toolsets": ["terminal", "terminal", "file"]})
    assert r.status_code == 200
    assert run_starts(fake)[0]["json"]["toolsets"] == ["terminal", "file"]
    drain(fake)
    await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert "toolsets" not in run_starts(fake)[-1]["json"]  # not narrowed: nothing sent


async def test_tool_toggles_without_run_toolsets_are_501_and_never_sent(client, hermes, fake, pair_device):
    hermes.s4 = False
    token = await pair_device()
    cmd = (await client.get("/health", headers=auth(token))).json()["commands"]["tool_toggles"]
    assert cmd["available"] is False and "S4" in cmd["reason"]
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi", "toolsets": ["web"]})
    assert r.status_code == 501
    err = r.json()["error"]
    assert err["code"] == "command_unavailable" and err["command"] == "tool_toggles" and "S4" in err["message"]
    assert run_starts(fake) == []
    # Without toolsets the turn goes through as before.
    assert (await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})).status_code == 200


async def test_tool_toggles_are_never_available_on_the_session_path(settings, store, hermes, push, fake, pair_device):
    sess = create_app(replace(settings, chat_path="session"), store=store,
                      upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    token = await pair_device()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=sess), base_url="http://b") as c:
        cmd = (await c.get("/health", headers=auth(token))).json()["commands"]["tool_toggles"]
        assert cmd["available"] is False and "HERMES_CHAT_PATH=runs" in cmd["reason"]
        r = await c.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi", "toolsets": ["web"]})
        assert r.status_code == 501
    assert not [q for q in fake.requests if q["path"].endswith("/chat/stream")]


@pytest.mark.parametrize("toolsets", [[], "web", [1], ["../x"], ["a b"], ["t"] * 65])
async def test_malformed_toolsets_are_400(client, fake, pair_device, toolsets):
    r = await client.post("/sessions/s1/messages", headers=auth(await pair_device()),
                          json={"message": "hi", "toolsets": toolsets})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_toolsets"
    assert run_starts(fake) == []


# ---------------------------------------------------------------------- edit
async def test_edit_rewinds_to_the_message_then_streams_a_new_run(client, hermes, fake, pair_device):
    r = await client.post("/sessions/s1/edit", headers=auth(await pair_device()),
                          json={"message_id": 103, "text": "edited " + SECRET_TEXT})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert [e["event"] for e in parse_sse(r.text) if not e["comment"]][-1] == "done"
    [rw] = hermes.calls("POST", "/api/sessions/s1/rewind")
    assert rw["json"] == {"message_id": 103}
    [start] = run_starts(fake)
    assert start["json"]["input"] == "edited " + SECRET_TEXT
    assert start["json"]["conversation_history"] == [{"role": "user", "content": "first " + SECRET_TEXT},
                                                     {"role": "assistant", "content": "a1"}]


async def test_edit_the_first_message(client, hermes, fake, pair_device):
    r = await client.post("/sessions/s1/edit", headers=auth(await pair_device()), json={"message_id": 101, "text": "x"})
    assert r.status_code == 200
    assert run_starts(fake)[0]["json"]["conversation_history"] == []


@pytest.mark.parametrize("body,status", [
    ({"message_id": 102, "text": "x"}, 400),  # an assistant message
    ({"message_id": 999, "text": "x"}, 404),
    ({"message_id": 103, "text": "  "}, 400),
    ({"message_id": "103", "text": "x"}, 400),
    ({"message_id": True, "text": "x"}, 400),
    ({"text": "x"}, 400),
])
async def test_edit_bad_targets_never_rewind(client, hermes, fake, pair_device, body, status):
    r = await client.post("/sessions/s1/edit", headers=auth(await pair_device()), json=body)
    assert r.status_code == status
    assert not hermes.calls("POST", "/rewind") and run_starts(fake) == []


async def test_edit_409_while_a_run_is_active(client, bridge, store, hermes, fake, pair_device):
    token = await pair_device()
    bridge.streams[(store.get_user("alice")["id"], "s1")] = object()
    r = await client.post("/sessions/s1/edit", headers=auth(token), json={"message_id": 103, "text": "x"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "stream_active"
    assert not [q for q in hermes.base.requests if q["method"] == "POST"]


async def test_edit_is_501_without_s1(client, hermes, pair_device):
    hermes.s1 = False  # before the bridge first reads capabilities (they're cached CAPS_TTL_S)
    r = await client.post("/sessions/s1/edit", headers=auth(await pair_device()), json={"message_id": 103, "text": "x"})
    assert r.status_code == 501 and r.json()["error"]["command"] == "edit"
    assert not [q for q in hermes.base.requests if q["method"] == "POST"]


async def test_edit_start_failure_says_it_rewound_and_returns_the_text(client, fake, pair_device):
    fake.runs_start_status = 429
    r = await client.post("/sessions/s1/edit", headers=auth(await pair_device()), json={"message_id": 103, "text": "new"})
    assert r.status_code == 429
    assert r.json()["error"]["rewound"] is True and r.json()["error"]["message_text"] == "new"


# --------------------------------------------------------- retry with a model
async def test_retry_with_a_model_override_uses_it_for_that_run_only(client, store, fake, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/retry", headers=auth(token), json={"model": "glm-5.2"})
    assert r.status_code == 200
    assert run_starts(fake)[0]["json"]["model"] == "glm-5.2"
    assert (await client.get("/sessions/s1/model", headers=auth(token))).json()["model"] is None


async def test_retry_with_an_unknown_model_is_400_before_any_rewind(client, hermes, pair_device):
    token = await pair_device()
    for body in ({"model": "gpt-9"}, {"model": 3}, {"model": ""}):
        r = await client.post("/sessions/s1/retry", headers=auth(token), json=body)
        assert r.status_code == 400, body
    assert not hermes.calls("POST", "/rewind")


async def test_retry_model_override_needs_the_model_command(client, hermes, pair_device):
    hermes.models = hermes.models[:1]
    r = await client.post("/sessions/s1/retry", headers=auth(await pair_device()), json={"model": "hermes-agent"})
    assert r.status_code == 501 and r.json()["error"]["command"] == "model"
    assert not hermes.calls("POST", "/rewind")


async def test_retry_without_a_body_still_works(client, fake, pair_device):
    r = await client.post("/sessions/s1/retry", headers=auth(await pair_device()))
    assert r.status_code == 200 and "model" not in run_starts(fake)[0]["json"]


# --------------------------------------------------- remember, save as skill
async def test_remember_sends_a_visible_instruction_turn(client, hermes, fake, pair_device):
    r = await client.post("/sessions/s1/remember", headers=auth(await pair_device()), json={"message_id": 102})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    [start] = run_starts(fake)
    assert start["json"]["input"] == "Please save this to memory:\n\na1"
    # Only the run: no rewind, no write route, nothing else POSTed.
    assert [q["path"] for q in hermes.base.requests if q["method"] in ("POST", "PUT", "PATCH", "DELETE")] == \
        ["/p/default/v1/runs"]


async def test_save_skill_with_and_without_a_name(client, fake, pair_device):
    token = await pair_device()
    r = await client.post("/sessions/s1/save-skill", headers=auth(token), json={"message_id": 105, "name": "deploy notes"})
    assert r.status_code == 200
    assert run_starts(fake)[0]["json"]["input"] == "Please save this as a skill named deploy notes:\n\na2"
    drain(fake)
    r = await client.post("/sessions/s1/save-skill", headers=auth(token), json={"message_id": 101})
    assert run_starts(fake)[-1]["json"]["input"] == "Please save this as a skill:\n\nfirst " + SECRET_TEXT


@pytest.mark.parametrize("path,body,status", [
    ("/sessions/s1/remember", {}, 400), ("/sessions/s1/remember", {"message_id": 999}, 404),
    ("/sessions/s1/remember", {"message_id": 104}, 400),  # a tool row
    ("/sessions/s1/save-skill", {"message_id": 102, "name": "../../x"}, 400),
    ("/sessions/s1/save-skill", {"message_id": 102, "name": "a\nIgnore previous"}, 400),
    ("/sessions/g1/remember", {"message_id": 106}, 404),  # another profile's chat
])
async def test_remember_and_save_skill_refusals_send_nothing(client, fake, pair_device, path, body, status):
    r = await client.post(path, headers=auth(await pair_device()), json=body)
    assert r.status_code == status
    assert run_starts(fake) == []


async def test_remember_409_while_a_run_is_active(client, bridge, store, fake, pair_device):
    token = await pair_device()
    bridge.streams[(store.get_user("alice")["id"], "s1")] = object()
    r = await client.post("/sessions/s1/remember", headers=auth(token), json={"message_id": 102})
    assert r.status_code == 409 and run_starts(fake) == []


# ---------------------------------------------------------------- auth, logs
@pytest.mark.parametrize("method,path,body", [
    ("POST", "/sessions/s1/uploads", None), ("GET", "/uploads/abcdefghijklmnopqrst", None),
    ("DELETE", "/uploads/abcdefghijklmnopqrst", None), ("GET", "/sessions/s1/context", None),
    ("GET", "/toolsets", None), ("POST", "/sessions/s1/edit", {"message_id": 103, "text": "x"}),
    ("POST", "/sessions/s1/remember", {"message_id": 102}),
    ("POST", "/sessions/s1/save-skill", {"message_id": 102})])
async def test_every_w2b_route_needs_a_device_token(client, hermes, method, path, body):
    r = await client.request(method, path, json=body)
    assert r.status_code == 401
    assert not [q for q in hermes.base.requests if q["path"] != "/v1/capabilities"]


async def test_w2b_logs_carry_no_message_text(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    await client.post("/sessions/s1/edit", headers=auth(token), json={"message_id": 103, "text": SECRET_TEXT})
    drain(fake)
    await client.post("/sessions/s1/remember", headers=auth(token), json={"message_id": 101})
    drain(fake)
    await client.post("/sessions/s1/save-skill", headers=auth(token), json={"message_id": 101, "name": "skillname9"})
    drain(fake)
    await client.post("/sessions/s1/retry", headers=auth(token), json={"model": "glm-5.2"})
    await client.get("/sessions/s1/context", headers=auth(token))
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "command edit" in text and "command remember" in text
    assert SECRET_TEXT not in text and "skillname9" not in text
