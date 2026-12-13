# [api_server] Session rewind and compress routes, and fork marks itself as a branch

**Hermes Agent 0.19.0**, Python 3.13, Linux. Upstream issue/PR draft. Local patch:
`patches/hermes-0.19.0-session-rewind-compress.patch`; apply with
`patches/apply-hermes-session-rewind-compress.sh`.

## Summary

The API server's session resources (`/api/sessions/...`) can create, list, rename,
delete, fork and chat. They can't do the other two transcript operations every other
Hermes surface has: **undo** (`/undo`, `/retry`) and **`/compress`**. The primitives
exist (`SessionDB.rewind_to_message`, `AIAgent._compress_context`), so external UIs
(mobile and web clients) can't offer those commands without driving a chat platform.

Separately, `POST /api/sessions/{id}/fork` **hides the source session's transcript**:
straight after a fork, `GET /api/sessions/{source}/messages` returns the fork's
messages.

This proposes three changes:

1. `POST /api/sessions/{session_id}/rewind`
2. `POST /api/sessions/{session_id}/compress`
3. fork writes the same `_branched_from` marker that CLI `/branch` writes.

It also adds `features.session_rewind`, `features.session_compress` and both endpoints
to `GET /v1/capabilities`, so clients can feature-detect.

## 1. Rewind

```
POST /api/sessions/{session_id}/rewind
{"message_id": 123}          # a role=user message id from GET .../messages
```

A thin wrapper over `SessionDB.rewind_to_message`: the target user message and every
later message flip to `active=0`. Rows stay on disk, and `rewind_count` is incremented.

```json
{"object": "hermes.session.rewind", "session_id": "…", "rewound_count": 2,
 "target_message": {"id": 123, "role": "user", "content": "…", …}, "new_head_id": 122}
```

`target_message` lets a client pre-fill the composer (`/retry` = rewind + resend;
`/undo` = rewind). The session id is resolved with `resolve_resume_session_id`, as
`GET .../messages` does, so ids taken from that listing always address the session
that holds them. Errors:

- 400 `invalid_message_id`: not a positive integer (strings and booleans are rejected).
- 400 `invalid_rewind_target`: the message isn't a user message.
- 404 `message_not_found`: the id isn't in this session.
- 404 `session_not_found`: unknown session.

## 2. Compress

```
POST /api/sessions/{session_id}/compress
{"focus_topic": "…"?, "keep_last": 2?, "preview": false?}
```

The HTTP twin of the gateway `/compress [focus]`, `/compress here [N]` and
`/compress --preview` commands. It uses the same engine:
`AIAgent._compress_context(force=True)`, `hermes_cli.partial_compress`
split/rejoin/preview and `summarize_manual_compression`. It also follows the same
persistence rules:

