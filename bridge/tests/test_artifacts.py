import asyncio
import logging
import os
from dataclasses import replace

import httpx
import pytest

from conftest import auth, parse_sse
from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.artifacts import ARTIFACT_CSP, ArtifactStore

pytestmark = pytest.mark.anyio

SECRET_NAME = "divorce-lawyer-shortlist"  # an artifact name that must never be logged
PAGE = "<!doctype html><title>t</title><script>document.title='ok'</script>"


@pytest.fixture
def art_root(tmp_path):
    root = tmp_path / "artifacts"
    (root / "default").mkdir(parents=True)
    (root / "guest").mkdir(parents=True)
    return root


@pytest.fixture
def settings(settings, art_root):
    return replace(settings, artifacts_dir=str(art_root))


def write(path, text=PAGE):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


async def open_url(client, token, artifact_id):
    r = await client.get(f"/artifacts/{artifact_id}", headers=auth(token))
    assert r.status_code == 200, r.text
    return r.json()["url"]


# ------------------------------------------------------------------ prompt
async def test_stream_sends_ephemeral_artifact_instructions(client, fake, art_root, pair_device):
    token = await pair_device()
    await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    body = fake.last_turn()["json"]
    assert body["message"] == "hi"
    assert f"{art_root}/default/<slug>.html" in body["system_message"]
    assert "MEDIA:" in body["system_message"]

    guest = await pair_device("guest", "guest")
    await client.post("/sessions/s2/messages", headers=auth(guest), json={"message": "hi"})
    assert f"{art_root}/guest/" in fake.last_turn()["json"]["system_message"]
    assert f"{art_root}/default/" not in fake.last_turn()["json"]["system_message"]


async def test_prompt_can_be_disabled(settings, store, fake, pair_device):
    app = create_app(replace(settings, artifact_prompt=False), store=store,
                     upstream_transport=httpx.MockTransport(fake))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        u = store.get_or_create_user("alice")
        token = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).json()["token"]
        await c.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert fake.last_turn()["json"] == {"message": "hi"}


# ------------------------------------------------------------- discovery
async def test_stream_emits_artifact_created(client, fake, art_root, pair_device):
    write(art_root / "default" / "report.html")
    write(art_root / "default" / "dash" / "index.html")
    write(art_root / "guest" / "theirs.html")
    fake.final = (
        "Here you go:\n"
        f"MEDIA:{art_root}/default/report.html\n"
        f"and `MEDIA:{art_root}/default/dash/`.\n"
        f"MEDIA:{art_root}/default/report.html\n"          # duplicate
        f"MEDIA:{art_root}/default/missing.html\n"         # not on disk
        f"MEDIA:{art_root}/guest/theirs.html\n"            # another profile's
        f"MEDIA:{art_root}/default/../guest/theirs.html\n" # traversal
        "MEDIA:/etc/passwd.html\n"
    )
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    events = [e for e in parse_sse(r.text) if not e["comment"]]
    names = [e["event"] for e in events]
    created = [e["data"] for e in events if e["event"] == "artifact.created"]
    assert [c["artifact"]["id"] for c in created] == ["report.html", "dash"]
    assert created[0]["artifact"]["kind"] == "file" and created[1]["artifact"]["kind"] == "dir"
    assert created[0]["message_id"] == "msg_1" and created[0]["run_id"] == "run_abc"
    # Emitted right after assistant.completed, before run.completed; no SSE id.
    i = names.index("assistant.completed")
    assert names[i + 1:i + 3] == ["artifact.created", "artifact.created"]
    assert all(e["id"] is None for e in events if e["event"] == "artifact.created")


