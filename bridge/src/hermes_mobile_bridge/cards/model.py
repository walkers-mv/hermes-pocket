"""Hermes Card v1: validation, ids, capability downgrade, bridge-authored cards.

docs/design/server-driven-cards.md is the spec. The bridge is the source of truth:
every card is validated here before it can reach a phone, and the phone only ever
receives primitives from the closed v1 set.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import math
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from ..approval_binding import DESCRIPTION_MAX, command_of
from .templates import Registry, TemplateError

SCHEMA = 1
MAX_CARD_BYTES = 16 * 1024
MAX_NODES = 200
MAX_DEPTH = 8
MAX_BUTTONS = 6
MAX_STR = 2048
MAX_CARDS_PER_MESSAGE = 8
MAX_IMAGE_BYTES = 256 * 1024

NODES = {"stack", "row", "text", "stat", "badge", "kv", "list", "progress", "chart", "table",
         "callout", "divider", "image"}
ACTIONS = {"open_artifact", "reply", "prefill", "copy", "open_session", "approve"}
AGENT_ACTIONS = {"open_artifact", "reply", "prefill", "copy"}  # privileged ones are bridge-only
TONES = {"neutral", "accent", "ok", "warn", "danger"}
TEXT_STYLES = {"title", "body", "caption", "mono"}
GAPS = {"s", "m", "l"}
ALIGNS = {"start", "center", "end", "stretch"}
BUTTON_STYLES = {"primary", "secondary", "danger"}
CHART_TYPES = {"bar", "line", "spark"}
# An agent card must not *look* like a consent prompt (prompt-injection defence).
CONSENT_RE = re.compile(r"\b(approv\w*|allow\w*|authori[sz]\w*|permit\w*|deny|denied|grant\w*|consent\w*)\b", re.I)
DATA_URI_RE = re.compile(r"^data:image/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$")


class CardError(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


# ------------------------------------------------------------ capabilities
@dataclass(frozen=True)
class Caps:
    app_version: str
    cards: int
    nodes: frozenset
    actions: frozenset
    render: str = "native"  # "html": the app shows the bridge-rendered page in a WebView

    @property
    def enabled(self) -> bool:
        return self.cards >= 1


def parse_caps(header: Optional[str]) -> Optional[Caps]:
    """`X-Hermes-App: 1.2.0; cards=1; nodes=a,b; actions=x,y`. None = old app, no cards."""
    if not header:
        return None
    parts = [p.strip() for p in header.split(";")]
    kv: dict[str, str] = {}
    for p in parts[1:]:
        k, _, v = p.partition("=")
        kv[k.strip().lower()] = v.strip()
    try:
        cards = int(kv.get("cards", "0"))
    except ValueError:
        cards = 0
    nodes = frozenset(n for n in kv.get("nodes", "").split(",") if n) & NODES
    actions = frozenset(a for a in kv.get("actions", "").split(",") if a) & ACTIONS
    render = "html" if kv.get("render", "").lower() == "html" else "native"
    if render == "html" and not nodes:
        nodes = frozenset(NODES)  # the bridge renders every v1 node itself
    return Caps(parts[0][:32], cards, nodes, actions, render)


# ------------------------------------------------------------ validation
def _s(v: Any, max_len: int = MAX_STR, required: bool = True) -> Optional[str]:
    if v is None and not required:
        return None
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        v = str(v)
    if not isinstance(v, str):
        raise CardError("bad_string")
    if len(v) > max_len:
        raise CardError("string_too_long")
    return v


def _num(v: Any) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise CardError("bad_number")
    return v


def _enum(v: Any, allowed: set, default: Optional[str] = None) -> Optional[str]:
    if v is None:
        return default
    if v not in allowed:
        raise CardError("bad_enum")
    return v


def check_chart_spec(spec: Any, *, require_type: bool = True, drop: tuple = ()) -> dict:
    """The kit's data-chart object (hermes.js). Shared by the chart node and templates."""
    if not isinstance(spec, dict):
        raise TemplateError("bad_chart", "chart spec must be an object") if not require_type \
            else CardError("bad_chart")
    err = (lambda c: TemplateError(c, c)) if not require_type else CardError
    out: dict = {}
    t = spec.get("type", "bar")
    if t not in CHART_TYPES:
        raise err("bad_chart_type")
    out["type"] = t
    series = spec.get("series")
    if not isinstance(series, list) or not 1 <= len(series) <= 6:
        raise err("bad_chart_series")
    clean_series = []
    n = None
    for s in series:
        if not isinstance(s, dict) or not isinstance(s.get("values"), list) or len(s["values"]) > 500:
            raise err("bad_chart_series")
        vals = []
        for v in s["values"]:
            if v is None:
                vals.append(None)
            elif isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                raise err("bad_chart_value")
            else:
                vals.append(v)
        item = {"values": vals}
        if s.get("name") is not None:
            item = {"name": _short(s["name"], 60, err), **item}
        clean_series.append(item)
        n = len(vals) if n is None else n
    if "labels" in spec:
        labels = spec["labels"]
        if not isinstance(labels, list) or len(labels) > 500:
            raise err("bad_chart_labels")
        out["labels"] = [_short(label, 40, err) for label in labels]
    out["series"] = clean_series
    for key, max_len in (("prefix", 8), ("unit", 12), ("targetLabel", 40), ("title", 120)):
        if spec.get(key) is not None:
            out[key] = _short(spec[key], max_len, err)
    for key in ("max", "target"):
        if spec.get(key) is not None:
            v = spec[key]
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                raise err("bad_chart_value")
            out[key] = v
    for key in drop:
        out.pop(key, None)
    return out


