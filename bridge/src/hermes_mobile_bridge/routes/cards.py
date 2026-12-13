"""Artifacts, cards and uploads: GET /artifacts/{id}, the public kit and favicon, the
signed-URL pages and files (/c/ cards, /a/ artifacts, /u/ uploads), and W2-B uploads
into a chat. Exports `upload_view` for the library."""

from __future__ import annotations

import hashlib
import json

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response

from .. import uploads as uploads_mod
from ..artifacts import (ARTIFACT_HEADERS, CONTENT_TYPES, KIT_DIR, KIT_FILES, KIT_VERSION, SECURITY_HEADERS,
                         STATE_BODY_MAX, STATE_KEY_RE, STATE_MAX_KEYS, STATE_TOTAL_MAX, STATE_VALUE_MAX, log_id,
                         state_json)
from ..cards.render import page as render_card
from ..db import Principal
from ..uploads import UploadError
from .common import Ctx, _err, log

MULTIPART_SLACK = 64 * 1024  # boundaries and part headers on top of the file


def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    """RFC 9110 If-None-Match: weak comparison, list of tags or `*`."""
    if not if_none_match:
        return False
    for tag in if_none_match.split(","):
        tag = tag.strip()
        if tag == "*" or tag.removeprefix("W/") == etag:
            return True
    return False


