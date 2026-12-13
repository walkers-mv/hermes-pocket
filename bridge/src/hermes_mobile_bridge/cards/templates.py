"""Box-side card templates: `templates/<name>@<ver>.json`, expanded into v1 primitives.

A template is data, not code, so a new card kind is a new JSON file and needs no
app release (and no Python change). Files are re-read when they change.

Template file:
    name, version, use_when (prompt text), slots (typed inputs), example (agent input),
    optional defaults {slot: expr}, let {var: expr}, and card {kind, tone, title,
    body, actions, fallback} written in the expression language below.

Expressions (evaluated against the validated slot data plus `let` vars):
    "{{a.b.0}}"            whole string → the raw value (keeps lists/numbers)
    "x {{a}} y"            embedded → stringified; missing → ""
    "{{a.-1}}"             negative list index
    {"$if": "a", ...}       in a list: keep this element only if `a` is truthy
    {"$unless": "a", ...}   in a list: keep only if `a` is falsy
    {"$switch": "a", "cases": {...}, "default": x}
    {"$each": "a", "as": "it", "item": {...}}   list; `$index` is the position
    {"$merge": [obj, "{{b}}"]}                  shallow dict merge, left to right
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

TEMPLATE_DIR = Path(__file__).parent / "templates"
NAME_RE = re.compile(r"^([a-z][a-z0-9-]{0,40})@([1-9][0-9]{0,2})$")
PLACEHOLDER = re.compile(r"\{\{\s*([^{}\s]+)\s*\}\}")
_MISSING = object()


class TemplateError(ValueError):
    """Bad template input. `code` is safe to log; the message may echo slot names only."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


# ---------------------------------------------------------------- slot checks
def _check(value: Any, spec: dict, where: str) -> Any:
    t = spec.get("type", "string")
    if t == "string":
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            value = _num_str(value)
        if not isinstance(value, str):
            raise TemplateError("slot_type", f"{where} must be a string")
        if len(value) > spec.get("max", 2048):
            raise TemplateError("slot_too_long", f"{where} is too long")
        return value
    if t == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise TemplateError("slot_type", f"{where} must be a number")
        return value
    if t == "list":
        if not isinstance(value, list):
            raise TemplateError("slot_type", f"{where} must be a list")
        if len(value) > spec.get("max_items", 50):
            raise TemplateError("slot_too_many", f"{where} has too many items")
        return [_check(v, spec["item"], f"{where}[{i}]") for i, v in enumerate(value)]
    if t == "object":
        if not isinstance(value, dict):
            raise TemplateError("slot_type", f"{where} must be an object")
        return _check_fields(value, spec["fields"], where)
    if t == "chart_spec":
        from .model import check_chart_spec  # shared with the primitive validator

        if not isinstance(value, dict):
            raise TemplateError("slot_type", f"{where} must be a chart spec object")
        return check_chart_spec({**value, "type": value.get("type", "spark")}, require_type=False,
                                drop=("type",))
    raise TemplateError("template_bad", f"unknown slot type for {where}")


def _check_fields(data: dict, fields: dict, where: str) -> dict:
    out = {}
    for key, spec in fields.items():
        if key not in data or data[key] in (None, "", []):
            if spec.get("required"):
                raise TemplateError("slot_missing", f"{where}.{key} is required")
            continue
        out[key] = _check(data[key], spec, f"{where}.{key}")
    return out  # unknown keys are dropped


def _num_str(v: float) -> str:
    return str(int(v)) if float(v).is_integer() else str(v)


# ---------------------------------------------------------------- expressions
def _lookup(ctx: dict, path: str) -> Any:
    cur: Any = ctx
    for part in path.split("."):
        if isinstance(cur, dict):
            cur = cur.get(part, _MISSING)
        elif isinstance(cur, list) and re.fullmatch(r"-?\d+", part):
            i = int(part)
            cur = cur[i] if -len(cur) <= i < len(cur) else _MISSING
        else:
            return _MISSING
        if cur is _MISSING:
            return _MISSING
    return cur


def _truthy(v: Any) -> bool:
    return v is not _MISSING and v not in (None, "", [], {}, False)


def _str(v: Any) -> str:
    if v is _MISSING or v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return _num_str(v)
    return str(v)


