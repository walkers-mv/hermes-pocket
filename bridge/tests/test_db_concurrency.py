"""P0 regression (h1): the Store's one SQLite connection is used from many threads.

FastAPI runs the sync `principal()` dependency (store.authenticate) in its
threadpool, so concurrent requests hit the shared connection from different
threads at once. Unlocked, that raised sqlite3.InterfaceError / returned None:
401s (the 1.3.0 app then signs out) and 500s.
"""

import asyncio
import inspect
import threading
from pathlib import Path

import pytest

import hermes_mobile_bridge
from conftest import auth
from hermes_mobile_bridge.db import GuardedConnection, Store

pytestmark = pytest.mark.anyio

ROUNDS, PARALLEL = 5, 40


async def test_parallel_authenticated_requests_never_401_or_500(client, fake, pair_device):
    fake.history = [{"id": 1, "role": "assistant", "content": "hi"}]
    token = await pair_device()
    statuses: list[int] = []
    for _ in range(ROUNDS):
        rs = await asyncio.gather(*(client.get("/sessions/s1/messages", headers=auth(token))
                                    for _ in range(PARALLEL)))
        statuses += [r.status_code for r in rs]
    bad = {s: statuses.count(s) for s in set(statuses) if s != 200}
    assert bad == {}, f"{bad} of {len(statuses)} requests failed"


# ---------------------------------------------------------------- structural
SRC = Path(hermes_mobile_bridge.__file__).parent


def public_methods() -> set[str]:
    return {n for n, f in inspect.getmembers(Store, inspect.isfunction) if not n.startswith("_")}


def test_every_store_method_holds_the_lock():
    unlocked = sorted(n for n in public_methods() | {"_migrate"}
                      if not getattr(getattr(Store, n), "__store_locked__", False))
    assert unlocked == [], f"Store methods not under the lock: {unlocked}"


def test_connection_is_only_reachable_through_the_guard(store):
    assert isinstance(store.conn, GuardedConnection)
    for raw_api in ("cursor", "executemany", "commit", "backup", "create_function"):
        assert not hasattr(store.conn, raw_api), raw_api  # nothing that bypasses the lock
    # No other module opens its own connection or reaches for the raw one.
    for path in SRC.rglob("*.py"):
        text = path.read_text()
        if path.name == "db.py":
            assert text.count("sqlite3.connect(") == 1  # GuardedConnection.__init__
            continue
        assert "sqlite3.connect(" not in text and "._raw" not in text, path


