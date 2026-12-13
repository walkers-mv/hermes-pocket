"""A4: pin the bridge's HTTP surface (route table, overlap order, app shape) and the
access-log path redaction, so a refactor or a merge that changes them fails here.

An intended route change: regenerate the fixture and review the diff,
  uv run python tests/route_snapshot.py <dir> new
  python3 -c "import json; d = json.load(open('<dir>/routes-new.json')); \
    json.dump({k: d[k] for k in ('routes', 'overlap_order', 'app', 'internal_routes', 'internal_app')}, \
    open('tests/fixtures/route_table.json', 'w'), indent=1)"
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest

from route_snapshot import LOG_PATH_SAMPLES, app_shape, loggable_paths, overlap_order, route_table

FIXTURES = Path(__file__).parent / "fixtures"


def _pinned(name: str):
    return json.loads((FIXTURES / name).read_text())


def test_route_table_is_pinned(app):
    assert route_table(app) == _pinned("route_table.json")["routes"]


def test_overlapping_routes_keep_their_order(app):
    # Starlette tries routes in order: for paths that can match the same request this
    # decides the handler, and a 405's Allow header.
    assert overlap_order(app) == _pinned("route_table.json")["overlap_order"]


def test_app_shape_is_pinned(app):
    # Middleware, exception handlers, app.state.bridge fields, title/version, lifespan.
    assert app_shape(app) == _pinned("route_table.json")["app"]


def test_internal_routes_are_pinned_and_only_internal(app):
    # F1: /internal/* exists only on the internal app, and that app has nothing else.
    internal = app.state.internal_app
    assert route_table(internal) == _pinned("route_table.json")["internal_routes"]
    assert app_shape(internal) == _pinned("route_table.json")["internal_app"]
    assert all(r["path"].startswith("/internal/") for r in route_table(internal))
    assert not any(r["path"].startswith("/internal") for r in route_table(app))
    # F6: no docs routes unless HERMES_MOBILE_API_DOCS=1.
    assert not any(r["path"] in ("/docs", "/redoc", "/openapi.json") for r in route_table(app))


def test_devices_me_comes_before_devices_by_id(app):
    order = overlap_order(app)
    assert ["DELETE /devices/me", "DELETE /devices/{device_id}"] in order


def test_loggable_path_redaction_is_pinned():
    pinned = _pinned("loggable_paths.json")
    assert list(pinned) == LOG_PATH_SAMPLES
    assert loggable_paths() == pinned


@pytest.mark.anyio
@pytest.mark.parametrize("path", ["/a/tok123/index.html", "/u/tok/my file.pdf", "/c/tok/",
                                  "/library/artifact/art_1/pin", "/wiki/tasks/abc123/done",
                                  "/artifacts/art_1", "/sessions/s1/messages"])
async def test_access_log_line_uses_the_redacted_path(client, caplog, path):
    caplog.set_level(logging.INFO, logger="hermes_mobile_bridge")
    await client.get(path)
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("http method=GET ")]
    assert len(lines) == 1, lines
    assert lines[0].startswith(f"http method=GET path={_pinned('loggable_paths.json')[path]} status=")
    for secret in ("tok123", "index.html", "my file", "art_1", "abc123", "/c/tok/"):
        assert secret not in lines[0]
