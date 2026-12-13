"""Slash-command availability (S2): which commands this box can really do.

Decided from Hermes `GET /v1/capabilities` (api_server.py `_handle_capabilities`),
`GET /v1/models` and the bridge's chat path. The app greys out anything false and
shows `reason`; the bridge refuses it with `501 command_unavailable`. Nothing is
faked: no rewind route means no /undo, not a client-side imitation.

Feature keys read (Hermes 0.19.0, plus the S1 local patch):
- `session_resources`       sessions CRUD + counters (stock)
- `skills_api`              GET /v1/skills (stock)
- `session_fork`            POST /api/sessions/{id}/fork (stock)
- `session_rewind`          POST /api/sessions/{id}/rewind (S1)
- `session_compress`        POST /api/sessions/{id}/compress (S1)
- `run_toolsets`            /v1/runs accepts `toolsets` (S4 patch; per-message tool toggles)
- `run_steer`               POST /v1/runs/{id}/steer (steer patch, hermes-0.19.0-steer)

Stock fork has no `_branched_from` marker, so afterwards the *source* shows the
fork's transcript (F1.0, D3b). S1 fixes that in the same patch that adds rewind
and advertises no separate flag, so `session_rewind` is the proof of the fix:
fork and branch need it.
"""

from __future__ import annotations

from typing import Any, Optional

COMMANDS = ("new", "retry", "undo", "compress", "model", "skills", "usage", "fork", "branch",
            "edit", "tool_toggles", "steer", "reactions", "reply")
# RX: bridge-side (system_message blocks + the bridge's tables); no Hermes feature
# needed, but like every command, nothing is claimed while Hermes's caps are unknown.
BRIDGE_COMMANDS = ("reactions", "reply")

NO_CAPS = "Hermes capabilities unavailable (upstream unreachable?)"
NO_REWIND = "Hermes has no session rewind route (S1 patch not applied)"
NO_TOOLSETS = "Hermes /v1/runs has no per-request toolsets (S4 patch not applied)"
NO_COMPRESS = "Hermes has no session compress route (S1 patch not applied)"
NO_STEER = "host needs the steer patch (hermes-0.19.0-steer)"
STEER_SESSION_PATH = "mid-turn steering needs HERMES_CHAT_PATH=runs"
FORK_UNSAFE = "Hermes fork without the S1 patch hides the source chat's transcript (D3b)"


def _yes() -> dict:
    return {"available": True, "reason": None}


def _no(reason: str) -> dict:
    return {"available": False, "reason": reason}


def command_map(caps: Optional[dict], *, chat_path: str, models: Optional[list] = None,
                models_error: Optional[str] = None) -> dict[str, dict]:
    """{command: {available, reason}} for every command in COMMANDS.

    `models` is the GET /v1/models `data` list (None = not fetched / failed).
    """
    if not isinstance(caps, dict):
        return {c: _no(NO_CAPS) for c in COMMANDS}
    f: dict[str, Any] = caps.get("features") if isinstance(caps.get("features"), dict) else {}
    on = lambda k: f.get(k) is True  # noqa: E731
    out: dict[str, dict] = {}
    out["new"] = _yes() if on("session_resources") else _no("Hermes has no session API")
    out["usage"] = _yes() if on("session_resources") else _no("Hermes has no session API")
    out["skills"] = _yes() if on("skills_api") else _no("Hermes has no skills API")
    out["undo"] = _yes() if on("session_rewind") else _no(NO_REWIND)
    out["retry"] = _yes() if on("session_rewind") else _no(NO_REWIND)
    out["edit"] = dict(out["retry"])  # rewind to the message, then a new run
    if chat_path != "runs":
        out["tool_toggles"] = _no("per-message tool toggles need HERMES_CHAT_PATH=runs")
    else:
        out["tool_toggles"] = _yes() if on("run_toolsets") else _no(NO_TOOLSETS)
    out["compress"] = _yes() if on("session_compress") else _no(NO_COMPRESS)
    # Steer reaches a /v1/runs agent by run id; a session chat/stream run has none Hermes
    # can look up, so the session path can't steer even on a patched box.
    if not on("run_steer"):
        out["steer"] = _no(NO_STEER)
    elif chat_path != "runs":
        out["steer"] = _no(STEER_SESSION_PATH)
    else:
        out["steer"] = _yes()
    if not on("session_fork"):
        out["fork"] = _no("Hermes has no session fork route")
    elif not on("session_rewind"):
        out["fork"] = _no(FORK_UNSAFE)
    else:
        out["fork"] = _yes()
    out["branch"] = dict(out["fork"])  # fork + rewind the fork: same requirements
    if chat_path != "runs":
        out["model"] = _no("per-chat model needs HERMES_CHAT_PATH=runs")
    elif models is None:
        out["model"] = _no(f"Hermes model list unavailable{f' ({models_error})' if models_error else ''}")
    elif len(models) < 2:
        out["model"] = _no("only one model on this box (no model_routes configured)")
    else:
        out["model"] = _yes()
    for c in BRIDGE_COMMANDS:
        out[c] = _yes()
    return {c: out[c] for c in COMMANDS}


def model_choices(models: list) -> list[dict]:
    """GET /v1/models `data` -> what the app shows. Ids and model names only."""
    out = []
    for m in models:
        if isinstance(m, dict) and isinstance(m.get("id"), str):
            out.append({"id": m["id"], "root": m.get("root") if isinstance(m.get("root"), str) else None,
                        "default": m.get("parent") is None})
    return out


SKILL_FIELDS = ("name", "description", "category")


def skill_list(data: Any) -> list[dict]:
    if not isinstance(data, list):
        return []
    return [{k: s.get(k) for k in SKILL_FIELDS if isinstance(s.get(k), str)}
            for s in data if isinstance(s, dict) and isinstance(s.get("name"), str)]


# Session counters exposed by Hermes `_session_response` (api_server.py).
USAGE_FIELDS = ("model", "message_count", "tool_call_count", "api_call_count", "input_tokens",
                "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
                "estimated_cost_usd", "actual_cost_usd")


TOOLSET_FIELDS = ("name", "label", "description", "enabled")


def toolset_list(data: Any) -> list[dict]:
    """GET /v1/toolsets `data` -> {name, label, description, enabled} (W2-B wire detail 5)."""
    if not isinstance(data, list):
        return []
    out = []
    for t in data:
        if not isinstance(t, dict) or not isinstance(t.get("name"), str):
            continue
        out.append({"name": t["name"],
                    "label": t["label"] if isinstance(t.get("label"), str) else t["name"],
                    "description": t["description"] if isinstance(t.get("description"), str) else "",
                    "enabled": t.get("enabled") is True})
    return out
