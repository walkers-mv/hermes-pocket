"""MP: GET /models prices. Fake Hermes + a temp config.yaml + a temp OpenRouter
catalogue; never the real ~/.hermes, no network."""

from __future__ import annotations

import json
import logging
import os
from dataclasses import replace
from decimal import Decimal

import httpx
import pytest

from conftest import auth
from hermes_mobile_bridge import model_prices
from hermes_mobile_bridge.app import create_app
from test_commands import TURNS, FakeS1

pytestmark = pytest.mark.anyio

CONFIG = """\
model:
  default: deepseek-v4.1-flash:1017
  provider: ollama-cloud
  base_url: https://ollama.example/v1
platforms:
  api_server:
    extra:
      model_routes:
        free-one: {model: vendor/free-one, provider: openrouter}
        haiku: {model: anthropic/claude-haiku-9, provider: openrouter}
        cloud-big: {model: big:1t, provider: ollama-cloud}
        sonnet: {model: anthropic/claude-sonnet-9, provider: openrouter}
        missing: {model: vendor/not-listed, provider: openrouter}
"""

CATALOGUE = {
    "vendor/free-one": {"name": "Free", "pricing": {"prompt": "0", "completion": "0"}},
    "anthropic/claude-haiku-9": {"name": "Haiku", "context_length": 200000, "pricing": {
        "prompt": "0.000001", "completion": "0.000005", "input_cache_read": "0.0000001",
        "input_cache_write": "0.00000125"}},
    "anthropic/claude-sonnet-9": {"name": "Sonnet", "pricing": {
        "prompt": "0.000003", "completion": "0.000025", "request": "0.0004",
        "input_cache_read": "0.000000075"}},
    # Aliases are never looked up: a catalogue entry named like an alias must not match.
    "haiku": {"pricing": {"prompt": "9", "completion": "9"}},
    "openrouter/auto": {"pricing": {"prompt": "-1", "completion": "-1"}},
}

MODELS = [
    {"id": "deepseek-v4.1-flash:1017", "object": "model", "root": "deepseek-v4.1-flash:1017", "parent": None},
    {"id": "free-one", "object": "model", "root": "vendor/free-one", "parent": "deepseek-v4.1-flash:1017"},
    {"id": "haiku", "object": "model", "root": "anthropic/claude-haiku-9", "parent": "deepseek-v4.1-flash:1017"},
    {"id": "cloud-big", "object": "model", "root": "big:1t", "parent": "deepseek-v4.1-flash:1017"},
    {"id": "sonnet", "object": "model", "root": "anthropic/claude-sonnet-9", "parent": "deepseek-v4.1-flash:1017"},
    {"id": "missing", "object": "model", "root": "vendor/not-listed", "parent": "deepseek-v4.1-flash:1017"},
]


@pytest.fixture
def files(tmp_path):
    cfg, cat = tmp_path / "config.yaml", tmp_path / "cache" / "openrouter_model_metadata.json"
    cat.parent.mkdir()
    cfg.write_text(CONFIG)
    cat.write_text(json.dumps(CATALOGUE))
    os.utime(cat, (1_764_806_400, 1_764_806_400))  # 2025-12-04T00:00:00Z
    return cfg, cat


@pytest.fixture
def settings(settings, files):
    cfg, cat = files
    return replace(settings, chat_path="runs", hermes_config_path=str(cfg), openrouter_catalogue_path=str(cat))


@pytest.fixture
def hermes(fake) -> FakeS1:
    h = FakeS1(fake, models=[dict(m) for m in MODELS])
    h.add("default", "s1", TURNS)
    return h


@pytest.fixture
def app(settings, store, hermes, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)


async def get_models(client, pair_device):
    token = await pair_device()
    r = await client.get("/models", headers=auth(token))
    assert r.status_code == 200
    return r.json()


def by_id(body):
    return {m["id"]: m for m in body["data"]}


# ----------------------------------------------------------------- unit: maths
@pytest.mark.parametrize("per_token,want", [
    ("0.000005", "5"), ("0.000000075", "0.075"), ("0.000025", "25"), ("0", "0"), ("0.0", "0"),
    ("0.00000125", "1.25"), ("0.0001", "100"), ("0.000000000001", "0.000001"), (0, "0")])
def test_per_million_is_exact_decimal(per_token, want):
    assert model_prices.per_million(per_token) == want
    assert Decimal(want) == Decimal(str(per_token)) * 1_000_000


@pytest.mark.parametrize("bad", ["-1", "abc", "", None, 1.5, True, "NaN", "Infinity", {}])
def test_per_million_refuses_non_prices(bad):
    assert model_prices.per_million(bad) is None


