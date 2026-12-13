# Hermes Mobile — app (M1)

Expo SDK 58 / React Native 0.88 / TypeScript / Expo Router. Android first.
The app talks **only to the bridge** (`../bridge`), never to Hermes directly.

## M1 scope (from ../docs/PRD.md)

| ID | Requirement | Where |
| --- | --- | --- |
| C1 | Streaming chat with markdown, tables, code blocks + copy | `src/app/session/[id].tsx`, `src/components/Markdown.tsx` |
| C2 | Stop a response mid-stream | `ChatController.stop()` → `POST /sessions/{id}/cancel` **and** abort the SSE fetch |
| S1 | List, search, rename, delete sessions; app keeps only a cache | `src/app/index.tsx`, `src/lib/cache.ts` |
| N1 | Clear "Tailscale down" / "box unreachable" states; outgoing messages queue and retry | `src/lib/connectivity.ts`, `src/lib/outbox.ts` |
| U1 | One paired device = one user (design only in M1) | `src/lib/auth.ts` stores one token per install |

Out of scope for M1: artifacts, uploads, push, voice, approvals UI (M2+).

## Bridge contract

All parsing of bridge responses lives in **`src/lib/protocol.ts`**. If the bridge
changes shape, that is the only file that should change. Checked against
`bridge/src/hermes_mobile_bridge/app.py`; `bridge/README.md` is the bridge-side
reference.

Every route except `POST /pair` needs `Authorization: Bearer <device token>`.
Bridge errors are `{error: {code, message}}`; `throwForStatus` reads
`error.message`. Any route can return `401 unauthorized` (the app signs out),
`502 upstream_unreachable` (Hermes down), or `503 profile_isolation_unavailable`
(the user's Hermes profile isn't served yet).

| Call | Bridge returns | App notes |
| --- | --- | --- |
| `POST /pair` `{code, device_name}` | `{token, device_id, user}`; `401 invalid_code`, `429 rate_limited` | Also accepts `device_token` / `access_token` |
| `DELETE /devices/me` | Revokes the calling device's token | Called on unpair before the token is deleted locally (`BridgeClient.revokeSelf`). Best-effort: unreachable, `404`/`405` (older bridge) and `401` are ignored |
| `GET /health` | `{status: "ok"\|"degraded", api_version: 1, bridge: {version}, upstream: {reachable, status_code?, version?, error?, latency_ms}, user, profile}` | Any 2xx = bridge up; `upstream.reachable` drives `degraded`; `api_version` above `SUPPORTED_API_MAJOR` (1) → `outdated` |
| `GET /sessions?limit&offset` | Hermes passthrough `{object, data: Session[], limit, offset, has_more}` | Other query params are dropped by the bridge |
| `POST /sessions` `{title?}` | `201 {object: "hermes.session", session: Session}` | Only `title` is forwarded; Hermes mints the id |
| `PATCH /sessions/{id}` `{title}` | `{object: "hermes.session", session: Session}`; `400 invalid_title` if blank | Title is trimmed by the bridge |
| `DELETE /sessions/{id}` | `{object: "hermes.session.deleted", id, deleted}`; `409 stream_active` while streaming | |
| `GET /sessions/{id}/messages` | Hermes passthrough `{object, session_id, data: Message[]}`; assistant messages that reference an artifact also get `artifacts: [{id, name, kind, size, modified_at}]` | Whole history; Hermes does not page. `artifacts` feeds the A2 library (below) |
| `POST /sessions/{id}/messages` `{message}` | SSE, **Hermes event names and payloads unchanged**: `run.started`, `message.started`, `assistant.delta {message_id, delta}`, `tool.progress`, `tool.started/completed/failed`, `assistant.completed {message_id, content}`, `run.completed`, `error {message}`, `done`. Each `data` carries `session_id, run_id, seq, ts`; the bridge adds `id: <seq>` and passes `: keepalive` comments. Bridge-made events: `bridge.cancelled` after `/cancel`, `error {message: "upstream stream failed"}`, `artifact.created {message_id, artifact}` right after `assistant.completed`. Before the stream opens: `400 missing_message`, `404 session_not_found`, `409 stream_active` | `bridge.cancelled` is ignored (unknown event); the reducer has already applied `stopped` |
| `GET /sessions/{id}/runs/{run_id}/events?after=N` | SSE replay of the original events with seq > N, then live; `404 run_not_available` or `409` = run gone/pruned; `400` bad `after` | Resume after a dropped stream (`lib/resume.ts`). The run id comes from the events. Gone → settle and refetch history. A plain 404/405/501 (old bridge) → fail fast, retryable. Never re-POSTs the message |
| `POST /sessions/{id}/cancel` | `{cancelled: true, session_id, run_id}`; `404 no_active_stream` if nothing is in flight | Stop aborts the fetch first, so the bridge often sees the disconnect and drops the stream before `/cancel` arrives: a 404 here is expected and `reportError` ignores it. Either path closes the upstream; on Hermes 0.19.0 that only stops the agent with the bridge's cancel-on-disconnect patch applied (`bridge/README.md`, Cancellation) |
| `GET /artifacts/{id}` | `{id, name, kind: "file"\|"dir", size, modified_at, url: "/a/{token}/", url_expires_at}`; `404 artifact_not_found` | Not used yet (A-1 app half). `url` is relative to the bridge base URL |
| `GET /a/{token}/…` | The artifact's files, under a CSP that blocks all network access. No `Authorization` header needed (signed URL, 1 h); `403 artifact_url_invalid` when expired or revoked → call `/artifacts/{id}` again | Load in a WebView that blocks navigation off `/a/{token}/` and has no JS bridge (`bridge/README.md`, Artifacts) |
| `GET /kit/v1/{hermes.css,hermes.js,template.html}` | The shared artifact design kit; public, no auth | Artifacts link it root-relative, so the artifact WebView must allow it (same origin as `/a/`) |

