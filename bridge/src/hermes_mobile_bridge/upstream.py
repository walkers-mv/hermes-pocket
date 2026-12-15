"""Thin adapter over the Hermes 0.19 API server. The only module that knows Hermes paths.

R3 (profile isolation is confirmed, not assumed): Hermes silently ignores a
/p/<profile>/ prefix when gateway.multiplex_profiles is off and serves the
DEFAULT profile. Every call goes through `request` or `open_stream`, and both
check the profile Hermes says it served (X-Hermes-Profile, added by
patches/hermes-0.19.0-profile-confirm.patch) against the one in the path:

* a non-default-profile response that doesn't confirm its profile (header
  missing = unpatched Hermes, or a different profile) is replaced by a
  synthetic 502 `profile_unconfirmed`; the real body is never handed back;
* before anything that can change state (a non-GET request, or any stream) for
  a non-default profile, a GET /p/<profile>/health preflight must confirm the
  profile first; if it doesn't, the call is never sent (503 `profile_unconfirmed`);
* the default profile needs no header (an unpatched Hermes keeps working), but
  a header naming another profile is still refused.
"""

from __future__ import annotations

import logging
import re
from typing import Any, Optional
from urllib.parse import quote, unquote

import httpx

log = logging.getLogger("hermes_mobile_bridge.upstream")

PROFILE_HEADER = "X-Hermes-Profile"
PROFILE_UNCONFIRMED = "profile_unconfirmed"
_PROFILE_PREFIX_RE = re.compile(r"^/p/([^/]+)/")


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

    # ------------------------------------------------ R3: profile confirmation
    @staticmethod
    def requested_profile(path: str) -> Optional[str]:
        """The profile a /p/<profile>/… path addresses; None for unprefixed paths."""
        m = _PROFILE_PREFIX_RE.match(path)
        return unquote(m.group(1)) if m else None

    @staticmethod
    def _confirmed(profile: Optional[str], resp: httpx.Response) -> bool:
        if profile is None:
            return True  # /health, /v1/capabilities: not profile-scoped
        served = resp.headers.get(PROFILE_HEADER)
        if served is None:
            return profile == "default"  # unpatched Hermes: only the default is safe
        return served == profile

    @staticmethod
    def _unconfirmed(method: str, profile: str, served: Optional[str], *, sent: bool) -> httpx.Response:
        # 503: refused before the call left (nothing happened upstream).
        # 502: Hermes answered as the wrong profile (it may have acted).
        log.warning("profile unconfirmed method=%s profile=%s served=%s sent=%s",
                    method, profile, served if served is not None else "-", sent)
        why = ("Hermes does not confirm which profile it serves (apply the profile-confirm patch)"
               if served is None else
               "Hermes served a different profile (is gateway.multiplex_profiles on?)")
        return httpx.Response(502 if sent else 503,
                              json={"error": {"code": PROFILE_UNCONFIRMED, "message": why}})

    async def _preflight(self, profile: str) -> Optional[httpx.Response]:
        """None when Hermes confirms it serves `profile` right now, else the refusal.
        Transport errors propagate (callers already map them to upstream_unreachable)."""
        r = await self.client.get(self.path(profile, "/health"), headers=self._headers(), timeout=3.0)
        if r.status_code == 200 and self._confirmed(profile, r):
            return None
        return self._unconfirmed("PREFLIGHT", profile, r.headers.get(PROFILE_HEADER), sent=False)

    async def request(
        self, method: str, path: str, *, params: Any = None, json: Any = None,
        timeout: Optional[float] = None,
    ) -> httpx.Response:
        profile = self.requested_profile(path)
        if profile not in (None, "default") and method.upper() not in ("GET", "HEAD"):
            refused = await self._preflight(profile)
            if refused is not None:
                return refused
        extra = {} if timeout is None else {"timeout": httpx.Timeout(timeout, connect=5.0)}
        resp = await self.client.request(
            method, path, params=params, json=json, headers=self._headers(), **extra
        )
        if self._confirmed(profile, resp):
            return resp
        return self._unconfirmed(method, profile or "", resp.headers.get(PROFILE_HEADER), sent=True)

    @staticmethod
    def run_path(profile: str, run_id: Optional[str] = None, tail: str = "") -> str:
        # /v1/runs is mirrored under /p/<profile>/ like every native route.
        if run_id is None:
            return Upstream.path(profile, "/v1/runs")
        return Upstream.path(profile, f"/v1/runs/{quote(run_id, safe='')}{tail}")

    async def open_stream(self, path: str, json: Any = None, *, method: str = "POST") -> httpx.Response:
        """Open an SSE response without reading it. Caller must aclose().
        R3: preflight + response check as in `request`; a refusal comes back as
        an already-read JSON response (status != 200), which aclose() accepts."""
        profile = self.requested_profile(path)
        if profile not in (None, "default"):
            refused = await self._preflight(profile)
            if refused is not None:
                return refused
        req = self.client.build_request(
            method,
            path,
            json=json,
            headers={**self._headers(), "Accept": "text/event-stream"},
            # Hermes sends keepalive comments; a turn can run for minutes.
            timeout=httpx.Timeout(None, connect=5.0),
        )
        resp = await self.client.send(req, stream=True)
        if self._confirmed(profile, resp):
            return resp
        await resp.aclose()  # never read the wrong profile's stream
        return self._unconfirmed(method, profile or "", resp.headers.get(PROFILE_HEADER), sent=True)
