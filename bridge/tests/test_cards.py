"""Contract tests for server-driven cards (docs/design/server-driven-cards.md)."""

import json
import logging
from dataclasses import replace
from pathlib import Path

import pytest

from conftest import auth, parse_sse
from hermes_mobile_bridge.artifacts import CSP
from hermes_mobile_bridge.cards import Registry, StreamFilter, from_fence, parse_caps, strip_text
from hermes_mobile_bridge.cards.model import downgrade, validate
from hermes_mobile_bridge.cards.render import page

pytestmark = pytest.mark.anyio

FIX = Path(__file__).resolve().parents[2] / "docs" / "design" / "fixtures"
HA_INPUT = json.loads((FIX / "ha-device.template-input.json").read_text())
HA_EXPANDED = json.loads((FIX / "ha-device.expanded.json").read_text())
SINK = json.loads((FIX / "kitchen-sink.json").read_text())
APP = "1.2.0; cards=1; render=html; actions=open_artifact,reply,prefill,copy"
NATIVE = ("1.2.0; cards=1; nodes=stack,row,text,stat,badge,kv,list,progress,table,callout,divider,image; "
          "actions=open_artifact,reply,prefill,copy")
FENCE = "```hermes-card\n" + json.dumps(HA_INPUT) + "\n```\n"


def fence_card(doc, **kw):
    return from_fence(json.dumps(doc) if not isinstance(doc, str) else doc, session_id="s", index=0,
                      registry=Registry(), artifact_exists=kw.get("exists", lambda a: False))


@pytest.fixture
def settings(settings, tmp_path):
    (tmp_path / "artifacts" / "default").mkdir(parents=True)
    return replace(settings, artifacts_dir=str(tmp_path / "artifacts"))


# ----------------------------------------------------------------- schema
def test_ha_device_expansion_equals_shared_fixture():
    card, err = fence_card(HA_INPUT)
    assert err is None
    assert {**card, "id": HA_EXPANDED["id"]} == HA_EXPANDED


def test_ha_device_optional_slots_and_tone_mapping():
    data = {"entity_id": "lock.front", "name": "Front door", "state": "unavailable"}
    card, err = fence_card({"v": 1, "template": "ha-device", "data": data})  # bare name → newest
    assert err is None and card["tone"] == "warn"
    assert card["body"] == [
        {"type": "row", "gap": "s", "align": "center",
         "children": [{"type": "badge", "text": "unavailable", "tone": "warn"}]},
        {"type": "text", "text": "lock.front", "style": "caption"}]
    assert "actions" not in card and card["fallback"] == {"text": "Front door: unavailable"}
    card, _ = fence_card({"v": 1, "template": "ha-device@1", "data": {**data, "state": "closed"}})
    assert card["tone"] == "neutral"


def test_kitchen_sink_validates_and_handles_unknown_nodes():
    card = validate(SINK, author="agent", card_id="c1", artifact_exists=lambda a: a == "coffee-month.html")
    types = [n["type"] for n in card["body"]]
    assert "future-node" not in types and "another-future-node" not in types
    # future-node had a fallback (kept, as a caption); another-future-node had none (dropped).
    assert card["body"][-1] == {"type": "text", "text": "fallback for an unknown node", "style": "caption"}
    assert len(card["body"]) == len(SINK["body"]) - 1
    assert [b["action"]["type"] for b in card["actions"]] == ["open_artifact", "reply", "prefill", "copy"]
    # open_artifact to an artifact this user doesn't have: the button is dropped.
    card = validate(SINK, author="agent", card_id="c1", artifact_exists=lambda a: False)
    assert [b["id"] for b in card["actions"]] == ["b1", "b2", "b3"]


