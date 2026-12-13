import logging

import pytest

from conftest import SECRET_TEXT, auth

pytestmark = pytest.mark.anyio


async def test_list_sessions_proxies_with_paging(client, fake, pair_device):
    token = await pair_device()
    r = await client.get("/sessions?limit=5&offset=10&evil=1", headers=auth(token))
    assert r.status_code == 200
    assert r.json()["data"] == [{"id": "sess_default", "pinned": False, "archived": False,
                                 "display_title": "New chat",  # W1-B additive fields
                                 "temporary": False, "expires_at": None}]  # W3-B
    req = fake.requests[-1]
    assert req["path"] == "/p/default/api/sessions"
    assert req["query"] == {"limit": "5", "offset": "10"}


async def test_create_session_only_forwards_title(client, fake, pair_device):
    token = await pair_device()
    r = await client.post("/sessions", headers=auth(token),
                          json={"title": "Groceries", "id": "hijack", "system_prompt": "x"})
    assert r.status_code == 201
    assert fake.requests[-1]["json"] == {"title": "Groceries"}


async def test_messages_proxied_and_errors_passed_through(client, fake, pair_device):
    token = await pair_device()
    r = await client.get("/sessions/s1/messages", headers=auth(token))
    assert r.status_code == 200 and r.json()["session_id"] == "s1"
    assert fake.requests[-1]["path"] == "/p/default/api/sessions/s1/messages"
    r = await client.get("/sessions/missing/messages", headers=auth(token))
    assert r.status_code == 404


@pytest.mark.parametrize("bad", ["..", "a..b", "-x", "a%2Fb"])
async def test_bad_session_ids_rejected(client, fake, pair_device, bad):
    token = await pair_device()
    r = await client.get(f"/sessions/{bad}/messages", headers=auth(token))
    assert r.status_code in (400, 404)
    assert fake.requests == []


async def test_upstream_down_is_502(client, fake, pair_device):
    token = await pair_device()
    fake.down = True
    r = await client.get("/sessions", headers=auth(token))
    assert r.status_code == 502
    assert r.json()["error"]["code"] == "upstream_unreachable"


async def test_rename_forwards_title_and_profile_prefix(client, fake, pair_device):
    token = await pair_device("guest", "guest")
    r = await client.patch("/sessions/s1", headers=auth(token),
                           json={"title": "  New name  ", "end_reason": "x"})
    assert r.status_code == 200
    assert r.json()["session"] == {"id": "s1", "title": "New name"}
    req = fake.requests[-1]
    assert req["method"] == "PATCH"
    assert req["path"] == "/p/guest/api/sessions/s1"
    assert req["json"] == {"title": "New name"}  # nothing but the title is forwarded


@pytest.mark.parametrize("body", [{"title": ""}, {"title": "   \t"}, {"title": None}, {"title": 5},
                                  {}, ["title"]])
async def test_rename_rejects_empty_or_bad_title(client, fake, pair_device, body):
    token = await pair_device()
    r = await client.patch("/sessions/s1", headers=auth(token), json=body)
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "invalid_title"
    assert fake.requests == []


async def test_rename_and_delete_upstream_404_pass_through(client, fake, pair_device):
    token = await pair_device()
    r = await client.patch("/sessions/missing", headers=auth(token), json={"title": "x"})
    assert r.status_code == 404 and r.json()["error"]["code"] == "session_not_found"
    r = await client.delete("/sessions/missing", headers=auth(token))
    assert r.status_code == 404 and r.json()["error"]["code"] == "session_not_found"


async def test_delete_session_proxied(client, fake, pair_device):
    token = await pair_device()
    r = await client.delete("/sessions/s1", headers=auth(token))
    assert r.status_code == 200
    assert r.json() == {"object": "hermes.session.deleted", "id": "s1", "deleted": True}
    req = fake.requests[-1]
    assert (req["method"], req["path"]) == ("DELETE", "/p/default/api/sessions/s1")


async def test_rename_and_delete_require_pairing(client, fake):
    r = await client.patch("/sessions/s1", json={"title": "x"})
    assert r.status_code == 401
    r = await client.delete("/sessions/s1", headers=auth("not-a-real-token"))
    assert r.status_code == 401
    assert fake.requests == []


async def test_rename_and_delete_bad_session_id(client, fake, pair_device):
    token = await pair_device()
    assert (await client.patch("/sessions/a..b", headers=auth(token), json={"title": "x"})).status_code == 400
    assert (await client.delete("/sessions/a..b", headers=auth(token))).status_code == 400
    assert fake.requests == []


async def test_rename_title_never_logged(client, fake, pair_device, caplog):
    caplog.set_level(logging.DEBUG)  # every logger, every level, incl. httpx
    token = await pair_device()
    await client.patch("/sessions/s1", headers=auth(token), json={"title": SECRET_TEXT})
    await client.patch("/sessions/missing", headers=auth(token), json={"title": SECRET_TEXT})
    await client.delete("/sessions/s1", headers=auth(token))
    log_text = "\n".join(f"{r.name} {r.getMessage()}" for r in caplog.records)
    assert "session rename session=s1 status=200" in log_text  # metadata *is* logged
    assert "session delete session=s1 status=200" in log_text
    for forbidden in (SECRET_TEXT, token):
        assert forbidden not in log_text, forbidden


async def test_delete_refused_while_streaming(client, fake, pair_device):
    import asyncio
    fake.hang = True
    token = await pair_device()
    t = asyncio.create_task(client.post("/sessions/s1/messages", headers=auth(token), json={"message": "x"}))
    await asyncio.wait_for(fake.streaming.wait(), 2)
    r = await client.delete("/sessions/s1", headers=auth(token))
    assert r.status_code == 409 and r.json()["error"]["code"] == "stream_active"
    assert not any(q["method"] == "DELETE" for q in fake.requests)
    await client.post("/sessions/s1/cancel", headers=auth(token))
    await asyncio.wait_for(t, 2)
