# Hermes Mobile — Kanban board (design handoff)

Source: user mockup `Hermes Mobile — side drawer navigation (1).html`, rev 2 — four
artboards: chat list, drawer open, **kanban board**, **kanban task detail**.
Unpacked, readable pages (fonts inlined; grep, do not read whole):
  /tmp/drawer-nav-closed.html     (chat list — unchanged from rev 1)
  /tmp/drawer-nav-open.html       (drawer open — superseded by rev 2 below)
  /tmp/rev2_2.page.html           (drawer open, rev 2 — adds the Kanban row)
  /tmp/rev2_3.page.html           (kanban board)
  /tmp/rev2_4.page.html           (kanban task detail)
Original bundle: ~/.hermes/cache/documents/doc_e59fb2121c60_Hermes Mobile — side drawer navigation (1).html

Reference frame 390×844, dark palette, Roboto. Colours below are the *dark*
rendering — map through `components/theme` tokens, never hardcode hex in
components. Reuse `DrawerIcons.tsx` stroke convention (22px, strokeWidth 2,
round caps/joins) for the new icons.

## 1. Drawer delta (rev 2)

One new row only. Order becomes:
Chats · Notifications · Scheduled · **Kanban** · Library · Agents · Wiki · (spacer) · Settings

Kanban row: same 52px/radius-12/gap-16 row, icon 22×22, label "Kanban", route `/kanban`.
Icon = three board columns (three rounded rects):
`rect x=3 y=4 w=5 h=16 r=1.5`, `rect x=9.5 y=4 w=5 h=10 r=1.5`, `rect x=16 y=4 w=5 h=13 r=1.5`.
Active state when the current route is the board.

## 2. Kanban board screen (`/kanban`)

Header: `padding:28px 16px 8px 8px`, row, gap 4.
- hamburger 48×48 r24 (opens the drawer), same three-line icon as the chat list
- title "Kanban" 24px/700, `flex:1`, left-aligned after the button
- right: board switcher pill — h40, `padding:0 12px 0 14px`, r20, bg `#1f1f1f`,
  15/500, label = board name ("default") + chevron-down 24×24 `M6 9l6 6 6-6`, gap 6