# ------------------------------------------------------------------ the route
async def test_known_openrouter_prices_are_exact_strings(client, pair_device):
    m = by_id(await get_models(client, pair_device))
    assert m["haiku"]["provider"] == "openrouter"
    assert m["haiku"]["price_status"] == "known" and m["haiku"]["price_note"] is None
    assert m["haiku"]["price"] == {"currency": "USD", "unit": "per_million_tokens", "input": "1", "output": "5",
                                   "cache_read": "0.1", "cache_write": "1.25", "request": None}
    assert m["sonnet"]["price"] == {"currency": "USD", "unit": "per_million_tokens", "input": "3", "output": "25",
                                    "cache_read": "0.075", "cache_write": None, "request": "0.0004"}


async def test_alias_is_priced_by_its_route_model_not_its_name(client, pair_device):
    m = by_id(await get_models(client, pair_device))["haiku"]
    assert m["price"]["input"] == "1"  # anthropic/claude-haiku-9, not the "haiku" catalogue entry (9e6)


async def test_ollama_cloud_route_and_primary_are_unknown_with_a_note(client, pair_device):
    m = by_id(await get_models(client, pair_device))
    for mid in ("cloud-big", "deepseek-v4.1-flash:1017"):
        assert m[mid]["provider"] == "ollama-cloud"
        assert m[mid]["price"] is None and m[mid]["price_status"] == "unknown"
        assert m[mid]["price_note"] == "No price data for provider ollama-cloud"


async def test_primary_on_openrouter_is_priced_from_the_config_model_section(client, pair_device, files):
    cfg, _ = files
    cfg.write_text(CONFIG.replace("default: deepseek-v4.1-flash:1017\n  provider: ollama-cloud",
                                  "default: anthropic/claude-haiku-9\n  provider: openrouter"))
    m = by_id(await get_models(client, pair_device))["deepseek-v4.1-flash:1017"]
    assert m["default"] is True and m["provider"] == "openrouter"
    assert m["price_status"] == "known" and (m["price"]["input"], m["price"]["output"]) == ("1", "5")


async def test_order_and_existing_fields_are_unchanged(client, pair_device):
    body = await get_models(client, pair_device)
    assert [m["id"] for m in body["data"]] == [m["id"] for m in MODELS]
    for got, src in zip(body["data"], MODELS):
        assert list(got)[:3] == ["id", "root", "default"]
        assert (got["id"], got["root"], got["default"]) == (src["id"], src["root"], src["parent"] is None)
        assert set(got) == {"id", "root", "default", "provider", "price", "price_status", "price_note"}
    assert body["object"] == "list" and body["selectable"]["available"] is True


async def test_order_is_server_order_even_when_prices_are_not_ascending(client, hermes, pair_device):
    hermes.models = [MODELS[0], MODELS[4], MODELS[1], MODELS[3], MODELS[2]]  # sonnet before free
    body = await get_models(client, pair_device)
    assert [m["id"] for m in body["data"]] == ["deepseek-v4.1-flash:1017", "sonnet", "free-one", "cloud-big",
                                               "haiku"]


async def test_zero_is_a_known_price(client, pair_device):
    m = by_id(await get_models(client, pair_device))["free-one"]
    assert m["price_status"] == "known" and m["price"]["input"] == "0" and m["price"]["output"] == "0"


async def test_model_missing_from_catalogue_is_unknown(client, pair_device):
    m = by_id(await get_models(client, pair_device))["missing"]
    assert m["provider"] == "openrouter" and m["price"] is None and m["price_status"] == "unknown"
    assert m["price_note"] == "Model not in the OpenRouter price list"


async def test_variable_and_missing_openrouter_prices_are_unknown(client, hermes, pair_device, files):
    cfg, cat = files
    cfg.write_text(CONFIG.replace("vendor/not-listed", "openrouter/auto"))
    cat.write_text(json.dumps({**CATALOGUE, "vendor/free-one": {"pricing": {"prompt": "0"}}}))
    m = by_id(await get_models(client, pair_device))
    assert m["missing"]["price_note"] == "OpenRouter lists a variable price for this model"
    assert m["free-one"]["price"] is None and m["free-one"]["price_note"] == "OpenRouter lists no price for this model"


async def test_pricing_block(client, pair_device):
    body = await get_models(client, pair_device)
    assert body["pricing"] == {"basis": "openrouter_models_api",
                               "label": "OpenRouter list price (models API, cached by Hermes)",
                               "fetched_at": "2025-12-04T00:00:00Z", "known": 3, "unknown": 3}


async def test_missing_catalogue_is_all_unknown_not_an_error(client, pair_device, files):
    files[1].unlink()
    body = await get_models(client, pair_device)
    assert body["pricing"]["fetched_at"] is None
    assert (body["pricing"]["known"], body["pricing"]["unknown"]) == (0, 6)
    m = by_id(body)
    assert all(x["price"] is None and x["price_status"] == "unknown" for x in m.values())
    assert m["haiku"]["price_note"] == "OpenRouter price list unavailable (Hermes cache file missing)"
    assert m["cloud-big"]["price_note"] == "No price data for provider ollama-cloud"


