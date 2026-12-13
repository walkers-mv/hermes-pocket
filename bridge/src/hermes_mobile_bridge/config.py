"""Runtime configuration, read from the environment only. No key ever touches disk."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Optional


def _credential(name: str) -> str:
    """Read a systemd credential (LoadCredential=) from $CREDENTIALS_DIRECTORY, if any."""
    directory = os.environ.get("CREDENTIALS_DIRECTORY")
    if not directory:
        return ""
    try:
        with open(os.path.join(directory, name), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


@dataclass(frozen=True)
class Settings:
    hermes_api_url: str = "http://127.0.0.1:8642"
    hermes_api_key: str = ""
    db_path: str = "hermes-mobile.db"
    # The Hermes API server silently ignores /p/<profile>/ unless
    # gateway.multiplex_profiles is on. Operators must assert it here before
    # any non-default profile is served; otherwise the bridge fails closed.
    multiplex_profiles: bool = False
    pair_code_ttl_s: int = 600
    upstream_timeout_s: float = 30.0
    # Root of the per-profile HTML artifact dirs (<dir>/<profile>/). Hermes
    # writes there, the bridge only reads. None disables artifacts entirely.
    artifacts_dir: Optional[str] = None
    # Send the ephemeral "how to make an artifact" system message each turn.
    artifact_prompt: bool = True
    artifact_url_ttl_s: int = 3600
    # Runs outlive connections and always finish (runs.py). These bound only the
    # per-run replay buffer and how long a finished run's buffer is kept.
    run_buffer_events: int = 10_000
    run_buffer_bytes: int = 8 * 1024 * 1024
    run_retain_s: float = 1800.0
    # Which Hermes API carries a chat turn: "session" (/api/sessions/{id}/chat/stream,
    # no approval gate) or "runs" (/v1/runs, with approvals). Rollout and rollback
    # are a unit-file change.
    chat_path: str = "session"
    # UnifiedPush endpoint allowlist (origins, e.g. the ntfy server's tailnet
    # URL). Empty = no UnifiedPush; pushes go to the no-op log sender.
    push_origins: tuple[str, ...] = ()
    # W1-B cron poller interval (s); 0 disables it.
    cron_poll_s: float = 60.0
    # HARDEN R1: how often (s) the bridge re-checks that Block rules are enforced,
    # so a dropped S5 patch pushes an alert without the app open; 0 disables the loop.
    rules_check_s: float = 300.0
    # Hermes config.yaml, read (never written) for approvals.timeout, which sets
    # an approval notification's expires_at. None = $HERMES_HOME or ~/.hermes.
    hermes_config_path: Optional[str] = None
    # IANA zone for schedule previews (Hermes's `timezone`); "" = server local.
    schedule_tz: str = ""
    # W2-B uploads root (<dir>/<profile>/<user>/<upload_id>/<name>), outside the repo.
    # None disables uploads (503). Hermes's agent must be able to read it.
    uploads_dir: Optional[str] = None
    upload_max_bytes: int = 50 * 1024 * 1024  # HERMES_MOBILE_UPLOAD_MAX_BYTES
    # Hermes's context_length_cache.yaml, read-only, for GET /sessions/{id}/context.
    # None = $HERMES_HOME or ~/.hermes.
    context_cache_path: Optional[str] = None
    # MP: Hermes's cached OpenRouter models-API catalogue, read-only, for GET /models
    # prices. None = $HERMES_HOME/cache/openrouter_model_metadata.json.
    openrouter_catalogue_path: Optional[str] = None
    # W3-B approval rules: timestamped copies of config.yaml taken before every
    # bridge write (0600, last `config_backup_keep` kept). None = XDG data dir.
    config_backup_dir: Optional[str] = None
    config_backup_keep: int = 20
    # W3-B temporary chats: default lifetime, and how often the purge sweep runs
    # (0 = only the startup sweep).
    temporary_ttl_hours: float = 24.0
    temporary_sweep_s: float = 60.0
    # W3b-B Agent tab: the checkout whose HEAD is reported (None = the repo this
    # package runs from) and the dir of patches/apply-*.sh (None = <repo>/patches).
    repo_dir: Optional[str] = None
    patches_dir: Optional[str] = None
    # A2: the branch that deploys are cut from, read (never written) from the working
    # checkout's refs. When source_repo is set, `undeployed` = the running commit differs
    # from <source_repo>'s <source_branch> HEAD; unset = the old rule (repo_dir HEAD moved).
    source_repo: Optional[str] = None
    source_branch: str = "main"
    # A8: patch --checks run in the background: first after patch_check_delay_s, then
    # every patch_check_s (0 = only the start-up run). /agent/status reads the last result.
    patch_check_s: float = 600.0
    patch_check_delay_s: float = 2.0
    # Notes/wiki roots (wiki.RootConfig), from HERMES_MOBILE_WIKI_ROOTS (a JSON list;
    # unset or "" = disabled). Empty tuple = wiki disabled (503). Opt-in only.
    wiki_roots: tuple = ()
    # KANBAN v2: Hermes's own interpreter, which runs native/kanban_sidecar.py
    # (HERMES_MOBILE_KANBAN_PYTHON; the uv tool install by default).
    kanban_python: str = "~/.local/share/uv/tools/hermes-agent/bin/python"
    # KANBAN dispatcher (P1b): the allowlist file (D31; HERMES_MOBILE_DISPATCH_CONFIG,
    # default ~/.config/hermes-mobile/dispatch.toml). None = no allowlist = no claims.
    dispatch_config: Optional[str] = None
    dispatch_sweep_s: float = 30.0  # lease sweep (expiry, handoff timeout, quiet); 0 = off
    # F1: optional shared secret for the internal (loopback) listener. When set, every
    # /internal/* request must carry it as `Authorization: Bearer <secret>` (the
    # /internal/kanban/* routes may carry their hms_ service token there instead).
    internal_token: str = ""
    # F4: put saved artifact state values into the system prompt (off by default: page
    # JS can write them, so they are untrusted). On = fenced, size-capped data block.
    artifact_state_prompt: bool = False
    # F6: serve /docs, /redoc and /openapi.json (off by default: unauthenticated).
    api_docs: bool = False
    # F7: request-body cap (bytes) for every route that has no cap of its own.
    max_body_bytes: int = 1024 * 1024

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            hermes_api_url=os.environ.get("HERMES_API_URL", cls.hermes_api_url).rstrip("/"),
            hermes_api_key=os.environ.get("HERMES_API_KEY") or _credential("hermes_api_key"),
            db_path=os.environ.get("HERMES_MOBILE_DB") or default_db_path(),
            multiplex_profiles=os.environ.get("HERMES_MULTIPLEX_PROFILES", "") == "1",
            artifacts_dir=_artifacts_dir(),
            artifact_prompt=os.environ.get("HERMES_MOBILE_ARTIFACT_PROMPT", "1") != "0",
            run_buffer_events=int(os.environ.get("HERMES_MOBILE_RUN_BUFFER_EVENTS", cls.run_buffer_events)),
            run_buffer_bytes=int(os.environ.get("HERMES_MOBILE_RUN_BUFFER_BYTES", cls.run_buffer_bytes)),
            run_retain_s=float(os.environ.get("HERMES_MOBILE_RUN_RETAIN_S", cls.run_retain_s)),
            chat_path=_chat_path(),
            rules_check_s=float(os.environ.get("HERMES_MOBILE_RULES_CHECK_S", cls.rules_check_s)),
            uploads_dir=_uploads_dir(),
            upload_max_bytes=int(os.environ.get("HERMES_MOBILE_UPLOAD_MAX_BYTES", cls.upload_max_bytes)),
            context_cache_path=os.environ.get("HERMES_MOBILE_CONTEXT_CACHE") or None,
            openrouter_catalogue_path=os.environ.get("HERMES_MOBILE_OPENROUTER_CATALOGUE") or None,
            config_backup_dir=os.environ.get("HERMES_MOBILE_CONFIG_BACKUPS") or None,
            repo_dir=os.environ.get("HERMES_MOBILE_REPO_DIR") or None,
            patches_dir=os.environ.get("HERMES_MOBILE_PATCHES_DIR") or None,
            source_repo=os.environ.get("HERMES_MOBILE_SOURCE_REPO") or None,
            source_branch=os.environ.get("HERMES_MOBILE_SOURCE_BRANCH") or cls.source_branch,
            patch_check_s=float(os.environ.get("HERMES_MOBILE_PATCH_CHECK_S", cls.patch_check_s)),
            patch_check_delay_s=float(os.environ.get("HERMES_MOBILE_PATCH_CHECK_DELAY_S",
                                                     cls.patch_check_delay_s)),
            wiki_roots=_wiki_roots(),
            kanban_python=os.environ.get("HERMES_MOBILE_KANBAN_PYTHON") or cls.kanban_python,
            dispatch_config=os.environ.get("HERMES_MOBILE_DISPATCH_CONFIG")
            or os.path.expanduser("~/.config/hermes-mobile/dispatch.toml"),
            dispatch_sweep_s=float(os.environ.get("HERMES_MOBILE_DISPATCH_SWEEP_S", cls.dispatch_sweep_s)),
            internal_token=(os.environ.get("HERMES_MOBILE_INTERNAL_TOKEN") or "").strip()
            or _credential("hermes_mobile_internal_token"),
            artifact_state_prompt=os.environ.get("HERMES_MOBILE_ARTIFACT_STATE_PROMPT", "0") == "1",
            api_docs=os.environ.get("HERMES_MOBILE_API_DOCS", "0") == "1",
            max_body_bytes=int(os.environ.get("HERMES_MOBILE_MAX_BODY") or cls.max_body_bytes),
            push_origins=tuple(o.strip() for o in os.environ.get("HERMES_MOBILE_PUSH_ORIGINS", "").split(",")
                               if o.strip()),
        )


def _chat_path() -> str:
    value = os.environ.get("HERMES_CHAT_PATH", "session").strip() or "session"
    if value not in ("session", "runs"):
        raise ValueError(f"HERMES_CHAT_PATH must be 'session' or 'runs', not {value!r}")
    return value


def _wiki_roots() -> tuple:
    from .wiki import parse_roots  # local: wiki imports nothing from config
    return parse_roots(os.environ.get("HERMES_MOBILE_WIKI_ROOTS"))


def _artifacts_dir() -> Optional[str]:
    value = os.environ.get("HERMES_MOBILE_ARTIFACTS_DIR")
    if value is not None:
        return value or None  # set but empty = disabled
    data_home = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(data_home, "hermes-mobile", "artifacts")


def data_home() -> str:
    return os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")


def default_db_path() -> str:
    """A2: state lives outside the code checkout, next to uploads/ and config-backups/.
    HERMES_MOBILE_DB overrides it."""
    return os.path.join(data_home(), "hermes-mobile", "hermes-mobile.db")


def _uploads_dir() -> Optional[str]:
    value = os.environ.get("HERMES_MOBILE_UPLOADS_DIR")
    if value is not None:
        return value or None  # set but empty = disabled
    data_home = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(data_home, "hermes-mobile", "uploads")


def config_backup_dir(configured: Optional[str]) -> str:
    if configured:
        return configured
    data_home = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(data_home, "hermes-mobile", "config-backups")


def context_cache_path(configured: Optional[str]) -> str:
    if configured:
        return configured
    home = os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")
    return os.path.join(home, "context_length_cache.yaml")


def context_lengths(path: str) -> dict[str, int]:
    """`context_lengths` from Hermes's context_length_cache.yaml (agent/model_metadata.py
    writes it with yaml.dump: `context_lengths:` then `  <model>@<base_url>: <int>`).
    A minimal read-only parser for that one shape; {} if absent or unreadable."""
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        return {}
    out: dict[str, int] = {}
    in_block = False
    for line in lines:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace():
            in_block = line.strip() == "context_lengths:"
            continue
        if not in_block:
            continue
        key, sep, value = line.strip().rpartition(":")
        key = key.strip().strip("'\"")
        try:
            n = int(value.strip())
        except ValueError:
            continue
        if sep and key and n > 0:
            out[key] = n
    return out


DEFAULT_APPROVAL_TIMEOUT_S = 300


def hermes_config_path(configured: Optional[str]) -> str:
    if configured:
        return configured
    home = os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")
    return os.path.join(home, "config.yaml")


def approval_timeout_s(path: str) -> int:
    """`approvals.timeout` from Hermes's config.yaml, read-only; 300 if absent or unreadable.

    Hermes's approval.request event carries no deadline (tools/approval.py
    approval_data), so this is the only source. A minimal reader for the one
    key (the bridge has no YAML dependency): the top-level `approvals:` block,
    its `timeout:` line, an integer, an optional trailing comment.
    """
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        return DEFAULT_APPROVAL_TIMEOUT_S
    in_block, child_indent = False, None
    for line in lines:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace():
            in_block, child_indent = line.split("#", 1)[0].strip() == "approvals:", None
            continue
        indent = len(line) - len(line.lstrip())
        if in_block and child_indent is None:
            child_indent = indent
        if in_block and indent == child_indent:  # direct children only, not nested keys
            key, _, value = line.strip().partition(":")
            if key == "timeout":
                value = value.split("#", 1)[0].strip().strip("'\"")
                try:
                    n = int(value)
                except ValueError:
                    return DEFAULT_APPROVAL_TIMEOUT_S
                return n if n >= 0 else DEFAULT_APPROVAL_TIMEOUT_S
    return DEFAULT_APPROVAL_TIMEOUT_S
