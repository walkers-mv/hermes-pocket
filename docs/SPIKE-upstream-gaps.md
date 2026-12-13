# Spike: upstream gaps (FEATURES.md "Spike first")

Read-only investigation against the installed Hermes, `Hermes Agent v0.19.0 (2026.7.20)`.
Paths below are relative to
`~/.local/share/uv/tools/hermes-agent/lib/python3.13/site-packages/`.
`api_server.py` means `gateway/platforms/api_server.py`.

Everything here comes from reading source. Nothing was run against a live Hermes. Where a
conclusion still needs a live probe, it says so.

---

## 1. Approvals on `/api/sessions/{id}/chat/stream`

**Verdict: no. The session chat stream never emits an approval event, and nothing can
resolve one. A gated command does not block and does not fail the run. It returns a
`pending_approval` tool result to the model, which goes into a queue that nothing reads.
Approvals only work on `/v1/runs`.**

### What the session stream wires up

- Route: `api_server.py:1497` `("POST", "/api/sessions/{session_id}/chat/stream", self._handle_session_chat_stream)`.
- `_handle_session_chat_stream` (`api_server.py:2512`) builds exactly two callbacks:
  `_delta` → `assistant.delta`, and `_tool_progress` (`api_server.py:2564-2569`), which
  forwards only `reasoning.available` (as `tool.progress`) and `tool.started|completed|failed`.
  There is no `approval` branch. The handler never calls `register_gateway_notify`.
- It runs the turn through `_run_agent` (`api_server.py:2583-2593`). That binds the session
  context with `session_key = gateway_session_key or session_id` (`api_server.py:4697`)
  and `platform="api_server"` (`_bind_api_server_session`, `api_server.py:4625-4654`).

### What the approval core does in that context

- `_is_gateway_approval_context()` returns `bool(_get_session_platform())`
  (`tools/approval.py:245`). `platform="api_server"` is truthy, so the session path counts
  as a **gateway** context, not CLI and not "no human".
- Terminal commands go through `check_all_command_guards` (`tools/approval.py:3173`). Its
  gateway branch at `tools/approval.py:3420-3423` looks up `_gateway_notify_cbs[session_key]`.
  On the session path that lookup is always empty, so it falls through to the
  "no gateway callback registered" fallback at `tools/approval.py:3521-3545`:
  `submit_pending(session_key, pending_data)` (`:3536`), then it returns
  `{"approved": False, "status": "pending_approval", "approval_pending": True, "command": ..., "description": ...}` (`:3540`).
  `check_execute_code_guard` does the same thing (`:3759-3763`), and so does the generic
  `_run_approval_gate` (`:2812-2830`, `"status": "approval_required"`).
- `terminal_tool.py:2388-2402` turns that into the tool's JSON result
  (`"status": "pending_approval"`, `exit_code: -1`). The command does **not** run. The
  model gets this as an ordinary tool result and keeps going. Usually it writes a reply
  along the lines of "I need your approval to run X".
- `submit_pending` stores the request in `_pending` (`tools/approval.py:2016`, `:2115-2118`).
  In the whole package (excluding tests), the only accesses are that write and a
  `_pending.pop` in `clear_session` (`:2150`). **Nothing ever reads it.** So no API, CLI
  or gateway path can approve a request queued this way.

### What reaches the phone

- `tool.started` for `terminal`.
- `tool.completed` with `preview: null, args: null`. The executor does pass the tool result
  (`agent/tool_executor.py:915-920`, `result=function_result`), but `_tool_progress` drops
  `**kwargs` (`api_server.py:2569`). The `pending_approval` status never reaches the stream.
- `assistant.delta` / `assistant.completed` with whatever the model says about it.
- `run.completed` as normal. The stream does not block, there is no error, and there is
  no approval event.

The only signal the app could use is a guess from the model's prose. That doesn't qualify
as an approval card, and even if the user says "yes", nothing can approve a `_pending`
entry. Retrying just gates the command again.

### Why `/v1/runs` works

