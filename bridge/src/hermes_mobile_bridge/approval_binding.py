"""R1: every approval answer is bound to one pending approval.

Hermes (local patch `approval-binding`, patches/hermes-0.19.0-approval-binding.patch)
mints an immutable `approval_id` per pending approval, sends it in `approval.request`,
and resolves `POST /v1/runs/{id}/approval {"choice", "approval_id"}` against exactly
that approval or answers 409 `approval_stale`. Without the patch Hermes resolves the
run's OLDEST pending approval whatever the phone saw, so the bridge fails closed: it
forwards an answer only when Hermes advertises `features.run_approval_binding` AND the
id is one the bridge saw in an `approval.request` of that run.

R2: the phone may only answer `once` or `deny`. `session` and `always` (which Hermes
persists into command_allowlist) are refused for everyone, admin included; permanent
policy goes through the admin rules editor (routes/rules.py).
"""

from __future__ import annotations

import re
from typing import Any, Optional

# Hermes mints secrets.token_hex(16); accept any opaque url-safe id of sane length.
APPROVAL_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
# R2: the only answers that leave the bridge.
PHONE_CHOICES = ("once", "deny")


def valid_approval_id(v: Any) -> Optional[str]:
    return v if isinstance(v, str) and APPROVAL_ID_RE.match(v) else None


def binding_live(caps: Optional[dict]) -> Optional[bool]:
    """features.run_approval_binding from Hermes /v1/capabilities (None: no caps)."""
    if not isinstance(caps, dict):
        return None
    f = caps.get("features") if isinstance(caps.get("features"), dict) else {}
    return f.get("run_approval_binding") is True


def health(caps: Optional[dict]) -> dict:
    """/health `approvals`: {bound: true|false|null, reason}. `bound` false means the phone
    can't answer approvals at all (the bridge refuses with approval_binding_unavailable)."""
    live = binding_live(caps)
    if live is None:
        return {"bound": None, "reason": "Hermes capabilities unavailable (upstream unreachable?)"}
    if live:
        return {"bound": True, "reason": "each answer applies only to the approval it was given for"}
    return {"bound": False,
            "reason": "Hermes lacks the approval-binding patch, so an answer could reach a different "
                      "command: approvals can't be answered from the phone. Apply "
                      "patches/apply-hermes-approval-binding.sh and restart the gateway."}


def pending_entry(req: dict, *, approval_id: str, index: int, expires_at: int) -> dict:
    """What the bridge keeps per pending approval (Run.approvals): the text Hermes showed
    (already redacted by Hermes), the deadline, and the history index. Never logged."""
    def text(k: str) -> str:
        v = req.get(k)
        return v[:4000] if isinstance(v, str) else ""
    return {"approval_id": approval_id, "command": text("command"), "description": text("description"),
            "expires_at": expires_at, "index": index}


def public(entry: dict) -> dict:
    return {k: entry[k] for k in ("approval_id", "command", "description", "expires_at")}
