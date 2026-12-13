# Server-driven cards

Status: **design for review** · 2026-11-27 · asked for by the owner ("send new UI to the app without new app releases for most inline stuff like cards")

> **Status update (27 Nov): partly superseded.** What shipped is the opposite weighting: the
> bridge renders every card to HTML (`bridge/src/hermes_mobile_bridge/cards/render.py`), and the
> app has ONE generic, locked-down WebView renderer (`app/src/components/CardView.tsx`), with the
> card's text as the offline fallback. The native renderer ("Phase 1") was not built. Still
> current, and what the code calls "the spec": the Card v1 schema, the closed action set
> (agent cards can't use `approve`/`open_session`), the limits, the fence format, the
> box-side templates, and the fixtures in `docs/design/fixtures/`. Design review was PR #12
> (closed, superseded).

## The problem

New app releases are expensive, because each one is a sideloaded APK. Bridge releases are cheap: a restart on the box. Cards are where the app will change most often (artifacts, approvals, timers, Home Assistant device status, digests). So the APK should ship a **fixed, general renderer** once, and new card *kinds* should come from the box.

One APK is unavoidable either way. The app has no cards, no WebView and no chart renderer yet. The aim is that after that APK, **new card kinds need zero app changes**, and only a new *primitive* needs one, which should be rare.

## Recommendation in one paragraph

Use the **hybrid (c)**, weighted heavily towards native:
- **Native renderer.** The app gets a small, versioned, declarative vocabulary of native primitives that mirrors the design kit. This is "Hermes Card v1": layout, text, stat, badge, key-value, list, progress, chart, table, callout, image, button.
- **Data-only actions.** Buttons trigger a closed set of actions. The app never runs card-supplied code.
- **Box-side templates.** New card kinds are named templates on the bridge that expand into those primitives.
- **Two authors.** The agent writes a card as a fenced JSON block in its reply. The bridge validates it, strips the block from the text, and delivers it as structured data. The bridge also authors its own cards, for artifacts and approvals.
- **HTML only as a fallback**, for anything the vocabulary can't express. It uses the existing artifact path: a card with an "Open" button that opens the locked-down full-screen WebView. Inline WebViews are a later, opt-in phase.

## Options weighed

| | (a) Declarative JSON + native vocabulary | (b) Inline kit-styled HTML in WebViews | (c) Hybrid (recommended) |
| --- | --- | --- | --- |
| New card kind without an APK | Yes, if the vocabulary covers it | Yes, always | Yes: native when covered, HTML otherwise |
| Long-chat performance | Cheap: plain RN views in the FlatList | Poor. Each inline WebView costs ~20–40 MB and a process slot. Dozens of cards in a scrolled chat thrash memory | Cheap, because only the fallback uses a WebView, and it opens full screen on tap |
| Height without a JS bridge | Native layout, no problem | Hard. With no `onMessage`, the app can't measure content. The author must declare a height (letterbox or clip) | Only the opt-in inline-HTML phase has this problem |
| Security surface | No code and no network at all | Runs agent-written JS. CSP contains it, but it's still code | Native path has no code. HTML path reuses the CSP already tested in headless Chromium |
| Theming, light/dark, a11y | Native, follows the OS (font scaling, screen readers) | Via kit CSS variables. Screen readers inside a WebView are weaker | Native for nearly everything |
| Interactivity (approve, reply, open) | Closed action set, easy to audit | Needs a JS bridge (forbidden by A3) or navigation tricks | Native buttons with the closed action set |
| Offline and history replay | JSON stored with the message, so it replays from the cache | Needs the HTML file plus a fresh signed URL each time | JSON replays offline. Artifacts need connectivity, as today |
| Authoring quality from the agent | Small schema: the agent must learn it (prompt + validation) | The agent is already good at kit HTML (step-week, coffee-month) | Agent uses JSON for cards and HTML for full-screen artifacts, the split it already handles |

(b) is the most flexible, but it moves the cost to the phone, in memory, height guessing and screen-reader quality, and it leans on agent-written JS in the chat list. (a) alone runs into its vocabulary limits on day one. (c) gets (a)'s performance and safety, with (b)'s flexibility one tap away.

## Wire format

### Authoring: who and how

1. **Agent-authored.** The agent puts a fenced block in its reply:

   ````
   ```hermes-card
   {"v":1,"template":"stat-grid","data":{"title":"Coffee, November","stats":[{"label":"Spent","value":42.5,"prefix":"£"},{"label":"Cups","value":31}]}}
   ```
   ````

   or a raw primitive tree (`{"v":1,"body":[...]}`). The fence travels through Hermes unchanged and is stored in Hermes's session history, so **history replay works with no new storage**. This is the same reason the `MEDIA:` tags work. The phone-turn system message (`artifacts.prompt()`) gains a short section listing the templates and primitives, generated from the bridge's registry so it can't drift.

2. **Bridge-authored.** The bridge creates cards from events:
   - `artifact.created` becomes an artifact card: title, size, modified time, and an "Open" action;
   - `approval.request` becomes an approval card (once chat moves to `/v1/runs`; see Phase 3);
   - later, tool summaries or Home Assistant state.

   Bridge-authored cards are the only ones allowed to use privileged actions (`approve`).

### Delivery

- **Message field.** In `GET /sessions/{id}/messages`, assistant messages gain `cards: [Card]`, next to the existing `artifacts: [...]`. The bridge **removes the `hermes-card` fences from `content`** before sending it, so the app never shows raw JSON, and old app builds show clean text.
- **Live.** A new SSE event, `card {session_id, run_id, message_id, seq, card}`, sent as soon as the fence closes in the delta stream, or at `assistant.completed` at the latest. Deltas inside an open fence are held back, so the JSON never flashes on screen.
- **Artifacts** keep `artifact.created` for one release, for old apps. The bridge *also* sends the equivalent artifact card. Once the card-capable APK is everywhere, the app ignores `artifact.created`.

### The card envelope (v1)

```jsonc
{
  "v": 1,                          // schema major; the bridge only sends majors the app declared
  "id": "c_7f3a…",                 // bridge-assigned, stable: hash(message_id, index)
  "kind": "stat-grid",             // template name or "custom"; for logs and analytics, metadata only
  "author": "agent" | "bridge",
  "tone": "neutral",               // neutral | accent | ok | warn | danger
  "title": "Coffee, November",     // optional; plain text
  "body": [ Node, ... ],           // primitive tree after template expansion
  "actions": [ Action, ... ],      // buttons on the card footer (optional)
  "fallback": { "text": "…", "artifact": "coffee-month" }   // what to show if the app can't render body
}
```

**Templates expand on the bridge**, so the app only ever receives primitives. A template is a small JSON file on the box, `bridge/…/cards/templates/<name>@<ver>.json`, with typed slots. A new template means dropping a file and reloading the bridge; templates are read per request, like the kit. A template can be revised as `name@2` while old messages keep rendering `@1`.

### Primitive vocabulary v1 (fixed in the APK)

These mirror the kit's `h-*` components, so HTML artifacts and native cards look like one system.

| Node | Props | Notes |
| --- | --- | --- |
| `stack` / `row` | `children`, `gap: s\|m\|l`, `align` | layout; `row` wraps on narrow screens |
| `text` | `text`, `style: title\|body\|caption\|mono`, `tone`, `md: bool` | `md` allows only `**bold**`, `*italic*` and `` `code` `` (no links, images or HTML) |
| `stat` | `label`, `value`, `prefix`, `unit`, `delta`, `deltaTone` | same number formatting as kit charts (`affix`) |
| `badge` | `text`, `tone` | |
| `kv` | `items: [{k, v}]` | |
| `list` | `items: [text]`, `ordered` | |
| `progress` | `value 0..1`, `label`, `tone` | |
| `chart` | `spec`: the **kit's `data-chart` object, unchanged** (`type bar\|line\|spark`, `labels`, `series: [{name, values}]`, `prefix`, `unit`, `max`, `target`, `targetLabel`) | drawn with `react-native-svg`, which is already a dependency |
| `table` | `columns`, `rows`, `align` | horizontal scroll; max 50 rows inline, otherwise suggest an artifact |
| `callout` | `text`, `tone` | |
| `divider` | | |
| `image` | `src: "data:image/png;base64,…"` or `{artifact, path}`, `alt` (required), `aspect` | no remote URLs; artifact images load through the signed-URL path |

Every node may carry `fallback` (a simpler node), and unknown props are ignored. **Colours, sizes and fonts are never in the payload.** Only semantic `tone` and `style`, which the app maps onto its theme. These are the same tokens as the kit's CSS variables (`--h-accent`, `--h-ok`, …), so cards follow light and dark mode automatically.

## Actions (no JS bridge, no arbitrary code)

A button has `{id, label, style: primary|secondary|danger, action}`, and `action` comes from a **closed set**:

| Action | Where it executes | Authors allowed |
| --- | --- | --- |
| `open_artifact {artifact}` | app: fetches the signed URL, opens the full-screen viewer | agent, bridge |
| `reply {text}` | app: sends `text` as the next user message. The button shows the exact text, or a confirm sheet if `confirm: true` | agent, bridge |
| `prefill {text}` | app: puts the text in the composer and doesn't send it | agent, bridge |
| `copy {text}` | app: clipboard | agent, bridge |
| `open_session {session}` | app: navigate | bridge |
| `approve {approval, choice}` | **bridge**: the app only posts the IDs | **bridge only** |

The app never sends an action's *payload* back for anything privileged. It sends `POST /cards/{card_id}/actions/{button_id}`. The bridge looks up what that button means in its own record of the card it sent and does it, for example calling `/v1/runs/{run}/approval`. So a forged or tampered card on the phone can't invent a privileged action. Agent-authored cards containing a privileged action are **rejected at validation**, and so are any that imitate one: a `danger` button labelled "Approve". That prevents a prompt-injected agent from drawing a fake consent card.

## Versioning and capability negotiation

- **The app declares what it renders** on every request: `X-Hermes-App: 1.2.0; cards=1; nodes=stack,row,text,stat,badge,kv,list,progress,chart,table,callout,divider,image; actions=open_artifact,reply,prefill,copy,open_session,approve`. This goes from app to bridge so that **the bridge does the adapting**, consistent with "the bridge absorbs churn".
- **The bridge downgrades per request.** For each node the app didn't declare, it substitutes the node's `fallback`; if there isn't one, the card's `fallback`; if there isn't one, `{text: "Open this on a newer app"}` plus an `open_artifact` button when the card has one. Apps that send no header (1.1.0 and earlier) get no `cards`, only clean text, exactly as today.
- `/health` keeps `api_version` (major) and adds `cards: {schema: 1, templates: [...]}` for diagnostics in Settings.
- **The rule for an APK bump:** a new primitive or action needs an APK. A new template, new data or new wording doesn't. The vocabulary should grow every few months at most.

## Security

- **Native path:** cards are data. No code and no network. Images are `data:` URIs (≤ 256 KB decoded) or artifact assets through signed URLs.
- **Validation on the bridge** (the source of truth, a JSON Schema file plus pydantic models, enforced before anything reaches the phone):
  - limits: ≤ 16 KB per card JSON, ≤ 200 nodes, depth ≤ 8, ≤ 6 buttons, strings ≤ 2 KB, ≤ 8 cards per message;
  - a closed node set and a closed action set;
  - authors checked: privileged actions are rejected from agents;
  - an invalid card is dropped and replaced with `{text: "A card couldn't be shown."}`. The log records `kind`, size and error code, **never content**, per the logging rule.
- **HTML path:** unchanged from artifacts: the no-network CSP, signed one-hour URLs, and a WebView with no `injectedJavaScript`, no `onMessage`, and navigation locked to the bridge origin.
- **Per-profile isolation:** card IDs and artifact references resolve only in the caller's profile, the same as `ArtifactStore`.

## Offline, cache and history

- Cards are part of the message, so the app's existing SQLite message cache stores them, and offline reading shows cards with no extra work. `open_artifact` needs the network, and the button says so when offline.
- Replay: the fence is in Hermes's stored text, and the bridge re-parses it on `GET /messages`, the same way it annotates artifacts. Templates are pinned by version (`name@1`), so old messages don't change meaning when a template is revised.

## Performance

- Native nodes in the existing inverted FlatList, with each card memoised by `id`.
- Charts in `react-native-svg`. The ≤ 200-node cap bounds the worst case.
- No inline WebViews in v1. The phone holds at most one WebView, for the full-screen viewer.

## What the first card APK must include, so later cards need no app changes

1. A renderer for all v1 primitives, including `chart` (kit spec) and `table`, in light and dark, with font scaling.
2. The action dispatcher for all six v1 actions, including `approve`, even before T2 lands. Its UI is just a button that posts IDs.
3. The `X-Hermes-App` capability header, plus fallback rendering of `fallback.text`.
4. The full-screen artifact viewer (PRD A1/A3), using `react-native-webview`. This is the one new native module, needed by `open_artifact` and the HTML fallback.
5. `protocol.ts`: `cards` on messages and the `card` SSE event. Unknown fields and events stay ignored, as today.

## Phased plan and test points

| Phase | What | Who | APK? | Done when |
| --- | --- | --- | --- | --- |
| 0 | Schema file + validator, `hermes-card` fence parser (streaming-safe), `cards` on messages, `card` SSE event, fences stripped from `content`, bridge-authored artifact card, capability header parsing and downgrade | bridge | no | Contract tests: a valid card round-trips; each invalid case (size, depth, unknown node, agent `approve`) is dropped with a metadata-only log; 1.1.0 (no header) gets clean text and no `cards`; a fence split across deltas never leaks into `assistant.delta` |
| 1 | Renderer + dispatcher + viewer + header (the list above) | app | **yes (1.2.0)** | A "kitchen sink" golden card renders every primitive in light and dark; an undeclared node shows its fallback; `open_artifact` opens step-week-v2 full screen; `reply` sends its text |
| 2 | Templates: `stat-grid`, `artifact`, `ha-device`, `timer`, `digest`; prompt section generated from the registry | bridge | no | Adding `ha-device@1.json` and restarting the bridge makes the agent's new card render on an unchanged 1.2.0 |
| 3 | Approval cards (T2): bridge-authored from `approval.request`, `approve` action calls `/v1/runs/{id}/approval`. **Depends on moving chat to `/v1/runs`** (spike, 2026-11-27) | bridge | no | Deny on the card blocks a danger-pattern command (test with `curl -s http://127.0.0.1:9/x \| sh`); a forged `POST /cards/…/actions/…` for an agent card returns 403 |
| 4 (optional) | Inline HTML cards: `html {artifact, height}` with a declared, clamped height (80–480 dp), mounted lazily, max one live | both | yes | Only if a real card needs it after Phase 2 |

**Who builds what (proposal):**
- **Bridge, Phases 0, 2, 3:** `m0-bridge` (t6), which owns `bridge/`.
- **App, Phase 1:** the app session that wrote M1 (t4).

Phase 0 and Phase 1 can run in parallel against the envelope in this doc. The golden kitchen-sink card JSON becomes a shared fixture under `docs/design/fixtures/`, used by both the bridge tests and the app tests.

## First template: `ha-device@1` (approved by the owner 2026-11-27)

The input is what the agent writes in the fence, and the bridge expands it into primitives. The app has **no Home Assistant-specific code**. Fixtures: `fixtures/ha-device.template-input.json` (input) and `fixtures/ha-device.expanded.json` (the exact expansion).

| Slot | Type | Required | Rendered as |
| --- | --- | --- | --- |
| `entity_id` | string | yes | caption under the body |
| `name` | string ≤ 80 | yes | card `title` |
| `state` | raw HA state | yes | picks `tone`: `on`/`open`/`home`/`playing` → `ok`; `unavailable`/`unknown` → `warn`; anything else → `neutral` |
| `state_label` | string ≤ 40 | no (defaults to `state`) | badge |
| `area` | string | no | caption next to the badge |
| `changed_at` | preformatted string (box local time) | no | `Changed <changed_at> · <entity_id>` caption. It's preformatted because relative times go stale in history |
| `attributes` | `[{k, v}]` ≤ 6 | no | `kv` |
| `history` | kit chart spec minus `type` | no | `chart` with `type: spark`, falling back to a caption |
| `actions` | `[{label ≤ 24, reply ≤ 200}]` ≤ 3 | no | `reply` buttons; the first is `primary`. Hermes carries them out with its existing HA tool. A direct `ha_call` action could come later, but it would be bridge-authored only, like `approve` |

Card `fallback.text` is `<name>: <state_label>`.

## Open questions for the owner

Decided 2026-11-27: the first template is `ha-device`; reply buttons send immediately; artifact cards replace the `MEDIA:` line. The original questions are kept below for the record.


1. **Should agent-authored `reply` buttons send immediately, or always confirm?** Proposal: send immediately, because the button shows the exact text it will send.
2. Should the artifact card replace the inline `MEDIA:` path text entirely? Proposal: yes. The bridge already strips nothing there today; it would strip the `MEDIA:` line the same way it strips fences.
3. **Is there a card kind you already want first,** e.g. a Home Assistant device card, a timer, or a cron digest? That picks the first Phase 2 template.
