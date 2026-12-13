# Dispatcher fixtures (lane kd-app): real bridge responses

Every `.json` here is a PHONE-route response captured from the bridge at kd-phase1 `008b01a`
(detail `dispatch` block: a516fc7; `active.holder`: 008b01a).
They come from the bridge's own test harness (fake sidecar, temp allowlist, scratch git repo; no network),
replaying the flows of these tests in `bridge/tests/test_kanban_dispatch.py`:

| File | Flow it replays |
| --- | --- |
| `detail_running.json` (with `dispatch`), `lane_running.json`, `run_events.json`, `dispatch_active.json` | `test_show_accept_notes_and_timeline` (claim, accept, notes "Starting"/"Tests pass") |
| `stop_200.json`, `stop_409.json` | `test_stop_from_the_phone_then_cancelled_release` |
| `detail_merge_gate.json`, `dispatch_idle.json` | `test_gate_question_approve_and_pinned_merge` (merge gate, 3 commits, head 1a2b3c4d5e) |
| `revoke_404.json` | `test_revoked_token_and_phone_revoke` (second revoke) |
| `dispatch_off.json` | `PUT /kanban/dispatch {enabled:false}` |
| `move_running_409.json` | v2.2c `running_is_dispatcher_only` |

Regenerate by dumping the matching responses from the bridge test suite (`bridge/tests`).

`detail_running.json` carries a live lease (`dispatch.lease`, gate null); `detail_merge_gate.json` a gated
lease and the pending merge gate with its params.