# Every public Store method, with arguments, so it can be run under concurrency.
# A method added to Store (e.g. by S2) fails test_every_public_method_has_a_call
# until it gets an entry here, and is then exercised by the hammer below.
def _calls(store, ctx, i, j):
    p = ctx["p"]
    code = store.create_pair_code(ctx["uid"], 600)
    spare = store.redeem_pair_code(code, f"spare{i}_{j}")  # a device of its own to revoke
    kt = store.kanban_create_task("default", ctx["uid"], {"title": f"k{i}_{j}"})["id"]
    ku = store.kanban_create_task("default", ctx["uid"], {"title": f"u{i}_{j}"})["id"]  # to delete
    sp = store.active_device(spare[0])
    ev = store.add_notification(user_id=p.user_id, profile="default", kind="run_finished",
                                title="t", body="b", data={"i": i}, dedupe_key=f"k{i}_{j}")
    row = store.start_run(p, f"s{i}")
    mon = store.create_monitor_token(f"m{i}_{j}")[1]  # R7
    store.create_monitor_token(f"mr{i}_{j}")  # R7: one to revoke
    return {
        "create_monitor_token": lambda: mon,
        "rotate_monitor_token": lambda: store.rotate_monitor_token(f"mx{i}_{j}"),  # no such: None
        "revoke_monitor_token": lambda: store.revoke_monitor_token(f"mr{i}_{j}"),
        "list_monitor_tokens": lambda: store.list_monitor_tokens(),
        "authenticate_monitor": lambda: store.authenticate_monitor(mon),
        "token_kind": lambda: store.token_kind(ctx["token"]),
        "active_device": lambda: store.active_device(p.device_id),
        "add_notification": lambda: ev,
        "authenticate": lambda: ctx["miss"].append(1) if store.authenticate(ctx["token"]) is None else None,
        "create_pair_code": lambda: code,
        "delete_device_push_tokens": lambda: store.delete_device_push_tokens(sp.device_id),
        "drop_push_token": lambda: store.drop_push_token(f"tok{i}_{j}"),
        "get_card": lambda: store.get_card("default", f"c{i}"),
        "get_notification": lambda: store.get_notification(p.user_id, ev),
        "get_or_create_user": lambda: store.get_or_create_user("alice"),
        "admin_user_ids": lambda: store.admin_user_ids(),
        "device_owner": lambda: store.device_owner(sp.device_id),
        "user_count": lambda: store.user_count(),
        "get_run": lambda: store.get_run(row),
        "get_user": lambda: store.get_user("alice"),
        "get_user_by_id": lambda: store.get_user_by_id(p.user_id),
        "list_devices": lambda: store.list_devices(),
        "list_notifications": lambda: store.list_notifications(p.user_id),
        "count_unread_notifications": lambda: store.count_unread_notifications(p.user_id),  # RD-B5
        "list_runs": lambda: store.list_runs(p, "s1", 20),  # RD-B6
        "mark_notification": lambda: store.mark_notification(p.user_id, ev, "read_at"),
        "push_tokens_for_user": lambda: store.push_tokens_for_user(p.user_id),
        "put_card": lambda: store.put_card("default", f"c{i}", "{}"),
        "redeem_pair_code": lambda: spare,
        "revoke_device": lambda: store.revoke_device(sp.device_id),
        "set_push_token": lambda: store.set_push_token(sp, platform="fcm", token=f"tok{i}_{j}",
                                                       device_name="d"),
        "start_run": lambda: row,
        "update_run": lambda: store.update_run(row, status="completed", event_count=j, input_tokens=j or None,
                                               api_calls=j % 3 or None),
        # RUNFIX: boot-only in the app; hammered here for lock safety alone.
        "close_orphaned_runs": lambda: store.close_orphaned_runs(),
        # RX reactions and replies
        "toggle_reaction": lambda: store.toggle_reaction(p, f"s{i}", j % 4, ("up", "down")[j % 2]),
        "session_reactions": lambda: store.session_reactions(p, f"s{i}"),
        "unreported_reactions": lambda: store.unreported_reactions(p, f"s{i}", ("up", "down")),
        "mark_reactions_reported": lambda: store.mark_reactions_reported(p, [j + 1]),
        "mark_reactions_reported_before": lambda: store.mark_reactions_reported_before(
            p, f"s{i}", ("up", "down"), {"created_at": float(j), "id": j + 1}),
        "put_reply": lambda: store.put_reply(p, f"s{i}", f"turn{i}_{j}x", j),
        "bind_reply": lambda: store.bind_reply(p, f"s{i}", f"turn{i}_{j}x", j + 1),
        "session_replies": lambda: store.session_replies(p, f"s{i}"),
        "get_session_model": lambda: store.get_session_model(p, f"s{i}"),
        "set_session_model": lambda: store.set_session_model(p, f"s{i}", None if j % 3 == 0 else f"m{j}"),
        "add_rotation": lambda: store.add_rotation("default", f"r{i}_{j}", f"r{i}_{j + 1}"),
        "rotated_to": lambda: store.rotated_to("default", f"r{i}_0"),
        # W1-B
        "resolve_approvals": lambda: store.resolve_approvals(p.user_id, f"run{i}"),
        "set_job_delivery": lambda: store.set_job_delivery(p, f"{i:012x}", ("off", "brief", "alert")[j % 3]),
        "job_deliveries": lambda: store.job_deliveries(p),
        "job_subscribers": lambda: store.job_subscribers("default", f"{i:012x}"),
        "forget_job": lambda: store.forget_job("default", f"{i + 100:012x}"),
        "set_session_flag": lambda: store.set_session_flag(p, f"s{i}", ("pinned", "archived")[j % 2], j % 3 != 0),
        "session_flags": lambda: store.session_flags(p),
        "flagged_sessions": lambda: store.flagged_sessions(p, "pinned"),
        "user_profiles": lambda: store.user_profiles(),
        "users_with_profile": lambda: store.users_with_profile("default"),
        "swap_flag": lambda: store.swap_flag(f"f{i}", "on" if j % 2 else "off"),
        "get_flag": lambda: store.get_flag(f"f{i}"),
        "cron_initialized": lambda: store.cron_initialized("default"),
        "cron_mark_initialized": lambda: store.cron_mark_initialized("default"),
        "cron_unseen": lambda: store.cron_unseen("default", [f"cron_{i}_{j}", f"cron_{i}_{j + 1}"]),
        "cron_mark_seen": lambda: store.cron_mark_seen("default", [f"cron_{i}_{j}"]),
        "cron_prune_seen": lambda: store.cron_prune_seen(0.0),
        "cron_job_statuses": lambda: store.cron_job_statuses("default"),
        "cron_set_job_status": lambda: store.cron_set_job_status("default", f"{i:012x}", "ok", str(j)),
        # W2-B
        "last_run_tokens": lambda: store.last_run_tokens(p, f"s{i}"),
        "session_uploads": lambda: store.session_uploads("default", f"s{i}"),
        "forget_session_uploads": lambda: store.forget_session_uploads("default", f"gone{i}"),
        "add_upload": lambda: store.add_upload(p, upload_id=f"up{i:04d}_{j:04d}_xxxxxxxx", session_id=f"s{i}",
                                               name="a.png", mime="image/png", kind="image", size=j),
        "get_upload": lambda: store.get_upload(p, f"up{i:04d}_{j:04d}_xxxxxxxx"),
        "delete_upload": lambda: store.delete_upload(p, f"up{i:04d}_{max(j - 1, 0):04d}_xxxxxxxx"),
        # W3-B
        "record_approval_request": lambda: store.record_approval_request(
            p, session_id=f"s{i}", run_id=f"run{i}", index=j, keys=["recursive delete"]),
        "record_approval_answer": lambda: store.record_approval_answer(p, f"run{i}", "once"),
        "approval_counts": lambda: store.approval_counts(p, 0.0),
        "add_temporary": lambda: store.add_temporary(p, f"tmp{i}_{j}", 1e12),
        "temporary_sessions": lambda: store.temporary_sessions(p),
        "get_temporary": lambda: store.get_temporary("default", f"tmp{i}_{j}"),
        "due_temporary": lambda: store.due_temporary(0.0),
        "forget_session": lambda: store.forget_session("default", f"tmp{i}_{max(j - 1, 0)}"),
        # W3b-B
        "user_devices": lambda: store.user_devices(ctx["uid"]),
        "revoke_user_device": lambda: store.revoke_user_device(ctx["uid"] + 1000, 1),  # foreign: no-op
        "list_uploads": lambda: store.list_uploads(p),
        "set_library_pin": lambda: store.set_library_pin(p, "artifact", f"a{i}_{j % 3}", j % 2 == 0),
        "library_pins": lambda: store.library_pins(p),
        "note_artifact_sessions": lambda: store.note_artifact_sessions("default", f"s{i}", [f"a{j % 5}"]),
        "artifact_sessions": lambda: store.artifact_sessions("default"),
        "set_artifact_state": lambda: store.set_artifact_state("default", f"a{j % 3}", f"k{i}", "1" if j % 2 else None,
                                                               max_keys=32, max_total=16384),
        "artifact_state": lambda: store.artifact_state("default", f"a{j % 3}"),
        "recent_artifact_state": lambda: store.recent_artifact_state("default"),
        # WIKI1
        "wiki_meta": lambda: store.wiki_meta("notes"),
        "set_wiki_meta": lambda: store.set_wiki_meta("notes", f"p{i}/{j % 4}.md", "order",
                                                     None if j % 5 == 4 else str(j)),
        "move_wiki_meta": lambda: store.move_wiki_meta("notes", f"p{i}", "recipes", f"q{i}_{j}"),
        "delete_wiki_meta": lambda: store.delete_wiki_meta("recipes", f"q{i}_{max(j - 1, 0)}"),
        # A1
        "add_crash": lambda: store.add_crash(p, {
            "report_id": f"rep{i:04d}_{j:04d}", "kind": "native", "app_version": "1.11.3", "version_code": 1,
            "exception": "E", "message": "", "stack": "at a(F.kt:1)", "signature": f"sig{j % 3}",
            "occurred_at": 1e9 + j}, max_rows=50),
        "crash_count": lambda: store.crash_count(p.user_id, 0.0),
        "list_crashes": lambda: store.list_crashes(p.user_id, limit=5),
        # SEND (P1-A)
        "begin_turn": lambda: store.begin_turn(p, f"turn{i:04d}_{j % 4}", f"s{i}", "h" * 64),
        "update_turn": lambda: store.update_turn(p, f"turn{i:04d}_{j % 4}", state="running", run_id=f"run_{j}"),
        "get_turn": lambda: store.get_turn(p, f"turn{i:04d}_{j % 4}"),
        # KANBAN v1
        "kanban_create_task": lambda: store.kanban_create_task(
            "default", p.user_id, {"title": f"t{i}_{j}"}, lane=("blocked" if j % 2 else "triage")),
        "kanban_get_task": lambda: store.kanban_get_task("default", kt),
        "kanban_update_task": lambda: store.kanban_update_task("default", kt, {"note": f"n{j}",
                                                                                "note_kind": "info"}),
        "kanban_move_task": lambda: store.kanban_move_task("default", kt, ("blocked", "todo")[j % 2],
                                                           "q?" if j % 2 == 0 else None),
        "kanban_resolve": lambda: store.kanban_resolve("default", kt, ("approve", "deny")[j % 2], "alice"),
        "kanban_delete_task": lambda: store.kanban_delete_task("default", ku),
        "kanban_lane_counts": lambda: store.kanban_lane_counts("default"),
        "kanban_list_lane": lambda: store.kanban_list_lane("default", "blocked", limit=5),
        "kanban_add_link": lambda: store.kanban_add_link("default", kt, ku),
        "kanban_remove_link": lambda: store.kanban_remove_link("default", kt, ku),
        "kanban_links": lambda: store.kanban_links("default", kt),
        "kanban_add_run": lambda: store.kanban_add_run("default", kt, f"r{j}", None, None),
        "kanban_runs": lambda: store.kanban_runs("default", kt),
        "kanban_add_comment": lambda: store.kanban_add_comment("default", kt, "alice", f"c{j}"),
        "kanban_comments": lambda: store.kanban_comments("default", kt, limit=5),
        # kanban v2 overlay (native board)
        "kanban_overlay": lambda: store.kanban_overlay([f"t_{i:04x}{j:04x}"]),
        "kanban_overlay_set": lambda: store.kanban_overlay_set("default", f"t_{i:04x}{j:04x}",
                                                               {"note": f"n{j}", "note_kind": "info"}),
        "kanban_overlay_touch": lambda: store.kanban_overlay_touch("default", f"t_{i:04x}{j:04x}"),
        "kanban_comment_kinds": lambda: store.kanban_comment_kinds([i * 1000 + j]),
        "kanban_comment_kind_set": lambda: store.kanban_comment_kind_set(i * 1000 + j, "t_x", "user", "decision"),
        "kanban_overlay_add_run": lambda: store.kanban_overlay_add_run("default", "t_x", f"r{j}", None, None),
        "kanban_overlay_runs": lambda: store.kanban_overlay_runs("default", "t_x"),
        "kanban_map_get": lambda: store.kanban_map_get("task", f"k_{i}{j}"),
        "kanban_map_set": lambda: store.kanban_map_set("task", f"k_{i}{j}", f"t_{i}{j}", "default"),
    }


