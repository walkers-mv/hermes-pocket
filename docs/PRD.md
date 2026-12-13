# Hermes Mobile — PRD

Nov 27, 2026 · the maintainer

## Summary

Hermes Mobile is a native Android app, with iOS to follow, for chatting with the self-hosted Hermes Agent over Tailscale. It should feel like the Claude and ChatGPT phone apps: streaming chat, artifacts, push notifications for proactive messages, and visible tool activity. Hermes stays the only agent. The app and a small bridge service on the box are clients that add no agent logic.

**Problem.** Today Hermes is reached through Telegram. It renders poorly, has no artifacts, and stores every message on Telegram's servers, which undercuts the zero-data-retention setup. The Desktop app and web dashboard are clumsy on a phone. Hosted agents (Claude Duet, OpenAI Dots, Grok Bot) have good apps but run in vendor clouds and can't reach devices on the home network.

## Goals and non-goals

v1 is done when the owner turns off the Telegram gateway and uses the app every day.

**Goals**

- Native phone chat with Hermes, on par with the Claude and ChatGPT apps.
- No message content leaves the home network, except LLM inference routed to zero-data-retention endpoints.
- Proactive messages (cron results, alerts) arrive as push notifications.
- HTML artifacts that Hermes generates open natively in the app.
- A second user gets an isolated Hermes profile from the start.

**Non-goals**

- A new agent. No agent logic, memory or tools in the app or bridge.
- Any public internet exposure, or app store distribution in v1.
- Running a model on the phone.
- Replacing Hermes Desktop for configuration and admin.

**Success criteria**

| Metric | Target |
| --- | --- |
| Telegram gateway disabled for the owner | Within 2 weeks of M3 |
| Added latency, send to first streamed token | Under 300 ms over calling Hermes directly |
| Push after a cron job finishes | Under 30 s |
| Message text in push payloads | None, verified by logging the payloads |

## Users and use cases

Two people use it, each with a separate Hermes profile. Neither can see the other's sessions, memory or artifacts.

| User | Device | Hermes profile | When |
| --- | --- | --- | --- |
| The owner (admin) | Android | Primary | v1 |
| Second household user | iPhone | Own profile | M5 |

**Core use cases**

1. Quick request from anywhere: a question, or a home action through Home Assistant.
2. Start a long task, put the phone away, and get a push when it finishes.
3. Receive scheduled briefs and cron output as notifications.
4. Open an artifact Hermes built, such as a report or dashboard, full screen.
5. Dictate a request instead of typing.
6. Send a link, photo or text to Hermes from another app's share sheet.

## Architecture

&#91;embedded content: Hermes Mobile architecture · 7 components\]

The bridge is the only new server-side piece. The phone never talks to Hermes directly, and push pings carry an ID rather than content, so FCM learns nothing about what was said.

## Functional requirements

The P0 items make up the minimum that replaces Telegram. P1 items close the gap with the Claude and ChatGPT apps.

| ID | Area | Requirement | Priority | Milestone |
| --- | --- | --- | --- | --- |
| C1 | Chat | Streaming responses with markdown, tables, and code blocks with a copy button | P0 | M1 |
| C2 | Chat | Stop a response mid-stream | P0 | M1 |
| C3 | Chat | Attach images and files; the bridge places them in the user's Hermes workspace | P1 | M2 |
| C4 | Chat | Android share-sheet target that starts or continues a session | P1 | M2 |
| S1 | Sessions | List, search, rename and delete sessions. Hermes's session store is the source of truth, and the app keeps only a cache | P0 | M1 |
| N1 | Connectivity | Clear states for Tailscale down and box unreachable; outgoing messages queue and retry | P1 | M1 |
| A1 | Artifacts | Hermes writes HTML to a per-user artifacts directory, the bridge serves it, and links in messages render as cards that open a native WebView sheet | P0 | M2 |
| A2 | Artifacts | Artifact library screen, newest first | P1 | M2 |
| A3 | Artifacts | The WebView reaches only the bridge's origin, through a strict CSP, with no native JS bridge | P0 | M2 |
| V1 | Voice | Push-to-talk dictation using on-device speech recognition only | P1 | M2 |
| P1 | Push | Content-free push: the payload carries an opaque event ID, and the app fetches the content over Tailscale before showing a local notification | P0 | M3 |
| P2 | Push | Hermes cron jobs and proactive messages deliver to the app | P0 | M3 |
| P3 | Push | Notification actions: inline reply, approve and deny | P2 | M4 |
| T1 | Tool activity | Live tool calls (name, short argument summary, status) shown collapsed under the message | P1 | M4 |
| T2 | Tool activity | Hermes approval requests appear as native cards that take one tap to approve or deny | P1 | M4 |
| U1 | Multi-user | Each paired device maps to one user, and each user to one Hermes profile | P0 | M1 (design), M5 (second user) |
| U2 | Multi-user | Users can't see each other's sessions, artifacts or uploads | P0 | M5 |

