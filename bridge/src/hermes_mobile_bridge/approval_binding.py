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


# R4 / FIX-F2: the longest command the bridge keeps whole. A longer one is kept cut and
# marked incomplete: never shown as if it were the exact command, never approvable.
COMMAND_MAX = 4000
DESCRIPTION_MAX = 4000


def command_of(req: dict) -> tuple[str, bool]:
    """(command as kept, command_complete). Complete = a non-empty (after trim) string
    that no limit cut. Missing, empty, whitespace-only or too long -> False."""
    v = req.get("command")
    if not isinstance(v, str):
        return "", False
    return v[:COMMAND_MAX], bool(v.strip()) and len(v) <= COMMAND_MAX


def pending_entry(req: dict, *, approval_id: str, index: int, expires_at: int) -> dict:
    """What the bridge keeps per pending approval (Run.approvals): the text Hermes showed
    (already redacted by Hermes), whether that command is complete (FIX-F2), the
    deadline, the history index, and (RD-B3) what triggered it: Hermes's pattern keys and
    whether smart mode escalated. Never logged."""
    cmd, complete = command_of(req)
    desc = req.get("description")
    return {"approval_id": approval_id, "command": cmd, "command_complete": complete,
            "description": desc[:DESCRIPTION_MAX] if isinstance(desc, str) else "",
            "expires_at": expires_at, "index": index, "pattern_keys": pattern_keys(req),
            "smart_denied": req.get("smart_denied") is True}


def public(entry: dict, trigger_: Optional[dict] = None) -> dict:
    out = {k: entry[k] for k in ("approval_id", "command", "command_complete", "description", "expires_at")}
    out["trigger"] = trigger_
    return out


# ------------------------------------------------------------ RD-B3 trigger
# Pattern keys are config identifiers (Hermes DANGEROUS_PATTERNS keys, the same strings
# command_allowlist/command_denylist hold), fine to return; never logged with a command.
_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")
MAX_KEYS = 10
LABEL_MAX = 80
_RULE_WORD = {"auto": "Auto", "ask": "Ask", "block": "Block"}


def pattern_keys(req: dict) -> list[str]:
    """`pattern_keys` (list) then `pattern_key`, deduped, well-formed ones only."""
    raw = req.get("pattern_keys") if isinstance(req.get("pattern_keys"), list) else []
    raw = [*raw, req.get("pattern_key")]
    out: list[str] = []
    for k in raw:
        if isinstance(k, str) and _KEY_RE.match(k) and k not in out:
            out.append(k)
    return out[:MAX_KEYS]


def trigger(entry: dict, rules: Optional[Any]) -> dict:
    """{label, rule, pattern_keys, smart} for one pending approval.

    `rules` is rules.Current for the config the rules route reads (GET /approval-rules),
    or None when that can't be read or doesn't apply (non-default profile): rule null.
    `rule` is the configured rule of the FIRST pattern key, as the rules view shows it:
    denylist -> block, allowlist -> auto, otherwise ask."""
    keys = list(entry.get("pattern_keys") or [])
    smart = entry.get("smart_denied") is True
    rule: Optional[str] = None
    if keys and rules is not None:
        k = keys[0]
        rule = "block" if k in rules.deny else "auto" if k in rules.allow else "ask"
    what = " ".join((entry.get("description") or "").split()) or (keys[0].replace("_", " ") if keys else "")
    if smart:
        label = "Smart mode escalated"
    elif keys:
        label = f"{_RULE_WORD[rule]} · {what}" if rule else what
    elif rules is not None and rules.mode == "manual":
        label = "Manual mode"
    else:
        label = "Approval needed"
    if len(label) > LABEL_MAX:
        label = label[:LABEL_MAX - 1].rstrip() + "…"
    return {"label": label, "rule": rule, "pattern_keys": keys, "smart": smart}
