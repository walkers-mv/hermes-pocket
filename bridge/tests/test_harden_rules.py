"""HARDEN R1: Block rules (config.yaml command_denylist) vs Hermes's S5 capability.
/health `rules`, /agent/status red alert, ONE push alert per enforced -> not transition.
Fake Hermes only; the config is a tmp copy of the structure-only fixture."""

from __future__ import annotations

import logging
from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from conftest import auth
from test_w3b import FIXTURE, FakeW3, TURNS
from hermes_mobile_bridge import rules
from hermes_mobile_bridge.app import create_app

pytestmark = pytest.mark.anyio

SECRET_DENY = "rm -rf /srv/secret-PURPLE-*"


def with_deny(text: str, globs: list[str]) -> str:
    items = "".join(f"- '{g}'\n" for g in globs)
    return text + (f"command_denylist:\n{items}" if globs else "command_denylist: []\n")


@pytest.fixture
def config_file(tmp_path) -> Path:
    p = tmp_path / "hermes-copy" / "config.yaml"
    p.parent.mkdir()
    p.write_text(with_deny(FIXTURE.read_text(), [SECRET_DENY, "dd *"]))
    return p


@pytest.fixture
def settings(settings, config_file, tmp_path):
    return replace(settings, chat_path="runs", hermes_config_path=str(config_file),
                   config_backup_dir=str(tmp_path / "backups"))


@pytest.fixture
def hermes(fake) -> FakeW3:
    h = FakeW3(fake)
    h.add("default", "s1", TURNS)
    return h


@pytest.fixture
def app(settings, store, hermes, push):
    return create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)


@pytest.fixture
def bridge(app):
    return app.state.bridge


def caps_down(orig):
    async def call(self, request):
        if request.url.path == "/v1/capabilities":
            raise httpx.ConnectError("down")
        return await orig(self, request)
    return call


async def health_rules(client, token):
    r = await client.get("/health", headers=auth(token))
    assert r.status_code == 200, r.text
    return r.json()["rules"]


def alerts(store):
    return [r for r in store.conn.execute("SELECT * FROM notifications WHERE kind='alert'").fetchall()]


# ------------------------------------------------------------- pure states
def test_enforcement_states(config_file, tmp_path):
    caps_s5 = {"features": {"approval_rules": {"deny": True, "live_reload": True}}}
    caps_no = {"features": {}}
    assert rules.enforcement(caps_s5, str(config_file))["state"] == "enforced"
    st = rules.enforcement(caps_no, str(config_file))
    assert st["state"] == "not_enforced" and st["enforced"] is False and st["deny_rules"] == 2
    assert "S5" in st["reason"] and "PURPLE" not in st["reason"]
    assert rules.enforcement(None, str(config_file))["enforced"] is None
    assert rules.enforcement({"features": {"approval_rules": {"deny": False}}}, str(config_file))["enforced"] is False
    empty = tmp_path / "e.yaml"
    empty.write_text(with_deny(FIXTURE.read_text(), []))
    assert rules.enforcement(caps_no, str(empty)) | {} == {
        "enforced": True, "state": "no_rules", "deny_rules": 0, "reason": "no Block rules configured"}
    assert rules.enforcement(caps_no, str(tmp_path / "missing.yaml"))["state"] == "no_rules"
    bad = tmp_path / "bad.yaml"
    bad.write_text("command_denylist: [unclosed\n")
    assert rules.enforcement(caps_no, str(bad))["state"] == "unknown"


# ------------------------------------------------------------- routes
async def test_enforced_state_in_health_and_status(client, pair_device, push, store):
    token = await pair_device()
    r = await health_rules(client, token)
    assert r["enforced"] is True and r["state"] == "enforced" and r["deny_rules"] == 2
    st = (await client.get("/agent/status", headers=auth(token))).json()
    assert st["rules"]["enforced"] is True and st["alerts"] == []
    assert alerts(store) == []


async def test_not_enforced_is_red_and_alerts_once(client, bridge, hermes, pair_device, push, store):
    token = await pair_device()
    await pair_device(user="partner")  # same default profile: also alerted
    await health_rules(client, token)  # enforced baseline
    hermes.s5 = False  # hermes update dropped S5
    r = await health_rules(client, token)
    assert r["enforced"] is False and r["state"] == "not_enforced" and "S5" in r["reason"]
    st = (await client.get("/agent/status", headers=auth(token))).json()
    assert st["rules"]["enforced"] is False
    assert st["alerts"] == [{"id": "rules_not_enforced", "level": "red", "title": "Block rules NOT enforced",
                             "detail": r["reason"]}]
    for _ in range(3):  # still broken: no more alerts
        await health_rules(client, token)
    await bridge.notifier.flush()
    got = alerts(store)
    assert len(got) == 2 and {a["title"] for a in got} == {"Block rules NOT enforced"}
    assert [c["kind"] for c in push.calls] == ["alert", "alert"]


async def test_transition_dedupe_across_recovery_and_outage(client, bridge, hermes, pair_device, push, store):
    token = await pair_device()
    hermes.s5 = False
    await health_rules(client, token)
    assert len(alerts(store)) == 1
    # Hermes down (gateway restarting): unknown, no change, no alert.
    orig = FakeW3.__call__
    FakeW3.__call__ = caps_down(orig)
    try:
        bridge.caps = None
        r = await health_rules(client, token)
        assert r["enforced"] is None and r["state"] == "unknown"
    finally:
        FakeW3.__call__ = orig
    await health_rules(client, token)  # back, still not enforced: same episode
    assert len(alerts(store)) == 1
    hermes.s5 = True  # patches re-applied
    assert (await health_rules(client, token))["enforced"] is True
    hermes.s5 = False  # dropped again: a new transition, a new alert
    await health_rules(client, token)
    assert len(alerts(store)) == 2


async def test_restart_while_not_enforced_does_not_re_alert(client, hermes, pair_device, store, settings, push):
    token = await pair_device()
    hermes.s5 = False
    await health_rules(client, token)
    assert len(alerts(store)) == 1
    app2 = create_app(settings, store=store, upstream_transport=httpx.MockTransport(hermes), push_sender=push)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://b2") as c2:
        assert (await health_rules(c2, token))["enforced"] is False
    assert len(alerts(store)) == 1


async def test_first_check_already_not_enforced_alerts(client, hermes, pair_device, store):
    hermes.s5 = False
    token = await pair_device()
    await health_rules(client, token)
    assert len(alerts(store)) == 1


async def test_no_rules_never_alerts(client, hermes, pair_device, store, config_file):
    config_file.write_text(with_deny(FIXTURE.read_text(), []))
    hermes.s5 = False
    token = await pair_device()
    r = await health_rules(client, token)
    assert r == {"enforced": True, "state": "no_rules", "reason": "no Block rules configured", "deny_rules": 0}
    assert alerts(store) == []


async def test_rules_status_logs_and_alerts_carry_no_globs(client, hermes, pair_device, store, caplog):
    caplog.set_level(logging.DEBUG)
    hermes.s5 = False
    token = await pair_device()
    body = (await client.get("/health", headers=auth(token))).text
    assert "PURPLE" not in body and "PURPLE" not in caplog.text
    assert all("PURPLE" not in a["body"] for a in alerts(store))


def test_swap_flag_reports_only_real_changes(store):
    assert store.get_flag("x") is None
    assert store.swap_flag("x", "a") is True
    assert store.swap_flag("x", "a") is False
    assert store.swap_flag("x", "b") is True and store.get_flag("x") == "b"
