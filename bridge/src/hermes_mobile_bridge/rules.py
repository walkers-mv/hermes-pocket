"""W3-B approval rules: read and (carefully) write Hermes's config.yaml.

The bridge writes exactly three things in ~/.hermes/config.yaml: the top-level
`command_allowlist` (Auto) and `command_denylist` (Block, Hermes patch S5) and
`approvals.mode`. Everything else must stay byte-identical.

Why a targeted text edit and not a YAML round-trip library: ruamel.yaml's
round-trip mode keeps comments but re-emits the whole document, and in practice
normalises indentation, flow-collection spacing and quoting on lines it never
needed to touch. Byte identity outside the edited keys is the requirement, so
the edit is done on the text: locate each edited key's value span, replace only
that span, and leave every other byte alone by construction. PyYAML (the parser
Hermes itself loads config.yaml with) is then the gate: the new text must parse
to exactly the old document with only those keys changed, or nothing is written.

Limits (refused as `config_unsupported`, never guessed at): a list key that
appears twice at top level, an anchor/alias/tag on an edited value, a flow
mapping `approvals: {...}`, a mode value that isn't a plain or quoted word.
Comments *inside* an edited list are not kept (the list is re-emitted); a
trailing comment on the key line is kept when the value was empty or `[]`.

Writes: flock on a lock file in the backup dir (bridge writers only; Hermes's
own save_config doesn't take it, which the etag check covers), then re-read and
compare the etag, timestamped 0600 backup (last N kept), temp file in the same
directory, fsync, atomic rename, fsync the directory.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional

import yaml

ALLOW_KEY = "command_allowlist"
DENY_KEY = "command_denylist"
MODES = ("manual", "smart", "off")
PATTERN_RULES = ("auto", "ask", "block")
CUSTOM_RULES = ("auto", "block")
MAX_PATTERNS = 200
MAX_CUSTOM = 200
MAX_KEY_LEN = 200
MAX_GLOB_LEN = 200
BACKUP_KEEP = 20
LOCK_WAIT_S = 2.0
BACKUP_RE = re.compile(r"^config\.yaml\.\d{8}T\d{6}\.\d{6}Z\.bak$")


class RulesError(Exception):
    """Validation failure -> 400 {error:{code, message}}."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


class Unsupported(RulesError):
    """The config's shape is one the writer won't edit (-> 409 config_unsupported)."""

    def __init__(self, message: str):
        super().__init__("config_unsupported", message)


class Conflict(Exception):
    """The file changed since the caller's GET (-> 409)."""


class LockHeld(Exception):
    """Another writer holds the config lock (-> 423)."""


