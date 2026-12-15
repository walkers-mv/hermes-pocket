"""R3: profile isolation is confirmed by Hermes (X-Hermes-Profile), not assumed.

Hermes ignores /p/<profile>/ when gateway.multiplex_profiles is off and serves the
DEFAULT profile, so HERMES_MULTIPLEX_PROFILES=1 alone can't be trusted. The bridge
must refuse every non-default response that doesn't confirm its profile, never
hand back the mismatched body, and never send a state-changing call (or open a
stream) for a non-default profile before a preflight confirms it.
"""

from dataclasses import replace

import httpx
import pytest

from conftest import SECRET_TEXT, auth
from hermes_mobile_bridge.upstream import PROFILE_HEADER, Upstream

pytestmark = pytest.mark.anyio


@pytest.mark.parametrize("served", [None, "default"], ids=["unpatched", "multiplex-off"])
async def test_non_default_read_refused_and_body_dropped(client, fake, pair_device, served):
    fake.served_profile = served
    guest = await pair_device("guest", "guest")
    r = await client.get("/sessions", headers=auth(guest))
    assert r.status_code == 502
    assert r.json()["error"]["code"] == "profile_unconfirmed"
    assert "sess_guest" not in r.text and "data" not in r.json()


@pytest.mark.parametrize("served", [None, "default"], ids=["unpatched", "multiplex-off"])
async def test_non_default_write_never_sent(client, fake, pair_device, served):
    fake.served_profile = served
    guest = await pair_device("guest", "guest")
    r = await client.post("/sessions", headers=auth(guest), json={})
    assert r.status_code == 503
    assert r.json()["error"]["code"] == "profile_unconfirmed"
    r = await client.delete("/sessions/s1", headers=auth(guest))
    assert r.status_code == 503
    assert [q for q in fake.requests if q["method"] != "GET"] == []  # only the GET preflights


@pytest.mark.parametrize("chat_path", ["session", "runs"])
@pytest.mark.parametrize("served", [None, "default"], ids=["unpatched", "multiplex-off"])
async def test_non_default_turn_never_starts(settings, store, fake, served, chat_path):
    from hermes_mobile_bridge.app import create_app

    fake.served_profile = served
    app = create_app(replace(settings, chat_path=chat_path), store=store,
                     upstream_transport=httpx.MockTransport(fake))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://b") as c:
        u = store.get_or_create_user("guest", "guest")
        code = store.create_pair_code(u["id"], 600)
        token = (await c.post("/pair", json={"code": code})).json()["token"]
        r = await c.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code in (502, 503)
    assert r.json()["error"]["code"] == "profile_unconfirmed"
    assert SECRET_TEXT not in r.text
    assert fake.runs_started == 0
    assert not [q for q in fake.requests if q["path"].endswith(("/chat/stream", "/v1/runs"))]


async def test_non_default_confirmed_works(client, fake, pair_device):
    guest = await pair_device("guest", "guest")  # fake default: patched + multiplexing
    r = await client.get("/sessions", headers=auth(guest))
    assert r.status_code == 200 and [x["id"] for x in r.json()["data"]] == ["sess_guest"]
    r = await client.post("/sessions/s1/messages", headers=auth(guest), json={"message": "hi"})
    assert r.status_code == 200 and fake.runs_started == 1
    assert any(q["path"] == "/p/guest/health" for q in fake.requests)  # the turn was preflighted


async def test_default_profile_works_on_unpatched_hermes(client, fake, pair_device):
    fake.served_profile = None
    token = await pair_device()
    r = await client.get("/sessions", headers=auth(token))
    assert r.status_code == 200 and [x["id"] for x in r.json()["data"]] == ["sess_default"]
    r = await client.post("/sessions", headers=auth(token), json={})
    assert r.status_code in (200, 201)
    r = await client.post("/sessions/s1/messages", headers=auth(token), json={"message": "hi"})
    assert r.status_code == 200 and fake.runs_started == 1
    assert not any(q["path"].endswith("/health") for q in fake.requests)  # no preflight for default


async def test_default_profile_refused_if_hermes_names_another(client, fake, pair_device):
    fake.served_profile = "guest"
    token = await pair_device()
    r = await client.get("/sessions", headers=auth(token))
    assert r.status_code == 502 and r.json()["error"]["code"] == "profile_unconfirmed"
    assert "sess_default" not in r.text


# ------------------------------------------------------------ Upstream, directly
def _upstream(handler) -> Upstream:
    return Upstream("http://hermes.test", "k", transport=httpx.MockTransport(handler))


async def test_stream_mismatch_after_preflight_is_closed_unread():
    """The profile flips between the preflight and the stream: drop the stream."""
    closed = []

    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"data: " + SECRET_TEXT.encode() + b"\n\n"

        async def aclose(self):
            closed.append(True)

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/p/bob/health":
            return httpx.Response(200, json={"status": "ok"}, headers={PROFILE_HEADER: "bob"})
        return httpx.Response(200, headers={"content-type": "text/event-stream", PROFILE_HEADER: "default"},
                              stream=Body())

    up = _upstream(handler)
    resp = await up.open_stream("/p/bob/v1/runs/r1/events", method="GET")
    assert resp.status_code == 502 and resp.json()["error"]["code"] == "profile_unconfirmed"
    assert closed and SECRET_TEXT not in (await resp.aread()).decode()
    await resp.aclose()  # callers always aclose(): a synthetic refusal must allow it
    await up.aclose()


async def test_preflight_failure_sends_nothing():
    seen = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json={}, headers={PROFILE_HEADER: "default"})

    up = _upstream(handler)
    r = await up.request("POST", Upstream.run_path("bob", "r1", "/stop"))
    assert r.status_code == 503 and r.json()["error"]["code"] == "profile_unconfirmed"
    s = await up.open_stream(Upstream.session_path("bob", "s1", "/chat/stream"), {"message": "x"})
    assert s.status_code == 503
    assert seen == [("GET", "/p/bob/health"), ("GET", "/p/bob/health")]
    await up.aclose()


async def test_unprefixed_and_quoted_paths():
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True}, headers={PROFILE_HEADER: "a b"}
                              if req.url.path.startswith("/p/") else {})

    up = _upstream(handler)
    assert (await up.request("GET", "/v1/capabilities")).status_code == 200  # not profile-scoped
    assert Upstream.requested_profile(Upstream.path("a b", "/x")) == "a b"
    assert (await up.request("GET", Upstream.path("a b", "/api/sessions"))).status_code == 200
    assert (await up.request("POST", Upstream.path("a b", "/api/sessions"), json={})).status_code == 200
    await up.aclose()
