# Kanban v1 — bridge API (lane kanban-bridge)

Final route list for the app lane to code against. Changes after this commit go
through t4. Spec: `.hc/design/kanban-spec.md` (the app lane copies it to
`docs/design/kanban-spec.md`), §4 data model, §5 out of scope.

## Conventions (same as every bridge route)

- Every route needs `Authorization: Bearer <device token>`; missing/bad → `401
  {"error":{"code":"unauthorized",...}}`.
- Rows are **profile-scoped**: a device sees only tasks of its user's profile. A task id
  from another profile is `404 task_not_found` (never 403, never a leak of existence).
- Errors: `{"error": {"code": "<code>", "message": "<text>"}}`. Codes used here:
  `invalid_request` (400), `invalid_lane` (400), `board_not_found` (404),
  `task_not_found` (404), `link_target_not_found` (404), `session_not_found` (400),
  `no_pending_question` (409), `upstream_unreachable` (502), and since R5
  `admin_required` (403: a non-admin device opting a task into dispatch with `@kd`, moving a
  `@kd` task to Ready, releasing its dispatch hold, or approving/denying a `@kd` task or a
  dispatcher gate; see kanban-dispatcher.md §v2.10).
- Timestamps are Unix epoch **seconds** (float), as elsewhere in the bridge. The API
  never returns an "age"; the app derives it from a timestamp (suggested: card age =
  `now - moved_at`).
- All responses carry `Cache-Control: no-store`. Polling (~5 s) is the app's job.
- Nothing is ever seeded. A fresh bridge returns an empty board (all counts 0).
- Logs carry ids, lanes, counts and status codes only. **Titles, notes, workspaces,
  questions, comment bodies and run labels are never logged.**

## Enums

`lane` (in board order): `triage`, `todo`, `ready`, `running`, `blocked`, `done`.
Default lane for the board screen: `running` (returned as `default_lane`).

`note_kind`: `info` | `warn` | `heartbeat`. The API **accepts only `info` and `warn`**
from the phone; `heartbeat` is reserved for a future dispatcher and is currently
inert (no row will have it). A `note` without a kind is stored as `info`.

`assignee`: a handle `^@[a-z0-9][a-z0-9_-]{0,31}$` (e.g. `@ops`, `@coder`) or `null`
(= unassigned; the card shows "unassigned"). Free choice in v1: nothing validates the
handle against real profiles/workers and nothing acts on it.

Limits: `title` 1..200 chars (trimmed, required), `note` ≤ 500, `workspace` ≤ 200,
`question` 1..1000, comment `body` 1..4000, run `label` 1..200.

## Objects

### Task (card shape; used in lane lists)

```json
{
  "id": "k_3f9a1c2b7d10",
  "board": "default",
  "lane": "blocked",
  "title": "Rotate the Frigate API key",
  "note": "Waiting on approval to restart the container",
  "note_kind": "warn",
  "assignee": "@ops",
  "workspace": "~/homelab",
  "created_at": 1764320000.12,
  "updated_at": 1764323600.5,
  "moved_at": 1764323600.5,
  "blocked_at": 1764323600.5,
  "needs_you": true
}
```

- `note`, `note_kind`, `assignee`, `workspace`, `blocked_at` may be `null`.
- `moved_at` = when the task entered its current lane; it is the ordering key. Lists
  are **newest first**: `moved_at DESC, id DESC`. Creating a task sets it; a move to a
  different lane resets it; editing fields does not.
- `blocked_at` is set when the task enters `blocked`, cleared when it leaves.
- `needs_you` = `lane == "blocked"` **and** a pending question exists.
- `updated_at` changes on any write to the task (edit, move, approve/deny, new
  comment, new link, new run).

### Task detail (= Task + these keys)

