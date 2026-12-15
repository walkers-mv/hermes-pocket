"""Notifications: store the content, push only an ID.

THE PAYLOAD RULE (PRD P1, content-free push): a push carries `event_id` and
`kind`, and nothing else. No title, no body, no session/run/artifact id, no tool
name. Google/Apple only ever see an opaque random ID. The app wakes on the ping,
fetches `GET /notifications/{event_id}` over Tailscale, and only then renders
the notification. `tests/test_notify.py::test_privacy_*` enforces this.

`PushSender.send(event_id, kind, user)` is the only interface a sender gets, so
a sender has no way to leak content: it is never handed any.

Senders:
- LogSender (default): writes one metadata line, sends nothing.
- UnifiedPushSender (D5): when HERMES_MOBILE_PUSH_ORIGINS is set. POSTs the
  body `{"event_id":…,"kind":…}` to each device's UnifiedPush endpoint (a
  self-hosted ntfy topic URL). Endpoints must sit on an allowlisted origin, so
  the bridge can't be pointed at arbitrary URLs (SSRF).
- FcmSender: kept, but DISABLED by D5 (make_sender never picks it). FCM HTTP
  v1, data-only, high priority. Needs `google-auth` (not a dependency).
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import re
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Iterable, Optional, Protocol
from urllib.parse import urlsplit

import httpx

from .db import Store

log = logging.getLogger("hermes_mobile_bridge.notify")

KINDS = ("approval", "alert", "brief", "run_finished", "job_failed")
PLATFORMS = ("fcm", "apns", "unifiedpush")
# What `data` may hold: references the app needs to deep-link, never content.
DATA_KEYS = ("session_id", "artifact_id", "run_id", "job_id", "task_id")
DATA_VALUE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
EVENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
TITLE_MAX = 200
BODY_MAX = 4000

FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"

ENDPOINT_MAX = 1000  # UnifiedPush spec maximum
# ntfy's UnifiedPush topic: "/up" + random alnum (12 today; 8-64 so a length
# change upstream doesn't lock us out). Anything else on the ntfy origin (its
# /v1/... account and admin API, the web app) is refused: an allowlisted
# origin must not become a way to POST to arbitrary paths on it.
UP_PATH_RE = re.compile(r"^/up[A-Za-z0-9]{8,64}$")
UP_QUERIES = ("", "up=1")
# RFC 8291 subscriber keys: P-256 uncompressed point (65 bytes) and 16-byte auth secret.
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+={0,2}$")
UP_TIMEOUT_S = 5.0
# Plain http is allowed only to hosts that never leave the box or the tailnet.
_LOCAL_NETS = (ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128"),
               ipaddress.ip_network("100.64.0.0/10"),          # Tailscale IPv4 (CGNAT range)
               ipaddress.ip_network("fd7a:115c:a1e0::/48"))    # Tailscale IPv6


@dataclass(frozen=True)
class NotifyUser:
    """Who a push is for. Identity only, no content."""
    id: int
    name: str


def validate(kind: Any, title: Any, body: Any, data: Any) -> Optional[str]:
    """None if acceptable, else an error message (never echoing the values)."""
    if kind not in KINDS:
        return f"kind must be one of {', '.join(KINDS)}"
    if not isinstance(title, str) or not title.strip() or len(title) > TITLE_MAX:
        return f"title must be a non-empty string of at most {TITLE_MAX} chars"
    if not isinstance(body, str) or len(body) > BODY_MAX:
        return f"body must be a string of at most {BODY_MAX} chars"
    if not isinstance(data, dict):
        return "data must be an object"
    for k, v in data.items():
        if k not in DATA_KEYS:
            return f"data may only contain {', '.join(DATA_KEYS)}"
        if not isinstance(v, str) or not DATA_VALUE_RE.match(v):
            return f"data.{k} must be an id-like string"
    return None


def approval_state(row, now: float) -> str:
    """pending | resolved | expired, for an `approval` notification."""
    if row["resolved_at"] is not None:
        return "resolved"
    exp = row["expires_at"]
    return "expired" if exp is not None and now >= exp else "pending"


def public(row, now: Optional[float] = None) -> dict:
    """The app-facing shape of a stored notification (no user_id/profile).

    `approval` notifications also carry `expires_at` and `state`
    (pending|resolved|expired), computed at read time.
    """
    out = {"event_id": row["event_id"], "kind": row["kind"], "title": row["title"],
           "body": row["body"], "data": json.loads(row["data"]), "created_at": row["created_at"],
           "read_at": row["read_at"], "dismissed_at": row["dismissed_at"]}
    if row["kind"] == "approval":
        out["expires_at"] = row["expires_at"]
        out["state"] = approval_state(row, time.time() if now is None else now)
    return out


# -------------------------------------------------------- push endpoints
@dataclass(frozen=True)
class Origin:
    scheme: str
    host: str
    port: int

    def __str__(self) -> str:
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{self.scheme}://{host}:{self.port}"


def _local_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any(ip in net for net in _LOCAL_NETS)


def _split(url: str, *, origin_only: bool):
    """(Origin, path) or an error code. Strict: anything odd is refused, never repaired."""
    if not isinstance(url, str) or not url or len(url) > ENDPOINT_MAX:
        return "bad_length"
    if not url.isascii() or not url.isprintable() or any(c.isspace() for c in url) or "\\" in url:
        return "bad_characters"
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return "unparseable"
    scheme, host = parts.scheme.lower(), parts.hostname
    if scheme not in ("https", "http"):
        return "bad_scheme"
    if not host or "@" in parts.netloc or parts.username is not None or parts.password is not None:
        return "bad_authority"  # no userinfo, ever: it hides the real host from a reader
    if parts.fragment or "#" in url:
        return "fragment"
    if scheme == "http" and not _local_host(host):
        return "http_to_public_host"
    if origin_only:
        if parts.path not in ("", "/") or parts.query:
            return "not_an_origin"
    elif not UP_PATH_RE.match(parts.path):
        return "not_an_up_topic"
    elif parts.query not in UP_QUERIES or ("?" in url and not parts.query):
        return "bad_query"
    origin = Origin(scheme, host, port if port is not None else (443 if scheme == "https" else 80))
    # Cross-check with the parser that will actually send, so a parser
    # differential can't make the two disagree about where a request goes.
    try:
        hx = httpx.URL(url)
    except (httpx.InvalidURL, ValueError):
        return "unparseable"
    if (hx.scheme, hx.host, hx.port or origin.port) != (origin.scheme, origin.host, origin.port) \
            or hx.userinfo:
        return "parser_mismatch"
    return origin, parts.path


def check_up_keys(p256dh: Any, auth: Any) -> Optional[str]:
    """Optional RFC 8291 keys sent with a UnifiedPush endpoint: both or neither."""
    import base64
    if p256dh is None and auth is None:
        return None
    for name, v, size in (("p256dh", p256dh, 65), ("auth", auth, 16)):
        if not isinstance(v, str) or len(v) > 128 or not _B64URL_RE.match(v):
            return f"{name} must be base64url"
        try:
            raw = base64.urlsafe_b64decode(v + "=" * (-len(v) % 4))
        except ValueError:
            return f"{name} must be base64url"
        if len(raw) != size or (name == "p256dh" and raw[0] != 4):
            return f"{name} has the wrong length"
    return None


def parse_origins(raw: Iterable[str]) -> tuple[Origin, ...]:
    """HERMES_MOBILE_PUSH_ORIGINS entries → Origins. Bad entries are logged and dropped."""
    out: list[Origin] = []
    for entry in raw:
        entry = entry.strip()
        if not entry:
            continue
        res = _split(entry, origin_only=True)
        if isinstance(res, str):
            log.error("push origin_rejected reason=%s", res)
            continue
        out.append(res[0])
    return tuple(dict.fromkeys(out))


def check_endpoint(url: Any, origins: Iterable[Origin]) -> Optional[str]:
    """None if `url` is an acceptable UnifiedPush endpoint, else a short reason code.

    https (or http to a loopback/tailnet IP), no userinfo/fragment, a real path,
    and scheme+host+port exactly equal to one allowlisted origin.
    """
    origins = tuple(origins)
    if not origins:
        return "unifiedpush_not_configured"
    res = _split(url, origin_only=False)
    if isinstance(res, str):
        return res
    return None if res[0] in origins else "origin_not_allowed"


# ------------------------------------------------------------------ senders
class PushSender(Protocol):
    name: str

    async def send(self, event_id: str, kind: str, user: NotifyUser) -> None: ...


class LogSender:
    """Default: records that a ping *would* go out. Nothing leaves the box."""
    name = "log"

    async def send(self, event_id: str, kind: str, user: NotifyUser) -> None:
        log.info("push not_sent sender=log event=%s kind=%s user=%s", event_id, kind, user.id)


def fcm_message(token: str, event_id: str, kind: str) -> dict:
    """The exact FCM v1 body. Content-free by construction: only its arguments go in."""
    return {"message": {
        "token": token,
        # Data-only (no `notification` block): the OS shows nothing until the app
        # has fetched the content itself.
        "data": {"event_id": event_id, "kind": kind},
        "android": {"priority": "high"},
    }}


class _DropPushUrls(logging.Filter):
    """httpx logs every request URL at INFO. A UnifiedPush endpoint is a capability
    (whoever knows the topic can read it), so its request lines are dropped."""

    def __init__(self):
        super().__init__()
        self.origins: set[Origin] = set()

    def filter(self, record: logging.LogRecord) -> bool:
        for a in record.args if isinstance(record.args, tuple) else ():
            if isinstance(a, httpx.URL):
                port = a.port or (443 if a.scheme == "https" else 80)
                if Origin(a.scheme, a.host, port) in self.origins:
                    return False
        return True


_PUSH_URL_FILTER = _DropPushUrls()
logging.getLogger("httpx").addFilter(_PUSH_URL_FILTER)


def up_body(event_id: str, kind: str) -> bytes:
    """The exact UnifiedPush body (the push message itself). Content-free by construction."""
    return json.dumps({"event_id": event_id, "kind": kind}, separators=(",", ":")).encode()


class UnifiedPushSender:
    """UnifiedPush: POST the content-free body to each `unifiedpush` endpoint of the user.

    The endpoint is re-checked against the allowlist at send time (the list may
    have shrunk since registration). Redirects are never followed, proxies from
    the environment are ignored, and each POST has a hard wall-clock limit.
    404/410 mean the distributor dropped the topic: the endpoint is deleted.
    """
    name = "unifiedpush"

    def __init__(self, store: Store, origins: Iterable[Origin], *, timeout_s: float = UP_TIMEOUT_S,
                 transport: Optional[httpx.AsyncBaseTransport] = None):
        self.store, self.origins, self.timeout_s = store, tuple(origins), timeout_s
        _PUSH_URL_FILTER.origins.update(self.origins)
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(timeout_s), transport=transport,
                                        follow_redirects=False, trust_env=False,
                                        headers={"User-Agent": "hermes-mobile-bridge"})

    async def send(self, event_id: str, kind: str, user: NotifyUser) -> None:
        targets = [t for t in self.store.push_tokens_for_user(user.id) if t["platform"] == "unifiedpush"]
        if not targets:
            log.info("push skipped sender=unifiedpush event=%s kind=%s user=%s reason=no_endpoint",
                     event_id, kind, user.id)
            return
        body = up_body(event_id, kind)
        await asyncio.gather(*(self._one(t, event_id, kind, body) for t in targets))

    async def _one(self, t, event_id: str, kind: str, body: bytes) -> None:
        # The endpoint URL is a capability (whoever knows the topic can read it): never logged.
        problem = check_endpoint(t["token"], self.origins)
        if problem:
            log.warning("push skipped sender=unifiedpush event=%s device=%s reason=%s",
                        event_id, t["device_id"], problem)
            return
        try:
            async with asyncio.timeout(self.timeout_s):
                async with self.client.stream("POST", t["token"], content=body,
                                              headers={"Content-Type": "application/json"}) as resp:
                    status = resp.status_code  # the body is never read
        except (httpx.HTTPError, TimeoutError) as exc:
            log.warning("push failed sender=unifiedpush event=%s device=%s kind=%s",
                        event_id, t["device_id"], type(exc).__name__)
            return
        if status in (404, 410):
            self.store.drop_push_token(t["token"])
            log.info("push token_dropped sender=unifiedpush event=%s device=%s status=%s",
                     event_id, t["device_id"], status)
        elif 200 <= status < 300:
            log.info("push sent sender=unifiedpush event=%s kind=%s device=%s status=%s",
                     event_id, kind, t["device_id"], status)
        else:  # incl. 3xx: a redirect is never followed
            log.warning("push rejected sender=unifiedpush event=%s device=%s status=%s",
                        event_id, t["device_id"], status)

    async def aclose(self) -> None:
        await self.client.aclose()


def _google_token_provider(credentials_path: str) -> Callable[[], Awaitable[str]]:
    """OAuth2 access token for the service account. Raises RuntimeError if google-auth is missing."""
    try:
        from google.auth.transport.requests import Request as GoogleRequest  # type: ignore
        from google.oauth2 import service_account  # type: ignore
    except ImportError as exc:  # pragma: no cover - depends on the environment
        raise RuntimeError("FCM needs the google-auth package (uv add google-auth requests)") from exc
    creds = service_account.Credentials.from_service_account_file(credentials_path, scopes=[FCM_SCOPE])

    async def provider() -> str:  # pragma: no cover - needs real credentials
        if not creds.valid:
            await asyncio.to_thread(creds.refresh, GoogleRequest())
        return creds.token

    return provider


class FcmSender:
    """FCM HTTP v1. Sends to every `fcm` token of the user's paired devices.

    `apns` tokens are stored but not sent to: a raw APNs token can't go through
    FCM, and there is no APNs sender yet (U-2).
    """
    name = "fcm"

    def __init__(self, store: Store, *, project_id: str,
                 token_provider: Callable[[], Awaitable[str]],
                 transport: Optional[httpx.AsyncBaseTransport] = None):
        self.store = store
        self.url = f"https://fcm.googleapis.com/v1/projects/{project_id}/messages:send"
        self.token_provider = token_provider
        self.client = httpx.AsyncClient(timeout=10.0, transport=transport)

    @classmethod
    def from_credentials(cls, store: Store, credentials_path: str) -> "FcmSender":
        with open(credentials_path, encoding="utf-8") as f:
            project_id = os.environ.get("FCM_PROJECT_ID") or json.load(f).get("project_id")
        if not project_id:
            raise RuntimeError("no project_id in the service account file (or set FCM_PROJECT_ID)")
        return cls(store, project_id=project_id, token_provider=_google_token_provider(credentials_path))

    async def send(self, event_id: str, kind: str, user: NotifyUser) -> None:
        targets = [t for t in self.store.push_tokens_for_user(user.id) if t["platform"] == "fcm"]
        if not targets:
            log.info("push skipped sender=fcm event=%s kind=%s user=%s reason=no_fcm_token",
                     event_id, kind, user.id)
            return
        access = await self.token_provider()
        for t in targets:
            try:
                resp = await self.client.post(self.url, json=fcm_message(t["token"], event_id, kind),
                                              headers={"Authorization": f"Bearer {access}"})
            except httpx.HTTPError as exc:
                log.warning("push failed sender=fcm event=%s device=%s kind=%s",
                            event_id, t["device_id"], type(exc).__name__)
                continue
            if resp.status_code == 404 or (resp.status_code == 400 and b"UNREGISTERED" in resp.content):
                self.store.drop_push_token(t["token"])  # app uninstalled / token rotated
                log.info("push token_dropped sender=fcm event=%s device=%s status=%s",
                         event_id, t["device_id"], resp.status_code)
                continue
            log.info("push sent sender=fcm event=%s kind=%s device=%s status=%s",
                     event_id, kind, t["device_id"], resp.status_code)

    async def aclose(self) -> None:
        await self.client.aclose()


def make_sender(store: Store, origins: Iterable[Origin] = ()) -> PushSender:
    """UnifiedPush when an origin allowlist is configured, else the no-op LogSender.

    FCM is disabled by D5 (no Firebase project): FcmSender is kept but never
    picked here. Re-enabling it is a code change, not an env flag.
    """
    if os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"):
        log.warning("push fcm_disabled reason=D5; GOOGLE_APPLICATION_CREDENTIALS is ignored")
    origins = tuple(origins)
    if origins:
        return UnifiedPushSender(store, origins)
    # Visible in /health as sender "log": never pretend pushes are going out.
    return LogSender()


# ----------------------------------------------------------------- notifier
class Notifier:
    """The one path every notification takes: store the content, then ping by ID."""

    def __init__(self, store: Store, sender: PushSender):
        self.store, self.sender = store, sender
        self._pending: set[asyncio.Task] = set()

    def create(self, *, user_id: int, kind: str, title: str, body: str, data: dict,
               dedupe_key: Optional[str] = None, expires_at: Optional[float] = None) -> Optional[str]:
        """Store synchronously, schedule the push. Returns event_id (None if deduped)."""
        user = self.store.get_user_by_id(user_id)
        if user is None:
            raise ValueError("unknown user")
        event_id = self.store.add_notification(user_id=user_id, profile=user["profile"], kind=kind,
                                               title=title, body=body, data=data, dedupe_key=dedupe_key,
                                               expires_at=expires_at)
        if event_id is None:
            log.info("notify deduped kind=%s user=%s", kind, user_id)
            return None
        log.info("notify stored event=%s kind=%s user=%s", event_id, kind, user_id)
        task = asyncio.get_running_loop().create_task(
            self._push(event_id, kind, NotifyUser(user["id"], user["name"])))
        self._pending.add(task)
        task.add_done_callback(self._pending.discard)
        return event_id

    async def _push(self, event_id: str, kind: str, user: NotifyUser) -> None:
        try:
            await self.sender.send(event_id, kind, user)
        except Exception as exc:  # noqa: BLE001 - the notification is stored either way
            log.warning("push failed sender=%s event=%s kind=%s", self.sender.name, event_id,
                        type(exc).__name__)

    def run_finished(self, *, user_id: int, run_row: int, session_id: str,
                     run_id: Optional[str], status: str) -> Optional[str]:
        """Hook for a run that reached a terminal state with no phone attached.

        Only completed/failed notify (a cancel was the user's own doing). Deduped
        on the run row, so a run can never produce two notifications.
        """
        if status not in ("completed", "failed"):
            return None
        data = {"session_id": session_id}
        if run_id:
            data["run_id"] = run_id
        title, body = (("Hermes finished", "Your reply is ready.") if status == "completed"
                       else ("Hermes hit an error", "The run failed. Open the chat to see where it stopped."))
        return self.create(user_id=user_id, kind="run_finished", title=title, body=body, data=data,
                           dedupe_key=f"run:{run_row}")

    def approval(self, *, user_id: int, session_id: str, run_id: str, approval_id: str,
                 expires_at: float) -> Optional[str]:
        """W1-B: an approval.request arrived on a run nobody is reading.

        Hermes denies it after approvals.timeout (fails closed), so the
        notification lapses to `expired` at `expires_at` unless it is answered
        first (`approval.responded` -> Store.resolve_approvals). Deduped per approval.

        R4: content-free on purpose (ids and the deadline, never the command): the
        Inbox fetches the command from GET /sessions/{id}/runs/{run_id}/approval and
        enables Approve only after showing it, bound to `approval_id`.
        """
        data = {"session_id": session_id, "run_id": run_id, "approval_id": approval_id,
                "expires_at": expires_at}
        return self.create(user_id=user_id, kind="approval", title="Approval needed",
                           body="Hermes is waiting for your OK. Unanswered means denied.",
                           data=data, dedupe_key=f"approval:{approval_id}", expires_at=expires_at)

    def kd_gate(self, *, user_id: int, task_id: str, gate_id: str) -> Optional[str]:
        """KD3-B: a dispatched task stopped at a gate (lease -> gated, task Blocked).

        An `alert` whose data is only `task_id` (the app opens /kanban/<task_id>, the way a
        `session_id` opens the chat). Fixed words: never the question, the gate params or the
        lane's reason. Deduped per gate."""
        return self.create(user_id=user_id, kind="alert", title="A task needs your OK",
                           body="A dispatched task stopped at a gate. Open it to approve or deny.",
                           data={"task_id": task_id}, dedupe_key=f"kd_gate:{gate_id}")

    def kd_violation(self, *, user_id: int, task_id: str, gate_id: str) -> Optional[str]:
        """KD3-B (D39): the gate check failed and the task was Blocked. Same `alert` and data as
        kd_gate with a fixed title of its own: never the check name or its detail. Deduped per block."""
        return self.create(user_id=user_id, kind="alert", title="A task was stopped by a safety check",
                           body="A dispatched task was blocked because a safety check failed. Open it to look "
                                "before approving.",
                           data={"task_id": task_id}, dedupe_key=f"kd_violation:{gate_id}")

    async def flush(self) -> None:
        """Wait for scheduled pushes to finish."""
        # Only unfinished tasks: a done task stays in _pending until its discard
        # callback runs, and waiting on it again would spin without yielding.
        while live := [t for t in self._pending if not t.done()]:
            await asyncio.gather(*live, return_exceptions=True)

    async def drain(self) -> None:
        await self.flush()
        if hasattr(self.sender, "aclose"):
            await self.sender.aclose()