async def test_history_annotated_with_artifacts(client, fake, art_root, pair_device):
    write(art_root / "default" / "report.html")
    fake.history = [
        {"id": 1, "role": "user", "content": f"MEDIA:{art_root}/default/report.html"},
        {"id": 2, "role": "assistant", "content": f"Done.\nMEDIA:{art_root}/default/report.html"},
        {"id": 3, "role": "assistant", "content": "no artifact here"},
    ]
    token = await pair_device()
    data = (await client.get("/sessions/s1/messages", headers=auth(token))).json()["data"]
    assert "artifacts" not in data[0]  # only assistant messages
    assert [a["id"] for a in data[1]["artifacts"]] == ["report.html"]
    assert "artifacts" not in data[2]
    # The whole-line MEDIA: tag is removed for every client (an artifact card replaces it).
    assert data[1]["content"] == "Done.\n"


# ----------------------------------------------------------------- serving
async def test_artifact_info_requires_auth_and_scopes_to_profile(client, art_root, pair_device):
    write(art_root / "default" / "report.html")
    assert (await client.get("/artifacts/report.html")).status_code == 401
    alice = await pair_device()
    guest = await pair_device("guest", "guest")
    info = (await client.get("/artifacts/report.html", headers=auth(alice))).json()
    assert info["id"] == "report.html" and info["url"].startswith("/a/")
    # Same id, other user's profile: not found.
    assert (await client.get("/artifacts/report.html", headers=auth(guest))).status_code == 404


@pytest.mark.parametrize("bad", ["..", ".hidden.html", "missing.html", "notes.txt", "a..b"])
async def test_artifact_info_rejects_bad_ids(client, art_root, pair_device, bad):
    write(art_root / "default" / ".hidden.html")
    write(art_root / "default" / "notes.txt", "x")
    token = await pair_device()
    assert (await client.get(f"/artifacts/{bad}", headers=auth(token))).status_code == 404


async def test_serves_file_with_lockdown_headers(client, art_root, pair_device):
    write(art_root / "default" / "report.html")
    token = await pair_device()
    url = await open_url(client, token, "report.html")
    r = await client.get(url)  # no Authorization: the signed URL is the credential
    assert r.status_code == 200
    assert r.text == PAGE
    assert r.headers["content-type"].startswith("text/html")
    assert r.headers["content-security-policy"] == ARTIFACT_CSP
    # SEAM: same-origin fetch only (the kit's Hermes.state); everything else still 'none'.
    assert "connect-src 'self'" in ARTIFACT_CSP and "default-src 'none'" in ARTIFACT_CSP
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["referrer-policy"] == "no-referrer"
    assert r.headers["cache-control"] == "private, no-store"
    # A single-file artifact has no sub-resources.
    assert (await client.get(url + "style.css")).status_code == 404


async def test_directory_artifact_and_assets(client, art_root, pair_device):
    d = art_root / "default" / "dash"
    write(d / "index.html", "<link rel=stylesheet href=app.css>")
    write(d / "app.css", "body{}")
    write(d / "img" / "logo.png", "png")
    write(d / "secret.py", "x")
    write(d / ".env", "KEY=1")
    token = await pair_device()
    url = await open_url(client, token, "dash")
    assert (await client.get(url)).text.startswith("<link")
    r = await client.get(url + "app.css")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/css")
    assert r.headers["content-security-policy"] == ARTIFACT_CSP
    assert (await client.get(url + "img/logo.png")).headers["content-type"] == "image/png"
    assert (await client.get(url + "secret.py")).status_code == 404  # type not allowlisted
    assert (await client.get(url + ".env")).status_code == 404       # dotfile
    r = await client.get(url.rstrip("/"))
    assert r.status_code == 308 and r.headers["location"] == url