@pytest.mark.parametrize("mutate,code", [
    (lambda c: c["actions"].append({"label": "Go", "action": {"type": "approve", "approval": "a", "choice": "once"}}),
     "privileged_action"),
    (lambda c: c["actions"].append({"label": "Go", "action": {"type": "open_session", "session": "x"}}),
     "privileged_action"),
    (lambda c: c["actions"].append({"label": "Approve", "style": "danger", "action": {"type": "reply", "text": "yes"}}),
     "consent_lookalike"),
    (lambda c: c["actions"].extend([{"label": f"x{i}", "action": {"type": "copy", "text": "x"}} for i in range(6)]),
     "too_many_buttons"),
    (lambda c: c["body"].append({"type": "text", "text": "x" * 20000}), "too_big"),
    (lambda c: c["body"].extend([{"type": "divider"}] * 201), "too_many_nodes"),
    (lambda c: c.update(body=[_deep(9)]), "too_deep"),
    (lambda c: c["body"].append({"type": "image", "src": "https://evil.example/x.png", "alt": "x"}),
     "image_not_data_uri"),
    (lambda c: c.update(v=2), "bad_version"),
])
def test_invalid_cards_become_placeholders(mutate, code):
    doc = json.loads(json.dumps(SINK))
    mutate(doc)
    card, err = fence_card(doc)
    assert err == code
    assert card["kind"] == "invalid" and card["body"][0]["text"] == "A card couldn't be shown."


def _deep(n):
    node = {"type": "text", "text": "x"}
    for _ in range(n):
        node = {"type": "stack", "children": [node]}
    return node


def test_unknown_template_degrades_to_plain_text():
    card, err = fence_card({"v": 1, "template": "timer@9", "data": {"label": "Pasta", "minutes": 9,
                                                                       "nested": {"x": 1}}})
    assert err == "unknown_template"
    assert card["kind"] == "text" and card["body"][0]["text"] == "Label: Pasta\nMinutes: 9"


def test_bad_json_and_template_slot_errors():
    assert fence_card("{not json")[1] == "bad_json"
    assert fence_card({"v": 1, "template": "ha-device@1", "data": {"name": "x"}})[1] == "slot_missing"
    too_many = {**HA_INPUT["data"], "actions": [{"label": "a", "reply": "b"}] * 4}
    assert fence_card({"v": 1, "template": "ha-device@1", "data": too_many})[1] == "slot_too_many"


def test_card_ids_are_stable_and_distinct():
    a, _ = from_fence(json.dumps(HA_INPUT), session_id="s", index=0, registry=Registry(), artifact_exists=lambda a: False)
    b, _ = from_fence(json.dumps(HA_INPUT) + "\n", session_id="s", index=0, registry=Registry(), artifact_exists=lambda a: False)
    c, _ = from_fence(json.dumps(HA_INPUT), session_id="s", index=1, registry=Registry(), artifact_exists=lambda a: False)
    assert a["id"] == b["id"] != c["id"] and a["id"].startswith("c_")


# --------------------------------------------------------------- fences
def test_stream_filter_never_leaks_a_split_fence():
    text = "Kitchen is on.\n\n" + FENCE + "Anything else?\n```python\nx = 1\n```\n"
    clean, found = strip_text(text)
    assert clean == "Kitchen is on.\n\nAnything else?\n```python\nx = 1\n```\n"
    assert [f.kind for f in found] == ["card"]
    for size in (1, 2, 3, 5, 13, 64):
        f = StreamFilter()
        chunks = [f.feed(text[i:i + size]) for i in range(0, len(text), size)] + [f.flush()]
        assert "".join(c[0] for c in chunks) == clean
        assert all("hermes-card" not in c[0] and "light.kitchen" not in c[0] for c in chunks)


def test_downgrade_for_a_native_app_uses_fallbacks():
    card, _ = fence_card(HA_INPUT)
    caps = parse_caps(NATIVE)  # no "chart" declared
    shaped = downgrade(card, caps)
    assert shaped["body"][2] == HA_EXPANDED["body"][2]["fallback"]
    caps = replace(caps, nodes=frozenset({"text"}))  # can't draw the card at all
    shaped = downgrade(card, caps)
    assert shaped["body"] == [{"type": "text", "text": "Kitchen light: On"}] and "actions" not in shaped


