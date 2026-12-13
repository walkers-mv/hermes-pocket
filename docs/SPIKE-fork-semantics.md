# Spike F1.0: what `POST /api/sessions/{id}/fork` really does (Hermes 0.19.0)

Lane f1, 27 Nov 2026. Measured live against the Hermes API on `127.0.0.1:8642`, using
two throwaway sessions that I created myself (`f1 probe 19:34:00` and its fork). I made
4 agent turns, each "reply with exactly one word", with no tools. **Both sessions were deleted
at the end** (`DELETE` returned `200 deleted:true`, then `GET` returned `404 session_not_found`):

- `api_1795836843_bdf9f95b` (fork)
- `api_1795836840_60f2be28` (source)

No other session was read, forked or touched. The list calls returned other sessions'
rows, but the probe threw them away unread and kept only the rows whose ids it had created.

**Labels.** **[M]** means measured live in this run. **[S]** means read in the installed
source. **[I]** means inferred and not measured.

Redaction: message bodies are not reproduced here. Each user turn carried a probe tag
(`F1MARK_SRC1`, `F1MARK_SRC2`, `F1MARK_FORK1`, `F1MARK_SRC_AFTER`), and the tables show only
which tag a row holds. Assistant rows are shown as `a`.

## TL;DR

The fork is a **branch, and the original is taken over by it**. Hermes's fork works the
same way as the CLI `/branch`: the original is ended (`end_reason="branched"`), and the
fork is a child that holds a full copy of the transcript. The finding that matters most:
**after the fork, `GET /api/sessions/{source}/messages` returns the fork's messages**
(`session_id` = the fork id), even before anyone types in the fork. You can still chat
in the original and it accepts the turn, but that turn is then **invisible** through the
messages API. Both sessions show in `GET /api/sessions`, including with the default
`include_children=false`.

## Findings

### (a) Messages of the source and the fork, before and after a turn in the fork: [M]

Source with N=4 messages (2 turns).

| When | `GET source/messages` → `session_id`, rows | `GET fork/messages` → `session_id`, rows |
| --- | --- | --- |
| Before the fork | source, 4: SRC1 a SRC2 a (ids 55096–55099) | n/a |
| Right after the fork, no new turn | **fork**, 4: SRC1 a SRC2 a (ids 55100–55103) | fork, the same 4 |
| After 1 turn in the fork | **fork**, 6: SRC1 a SRC2 a **FORK1** a | fork, the same 6 |

- The fork copies the rows as new rows with new ids (55100+) under the fork id. That is
  a real copy at the storage level [M]. The fork response gives the fork `message_count: 4` [M].
- From the moment of the fork, opening the source returns the fork's transcript. Its
  `session_id` field is the fork's id, so a client that checks it can tell [M].