def build(ctx: Ctx) -> APIRouter:
    state, settings, store, artifacts = ctx.state, ctx.settings, ctx.store, ctx.artifacts
    principal, profile_guard, valid_session_id = ctx.principal, ctx.profile_guard, ctx.valid_session_id
    session_guard, read_capped, fetch_session = ctx.session_guard, ctx.read_capped, ctx.fetch_session
    router = APIRouter()

    # ------------------------------------------------------------ artifacts
    @router.get("/artifacts/{artifact_id}")
    async def artifact_info(artifact_id: str, p: Principal = Depends(principal)):
        art = artifacts.get(p.profile, artifact_id)
        if art is None:
            return _err(404, "artifact_not_found", "no such artifact")
        token, exp = artifacts.sign(p.device_id, art.id)
        log.info("artifact open artifact=%s device=%s", log_id(art.id), p.device_id)
        return {**art.public(), "url": f"/a/{token}/", "url_expires_at": exp}

    @router.get("/favicon.ico")
    async def favicon():
        # Card and artifact WebViews ask the origin for /favicon.ico on every page
        # (20x 404 per session). New pages declare an empty icon inline; this
        # answers for older agent-written artifacts. Public, no content.
        return Response(status_code=204, headers={"Cache-Control": "public, max-age=604800"})

    @router.get(f"/kit/{KIT_VERSION}/{{name}}")
    async def kit_file(name: str, request: Request):
        # Public on purpose: shared styling, no user data, needed before any auth
        # could be attached by a WebView. Fixed allowlist, so no path handling.
        # Revalidate on every use (no-cache + content ETag): a restarted bridge
        # with a new kit must never be shadowed by a WebView's cached copy.
        if name not in KIT_FILES:
            return _err(404, "not_found", "no such kit file")
        path = KIT_DIR / name
        body = path.read_bytes()
        etag = '"' + hashlib.sha256(body).hexdigest()[:32] + '"'
        headers = {**SECURITY_HEADERS, "Cache-Control": "no-cache", "ETag": etag}
        if _etag_matches(request.headers.get("if-none-match"), etag):
            return Response(status_code=304, headers=headers)
        return Response(body, media_type=CONTENT_TYPES[path.suffix.lower()], headers=headers)

    @router.get("/c/{token}")
    async def card_root_redirect(token: str):
        return RedirectResponse(f"/c/{token}/", status_code=308)

    @router.get("/c/{token}/")
    async def card_page(token: str):
        # The app's generic card WebView loads this. Signed like artifact URLs: the
        # device must still be paired, and the card must be in that device's profile.
        claims = artifacts.verify(token)
        p = store.active_device(claims[0]) if claims else None
        if claims is None or p is None or not claims[1].startswith("card:"):
            return _err(403, "card_url_invalid", "card link expired or revoked")
        profile_guard(p)
        raw = store.get_card(p.profile, claims[1][len("card:"):])
        if raw is None:
            return _err(404, "card_not_found", "no such card")
        return HTMLResponse(render_card(json.loads(raw)), headers=SECURITY_HEADERS)

    @router.get("/a/{token}")
    async def artifact_root_redirect(token: str):
        # Relative asset links in a directory artifact need the trailing slash.
        return RedirectResponse(f"/a/{token}/", status_code=308)

    # ------------------------------------------------------------ artifact state (SEAM)
    # docs/design/artifact-actions-and-state.md §2. Authorized by the artifact's own
    # signed token (a WebView page can't send a device header); the profile comes from
    # the token's device, never the body. Registered before the file catch-all, which
    # would never serve "state" anyway (no allowlisted extension). Logs carry the
    # artifact's hash, key count, bytes and status: never key names or values.
    def state_owner(token: str):
        claims = artifacts.verify(token)
        p = store.active_device(claims[0]) if claims else None
        if claims is None or p is None or claims[1].startswith("card:"):
            return None, None, _err(403, "artifact_url_invalid", "artifact link expired or revoked; reopen it")
        profile_guard(p)
        if artifacts.get(p.profile, claims[1]) is None:
            return None, None, _err(404, "artifact_not_found", "no such artifact")
        return p, claims[1], None

    @router.get("/a/{token}/state")
    async def artifact_state_get(token: str):
        p, aid, refused = state_owner(token)
        if refused is not None:
            log.info("artifact state get status=%s", refused.status_code)
            return refused
        values, updated_at = store.artifact_state(p.profile, aid)
        log.info("artifact state get artifact=%s keys=%s bytes=%s status=200", log_id(aid), len(values),
                 sum(len(k.encode()) + len(v.encode()) for k, v in values.items()))
        return JSONResponse({"values": {k: json.loads(v) for k, v in values.items()}, "updated_at": updated_at},
                            headers=SECURITY_HEADERS)

    @router.post("/a/{token}/state")
    async def artifact_state_set(token: str, request: Request):
        p, aid, refused = state_owner(token)
        if refused is not None:
            log.info("artifact state set status=%s", refused.status_code)
            return refused
        too_large = _err(413, "state_too_large",
                         f"state is limited to {STATE_VALUE_MAX} bytes per value, {STATE_MAX_KEYS} keys "
                         f"and {STATE_TOTAL_MAX} bytes per artifact")

        def done(resp, status: int, nbytes: int = 0):
            log.info("artifact state set artifact=%s keys=%s bytes=%s status=%s", log_id(aid),
                     len(store.artifact_state(p.profile, aid)[0]), nbytes, status)
            return resp

        raw = await read_capped(request, STATE_BODY_MAX)
        if raw is None:
            return done(too_large, 413)
        try:
            body = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            body = None
        if not isinstance(body, dict) or set(body) != {"key", "value"} or not isinstance(body["key"], str) \
                or not STATE_KEY_RE.match(body["key"]):
            return done(_err(400, "invalid_request",
                             'send {"key": "<[A-Za-z0-9_.-]{1,64}>", "value": <json, null deletes>}'), 400)
        key, value = body["key"], body["value"]
        if value is None:
            store.set_artifact_state(p.profile, aid, key, None, max_keys=STATE_MAX_KEYS, max_total=STATE_TOTAL_MAX)
            return done(JSONResponse({"ok": True}, headers=SECURITY_HEADERS), 200)
        try:
            text = state_json(value)
        except ValueError:  # NaN/Infinity can't round-trip as JSON
            return done(_err(400, "invalid_request", "value must be plain JSON"), 400)
        nbytes = len(text.encode())
        if nbytes > STATE_VALUE_MAX or not store.set_artifact_state(
                p.profile, aid, key, text, max_keys=STATE_MAX_KEYS, max_total=STATE_TOTAL_MAX):
            return done(too_large, 413, nbytes)
        return done(JSONResponse({"ok": True}, headers=SECURITY_HEADERS), 200, nbytes)

    @router.get("/a/{token}/{subpath:path}")
    async def artifact_file(token: str, subpath: str):
        # Authorized by the signed URL, not a header: a WebView can't add
        # Authorization to the sub-resources an HTML page loads.
        claims = artifacts.verify(token)
        p = store.active_device(claims[0]) if claims else None
        if claims is None or p is None:
            return _err(403, "artifact_url_invalid", "artifact link expired or revoked; reopen it")
        profile_guard(p)
        path = artifacts.resolve_file(p.profile, claims[1], subpath)
        if path is None:
            return _err(404, "artifact_not_found", "no such artifact file")
        return FileResponse(path, media_type=CONTENT_TYPES[path.suffix.lower()],
                            headers=ARTIFACT_HEADERS)

    # ------------------------------------------------------------ uploads (W2-B)
    def upload_view(p: Principal, row) -> dict:
        token, exp = artifacts.sign(p.device_id, row["upload_id"], scope="u")
        return {"upload_id": row["upload_id"], "kind": row["kind"], "size": row["size"], "name": row["name"],
                "mime": row["mime"], "url": f"/u/{token}/{row['name']}", "url_expires_at": exp}

    @router.post("/sessions/{session_id}/uploads", status_code=201)
    async def upload(session_id: str, request: Request, p: Principal = Depends(principal)):
        """One multipart part named `file` (≤ upload_max_bytes; any type, sniffed into
        image|pdf|archive|text|file by uploads.classify). Stored at <dir>/<profile>/<user>/<upload_id>/<sanitized name>."""
        valid_session_id(session_id)
        if not state.uploads.enabled:
            return _err(503, "uploads_unavailable", "uploads are disabled on this bridge")
        if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
            return _err(400, "invalid_request", "send multipart/form-data with one part named file")
        limit = settings.upload_max_bytes
        too_big = _err(413, "upload_too_large", f"uploads are limited to {limit} bytes")
        try:
            declared = int(request.headers.get("content-length") or 0)
        except ValueError:
            declared = 0
        if declared > limit + MULTIPART_SLACK:
            log.info("upload rejected session=%s reason=too_large", session_id)
            return too_big
        if (refused := session_guard(p, session_id, busy=False)) is not None:
            return refused
        if await fetch_session(p, session_id) is None:
            return _err(404, "session_not_found", "no such session")  # unknown or another profile's
        raw = await read_capped(request, limit + MULTIPART_SLACK)
        if raw is None:
            log.info("upload rejected session=%s reason=too_large", session_id)
            return too_big
        request._body = raw  # Starlette's form parser reads the cached body
        try:
            form = await request.form(max_files=2, max_fields=1)
        except Exception:  # noqa: BLE001 - malformed multipart, too many parts
            return _err(400, "invalid_request", "malformed multipart body")
        try:
            items = form.multi_items()
            part = items[0][1] if len(items) == 1 and items[0][0] == "file" else None
            if part is None or isinstance(part, str):
                return _err(400, "invalid_request", "exactly one part, named file, holding a file")
            data = await part.read(limit + 1)
            if len(data) > limit:
                log.info("upload rejected session=%s reason=too_large", session_id)
                return too_big
            if not data:
                return _err(400, "empty_upload", "the file is empty")
            try:
                mime, kind = uploads_mod.classify(part.content_type, data)
                name = uploads_mod.sanitize_name(part.filename, mime)
                saved = state.uploads.save(p.profile, p.user_name, name, data)
            except UploadError as exc:
                log.info("upload rejected session=%s reason=%s", session_id, exc.code)
                return _err(exc.status, exc.code, exc.message)
        finally:
            await form.close()
        store.add_upload(p, upload_id=saved.upload_id, session_id=session_id, name=saved.name, mime=mime,
                         kind=kind, size=len(data))
        log.info("upload created session=%s upload=%s kind=%s size=%s", session_id, saved.upload_id, kind,
                 len(data))
        return JSONResponse(upload_view(p, store.get_upload(p, saved.upload_id)), status_code=201)

    def own_upload(p: Principal, upload_id: str):
        row = store.get_upload(p, upload_id) if uploads_mod.UPLOAD_ID_RE.match(upload_id) else None
        if row is None or state.uploads.path_for(p.profile, p.user_name, upload_id, row["name"]) is None:
            raise HTTPException(404, {"code": "upload_not_found", "message": "no such upload"})
        return row

    @router.get("/uploads/{upload_id}")
    async def upload_info(upload_id: str, p: Principal = Depends(principal)):
        return upload_view(p, own_upload(p, upload_id))

    @router.delete("/uploads/{upload_id}")
    async def delete_upload(upload_id: str, p: Principal = Depends(principal)):
        row = store.get_upload(p, upload_id) if uploads_mod.UPLOAD_ID_RE.match(upload_id) else None
        if row is None:
            return _err(404, "upload_not_found", "no such upload")
        state.uploads.delete(p.profile, p.user_name, upload_id)
        store.delete_upload(p, upload_id)
        log.info("upload deleted upload=%s", upload_id)
        return {"deleted": True, "upload_id": upload_id}

    @router.get("/u/{token}/{name}")
    async def upload_file(token: str, name: str):
        """The bytes, authorized by the signed URL (an <Image> can't send a header)."""
        claims = artifacts.verify(token, scope="u")
        p = store.active_device(claims[0]) if claims else None
        if claims is None or p is None:
            return _err(403, "upload_url_invalid", "upload link expired or revoked; ask for a new one")
        profile_guard(p)
        row = store.get_upload(p, claims[1])
        path = state.uploads.path_for(p.profile, p.user_name, claims[1], row["name"]) if row else None
        if row is None or path is None or name != row["name"]:
            return _err(404, "upload_not_found", "no such upload")
        # INVARIANT (ANYFILE): no upload is ever served as a type that can execute script
        # on the bridge origin, so uploaded HTML/JS/XML/SVG is inert. The served type comes from
        # the KIND, never from the declared mime (which stays as metadata):
        #   image   -> its SNIFFED raster type (row mime; never SVG), inline
        #   pdf     -> application/pdf, inline (the system viewer opens it; sniffed %PDF-)
        #   text    -> text/plain; charset=utf-8, inline (a declared text/html is stored
        #              as text/html but served as plain text: it cannot execute)
        #   archive, file (and anything else) -> application/octet-stream, attachment
        # nosniff + the sandbox CSP (default-src 'none'; sandbox) on every response.
        kind = row["kind"]
        if kind == "image" and row["mime"] in uploads_mod.TYPES and row["mime"].startswith("image/"):
            media, disposition = row["mime"], "inline"
        elif kind == "pdf":
            media, disposition = "application/pdf", "inline"
        elif kind == "text":
            media, disposition = "text/plain; charset=utf-8", "inline"
        else:
            media, disposition = uploads_mod.OCTET, f'attachment; filename="{row["name"]}"'
        headers = {**SECURITY_HEADERS, "Content-Security-Policy": "default-src 'none'; sandbox",
                   "Content-Disposition": disposition}
        return FileResponse(path, media_type=media, headers=headers)


    ctx.export(upload_view)
    return router