def test_caps_parsing():
    assert parse_caps(None) is None
    c = parse_caps(APP)
    assert c.enabled and c.render == "html" and "chart" in c.nodes and "approve" not in c.actions
    assert not parse_caps("1.1.0").enabled


# ------------------------------------------------------------- end to end
async def test_stream_card_event_and_clean_text(client, fake, pair_device):
    text = "Kitchen is on.\n" + FENCE + "Done."
    fake.final = text
    fake.deltas = [text[i:i + 7] for i in range(0, len(text), 7)]
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP},
                          json={"message": "kitchen?"})
    events = [e for e in parse_sse(r.text) if not e["comment"]]
    streamed = "".join(e["data"]["delta"] for e in events if e["event"] == "assistant.delta")
    assert streamed == "Kitchen is on.\nDone."
    assert all("hermes-card" not in e["data"]["delta"] for e in events if e["event"] == "assistant.delta")
    completed = next(e for e in events if e["event"] == "assistant.completed")
    assert completed["data"]["content"] == "Kitchen is on.\nDone."
    run = next(e for e in events if e["event"] == "run.completed")
    assert run["data"]["messages"][0]["content"] == "Kitchen is on.\nDone."
    cards = [e for e in events if e["event"] == "card"]
    assert len(cards) == 1  # once, from the deltas; not repeated at assistant.completed
    ev = cards[0]
    assert ev["id"] is None and "seq" not in ev["data"] and isinstance(ev["data"]["after_seq"], int)
    card = ev["data"]["card"]
    assert card["kind"] == "ha-device" and card["text"] == "Kitchen light: On"
    assert card["render"]["url"].startswith("/c/") and card["render"]["height"] > 60
    # The card event comes before the text that followed the fence.
    names = [e["event"] for e in events]
    assert names.index("card") < len(names) - 1 - names[::-1].index("assistant.delta")


async def test_old_app_gets_clean_text_and_no_cards(client, fake, pair_device):
    fake.final = "Here.\n" + FENCE
    fake.deltas = [fake.final]
    fake.history = [{"id": 1, "role": "assistant", "content": fake.final}]
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    events = [e for e in parse_sse(r.text) if not e["comment"]]
    assert not [e for e in events if e["event"] == "card"]
    assert next(e for e in events if e["event"] == "assistant.completed")["data"]["content"] == "Here.\n"
    sent = fake.last_turn()["json"]
    assert "hermes-card" not in sent.get("system_message", "")  # old apps aren't offered cards
    msgs = (await client.get("/sessions/s1/messages", headers=auth(token))).json()["data"]
    assert msgs[0]["content"] == "Here.\n" and "cards" not in msgs[0]


