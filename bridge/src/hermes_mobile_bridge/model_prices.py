"""MP: list prices for GET /models, from files Hermes already keeps (read-only).

- Which provider serves each /v1/models entry: Hermes config.yaml —
  `platforms.api_server.extra.model_routes: {alias: {model, provider}}` for routes,
  `model: {default, provider}` for the primary (data[0], parent null).
- What OpenRouter charges: Hermes's cached copy of OpenRouter's models API,
  <HERMES_HOME>/cache/openrouter_model_metadata.json, `{model_id: {"pricing": {...}}}`
  with USD-per-token decimal strings. Its mtime is when Hermes fetched it.

A price is "known" only for provider openrouter whose route *model* (not the alias)
is in the catalogue with non-negative numeric prompt AND completion. Everything else
is "unknown" with a note; nothing is estimated. Decimal only, never float. Both files
are parsed once per (mtime, size) so GET /models stays cheap. Nothing here logs.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, DecimalException
from typing import Any, Callable, Optional

import yaml

BASIS = "openrouter_models_api"
LABEL = "OpenRouter list price (models API, cached by Hermes)"
PRICED_PROVIDER = "openrouter"
CATALOGUE_NAME = "openrouter_model_metadata.json"
PER_MILLION = Decimal(1_000_000)
# DR-6: a catalogue price outside these bounds is skipped (USD per token, per request).
_PRICE_TEXT_MAX = 64   # chars of one price string
_PRICE_EXP_MIN = -30   # 1e-30
_PRICE_EXP_MAX = 6     # < 1e7


def catalogue_path(configured: Optional[str]) -> str:
    if configured:
        return configured
    home = os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")
    return os.path.join(home, "cache", CATALOGUE_NAME)


@dataclass(frozen=True)
class Routes:
    primary_model: Optional[str]
    primary_provider: Optional[str]
    routes: dict  # alias -> (model|None, provider|None)


@dataclass(frozen=True)
class Catalogue:
    prices: Optional[dict]  # model_id -> pricing dict; None = unavailable
    fetched_at: Optional[str]
    error: Optional[str]  # why prices is None


_cache: dict[tuple, tuple] = {}  # (kind, path) -> (stat key, parsed)


def _cached(kind: str, path: str, parse: Callable[[bytes], Any], missing: Any) -> tuple[Any, Optional[os.stat_result]]:
    try:
        st = os.stat(path)
    except OSError:
        _cache.pop((kind, path), None)
        return missing, None
    key = (st.st_mtime_ns, st.st_size, st.st_ino)
    hit = _cache.get((kind, path))
    if hit is not None and hit[0] == key:
        return hit[1], st
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError:
        return missing, None
    parsed = parse(data)
    _cache[(kind, path)] = (key, parsed)
    return parsed, st


def _str(v: Any) -> Optional[str]:
    return v if isinstance(v, str) and v.strip() else None


def _parse_config(data: bytes) -> Routes:
    try:
        doc = yaml.safe_load(data.decode("utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError):
        return Routes(None, None, {})
    if not isinstance(doc, dict):
        return Routes(None, None, {})
    model = doc.get("model")
    if isinstance(model, dict):
        primary, provider = _str(model.get("default")), _str(model.get("provider"))
    else:  # `model: <id>` shorthand carries no provider
        primary, provider = _str(model), None
    raw = _dig(doc, "platforms", "api_server", "extra", "model_routes")
    routes = {alias: (_str(r.get("model")), _str(r.get("provider")))
              for alias, r in (raw.items() if isinstance(raw, dict) else ())
              if isinstance(alias, str) and isinstance(r, dict)}
    return Routes(primary, provider, routes)


def _dig(doc: Any, *keys: str) -> Any:
    for k in keys:
        if not isinstance(doc, dict):
            return None
        doc = doc.get(k)
    return doc


def load_routes(path: str) -> Routes:
    return _cached("config", path, _parse_config, Routes(None, None, {}))[0]


def _parse_catalogue(data: bytes) -> Optional[dict]:
    try:
        doc = json.loads(data)
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(doc, dict):
        return None
    return {k: v["pricing"] for k, v in doc.items()
            if isinstance(k, str) and isinstance(v, dict) and isinstance(v.get("pricing"), dict)}


def load_catalogue(path: str) -> Catalogue:
    prices, st = _cached("catalogue", path, _parse_catalogue, None)
    if st is None:
        return Catalogue(None, None, "OpenRouter price list unavailable (Hermes cache file missing)")
    if prices is None:
        return Catalogue(None, None, "OpenRouter price list unavailable (Hermes cache file unreadable)")
    fetched = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).replace(microsecond=0)
    return Catalogue(prices, fetched.isoformat().replace("+00:00", "Z"), None)


def _decimal(v: Any) -> Optional[Decimal]:
    """A non-negative finite Decimal from a decimal string (or int); None otherwise.
    Floats are refused: they would not be exact."""
    if isinstance(v, bool) or not isinstance(v, (str, int)):
        return None
    if isinstance(v, str) and len(v) > _PRICE_TEXT_MAX:
        return None
    try:
        d = Decimal(v.strip() if isinstance(v, str) else v)
        if not d.is_finite() or d < 0:
            return None
        # DR-6: an absurd exponent (1e999999, 1e-999999) would overflow or format to
        # megabytes; such a price is skipped, never a 500.
        if d and not (_PRICE_EXP_MIN <= d.adjusted() <= _PRICE_EXP_MAX):
            return None
    except DecimalException:
        return None
    return d


def fmt(d: Decimal) -> str:
    """Exact plain decimal string, no exponent, no trailing zeros: 5, 0.075, 25, 0."""
    s = format(d.normalize(), "f")
    return "0" if s in ("-0", "0E0") else s


def per_million(v: Any) -> Optional[str]:
    d = _decimal(v)
    return None if d is None else fmt(d * PER_MILLION)


def _price(pricing: dict) -> tuple[Optional[dict], Optional[str]]:
    try:
        return _price_unchecked(pricing)
    except DecimalException:  # DR-6: belt and braces; a bad price is skipped, not a 500
        return None, "OpenRouter lists no price for this model"


def _price_unchecked(pricing: dict) -> tuple[Optional[dict], Optional[str]]:
    inp, out = _decimal(pricing.get("prompt")), _decimal(pricing.get("completion"))
    if inp is None or out is None:
        neg = any(isinstance(pricing.get(k), str) and pricing[k].strip().startswith("-")
                  for k in ("prompt", "completion"))
        return None, ("OpenRouter lists a variable price for this model" if neg
                      else "OpenRouter lists no price for this model")
    request = _decimal(pricing.get("request"))
    return {
        "currency": "USD",
        "unit": "per_million_tokens",
        "input": fmt(inp * PER_MILLION),
        "output": fmt(out * PER_MILLION),
        "cache_read": per_million(pricing.get("input_cache_read")),
        "cache_write": per_million(pricing.get("input_cache_write")),
        "request": fmt(request) if request is not None else None,
    }, None


def annotate(choices: list[dict], config_path: str, catalogue_file: str) -> tuple[list[dict], dict]:
    """model_choices() items (order kept) + provider/price/price_status/price_note,
    and the top-level `pricing` block."""
    routes, cat = load_routes(config_path), load_catalogue(catalogue_file)
    out, known = [], 0
    for c in choices:
        if c.get("default"):  # data[0]: the config `model` section, not a route
            model, provider = routes.primary_model or c.get("root") or c["id"], routes.primary_provider
        else:
            model, provider = routes.routes.get(c["id"], (None, None))
        price, note = None, None
        if provider is None:
            note = "No provider for this model in the Hermes config"
        elif provider != PRICED_PROVIDER:
            note = f"No price data for provider {provider}"
        elif cat.prices is None:
            note = cat.error
        elif model is None or model not in cat.prices:
            note = "Model not in the OpenRouter price list"
        else:
            price, note = _price(cat.prices[model])
        known += price is not None
        out.append({**c, "provider": provider, "price": price,
                    "price_status": "known" if price is not None else "unknown",
                    "price_note": note})
    pricing = {"basis": BASIS, "label": LABEL, "fetched_at": cat.fetched_at,
               "known": known, "unknown": len(out) - known}
    return out, pricing