def _short(v: Any, n: int, err) -> str:
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        v = str(v)
    if not isinstance(v, str) or len(v) > n:
        raise err("bad_chart_text")
    return v


@dataclass
class _Walk:
    nodes: int = 0
    dropped: int = 0
    resolve_image: Optional[Callable[[str, str], bool]] = None


def _node(n: Any, w: _Walk, depth: int) -> Optional[dict]:
    """Validate one node. Unknown types become their `fallback` or are dropped."""
    if depth > MAX_DEPTH:
        raise CardError("too_deep")
    if not isinstance(n, dict) or not isinstance(n.get("type"), str):
        raise CardError("bad_node")
    t = n["type"]
    if t not in NODES:
        # Never forward a type the v1 app can't know: use the author's fallback, or drop it.
        w.dropped += 1
        fb = n.get("fallback")
        return _node(fb, w, depth) if fb is not None else None
    w.nodes += 1
    if w.nodes > MAX_NODES:
        raise CardError("too_many_nodes")
    out: dict = {"type": t}
    if t in ("stack", "row"):
        kids = n.get("children", [])
        if not isinstance(kids, list):
            raise CardError("bad_children")
        out["children"] = [c for c in (_node(k, w, depth + 1) for k in kids) if c is not None]
        if n.get("gap") is not None:
            out["gap"] = _enum(n["gap"], GAPS)
        if n.get("align") is not None:
            out["align"] = _enum(n["align"], ALIGNS)
    elif t == "text":
        out["text"] = _s(n.get("text"))
        for key, allowed in (("style", TEXT_STYLES), ("tone", TONES)):
            if n.get(key) is not None:
                out[key] = _enum(n[key], allowed)
        if n.get("md") is not None:
            if not isinstance(n["md"], bool):
                raise CardError("bad_bool")
            out["md"] = n["md"]
    elif t == "stat":
        out["label"] = _s(n.get("label"), 120)
        v = n.get("value")
        out["value"] = _num(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else _s(v, 60)
        for key, max_len in (("prefix", 8), ("unit", 12), ("delta", 60)):
            if n.get(key) is not None:
                out[key] = _s(n[key], max_len)
        if n.get("deltaTone") is not None:
            out["deltaTone"] = _enum(n["deltaTone"], TONES)
    elif t in ("badge", "callout"):
        out["text"] = _s(n.get("text"), 120 if t == "badge" else MAX_STR)
        if n.get("tone") is not None:
            out["tone"] = _enum(n["tone"], TONES)
    elif t == "kv":
        items = n.get("items")
        if not isinstance(items, list) or len(items) > 50:
            raise CardError("bad_kv")
        out["items"] = [{"k": _s(i.get("k"), 120), "v": _s(i.get("v"), 500)}
                        for i in items if isinstance(i, dict)]
    elif t == "list":
        items = n.get("items")
        if not isinstance(items, list) or len(items) > 50:
            raise CardError("bad_list")
        out["items"] = [_s(i, 500) for i in items]
        if n.get("ordered") is not None:
            if not isinstance(n["ordered"], bool):
                raise CardError("bad_bool")
            out["ordered"] = n["ordered"]
    elif t == "progress":
        v = _num(n.get("value"))
        if not 0 <= v <= 1:
            raise CardError("bad_progress")
        out["value"] = v
        if n.get("label") is not None:
            out["label"] = _s(n["label"], 120)
        if n.get("tone") is not None:
            out["tone"] = _enum(n["tone"], TONES)
    elif t == "chart":
        out["spec"] = check_chart_spec(n.get("spec"))
    elif t == "table":
        cols = n.get("columns")
        rows = n.get("rows")
        if not isinstance(cols, list) or not 1 <= len(cols) <= 12:
            raise CardError("bad_table")
        if not isinstance(rows, list) or len(rows) > 50:
            raise CardError("bad_table")
        out["columns"] = [_s(c, 60) for c in cols]
        out["rows"] = []
        for r in rows:
            if not isinstance(r, list) or len(r) > len(cols):
                raise CardError("bad_table")
            out["rows"].append([_s(c, 200) for c in r])
        if n.get("align") is not None:
            al = n["align"]
            if not isinstance(al, list) or len(al) > len(cols) or any(a not in ("left", "right", "center") for a in al):
                raise CardError("bad_table")
            out["align"] = al
    elif t == "divider":
        pass
    elif t == "image":
        out["src"] = _image_src(n.get("src"), w)
        out["alt"] = _s(n.get("alt"), 300)
        if n.get("aspect") is not None:
            a = _num(n["aspect"])
            if not 0.1 <= a <= 10:
                raise CardError("bad_aspect")
            out["aspect"] = a
    if n.get("fallback") is not None:
        fb = _node(n["fallback"], w, depth + 1)
        if fb is not None:
            out["fallback"] = fb
    return out


def _image_src(src: Any, w: _Walk) -> Any:
    if isinstance(src, str):
        m = DATA_URI_RE.match(src)
        if not m:
            raise CardError("image_not_data_uri")  # no remote URLs, ever
        try:
            size = len(base64.b64decode(m.group(2), validate=True))
        except (binascii.Error, ValueError):
            raise CardError("bad_image")
        if size > MAX_IMAGE_BYTES:
            raise CardError("image_too_big")
        return src
    if isinstance(src, dict) and isinstance(src.get("artifact"), str) and isinstance(src.get("path", ""), str):
        if w.resolve_image is None or not w.resolve_image(src["artifact"], src.get("path", "")):
            raise CardError("image_artifact_missing")
        return {"artifact": src["artifact"], "path": src.get("path", "")}
    raise CardError("bad_image")


def _buttons(raw: Any, author: str, artifact_exists: Callable[[str], bool]) -> list:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_BUTTONS:
        raise CardError("too_many_buttons")
    out, seen = [], set()
    for i, b in enumerate(raw):
        if not isinstance(b, dict) or not isinstance(b.get("action"), dict):
            raise CardError("bad_button")
        label = _s(b.get("label"), 40)
        a = b["action"]
        kind = a.get("type")
        if kind not in ACTIONS:
            raise CardError("unknown_action")
        if author == "agent" and kind not in AGENT_ACTIONS:
            raise CardError("privileged_action")
        if author == "agent" and CONSENT_RE.search(label):
            raise CardError("consent_lookalike")
        bid = b.get("id") if isinstance(b.get("id"), str) and re.fullmatch(r"[a-z0-9_-]{1,16}", b["id"]) else f"b{i}"
        if bid in seen:
            bid = f"b{i}"
        seen.add(bid)
        if kind == "open_artifact":
            art = _s(a.get("artifact"), 128)
            if not artifact_exists(art):
                continue  # a button to nothing is worse than no button
            action = {"type": kind, "artifact": art}
        elif kind in ("reply", "prefill", "copy"):
            action = {"type": kind, "text": _s(a.get("text"), MAX_STR)}
            if kind == "reply" and a.get("confirm") is not None:
                action["confirm"] = bool(a["confirm"])
        elif kind == "open_session":
            action = {"type": kind, "session": _s(a.get("session"), 128)}
        else:  # approve (bridge-authored only)
            action = {"type": kind, "approval": _s(a.get("approval"), 128), "choice": _s(a.get("choice"), 16)}
            if isinstance(a.get("approval_id"), str):  # R1: the one approval this button answers
                action["approval_id"] = _s(a["approval_id"], 128)
        out.append({"id": bid, "label": label, "style": _enum(b.get("style"), BUTTON_STYLES, "secondary"),
                    "action": action})
    return out


def validate(card: Any, *, author: str, card_id: str,
             artifact_exists: Callable[[str], bool] = lambda _a: False,
             resolve_image: Optional[Callable[[str, str], bool]] = None) -> dict:
    """Return a clean v1 card or raise CardError. Unknown props are dropped."""
    if not isinstance(card, dict):
        raise CardError("not_object")
    if card.get("v", SCHEMA) != SCHEMA:
        raise CardError("bad_version")
    w = _Walk(resolve_image=resolve_image)
    body = card.get("body")
    if not isinstance(body, list):
        raise CardError("no_body")
    out: dict = {"v": SCHEMA, "id": card_id, "kind": _s(card.get("kind", "custom"), 40),
                 "author": author}
    out["tone"] = _enum(card.get("tone"), TONES, "neutral")
    if card.get("title") is not None:
        out["title"] = _s(card["title"], 200)
    out["body"] = [x for x in (_node(n, w, 1) for n in body) if x is not None]
    if not out["body"]:
        raise CardError("empty_body")
    buttons = _buttons(card.get("actions"), author, artifact_exists)
    if buttons:
        out["actions"] = buttons
    fb = card.get("fallback")
    if isinstance(fb, dict):
        clean = {"text": _s(fb.get("text"), MAX_STR)}
        if isinstance(fb.get("artifact"), str) and artifact_exists(fb["artifact"]):
            clean["artifact"] = fb["artifact"]
        out["fallback"] = clean
    if len(json.dumps(out, ensure_ascii=False).encode()) > MAX_CARD_BYTES:
        raise CardError("too_big")
    return out


def card_id(session_id: str, index: int, raw: str) -> str:
    """Stable across the live stream and history: both see the same stored fence text."""
    return "c_" + hashlib.sha256(f"{session_id}\n{index}\n{raw.strip()}".encode()).hexdigest()[:16]


def from_fence(raw: str, *, session_id: str, index: int, registry: Registry,
               artifact_exists: Callable[[str], bool],
               resolve_image: Optional[Callable[[str, str], bool]] = None) -> tuple[dict, Optional[str]]:
    """Agent fence → (card, error_code). Invalid input yields a placeholder card + code."""
    cid = card_id(session_id, index, raw)
    try:
        if len(raw.encode()) > MAX_CARD_BYTES:
            raise CardError("too_big")
        try:
            doc = json.loads(raw)
        except ValueError:
            raise CardError("bad_json")
        if not isinstance(doc, dict):
            raise CardError("not_object")
        if doc.get("v", SCHEMA) != SCHEMA:
            raise CardError("bad_version")
        if "template" in doc:
            tpl = registry.get(str(doc["template"]))
            if tpl is None:
                # Unknown kind or version: degrade to plain text, never a raw fence.
                return text_card(cid, doc.get("data")), "unknown_template"
            try:
                doc = {**tpl.expand(doc.get("data")), "v": SCHEMA}
            except TemplateError as e:
                raise CardError(e.code)
        return validate(doc, author="agent", card_id=cid, artifact_exists=artifact_exists,
                        resolve_image=resolve_image), None
    except CardError as e:
        return invalid_card(cid), e.code


def text_card(cid: str, data: Any) -> dict:
    """Plain-text card from a template's data (for a template this bridge doesn't have)."""
    lines = []
    if isinstance(data, dict):
        for k, v in list(data.items())[:12]:
            if isinstance(v, (str, int, float)) and not isinstance(v, bool) and str(v).strip():
                lines.append(f"{str(k).replace('_', ' ').capitalize()}: {v}"[:300])
    text = "\n".join(lines) or "A card couldn't be shown."
    return {"v": SCHEMA, "id": cid, "kind": "text", "author": "agent", "tone": "neutral",
            "body": [{"type": "text", "text": text[:MAX_STR], "style": "body"}],
            "fallback": {"text": text[:MAX_STR]}}


def invalid_card(cid: str) -> dict:
    return {"v": SCHEMA, "id": cid, "kind": "invalid", "author": "agent", "tone": "warn",
            "body": [{"type": "text", "text": "A card couldn't be shown.", "style": "caption"}]}


def artifact_card(session_id: str, art: dict, title: Optional[str]) -> dict:
    """Bridge-authored card for an artifact the agent made (replaces its MEDIA: line)."""
    name = title or re.sub(r"[-_]+", " ", art["id"].rsplit(".", 1)[0]).strip().capitalize() or art["id"]
    size = art["size"]
    size_s = f"{size / 1024:.1f} KB" if size >= 1024 else f"{size} B"
    when = time.strftime("%d %b %H:%M", time.localtime(art["modified_at"]))
    return {
        "v": SCHEMA,
        "id": "c_a_" + hashlib.sha256(f"{session_id}\n{art['id']}".encode()).hexdigest()[:14],
        "kind": "artifact", "author": "bridge", "tone": "accent", "title": name[:200],
        "body": [{"type": "text", "text": f"{'Page' if art['kind'] == 'file' else 'Folder'} · {size_s} · {when}",
                  "style": "caption"}],
        "actions": [{"id": "b0", "label": "Open", "style": "primary",
                     "action": {"type": "open_artifact", "artifact": art["id"]}}],
        "fallback": {"text": f"Artifact: {name}"[:MAX_STR], "artifact": art["id"]},
        # Enough for any client to show it: the id, and the authenticated route that
        # returns a fresh signed viewer link (signed /a/ URLs expire, this does not).
        "artifact": {"id": art["id"], "url": f"/artifacts/{art['id']}"},
    }


# Buttons for the choices Hermes offers. "always" (a permanent allowlist entry) is
# deliberately never a one-tap button on a phone card; the approval route still
# accepts it.
# W2 (FEATURES.md W2-A1): the phone offers Allow once / Deny only. "session" and
# "always" widen what runs unasked later, so they stay off the card (the approval
# route still accepts them from a client that asks explicitly).
_APPROVAL_BUTTONS = (("once", "Allow once", "primary"), ("deny", "Deny", "danger"))


def approval_card(session_id: str, run_id: str, index: int, req: dict,
                  expires_at: Optional[int] = None, approval_id: Optional[str] = None,
                  trigger: Optional[dict] = None) -> dict:
    """Bridge-authored card for an `approval.request` (HERMES_CHAT_PATH=runs).

    Author `bridge`, so no agent can forge one: agent cards may not use `approve`.
    `command` and `description` arrive already redacted by Hermes. `expires_at`
    (epoch s) is when Hermes denies it unanswered (approvals.timeout), for a countdown.
    R1: every button carries `approval_id`, the one approval it answers. Without one
    (Hermes lacks the approval-binding patch) the card has no buttons: the bridge would
    refuse the answer anyway. R2: only once/deny buttons, whatever Hermes offers.
    RD-B3: `approval` carries the same structured fields GET .../approval returns
    (run_id, approval_id, command, description, expires_at, trigger), so a client can
    show the rule line without parsing the fallback text. Bridge-authored, added after
    validation like `expires_at` (agent cards never get it).
    """
    choices = req.get("choices") if isinstance(req.get("choices"), list) else ["once", "deny"]
    desc = req.get("description") if isinstance(req.get("description"), str) else ""
    cmd, complete = command_of(req)
    # FIX-F3: presentation fits the card schema whatever Hermes sent (MAX_STR per string,
    # MAX_CARD_BYTES per card); completeness (FIX-F2) is decided separately, above.
    shown_cmd, cmd_cut = _clip(cmd, APPROVAL_CMD_SHOWN)
    shown_desc, _ = _clip(desc, APPROVAL_DESC_SHOWN)
    # Only a command shown whole on this card may get an Allow button here: older apps
    # render the body as is. Newer apps read `approval` (full command + command_complete).
    allow_once = complete and not cmd_cut
    if not approval_id:
        note = ("Hermes is waiting, but this box can't take phone answers for it (Hermes needs the "
                "approval-binding patch). Answer it on the box; unanswered means denied.")
    elif not complete:
        note = ("The full command isn't available, so it can't be approved from the phone. "
                "Deny it, or answer on the box. Unanswered means denied.")
    elif cmd_cut:
        note = ("The command is too long to show in full here. Open it in the app to approve, or deny it. "
                "Unanswered means denied.")
    else:
        note = "Hermes is waiting. If nobody answers in time, it's denied."
    body: list[dict] = []
    if shown_desc:
        body.append({"type": "text", "text": shown_desc, "style": "body"})
    if shown_cmd:
        body.append({"type": "text", "text": shown_cmd, "style": "mono"})
    body.append({"type": "text", "style": "caption", "text": note})
    buttons = [{"id": c, "label": label, "style": style,
                "action": {"type": "approve", "approval": run_id, "approval_id": approval_id, "choice": c}}
               for c, label, style in _APPROVAL_BUTTONS
               # FIX3-N2: Deny for every bound approval, whatever `choices` says (missing,
               # empty, once-only); Allow once only if offered AND the command is shown whole.
               if c == "deny" or (c in choices and allow_once)] if approval_id else []
    fallback = approval_fallback(desc, cmd, whole=complete and not cmd_cut)
    card = {"v": SCHEMA, "kind": "approval", "tone": "warn", "title": "Approval needed", "body": body,
            "actions": buttons, "fallback": {"text": fallback}}
    card_id = "c_ap_" + hashlib.sha256(f"{session_id}\n{run_id}\n{index}".encode()).hexdigest()[:14]
    try:
        out = validate(card, author="bridge", card_id=card_id)
    except CardError:
        # FIX-F3: never into the relay. A bare card that still lets the user deny.
        out = validate({"v": SCHEMA, "kind": "approval", "tone": "warn", "title": "Approval needed",
                        "body": [{"type": "text", "style": "caption",
                                  "text": "This approval can't be shown on the phone. Deny it, or answer on "
                                          "the box. Unanswered means denied."}],
                        "actions": [b for b in buttons if b["id"] == "deny"],
                        "fallback": {"text": "Approval needed. Answer it on the box; unanswered means denied."}},
                       author="bridge", card_id=card_id)
    out["author"] = "bridge"
    if isinstance(expires_at, int):
        out["expires_at"] = expires_at
    out["approval"] = {"run_id": run_id, "approval_id": approval_id, "command": cmd, "command_complete": complete,
                       "description": desc[:DESCRIPTION_MAX],
                       "expires_at": expires_at if isinstance(expires_at, int) else None,
                       "trigger": trigger}
    return out


# FIX2-R1: ONE presentation limit for the command, in the body AND the fallback text
# (card.text): a command is either shown whole in both, or in neither claims to be.
APPROVAL_CMD_SHOWN = 1800   # chars of the command shown on a card (MAX_STR 2048)
APPROVAL_DESC_SHOWN = 600
_FB_HEAD, _FB_SEP = "Approval needed: ", " — "
_FB_TAIL = ". Answer it in an app that supports approvals; unanswered means denied."
_FB_NOT_SHOWN = (". The full command can't be shown here: open the app to see it, or deny it. "
                 "Unanswered means denied.")


def approval_fallback(desc: str, cmd: str, *, whole: bool) -> str:
    """The approval card's fallback text (the app's card.text). With `whole` (complete
    and within APPROVAL_CMD_SHOWN) it holds the ENTIRE command, never a clipped one: the
    description is what gets shortened to stay within MAX_STR. Otherwise it carries no
    command text at all and says so."""
    if cmd and whole:
        room = MAX_STR - len(_FB_HEAD) - len(_FB_SEP) - len(cmd) - len(_FB_TAIL)
        what = _clip(desc, max(room, 1))[0] if desc else "a command"
        out = f"{_FB_HEAD}{what}{_FB_SEP}{cmd}{_FB_TAIL}"
        assert len(out) <= MAX_STR  # APPROVAL_CMD_SHOWN leaves room by construction
        return out
    what = _clip(desc, 300)[0] or "a command"
    return f"{_FB_HEAD}{what}{_FB_NOT_SHOWN if cmd else _FB_TAIL}"


def _clip(text: str, limit: int) -> tuple[str, bool]:
    """(text cut to `limit` chars with an ellipsis, was it cut). Display only."""
    if len(text) <= limit:
        return text, False
    return text[:limit - 1] + "…", True


# ------------------------------------------------------------ downgrade
def downgrade(card: dict, caps: Caps) -> dict:
    """Shape a validated card for one app's declared capabilities."""
    def fit(n: dict) -> dict:
        if n["type"] in caps.nodes:
            if "children" in n:
                n = {**n, "children": [fit(c) for c in n["children"]]}
            return n
        if "fallback" in n:
            return fit(n["fallback"])
        raise _Unsupported()

    buttons = [b for b in card.get("actions", []) if b["action"]["type"] in caps.actions]
    try:
        body = [fit(n) for n in card["body"]]
    except _Unsupported:
        fb = card.get("fallback") or {}
        body = [{"type": "text", "text": fb.get("text") or "Open this on a newer app"}]
        buttons = []
        if fb.get("artifact") and "open_artifact" in caps.actions:
            buttons = [{"id": "fb", "label": "Open", "style": "primary",
                        "action": {"type": "open_artifact", "artifact": fb["artifact"]}}]
    out = {**card, "body": body}
    if buttons:
        out["actions"] = buttons
    else:
        out.pop("actions", None)
    return out


class _Unsupported(Exception):
    pass