The PRD's `{type, session, message, seq, data}` envelope is also accepted by
`protocol.ts`, but the bridge sends Hermes's native events.

## Design notes

- **Streaming:** `expo/fetch` (WinterCG fetch with a `ReadableStream` body; it is
  the global `fetch` on Android/iOS). `src/lib/sse.ts` is a pure incremental SSE
  parser; `src/lib/chat.ts` is a pure reducer from events to message state. Both are
  unit-tested without React.
- **Stop:** abort the fetch *and* call `/cancel`. Either alone is enough on a healthy
  bridge; together they cover a half-open connection.
- **Duplicate events:** the reducer ignores any event whose `seq` ≤ the last applied
  `seq` for that run, so a reconnect/replay can't double text.
- **Cache, not store:** sessions and message history are cached in expo-sqlite for
  cold start and offline reading. Every screen refetches from the bridge when it is
  reachable and overwrites the cache. Nothing is ever written back from the cache.
- **Token storage:** device token and bridge URL in `expo-secure-store` only.
  Never logged, never in the sqlite cache.
- **Connectivity states:** `offline` (NetInfo says no network), `unreachable`
  (network up but `/health` fails — usually Tailscale is off), `degraded` (bridge up,
  Hermes upstream down), `ok`.
- **Outbox (N1):** a send while not `ok` is queued (persisted) and retried in order
  when the state returns to `ok`; the bubble shows "queued" until it goes out.
- **Secrets in logs:** the app never `console.log`s message text or tokens.

## Untrusted content and the device token

Agent output, inbox items, wiki pages and artifacts are treated as untrusted (the
agent reads web pages and mail, so it can be prompt-injected).

- **Markdown images never load.** Every Markdown surface (chat, inbox, agent docs,
  wiki) renders through `src/components/SafeRenderer.tsx`: an image becomes a
  text chip, `[Image "alt" · host]`. Tapping it goes through the link rule below.
