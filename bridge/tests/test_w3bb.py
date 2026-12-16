"""W3b-B contract tests: GET /agent/status, /agent/memory, /agent/skills, DELETE
/devices/{id}, GET /library + PUT/DELETE /library/{kind}/{id}/pin.

Fake Hermes only (no network). Memory files, patch scripts and the git checkout are
FAKE fixtures under tmp_path; no real memory text, no real patch script is run."""

from __future__ import annotations

import json
import logging
import os
import re
import stat
from dataclasses import dataclass, replace
from pathlib import Path

import httpx
import pytest

from conftest import SECRET_TEXT, auth
from hermes_mobile_bridge.app import create_app
from hermes_mobile_bridge.uploads import UploadStore
from hermes_mobile_bridge import agent as agent_mod

pytestmark = pytest.mark.anyio

FIXTURE_CONFIG = Path(__file__).parent / "fixtures" / "hermes_config.yaml"
REAL_PATCHES = Path(__file__).resolve().parents[2] / "patches"
SHA_A = "a" * 40
SHA_B = "b" * 40
FAKE_MEMORY = "FAKE-MEMORY-NOTE " + SECRET_TEXT
FAKE_USER = "FAKE-USER-NOTE " + SECRET_TEXT
FAKE_SOUL = "FAKE-PERSONA " + SECRET_TEXT
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32


# --------------------------------------------------------------- fake Hermes
@dataclass
class FakeAgent:
    base: object
    detailed_status: int = 200

    def calls(self, path: str) -> list[dict]:
        return [q for q in self.base.requests if q["path"] == path]

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if self.base.down:
            raise httpx.ConnectError("refused", request=request)
        rec = {"method": request.method, "path": path, "json": None, "query": dict(request.url.params)}
        if path == "/v1/capabilities":
            self.base.requests.append(rec)
            return httpx.Response(200, json={"object": "hermes.api_server.capabilities",
                                             "features": {"skills_api": True}})
        if path == "/health/detailed":
            self.base.requests.append(rec)
            if self.detailed_status != 200:
                return httpx.Response(self.detailed_status, json={"error": "nope"})
            # Shape: gateway/platforms/api_server.py _handle_health_detailed (0.19.0).
            return httpx.Response(200, json={
                "status": "ready", "readiness": {}, "platform": "hermes-agent", "version": "0.19.0",
                "gateway_state": "running", "active_agents": 2, "gateway_busy": True,
                "gateway_drainable": False, "exit_reason": None, "updated_at": 1.0, "pid": 4242,
                "platforms": {"telegram": {"state": "error", "error_message": "Conflict: other getUpdates",
                                           "error_code": "conflict", "updated_at": 1.0},
                              "api_server": {"state": "connected"}}})
        m = re.fullmatch(r"/p/([^/]+)/api/jobs", path)
        if m and request.method == "GET":
            self.base.requests.append(rec)
            return httpx.Response(200, json={"jobs": [
                {"id": "a" * 12, "name": "j1", "enabled": True, "state": "scheduled"},
                {"id": "b" * 12, "name": "j2", "enabled": False, "state": "paused"},
                {"id": "c" * 12, "name": "j3", "enabled": True, "state": "scheduled"}]})
        m = re.fullmatch(r"/p/([^/]+)/v1/skills", path)
        if m:
            self.base.requests.append(rec)
            return httpx.Response(200, json={"object": "list", "data": [
                {"name": "pdf", "description": "Read PDFs", "category": "docs", "path": "/home/x/skills/pdf"}]})
        return await self.base(request)


# ------------------------------------------------------------------ fixtures
def write_script(d: Path, name: str, body: str) -> Path:
    p = d / f"apply-{name}.sh"
    p.write_text("#!/usr/bin/env bash\n" + body + "\n")
    p.chmod(p.stat().st_mode | stat.S_IXUSR)
    return p