## Bridge API contract

The app talks only to the bridge, and only the bridge talks to Hermes. When Hermes internals change, only the bridge's adapter changes. The bridge binds to the Tailscale interface, and Hermes's API server stays on 127.0.0.1. Every request except pairing carries `Authorization: Bearer <device token>`.

| Method | Path | Purpose | Milestone |
| --- | --- | --- | --- |
| POST | /pair | Exchange a one-time code (printed by `hermes-mobile pair` on the box) for a device token tied to a user | M0 |
| GET | /health | Bridge and Hermes reachability | M0 |
| GET | /sessions | List the user's sessions | M1 |
| POST | /sessions | Create a session | M1 |
| GET | /sessions/{id}/messages | Page through message history | M1 |
| POST | /sessions/{id}/messages | Send a message; the reply streams as SSE events | M1 |
| POST | /sessions/{id}/cancel | Stop the in-flight response | M1 |
| GET | /events | Per-user SSE stream of all events, for reconnects and background updates | M1 |
| POST | /uploads | Upload an attachment into the user's workspace | M2 |
| GET | /artifacts | List artifacts | M2 |
| GET | /artifacts/{id}/ | Serve an artifact's files | M2 |
| POST | /devices/push-token | Register or rotate the device's FCM or APNs token | M3 |
| GET | /notifications/{event\_id} | Fetch a push event's content after the ping | M3 |
| POST | /internal/notify | Localhost only: Hermes cron jobs and skills call this to notify a user | M3 |
| POST | /approvals/{id} | Approve or deny a pending tool action | M4 |

**Event envelope**, the same on both SSE streams:

```json
{"type": "message.delta", "session": "s_123", "message": "m_456", "seq": 17, "data": {"text": "..."}}
```

Event types: `message.delta`, `message.done`, `message.error`, `tool.start`, `tool.end`, `approval.request`, `artifact.created`, `notify`. Clients use `seq` to resume after a dropped connection (`Last-Event-ID`).

**Upstream mapping.** In M1 to M3, chat goes through Hermes's OpenAI-compatible `/v1` endpoint. In M4, an adapter on the dashboard WebSocket supplies `tool.*` and `approval.*` events. If that protocol proves unstable, M4 slips, but nothing else breaks.

## Privacy, security and data flow

Only two things cross the home network boundary: inference requests to zero-data-retention endpoints, and opaque push pings.

| Data | Path | Leaves home? |
| --- | --- | --- |
| Message content | Phone and bridge over Tailscale (WireGuard, end-to-end encrypted) | No. Tailscale's coordination server sees connection metadata only |
| LLM inference | Hermes to OpenRouter, with the account-level ZDR-only setting on | Yes, to ZDR endpoints only |
| Push notifications | Bridge to FCM (APNs for iOS) to phone; payload is an opaque event ID | Yes, with no content |
| Artifacts and uploads | Stored on the box, served by the bridge | No |
| Hosted tools (for example Nous Portal web search) | Hermes to the tool provider | Yes, and outside ZDR; disable these or accept them per tool |

**Controls**

