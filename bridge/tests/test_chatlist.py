"""W1-B chat list: GET /runs?active=1, pin/archive flags, display_title, ?filter=."""

from __future__ import annotations

import asyncio

import pytest

from conftest import auth
from fake_w1 import app, cron_session, w1  # noqa: F401 - fixtures
from hermes_mobile_bridge.app import display_title
from test_runs import open_and_drop

pytestmark = pytest.mark.anyio

LONG = "Please plan a three-week trip through northern Japan in late autumn with trains only"


@pytest.fixture
def sessions(w1):
    w1.sessions["default"] = [
        {"id": "api_titled", "source": "api_server", "title": "Groceries", "started_at": 1.0,
         "last_active": 50.0, "preview": "buy milk"},
        {"id": "api_untitled", "source": "api_server", "title": None, "started_at": 2.0,
         "last_active": 40.0, "preview": LONG[:60] + "..."},
        {"id": "api_old", "source": "api_server", "title": None, "started_at": 3.0,
         "last_active": 10.0, "preview": "short one"},
        cron_session("aaaaaaaaaaa1", "20261127_080000", started=20.0, ended=30.0),
    ]
    w1.messages["api_old"] = [{"role": "user", "content": "short one"}]
    return w1


def test_display_title_rules():
    assert display_title({"title": "  Groceries "}) == "Groceries"
    assert display_title({"title": "", "preview": LONG[:60] + "..."}) == LONG[:60] + "…"
    assert display_title({"title": None, "preview": LONG}) == LONG[:60].rstrip() + "…"
    assert display_title({"title": None, "preview": "hi\n  there"}) == "hi there"
    assert display_title({"title": None, "preview": ""}) == "New chat"
    assert display_title({}) == "New chat"


async def test_list_adds_flags_and_display_title(client, sessions, pair_device):
    token = await pair_device()
    r = await client.get("/sessions", headers=auth(token))
    assert r.status_code == 200
    data = r.json()["data"]
    assert [s["id"] for s in data] == ["api_titled", "api_untitled", "cron_aaaaaaaaaaa1_20261127_080000", "api_old"]
    by = {s["id"]: s for s in data}
    assert by["api_titled"]["display_title"] == "Groceries"
    assert by["api_untitled"]["display_title"] == LONG[:60] + "…"
    assert all(s["pinned"] is False and s["archived"] is False for s in data)
    assert r.json()["filter"] == "all"


async def test_pin_and_archive_round_trip_and_filters(client, sessions, pair_device):
    token = await pair_device()
    h = auth(token)
    r = await client.put("/sessions/api_old/pin", headers=h)
    assert r.status_code == 200 and r.json() == {"session_id": "api_old", "pinned": True, "archived": False}
    assert (await client.put("/sessions/api_titled/archive", headers=h)).json()["archived"] is True
    ids = lambda r: [s["id"] for s in r.json()["data"]]  # noqa: E731
    all_ = await client.get("/sessions", headers=h)
    assert "api_titled" not in ids(all_)  # all = not archived
    assert next(s for s in all_.json()["data"] if s["id"] == "api_old")["pinned"] is True
    pinned = await client.get("/sessions?filter=pinned", headers=h)
    assert ids(pinned) == ["api_old"]
    assert pinned.json()["data"][0]["display_title"] == "short one"  # from its first user message
    assert ids(await client.get("/sessions?filter=archived", headers=h)) == ["api_titled"]
    cron = await client.get("/sessions?filter=cron", headers=h)
    assert ids(cron) == ["cron_aaaaaaaaaaa1_20261127_080000"]
    assert sessions.calls("GET", "/api/sessions$")[-1]["query"]["source"] == "cron"
    # Undo both; DELETE is idempotent.
    assert (await client.delete("/sessions/api_old/pin", headers=h)).json()["pinned"] is False
    assert (await client.delete("/sessions/api_old/pin", headers=h)).status_code == 200
    assert (await client.delete("/sessions/api_titled/archive", headers=h)).json()["archived"] is False
    assert ids(await client.get("/sessions?filter=pinned", headers=h)) == []
    assert "api_titled" in ids(await client.get("/sessions", headers=h))


