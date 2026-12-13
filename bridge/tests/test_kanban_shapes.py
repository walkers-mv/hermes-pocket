"""App 1.11.5 compatibility: the adapter's responses against the app's own fixtures and parsers.

1. tests/fixtures/app_1_11_5_kanban.json transcribes the app's jest fixtures; a provenance
   check fails if those literals leave the jest files (re-transcribe then).
2. Every adapter response (fake AND real sidecar) has exactly the fixture's keys, with
   compatible value types (null where the fixture shows a value is allowed only for
   documented-nullable fields).
3. The app's OWN parsers (app/src/lib/kanban.ts, run under node by
   tests/js/app_kanban_parse.mjs) parse every response with nothing dropped.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from conftest import auth

pytestmark = pytest.mark.anyio

ROOT = Path(__file__).resolve().parents[2]
FIX = json.loads((Path(__file__).parent / "fixtures" / "app_1_11_5_kanban.json").read_text())
KANBAN_TS = ROOT / "app" / "src" / "lib" / "kanban.ts"
HARNESS = Path(__file__).parent / "js" / "app_kanban_parse.mjs"
NULLABLE = {"note", "note_kind", "assignee", "workspace", "blocked_at", "question", "started_at", "log", "next"}


@pytest.fixture
def kanban_native(kb):
    return kb.client


def test_fixtures_still_match_the_app_jest_files():
    for rel, literals in FIX["provenance"].items():
        text = (ROOT / rel).read_text()
        for lit in literals:
            assert lit in text, (rel, lit)


def same_shape(got, want, path="$"):
    if isinstance(want, dict):
        assert isinstance(got, dict), path
        assert set(got) == set(want), (path, sorted(set(got) ^ set(want)))
        for k in want:
            if got[k] is None and k in NULLABLE:
                continue
            same_shape(got[k], want[k], f"{path}.{k}")
    elif isinstance(want, list):
        assert isinstance(got, list), path
        for i, g in enumerate(got):
            same_shape(g, want[0], f"{path}[{i}]")
    elif isinstance(want, bool):
        assert isinstance(got, bool), path
    elif isinstance(want, (int, float)):
        assert isinstance(got, (int, float)) and not isinstance(got, bool), (path, got)
    elif isinstance(want, str):
        assert isinstance(got, str) and got, (path, got)


async def rich_board(client, token):
    """Every shape the app shows: a blocked card with a question, both link directions,
    a native run + a hand-attached run, user + decision comments, a paged lane."""
    async def post(path, body, code=201):
        r = await client.post(path, headers=auth(token), json=body)
        assert r.status_code == code, r.text
        return r.json()
    a = await post("/kanban/tasks", {"title": "A", "note": "n", "note_kind": "warn", "assignee": "@ops",
                                     "workspace": "~/w"})
    b = await post("/kanban/tasks", {"title": "B", "lane": "done"})
    c = await post("/kanban/tasks", {"title": "C"})
    await post(f"/kanban/tasks/{a['id']}/links", {"type": "depends_on", "task_id": b["id"]})
    await post(f"/kanban/tasks/{a['id']}/links", {"type": "blocks", "task_id": c["id"]})
    await post(f"/kanban/tasks/{a['id']}/runs", {"label": "Run by hand", "session_id": "20261128_101500_ab12cd"})
    await post(f"/kanban/tasks/{a['id']}/move", {"lane": "blocked", "question": "Go?"}, 200)
    await post(f"/kanban/tasks/{a['id']}/comments", {"body": "first"})
    d = await post(f"/kanban/tasks/{c['id']}/move", {"lane": "blocked", "question": "Ok?"}, 200)
    await post(f"/kanban/tasks/{d['id']}/approve", {}, 200)
    for i in range(3):
        await post("/kanban/tasks", {"title": f"t{i}"})
    return a["id"], b["id"], c["id"]


async def collect(client, token, ids):
    g = lambda p, **kw: client.get(p, headers=auth(token), **kw)  # noqa: E731
    out = {"board": (await g("/kanban/boards/default")).json(), "boards": (await g("/kanban/boards")).json(),
           "lanes": {}, "details": [], "comments": []}
    for ln in ("triage", "todo", "ready", "running", "blocked", "done"):
        out["lanes"][ln] = (await g(f"/kanban/boards/default/lanes/{ln}/tasks", params={"limit": "2"})).json()
    for tid in ids:
        out["details"].append((await g(f"/kanban/tasks/{tid}")).json())
    out["comments"] = (await g(f"/kanban/tasks/{ids[0]}/comments")).json()["items"]
    return out


async def test_adapter_responses_have_the_app_fixture_shapes(client, pair_device, kb):
    token = await pair_device()
    ids = await rich_board(client, token)
    got = await collect(client, token, ids)
    task, extra = FIX["task"], FIX["detail_extra"]
    same_shape(got["board"], FIX["board"])
    assert [ln["id"] for ln in got["board"]["lanes"]] == ["triage", "todo", "ready", "running", "blocked", "done"]
    same_shape(got["boards"], FIX["boards"])
    for name, page in got["lanes"].items():
        same_shape(page, {**FIX["lane_page"], "items": [task]})
        assert page["lane"] == name
    assert got["lanes"]["triage"]["next"]  # paged: 4 triage cards, limit 2
    for d in got["details"]:
        same_shape(d, {**task, **extra, "dispatch": None})  # KD3-B: additive, null when never leased
        assert d["dispatch"] is None
    a = got["details"][0]
    assert a["needs_you"] is True and a["question"]["text"] == "Go?"
    assert {x["type"] for x in a["links"]} == {"depends_on", "blocks"}
    assert {(r["log"] is None) for r in a["runs"]} == {True, False}  # native run + hand-attached run
    c = got["details"][2]
    assert [x["kind"] for x in c["comments"]] == ["decision"]
    for cm in got["comments"]:
        same_shape(cm, FIX["comment"])


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
async def test_the_app_parsers_take_every_response_with_nothing_dropped(client, pair_device, kb, tmp_path):
    token = await pair_device()
    ids = await rich_board(client, token)
    got = await collect(client, token, ids)
    r = subprocess.run(["node", str(HARNESS), str(KANBAN_TS), str(tmp_path)], input=json.dumps(got),
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr[-2000:]
    parsed = json.loads(r.stdout)
    pb = parsed["board"]
    assert [(ln["id"], ln["count"]) for ln in pb["lanes"]] == [(ln["id"], ln["count"]) for ln in got["board"]["lanes"]]
    assert pb["blocked"] == {"count": got["board"]["blocked"]["count"],
                             "needsYou": got["board"]["blocked"]["needs_you"],
                             "alert": got["board"]["blocked"]["alert"]}
    assert parsed["boards"] == [{"id": "default", "name": "default"}]
    for name, page in got["lanes"].items():
        pp = parsed["lanes"][name]
        assert [t["id"] for t in pp["items"]] == [t["id"] for t in page["items"]], name
        assert pp["next"] == page["next"]
        for raw, t in zip(page["items"], pp["items"]):
            assert (t["lane"], t["title"], t["movedAt"], t["needsYou"], t["note"], t["noteKind"]) == (
                raw["lane"], raw["title"], raw["moved_at"], raw["needs_you"], raw["note"], raw["note_kind"])
    for raw, d in zip(got["details"], parsed["details"]):
        assert d is not None and d["id"] == raw["id"]
        assert len(d["links"]) == len(raw["links"]) and len(d["runs"]) == len(raw["runs"])
        assert len(d["comments"]) == len(raw["comments"])
        assert [x["logSessionId"] for x in d["runs"]] == [(x["log"] or {}).get("session_id") for x in raw["runs"]]
        assert (d["question"] or {}).get("text") == (raw["question"] or {}).get("text")
        assert [c["kind"] for c in d["comments"]] == [c["kind"] for c in raw["comments"]]
    assert all(c is not None for c in parsed["comments"])
