"""W3b-B library: one list over the user's artifacts and uploads, with pins."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response

from .. import uploads as uploads_mod
from .. import wiki as wiki_mod
from ..artifacts import log_id
from ..db import Principal
from .common import Ctx, _err, log


def build(ctx: Ctx) -> APIRouter:
    state, store, artifacts = ctx.state, ctx.store, ctx.artifacts
    principal, upload_view = ctx.principal, ctx.upload_view
    router = APIRouter()

    # ------------------------------------------------------------ W3b-B library
    LIBRARY_TABS = ("pages", "files", "images", "pinned")
    LIBRARY_KINDS = ("artifact", "upload")
    LIBRARY_LIMIT_MAX = 200

    def library_items(p: Principal, tab: str) -> list[dict]:
        """Unsigned rows, newest first (pinned: most recently pinned first)."""
        pins = store.library_pins(p)
        items: list[dict] = []
        if tab in ("pages", "pinned"):
            sessions = store.artifact_sessions(p.profile)
            for a in artifacts.list_all(p.profile) if artifacts.enabled else []:
                items.append({"id": a.id, "kind": "artifact", "title": artifacts.title(a) or a.id,
                              "mime": "text/html", "size": a.size, "created_at": a.mtime,
                              "session_id": sessions.get(a.id), "_art": a})
        if tab in ("files", "images", "pinned") and state.uploads.enabled:
            for r in store.list_uploads(p):
                if tab == "images" and r["kind"] != "image":
                    continue
                if state.uploads.path_for(p.profile, p.user_name, r["upload_id"], r["name"]) is None:
                    continue  # file gone from disk
                items.append({"id": r["upload_id"], "kind": "upload", "title": r["name"], "mime": r["mime"],
                              "size": r["size"], "created_at": r["created_at"], "session_id": r["session_id"],
                              "_row": r})
        for it in items:
            it["pinned"] = (it["kind"], it["id"]) in pins
        if tab == "pinned":
            items = [it for it in items if it["pinned"]]
            items.sort(key=lambda it: (-pins[(it["kind"], it["id"])], it["kind"], it["id"]))
        else:
            items.sort(key=lambda it: (-(it["created_at"] or 0), it["kind"], it["id"]))
        return items

    def library_view(p: Principal, it: dict) -> dict:
        art, row = it.pop("_art", None), it.pop("_row", None)
        if art is not None:
            token, exp = artifacts.sign(p.device_id, art.id)
            it.update(url=f"/a/{token}/", url_expires_at=exp, thumb_url=None,
                      preview_text=artifacts.preview_text(art))  # RD-B9, page items only
        else:
            v = upload_view(p, row)
            it.update(url=v["url"], url_expires_at=v["url_expires_at"],
                      thumb_url=v["url"] if row["kind"] == "image" else None)
        return it

    @router.get("/library")
    async def library(request: Request, p: Principal = Depends(principal)):
        """?tab=pages|files|images|pinned&limit&cursor → {items, next_cursor}. pages =
        artifacts, files = uploads, images = image uploads (artifacts are HTML only)."""
        q = request.query_params
        tab = q.get("tab", "pages")
        if tab not in LIBRARY_TABS:
            return _err(400, "invalid_request", f"tab must be one of {', '.join(LIBRARY_TABS)}")
        try:
            limit = int(q.get("limit", "50"))
            offset = int(q.get("cursor") or "0")
        except ValueError:
            return _err(400, "invalid_request", "limit and cursor must be integers")
        if not 1 <= limit <= LIBRARY_LIMIT_MAX or offset < 0:
            return _err(400, "invalid_request", f"limit 1..{LIBRARY_LIMIT_MAX}, cursor >= 0")
        items = library_items(p, tab)
        page = [library_view(p, it) for it in items[offset:offset + limit]]
        nxt = str(offset + limit) if offset + limit < len(items) else None
        log.info("library tab=%s n=%s", tab, len(page))
        return {"items": page, "next_cursor": nxt}

    RECENT_LIMIT_MAX = 40

    @router.get("/library/recent")
    async def library_recent(request: Request, p: Principal = Depends(principal)):
        """RD-B8: ?limit (1..40, default 20) -> {items: [{type: artifact|note, id, title,
        preview, updated_at, session_id?, root?, path?, url?, url_expires_at?}]}, newest
        first. Artifacts as /library pages lists them (mtime), wiki pages from the tree
        scan (updated_at). Skills have no modification time the bridge can get: omitted."""
        raw = request.query_params.get("limit", "20")
        try:
            limit = int(raw)
        except ValueError:
            return _err(400, "invalid_request", "limit must be an integer")
        if not 1 <= limit <= RECENT_LIMIT_MAX:
            return _err(400, "invalid_request", f"limit must be 1..{RECENT_LIMIT_MAX}")
        arts = library_items(p, "pages")[:limit]
        notes: list[dict] = []
        wiki = getattr(state, "wiki", None)
        if wiki is not None and wiki.enabled:
            try:
                notes = await asyncio.to_thread(wiki.recent, wiki_mod.Audience(p.profile), limit)
            except (wiki_mod.WikiError, OSError) as exc:
                log.warning("library recent wiki_failed kind=%s", type(exc).__name__)
        merged = [("artifact", it["created_at"] or 0, it) for it in arts] + \
                 [("note", n["updated_at"] or 0, n) for n in notes]
        merged.sort(key=lambda x: (-x[1], x[0], x[2]["id"]))
        out = []
        for kind, _, it in merged[:limit]:
            if kind == "artifact":
                v = library_view(p, it)
                out.append({"type": "artifact", "id": v["id"], "title": v["title"], "preview": v["preview_text"],
                            "updated_at": v["created_at"], "session_id": v["session_id"], "url": v["url"],
                            "url_expires_at": v["url_expires_at"]})
            else:
                out.append({"type": "note", **it})
        log.info("library recent n=%s artifacts=%s notes=%s", len(out),
                 sum(1 for x in out if x["type"] == "artifact"), sum(1 for x in out if x["type"] == "note"))
        return {"items": out}

    def library_item_exists(p: Principal, kind: str, item_id: str) -> bool:
        if kind == "artifact":
            return artifacts.enabled and artifacts.get(p.profile, item_id) is not None
        if kind == "upload" and uploads_mod.UPLOAD_ID_RE.match(item_id):
            row = store.get_upload(p, item_id)
            return row is not None and state.uploads.path_for(p.profile, p.user_name, item_id,
                                                               row["name"]) is not None
        return False

    async def library_pin(p: Principal, kind: str, item_id: str, on: bool):
        if kind not in LIBRARY_KINDS:
            return _err(404, "library_item_not_found", "kind must be artifact or upload")
        if not library_item_exists(p, kind, item_id):
            return _err(404, "library_item_not_found", "no such library item")
        store.set_library_pin(p, kind, item_id, on)
        log.info("library pin kind=%s on=%s item=%s", kind, on, log_id(item_id))
        return Response(status_code=204)

    @router.put("/library/{kind}/{item_id}/pin", status_code=204)
    async def pin_library(kind: str, item_id: str, p: Principal = Depends(principal)):
        return await library_pin(p, kind, item_id, True)

    @router.delete("/library/{kind}/{item_id}/pin", status_code=204)
    async def unpin_library(kind: str, item_id: str, p: Principal = Depends(principal)):
        return await library_pin(p, kind, item_id, False)

    ctx.export(library_items, library_view)
    return router
