"""Fix round F1-F3 (Codex final review): approval command completeness.

- Every approval item the phone sees (GET .../approval, GET /approvals, card.approval)
  carries `command_complete`: true only for a non-empty (after trim) command that no
  limit cut (approval_binding.COMMAND_MAX).
- POST .../approval `once` is refused 409 approval_incomplete for an incomplete or empty
  command; `deny` always works for a bound approval.
- A card that can't be built (or an oversized one) never ends the relay; the card keeps
  a Deny path and says why the command can't be approved here.
"""

from __future__ import annotations

import asyncio
import json
import logging

import pytest

from conftest import APPROVAL_ID, RUNS_ID, auth
from hermes_mobile_bridge import approval_binding as binding
from hermes_mobile_bridge.cards import model as card_model
from hermes_mobile_bridge.cards.model import MAX_CARD_BYTES, MAX_STR, approval_card
from test_runs_path import APPROVE_APP, approval_request, settings, upstream  # noqa: F401

pytestmark = pytest.mark.anyio
URL = f"/sessions/s1/runs/{RUNS_ID}/approval"
MAX = binding.COMMAND_MAX


def cmd_of(n: int) -> str:
    return ("echo " + "x" * n)[:n]


# ------------------------------------------------------------------ the rule
@pytest.mark.parametrize("n,complete", [(1, True), (MAX - 1, True), (MAX, True), (MAX + 1, False), (3 * MAX, False)])
def test_command_complete_at_the_limit(n, complete):
    e = binding.pending_entry({"command": cmd_of(n)}, approval_id=APPROVAL_ID, index=1, expires_at=9)
    assert e["command_complete"] is complete
    assert len(e["command"]) == min(n, MAX)  # kept cut, but flagged: never silently


@pytest.mark.parametrize("req", [{}, {"command": ""}, {"command": "   \n\t"}, {"command": None}, {"command": 7},
                                 {"description": "Update the application"},
                                 {"command": " ", "description": "Update the application"}])
def test_missing_blank_and_description_only_are_incomplete(req):
    e = binding.pending_entry(req, approval_id=APPROVAL_ID, index=1, expires_at=9)
    assert e["command_complete"] is False
    assert binding.public(e)["command_complete"] is False


# ------------------------------------------------------------------ the card (F3)
def card_for(cmd, desc="pipe to shell", approval_id=APPROVAL_ID):
    req = {"description": desc} if cmd is None else {"command": cmd, "description": desc}
    return approval_card("s1", RUNS_ID, 1, req, expires_at=100, approval_id=approval_id)


def choices(card) -> list[str]:
    return [b["action"]["choice"] for b in card.get("actions", [])]


@pytest.mark.parametrize("n", [card_model.APPROVAL_CMD_SHOWN - 1, card_model.APPROVAL_CMD_SHOWN,
                               card_model.APPROVAL_CMD_SHOWN + 1, MAX_STR - 1, MAX_STR, MAX_STR + 1,
                               MAX - 1, MAX, MAX + 1, 50_000])
@pytest.mark.parametrize("desc_len", [10, MAX_STR + 5, 20_000])
def test_card_never_raises_and_fits_the_schema(n, desc_len):
    cmd = cmd_of(n)
    card = card_for(cmd, desc="d" * desc_len)
    shown = [x["text"] for x in card["body"]]
    assert all(len(t) <= MAX_STR for t in shown) and len(card["fallback"]["text"]) <= MAX_STR
    assert len(json.dumps({k: v for k, v in card.items() if k != "approval"}).encode()) <= MAX_CARD_BYTES
    a = card["approval"]
    assert a["command_complete"] is (n <= MAX) and len(a["command"]) == min(n, MAX)
    # An Allow button only when the body shows the whole, complete command.
    whole_on_card = n <= card_model.APPROVAL_CMD_SHOWN
    assert choices(card) == (["once", "deny"] if whole_on_card else ["deny"])
    if not whole_on_card:
        assert any("can't be approved from the phone" in t or "too long to show in full" in t for t in shown)


@pytest.mark.parametrize("cmd", [None, "", "   "])
def test_description_only_card_is_deny_only_and_says_why(cmd):
    card = card_for(cmd, desc="Update the application")
    assert choices(card) == ["deny"]
    assert card["approval"]["command_complete"] is False
    assert any("full command isn't available" in x["text"] for x in card["body"])


def test_separator_in_description_does_not_matter_to_the_structured_command():
    card = card_for("ls -la", desc="list — then — more")
    assert card["approval"]["command"] == "ls -la" and card["approval"]["command_complete"] is True


def test_validation_failure_falls_back_to_a_deny_only_card(monkeypatch):
    real = card_model.validate
    calls = []

    def flaky(card, **kw):
        calls.append(1)
        if len(calls) == 1:
            raise card_model.CardError("too_big")
        return real(card, **kw)
    monkeypatch.setattr(card_model, "validate", flaky)
    card = card_for("ls")
    assert choices(card) == ["deny"] and card["approval"]["command_complete"] is True