- `_handle_runs` (`api_server.py:4810`) sets `approval_session_key = run_id`
  (`:4890`), records it in `_run_approval_sessions` (`:4897`), and registers
  `_approval_notify` with `register_gateway_notify(approval_session_key, _approval_notify)`
  (`:5012`).
- `_approval_notify` (`api_server.py:4962-4991`) pushes this onto the run's SSE queue:
  `{"event": "approval.request", "run_id", "timestamp", "command" (redacted), "description", "pattern_key", "pattern_keys", "choices": [...], "smart_denied"?, "allow_permanent"?}`.
  `choices` comes from `_approval_event_choices` (`api_server.py:71-74`). It also sets the
  run status to `waiting_for_approval`.
- The agent thread then **blocks** in `_await_gateway_decision` (`tools/approval.py:3058`)
  until it gets an answer or `_get_approval_timeout()` passes (`:3115`; default **60 s**,
  config key `approvals.timeout`, `:2493-2496`). A timeout counts as a deny
  ("Silence is not consent").
- `POST /v1/runs/{id}/approval` (`api_server.py:5224`) looks up
  `_run_approval_sessions[run_id]` (`:5256`). If the run is unknown it returns 409
  `approval_not_active`. Otherwise it calls `resolve_gateway_approval` and emits
  `approval.responded`.
- A session-stream `run_id` is never placed in `_run_approval_sessions`, so calling
  `/v1/runs/{id}/approval` with a session-stream run id always returns 409.

**Consequence for the app:** the approval card cannot live on today's chat path
(`bridge/src/hermes_mobile_bridge/app.py:499` uses `/chat/stream`). Approvals need the chat
run to go through `/v1/runs`. That's a decision about the stream/relay path, not a UI task.

Also note: the 60 s upstream timeout means a phone that stays locked longer than that gets
an automatic deny. That fits "a run is never cancelled by a socket", but the approval card
needs a push or Inbox entry to be useful. That part is M2+ scope.

---

## 2. `/model`, `/compress`, `/skills`, `/usage`

**Verdict: `/skills` has an endpoint. `/usage` has one (session counters plus per-turn
usage). `/model` exists only as a gateway command, with a narrow per-request alias escape
hatch on `/v1/runs`. `/compress` exists only as a gateway command; nothing triggers it over HTTP.**

The gateway handlers are all in `gateway/slash_commands.py`: `_handle_model_command`
`:1435`, `_handle_skills_command` `:3048`, `_handle_compress_command` `:3362`,
`_handle_usage_command` `:4217`. The API server does **not** route chat text through them.
`_session_chat_user_message` (`api_server.py:385-396`) just normalizes `message`/`input`,
and `api_server.py` has no slash-command dispatch. A message `"/compress"` sent to the
chat stream would go to the model as plain text.

| Command | Status | Evidence |
| --- | --- | --- |
| `/skills` | **Endpoint exists** | `GET /v1/skills` (`api_server.py:1487`, handler `:2073-2102`). Returns `{object:"list", data:[{name, description, category, ...}]}` from `tools.skills_tool._find_all_skills`. Advertised as `skills_api: True` in `/v1/capabilities` (`:2041`, `:2059`). Related: `GET /v1/toolsets` (`:1488`, `:2104`). |
| `/usage` | **Endpoint exists (read-only)** | `GET /api/sessions/{id}` returns `_session_response` (`api_server.py:2175-2190`), which includes `input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated_cost_usd, actual_cost_usd, api_call_count, message_count, tool_call_count, model`. Per turn: `run.completed.usage` `{input_tokens, output_tokens, total_tokens}` on the session stream (`:2606-2612`) and on `/v1/runs` (`:5070-5076`). No rate-limit or quota view; that part of gateway `/usage` has no HTTP equivalent. |
| `/model` | **Gateway command only** (for an existing session) | `PATCH /api/sessions/{id}` allows only `{"title", "end_reason"}` (`api_server.py:2375`), so it can't change the model. The session chat stream passes no `route` to `_run_agent` (`:2583-2593`), so it always uses the global model or a gateway override. `POST /api/sessions` stores `model` on the row (`:2290`), but that only labels the row. Per request: `/v1/runs`, `/v1/responses` and `/v1/chat/completions` take `body.model`, resolved via `_resolve_route` (`:1719-1723`; `:4931`, `:3930`) against **config-defined `model_routes` aliases only** (`:1690-1717`, listed by `GET /v1/models`). That's per turn, not a stored session setting. A gateway `/model` override is honoured by the API server (`_session_model_override_for`, `:1725-1744`, used at `:1809`), but only the gateway command can set it (`gateway/run.py:17480`). |
| `/compress` | **Gateway command only** | No route in `_http_route_table` (`api_server.py:1476-1525`). Automatic compression still happens inside the agent, and `_run_agent` reports any resulting session rotation via `result["session_id"]` (`:4724-4729`), which the stream echoes as `session_id` on `assistant.completed`/`run.completed` (`:2596`). The bridge must follow that id. A manual trigger isn't possible over HTTP. |

