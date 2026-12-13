# Artifacts that answer back: action channel + saved state

Status: **approved to build** · 2026-12-02 · the owner, after the XDA piece on Adam Conway's harness.

## The gap, stated plainly

Cards can act. Artifacts cannot. `CardView` intercepts `hermes-action:<id>` and maps it
through the *bridge-rendered* button table (`app/src/components/CardView.tsx`,
`bridge/.../cards/render.py`). The artifact viewer deliberately has no such hook
(`app/src/app/artifact/[id].tsx`: "no injected JS, no onMessage"), and the artifact CSP
sets `connect-src 'none'`.

So every artifact written today is a poster: a package tracker's checkboxes die on
close, a device panel's button is inert. The value of an artifact is that it *stays in
the conversation*, and a thing that stays but cannot change is a screenshot.

Two primitives close it, and nothing else does:

1. **A closed action channel from page to app** — the page can ask for one of three
   verbs; the app performs it. No JS bridge, no `onMessage`, no new server route.
2. **A small durable key/value store per artifact** — the page reads and writes state
   through the signed URL it is already loaded from.

Deliberately **not** in scope: letting an artifact call Home Assistant services
directly, letting it run arbitrary bridge commands, or a declarative native renderer.
A device panel's switch sends a *reply* and the agent turns the light off with its own
tools — one authority model instead of two.

## 1. Action channel

### Wire format

A page button is a plain link:

```
hermes-action:<verb>#<payload>
```

- `verb` ∈ `reply` | `prefill` | `copy`. Nothing else. Artifact pages never get
  `approve` or `open_artifact` — those stay bridge-authored-only, as today.
- `payload` = base64url (no padding) of UTF-8 text, **≤ 512 bytes decoded**, ≤ 700
  chars encoded. A reply is a sentence, not a document; anything longer belongs in the
  artifact, not a message.

### App changes (`app/src/lib/cards.ts`, artifact screen)

`navDecision` gains one branch, cards unaffected:

| URL | before | after |
| --- | --- | --- |
| `hermes-action:reply#<b64>` | `block` | `{kind:'artifact_action', verb, payload}` |
| `hermes-action:<id>` | `{kind:'action', buttonId}` | unchanged |
| anything else | unchanged | unchanged |

Behaviour in `app/src/app/artifact/[id].tsx`:

- `reply`: **confirm sheet first** ("Send to Hermes: '<text>'?"), then pop back to the
  session and send it as the user's message. Artifact HTML is agent-written; without a
  confirm the page can put words in the user's mouth. Cards get away without one
  because the bridge authors them.
- `prefill`: pop back with the text in the composer, unset.
- `copy`: `expo-clipboard` + toast, stays on the page.
- Return `false` from `onShouldStartLoadWithRequest` for all three.

The reply path needs the session. `open_artifact` cards navigate to
`/artifact/<id>?session=<sessionId>`; when the param is absent (artifact opened from
the Library tab), `reply`/`prefill` are disabled with a dimmed hint and `copy` still
works. No silent failure.

### Kit helper (`bridge/src/hermes_mobile_bridge/kit/hermes.js`)

```js
Hermes.act('reply', 'Bags are packed');   // sets location to the hermes-action: link
```

and declaratively, so the agent doesn't have to write JS at all:

```html
<button class="h-btn h-btn-primary" data-act="reply" data-text="Bags are packed">Tell Hermes</button>
```

The kit binds `[data-act]` on load. Capability is announced per-page, not probed: the
kit marks `document.documentElement.dataset.actions = 'reply prefill copy'` so a page
can hide a button on a build that cannot honour it.

## 2. Saved state

### Server

CSP split: artifacts (`/a/...`) get `connect-src 'self'`; cards (`/c/...`) keep the
current sandbox CSP with `connect-src 'none'`. Same-origin only — the page still
cannot reach anything but the bridge, and only through its own signed token.

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| GET | `/a/{token}/state` | — | `{"values": {...}, "updated_at": 1764...}` |
| POST | `/a/{token}/state` | `{"key": "...", "value": <json>}` | `{"ok": true}`; `value: null` deletes the key |

- Auth is the existing artifact token: device-bound, expires, re-issued on read. No
  device header (a WebView cannot attach one) and no new credential.
- Caps, enforced server-side: key ≤ 64 chars matching `^[A-Za-z0-9_.-]{1,64}$`; value
  ≤ 4 KB serialized; ≤ 32 keys and ≤ 16 KB total per artifact. Over → `413`
  `state_too_large`. These are deliberately small: this is a checkbox set, not a
  database.
- Storage: SQLite, in the bridge's own DB, never in the artifacts directory (Hermes
  owns that; the bridge only reads it):
  `artifact_state(profile, artifact_id, key, value, updated_at, PRIMARY KEY(profile, artifact_id, key))`.
- Profile isolation by construction: `profile` comes from the token, not the body.
- Logging: artifact id, key **count**, bytes, status. Never key names, never values.

### Kit helper

```js
const s = await Hermes.state.get();        // {done: ['bags','socks'], note: '...'}
await Hermes.state.set('done', ['bags', 'socks']);
await Hermes.state.set('note', null);      // delete
```

The state URL is derived from `location.pathname` (`/a/<token>` + `/state`), so it
works for pages in a subdirectory of a multi-file artifact. On a non-`/a/` page (the
kit is also loaded by cards) `Hermes.state` throws a clear error rather than
silently no-op'ing.

### The agent can read it

State is useless if only the phone can see it. `artifacts.prompt()` grows a
**Saved artifact state** section: for the current profile, artifacts that have state,
id + keys + compacted values, capped at 1200 chars total, ordered by `updated_at`.
That is how "refresh this packing list" can preserve what the user already ticked
without the agent guessing, and it costs one indexed query per phone turn.

## Proof (P3, the part that decides whether any of this is real)

Fixture `docs/design/fixtures/artifact-seam/packing.html`: six checkboxes bound to
`Hermes.state`, one `data-act="reply"` button, no other JS. Pass condition, on the
phone, not in curl:

1. Tick three boxes, force-stop the app, reopen the artifact → three boxes still
   ticked, from a fresh `GET /a/<token>/state 200` in the bridge log.
2. Tap "Tell Hermes" → confirm sheet → the message arrives in the originating
   session and the agent replies.
3. Open the same artifact from the Library tab → "Tell Hermes" is dimmed, copy works.
4. Card rendering is byte-identical before/after (CSP split did not touch `/c/`).

## Lanes

| lane | worktree | scope | must not touch |
| --- | --- | --- | --- |
| bridge | `~/hermes-mobile-seam-bridge` | `bridge/` — CSP split, state routes, db table, kit helpers (`act`, `state`), prompt summary, tests | `app/` |
| app | `~/hermes-mobile-seam-app` | `app/` — `navDecision`, artifact screen actions, `open_artifact` session param, jest + tsc | `bridge/` |

Both branch from `artifact-seam` (this document's branch, itself from `inbox-markdown`,
the deployed line). The fixture is written by whichever lane finishes the kit half and
is verified by the assistant, not by the lane that wrote it.

Verification is mine: render the fixture in a 127.0.0.1 preview, then confirm the phone
actually fetched `/a/.../state` — a lane's "done" is a claim.
