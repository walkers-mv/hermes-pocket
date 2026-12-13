"""WIKI1/WIKI2 notes and wiki: roots, tree, pages, tasks, done, search. Owns the
app's WikiStore (state.wiki); exports `wiki_health` for /health."""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import rules as rules_mod
from .. import wiki as wiki_mod
from ..db import Principal
from .common import Ctx, _err, log


def build(ctx: Ctx) -> APIRouter:
    state, settings, store = ctx.state, ctx.settings, ctx.store
    principal = ctx.principal
    router = APIRouter()

    # ------------------------------------------------------------ WIKI1 notes/wiki
    # Roots in place (plan Revision 2 + "Wave 1 wire details"). Logs carry the op,
    # the root id (config), the page id and the status: never titles, bodies, task
    # text, paths or file names. The query string isn't logged by the access log.
    wiki = wiki_mod.WikiStore(settings.wiki_roots, store, clock=lambda: state.clock())
    state.wiki = wiki

    def wiki_health(p: Principal) -> dict:
        if not wiki.enabled:
            return {"available": False, "reason": "disabled"}
        if not wiki.visible_roots(wiki_mod.Audience(p.profile)):
            return {"available": False, "reason": "no_roots"}
        return {"available": True, "reason": None}

    def wiki_aud(p: Principal) -> wiki_mod.Audience:
        if not wiki.enabled:
            raise HTTPException(503, {"code": "wiki_unavailable", "message": "the wiki is disabled on this bridge"})
        return wiki_mod.Audience(p.profile)

    def wiki_fail(op: str, exc: Exception, page_id: Optional[str] = None) -> JSONResponse:
        if isinstance(exc, wiki_mod.WikiError):
            body: dict[str, Any] = {"error": {"code": exc.code, "message": exc.message}}
            if isinstance(exc, wiki_mod.Stale):
                body["etag"] = exc.etag
            if isinstance(exc, wiki_mod.TaskMoved):
                body["page_id"] = exc.page_id
                page_id = exc.page_id
            log.info("wiki op=%s id=%s status=%s code=%s", op, page_id or "-", exc.status, exc.code)
            return JSONResponse(body, status_code=exc.status)
        # OSError text carries file names: log the class only.
        log.warning("wiki op=%s id=%s status=503 error=%s", op, page_id or "-", type(exc).__name__)
        return _err(503, "wiki_io_error", "the wiki files could not be read or written")

    def wiki_page(op: str, page: dict, status: int = 200) -> JSONResponse:
        log.info("wiki op=%s root=%s id=%s status=%s", op, page["root"], page["id"], status)
        return JSONResponse(page, status_code=status, headers={"ETag": f'"{page["etag"]}"',
                                                              "Cache-Control": "no-store"})

    async def wiki_body(request: Request) -> dict:
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, {"code": "invalid_request", "message": "body must be JSON"}) from None
        if not isinstance(body, dict):
            raise HTTPException(400, {"code": "invalid_request", "message": "body must be a JSON object"})
        return body

    def opt_str(body: dict, key: str) -> Optional[str]:
        v = body.get(key)
        if v is not None and not isinstance(v, str):
            raise HTTPException(400, {"code": "invalid_request", "message": f"{key} must be a string"})
        return v

    @router.get("/wiki/roots")
    async def wiki_roots(p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        items = wiki.roots(aud)
        cfg = {r.id: r for r in wiki.visible_roots(aud)}
        dirty = await asyncio.gather(*(wiki_mod.git_dirty(cfg[i["id"]].path) for i in items))
        for item, g in zip(items, dirty):
            if g is not None:
                item["git"] = g
        log.info("wiki op=roots n=%s", len(items))
        return {"items": items}

    @router.get("/wiki/tree")
    async def wiki_tree(root: Optional[str] = None, p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        if not root:
            return _err(400, "invalid_request", "root is required (GET /wiki/roots lists them)")
        try:
            tree = await asyncio.to_thread(wiki.tree, aud, root)
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("tree", exc)
        log.info("wiki op=tree root=%s count=%s conflicts=%s external=%s", tree["root"], tree["count"],
                 len(tree["sync_conflicts"]), len(tree["external"]))
        return JSONResponse(tree, headers={"Cache-Control": "no-store"})

    @router.get("/wiki/pages/{page_id}")
    async def wiki_get(page_id: str, p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        try:
            page = await asyncio.to_thread(wiki.get, aud, page_id)
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("get", exc, page_id)
        return wiki_page("get", page)

    @router.post("/wiki/pages")
    async def wiki_create(request: Request, p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        body = await wiki_body(request)
        try:
            page = await asyncio.to_thread(
                lambda: wiki.create(aud, title=body.get("title"), root_id=opt_str(body, "root"),
                                    parent_id=opt_str(body, "parent_id"), body=body.get("body", "")))
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("create", exc)
        return wiki_page("create", page, 201)

    @router.put("/wiki/pages/{page_id}")
    async def wiki_update(page_id: str, request: Request, p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        etag = rules_mod.parse_if_match(request.headers.get("if-match"))
        if etag is None:
            return _err(428, "precondition_required", 'send If-Match: "<etag>" from GET /wiki/pages/{id}')
        body = await wiki_body(request)
        try:
            page = await asyncio.to_thread(
                lambda: wiki.update(aud, page_id, body=body.get("body"), etag=etag, title=body.get("title")))
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("update", exc, page_id)
        return wiki_page("update", page)

    @router.post("/wiki/pages/{page_id}/move")
    async def wiki_move(page_id: str, request: Request, p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        body = await wiki_body(request)
        try:
            page = await asyncio.to_thread(
                lambda: wiki.move(aud, page_id, parent_id=opt_str(body, "parent_id"), index=body.get("index"),
                                  root_id=opt_str(body, "root")))
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("move", exc, page_id)
        return wiki_page("move", page)

    @router.delete("/wiki/pages/{page_id}", status_code=204)
    async def wiki_delete(page_id: str, p: Principal = Depends(principal)):
        aud = wiki_aud(p)
        try:
            await asyncio.to_thread(wiki.delete, aud, page_id)
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("delete", exc, page_id)
        log.info("wiki op=delete id=%s status=204", page_id)
        return Response(status_code=204)

    WIKI_Q_MAX = 200
    WIKI_DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")

    @router.get("/wiki/tasks")
    async def wiki_tasks(request: Request, p: Principal = Depends(principal)):
        """?from&to (YYYY-MM-DD, inclusive)&open=1&undated=1&root → {items, count, warnings}."""
        aud = wiki_aud(p)
        q = request.query_params
        frm, to = q.get("from") or None, q.get("to") or None
        for v in (frm, to):
            if v is not None and not WIKI_DATE_RE.match(v):
                return _err(400, "invalid_request", "from/to must be YYYY-MM-DD")
        try:
            out = await asyncio.to_thread(
                lambda: wiki.tasks(aud, root_id=q.get("root") or None, frm=frm, to=to,
                                   open_only=q.get("open") == "1", undated=q.get("undated") == "1"))
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("tasks", exc)
        log.info("wiki op=tasks n=%s warnings=%s", out["count"], out["warnings"])
        return JSONResponse(out, headers={"Cache-Control": "no-store"})

    # ------------------------------------------------------------ WIKI2 done + search
    @router.post("/wiki/tasks/{key}/done")
    async def wiki_task_done(key: str, request: Request, p: Principal = Depends(principal)):
        """{done: bool, page_id?} → flips that todo's checkbox, found BY KEY under the page
        lock. 409 task_moved {page_id} = the key no longer matches (open the page);
        403 read_only_root; 404 task_not_found. The key is never logged (a hash of the
        todo's words); the page id is."""
        aud = wiki_aud(p)
        body = await wiki_body(request)
        try:
            out = await asyncio.to_thread(
                lambda: wiki.set_done(aud, key, body.get("done"), page_id=opt_str(body, "page_id")))
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("done", exc)
        log.info("wiki op=done root=%s id=%s status=200 changed=%s", out["root"], out["page_id"],
                 out["changed"])
        return JSONResponse(out, headers={"Cache-Control": "no-store"})

    @router.get("/wiki/search")
    async def wiki_search(request: Request, p: Principal = Depends(principal)):
        """?q (>= 2 chars)&root&limit (default 50, max 200) → {items: [{id, root, title, path,
        snippet}], count, truncated}. q, titles, paths and snippets are never logged."""
        aud = wiki_aud(p)
        qp = request.query_params
        q = (qp.get("q") or "").strip()
        if len(q) < 2 or len(q) > WIKI_Q_MAX:
            return _err(400, "invalid_request", f"q must be 2..{WIKI_Q_MAX} characters")
        raw_limit = qp.get("limit")
        limit = wiki_mod.SEARCH_DEFAULT
        if raw_limit is not None:
            if not re.fullmatch(r"[0-9]{1,6}", raw_limit) or int(raw_limit) < 1:
                return _err(400, "invalid_request", f"limit must be 1..{wiki_mod.SEARCH_MAX}")
            limit = min(int(raw_limit), wiki_mod.SEARCH_MAX)
        t0 = time.monotonic()
        try:
            out = await asyncio.to_thread(lambda: wiki.search(aud, q, root_id=qp.get("root") or None, limit=limit))
        except (wiki_mod.WikiError, OSError) as exc:
            return wiki_fail("search", exc)
        log.info("wiki op=search n=%s returned=%s ms=%.1f", out["count"], len(out["items"]),
                 (time.monotonic() - t0) * 1000)
        return JSONResponse(out, headers={"Cache-Control": "no-store"})

    ctx.export(wiki_health)
    return router