def _eval(expr: Any, ctx: dict) -> Any:
    if isinstance(expr, str):
        whole = PLACEHOLDER.fullmatch(expr.strip())
        if whole and expr.strip() == expr:
            v = _lookup(ctx, whole.group(1))
            return None if v is _MISSING else v
        return PLACEHOLDER.sub(lambda m: _str(_lookup(ctx, m.group(1))), expr)
    if isinstance(expr, list):
        out = []
        for item in expr:
            if isinstance(item, dict) and ("$if" in item or "$unless" in item):
                if "$if" in item and not _truthy(_lookup(ctx, item["$if"])):
                    continue
                if "$unless" in item and _truthy(_lookup(ctx, item["$unless"])):
                    continue
                item = {k: v for k, v in item.items() if k not in ("$if", "$unless")}
            val = _eval(item, ctx)
            if isinstance(item, dict) and "$each" in item:
                out.extend(val)
            elif val is not None:
                out.append(val)
        return out
    if isinstance(expr, dict):
        if "$switch" in expr:
            key = _str(_lookup(ctx, expr["$switch"]))
            return _eval(expr.get("cases", {}).get(key, expr.get("default")), ctx)
        if "$each" in expr:
            items = _lookup(ctx, expr["$each"])
            if not isinstance(items, list):
                return []
            name = expr.get("as", "item")
            return [_eval(expr["item"], {**ctx, name: it, "$index": i}) for i, it in enumerate(items)]
        if "$merge" in expr:
            merged: dict = {}
            for part in expr["$merge"]:
                v = _eval(part, ctx)
                if isinstance(v, dict):
                    merged.update(v)
            return merged
        out = {}
        for k, v in expr.items():
            val = _eval(v, ctx)
            if val is not None:  # a missing whole-value placeholder drops the key
                out[k] = val
        return out
    return expr


# ---------------------------------------------------------------- registry
@dataclass(frozen=True)
class Template:
    name: str
    version: int
    spec: dict

    @property
    def ref(self) -> str:
        return f"{self.name}@{self.version}"

    def expand(self, data: Any) -> dict:
        if not isinstance(data, dict):
            raise TemplateError("slot_type", "data must be an object")
        ctx: dict = _check_fields(data, self.spec["slots"], "data")
        for key, expr in self.spec.get("defaults", {}).items():
            if key not in ctx:
                ctx[key] = _eval(expr, ctx)
        for key, expr in self.spec.get("let", {}).items():
            ctx[key] = _eval(expr, ctx)
        card = _eval(self.spec["card"], ctx)
        card.setdefault("kind", self.name)
        if not card.get("actions"):
            card.pop("actions", None)
        return card


class Registry:
    """Templates on disk, reloaded when the directory changes (no restart needed)."""

    def __init__(self, directory: Path = TEMPLATE_DIR):
        self.directory = directory
        self._stamp: Optional[tuple] = None
        self._by_ref: dict[str, Template] = {}

    def _load(self) -> None:
        files = sorted(self.directory.glob("*@*.json")) if self.directory.is_dir() else []
        stamp = tuple((p.name, p.stat().st_mtime_ns) for p in files)
        if stamp == self._stamp:
            return
        by_ref: dict[str, Template] = {}
        for p in files:
            m = NAME_RE.match(p.stem)
            if not m:
                continue
            spec = json.loads(p.read_text())
            if spec.get("name") != m.group(1) or spec.get("version") != int(m.group(2)):
                raise ValueError(f"template file {p.name} disagrees with its name/version")
            by_ref[p.stem] = Template(m.group(1), int(m.group(2)), spec)
        self._by_ref, self._stamp = by_ref, stamp

    def all(self) -> list[Template]:
        self._load()
        return sorted(self._by_ref.values(), key=lambda t: (t.name, t.version))

    def get(self, ref: str) -> Optional[Template]:
        """`name@ver`, or a bare `name` for its newest version."""
        self._load()
        if "@" in ref:
            return self._by_ref.get(ref)
        versions = [t for t in self._by_ref.values() if t.name == ref]
        return max(versions, key=lambda t: t.version) if versions else None

    def prompt_section(self) -> str:
        lines = []
        for t in self.all():
            slots = ", ".join(
                f"{k}{'*' if s.get('required') else ''}" for k, s in t.spec["slots"].items()
            )
            example = json.dumps({"v": 1, "template": t.ref, "data": t.spec["example"]},
                                 ensure_ascii=False, separators=(",", ":"))
            lines.append(f"- `{t.ref}`: use when {t.spec['use_when']}. Slots (* required): {slots}. "
                         f"Example:\n```hermes-card\n{example}\n```")
        return "\n".join(lines)
