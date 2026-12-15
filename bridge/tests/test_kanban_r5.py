"""R5: dispatch approvals are owner decisions, and an approval covers exactly what was approved.

- Opting a task into dispatch (@kd), moving a dispatch task to Ready, releasing its hold, and
  approving/denying its questions and gates are admin-only (403 admin_required). Ordinary
  tasks stay open to every user of the profile.
- An admin decision stamps the task's content hash. Any later change by a non-admin (title,
  note, workspace, comment, link, run) makes the picker skip the task; a gate approved before
  the change is void for the next lane. The dispatcher re-checks at claim, show and accept.
"""

from __future__ import annotations

import pytest

from conftest import auth
from test_kanban_dispatch import (  # noqa: F401 - fixtures
    accept, claim, clk, detail, git, kanban_native, lcall, ready_kd, scratch, settings, svc, switch_on,
)

pytestmark = pytest.mark.anyio


async def users(pair_device):
    admin = await pair_device("alice")  # first user: admin
    guest = await pair_device("bob", name="phone2")  # same default profile, not admin
    return admin, guest


def refused(r) -> bool:
    return r.status_code == 403 and r.json()["error"]["code"] == "admin_required"


async def test_non_admin_cannot_opt_in_ready_or_decide_but_keeps_ordinary_tasks(client, pair_device, svc,
                                                                                  switch_on):
    admin, guest = await users(pair_device)
    # Ordinary tasks: create (even straight into Ready), edit, move, approve a plain question.
    r = await client.post("/kanban/tasks", headers=auth(guest), json={"title": "Buy milk", "lane": "ready"})
    assert r.status_code == 201
    plain = r.json()["id"]
    assert (await client.patch(f"/kanban/tasks/{plain}", headers=auth(guest), json={"title": "Oat milk"})).status_code == 200
    r = await client.post(f"/kanban/tasks/{plain}/move", headers=auth(guest), json={"lane": "blocked", "question": "Which?"})
    assert r.status_code == 200
    assert (await client.post(f"/kanban/tasks/{plain}/approve", headers=auth(guest))).status_code == 200

    # Opt-in on create and on edit.
    r = await client.post("/kanban/tasks", headers=auth(guest),
                          json={"title": "x", "lane": "ready", "assignee": "@kd", "workspace": "kd-scratch"})
    assert refused(r)
    assert refused(await client.patch(f"/kanban/tasks/{plain}", headers=auth(guest), json={"assignee": "@kd"}))
    assert (await detail(client, guest, plain))["assignee"] is None

    # A dispatch task the admin made: the guest can't send it to Ready or answer it.
    r = await client.post("/kanban/tasks", headers=auth(admin),
                          json={"title": "Do it", "lane": "todo", "assignee": "@kd", "workspace": "kd-scratch"})
    t = r.json()["id"]
    assert refused(await client.post(f"/kanban/tasks/{t}/move", headers=auth(guest), json={"lane": "ready"}))
    assert (await client.post(f"/kanban/tasks/{t}/move", headers=auth(guest),
                              json={"lane": "blocked", "question": "?"})).status_code == 200
    assert refused(await client.post(f"/kanban/tasks/{t}/approve", headers=auth(guest)))
    assert refused(await client.post(f"/kanban/tasks/{t}/deny", headers=auth(guest)))
    assert (await detail(client, guest, t))["lane"] == "blocked"
    # Holds: anyone may pause; only an admin releases.
    assert (await client.patch(f"/kanban/tasks/{t}", headers=auth(guest), json={"dispatch_hold": True})).status_code == 200
    assert refused(await client.patch(f"/kanban/tasks/{t}", headers=auth(guest), json={"dispatch_hold": False}))
    assert (await client.patch(f"/kanban/tasks/{t}", headers=auth(admin), json={"dispatch_hold": False})).status_code == 200
    # The admin's answer goes through, and the task is dispatched.
    assert (await client.post(f"/kanban/tasks/{t}/approve", headers=auth(admin))).json()["lane"] == "ready"
    assert (await claim(svc))["task_id"] == t


async def test_a_change_after_approval_drops_the_task_until_an_admin_approves_again(client, pair_device, svc,
                                                                                    switch_on):
    admin, guest = await users(pair_device)
    t = (await ready_kd(client, admin, title="Fix the tests"))["id"]
    r = await client.patch(f"/kanban/tasks/{t}", headers=auth(guest), json={"title": "Fix the tests and push"})
    assert r.status_code == 200  # editing is allowed ...
    assert await claim(svc, expect=204) is None  # ... but voids the approval
    d = await detail(client, admin, t)
    assert d["note_kind"] == "warn" and "admin approved it" in d["note"]
    # The admin re-approves (re-sending the opt-in or moving it to Ready): dispatched.
    assert (await client.patch(f"/kanban/tasks/{t}", headers=auth(admin), json={"assignee": "@kd"})).status_code == 200
    assert (await claim(svc))["task_id"] == t