async def test_card_capable_app_gets_prompt_history_cards_and_rendered_page(client, fake, pair_device):
    fake.history = [{"id": 1, "role": "assistant", "content": "Light:\n" + FENCE},
                    {"id": 2, "role": "user", "content": FENCE}]
    token = await pair_device()
    await client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP}, json={"message": "x"})
    prompt = fake.last_turn()["json"]["system_message"]
    assert "```hermes-card" in prompt and "ha-device@1" in prompt and "never invent state" in prompt.lower()

    msgs = (await client.get("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP})).json()["data"]
    assert msgs[0]["content"] == "Light:\n" and msgs[0]["cards"][0]["kind"] == "ha-device"
    assert msgs[1]["content"] == FENCE and "cards" not in msgs[1]  # user text is never touched

    url = msgs[0]["cards"][0]["render"]["url"]
    page_r = await client.get(url)  # no Authorization: the signed URL is the credential
    assert page_r.status_code == 200 and page_r.headers["content-type"].startswith("text/html")
    assert page_r.headers["content-security-policy"] == CSP
    body = page_r.text
    assert "Kitchen light" in body and 'href="hermes-action:b0"' in body and "/kit/v1/hermes.css" in body
    assert (await client.get(url.rstrip("/"))).status_code == 308
    assert (await client.get(url[:-3] + "xx/")).status_code == 403


async def test_card_url_scoped_to_device_profile(client, fake, store, pair_device, app):
    fake.history = [{"id": 1, "role": "assistant", "content": FENCE}]
    alice = await pair_device()
    await pair_device("guest", "guest")
    msgs = (await client.get("/sessions/s1/messages", headers={**auth(alice), "X-Hermes-App": APP})).json()["data"]
    card_id = msgs[0]["cards"][0]["id"]
    guest = [d for d in store.list_devices() if d["user"] == "guest"][0]
    forged, _ = app.state.bridge.artifacts.sign(guest["id"], "card:" + card_id)
    assert (await client.get(f"/c/{forged}/")).status_code == 404
    # An artifact token can't open a card, and vice versa.
    art_tok, _ = app.state.bridge.artifacts.sign(guest["id"], card_id)
    assert (await client.get(f"/c/{art_tok}/")).status_code == 403


async def test_media_line_becomes_artifact_card(client, fake, settings, pair_device):
    art = Path(settings.artifacts_dir) / "default" / "steps.html"
    art.write_text("<title>Steps this week</title>x")
    fake.final = f"Built it.\nMEDIA:{art}\n"
    fake.deltas = [fake.final[:12], fake.final[12:]]
    token = await pair_device()
    r = await client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP},
                          json={"message": "x"})
    events = [e for e in parse_sse(r.text) if not e["comment"]]
    assert "".join(e["data"]["delta"] for e in events if e["event"] == "assistant.delta") == "Built it.\n"
    card = next(e for e in events if e["event"] == "card")["data"]["card"]
    assert card["kind"] == "artifact" and card["author"] == "bridge" and card["title"] == "Steps this week"
    assert card["actions"][0]["action"] == {"type": "open_artifact", "artifact": "steps.html"}
    assert [e["event"] for e in events].count("artifact.created") == 1  # kept for old apps


def test_rendered_html_escapes_everything():
    evil = {**HA_INPUT, "data": {**HA_INPUT["data"], "name": "<script>alert(1)</script>",
                                  "attributes": [{"k": "<img src=x onerror=alert(1)>", "v": '"><b>'}]}}
    card, err = fence_card(evil)
    assert err is None
    html = page(card)
    assert "<script>alert" not in html and "<img src=x" not in html and "&lt;script&gt;" in html
    assert html.count("<script") == 2  # the kit's hermes.js and the fixed height snippet only


async def test_health_lists_card_templates(client, pair_device):
    token = await pair_device()
    body = (await client.get("/health", headers=auth(token))).json()
    assert body["cards"] == {"schema": 1, "templates": ["ha-device@1"]}


async def test_card_content_never_logged(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    fake.final = "x\n" + FENCE
    fake.deltas = [fake.final]
    token = await pair_device()
    await client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP}, json={"message": "x"})
    records = [r for r in caplog.records if not (r.name.startswith("httpx") and "http://bridge/" in r.getMessage())]
    text = "\n".join(r.getMessage() for r in records)
    assert "card session=s1 kind=ha-device author=agent" in text
    for secret in ("Kitchen light", "light.kitchen", "Turn off the kitchen light", "2700 K"):
        assert secret not in text, secret


def test_card_tone_does_not_recolour_its_text():
    # Live render: the card's t-ok class matched the text-tone rule, turning everything green.
    import re
    card, _ = fence_card(HA_INPUT)
    html = page(card)
    assert 'class="hc t-ok"' in html
    css_rules = re.findall(r"(\.[a-z-]+)\{color:var\(--h-ok\)\}", html)
    assert ".t-ok" not in css_rules and ".tt-ok" in css_rules