@pytest.fixture
def patches_dir(tmp_path):
    d = tmp_path / "patches"
    d.mkdir()
    count = tmp_path / "patch-runs.log"  # the fake scripts count their runs here (test-only)
    write_script(d, "one", f'[[ "$1" == --check ]] || exit 9; echo run >> {count}; echo "hermes-agent 0.19.0"; '
                           'echo "already applied; nothing to do"; exit 0')
    write_script(d, "two", f'[[ "$1" == --check ]] || exit 9; echo run >> {count}; '
                           'echo "not applied; would apply cleanly"; exit 3')
    write_script(d, "three", f'[[ "$1" == --check ]] || exit 9; echo run >> {count}; '
                             'echo "REFUSING: patch neither applies nor reverses cleanly" >&2; exit 1')
    write_script(d, "four", f'[[ "$1" == --check ]] || exit 9; echo run >> {count}; '
                            '[[ "$PYTHONDONTWRITEBYTECODE" == 1 ]] && echo applied && exit 0; exit 5')
    return d


@pytest.fixture
def repo(tmp_path):
    r = tmp_path / "checkout"
    (r / ".git" / "refs" / "heads").mkdir(parents=True)
    (r / ".git" / "HEAD").write_text("ref: refs/heads/live\n")
    (r / ".git" / "refs" / "heads" / "live").write_text(SHA_A + "\n")
    return r


@pytest.fixture
def art_root(tmp_path):
    d = tmp_path / "artifacts"
    (d / "default").mkdir(parents=True)
    (d / "fam").mkdir()
    return d


@pytest.fixture
def uploads_dir(tmp_path):
    d = tmp_path / "uploads"
    d.mkdir()
    return d


@pytest.fixture
def config_copy(tmp_path):
    p = tmp_path / "hermes-config.yaml"
    p.write_text(FIXTURE_CONFIG.read_text())
    return p


@pytest.fixture
def settings(settings, patches_dir, repo, art_root, uploads_dir, config_copy):
    return replace(settings, patches_dir=str(patches_dir), repo_dir=str(repo), artifacts_dir=str(art_root),
                   uploads_dir=str(uploads_dir), hermes_config_path=str(config_copy), cron_poll_s=0)


@pytest.fixture
def hermes(fake):
    return FakeAgent(fake)


@pytest.fixture
def app(settings, store, hermes, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)


@pytest.fixture
def hermes_home():
    return Path(os.environ["HERMES_HOME"])  # conftest points it at tmp_path


async def settled_status(client, app, tok) -> dict:
    """A8: the first GET kicks off the background check (no lifespan under ASGITransport);
    wait for it, then read the settled status."""
    await client.get("/agent/status", headers=auth(tok))
    await app.state.bridge.patches.wait_idle()
    return (await client.get("/agent/status", headers=auth(tok))).json()


def runs(tmp_path) -> int:
    f = tmp_path / "patch-runs.log"
    return len(f.read_text().splitlines()) if f.exists() else 0


# ---------------------------------------------------------------------- auth
NEW_ROUTES = [("GET", "/agent/status"), ("GET", "/agent/memory"), ("GET", "/agent/skills"),
              ("DELETE", "/devices/1"), ("GET", "/library"), ("PUT", "/library/artifact/x/pin"),
              ("DELETE", "/library/artifact/x/pin")]


@pytest.mark.parametrize("method,path", NEW_ROUTES)
async def test_unpaired_is_401(client, method, path):
    r = await client.request(method, path)
    assert r.status_code == 401
    r = await client.request(method, path, headers=auth("not-a-token"))
    assert r.status_code == 401


# -------------------------------------------------------------- agent status
async def test_status_full_shape(client, app, pair_device, tmp_path):
    other = await pair_device(name="tablet")
    tok = await pair_device(name="pixel")
    b = await settled_status(client, app, tok)
    assert b["patch_check"]["state"] == "ok" and b["patch_check"]["running"] is False
    assert isinstance(b["patch_check"]["checked_at"], float)
    assert b["errors"] == {}
    br = b["bridge"]
    assert br["commit"] == SHA_A and br["undeployed"] is False and br["chat_path"] == "session"
    assert isinstance(br["version"], str) and isinstance(br["started_at"], float)
    assert b["gateway"] == {"state": "running", "version": "0.19.0", "active_agents": 2, "busy": True,
                            "platforms": {"telegram": {"state": "error", "error": "Conflict: other getUpdates"}}}
    assert {p["name"]: (p["applied"], p["detail"]) for p in b["patches"]} == {
        "one": (True, "already applied; nothing to do"),
        "two": (False, "not applied; would apply cleanly"),
        "three": (False, "REFUSING: patch neither applies nor reverses cleanly"),
        "four": (True, "applied")}  # also proves PYTHONDONTWRITEBYTECODE=1 reaches the script
    assert b["model"]["default"] == "fake-model-a"
    assert [f["model"] for f in b["model"]["fallbacks"]] == [
        "fake-model-b", "fake/model-c", "fake-model-d", "fake-model-e", "fake-model-f"]
    assert b["model"]["routes"] == {"fake-route-a": {"model": "fake-model-a", "provider": "fake-cloud"}}
    assert b["jobs"] == {"total": 3, "paused": 1}
    assert [(d["name"], d["this_device"]) for d in b["devices"]] == [("tablet", False), ("pixel", True)]
    assert set(b["devices"][0]) == {"id", "name", "last_seen", "this_device"}
    assert other  # both paired