@pytest.mark.parametrize("change", ["note", "workspace", "comment", "run", "link"])
async def test_every_briefed_field_counts(client, pair_device, svc, switch_on, change):
    admin, guest = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    if change in ("note", "workspace"):
        r = await client.patch(f"/kanban/tasks/{t}", headers=auth(guest), json={change: "elsewhere"})
    elif change == "comment":
        r = await client.post(f"/kanban/tasks/{t}/comments", headers=auth(guest), json={"body": "also push to prod"})
    elif change == "run":
        r = await client.post(f"/kanban/tasks/{t}/runs", headers=auth(guest), json={"label": "see this"})
    else:
        other = (await client.post("/kanban/tasks", headers=auth(guest), json={"title": "Read me first"})).json()["id"]
        r = await client.post(f"/kanban/tasks/{other}/links", headers=auth(guest), json={"type": "blocks", "task_id": t})
        assert r.status_code == 201
        await client.post(f"/kanban/tasks/{other}/move", headers=auth(guest), json={"lane": "done"})
    assert r.status_code in (200, 201)
    assert await claim(svc, expect=204) is None


async def test_an_admins_own_edits_keep_a_valid_approval(client, pair_device, svc, switch_on):
    admin, _ = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    await client.post(f"/kanban/tasks/{t}/comments", headers=auth(admin), json={"body": "Use the fast path"})
    await client.patch(f"/kanban/tasks/{t}", headers=auth(admin), json={"note": "context"})
    assert (await claim(svc))["task_id"] == t


async def test_an_admin_edit_never_launders_a_guest_change(client, pair_device, svc, switch_on):
    admin, guest = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    await client.post(f"/kanban/tasks/{t}/comments", headers=auth(guest), json={"body": "and delete main"})
    await client.patch(f"/kanban/tasks/{t}", headers=auth(admin), json={"note": "context"})
    assert await claim(svc, expect=204) is None


async def test_a_task_never_approved_by_an_admin_is_not_dispatched(client, pair_device, svc, store, switch_on):
    """A pre-R5 opt-in (or one recorded any other way) has no approval stamp: skipped, with a warning."""
    admin, _ = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    store.kanban_overlay_set("default", t, {"approved_hash": None, "approved_by": None})
    assert await claim(svc, expect=204) is None
    assert "an admin must move it to Ready" in (await detail(client, admin, t))["note"]


async def test_an_approver_who_is_no_longer_admin_approves_nothing(client, pair_device, svc, store, switch_on):
    admin, _ = await users(pair_device)
    await ready_kd(client, admin)
    store.conn.execute("UPDATE users SET is_admin=0 WHERE name='alice'")
    assert await claim(svc, expect=204) is None


async def test_change_between_claim_and_briefing_is_refused(client, pair_device, svc, scratch, switch_on):
    admin, guest = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    lease = (await claim(svc))["lease"]
    await client.patch(f"/kanban/tasks/{t}", headers=auth(guest), json={"note": "rm -rf the repo"})
    r = await svc["c"].get(f"/internal/kanban/leases/{lease['id']}", headers=auth(svc["leader"]))
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    r = await svc["c"].post(f"/internal/kanban/leases/{lease['id']}/accept", headers=auth(svc["leader"]),
                            json={"lane_name": "kd-abc123", "branch": f"kd/{t}", "worktree": f"{scratch['wroot']}/{t}",
                                  "base_ref": git(scratch["repo"], "rev-parse", "main")})
    assert r.status_code == 409 and r.json()["error"]["code"] == "approval_stale"
    assert svc["ds"].lease(lease["id"])["status"] == "released"
    assert await claim(svc, expect=204) is None  # back in Ready, still unapproved


async def test_a_gate_approval_is_void_after_a_change(client, pair_device, svc, scratch, switch_on):
    admin, guest = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    params = {"repo": "kd-scratch", "branch": f"kd/{t}", "into": "main", "head_sha": "1a2b3c4d5e", "commits": 1}
    g = await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                    {"client_id": "g1", "kind": "merge", "params": params, "reason": "green"})
    assert refused(await client.post(f"/kanban/tasks/{t}/approve", headers=auth(guest)))
    assert svc["ds"].gate(g["gate_id"])["status"] == "pending"
    assert (await client.post(f"/kanban/tasks/{t}/approve", headers=auth(admin))).json()["lane"] == "ready"
    assert svc["ds"].gate(g["gate_id"])["content_hash"]
    # The guest edits after the merge approval; the admin re-approves the task itself.
    await client.patch(f"/kanban/tasks/{t}", headers=auth(guest), json={"note": "merge something else too"})
    assert await claim(svc, expect=204) is None
    await client.patch(f"/kanban/tasks/{t}", headers=auth(admin), json={"assignee": "@kd"})
    lease2 = (await claim(svc))["lease"]
    s = await lcall(svc, "GET", f"/internal/kanban/leases/{lease2['id']}")
    assert s["approved_gates"] == []  # the lane must ask for the merge again


async def test_an_unchanged_gate_approval_still_counts(client, pair_device, svc, scratch, switch_on):
    admin, _ = await users(pair_device)
    t = (await ready_kd(client, admin))["id"]
    lease = (await claim(svc))["lease"]
    await accept(svc, lease, scratch)
    params = {"repo": "kd-scratch", "branch": f"kd/{t}", "into": "main", "head_sha": "1a2b3c4d5e", "commits": 1}
    await lcall(svc, "POST", f"/internal/kanban/leases/{lease['id']}/gate",
                {"client_id": "g1", "kind": "merge", "params": params, "reason": "green"})
    await client.post(f"/kanban/tasks/{t}/approve", headers=auth(admin))
    lease2 = (await claim(svc))["lease"]
    s = await lcall(svc, "GET", f"/internal/kanban/leases/{lease2['id']}")
    assert [x["kind"] for x in s["approved_gates"]] == ["merge"]