# --------------------------------------------- history: artifact cards (bug: vanished on refresh)
def _art(settings, name="steps.html"):
    art = Path(settings.artifacts_dir) / "default" / name
    art.write_text("<title>Steps this week</title>x")
    return art


@pytest.mark.parametrize("caps", [APP, None], ids=["card-app", "no-caps-header"])
async def test_history_media_artifact_has_cards_entry(client, fake, settings, pair_device, caps):
    art = _art(settings)
    fake.history = [{"id": 54408, "role": "assistant", "content": f"Built it.\nMEDIA:{art}\n"}]
    token = await pair_device()
    headers = {**auth(token), **({"X-Hermes-App": caps} if caps else {})}
    msg = (await client.get("/sessions/s1/messages", headers=headers)).json()["data"][0]
    assert msg["content"] == "Built it.\n"
    assert [a["id"] for a in msg["artifacts"]] == ["steps.html"]  # kept, additive
    [card] = msg["cards"]
    assert card["kind"] == "artifact" and card["author"] == "bridge"
    assert card["artifact"] == {"id": "steps.html", "url": "/artifacts/steps.html"}
    assert card["text"] == "Artifact: Steps this week"
    # Same id the live stream used, so a client merges rather than duplicates.
    fake.final = f"Built it.\nMEDIA:{art}\n"
    r = await client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP},
                          json={"message": "x"})
    live = next(e for e in parse_sse(r.text) if e["event"] == "card")["data"]["card"]
    assert live["id"] == card["id"]
    assert ("render" in card) == (caps is not None)  # signed page only for apps that render html


async def test_history_fence_only_gives_exactly_one_card(client, fake, settings, pair_device):
    fake.history = [{"id": 1, "role": "assistant", "content": "Light:\n" + FENCE}]
    token = await pair_device()
    msg = (await client.get("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP})).json()["data"][0]
    assert [c["kind"] for c in msg["cards"]] == ["ha-device"]
    assert "artifacts" not in msg


async def test_history_fence_and_media_no_double_count(client, fake, settings, pair_device):
    art = _art(settings)
    # Whole-line MEDIA plus a second mid-line mention of the same artifact, plus a fence.
    content = f"Light:\n{FENCE}See MEDIA:{art} too.\nMEDIA:{art}\n"
    fake.history = [{"id": 1, "role": "assistant", "content": content}]
    token = await pair_device()
    msg = (await client.get("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APP})).json()["data"][0]
    kinds = [c["kind"] for c in msg["cards"]]
    assert sorted(kinds) == ["artifact", "ha-device"]
    assert len({c["id"] for c in msg["cards"]}) == 2


async def test_history_media_outside_artifacts_dir_no_card_logs_info(client, fake, settings, pair_device,
                                                                     tmp_path, caplog):
    outside = tmp_path / "elsewhere" / "secret-report.html"
    outside.parent.mkdir()
    outside.write_text("<title>x</title>")
    fake.history = [{"id": 1, "role": "assistant", "content": f"Done.\nMEDIA:{outside}\n"}]
    token = await pair_device()
    caplog.set_level(logging.INFO, logger="hermes_mobile_bridge")
    for caps in (APP, None):
        headers = {**auth(token), **({"X-Hermes-App": caps} if caps else {})}
        msg = (await client.get("/sessions/s1/messages", headers=headers)).json()["data"][0]
        assert "cards" not in msg and "artifacts" not in msg
        assert f"MEDIA:{outside}" in msg["content"]  # not an artifact: left as text, not hidden
    hits = [r for r in caplog.records if "media_outside_artifacts=1" in r.getMessage()]
    assert hits and all(r.levelno == logging.INFO for r in hits)
    assert not [r for r in caplog.records if "secret-report" in r.getMessage()]  # count only, no path