Artboard 3 can show `/skills` (list) and `/usage` (read). `/model` could only be a
per-turn picker over configured aliases, and only if chat moves to `/v1/runs`. `/compress`
shouldn't appear.

---

## 3. Branch from message N

**Verdict: a fork route exists, `POST /api/sessions/{id}/fork`, and costs 0 LLM tokens. But
it copies the whole transcript, takes no `N`, and Hermes 0.19.0 has no HTTP route to
truncate a session. An exact "continue from message N" isn't possible without inventing
an endpoint or writing Hermes' `state.db` directly. Both are off the table.**

### Option A: `POST /api/sessions/{id}/fork` (exists)

- Route `api_server.py:1495`. Handler `_handle_fork_session` `:2422-2467`.
  Body: optional `id`/`session_id`, `title`. It:
  1. `db.end_session(source_id, "branched")` (`:2445`), which **ends the source session**.
  2. `db.create_session(fork_id, "api_server", model=..., system_prompt=..., parent_session_id=source_id)` (`:2446-2452`).
  3. `db.replace_messages(fork_id, db.get_messages(source_id))` (`:2453-2454`). All messages, no slicing.
- **Cost: 0 tokens.** It's a SQLite copy.
- **Gap:** there's no `N`. And `replace_messages` / `rewind_to_message` (`hermes_state.py:4359`,
  `:5164`) exist only in SessionDB; no API route calls them for truncation. `PATCH` allows
  only title/end_reason (`api_server.py:2375`).
- **Hazard (read from source, needs a live check):** the CLI `/branch` writes a
  `model_config={"_branched_from": parent}` marker (`gateway/slash_commands.py:4092`). The
  API fork doesn't. `resolve_resume_session_id` (`hermes_state.py:4753-4840`) skips
  children only if they carry that marker (`:4824`), and it returns the deepest node in the
  chain that has messages. So after an API fork, `GET /api/sessions/{source}/messages`
  (which resolves through it, `api_server.py:2414`) should return **the fork's**
  transcript, not the source's. The source still shows up in the list through the legacy
  `end_reason='branched'` heuristic (`hermes_state.py:73-79`). But the chat stream on the
  source loads the source's own rows (`get_messages_as_conversation(session_id)`, no resolve,
  `api_server.py:2223-2231`), so what the app displays and what the model sees would
  disagree. Confirm this with a scratch session before shipping fork.

### Option B: `POST /api/sessions`, then replay history through `chat/stream`

- `POST /api/sessions` creates an **empty** row (`api_server.py:2262-2351`). It can't
  insert messages. The only way to add messages is to run agent turns.
- Replaying N messages means about N/2 full agent turns. The model **regenerates** every
  assistant reply (so the branch isn't the same conversation), tools **run again** (side
  effects), and the cost is quadratic: about Σₖ prompt(k) ≈ N²/2 × average message size,
  plus output tokens. **Rejected.**

### Option C: new session plus `/v1/runs` with `conversation_history = source[:N]`

