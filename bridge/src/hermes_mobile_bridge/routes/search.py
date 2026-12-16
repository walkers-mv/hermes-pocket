"""RD-B7 search: GET /search over the caller's artifacts, notes (wiki), skills and agent
docs, each through the function its own route uses, so visibility is the same:
artifacts = library.library_items (profile's pages) + preview text (RD-B9), notes =
WikiStore.search (the audience's roots), skills = commands.skills (Hermes /v1/skills,
cached briefly while the user types), agent = health.agent_docs (MEMORY/USER/SOUL of
the caller's profile). A failing source is skipped and named in `errors`.

The query, titles and snippets are never logged: counts and codes only.
"""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any, Optional

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from .. import wiki as wiki_mod
from ..db import Principal
from .common import Ctx, _err, log

Q_MIN, Q_MAX = 2, 200
LIMIT_DEFAULT, LIMIT_MAX = 20, 50
TYPES = ("artifact", "note", "skill", "agent")
SKILLS_TTL_S = 60.0
AGENT_TITLES = {"memory": "Memory", "user": "About you", "persona": "Persona"}


def build(ctx: Ctx) -> APIRouter:
    state = ctx.state
    principal, skills, agent_docs = ctx.principal, ctx.skills, ctx.agent_docs
    library_items, library_view = ctx.library_items, ctx.library_view
    router = APIRouter()
    skills_cache: dict[str, tuple[float, list]] = {}

    async def skill_list(p: Principal) -> Optional[list]:
        hit = skills_cache.get(p.profile)
        if hit is not None and time.monotonic() - hit[0] < SKILLS_TTL_S:
            return hit[1]
        got = await skills(p)
        data = got.get("data") if isinstance(got, dict) else None
        if not isinstance(data, list):
            return None
        skills_cache[p.profile] = (time.monotonic(), data)
        return data

    def artifact_hits(p: Principal, needle: str) -> list[tuple]:
        out = []
        for it in library_items(p, "pages"):
            title = it["title"] or ""
            in_title = needle in title.casefold()
            preview = ctx.artifacts.preview_text(it["_art"])
            if in_title or needle in preview.casefold():
                out.append((0 if in_title else 1, it["created_at"] or 0, "artifact", it, preview))
        return out

    def agent_hits(p: Principal, q: str, needle: str) -> list[tuple]:
        docs, _ = agent_docs(p)
        out = []
        for name, doc in docs.items():
            if not doc or needle not in doc["text"].casefold():
                continue
            out.append((1, doc["mtime"] or 0, "agent",
                        {"type": "agent", "id": name, "title": AGENT_TITLES.get(name, name),
                         "snippet": wiki_mod.snippet(doc["text"], q), "updated_at": doc["mtime"]}, None))
        return out

    @router.get("/search")
    async def search(request: Request, p: Principal = Depends(principal)):
        """?q (2..200)&types=artifact,note,skill,agent&limit (1..50, default 20) ->
        {items: [{type, id, title, snippet, updated_at, session_id?, root?, path?, url?,
        url_expires_at?}], truncated, errors}. Title hits first, then newest."""
        qp = request.query_params
        q = (qp.get("q") or "").strip()
        if not Q_MIN <= len(q) <= Q_MAX:
            return _err(400, "invalid_request", f"q must be {Q_MIN}..{Q_MAX} characters")
        raw_types = qp.get("types")
        types = TYPES if not raw_types else tuple(t.strip() for t in raw_types.split(",") if t.strip())
        if not types or any(t not in TYPES for t in types):
            return _err(400, "invalid_request", f"types must be a comma list of {', '.join(TYPES)}")
        raw_limit = qp.get("limit")
        if raw_limit is None:
            limit = LIMIT_DEFAULT
        elif re.fullmatch(r"[0-9]{1,3}", raw_limit) and 1 <= int(raw_limit) <= LIMIT_MAX:
            limit = int(raw_limit)
        else:
            return _err(400, "invalid_request", f"limit must be 1..{LIMIT_MAX}")
        needle = q.casefold()
        hits: list[tuple] = []  # (rank, updated_at, type, item, extra)
        errors: list[str] = []
        t0 = time.monotonic()

        if "artifact" in types and ctx.artifacts.enabled:
            hits += await asyncio.to_thread(artifact_hits, p, needle)
        if "note" in types:
            wiki = getattr(state, "wiki", None)
            if wiki is not None and wiki.enabled and wiki.visible_roots(wiki_mod.Audience(p.profile)):
                try:
                    got = await asyncio.to_thread(lambda: wiki.search(wiki_mod.Audience(p.profile), q,
                                                                      limit=LIMIT_MAX + 1, with_updated=True))
                    for n in got["items"]:
                        if n.get("folder"):
                            continue
                        rank = 0 if needle in n["title"].casefold() else 1
                        hits.append((rank, n.get("updated_at") or 0, "note", n, None))
                    if got["truncated"]:
                        errors.append("note_truncated")
                except (wiki_mod.WikiError, OSError) as exc:
                    log.warning("search source=note error=%s", type(exc).__name__)
                    errors.append("note_unavailable")
        if "skill" in types:
            data = await skill_list(p)
            if data is None:
                errors.append("skill_unavailable")
            for s in data or []:
                name, desc = s.get("name") or "", s.get("description") or ""
                in_name = needle in name.casefold()
                if in_name or needle in desc.casefold():
                    hits.append((0 if in_name else 1, 0, "skill", s, None))
        if "agent" in types:
            hits += await asyncio.to_thread(agent_hits, p, q, needle)

        hits.sort(key=lambda h: (h[0], -h[1], h[2]))
        items: list[dict[str, Any]] = []
        for _, _, kind, it, extra in hits[:limit]:
            if kind == "artifact":
                v = library_view(p, dict(it))
                items.append({"type": "artifact", "id": v["id"], "title": v["title"], "snippet": extra,
                              "updated_at": v["created_at"], "session_id": v["session_id"], "url": v["url"],
                              "url_expires_at": v["url_expires_at"]})
            elif kind == "note":
                items.append({"type": "note", "id": it["id"], "title": it["title"], "snippet": it["snippet"],
                              "updated_at": it.get("updated_at"), "root": it["root"], "path": it["path"]})
            elif kind == "skill":
                items.append({"type": "skill", "id": it["name"], "title": it["name"],
                              "snippet": (it.get("description") or "")[:wiki_mod.SNIPPET_MAX], "updated_at": None})
            else:
                items.append(it)
        log.info("search types=%s hits=%s returned=%s errors=%s ms=%.1f", ",".join(types), len(hits), len(items),
                 ",".join(errors) or "-", (time.monotonic() - t0) * 1000)
        return JSONResponse({"items": items, "truncated": len(hits) > limit, "errors": errors},
                            headers={"Cache-Control": "no-store"})

    return router