- Pairing uses a one-time code shown on the box. Device tokens can be revoked per device.
- The bridge runs as its own system user, with no shell access and read-only access to the artifacts directory.
- The bridge logs metadata only (event type, session ID, timing), never message text.
- The artifact WebView loads only the bridge's origin, through a CSP, and has no JavaScript bridge to native code.
- Hermes keeps its scoped Home Assistant token; the app never sees it.

## Tech stack

The app is Expo (React Native) so one codebase covers Android now and iOS later. The bridge is Python, the same language as Hermes.

| Layer | Choice | Why |
| --- | --- | --- |
| App | Expo, React Native, TypeScript, Expo Router | One codebase for both platforms, and a stack AI coding agents build reliably |
| Rendering | A maintained React Native markdown renderer with syntax highlighting, chosen in M1 | Covers tables and code blocks without a WebView per message |
| Streaming | SSE client over fetch | Matches Hermes's own streaming, and easier to debug than WebSockets |
| Local storage | expo-sqlite, as a cache only | Fast cold start and offline reading; the box stays the source of truth |
| Push | expo-notifications with direct FCM (APNs on iOS), not Expo's push service | One fewer third party in the path |
| Bridge | FastAPI and uvicorn as a systemd service, with SQLite for devices, tokens and the event log | Small, typed, and quick to change |
| Network | Tailscale, with `tailscale serve` for HTTPS | Valid TLS certificates with nothing exposed publicly |
| Android distribution | `eas build --local`, sideloaded APK | No store and no fees |
| iOS distribution (M5) | Apple Developer Program ($99/yr), TestFlight | The only practical way to put a non-expiring build on another person's phone |

## Milestones

Each milestone can be shipped and tested on its own. M1 to M3 depend only on documented Hermes interfaces, and M4 is the first to touch the undocumented WebSocket.

| Milestone | Scope | Done when |
| --- | --- | --- |
| M0: Bridge skeleton | Pairing, auth, health check, `/v1` proxy, systemd unit | `curl` from another tailnet device streams a reply, and an unpaired device is rejected |
| M1: Chat | C1, C2, S1, N1; app shell, session list, streaming chat | The owner uses it in place of Telegram for interactive chat for a week |
| M2: Artifacts and input | A1 to A3, C3, C4, V1 | An artifact Hermes generates opens from its card, and a shared link reaches Hermes |
| M3: Push | P1, P2 | A cron result arrives within 30 s, the payload log shows no content, and the Telegram gateway is off |
| M4: Tool activity | T1, T2, P3; WebSocket adapter | Tool calls appear live, and an approval can be granted from the notification |
| M5: Second user | U1, U2 on iOS; TestFlight, APNs | The second user's sessions and artifacts are invisible to the owner's account, and vice versa |

Build order for the coding agent: implement one milestone per branch, with the bridge's contract tests passing before any app work starts on that milestone.

## Risks and open questions

The biggest unknown is session ownership. Hermes's `/v1` chat endpoint is stateless, so the bridge may have to keep a second copy of the history.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Stateless `/v1` leaves no Hermes-side session to list | Two histories to keep in sync | Check the Responses API and session APIs first; fall back to the bridge storing history |
| Dashboard WebSocket is undocumented or changes between releases | M4 breaks on a Hermes upgrade | Keep it behind one adapter, pin the Hermes version, add a contract test |
| Hermes profiles don't fully isolate memory and skills | Second user's context leaks into the owner's | Verify before M5; fall back to a separate Hermes instance per user |
| Android battery optimization delays notifications | Push misses the 30 s target | High-priority FCM data messages; test on the owner's phone |
| Tailscale is off on the phone | App can't reach the box | Detect it and deep-link to the Tailscale app |

**Open questions**

- [ ] Does the API server accept a session ID, or the Responses API's `previous_response_id`, so Hermes keeps history itself?
- [ ] Can Hermes cron deliver to a webhook, or is a small notify skill that calls `/internal/notify` needed?
- [ ] How do Hermes approval requests surface over the API or the WebSocket?
- [ ] Do Hermes profiles fully separate memory, skills and sessions?
- [ ] Direct FCM or UnifiedPush with a self-hosted ntfy server on Android?