- `/v1/runs` accepts `session_id` (`api_server.py:4884`) and `conversation_history`
  (`:4838-4855`), and shares `_create_agent(session_id=..., session_db=...)` with the
  session path (`:1866`, `:1872`). So the new turn persists into the target session.
- **But the seeded history is never persisted.** `_flush_messages_to_session_db_unlocked`
  skips every dict that came in through `conversation_history` (`run_agent.py:1906-1909`,
  `:1930-1932`). The new session's DB ends up holding only the new turn. Every later turn
  would need the bridge to put `source[:N]` back in front, which means the bridge owns the
  lineage. That's the "second history store" AGENTS.md forbids, even if it's only a pointer
  `(source_id, N)`.
- History is also flattened to `{"role": str, "content": str}` (`:4855`): `tool_calls`
  and `tool_call_id` are lost. Whether the provider accepts the orphaned `tool` rows
  that result can't be determined from source. The safe move is to send user/assistant
  text only.
- Token cost per turn is the same as a normal turn over N messages, with no extra replay
  cost. The problem is durability, not tokens.

### `parent_session_id`

It exists, and fork sets it (`api_server.py:2451`). The bridge can't set it on its own:
`POST /api/sessions` doesn't accept it (`:2290-2346`), and PATCH doesn't either. It's a
lineage marker, not a way to inherit messages.

---

## Recommended path (no invented endpoints)

1. **Approvals → move the chat run path to `/v1/runs`.** This is the only path where
   approvals exist. The bridge would: `GET /api/sessions/{id}/messages`, then `POST /v1/runs`
   with `{session_id, input, conversation_history}` (user/assistant text), hold the single
   `GET /v1/runs/{id}/events` subscription, map `approval.request` to the card, and call
   `POST /v1/runs/{id}/approval` and `/stop`. Costs and caveats the bridge has to absorb
   (each needs a contract test, and the stream/relay path must be called out as touched):
   - `/v1/runs/{id}/events` frames are `data:`-only, with the name inside the JSON and **no
     `seq`** (`api_server.py:5212`). Names differ (`message.delta`, `tool.started` with
     `tool`, `run.failed`, `run.cancelled`). The bridge must assign `seq` and map names
     to keep the app's current event contract.
   - It's a single-consumer queue that is removed when the subscriber leaves
     (`:5216-5219`). The bridge's pump has to be that one subscriber. The bridge already
     owns detach and replay, so this fits.
   - History fidelity drops: tool calls are flattened (`:4855`), while the session path
     loads full rows (`:2223-2231`). Same token cost per turn.
   - Upstream detach behaviour is better on `/v1/runs`: the run is a background task that
     outlives its HTTP response (`:5139-5155`). The session stream interrupts the agent on
     disconnect (`:2620-2630`, `:2678`).
   - Approval timeout is 60 s upstream by default (`tools/approval.py:2493-2496`). Raising
     it is a `~/.hermes` config change for a human to make, not this repo.
   If approvals can wait, staying on `/chat/stream` is fine for everything else, but the
   UI must not show an approval card there.

2. **Commands:** ship `/skills` (`GET /v1/skills`) and `/usage` (`GET /api/sessions/{id}` and
   `run.completed.usage`). Leave `/compress` out. `/model` is only possible as a per-turn
   alias picker over `GET /v1/models`, and only after step 1. Otherwise leave it out.

3. **Branching:** the cheapest real option is **`POST /api/sessions/{id}/fork` at the latest
   message (0 tokens)**. Offer "branch from here" only on the **last** message until Hermes
   adds a truncating fork. Before shipping, probe the `resolve_resume_session_id` hazard
   above on a scratch session. If it reproduces, the bridge must read the source's messages
   some other way or warn. Don't build branch-at-N on Option B (regenerates, reruns tools,
   O(N²) tokens) or Option C (the bridge would own lineage). An upstream request worth
   filing: `fork` with `{"up_to_message_id": ...}` plus the `_branched_from` marker.