- Why [S]: `_handle_session_messages` calls `resolve_resume_session_id(source)`. That
  walk skips children carrying the `model_config._branched_from` marker, but the
  API's fork handler (`api_server.py` ~2446) calls `create_session(...,
  parent_session_id=source)` **without** `model_config`. So the marker is never written
  (`has_model_config: false` on the fork [M]). The CLI/TUI `/branch`
  (`gateway/slash_commands.py:4092`, `tui_gateway/server.py:2019`) **does** write it. The
  walk therefore follows the fork as if it were a compression continuation. This looks
  like an upstream bug in the API route, not a design choice [I].

### (b) Can you still chat in the source after the fork, and where does the turn land? [M]

- `POST /api/sessions/{source}/chat` after the fork: **200**, a normal reply, and the
  response's `session_id` = source [M].
- The source row goes from `message_count` 4 to **6**, so the turn was written to the
  source [M]. The fork row stays at 6 (4 copied + FORK1 pair), so nothing leaked into the
  fork [M].
- The source stays ended: `ended_at` and `end_reason="branched"` are unchanged. Chatting
  does not reopen it [M].
- But `GET source/messages` still returns the **fork's** 6 rows (with FORK1), not the
  source's own SRC_AFTER turn. **The source's post-fork turn can't be read through the
  messages API** [M]. Through the HTTP API the only sign that it exists is
  `message_count` [M].
- The agent's context for that turn was the source's own history (the chat handlers load
  history with `get_messages_as_conversation(session_id)`, which does no resolve) [S].
  So the model "remembers" the source, while the UI would show the fork. `/chat/stream`
  (the bridge's path) uses the same history call [S], but I tested only `/chat` [I for stream].

### (c) `GET /api/sessions`, with and without `include_children`: [M]

| Moment | default (`include_children=false`) | `include_children=true` |
| --- | --- | --- |
| Right after the fork | **both** source and fork | both |
| End of the probe | **both** | both |

- The fork is listed by default. `_LISTABLE_CHILD_SQL` keeps a child when it has the
  marker **or** when its parent has `end_reason='branched'` and `child.started_at >=
  parent.ended_at` [S]. The second case held (ended 843.775, fork started 843.795) [M].
- The source is listed too (it is a root; being ended does not hide it) [M]. It shows
  `ended_at` and `end_reason:"branched"`.
- The fork's title is auto-set to `"<source title> #2"` (`get_next_title_in_lineage`) [M].
- The rows are ordered by last activity. The source moved above the fork after its
  post-fork turn [M].
- Fragile [S/I]: that second case breaks if the source is later reopened and re-ended
  with another reason. Upstream issue #20856 is the case the marker was added for. Then
  the API fork would disappear from the default list.

### (d) The source's `end_reason` and `ended_at` after the fork: [M]

`ended_at: 1795836843.7754817` (the moment of the fork; it was `null` before),
`end_reason: "branched"`. The fork has `ended_at: null`, `end_reason: null`,
`parent_session_id: <source>`. Neither changed after later turns in either session.

### (e) Through the bridge: not measured (there is no fork route yet) [S/I]

- `bridge/src/hermes_mobile_bridge/app.py:331` `GET /sessions` forwards only `limit` and
  `offset`, so upstream uses `include_children=false`. Given (c), the phone would show
  **two chats**: "X" and "X #2". The response does carry `end_reason`/`parent_session_id`
  [S], so the app could label the original. F1.1 does **not** need to pass
  `include_children=true`, which would also bring back subagent and compression rows [I].
- `GET /sessions/{source}/messages` proxies the upstream messages call, so tapping the
  original would show the **fork's** transcript, growing as the fork grows [I, from (a)].
- Sending in the original through the bridge would work but would disappear from view,
  as in (b) [I].

## Recommendation

**Ship it as a branch, with the original archived.** Don't use copy wording. A true copy
(two independent chats that can both be continued and read) needs an upstream change.
Either:

1. **Upstream fix (small):** the API fork route should write
   `model_config={"_branched_from": source_id}`, like CLI/TUI `/branch` already does. That
   one line stops `resolve_resume_session_id` from redirecting the source to the fork,
   and makes the listing survive a reopen. It fits the S1 patch package. I have not
   tested this [I]. Or:
2. **A bridge workaround, if the owner wants (a) before upstream changes:** the bridge treats
   `end_reason == "branched"` sessions as **read-only** (the app hides the composer and
   the bridge returns 409 on `POST /sessions/{id}/messages`). Its `GET .../messages` keeps
   the source's own rows by **discarding the response when the returned `session_id` ≠ the
   requested id**. But there is no HTTP route that returns the source's own rows after the
   fork, so today the bridge can only show "the original moved to X #2". It cannot show
   the original's frozen transcript. A true frozen copy of the original needs fix 1.

So the decision for F1.1/F1.2:
- `POST /sessions/{id}/fork` → open the new chat.
- Mark the original as archived/read-only in the list (use `end_reason == "branched"`),
  and block sends to it in the bridge (409). Otherwise the user's turns vanish (b).
- Opening the original after a fork shows the fork's transcript until fix 1 lands. Say
  so in the UI, don't hide it.

**Honest UI wording** (menu item, then the confirmation sheet):

> **Branch chat**
> Continue this conversation in a new chat. The new chat starts with everything so far.
> The original is archived and can't be continued.

In the list, show the original as **"X (archived, continued in X #2)"**. Don't use
"Fork" or "Copy", because both imply that two chats stay alive. Once fix 1 is in and the
original's own transcript is readable again, the sheet can say "The original is kept
read-only."

## How to re-run

The probe script was scratch-only and isn't committed (it reads `API_SERVER_KEY` from
`~/.hermes/.env` without printing it). Its flow: create a session titled `f1 probe <time>`
→ 2 turns → fork `{}` → GET the rows, messages and both list variants → 1 turn in the
fork → 1 turn in the source → GET everything again → DELETE both → verify 404. It used 4
agent turns in all, with about 1.3–1.8 s per turn.