def test_unbound_card_has_no_buttons():
    assert choices(card_for("ls", approval_id=None)) == []


# ------------------------------------------------------------------ routes
async def live_run(client, fake, token, *reqs):
    fake.runs_hold, fake.approval_pending = True, True
    for r in reqs:
        fake.run_q.put_nowait(r)
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers={**auth(token), "X-Hermes-App": APPROVE_APP},
                                        json={"message": "run it"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    await asyncio.sleep(0.05)
    return t


def finish(fake):
    fake.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": "ok", "usage": {}})
    fake.run_q.put_nowait(None)


def sse_events(text: str) -> list[dict]:
    out, name = [], None
    for line in text.splitlines():
        if line.startswith("event: "):
            name = line[7:]
        elif line.startswith("data: "):
            out.append({"event": name, "data": json.loads(line[6:])})
    return out


@pytest.mark.parametrize("req", [{"command": None, "description": "Update the application"},
                                 {"command": "   ", "description": "Update the application"},
                                 {"command": cmd_of(MAX + 1)}],
                         ids=["description-only", "whitespace", "over-limit"])
async def test_once_is_refused_for_an_incomplete_command_deny_works(client, fake, pair_device, req, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request(**req))
    [a] = (await client.get(URL, headers=auth(token))).json()["data"]
    assert a["command_complete"] is False
    [b] = (await client.get("/approvals", headers=auth(token))).json()["data"]
    assert b["command_complete"] is False
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_incomplete"
    assert not upstream(fake, "/approval") and fake.approval_pending
    r = await client.post(URL, headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 200
    assert [q["json"] for q in upstream(fake, "/approval")] == [{"choice": "deny", "approval_id": APPROVAL_ID}]
    evs = sse_events((await asyncio.wait_for(t, 2)).text)
    [card] = [e["data"]["card"] for e in evs if e["event"] == "card"]
    assert [b["action"]["choice"] for b in card["actions"]] == ["deny"]
    log_text = "\n".join(r.getMessage() for r in caplog.records)
    assert "x" * 50 not in log_text  # the command is never logged


@pytest.mark.parametrize("n", [MAX - 1, MAX])
async def test_once_is_allowed_for_a_complete_command_at_the_limit(client, fake, pair_device, n):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request(command=cmd_of(n)))
    [a] = (await client.get(URL, headers=auth(token))).json()["data"]
    assert a["command_complete"] is True and len(a["command"]) == n
    r = await client.post(URL, headers=auth(token), json={"choice": "once", "approval_id": APPROVAL_ID})
    assert r.status_code == 200
    await asyncio.wait_for(t, 2)


async def test_oversized_approval_does_not_end_the_relay(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request(command=cmd_of(20_000), description="d" * 20_000))
    finish(fake)
    evs = sse_events((await asyncio.wait_for(t, 2)).text)
    assert [e["event"] for e in evs if e["event"] in ("error", "run.completed")] == ["run.completed"]
    [card] = [e["data"]["card"] for e in evs if e["event"] == "card"]
    assert [b["action"]["choice"] for b in card["actions"]] == ["deny"]


async def test_a_card_that_cannot_be_built_does_not_end_the_relay(client, fake, pair_device, monkeypatch):
    from hermes_mobile_bridge.routes import chat as chat_routes

    def boom(*_a, **_k):
        raise RuntimeError("card bug")
    monkeypatch.setattr(chat_routes, "approval_card", boom)
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request())
    [a] = (await client.get(URL, headers=auth(token))).json()["data"]  # still pending, still answerable
    assert a["approval_id"] == APPROVAL_ID
    r = await client.post(URL, headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 200
    evs = sse_events((await asyncio.wait_for(t, 2)).text)
    assert not [e for e in evs if e["event"] in ("card", "error")]
    assert any(e["event"] == "run.completed" for e in evs)


# ------------------------------------------------------------------ fix round 2: R1
# The command a renderer shows must be the command approved: body AND fallback text
# (the app's card.text) hold the whole command whenever Allow once is offered, and the
# fallback never shows a clipped command (it says the command can't be shown instead).
R1_LENGTHS = [1199, 1200, 1201, 1799, 1800, 1801, 3999, 4000, 4001]
FIXTURE = __import__("pathlib").Path(__file__).parent / "fixtures" / "approval_cards.json"


def tailed_cmd(n: int) -> str:
    """n chars ending in a marker unique to n, so a cut anywhere loses the tail."""
    tail = f";echo END{n}"
    return ("rm -rf /tmp/x " + "a" * n)[: n - len(tail)] + tail


def shaped(n: int, desc: str = "pipe remote content — to a shell") -> dict:
    """What the app receives: approval_card() then the pipeline's text (render.fallback_text)."""
    from hermes_mobile_bridge.cards.render import fallback_text
    card = approval_card("s1", RUNS_ID, 1, {"command": tailed_cmd(n), "description": desc,
                                            "choices": ["once", "session", "always", "deny"]},
                         expires_at=1_800_000_000, approval_id=APPROVAL_ID)
    return {**card, "text": fallback_text(card)}


@pytest.mark.parametrize("n", R1_LENGTHS)
@pytest.mark.parametrize("desc_len", [0, 30, 5000])
def test_r1_allow_once_only_when_every_text_shows_the_whole_command(n, desc_len):
    cmd = tailed_cmd(n)
    assert len(cmd) == n
    card = shaped(n, desc="d" * desc_len)
    once = "once" in choices(card)
    body_cmd = [x["text"] for x in card["body"] if x.get("style") == "mono"]
    assert once is (n <= card_model.APPROVAL_CMD_SHOWN)
    if once:
        assert body_cmd == [cmd] and cmd in card["text"] and card["text"].count(f"END{n}") == 1
        assert card["approval"]["command"] == cmd and card["approval"]["command_complete"] is True
    else:
        # No clipped command in the fallback text at all, and no claim to show it.
        assert f"END{n}" not in card["text"] and "a" * 50 not in card["text"]
        assert "can't be shown here" in card["text"]
        assert choices(card) == ["deny"]
    assert card["approval"]["command_complete"] is (n <= MAX)
    assert len(card["text"]) <= MAX_STR


def r1_fixture() -> dict:
    return {str(n): shaped(n) for n in R1_LENGTHS}


def test_r1_fixture_for_the_app_is_current():
    """tests/fixtures/approval_cards.json is real approval_card() output (+ text as the
    pipeline sets it) at the R1 lengths, for the app's parseCard -> CardView tests.
    Regenerate: uv run python -c "import json,sys; sys.path.insert(0,'tests'); import
    test_fix_approval_complete as t; json.dump(t.r1_fixture(), open(t.FIXTURE,'w'), indent=1, ensure_ascii=False)"
    """
    assert json.loads(FIXTURE.read_text()) == r1_fixture()


# ------------------------------------------------------------------ fix round 3: N2
# Every bound approval offers Deny, whatever upstream `choices` says; once stays gated.
N2_CHOICES = {"missing": None, "empty": [], "once-only": ["once"], "deny-only": ["deny"],
              "not-a-list": "once", "usual": ["once", "session", "always", "deny"]}


@pytest.mark.parametrize("label", list(N2_CHOICES))
@pytest.mark.parametrize("cmd,whole", [("ls -la", True), ("", False), ("   ", False), (cmd_of(MAX + 1), False),
                                       (cmd_of(1801), False)],
                         ids=["complete", "empty", "blank", "over-limit", "too-long-to-show"])
def test_n2_bound_approval_always_offers_deny(label, cmd, whole):
    req = {"command": cmd, "description": "do a thing"}
    if N2_CHOICES[label] is not None:
        req["choices"] = N2_CHOICES[label]
    card = approval_card("s1", RUNS_ID, 1, req, expires_at=100, approval_id=APPROVAL_ID)
    got = choices(card)
    assert "deny" in got
    once_offered = label in ("missing", "once-only", "not-a-list", "usual")  # not-a-list -> the default pair
    assert ("once" in got) is (whole and once_offered)
    assert all(b["action"]["approval_id"] == APPROVAL_ID for b in card["actions"])


@pytest.mark.parametrize("label", list(N2_CHOICES))
def test_n2_fallback_card_keeps_deny(label, monkeypatch):
    real = card_model.validate
    calls = []

    def flaky(card, **kw):
        calls.append(1)
        if len(calls) == 1:
            raise card_model.CardError("too_big")
        return real(card, **kw)
    monkeypatch.setattr(card_model, "validate", flaky)
    req = {"command": "ls"}
    if N2_CHOICES[label] is not None:
        req["choices"] = N2_CHOICES[label]
    card = approval_card("s1", RUNS_ID, 1, req, expires_at=100, approval_id=APPROVAL_ID)
    assert choices(card) == ["deny"]


async def test_n2_deny_route_works_when_upstream_offered_no_deny(client, fake, pair_device):
    token = await pair_device()
    t = await live_run(client, fake, token, approval_request(choices=["once"]))
    r = await client.post(URL, headers=auth(token), json={"choice": "deny", "approval_id": APPROVAL_ID})
    assert r.status_code == 200
    evs = sse_events((await asyncio.wait_for(t, 2)).text)
    [card] = [e["data"]["card"] for e in evs if e["event"] == "card"]
    assert [b["action"]["choice"] for b in card["actions"]] == ["once", "deny"]
