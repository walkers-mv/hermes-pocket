"""A4: snapshots of the bridge's HTTP surface, so a refactor can prove it changed nothing.

`route_table` is every route create_app() registers on the main app (sorted), and
`internal_routes` the same for app.state.internal_app (F1: /internal/* only); `overlap_order` is, for
each pair of routes whose paths can match the same request, which one comes first
(Starlette tries routes in order: that decides both the handler and a 405's Allow
header); `loggable_paths` is the access-log redaction of fixed sample paths.

Dump (from bridge/):  uv run python tests/route_snapshot.py <out_dir> <tag>
writes <out_dir>/routes-<tag>.json and <out_dir>/openapi-<tag>.json.
"""

from __future__ import annotations

import inspect
import json
import re
import sys
import tempfile
from pathlib import Path

from fastapi.routing import APIRoute, iter_route_contexts

# Paths the access log must redact (or pass through) exactly as before the split.
LOG_PATH_SAMPLES = [
    "/", "/health", "/pair", "/a", "/a/", "/a/tok123", "/a/tok123/", "/a/tok123/index.html",
    "/a/tok/sub/dir/secret-name.png", "/a/tok123/state", "/a/tok/sub/state", "/artifacts/", "/artifacts/art_1", "/artifacts/art_1/x",
    "/library", "/library/artifact/art_1/pin", "/library/upload/up_1/pin", "/library/artifact/",
    "/wiki/tasks", "/wiki/tasks/", "/wiki/tasks/abc123/done", "/wiki/pages/p1", "/wiki/search",
    "/c", "/c/", "/c/tok", "/c/tok/", "/u", "/u/", "/u/tok/my file.pdf", "/uploads/up_1",
    "/sessions/s1/messages", "/sessions/s1/runs/run_1/events", "/devices/push-token",
    "/kanban/tasks/t1", "/ab", "/cx", "/ux", "/artifactsx", "/kit/v1/kit.css",
]


def _default(v):
    v = getattr(v, "value", v)  # fastapi DefaultPlaceholder
    return getattr(v, "__name__", repr(v))


def route_key(r) -> str:
    return f"{','.join(sorted(getattr(r, 'methods', None) or []))} {r.path}"


def flat_routes(app) -> list:
    """app.routes with included routers expanded, in matching order (FastAPI >= 0.16x
    keeps an included router as one lazy `_IncludedRouter` entry in app.routes)."""
    return list(iter_route_contexts(app.routes))


def route_table(app) -> list[dict]:
    rows = []
    for r in flat_routes(app):
        o = r.original_route
        row = {"type": type(o).__name__, "path": r.path, "name": r.name,
               "methods": sorted(r.methods or [])}
        if isinstance(o, APIRoute):
            row.update(
                status_code=r.status_code,
                response_class=_default(r.response_class),
                response_model=repr(r.response_model),
                dependencies=len(r.dependencies),
                dependant_dependencies=len(r.dependant.dependencies),
                dependency_calls=sorted(d.call.__name__ for d in r.dependant.dependencies),
                query_params=sorted(p.name for p in r.dependant.query_params),
                path_params=sorted(p.name for p in r.dependant.path_params),
                header_params=sorted(p.name for p in r.dependant.header_params),
                body_params=sorted(p.name for p in r.dependant.body_params),
                params=list(inspect.signature(r.endpoint).parameters),
                include_in_schema=r.include_in_schema,
                unique_id=r.unique_id,
                tags=list(r.tags),
                responses=repr(r.responses),
                callbacks=repr(r.callbacks),
                deprecated=r.deprecated,
                strict_content_type=_default(r.strict_content_type),
                max_body_size=r.max_body_size,
                dependency_overrides_provider=type(r.dependency_overrides_provider).__name__,
                endpoint=r.endpoint.__name__,
            )
        rows.append(row)
    return sorted(rows, key=lambda x: (x["path"], x["methods"], x["name"] or ""))


def _sample(path: str) -> str:
    return re.sub(r"\{[^}]+\}", "x0", path)


def overlap_order(app) -> list[list[str]]:
    """[first, second] for every pair of routes that can match one request path."""
    routes = flat_routes(app)
    out = []
    for i, a in enumerate(routes):
        for b in routes[i + 1:]:
            if b.path_regex.match(_sample(a.path)) or a.path_regex.match(_sample(b.path)):
                out.append([route_key(a), route_key(b)])
    return sorted(out)


def app_shape(app) -> dict:
    return {
        "middleware": [m.cls.__name__ for m in app.user_middleware],
        "exception_handlers": sorted(getattr(k, "__name__", str(k)) for k in app.exception_handlers),
        "state": sorted(vars(app.state.bridge)),
        "title": app.title, "version": app.version,
        "lifespan": app.router.lifespan_context is not None,
    }


def loggable_paths() -> dict:
    from hermes_mobile_bridge.app import _loggable_path
    return {p: _loggable_path(p) for p in LOG_PATH_SAMPLES}


def build_app(tmp: Path):
    import httpx
    from hermes_mobile_bridge.app import create_app
    from hermes_mobile_bridge.config import Settings
    from hermes_mobile_bridge.db import Store

    settings = Settings(hermes_api_url="http://hermes.test", hermes_api_key="snapshot-key-0123456789",
                        db_path=str(tmp / "bridge.db"), multiplex_profiles=True)
    store = Store(settings.db_path)
    app = create_app(settings, store=store,
                     upstream_transport=httpx.MockTransport(lambda req: httpx.Response(503)))
    return app, store


def snapshot(app) -> dict:
    internal = app.state.internal_app  # F1: /internal/* (the loopback listener's app)
    return {"routes": route_table(app), "overlap_order": overlap_order(app), "app": app_shape(app),
            "internal_routes": route_table(internal), "internal_app": app_shape(internal),
            "loggable_paths": loggable_paths()}


def openapi_bytes(app) -> bytes:
    return json.dumps(app.openapi(), indent=1).encode()


if __name__ == "__main__":
    out, tag = Path(sys.argv[1]), sys.argv[2]
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as d:
        app, store = build_app(Path(d))
        (out / f"routes-{tag}.json").write_text(json.dumps(snapshot(app), indent=1) + "\n")
        (out / f"openapi-{tag}.json").write_bytes(openapi_bytes(app) + b"\n")
        store.close()
    print(f"wrote {out}/routes-{tag}.json, {out}/openapi-{tag}.json")