async def test_traversal_and_symlink_escape_refused(app, client, art_root, tmp_path, pair_device):
    d = art_root / "default" / "dash"
    write(d / "index.html")
    write(art_root / "guest" / "theirs.html")
    outside = write(tmp_path / "outside.html", "SECRET-OUTSIDE")
    os.symlink(outside, d / "link.html")
    os.symlink(art_root / "guest", d / "guestdir")
    os.symlink(outside, art_root / "default" / "escape.html")
    token = await pair_device()
    url = await open_url(client, token, "dash")
    assert (await client.get(url + "link.html")).status_code == 404
    assert (await client.get(url + "guestdir/theirs.html")).status_code == 404
    assert (await client.get(f"/artifacts/escape.html", headers=auth(token))).status_code == 404

    # Raw ASGI so the client can't normalise the dot segments away.
    for raw in ("../../guest/theirs.html", "..%2f..%2fguest%2ftheirs.html", "%2e%2e/x.html"):
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(m):
            sent.append(m)

        path = url + raw
        await app({"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
                   "http_version": "1.1", "method": "GET", "scheme": "http", "path": path,
                   "raw_path": path.encode(), "query_string": b"", "root_path": "",
                   "server": ("b", 80), "client": ("100.64.0.2", 1), "headers": [(b"host", b"b")]},
                  receive, send)
        assert sent[0]["status"] == 404, raw
        assert b"SECRET-OUTSIDE" not in b"".join(m.get("body", b"") for m in sent)


async def test_signed_url_tamper_expiry_and_revocation(app, client, store, art_root, pair_device):
    write(art_root / "default" / "report.html")
    token = await pair_device()
    url = await open_url(client, token, "report.html")
    signed = url.split("/")[2]
    body, mac = signed.split(".")
    assert (await client.get(f"/a/{body}.{mac[:-2]}xx/")).status_code == 403
    assert (await client.get("/a/garbage/")).status_code == 403

    arts: ArtifactStore = app.state.bridge.artifacts
    expired, _ = arts.sign(1, "report.html", now=0)
    assert (await client.get(f"/a/{expired}/")).status_code == 403

    (device,) = store.list_devices()
    store.revoke_device(device["id"])
    assert (await client.get(url)).status_code == 403


async def test_signed_url_bound_to_device_profile(client, store, art_root, pair_device, app):
    # A token minted for guest's device can't read alice's artifact of the same name.
    write(art_root / "default" / "report.html", "OWNER-ONLY")
    await pair_device()
    await pair_device("guest", "guest")
    guest_device = [d for d in store.list_devices() if d["user"] == "guest"][0]
    forged, _ = app.state.bridge.artifacts.sign(guest_device["id"], "report.html")
    r = await client.get(f"/a/{forged}/")
    assert r.status_code == 404 and "OWNER-ONLY" not in r.text


async def test_disabled_when_no_artifacts_dir(settings, store, fake, art_root):
    write(art_root / "default" / "report.html")
    app = create_app(replace(settings, artifacts_dir=None), store=store,
                     upstream_transport=httpx.MockTransport(fake))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        u = store.get_or_create_user("alice")
        token = (await c.post("/pair", json={"code": store.create_pair_code(u["id"], 600)})).json()["token"]
        assert (await c.get("/artifacts/report.html", headers=auth(token))).status_code == 404
        await c.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert "system_message" not in fake.last_turn()["json"]


async def test_artifact_names_and_tokens_never_logged(client, fake, art_root, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    write(art_root / "default" / f"{SECRET_NAME}.html")
    fake.final = f"MEDIA:{art_root}/default/{SECRET_NAME}.html"
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert "artifact.created" in r.text
    url = await open_url(client, token, f"{SECRET_NAME}.html")
    assert (await client.get(url)).status_code == 200
    await asyncio.sleep(0)

    # Drop only the *test client's* own httpx request lines (http://bridge/...);
    # the bridge's upstream httpx client (http://hermes.test/...) stays in scope.
    records = [r for r in caplog.records
               if not (r.name.startswith("httpx") and "http://bridge/" in r.getMessage())]
    log_text = "\n".join(f"{r.name} {r.getMessage()}" for r in records)
    assert "artifact created artifact=" in log_text and "/a/<token>/..." in log_text
    assert "http://hermes.test/" in log_text  # upstream client logging was captured
    signed = url.split("/")[2]
    for forbidden in (SECRET_NAME, signed, token):
        assert forbidden not in log_text, forbidden