- **Links:** `src/lib/safeLink.ts` is the one opener for content links. Only
  `http:`, `https:` and `mailto:` open, and only after a dialog that shows the
  real host (userinfo stripped). Any other scheme (`hermes://`, `intent:`, `tel:`,
  other apps' links) does nothing.
- **Deep links** (`src/app/+native-intent.tsx`) are an allowlist:
  `hermes://session/<id>`, `inbox/<event_id>`, `kanban/<task_id>`, `wiki[/<page_id>]`
  and `shortcut/<name>`. Ids are validated and query params dropped; anything
  else opens the chat list. `/start` (the New chat and Temporary chat shortcuts)
  shows a Start button and creates nothing until it is tapped, since any app can
  send the same link.
- **Artifact actions:** `hermes-action:reply`, `prefill` and `copy` each ask first,
  showing the full text, so a page can't overwrite the clipboard or fill the
  composer on a timer.
- **Bridge address:** the device token is only sent to the bridge it was paired
  with. Changing the address in Settings unpairs (revoking the token on the current
  bridge) and opens the pair screen with the new address filled in.
- **Unpair** calls `DELETE /devices/me` first, then deletes the token locally. If the
  box can't be reached, run `hermes-mobile devices revoke <id>` there.
- **`http://` addresses** are accepted only in development builds. Release builds
  have no cleartext permission, so the pair and Settings screens ask for `https://`
  (for example from `tailscale serve`).
- **Alarm and reminder notifications** (`modules/hermes-alarms`) are
  `VISIBILITY_PRIVATE` with a content-free public version, like push.

## Layout

```
src/app/_layout.tsx        Stack, providers, auth gate
src/app/pair.tsx           Bridge URL + one-time code
src/app/index.tsx          Session list (search, rename, delete, new)
src/app/session/[id].tsx   Chat screen
src/app/artifacts.tsx      A2 artifact library (newest first)
src/app/artifact/[id].tsx  Full-screen artifact viewer
src/lib/protocol.ts        Bridge shapes → app types (the only place that knows them)
src/lib/sse.ts             Incremental SSE parser
src/lib/chat.ts            Event → message-state reducer
src/lib/api.ts             Bridge client
src/lib/auth.ts            Secure storage of token + URL
src/lib/connectivity.ts    Network + health → state
src/lib/outbox.ts          Queued sends
src/lib/cache.ts           expo-sqlite cache
src/lib/tools.ts           T1 tool-strip formatting (summary, durations)
src/lib/artifacts.ts       A2 library: collect artifacts from session histories
src/components/            Markdown, MessageBubble, ToolActivity (T1), ConnectionBanner
```

## T1 tool activity and A2 library (1.3.0)

- **T1:** the reducer stores each tool call's server `ts` from `tool.started` and
  `tool.completed`/`tool.failed`, so durations use the box's clock on both ends. The
  collapsed strip reads "4 tools · ran shell 3×, read file". While a tool runs it
  shows the current tool and a ticking elapsed time. The ticker is `<Elapsed>`,
  which owns its own 1 s interval, so a tick never re-renders the bubble or the
  list (`tool-strip.test.tsx` proves this). When a stream drop is retryable, running
  tools stay running and show as paused, because the run goes on on the box. Only
  the bridge's `preview` is shown, never tool args. Replies loaded from history get
  their strip from `tool_calls[].function.name` (names only, no preview or duration).
  The live list is carried over when the post-run history refresh replaces the reply.
- **A2:** the bridge has no `GET /artifacts` list. The library lists the 20 most
  recent sessions, fetches each history (4 at a time) and collects the `artifacts`
  envelopes. It dedupes by id (the newest file time wins) and sorts newest first. A
  session that errors is listed in a warning and keeps its last good scan. Sessions
  whose `lastActive` hasn't changed are not refetched; pull to refresh rescans all of
  them. The result is cached in SQLite (`artifact-library:v1`) and wiped on unpair.
  Limits: artifacts linked only in older chats don't appear, and a deleted artifact
  stays listed until its chat is rescanned (opening it shows the viewer's error). A
  bridge list route would remove both limits; swap it in inside `loadLibrary`.

## Stability rules (so Hermes dot-releases don't need app releases)

An app release means rebuilding and sideloading an APK; a bridge fix is a restart on the
box. So the bridge absorbs Hermes changes and the app never depends on a Hermes shape:

- All wire parsing is in `protocol.ts`. Unknown event types are ignored, unknown fields
  ignored, missing fields defaulted. A new Hermes event can't crash the app.
- The app reads `api_version` from `/health`. A bridge with a higher major than
  `SUPPORTED_API_MAJOR` shows "App update needed" and queues sends instead of
  misbehaving. Bridges that don't report a version are treated as compatible.
- The session list hides `cron`/`subagent` sources even if the bridge forgets to.
- Recommended to the bridge (sent to Hermes 2026-11-27): emit the PRD envelope with
  `api_version`, rather than passing Hermes event names through. Resolve endpoints
  from Hermes's `/v1/capabilities`, and run a live contract smoke test after every
  `hermes update`.

## Status (2026-11-27)

Done: everything in the layout above. 43 unit tests, `tsc`, `expo lint` and
`expo-doctor` all pass, and `expo export --platform android` builds the bundle.

Not yet verified:
- **On a device.** This box has no JDK or Android SDK. To build the APK, run
  `eas build --local -p android` (needs JDK 17 and the Android SDK) or use EAS cloud
  build (needs an Expo account).
- **End to end against the bridge.** That needs M0 to finish and the Hermes API
  server to be enabled.

Bridge gaps found while building the app:
- S1 needs `PATCH /sessions/{id}` and `DELETE /sessions/{id}`. They aren't in the M0
  list. The app handles a 404/405 there with "your bridge doesn't support that yet".
- The pair response shape isn't pinned down yet. The app accepts `token`,
  `device_token` or `access_token`.

## Verify

```bash
npm test            # sse, protocol, chat reducer, outbox
npm run typecheck
npx expo-doctor
npx expo export --platform android   # proves the bundle builds
```

End-to-end (needs M0 bridge + Hermes API server): pair with a code from
`hermes-mobile pair --user alice`, open a session, send a message, watch it stream,
hit Stop mid-reply, turn Tailscale off and confirm the banner + queued send.