NOT_HAMMERED = {"close"}  # ends the store; covered by the lock scan above


def _ctx(store):
    user = store.get_or_create_user("alice")
    _, token, _ = store.redeem_pair_code(store.create_pair_code(user["id"], 600), "pixel")
    return {"uid": user["id"], "token": token, "p": store.authenticate(token), "miss": []}


def test_every_public_method_has_a_call(store):
    named = set(_calls(store, _ctx(store), 0, 0))
    missing = sorted(public_methods() - NOT_HAMMERED - named)
    assert missing == [], f"add these Store methods to _calls() in {__file__}: {missing}"


def test_every_public_store_method_is_safe_across_threads(store):
    ctx = _ctx(store)
    errors: list[BaseException] = []
    start = threading.Barrier(12)

    def worker(i: int) -> None:
        try:
            start.wait()
            for j in range(25):
                calls = _calls(store, ctx, i, j)
                for name in sorted(calls):
                    calls[name]()
                # Ad-hoc use of the connection is serialised too.
                store.conn.execute("SELECT COUNT(*) FROM devices").fetchone()
        except BaseException as exc:  # noqa: BLE001 - collected for the assert
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == [] and ctx["miss"] == [], (len(ctx["miss"]), [repr(e) for e in errors[:3]])
    assert store.conn.execute("SELECT COUNT(*) FROM runs").fetchone()[0] == 12 * 25