```json
{
  "...": "all Task keys",
  "question": { "text": "OK to restart frigate now?", "asked_at": 1764323600.5 },
  "links": [
    { "type": "depends_on", "task": { "id": "k_aa11...", "title": "Back up config", "lane": "done" } },
    { "type": "blocks",     "task": { "id": "k_bb22...", "title": "Update HA integration", "lane": "todo" } }
  ],
  "runs": [
    { "id": 7, "label": "Run 2 · asked for approval", "created_at": 1764323000.0,
      "started_at": 1764322990.0, "log": { "session_id": "20261128_101500_ab12cd" } }
  ],
  "comments": [
    { "id": 41, "author": "alice", "author_kind": "user", "kind": "comment",
      "body": "Do it after 6pm", "created_at": 1764323700.0 }
  ],
  "comments_truncated": false
}
```

- `question`: `null` unless the task is blocked with a pending question.
- `links`: both directions, resolved to the other task's **current** title + lane.
  `depends_on` = this task depends on `task`; `blocks` = `task` depends on this one.
  Order: `depends_on` first, then `blocks`, each newest link first. The status shown on
  the row is the other task's `lane` (app maps id → label).
- `runs`: newest first. `log` is a **Hermes session id** or `null`. The log viewer is
  the existing read-only run-log screen (`app/src/app/jobs/[id]/runs/[sid].tsx`, it only
  uses `sid` and loads `GET /sessions/{sid}/messages`) — no second viewer. `started_at`
  is the linked Hermes session's `started_at` read from Hermes when the run was
  attached (`null` if no session or Hermes didn't say).
- `comments`: oldest first, the newest 200; `comments_truncated: true` when older ones
  exist (fetch them with the comments route). `author_kind` is `user` in v1 (an
  `agent` kind is reserved for a dispatcher). `kind` is `comment` or `decision`
  (written by approve/deny, body `"Approved"` / `"Denied"`).

## Routes

### Boards

`GET /kanban/boards` → `200`
```json
{ "boards": [ { "id": "default", "name": "default" } ] }
```
Exactly one board in v1 (spec §5). Any other board id on the routes below → `404
board_not_found`.

`GET /kanban/boards/default` → `200` — the board screen's tabs + counts
```json
{
  "board": { "id": "default", "name": "default" },
  "default_lane": "running",
  "lanes": [
    { "id": "triage",  "label": "Triage",  "count": 2 },
    { "id": "todo",    "label": "Todo",    "count": 0 },
    { "id": "ready",   "label": "Ready",   "count": 1 },
    { "id": "running", "label": "Running", "count": 0 },
    { "id": "blocked", "label": "Blocked", "count": 1 },
    { "id": "done",    "label": "Done",    "count": 9 }
  ],
  "blocked": { "count": 1, "needs_you": 1, "alert": true }
}
```
`lanes` is always all six, in that order, zero counts included. `blocked.alert` =
`count > 0` (drives the orange dot on the Blocked tab; the app hides it while Blocked is
selected). `blocked.needs_you` = blocked tasks with a pending question. Hint copy lives
in the app.

### Tasks in a lane

`GET /kanban/boards/default/lanes/{lane}/tasks?limit=50&before=<cursor>` → `200`
```json
{ "lane": "running", "items": [ /* Task */ ], "next": "1764323600.5:k_3f9a1c2b7d10" }
```
`limit` 1..200 (default 50). `next` is an opaque cursor for the following page, `null`
at the end. Unknown lane → `400 invalid_lane`.

### Create / read / update / delete a task

`POST /kanban/tasks` → `201` Task detail
```json
{ "title": "Rotate the Frigate API key", "lane": "triage", "note": "...", "note_kind": "info",
  "assignee": "@ops", "workspace": "~/homelab", "board": "default" }
```
Only `title` is required. `lane` defaults to `triage`; creating straight into `blocked`
sets `blocked_at` (a question can then be set with a move). `board` defaults to
`default`. Unknown keys → `400 invalid_request`.

`GET /kanban/tasks/{id}` → `200` Task detail.

`PATCH /kanban/tasks/{id}` → `200` Task detail. Any of `title`, `note`, `note_kind`,
`assignee`, `workspace`; `null` clears an optional field (`title` can't be cleared).
`lane` is **not** patchable (use move); unknown keys → `400`.

`DELETE /kanban/tasks/{id}` → `204`. Removes the task with its links, runs and
comments.

### Move between lanes

`POST /kanban/tasks/{id}/move` → `200` Task detail
```json
{ "lane": "blocked", "question": "OK to restart frigate now?" }
```
- Any lane → any lane (no workflow rules in v1; there's no drag-and-drop, the detail
  screen offers the move).
- Moving to the lane it is already in: no-op (`moved_at` unchanged), except that a
  `question` given while already blocked replaces the pending one.
- `question` is allowed only with `lane: "blocked"` (else `400`). Entering `blocked`
  sets `blocked_at`; without a question the task is blocked but not `needs_you`.
- Leaving `blocked` clears `blocked_at` and the pending question.

### Approve / deny (the "Needs you" card)

`POST /kanban/tasks/{id}/approve` → `200` Task detail — moves the task **`blocked →
ready`**.
`POST /kanban/tasks/{id}/deny` → `200` Task detail — moves the task **`blocked →
triage`**.

Body: none (or `{}`). Both require `lane == "blocked"` with a pending question, else
`409 no_pending_question` (so a double tap / stale optimistic UI gets 409, not a second
move). Both clear the question and `blocked_at`, reset `moved_at`, and append a
`decision` comment (`"Approved"` / `"Denied"`, author = the caller).

Why those lanes: **approve → Ready** because the answer clears the only thing
stopping it, and Ready means "nothing in the way, next to be picked up". It does not go
back to Running: nothing is running it (v1 has no worker), and Running would claim
otherwise. **Deny → Triage** because "no" means the plan has to change: the task goes
back to be re-scoped / re-assigned by a human, not on to Done (it wasn't done) or Todo
(its plan was just rejected).

### Links

`POST /kanban/tasks/{id}/links` → `201` Task detail
```json
{ "type": "depends_on", "task_id": "k_aa11..." }
```
`type`: `depends_on` | `blocks`. Same-profile target only (else `404
link_target_not_found`); self-link → `400`; an existing link is idempotent (`201`,
unchanged). `A blocks B` is stored as `B depends_on A`, so each pair shows on both
tasks. No cycle detection in v1.

`DELETE /kanban/tasks/{id}/links/{type}/{other_id}` → `204` (`404 task_not_found` if
that link doesn't exist).

### Runs

`POST /kanban/tasks/{id}/runs` → `201` Task detail
```json
{ "label": "Run 1 · first attempt", "session_id": "20261128_101500_ab12cd" }
```
Manual in v1: the phone attaches a real Hermes session (e.g. a chat where the work was
done) as a run. `session_id` is optional; when given, the bridge checks it exists in
Hermes for this profile (`GET /api/sessions/{id}`): unknown → `400 session_not_found`,
Hermes down → `502 upstream_unreachable`; its `started_at` is copied. Runs are not
editable or deletable individually.

### Comments (append-only)

`POST /kanban/tasks/{id}/comments` → `201`
```json
{ "body": "Do it after 6pm" }
```
→ `{ "id": 41, "author": "alice", "author_kind": "user", "kind": "comment", "body": "...",
"created_at": 1764323700.0 }`. Author = the paired user's name (not client-supplied).

`GET /kanban/tasks/{id}/comments?before=<comment id>&limit=50` → `200`
`{ "items": [ /* oldest first */ ], "next": <comment id> | null }` — pages backwards in
time (`next` → pass as `before`).

There is no PATCH or DELETE on comments (`405`); the DB also rejects UPDATEs of a
comment row (trigger).

## Inert until a dispatcher exists (v1 honesty)

Nothing in the bridge claims tasks, moves them, writes heartbeats, or creates runs on
its own. Every row is created by a phone request. So:

- `note_kind: "heartbeat"` — never set (rejected from the phone).
- `assignee` — a label only; nobody picks the task up.
- `runs` — only what the user attaches; empty otherwise. No run status/progress.
- `author_kind: "agent"` comments — never written.
- Lane Running/Ready "dispatcher" semantics in the hint copy — descriptive only; a task
  sits in Ready or Running until a person moves it.
- Ages are derived from the task's own timestamps, never from run activity.
