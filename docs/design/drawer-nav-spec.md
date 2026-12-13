# Hermes Mobile — side drawer navigation (design handoff)

Source: user-provided mockup "Hermes Mobile — side drawer navigation.html".
Two artboards, 390×844 reference frame, dark palette, Roboto.
Extracted, readable markup (fonts inline — grep, don't read whole file; local
only, `.hc/` is never committed):
  .hc/design/drawer-nav-closed.html   (chat list, drawer closed)
  .hc/design/drawer-nav-open.html     (chat list with drawer open)
  original bundle: (original design bundle, not included)

## What changes vs today

`app/src/app/index.tsx` currently puts FIVE icon buttons in `headerRight`
(inbox/bell, jobs/clock, artifacts/library, agent, settings) and has no left
affordance. The design replaces that whole row with:

- a 48×48 hamburger on the LEFT edge of the header (opens the drawer)
- a large left-aligned "Hermes" wordmark next to it
- nothing on the right

The five destinations do not disappear — they move into the drawer, joined by
Chats (current screen), Wiki, and Settings at the bottom.

Scope of this lane: **header + drawer only**. Do not restyle the chat rows,
filter chips, search field, or the Temporary / New chat buttons beyond what the
theme tokens already give you. (Those mockup details are recorded below in case
the follow-up asks for the full-screen pass.)

## Chat list header (drawer closed)

Frame bg `#121212`. Header row: `padding: 28px 8px 8px 8px`, `display:flex`,
`align-items:center`, `gap:4px`.

- Hamburger: 48×48, `border-radius:24`, transparent bg, icon 24×24,
  `stroke:currentColor`, `stroke-width:2`, round caps:
  `M4 7h16` / `M4 12h16` / `M4 17h16`.
- Title: "Hermes", 24px / weight 700, colour `#f5f5f5`.

## Drawer (open)

Two layers over the still-rendered chat list:

1. **Scrim** — fills the frame, `rgba(0,0,0,0.6)`, itself a button labelled
   "Close menu"; tapping it closes. Chat list stays visible (dimmed) to the
   right of the panel.
2. **Panel** — `position:absolute; left:0; top:0; bottom:0; width:300px`
   (300 of 390 → ~77% width), bg `#1a1a1a`, `border-right:1px solid #2a2a2a`,
   `padding:28px 12px 24px 12px`, `display:flex; flex-direction:column; gap:4px`.

Panel header: `display:flex; justify-content:space-between; align-items:center;
padding:0 4px 12px 12px` — "Hermes" 24/700 on the left, close button 48×48,
`border-radius:24`, transparent, X icon 24×24 stroke 2:
`M6 6l12 12` / `M18 6L6 18`.

Menu rows: `height:52px; border-radius:12px; padding:0 14px`, flex row,
`gap:16px`, icon 22×22, label 16px/500, left-aligned, full width.
- Active row (Chats): bg `#263056`, text/icon `#c9d4ff`.
- Inactive: transparent bg, `#f5f5f5` text, `#f5f5f5` icon.

Order, top to bottom:

| # | Label | Icon (24 viewBox, stroke 2, round join) |
|---|---|---|
| 1 | Chats | bubble: `M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z` |
| 2 | Notifications | bell: `M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9` + `M10.3 21a1.94 1.94 0 0 0 3.4 0` |
| 3 | Scheduled | clock: circle r9 at 12,12 + `M12 7v5l3 2` |
| 4 | Library | file: `M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z`, `M14 2v6h6`, `M8 13h8`, `M8 17h8` |
| 5 | Agents | robot: rect x4 y8 w16 h12 r3, `M12 8V4`, `M9 14h.01`, `M15 14h.01`, `M2 13v2`, `M22 13v2` |
| 6 | Wiki | book: `M4 5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2z`, `M4 20a2 2 0 0 0 2 2h14v-4`, `M9 8h6` |
| — | spacer (`flex:1`) | — |
| — | divider: `height:1px; background:#2a2a2a; margin:4px 0` | — |
| 7 | Settings | sliders: `M4 6h10` `M18 6h2` circle 16,6 r2 / `M4 12h2` `M10 12h10` circle 8,12 r2 / `M4 18h10` `M18 18h2` circle 16,18 r2 |

Routing (existing Expo Router files):

| Row | Destination |
|---|---|
| Chats | close the drawer (already on `/`) |
| Notifications | `/inbox` |
| Scheduled | `/jobs` |
| Library | `/artifacts` |
| Agents | `/agent` |
| Wiki | `/wiki` |
| Settings | `/settings` |

Every row closes the drawer before navigating.

## Behaviour

- Slide in from the left edge (~250–300 ms, ease-out); scrim fades with it.
  Close: close button, scrim tap, Android hardware back, and on navigation.
- Unread count is currently rendered as a badge on the bell in `headerRight`.
  **Keep that signal** in the drawer: a badge/dot on the Notifications row
  (mockup shows none — preserving it is a deliberate deviation).
- Accessibility: panel `accessibilityViewIsModal`, `accessibilityLabel="Main menu"`
  on the nav container, per-row `accessibilityRole="button"` + label,
  hamburger labelled "Open menu".
- Drawer must not unmount the chat list; it overlays it.
- Works in light theme too: map colours through `components/theme` tokens, do
  not hardcode the mockup hex in components. Add tokens where the theme lacks a
  value (drawer bg, active-row bg, active-row text). The mockup hex maps almost
  1:1 onto the existing dark theme; treat the mockup as the *dark* rendering.

## Mockup colour reference (dark)

bg `#121212` · surface/input `#1f1f1f` · drawer `#1a1a1a` · row border `#262626`
· drawer divider `#2a2a2a` · accent `#8aa2f7` · accent ink `#101a3f` · active row
bg `#263056` · active row fg `#c9d4ff` · text `#f5f5f5` · dim `#9a9a9f`.

## Implementation notes (lane drawer-nav)

- `components/MainDrawer.tsx`: a transparent `Modal` (status/nav bar
  translucent) holding the scrim and panel, so it also covers the native header.
  The chat list stays mounted underneath. Android back = `onRequestClose`.
  Open 260 ms `Easing.out(cubic)` slide + scrim fade; close 200 ms. Picking a
  row closes instantly (no exit animation over the next screen), then pushes.
- Icons: `components/DrawerIcons.tsx`, paths verbatim from the table above.
- Theme tokens added to `components/theme.ts`: `drawer`, `drawerBorder`
  (panel border + divider), `drawerActive`, `drawerActiveText`, `scrim`,
  `onDanger` (badge text). Dark = the mockup hex; light = `#FAFAF9` /
  `#E2E0DC` / `#E9EDFB` / `#2B44B0`, scrim 0.6 in both.
- Unread dot on the hamburger (scope add, approved by the owner): 9px `danger` dot at
  the icon's top-right while the unread count > 0; label "Open menu, N unread".
- Deviations: panel `paddingTop` is `insets.top + 8` (not a literal 28) so the
  X lines up under the status bar; panel width is `min(300, 85% of screen)`;
  the unread badge sits on the Notifications row (and in its a11y label).
- The old header icon components (Agent/Gear/Library/HeaderIcons) were only
  used by the removed `headerRight` and are deleted.
- Screenshots (Expo web, 390×844, real `index.tsx` + `MainDrawer` over fake
  data): `docs/evidence/drawer-nav/`.