@pytest.mark.parametrize("junk", [b"{not json", b"[1, 2]", b"\xff\xfe", b""])
async def test_corrupt_catalogue_is_all_unknown_not_an_error(client, pair_device, files, junk):
    files[1].write_bytes(junk)
    body = await get_models(client, pair_device)
    assert body["pricing"]["fetched_at"] is None and body["pricing"]["known"] == 0
    assert by_id(body)["haiku"]["price_note"] == "OpenRouter price list unavailable (Hermes cache file unreadable)"


@pytest.mark.parametrize("config", [None, "", "model: x\n", "platforms: [1]\n", ": : :\n  - [", "platforms:\n  api_server:\n    extra:\n      model_routes: 3\n"])
async def test_missing_config_routes_mean_provider_null_and_unknown(client, pair_device, files, config):
    cfg, _ = files
    if config is None:
        cfg.unlink()
    else:
        cfg.write_text(config)
    body = await get_models(client, pair_device)
    assert [m["id"] for m in body["data"]] == [m["id"] for m in MODELS]
    for m in body["data"]:
        assert m["provider"] is None and m["price"] is None and m["price_status"] == "unknown"
        assert m["price_note"] == "No provider for this model in the Hermes config"


async def test_cache_follows_file_changes(client, pair_device, files):
    _, cat = files
    assert by_id(await get_models(client, pair_device))["haiku"]["price"]["input"] == "1"
    new = {**CATALOGUE, "anthropic/claude-haiku-9": {"pricing": {"prompt": "0.000002", "completion": "0.00001"}}}
    cat.write_text(json.dumps(new))
    os.utime(cat, (1_764_892_800, 1_764_892_800))
    body = await get_models(client, pair_device)
    assert by_id(body)["haiku"]["price"]["input"] == "2" and body["pricing"]["fetched_at"] == "2025-12-05T00:00:00Z"


async def test_parsed_files_are_reused_while_unchanged(client, pair_device, files, monkeypatch):
    await get_models(client, pair_device)
    calls = []
    real = model_prices._parse_catalogue
    monkeypatch.setattr(model_prices, "_parse_catalogue", lambda d: calls.append(1) or real(d))
    await get_models(client, pair_device)
    assert calls == []


async def test_post_model_still_accepts_only_ids_from_hermes(client, hermes, pair_device):
    token = await pair_device()
    # A catalogue model id and a config route model that are not /v1/models ids are refused.
    for bad in ("anthropic/claude-haiku-9", "vendor/free-one", "openrouter/auto"):
        r = await client.post("/sessions/s1/model", headers=auth(token), json={"model": bad})
        assert r.status_code == 400 and r.json()["error"]["code"] == "unknown_model"
    r = await client.post("/sessions/s1/model", headers=auth(token), json={"model": "haiku"})
    assert r.status_code == 200 and r.json()["model"] == "haiku"
    # An alias that is priced in config but not served by Hermes is refused too.
    hermes.models = MODELS[:2]
    r = await client.post("/sessions/s1/model", headers=auth(token), json={"model": "sonnet"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "unknown_model"


async def test_logs_carry_no_paths_or_prices(client, pair_device, files, caplog):
    caplog.set_level(logging.DEBUG)
    await get_models(client, pair_device)
    text = caplog.text
    assert "anthropic/claude" not in text and "openrouter_model_metadata" not in text and "0.000005" not in text


# ------------------------------------------------- DR-6: absurd catalogue prices
@pytest.mark.parametrize("bad", ["1e999999", "1E+999999999", "1e-999999", "9" * 65, "1e7", "sNaN"])
def test_per_million_refuses_absurd_exponents(bad):
    assert model_prices.per_million(bad) is None


@pytest.mark.parametrize("bad", ["1e999999", "1e-999999", "1e400"])
async def test_absurd_catalogue_price_is_unknown_not_a_500(client, hermes, pair_device, files, bad):
    cfg, cat = files
    cat.write_text(json.dumps({**CATALOGUE, "vendor/free-one": {"pricing": {"prompt": bad, "completion": "0"}}}))
    m = by_id(await get_models(client, pair_device))  # asserts 200
    assert m["free-one"]["price"] is None and m["free-one"]["price_status"] == "unknown"
    assert m["missing"]["price_note"] == "Model not in the OpenRouter price list"  # the rest still annotated


async def test_absurd_optional_price_never_500s(client, hermes, pair_device, files):
    cfg, cat = files
    cat.write_text(json.dumps({**CATALOGUE, "vendor/free-one": {"pricing": {
        "prompt": "0", "completion": "0", "input_cache_read": "1e999999", "request": "1e-999999"}}}))
    m = by_id(await get_models(client, pair_device))["free-one"]
    assert m["price"]["input"] == "0" and m["price"]["cache_read"] is None and m["price"]["request"] is None