async def test_status_patch_checks_run_once_and_only_ever_check(client, app, pair_device, tmp_path, patches_dir):
    tok = await pair_device()
    b = await settled_status(client, app, tok)
    await client.get("/agent/status", headers=auth(tok))
    assert runs(tmp_path) == 4  # once per script; later GETs read the stored result
    # Every invocation was --check (the fakes exit 9 otherwise, and would show as not applied).
    assert all(p["detail"] != "exit 9" for p in b["patches"])


async def test_patch_check_timeout_is_not_applied(tmp_path):
    d = tmp_path / "slow"
    d.mkdir()
    write_script(d, "slow", "sleep 30")
    pc = agent_mod.PatchChecker(d, timeout_s=0.5)
    [res] = await pc.run()
    assert res == {"name": "slow", "applied": False, "detail": "check timed out"}


async def test_status_undeployed_when_head_moves(client, pair_device, repo):
    tok = await pair_device()
    (repo / ".git" / "refs" / "heads" / "live").write_text(SHA_B + "\n")
    b = (await client.get("/agent/status", headers=auth(tok))).json()
    assert b["bridge"]["commit"] == SHA_A and b["bridge"]["undeployed"] is True


async def test_patch_check_gets_a_private_writable_tmpdir(tmp_path):
    d = tmp_path / "envcheck"
    d.mkdir()
    # Like GNU patch --dry-run: needs a writable $TMPDIR, reports where it was.
    write_script(d, "env", 'f="$(mktemp)" || exit 7; rm -f "$f"; echo "tmp=$TMPDIR"; exit 0')
    tmp = tmp_path / "state" / ".patch-check-tmp"
    [res] = await agent_mod.PatchChecker(d, tmp_dir=tmp).run()
    assert res == {"name": "env", "applied": True, "detail": f"tmp={tmp}"}
    assert tmp.is_dir() and stat.S_IMODE(tmp.stat().st_mode) == 0o700


async def test_status_patch_tmpdir_is_next_to_the_db(client, app, pair_device, settings, patches_dir):
    write_script(patches_dir, "env", 'echo "tmp=$TMPDIR"; exit 0')
    b = await settled_status(client, app, await pair_device())
    want = Path(settings.db_path).resolve().parent / ".patch-check-tmp"
    assert {p["name"]: p["detail"] for p in b["patches"]}["env"] == f"tmp={want}"


def test_git_head_worktree_and_packed_refs(tmp_path):
    main = tmp_path / "main"
    (main / ".git" / "worktrees" / "wt").mkdir(parents=True)
    (main / ".git" / "packed-refs").write_text(f"# pack-refs\n{SHA_B} refs/heads/feature\n")
    wtd = main / ".git" / "worktrees" / "wt"
    (wtd / "HEAD").write_text("ref: refs/heads/feature\n")
    (wtd / "commondir").write_text("../..\n")
    wt = tmp_path / "wt"
    (wt / "bridge").mkdir(parents=True)
    (wt / ".git").write_text(f"gitdir: {wtd}\n")
    assert agent_mod.git_head(wt / "bridge") == SHA_B  # found from a subdirectory too
    (wtd / "HEAD").write_text(SHA_A + "\n")  # detached
    assert agent_mod.git_head(wt) == SHA_A
    assert agent_mod.git_head(tmp_path / "nowhere") is None


