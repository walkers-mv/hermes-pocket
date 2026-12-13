"""A1 crash reports from the app: validation, scrubbing, signature.

The app writes one report per fatal crash (native or JS) and uploads it on the
next start. A report is a stack + version, never content. The app scrubs
before it writes; the bridge scrubs again here (same rules, same fixture:
app/modules/hermes-crash/fixtures/scrub.json), so a buggy or old app can't
store a token. Nothing from a report is ever logged except kind, version and
the signature hash.
"""

from __future__ import annotations

import hashlib
import math
import re
from typing import Optional

MAX_BODY = 32 * 1024
MAX_ROWS = 200
KINDS = ("native", "js")
EXCEPTION_MAX, MESSAGE_MAX, STACK_MAX, VERSION_MAX, THREAD_MAX = 200, 500, 8192, 32, 64
REPORT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_EXC_BAD = re.compile(r"[^A-Za-z0-9_.$]")

# Same rules, same order as Scrub.kt and scrub.ts. Literal braces never appear.
_RULES: list[tuple[re.Pattern, str]] = [
    (re.compile(r"\b(bearer)\s+[^\s\"',;]+", re.I), r"\1 [redacted]"),
    (re.compile(r"\b(access_token|refresh_token|api_key|apikey|token|secret|password|passwd|signature|sig"
                r"|authorization)(\s*[=:]\s*)(?!bearer\b)[^\s&\"',;]+", re.I), r"\1\2[redacted]"),
    (re.compile(r"/(a|c|u)/[^/\s?#\"')]+"), r"/\1/[redacted]"),
    (re.compile(r"(://[^\s?#\"']*)([?#])[^\s\"']*"), r"\1\2[redacted]"),
    (re.compile(r"\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b"), "[redacted]"),
]


def scrub(text: str) -> str:
    for rx, rep in _RULES:
        text = rx.sub(rep, text)
    return text


def top_frame(stack: str) -> str:
    for line in stack.splitlines():
        if line.strip():
            return line.strip()[:300]
    return ""


def signature(exception: str, stack: str) -> str:
    """exception + top frame: the same bug on any version/device is one signature."""
    return hashlib.sha256(f"{exception}\n{top_frame(stack)}".encode()).hexdigest()[:16]


class Invalid(ValueError):
    pass


def _str(body: dict, key: str, cap: int, *, required: bool = True) -> Optional[str]:
    v = body.get(key)
    if v is None and not required:
        return None
    if not isinstance(v, str) or (required and not v.strip()):
        raise Invalid(f"{key} must be a non-empty string")
    return v[:cap]


def parse(body: object, now: float) -> dict:
    """The stored row's fields (scrubbed, capped), or Invalid."""
    if not isinstance(body, dict):
        raise Invalid("body must be a JSON object")
    kind = body.get("kind")
    if kind not in KINDS:
        raise Invalid("kind must be \"native\" or \"js\"")
    vc = body.get("version_code")
    if vc is not None and (isinstance(vc, bool) or not isinstance(vc, int) or not 0 <= vc < 2**31):
        raise Invalid("version_code must be a non-negative integer")
    occ = body.get("occurred_at")
    if isinstance(occ, bool) or not isinstance(occ, (int, float)) or not math.isfinite(occ) or occ <= 0:
        raise Invalid("occurred_at must be epoch seconds")
    rid = body.get("id")
    if rid is not None and (not isinstance(rid, str) or not REPORT_ID_RE.match(rid)):
        raise Invalid("id must be 8..64 of [A-Za-z0-9_-]")
    exception = _EXC_BAD.sub("_", _str(body, "exception", EXCEPTION_MAX))
    message = _str(body, "message", MESSAGE_MAX, required=False) or ""
    stack = _str(body, "stack", STACK_MAX, required=False) or ""
    version = _str(body, "app_version", VERSION_MAX)
    if not re.fullmatch(r"[0-9A-Za-z.+_-]+", version):
        raise Invalid("app_version must look like 1.11.3")
    thread = scrub(_str(body, "thread", THREAD_MAX, required=False) or "")
    stack = scrub(stack)
    return {"report_id": rid, "kind": kind, "thread": thread, "app_version": version, "version_code": vc,
            "exception": exception, "message": scrub(message), "stack": stack,
            # A clock in the future (or a bogus one) can't keep a crash "recent" forever.
            "occurred_at": min(float(occ), now), "signature": signature(exception, stack)}


def public(row) -> dict:
    """What the app's Agent tab gets: no message, no stack (those stay on the box)."""
    return {"id": row["id"], "kind": row["kind"], "thread": row["thread"] or None, "app_version": row["app_version"],
            "version_code": row["version_code"], "exception": row["exception"],
            "top_frame": top_frame(row["stack"]), "occurred_at": row["occurred_at"],
            "received_at": row["received_at"], "signature": row["signature"]}