Column tabs (this is the board's only column selector — no horizontal paging):
`padding:8px 16px 12px 16px`, horizontal ScrollView, `gap:8`, nowrap.
Tab: h44, r22, `padding:0 14`, 15/500, row gap 8. Active bg `#8aa2f7` / fg `#101a3f`;
inactive bg `#1f1f1f` / fg `#f5f5f5`. Contents: optional 8×8 r4 dot `#f2a65a`
(the Blocked tab, only when it has cards and is not selected), label, count
(weight 400, opacity .75).

Lanes, in order, with the hint copy shown under the tabs:
| id | label | hint |
|---|---|---|
| triage | Triage | New and unassigned. Assign a profile or let the orchestrator route it. |
| todo | Todo | Assigned, waiting on dependencies. |
| ready | Ready | Dependencies met. The dispatcher picks these up next. |
| running | Running | A worker has claimed these and is sending heartbeats. |
| blocked | Blocked | Stopped until someone answers. These need you. |
| done | Done | Completed tasks, newest first. |

> **v1 copy softened by the owner, 28 Nov: no dispatcher yet.** Nothing in v1 claims,
> runs or heartbeats tasks, so the shipped hints are neutral: Triage "New tasks. Not
> yet sorted or assigned." · Todo "Planned, waiting on something first." · Ready
> "Ready to be picked up." · Running "Being worked on." · Blocked and Done as above.
> The detail composer placeholder is "Add a comment" (not "Comment for the worker").

Default selected lane: **running**.

Hint line: `padding:0 16px 10px 16px`, 13/18, `#9a9a9f`.

Cards: list `padding:0 16px`, `gap:10`. Card: `padding:14`, r14, bg `#1c1c1c`,
`border:1px solid #2a2a2a`.
- title 16/22, weight 500
- optional note: `margin-top:6`, 14/20, colour by kind — info `#9a9a9f`,
  live/heartbeat `#a9bcff`, warn `#f2a65a`
- footer `margin-top:10`, row gap 8, 13px `#9a9a9f`: assignee pill
  (`padding:3px 9px`, r10, bg `#263056`, fg `#c9d4ff`, weight 500) — shows
  `unassigned` too; spacer; age
- whole card taps through to task detail

FAB: absolute right 16, bottom 28 — "New task", h52, `padding:0 22`, r26,
bg `#8aa2f7`, fg `#101a3f`, 16/500.

## 3. Task detail (`/kanban/[id]`)

Header `padding:28px 16px 4px 8px`, row gap 4:
- back chevron 48×48 r24, 24×24 icon `M15 5l-7 7 7 7`
- board name, 15, `#9a9a9f`, `flex:1`
- status pill: `padding:5px 11px`, r12, fg by status, bg tinted —
  Blocked = bg `#3a2a17` fg `#f2a65a` (other statuses: lane's call, same
  tinted-pill pattern; keep contrast readable in light theme)

Body `padding:4px 16px 0 16px`, column gap 14:
1. Title — h1, 22/28, weight 700.
2. **Only when the task is blocked and needs the user** — "Needs you" card:
   `padding:14`, r14, bg `#2a2015`, `border:1px solid #5a4022`, column gap 10.
   - label "Needs you" 13/700 `#f2a65a`
   - the question, 15/21
   - button row gap 8: primary `flex:1` h44 r22 bg `#8aa2f7` fg `#101a3f` 15/500
     ("Approve and unblock"); secondary h44 `padding:0 18` r22,
     `border:1.5px solid #8aa2f7`, transparent bg, fg `#a9bcff`, 15/500 ("Deny")
3. Meta grid, two equal columns, `gap:10px 16px`, 15px:
   label 12 `#9a9a9f`, value `margin-top:2`. Fields: Assignee · Workspace ·
   Created · Blocked (Blocked absent → omit cell rather than show a dash).
4. Links section: label 13/700 `#9a9a9f`; rows `padding:11px 12px`, r12,
   bg `#1c1c1c`, 15px: type label 12 `#9a9a9f` fixed `width:64`, title `flex:1`
   ellipsis, right side status 12 `#9a9a9f`. Types: "Depends on", "Blocks".
5. Runs section: same row shape — title `flex:1` ("Run 2 · asked for approval"),
   age 12 `#9a9a9f`, "Log" link `#a9bcff` 14/500 with `padding:6px 0 6px 6px`.
6. Bottom composer, pinned: `padding:10px 16px 24px`, bg `#121212`,
   `border-top:1px solid #262626`; input `flex:1` h46 r23 bg `#1f1f1f`,
   `padding:0 16`, placeholder "Comment for the worker"; send button 46×46 r23
   bg `#8aa2f7`, arrow-up icon (`M12 19V5`, `M6 11l6-6 6 6`), fg `#101a3f`.

Scroll body under the composer; composer stays pinned above the safe-area inset.

## 4. Data model and API (lane designs the final shape — these are the constraints)

Nothing task-shaped exists in the bridge today (`/jobs` is cron; not this). The
board needs its own store:

- bridge SQLite, one new migration; **profile-scoped** rows (the app is
  multi-profile), user-scoped auth as every other route.
- a task = id, board, column (the six ids above), title, optional note +
  note kind (info | heartbeat | warn), assignee handle (`@ops`, `@coder`, or
  null = unassigned), workspace (free text), created_at, blocked_at, updated_at,
  ordering key for "newest first" inside a lane.
- links between tasks: `depends_on` / `blocks`, resolved to title + status for
  display.
- runs per task: title/label, age, and a log handle the "Log" link can open
  (deep-link into the existing run/log surface if one exists — do not invent a
  second log viewer if `runs`/`jobs` already has one).
- the "Needs you" prompt: the task carries a pending question + an
  approve/deny action that moves it out of Blocked.
- comments: append-only, attributed, timestamped.

Routes go under the bridge's existing auth + profile conventions (`/kanban/...`),
contract-tested with the fake upstream like the rest. App client in
`app/src/lib/kanban.ts`, screens in `app/src/app/kanban/`, tests alongside the
existing screen tests.

Honesty constraint: v1 has **no worker that claims tasks and sends heartbeats**.
Whatever the board shows must be what is actually in the DB — do not fabricate
heartbeat text, ages, or run rows to match the mockup. The mockup's sample data
is layout reference only, and the lane should say which fields are inert until a
dispatcher exists.

Polling: refresh the board every ~5 s while focused, no push, no websockets.
Approve/deny/comment must update optimistically and reconcile on the next poll.

## 5. Out of scope for this lane

- drag-and-drop between lanes (the design has none; lane changes happen from the
  task detail, lane's choice of affordance)
- multiple real boards (the switcher renders, but "default" is the only board)
- worker/dispatcher integration, agent assignment, push notifications
- restyling the chat list, drawer rows other than adding Kanban, or the FABs

## 6. Gates before this counts as done

`npx tsc --noEmit` clean · `npx expo lint` clean · full jest suite green ·
new tests for: drawer Kanban row routes to `/kanban`; board renders the six tabs
and switches lanes; blocked tab shows the alert dot; card tap opens detail;
approve/deny moves the task out of Blocked; comment posts; empty lane shows a
sensible empty state · `pytest` green for the new bridge routes · visual proof —
dark and light screenshots of board and detail, committed under
`docs/evidence/kanban/` · spec copied to `docs/design/kanban-spec.md`.
No APK build in this lane.