async def test_status_parts_fail_independently(client, app, pair_device, hermes, settings, store, push, tmp_path):
    tok = await pair_device()
    hermes.base.down = True
    b = await settled_status(client, app, tok)
    assert b["gateway"] is None and b["jobs"] is None
    assert set(b["errors"]) == {"gateway", "jobs"}
    assert b["patches"] and b["model"] and b["devices"]  # local parts still there
    # No patches dir, no checkout, unreadable config: each its own null + error.
    app2 = create_app(replace(settings, patches_dir=str(tmp_path / "none"), repo_dir=str(tmp_path / "none"),
                              hermes_config_path=str(tmp_path / "none.yaml")),
                      store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    hermes.base.down = False
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://b") as c2:
        b = await settled_status(c2, app2, tok)
    assert b["patch_check"]["state"] == "error"
    assert b["patches"] is None and b["model"] is None and b["bridge"]["commit"] is None
    assert b["bridge"]["undeployed"] is False
    assert {"patches", "model", "bridge.commit"} <= set(b["errors"])
    assert b["gateway"] is not None


async def test_status_gateway_non_200(client, pair_device, hermes):
    hermes.detailed_status = 503
    b = (await client.get("/agent/status", headers=auth(await pair_device()))).json()
    assert b["gateway"] is None and "503" in b["errors"]["gateway"]


async def test_status_is_read_only(client, pair_device, config_copy, repo, hermes):
    before = (config_copy.read_bytes(), (repo / ".git" / "refs" / "heads" / "live").read_bytes())
    await client.get("/agent/status", headers=auth(await pair_device()))
    assert (config_copy.read_bytes(), (repo / ".git" / "refs" / "heads" / "live").read_bytes()) == before
    assert all(q["method"] == "GET" for q in hermes.base.requests)


@pytest.mark.parametrize("script", sorted(REAL_PATCHES.glob("apply-*.sh")), ids=lambda p: p.name)
def test_real_patch_scripts_check_exits_before_any_write(script):
    """Static guard for the scripts the live bridge runs: in each, every write (cp, mv,
    a non-dry-run `patch`, py_compile) comes after the --check exit (exit 3 "would apply")."""
    lines = script.read_text().splitlines()
    check_exit = next(i for i, ln in enumerate(lines) if "exit 3" in ln)
    writes = [i for i, ln in enumerate(lines) if not ln.lstrip().startswith("#") and (
        re.search(r"(^|[\s;&|(])(cp|mv|rm|tee|install)\s", ln) or "py_compile" in ln
        or (re.search(r"\bpatch -d", ln) and "--dry-run" not in ln))]
    assert writes and min(writes) > check_exit, (script.name, [lines[i] for i in writes if i < check_exit])


# --------------------------------------------------------------- memory
def write_memory(home: Path):
    (home / "memories").mkdir(parents=True, exist_ok=True)
    (home / "memories" / "MEMORY.md").write_text(FAKE_MEMORY)
    (home / "memories" / "USER.md").write_text(FAKE_USER)
    (home / "SOUL.md").write_text(FAKE_SOUL)


async def test_memory_reads_three_files(client, pair_device, hermes_home):
    write_memory(hermes_home)
    before = {p: p.read_bytes() for p in hermes_home.rglob("*") if p.is_file()}
    r = await client.get("/agent/memory", headers=auth(await pair_device()))
    assert r.status_code == 200
    b = r.json()
    assert set(b) == {"memory", "user", "persona"}  # no errors key when all is well
    assert b["memory"]["text"] == FAKE_MEMORY and b["user"]["text"] == FAKE_USER
    assert b["persona"]["text"] == FAKE_SOUL
    assert set(b["memory"]) == {"text", "mtime"}
    assert abs(b["memory"]["mtime"] - (hermes_home / "memories" / "MEMORY.md").stat().st_mtime) < 1e-3
    assert {p: p.read_bytes() for p in hermes_home.rglob("*") if p.is_file()} == before  # D12: never written


async def test_memory_missing_is_null(client, pair_device):
    b = (await client.get("/agent/memory", headers=auth(await pair_device()))).json()
    assert b == {"memory": None, "user": None, "persona": None}


async def test_memory_capped_at_256k(client, pair_device, hermes_home):
    write_memory(hermes_home)
    (hermes_home / "memories" / "MEMORY.md").write_text("x" * (300 * 1024))
    b = (await client.get("/agent/memory", headers=auth(await pair_device()))).json()
    assert len(b["memory"]["text"]) == 256 * 1024
    assert "truncated" in b["errors"]["memory"] and set(b["errors"]) == {"memory"}


async def test_memory_unreadable_part_is_null_with_error(client, pair_device, hermes_home):
    write_memory(hermes_home)
    (hermes_home / "SOUL.md").unlink()
    (hermes_home / "SOUL.md").mkdir()  # IsADirectoryError
    b = (await client.get("/agent/memory", headers=auth(await pair_device()))).json()
    assert b["persona"] is None and "persona" in b["errors"] and b["memory"]["text"] == FAKE_MEMORY


async def test_memory_is_profile_scoped(client, pair_device, hermes_home):
    write_memory(hermes_home)
    write_memory(hermes_home / "profiles" / "fam")
    (hermes_home / "profiles" / "fam" / "SOUL.md").write_text("FAKE-FAM-PERSONA")
    b = (await client.get("/agent/memory", headers=auth(await pair_device("steph", "fam")))).json()
    assert b["persona"]["text"] == "FAKE-FAM-PERSONA"


async def test_memory_and_status_never_log_content(client, pair_device, hermes_home, caplog):
    write_memory(hermes_home)
    caplog.set_level(logging.DEBUG)
    tok = await pair_device()
    await client.get("/agent/memory", headers=auth(tok))
    await client.get("/agent/status", headers=auth(tok))
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert SECRET_TEXT not in text and "FAKE-" not in text and tok not in text


# --------------------------------------------------------------- skills
async def test_agent_skills_same_shape_as_skills(client, pair_device, hermes):
    tok = await pair_device()
    a = await client.get("/agent/skills", headers=auth(tok))
    s = await client.get("/skills", headers=auth(tok))
    assert a.status_code == 200 and a.json() == s.json()
    assert a.json()["data"] == [{"name": "pdf", "description": "Read PDFs", "category": "docs"}]
    assert hermes.calls("/p/default/v1/skills")


# --------------------------------------------------------------- devices
async def test_revoke_device_by_id(client, pair_device, store):
    other = await pair_device(name="tablet")
    tok = await pair_device(name="pixel")
    ids = {d["name"]: d["id"] for d in store.user_devices(store.get_user("alice")["id"])}
    r = await client.delete(f"/devices/{ids['tablet']}", headers=auth(tok))
    assert r.status_code == 204 and r.content == b""
    assert (await client.get("/agent/status", headers=auth(other))).status_code == 401
    r = await client.delete(f"/devices/{ids['tablet']}", headers=auth(tok))
    assert r.status_code == 404  # already revoked


async def test_revoke_self_is_409(client, pair_device, store):
    tok = await pair_device()
    did = store.authenticate(tok).device_id
    r = await client.delete(f"/devices/{did}", headers=auth(tok))
    assert r.status_code == 409 and r.json()["error"]["code"] == "cannot_revoke_self"
    assert (await client.get("/library", headers=auth(tok))).status_code == 200


@pytest.mark.parametrize("bad", ["99999", "abc", "-1", "1.5"])
async def test_revoke_unknown_is_404(client, pair_device, bad):
    r = await client.delete(f"/devices/{bad}", headers=auth(await pair_device()))
    assert r.status_code == 404 and r.json()["error"]["code"] == "device_not_found"


async def test_revoke_other_users_device_is_404(client, pair_device, store):
    steph = await pair_device("steph", "fam")
    sid = store.authenticate(steph).device_id
    tok = await pair_device()
    r = await client.delete(f"/devices/{sid}", headers=auth(tok))
    assert r.status_code == 404
    assert (await client.get("/library", headers=auth(steph))).status_code == 200


async def test_push_token_route_still_wins(client, pair_device):
    r = await client.delete("/devices/push-token", headers=auth(await pair_device()))
    assert r.status_code == 204


# --------------------------------------------------------------- library
def add_artifact(art_root: Path, profile: str, name: str, title: str, mtime: float):
    p = art_root / profile / name
    p.write_text(f"<html><head><title>{title}</title></head><body>x</body></html>")
    os.utime(p, (mtime, mtime))


def add_upload(store, uploads_dir, p, name, data, mime, kind, session_id, created):
    saved = UploadStore(str(uploads_dir)).save(p.profile, p.user_name, name, data)
    store.add_upload(p, upload_id=saved.upload_id, session_id=session_id, name=saved.name, mime=mime,
                     kind=kind, size=len(data), now=created)
    return saved.upload_id


@pytest.fixture
async def lib(client, pair_device, store, art_root, uploads_dir):
    tok = await pair_device()
    p = store.authenticate(tok)
    add_artifact(art_root, "default", "report.html", "Fake report", 1000)
    add_artifact(art_root, "default", "chart.html", "Fake chart", 3000)
    (art_root / "default" / "notes.txt").write_text("not an artifact")
    add_artifact(art_root, "fam", "theirs.html", "Not yours", 5000)
    up_png = add_upload(store, uploads_dir, p, "photo.png", PNG, "image/png", "image", "s1", 2000)
    up_txt = add_upload(store, uploads_dir, p, "notes.txt", b"FAKE TEXT", "text/plain", "text", "s2", 4000)
    steph = store.authenticate(await pair_device("steph", "fam"))
    add_upload(store, uploads_dir, steph, "hers.png", PNG, "image/png", "image", "s9", 9000)
    return {"tok": tok, "png": up_png, "txt": up_txt}


async def get_lib(client, tok, **q):
    r = await client.get("/library", headers=auth(tok), params=q)
    assert r.status_code == 200, r.text
    return r.json()


async def test_library_tabs(client, lib):
    b = await get_lib(client, lib["tok"], tab="pages")
    assert [(i["id"], i["kind"], i["title"]) for i in b["items"]] == [
        ("chart.html", "artifact", "Fake chart"), ("report.html", "artifact", "Fake report")]
    assert b["next_cursor"] is None
    it = b["items"][0]
    assert set(it) == {"id", "kind", "title", "mime", "size", "created_at", "session_id", "thumb_url", "url",
                       "url_expires_at", "pinned", "preview_text"}  # preview_text: RD-B9
    assert it["mime"] == "text/html" and it["created_at"] == 3000 and it["url"].startswith("/a/")
    assert it["thumb_url"] is None and it["pinned"] is False and it["session_id"] is None

    b = await get_lib(client, lib["tok"], tab="files")
    assert [(i["id"], i["kind"], i["session_id"]) for i in b["items"]] == [
        (lib["txt"], "upload", "s2"), (lib["png"], "upload", "s1")]
    assert b["items"][0]["thumb_url"] is None and b["items"][0]["url"].startswith("/u/")

    b = await get_lib(client, lib["tok"], tab="images")
    [img] = b["items"]
    assert img["id"] == lib["png"] and img["mime"] == "image/png" and img["thumb_url"] == img["url"]
    assert (await client.get(img["url"])).content == PNG  # the signed URL works as today
    assert (await client.get((await get_lib(client, lib["tok"]))["items"][0]["url"])).status_code == 200


async def test_library_default_tab_and_validation(client, lib):
    assert [i["id"] for i in (await get_lib(client, lib["tok"]))["items"]] == ["chart.html", "report.html"]
    for q in ({"tab": "nope"}, {"limit": "0"}, {"limit": "201"}, {"cursor": "-1"}, {"cursor": "x"}):
        r = await client.get("/library", headers=auth(lib["tok"]), params=q)
        assert r.status_code == 400, q


async def test_library_pagination(client, lib):
    b1 = await get_lib(client, lib["tok"], tab="files", limit=1)
    assert len(b1["items"]) == 1 and b1["next_cursor"]
    b2 = await get_lib(client, lib["tok"], tab="files", limit=1, cursor=b1["next_cursor"])
    assert len(b2["items"]) == 1 and b2["next_cursor"] is None
    assert b1["items"][0]["id"] != b2["items"][0]["id"]


async def test_library_is_profile_and_user_scoped(client, lib, pair_device):
    ids = {i["id"] for t in ("pages", "files", "images") for i in (await get_lib(client, lib["tok"], tab=t))["items"]}
    assert "theirs.html" not in ids and all("hers" not in i for i in ids)
    steph = await pair_device("steph", "fam")
    b = await get_lib(client, steph, tab="pages")
    assert [i["id"] for i in b["items"]] == ["theirs.html"]
    r = await client.put(f"/library/upload/{lib['png']}/pin", headers=auth(steph))
    assert r.status_code == 404  # another user's upload
    r = await client.put("/library/artifact/report.html/pin", headers=auth(steph))
    assert r.status_code == 404  # another profile's artifact


async def test_pin_unpin(client, lib):
    tok = lib["tok"]
    for _ in range(2):  # idempotent
        r = await client.put("/library/artifact/report.html/pin", headers=auth(tok))
        assert r.status_code == 204 and r.content == b""
    r = await client.put(f"/library/upload/{lib['png']}/pin", headers=auth(tok))
    assert r.status_code == 204
    b = await get_lib(client, tok, tab="pinned")
    assert [(i["kind"], i["id"]) for i in b["items"]] == [("upload", lib["png"]), ("artifact", "report.html")]
    assert all(i["pinned"] for i in b["items"])
    assert {i["id"]: i["pinned"] for i in (await get_lib(client, tok, tab="pages"))["items"]} == {
        "chart.html": False, "report.html": True}
    for _ in range(2):
        r = await client.delete("/library/artifact/report.html/pin", headers=auth(tok))
        assert r.status_code == 204
    assert [i["id"] for i in (await get_lib(client, tok, tab="pinned"))["items"]] == [lib["png"]]


@pytest.mark.parametrize("path", ["/library/artifact/missing.html/pin", "/library/upload/AAAAAAAAAAAAAAAAAAAAAAAA/pin",
                                  "/library/upload/bad/pin", "/library/thing/x/pin",
                                  "/library/artifact/notes.txt/pin"])
async def test_pin_unknown_is_404(client, lib, path):
    for method in ("PUT", "DELETE"):
        r = await client.request(method, path, headers=auth(lib["tok"]))
        assert r.status_code == 404 and r.json()["error"]["code"] == "library_item_not_found"


async def test_deleted_upload_drops_its_pin(client, lib, store):
    tok = lib["tok"]
    await client.put(f"/library/upload/{lib['png']}/pin", headers=auth(tok))
    assert (await client.delete(f"/uploads/{lib['png']}", headers=auth(tok))).status_code == 200
    assert (await get_lib(client, tok, tab="pinned"))["items"] == []
    assert store.library_pins(store.authenticate(tok)) == {}


async def test_artifact_session_id_comes_from_history(client, lib, fake, art_root):
    fake.history = [{"id": 1, "role": "assistant",
                     "content": f"Here it is\nMEDIA:{art_root / 'default' / 'chart.html'}"}]
    r = await client.get("/sessions/sess42/messages", headers=auth(lib["tok"]))
    assert r.status_code == 200
    items = {i["id"]: i["session_id"] for i in (await get_lib(client, lib["tok"], tab="pages"))["items"]}
    assert items == {"chart.html": "sess42", "report.html": None}


async def test_library_logs_no_titles_or_names(client, lib, caplog):
    caplog.set_level(logging.DEBUG)
    for t in ("pages", "files", "images", "pinned"):
        await get_lib(client, lib["tok"], tab=t)
    await client.put("/library/artifact/report.html/pin", headers=auth(lib["tok"]))
    text = "\n".join(r.getMessage() for r in caplog.records if r.name.startswith("hermes_mobile_bridge"))
    assert text  # the bridge did log (metadata)
    assert "Fake report" not in text and "report.html" not in text and "photo.png" not in text


async def test_library_disabled_dirs_are_empty(settings, store, hermes, push, pair_device):
    app2 = create_app(replace(settings, artifacts_dir=None, uploads_dir=None), store=store,
                      upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://b") as c2:
        u = store.get_or_create_user("alice")
        code = store.create_pair_code(u["id"], 600)
        tok = (await c2.post("/pair", json={"code": code, "device_name": "x"})).json()["token"]
        for t in ("pages", "files", "images", "pinned"):
            r = await c2.get("/library", headers=auth(tok), params={"tab": t})
            assert r.json() == {"items": [], "next_cursor": None}