- **Rotated:** the compressed transcript is written into the new id, and a failure is fatal.
- **In place** (`compression.in_place`): `archive_and_compact` already persisted it.
- **Neither:** the original transcript is preserved (#44794, #61145).

```json
{"object": "hermes.session.compress", "compressed": true,
 "session_id": "<id to use from now on>", "previous_session_id": "…",
 "rotated": false, "in_place": true, "partial": false,
 "messages_before": 32, "messages_after": 12,
 "approx_tokens_before": 6019, "approx_tokens_after": 3956,
 "summary_aborted": false, "headline": "Compressed: 32 → 12 messages", "token_line": "…", "note": null}
```

No-op cases return 200 with `compressed: false` and a `reason`: `not_enough_messages`,
`nothing_to_compress` or `no_provider`. `preview: true` writes nothing. The route is
wrapped in `_admit_api_agent_request`, so a draining gateway refuses it like other
agent work.

**On rotation, the client must switch to `session_id`.** `GET /api/sessions/{old}/messages`
still resolves to the continuation via `resolve_resume_session_id`. But
`POST /api/sessions/{old}/chat[/stream]` does not resolve: it appends to the ended
parent. That is pre-existing behaviour, the same as after an auto-compression rotation
(#16938 surfaces the new id in that case too). It might be worth resolving there as
well, but that's out of scope here.

### Why the local patch duplicates ~40 lines (and what upstream should do instead)

`GatewaySlashCommandsMixin._handle_compress_command` (gateway/slash_commands.py)
can't be called from the API server. It finds the session through
`GatewayRunner.async_session_store.get_or_create_session(event.source)`, a
platform-chat → session mapping. API sessions are addressed by their raw `state.db`
id and never enter that store, so a synthetic `MessageEvent` would compress the
wrong session. It also needs the runner's agent cache, and it returns chat text.

The local patch therefore mirrors its orchestration in
`APIServerAdapter._compress_session_sync`, with a comment naming the function it
mirrors. The apply script refuses to run if that function's source changed.

**Upstream proposal (option B):** extract the orchestration into one shared helper,
roughly `compress_session_transcript(db, session_id, history, *, runtime_kwargs,
model, focus_topic, keep_last, platform, session_key) -> CompressOutcome`, placed in
`agent/manual_compression.py` or beside `hermes_cli/partial_compress.py`. The gateway
command then becomes: resolve the session, call the helper, render text, repoint the
`SessionEntry` on rotation. The API route becomes: resolve the id, call the helper,
return JSON. That removes the duplicate.

### Bug found on the way: rotation re-appends the whole head to the old session

With `compression.in_place: false`, `compress_context` flushes "un-persisted"
messages into the old session before ending it (#47202). `/compress` builds a fresh
temporary `AIAgent` whose messages came straight from `state.db` and carry no
`_db_persisted` marker. That flush therefore **re-appends every head message to the
old session**. Measured: a 32-message session became 60 rows (28 duplicates) after
`/compress here 2`. The gateway handler builds its temporary agent the same way, so
Telegram/Discord `/compress` has the same bug in legacy (rotation) mode.

The local patch stamps the loaded rows with `run_agent._DB_PERSISTED_MARKER` before
compressing. After that, the old session keeps exactly its 32 rows. Upstream should
do the same in the shared helper (or in the gateway handler today).
`ContextCompressor` already strips the marker from the dicts it emits.

## 3. Fork marks the child as a branch

`_handle_fork_session` creates the child with `parent_session_id=source` but without
the `_branched_from` marker that CLI `/branch` writes into `model_config`
(hermes_cli/cli_commands_mixin.py). `resolve_resume_session_id` walks forward into
any child that has no `_branched_from`, `_delegate_from` or `source='tool'` marker,
treating it as a compression continuation. So straight after a fork (observed on
0.19.0 in our fork spike, `docs/SPIKE-fork-semantics.md` on branch `fork-verify`):

- `GET /api/sessions/{source}/messages` returns **the fork's** transcript, with
  `session_id` set to the fork.
- A turn on the source lands in the source, but its listing keeps showing the fork.

The fix is one line, using the same marker shape as `/branch`:

```python
await asyncio.to_thread(db.create_session, fork_id, "api_server",
    model=source.get("model"), system_prompt=source.get("system_prompt"),
    parent_session_id=source_id,
    model_config={"_branched_from": source_id},   # ← new
)
```

With the marker in place, fork plus rewind gives **branch-at-message-N**: fork the
session, then rewind the fork to the user message after N. The source is untouched.

## Verified (scratch instance, not the live gateway)

Run with `patches/scratch-s1/s1-evidence.sh`: the API-server adapter alone, a
copied install, a scratch `HERMES_HOME` and a fresh `state.db`. All of the following passed:

- `/v1/capabilities` lists both features and both endpoints. Without a bearer token, each route returns 401.
- Rewind:
  - Rewinding the last exchange removes it from `GET .../messages`, and the rows stay with `active=0`.
  - `rewind_count` becomes 1, and the session continues normally.
  - Bad ids return 400, wrong roles return 400, unknown messages or sessions return 404.
- Profiles: a default-profile session can't be reached under `/p/partner/...`, and
  the reverse also fails (404). An unknown profile returns 404. Each profile writes
  only its own `state.db`.
- Compress in place: 32 → 12 messages, about 6.0k → 4.0k tokens, same id. The original
  32 rows are kept with `active=0`. The next turn recalls a fact that existed only in
  the summarised head.
- Compress with rotation plus `keep_last=2`: a new child id with
  `end_reason=compression` on the parent. The old id still resolves on `GET .../messages`.
  The old session keeps exactly 32 rows, and the next turn on the new id stays coherent.
- Fork: the child carries `model_config._branched_from`. After one turn in each, each
  `GET .../messages` shows only its own turn. Fork plus rewind leaves the source unchanged.

## Compatibility

All changes are additive. Existing routes and response shapes are unchanged, apart
from fork's `model_config` gaining one key, which also makes forks visible as branches
in `/resume` and `list_sessions_rich`. This is the same as CLI `/branch`.
