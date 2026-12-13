"""Thin adapter over the Hermes 0.19 API server. The only module that knows Hermes paths."""

from __future__ import annotations

from typing import Any, Optional
from urllib.parse import quote

import httpx


class Upstream:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        timeout_s: float = 30.0,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ):
        self._key = api_key
        self.client = httpx.AsyncClient(
            base_url=base_url,
            transport=transport,
            timeout=httpx.Timeout(timeout_s, connect=5.0),
        )

    async def aclose(self) -> None:
        await self.client.aclose()

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._key}"} if self._key else {}

    @staticmethod
    def path(profile: str, suffix: str) -> str:
        # Every native route is mirrored under /p/<profile>/… (api_server.py
        # connect()). We always send the prefix, including for "default", so
        # that isolation never depends on which code path built the URL.
        return f"/p/{quote(profile, safe='')}{suffix}"

    @staticmethod
    def session_path(profile: str, session_id: str, tail: str = "") -> str:
        return Upstream.path(profile, f"/api/sessions/{quote(session_id, safe='')}{tail}")

    async def health(self) -> httpx.Response:
        return await self.client.get("/health", headers=self._headers(), timeout=3.0)

    async def request(
        self, method: str, path: str, *, params: Any = None, json: Any = None,
        timeout: Optional[float] = None,
    ) -> httpx.Response:
        extra = {} if timeout is None else {"timeout": httpx.Timeout(timeout, connect=5.0)}
        return await self.client.request(
            method, path, params=params, json=json, headers=self._headers(), **extra
        )

    @staticmethod
    def run_path(profile: str, run_id: Optional[str] = None, tail: str = "") -> str:
        # /v1/runs is mirrored under /p/<profile>/ like every native route.
        if run_id is None:
            return Upstream.path(profile, "/v1/runs")
        return Upstream.path(profile, f"/v1/runs/{quote(run_id, safe='')}{tail}")

    async def open_stream(self, path: str, json: Any = None, *, method: str = "POST") -> httpx.Response:
        """Open an SSE response without reading it. Caller must aclose()."""
        req = self.client.build_request(
            method,
            path,
            json=json,
            headers={**self._headers(), "Accept": "text/event-stream"},
            # Hermes sends keepalive comments; a turn can run for minutes.
            timeout=httpx.Timeout(None, connect=5.0),
        )
        return await self.client.send(req, stream=True)