def etag_of(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_config(path: str) -> tuple[bytes, str]:
    with open(path, "rb") as f:
        data = f.read()
    return data, etag_of(data)


def parse(data: bytes) -> dict:
    doc = yaml.safe_load(data.decode("utf-8")) if data.strip() else {}
    if doc is None:
        doc = {}
    if not isinstance(doc, dict):
        raise Unsupported("config.yaml is not a mapping")
    return doc


def normalize_mode(raw: Any) -> str:
    """Hermes tools/approval.py _normalize_approval_mode."""
    if isinstance(raw, bool):
        return "off" if raw is False else "manual"
    if isinstance(raw, str) and raw.strip().lower() in MODES:
        return raw.strip().lower()
    return "manual"


def normalize_cron_mode(raw: Any) -> str:
    """Hermes _get_cron_approval_mode: approve | deny."""
    return "approve" if str(raw).lower().strip() in {"approve", "off", "allow", "yes"} else "deny"


def _str_list(v: Any) -> list[str]:
    if not isinstance(v, list):
        return []
    return [x for x in v if isinstance(x, str)]


@dataclass
class Current:
    allow: list[str]
    deny: list[str]
    mode: str
    mode_raw: Any
    cron_mode: str


def current(doc: dict) -> Current:
    appr = doc.get("approvals") if isinstance(doc.get("approvals"), dict) else {}
    raw = appr.get("mode", "manual")
    return Current(allow=_str_list(doc.get(ALLOW_KEY) or []), deny=_str_list(doc.get(DENY_KEY) or []),
                   mode=normalize_mode(raw), mode_raw=raw,
                   cron_mode=normalize_cron_mode(appr.get("cron_mode", "deny")))


_SNAPSHOT: dict[str, tuple[tuple[int, int], Optional[Current]]] = {}


def snapshot(path: str) -> Optional[Current]:
    """RD-B3: the rules in force per config.yaml (the file GET /approval-rules reads),
    cached by (mtime, size) so the approval routes and Pulse polls don't re-parse it.
    None when it can't be read or parsed (callers show rule null)."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = (st.st_mtime_ns, st.st_size)
    hit = _SNAPSHOT.get(path)
    if hit is not None and hit[0] == key:
        return hit[1]
    try:
        data, _ = read_config(path)
        cur: Optional[Current] = current(parse(data))
    except Exception:  # noqa: BLE001 - OSError, yaml error, not a mapping: unknown
        cur = None
    if len(_SNAPSHOT) > 8:
        _SNAPSHOT.clear()
    _SNAPSHOT[path] = (key, cur)
    return cur


# ------------------------------------------------------------------ views
def view(cur: Current, patterns: list[dict]) -> dict:
    """{mode, cron_mode, patterns, custom}. Deny wins over allow (S5 order:
    HARDLINE -> denylist -> allowlist). HARDLINE patterns always show `block`."""
    allow, deny = set(cur.allow), set(cur.deny)
    keys = {p["key"] for p in patterns}
    out_p = []
    for p in patterns:
        k = p["key"]
        rule = "block" if p["hardline"] or k in deny else "auto" if k in allow else "ask"
        out_p.append({"key": k, "description": p["description"], "hardline": p["hardline"], "rule": rule})
    custom, seen = [], set()
    for g in cur.deny + cur.allow:
        if g in keys or g in seen:
            continue
        seen.add(g)
        custom.append({"glob": g, "rule": "block" if g in deny else "auto"})
    return {"mode": cur.mode, "cron_mode": cur.cron_mode, "patterns": out_p, "custom": custom}


def clean_patterns(data: Any) -> Optional[list[dict]]:
    """S5 GET /v1/approval-patterns `data` -> [{key, description, hardline}], or None if malformed."""
    if not isinstance(data, list):
        return None
    out, seen = [], set()
    for p in data:
        if not isinstance(p, dict) or not isinstance(p.get("key"), str) or not p["key"] or p["key"] in seen:
            continue
        seen.add(p["key"])
        out.append({"key": p["key"],
                    "description": p["description"] if isinstance(p.get("description"), str) else p["key"],
                    "hardline": p.get("hardline") is True})
    return out


# ------------------------------------------------------------- validation
_WILDCARDS_ONLY = re.compile(r"^[\s*?\[\]!]*$")
# F5: an auto-allow glob needs this many literal (non-wildcard, non-space) characters,
# so `*a*` or `*;*` can't auto-approve nearly every command.
MIN_ALLOW_LITERAL = 3
_GLOB_SPECIALS = re.compile(r"\[[^\]]*\]|[*?\[\]!\s]")


def glob_literal_len(g: str) -> int:
    """Characters of `g` that must match literally (wildcards, classes, spaces dropped)."""
    return len(_GLOB_SPECIALS.sub("", g))


def _printable(s: str) -> bool:
    return s.isprintable() and "\n" not in s and "\r" not in s


def desired(body: Any, patterns: list[dict], cur: Current) -> tuple[list[str], list[str], Optional[str]]:
    """Full desired state -> (allow, deny, mode or None). Raises RulesError.

    Order is kept stable: entries already in a list stay where they are, new
    ones are appended, so a one-rule change is a one-line diff.
    """
    if not isinstance(body, dict):
        raise RulesError("invalid_request", "body must be {patterns:[{key, rule}], custom:[{glob, rule}], mode?}")
    by_key = {p["key"]: p for p in patterns}
    pats = body.get("patterns", [])
    custom = body.get("custom", [])
    if not isinstance(pats, list) or not isinstance(custom, list):
        raise RulesError("invalid_request", "patterns and custom must be lists")
    if len(pats) > MAX_PATTERNS or len(custom) > MAX_CUSTOM:
        raise RulesError("too_many_rules", f"at most {MAX_PATTERNS} patterns and {MAX_CUSTOM} custom rules")
    allow_set, deny_set, seen = set(), set(), set()
    for p in pats:
        if not isinstance(p, dict) or not isinstance(p.get("key"), str) or p.get("rule") not in PATTERN_RULES:
            raise RulesError("invalid_pattern_rule", "each pattern is {key: str, rule: auto|ask|block}")
        k = p["key"]
        if len(k) > MAX_KEY_LEN:
            raise RulesError("invalid_pattern_rule", f"pattern key longer than {MAX_KEY_LEN}")
        if k not in by_key:
            raise RulesError("unknown_pattern", "unknown pattern key (see GET /approval-rules)")
        if by_key[k]["hardline"]:
            raise RulesError("hardline_locked", "HARDLINE patterns are always blocked and can't be changed")
        if k in seen:
            raise RulesError("duplicate_rule", "a pattern key is listed twice")
        seen.add(k)
        (allow_set if p["rule"] == "auto" else deny_set if p["rule"] == "block" else set()).add(k)
    hardline_desc = {p["description"].strip().lower() for p in patterns if p["hardline"]} | \
                    {p["key"].strip().lower() for p in patterns if p["hardline"]}
    for c in custom:
        if not isinstance(c, dict) or not isinstance(c.get("glob"), str) or c.get("rule") not in CUSTOM_RULES:
            raise RulesError("invalid_custom_rule", "each custom rule is {glob: str, rule: auto|block}")
        g = c["glob"].strip()
        if not g:
            raise RulesError("invalid_glob", "a glob can't be empty")
        if len(g) > MAX_GLOB_LEN or not _printable(g):
            raise RulesError("invalid_glob", f"a glob is one printable line of at most {MAX_GLOB_LEN} chars")
        if _WILDCARDS_ONLY.match(g):
            raise RulesError("invalid_glob", "a glob must contain more than wildcards (no bare *)")
        if g.lower() in hardline_desc:
            raise RulesError("hardline_locked", "HARDLINE patterns can't be changed")
        if g in by_key:
            raise RulesError("invalid_glob", "that is a pattern key; set it under patterns")
        if g in seen:
            raise RulesError("duplicate_rule", "a glob is listed twice")
        # Globs already allowed on disk stay editable (an old config must not lock the
        # screen); a NEW auto-allow glob must be specific.
        if c["rule"] == "auto" and g not in cur.allow and glob_literal_len(g) < MIN_ALLOW_LITERAL:
            raise RulesError("glob_too_broad", f"an auto-allow glob needs at least {MIN_ALLOW_LITERAL} "
                                               "literal characters besides wildcards")
        seen.add(g)
        (allow_set if c["rule"] == "auto" else deny_set).add(g)
    mode = body.get("mode")
    if mode is not None and mode not in MODES:
        raise RulesError("invalid_mode", "mode must be manual, smart or off")
    # Stable order: keep existing positions, append new entries in body order.
    body_order = [p["key"] for p in pats] + [c["glob"].strip() for c in custom]

    def ordered(old: list[str], want: set[str]) -> list[str]:
        out = list(dict.fromkeys(x for x in old if x in want))
        out += [x for x in dict.fromkeys(body_order) if x in want and x not in out]
        return out

    return ordered(cur.allow, allow_set), ordered(cur.deny, deny_set), mode


# ------------------------------------------------------------ text editor
_TOP_KEY = r"^{key}[ \t]*:(?=[ \t]|\r?$)"


def _top_lines(lines: list[str], key: str) -> list[int]:
    rx = re.compile(_TOP_KEY.format(key=re.escape(key)))
    return [i for i, ln in enumerate(lines) if rx.match(ln)]


def _value_end(lines: list[str], i: int) -> int:
    """Index after the last line of top-level key i's value (its key line included).
    Continuation = indented or `- ` lines; blank lines only between continuations.
    A column-0 comment ends it (it belongs to whatever follows)."""
    j, end = i + 1, i + 1
    while j < len(lines):
        ln = lines[j]
        if not ln.strip():
            j += 1
            continue
        if ln[0] in " \t" or ln.startswith("-"):
            j += 1
            end = j
            continue
        break
    return end


def _key_line_comment(line: str, key: str) -> str:
    """The trailing comment of `key: []  # c` / `key:  # c`, else ''."""
    rest = line.rstrip("\r\n")[len(key):].lstrip(" \t")[1:]  # after the colon
    m = re.match(r"^[ \t]*?(?:\[[ \t]*\])?([ \t]+#.*)?[ \t]*$", rest)
    return m.group(1) if m and m.group(1) else ""


def _emit_list(key: str, items: list[str], comment: str, nl: str) -> str:
    if not items:
        return f"{key}: []{comment}{nl}"
    # json.dumps(ensure_ascii) is a valid YAML double-quoted scalar.
    return f"{key}:{comment}{nl}" + "".join(f"  - {json.dumps(x)}{nl}" for x in items)


def check_shapes(text: str) -> None:
    """Refuse an anchor, alias or explicit tag on an edited value (PyYAML events):
    replacing such a value could change another key that aliases it."""
    targets = {ALLOW_KEY, DENY_KEY}
    events = list(yaml.parse(text))
    i = 0

    def marked(ev) -> bool:
        return isinstance(ev, yaml.AliasEvent) or getattr(ev, "anchor", None) is not None \
            or getattr(ev, "tag", None) is not None

    def value_span(j: int) -> int:
        """Index after the node starting at j."""
        if isinstance(events[j], (yaml.SequenceStartEvent, yaml.MappingStartEvent)):
            d = 0
            while True:
                if isinstance(events[j], (yaml.SequenceStartEvent, yaml.MappingStartEvent)):
                    d += 1
                elif isinstance(events[j], (yaml.SequenceEndEvent, yaml.MappingEndEvent)):
                    d -= 1
                j += 1
                if d == 0:
                    return j
        return j + 1

    # Top-level mapping: walk key/value pairs.
    while i < len(events) and not isinstance(events[i], yaml.MappingStartEvent):
        i += 1
    i += 1
    while i < len(events) and not isinstance(events[i], yaml.MappingEndEvent):
        key_ev = events[i]
        key = key_ev.value if isinstance(key_ev, yaml.ScalarEvent) else None
        v = value_span(i)
        end = value_span(v)
        if key in targets and any(marked(e) for e in events[v:end]):
            raise Unsupported(f"{key} uses an anchor, alias or tag; edit it by hand")
        if key == "approvals":
            if marked(events[v]):
                raise Unsupported("approvals uses an anchor, alias or tag; edit it by hand")
            if isinstance(events[v], yaml.MappingStartEvent):
                k = v + 1
                while k < end - 1:
                    kv = value_span(k)
                    kend = value_span(kv)
                    if isinstance(events[k], yaml.ScalarEvent) and events[k].value == "mode" \
                            and any(marked(e) for e in events[kv:kend]):
                        raise Unsupported("approvals.mode uses an anchor, alias or tag; edit it by hand")
                    k = kend
        i = end


def _replace_list(lines: list[str], key: str, items: list[str], nl: str,
                  after_key: Optional[str] = None) -> list[str]:
    hits = _top_lines(lines, key)
    if len(hits) > 1:
        raise Unsupported(f"{key} appears more than once")
    if hits:
        i = hits[0]
        end = _value_end(lines, i)
        new = _emit_list(key, items, _key_line_comment(lines[i], key), nl)
        return lines[:i] + new.splitlines(keepends=True) + lines[end:]
    new = _emit_list(key, items, "", nl).splitlines(keepends=True)
    anchor = _top_lines(lines, after_key) if after_key else []
    if len(anchor) == 1:
        at = _value_end(lines, anchor[0])
        return lines[:at] + new + lines[at:]
    if lines and not lines[-1].endswith("\n"):
        lines = lines[:-1] + [lines[-1] + nl]
    return lines + new


_MODE_LINE = re.compile(r"^([ \t]+mode[ \t]*:[ \t]*)(['\"]?)([A-Za-z]*)\2([ \t]*(?:#.*)?)(\r?\n?)$")


def _mode_token(mode: str) -> str:
    return "'off'" if mode == "off" else mode  # bare off is YAML 1.1 false


def _replace_mode(lines: list[str], mode: str, nl: str) -> list[str]:
    hits = _top_lines(lines, "approvals")
    if len(hits) > 1:
        raise Unsupported("approvals appears more than once")
    if not hits:
        if lines and not lines[-1].endswith("\n"):
            lines = lines[:-1] + [lines[-1] + nl]
        return lines + [f"approvals:{nl}", f"  mode: {_mode_token(mode)}{nl}"]
    i = hits[0]
    rest = lines[i].rstrip("\r\n")[len("approvals"):].lstrip(" \t")[1:]
    if not re.match(r"^[ \t]*(#.*)?$", rest):
        raise Unsupported("approvals is not a block mapping")
    end = _value_end(lines, i)
    child_indent = None
    for j in range(i + 1, end):
        s = lines[j]
        if s.strip() and not s.lstrip().startswith("#"):
            child_indent = len(s) - len(s.lstrip(" \t"))
            break
    found = []
    for j in range(i + 1, end):
        s = lines[j]
        if child_indent is not None and len(s) - len(s.lstrip(" \t")) == child_indent \
                and re.match(r"^[ \t]+mode[ \t]*:", s):
            found.append(j)
    if len(found) > 1:
        raise Unsupported("approvals.mode appears more than once")
    if not found:
        ind = " " * (child_indent or 2)
        return lines[:i + 1] + [f"{ind}mode: {_mode_token(mode)}{nl}"] + lines[i + 1:]
    j = found[0]
    m = _MODE_LINE.match(lines[j])
    if not m:
        raise Unsupported("approvals.mode isn't a plain word; edit it by hand")
    q = m.group(2)
    token = f"{q}{mode}{q}" if q else _mode_token(mode)
    return lines[:j] + [f"{m.group(1)}{token}{m.group(4)}{m.group(5)}"] + lines[j + 1:]


def edit(data: bytes, allow: list[str], deny: list[str], mode: Optional[str]) -> bytes:
    """New config bytes, or the same bytes if nothing changes. Raises Unsupported."""
    text = data.decode("utf-8")
    old_doc = parse(data)
    check_shapes(text)
    cur = current(old_doc)
    nl = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines(keepends=True)
    expected = dict(old_doc)
    changed = False
    # Absent and [] are the same to Hermes (`or []`): only touch a key whose value differs.
    if allow != cur.allow:
        lines = _replace_list(lines, ALLOW_KEY, allow, nl)
        expected[ALLOW_KEY] = allow
        changed = True
    if deny != cur.deny:
        lines = _replace_list(lines, DENY_KEY, deny, nl, after_key=ALLOW_KEY)
        expected[DENY_KEY] = deny
        changed = True
    if mode is not None and not _mode_matches(cur.mode_raw, mode):
        lines = _replace_mode(lines, mode, nl)
        appr = dict(old_doc.get("approvals") or {})
        appr["mode"] = mode
        expected["approvals"] = appr
        changed = True
    if not changed:
        return data
    new = "".join(lines).encode("utf-8")
    try:
        got = parse(new)
    except yaml.YAMLError as exc:
        raise Unsupported(f"edit would not parse ({type(exc).__name__}); nothing written") from None
    if got != expected:
        raise Unsupported("edit would change more than the rules; nothing written")
    return new


def _mode_matches(raw: Any, mode: str) -> bool:
    if isinstance(raw, bool):
        return mode == "off" and raw is False
    return isinstance(raw, str) and raw.strip().lower() == mode


# ----------------------------------------------------------------- writer
@dataclass
class Writer:
    config_path: str
    backup_dir: str
    keep: int = BACKUP_KEEP
    lock_wait_s: float = LOCK_WAIT_S

    def target(self) -> str:
        return os.path.realpath(self.config_path)  # replace the file, not a symlink to it

    def _lock(self):
        os.makedirs(self.backup_dir, mode=0o700, exist_ok=True)
        fd = os.open(os.path.join(self.backup_dir, ".config.lock"), os.O_RDWR | os.O_CREAT, 0o600)
        deadline = time.monotonic() + self.lock_wait_s
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return fd
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    os.close(fd)
                    raise LockHeld() from None
                time.sleep(0.05)

    def write(self, expected_etag: str, make) -> tuple[bytes, bool]:
        """Under the lock: re-read, check the etag (Conflict), new = make(old_bytes);
        if it differs, back up the old file and atomically replace it.
        Returns (bytes now on disk, written?)."""
        fd = self._lock()
        try:
            path = self.target()
            old, tag = read_config(path)
            if tag != expected_etag:
                raise Conflict()
            new = make(old)
            if new == old:
                return old, False
            self._backup(old)
            self._replace(path, new)
            return new, True
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def _backup(self, data: bytes) -> str:
        os.makedirs(self.backup_dir, mode=0o700, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
        name = os.path.join(self.backup_dir, f"config.yaml.{stamp}.bak")
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)  # it holds whatever config holds
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        olds = sorted(n for n in os.listdir(self.backup_dir) if BACKUP_RE.match(n))
        for n in olds[:-self.keep] if self.keep > 0 else []:
            try:
                os.unlink(os.path.join(self.backup_dir, n))
            except OSError:
                pass
        return name

    @staticmethod
    def _replace(path: str, data: bytes) -> None:
        d = os.path.dirname(path)
        st = os.stat(path)
        fd, tmp = tempfile.mkstemp(dir=d, prefix=".config.yaml.hm-", suffix=".tmp")
        try:
            os.fchmod(fd, st.st_mode & 0o7777)
            try:
                os.fchown(fd, st.st_uid, st.st_gid)
            except OSError:
                pass
            view_ = memoryview(data)
            while view_:
                view_ = view_[os.write(fd, view_):]
            os.fsync(fd)
            os.close(fd)
            fd = -1
            os.replace(tmp, path)
        except BaseException:
            if fd >= 0:
                os.close(fd)
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        dfd = os.open(d, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)


def parse_if_match(header: Optional[str]) -> Optional[str]:
    """`"<hex>"` (or W/"<hex>", or bare hex) -> hex; anything else (incl. `*`) -> None."""
    if not header:
        return None
    v = header.strip()
    if v.startswith("W/"):
        v = v[2:]
    v = v.strip().strip('"')
    return v if re.fullmatch(r"[0-9a-f]{64}", v) else None


# ------------------------------------------------------------- suggestions
SUGGEST_DAYS = 30
SUGGEST_MIN = 3


def suggestions(counts: list[tuple[str, int, float]], rules_view: dict) -> list[dict]:
    """[(key, approvals, last_at)] from the bridge's history -> keys still on Ask."""
    ask = {p["key"] for p in rules_view["patterns"] if p["rule"] == "ask" and not p["hardline"]}
    out = [{"key": k, "count": n, "days": SUGGEST_DAYS, "last_at": last}
           for k, n, last in counts if k in ask and n >= SUGGEST_MIN]
    out.sort(key=lambda s: (-s["count"], s["key"]))
    return out


# ------------------------------------------------------- HARDEN R1: enforcement
ENFORCEMENT_STATES = ("enforced", "no_rules", "not_enforced", "unknown")


def s5_deny_live(caps: Optional[dict]) -> Optional[bool]:
    """features.approval_rules.deny from Hermes /v1/capabilities (None: no caps)."""
    if not isinstance(caps, dict):
        return None
    f = caps.get("features") if isinstance(caps.get("features"), dict) else {}
    ar = f.get("approval_rules")
    return isinstance(ar, dict) and ar.get("deny") is True


def enforcement(caps: Optional[dict], config_path: str) -> dict:
    """R1: are the Block rules (config.yaml `command_denylist`) actually enforced?

    {enforced, state, reason, deny_rules}. `enforced` is False only when it is
    definitely not (rules configured, Hermes reachable, no S5 deny capability);
    None when it can't be told (Hermes down, config unreadable). Counts only:
    rule globs can be command text."""
    try:
        data, _ = read_config(config_path)
        deny = len(current(parse(data)).deny)
    except FileNotFoundError:
        deny = 0  # no config: Hermes runs on defaults, no denylist
    except Exception as exc:  # noqa: BLE001 - OSError, YAML, not a mapping
        return {"enforced": None, "state": "unknown", "deny_rules": None,
                "reason": f"config.yaml unreadable ({type(exc).__name__})"}
    if deny == 0:
        return {"enforced": True, "state": "no_rules", "deny_rules": 0, "reason": "no Block rules configured"}
    live = s5_deny_live(caps)
    if live is None:
        return {"enforced": None, "state": "unknown", "deny_rules": deny,
                "reason": "Hermes capabilities unavailable (upstream unreachable?)"}
    if live:
        return {"enforced": True, "state": "enforced", "deny_rules": deny,
                "reason": f"Hermes enforces {deny} Block rule(s)"}
    return {"enforced": False, "state": "not_enforced", "deny_rules": deny,
            "reason": f"{deny} Block rule(s) in config.yaml, but Hermes has no approval_rules.deny "
                      "(patch S5 missing, e.g. after hermes update): those commands only ask. "
                      "Re-apply the patches (patches/hermes-update.sh) and restart the gateway."}