async def test_archived_and_pinned_shows_only_in_archived(client, sessions, pair_device):
    token = await pair_device()
    h = auth(token)
    await client.put("/sessions/api_old/pin", headers=h)
    await client.put("/sessions/api_old/archive", headers=h)
    assert [s["id"] for s in (await client.get("/sessions?filter=pinned", headers=h)).json()["data"]] == []
    arch = (await client.get("/sessions?filter=archived", headers=h)).json()["data"]
    assert [(s["id"], s["pinned"], s["archived"]) for s in arch] == [("api_old", True, True)]


async def test_flags_are_per_user_and_404_for_unknown_or_other_profile(client, sessions, pair_device):
    alice, bob, guest = await pair_device("alice"), await pair_device("bob"), await pair_device("guest", "guest")
    await client.put("/sessions/api_old/pin", headers=auth(alice))
    wife_rows = (await client.get("/sessions", headers=auth(bob))).json()["data"]
    assert all(not s["pinned"] for s in wife_rows)
    assert (await client.get("/sessions?filter=pinned", headers=auth(bob))).json()["data"] == []
    assert (await client.put("/sessions/nope/pin", headers=auth(alice))).status_code == 404
    r = await client.put("/sessions/api_old/archive", headers=auth(guest))  # default profile's session
    assert r.status_code == 404 and r.json()["error"]["code"] == "session_not_found"
    assert (await client.put("/sessions/a..b/pin", headers=auth(alice))).status_code == 400
    for path in ("/sessions/api_old/pin", "/sessions/api_old/archive"):
        assert (await client.put(path)).status_code == 401


async def test_filter_and_paging_validation(client, sessions, pair_device):
    token = await pair_device()
    assert (await client.get("/sessions?filter=everything", headers=auth(token))).status_code == 400
    assert (await client.get("/sessions?limit=x", headers=auth(token))).status_code == 400
    r = await client.get("/sessions?limit=2&offset=1", headers=auth(token))
    assert sessions.calls("GET", "/api/sessions$")[-1]["query"] == {"limit": "2", "offset": "1"}
    assert len(r.json()["data"]) == 2
    for sid in ("api_titled", "api_untitled", "api_old"):
        await client.put(f"/sessions/{sid}/pin", headers=auth(token))
    r = await client.get("/sessions?filter=pinned&limit=2", headers=auth(token))
    assert [s["id"] for s in r.json()["data"]] == ["api_titled", "api_untitled"] and r.json()["has_more"]
    r = await client.get("/sessions?filter=pinned&limit=2&offset=2", headers=auth(token))
    assert [s["id"] for s in r.json()["data"]] == ["api_old"] and not r.json()["has_more"]


# ------------------------------------------------------------- /runs?active=1
async def test_active_runs_lists_live_runs_with_detached_flag(app, client, fake, store, pair_device):
    fake.hang = True
    token = await pair_device()
    other = await pair_device("bob")
    assert (await client.get("/runs?active=1", headers=auth(token))).json() == {"object": "list", "data": []}
    await open_and_drop(app, fake, token)  # session path: the turn hangs mid-stream, phone gone
    r = await client.get("/runs?active=1", headers=auth(token))
    [run] = r.json()["data"]
    assert run["session_id"] == "s1" and run["run_id"] == "run_abc" and run["detached"] is True
    assert isinstance(run["started_at"], float) and run["last_seq"] >= 1
    assert (await client.get("/runs?active=1", headers=auth(other))).json()["data"] == []
    assert (await client.get("/runs?active=0", headers=auth(token))).status_code == 400
    assert (await client.get("/runs?active=1")).status_code == 401
    await client.post("/sessions/s1/cancel", headers=auth(token))
    live = app.state.bridge.runs.live()
    await asyncio.gather(*(x.task for x in live if x.task), return_exceptions=True)
    assert (await client.get("/runs?active=1", headers=auth(token))).json()["data"] == []
