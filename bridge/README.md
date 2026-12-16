# hermes-mobile bridge (M0)

The only server-side piece of Hermes Mobile. It pairs phones, authenticates
them with per-device tokens, and proxies a small API to the Hermes 0.19 API
server (`gateway/platforms/api_server.py`, default `127.0.0.1:8642`). It holds
no history: Hermes's session store is the source of truth.

```
phone ──Tailscale──▶ bridge (100.x.y.z:8643) ──loopback──▶ Hermes API server (127.0.0.1:8642)
```

## Run

```sh
cd bridge
uv sync
uv run pytest                                   # contract tests, no network, no Hermes
HERMES_API_KEY=... uv run hermes-mobile serve          # host defaults to `tailscale ip -4`
# plus a 127.0.0.1 listener, the only one that serves /internal/* (on-box cron jobs,
# skills and the kanban dispatcher):
HERMES_API_KEY=... uv run hermes-mobile serve --internal-port 8644
```

Always start it with `hermes-mobile serve`, never a bare `uvicorn ... main:app`:
`serve` enforces the bind guard below, keeps uvicorn's access log off (it would log the
bearer tokens in `/a/`, `/u/` and `/c/` URLs; the bridge writes its own redacted access
line) and mounts the internal listener.

**Bind guard.** `serve --host` must be one of this node's Tailscale addresses (as printed
by `tailscale ip`), or loopback for a local TLS proxy such as `tailscale serve`. `0.0.0.0`
/ `::` are always refused. When the `tailscale` CLI can't be asked, an address in
`100.64.0.0/10` is accepted with a warning (that range is also ISP carrier-grade NAT).
`--allow-non-tailscale` lifts the check and logs a loud warning at startup: use it only
behind a TLS reverse proxy you trust.

## Security model

- **The bridge has no TLS of its own.** It speaks plain HTTP. Device tokens (sent on every
  request) and the signed `/a/`, `/u/`, `/c/` URLs are bearer credentials, so the bridge must
  only be reachable over **Tailscale** (WireGuard encrypts every hop), or behind a **TLS
  reverse proxy you trust** on the same box (`tailscale serve`, or e.g. nginx/Caddy with TLS)
  with the bridge on loopback. Never expose it on a LAN or the internet in cleartext.
- **Whoever holds a device token controls the agent** (within the approval rules). Pair only
  your own devices; revoke lost ones (`hermes-mobile devices revoke <id>`, or an admin's
  phone; a phone can unpair itself with `DELETE /devices/me`).
- **Admin role.** The first user ever paired is the admin (`pair --admin` makes more).
  Only an admin device can change the approval rules (`PUT /approval-rules`), switch the
  kanban dispatcher (`PUT /kanban/dispatch`), revoke dispatcher credentials, opt a kanban task
  into dispatch (`@kd`), move a `@kd` task to Ready, release its dispatch hold, approve/deny its
  questions and gates (R5), or revoke another user's devices; others get `403 admin_required`. `/health` → `admin` and `/agent/status` →
  `user.admin` tell the app whether to show those controls. A DB from before this role: the
  earliest-created user becomes the admin.
- **The profile is the isolation boundary, not the user.** Users on the same Hermes profile
  share its chats, files and artifacts. `pair` refuses a new non-admin user without its own
  `--profile` unless you say `--profile default --share-default-profile`.
- **`/internal/*` is served only on the loopback `--internal-port` listener** (a separate
  ASGI app, chosen by the socket a connection arrived on, never by client address or
  headers); on the main listener it is a plain 404. Set `HERMES_MOBILE_INTERNAL_TOKEN` to
  also require `Authorization: Bearer <secret>` there (otherwise any local process can post
  notifications).
- **Artifact saved state never reaches the model by default** (page JavaScript can write it).
  See `HERMES_MOBILE_ARTIFACT_STATE_PROMPT`.
- `/docs`, `/redoc` and `/openapi.json` are off unless `HERMES_MOBILE_API_DOCS=1`. Request
  bodies are capped (`HERMES_MOBILE_MAX_BODY`, uploads have their own cap). `/pair` is rate
  limited per client address.

## Code layout (A4)

`app.py` is `create_app` (same signature): state, lifespan (cron poller, temporary-chat
sweep, rules check, patch-check loop), the exception handler and the middleware (access log,
body cap), plus the internal app (`app.state.internal_app`) and `ListenerRouter`, which
`serve` uses to hand each listener's connections to its app.
Routes live in `routes/`, one `build(ctx) -> APIRouter` per area, included in this order
(`app.ROUTE_AREAS`):

| Module | Routes |
| --- | --- |
| `routes/common.py` | not a router: `BridgeState`, `Pending`, `_err`, `AccessLogMiddleware` + `_loggable_path` (log redaction), `BodyCapMiddleware`, `InternalAuthMiddleware`, `Ctx` |
| `routes/core.py` | not a router: `principal` (device auth dependency), id checks, upstream helpers, capabilities cache + Block-rules status, `require`, `session_guard` |
| `routes/sessions.py` | `GET/POST /sessions`, pin/archive, `PATCH/DELETE /sessions/{id}`, `GET .../messages`, temporary chats (`POST .../close`, TTL sweep) |
| `routes/jobs.py` | `/jobs/*` |
| `routes/cards.py` | `/artifacts/{id}`, `/favicon.ico`, `/kit/*`, `/c/*`, `/a/*`, uploads (`POST .../uploads`, `/uploads/{id}`, `/u/*`) |
| `routes/notifications.py` | `/devices/push-token`, `/notifications/*`, `POST /internal/notify`, relay approval hooks |
| `routes/rules.py` | `GET/PUT /approval-rules` |
| `routes/chat.py` | `POST .../messages` (SSE), resume, cancel, run approval, `GET /approvals`, `GET /runs`, `GET /sessions/{id}/runs`, the relay (`start_turn`, pump/produce, `follow`) |
| `routes/commands.py` | `/skills`, `/models`, model/usage/undo/retry/compress/fork/branch/context/edit/remember/save-skill, `/toolsets` |
| `routes/devices.py` | `POST /pair`, `DELETE /devices/me`, `DELETE /devices/{id}` |
| `routes/library.py` | `/library*` |
| `routes/wiki.py` | `/wiki/*` |
| `routes/health.py` | `GET /health`, `/agent/*`, `/diagnostics/*` |
| `routes/kanban.py` | `/kanban/*` |
| `routes/pulse.py` | `GET /pulse` (RD-B1) |
| `routes/search.py` | `GET /search` (RD-B7) |

The order matters: an area reads only helpers an earlier one exported on `ctx`, and where
paths overlap Starlette tries routes in order (GET `.../messages` in sessions before POST in
chat; `/devices/push-token` and `/devices/me` before `/devices/{device_id}`). Routes under
`/internal/` are split off into `app.state.internal_app` (`app.INTERNAL_PREFIX`), which
only the loopback listener serves. `tests/test_route_table.py` pins
the route tables (main and internal), the overlap order, the app shapes and the log-path redaction
(`tests/fixtures/route_table.json`, `loggable_paths.json`); regenerate them on purpose only.

## Environment

| Var | Default | Meaning |
| --- | --- | --- |
| `HERMES_API_URL` | `http://127.0.0.1:8642` | Hermes API server base URL |
| `HERMES_API_KEY` | — | Hermes `API_SERVER_KEY`. Env only; never written to disk by the bridge. Under systemd (user or system unit) it comes from `LoadCredential=hermes_api_key` (`$CREDENTIALS_DIRECTORY`) instead, so it is never in the process environment |
| `HERMES_MOBILE_DB` | `$XDG_DATA_HOME/hermes-mobile/hermes-mobile.db` (`~/.local/share/...`) | SQLite file: users, devices, pair codes, run log. A2: outside the code checkout (it was `./hermes-mobile.db`; the CLI warns if it finds only the old file). The patch-check TMPDIR follows its directory |
| `HERMES_MOBILE_ARTIFACTS_DIR` | `$XDG_DATA_HOME/hermes-mobile/artifacts` (`~/.local/share/...`) | Root of the per-profile HTML artifact dirs (`<dir>/<profile>/`). Hermes writes there; the bridge only reads. Set to empty to disable artifacts |
| `HERMES_MOBILE_ARTIFACT_PROMPT` | `1` | `0` stops sending the per-turn artifact instructions to Hermes (see Artifacts) |
| `HERMES_MOBILE_ARTIFACT_STATE_PROMPT` | `0` | `1` appends artifacts' saved state (values written by page JavaScript, so untrusted) to the per-turn system message, inside nonce-tagged `<<<BEGIN/END UNTRUSTED ARTIFACT STATE …>>>` markers, capped at 1200 characters. Off: the agent is still told about `Hermes.state`, but never sees the values |
| `HERMES_MOBILE_INTERNAL_TOKEN` | unset | Shared secret for the internal (`--internal-port`) listener: when set, every `/internal/*` request needs `Authorization: Bearer <secret>` (compared in constant time); `/internal/kanban/*` may send its `hms_` service token there instead. Also read from the systemd credential `hermes_mobile_internal_token` |
| `HERMES_MOBILE_API_DOCS` | `0` | `1` serves `/docs`, `/redoc` and `/openapi.json` (unauthenticated; main app only) |
| `HERMES_MOBILE_MAX_BODY` | `1048576` (1 MiB) | Request-body cap for every route without its own (Content-Length and streamed bytes) → `413 too_large`. Uploads keep `HERMES_MOBILE_UPLOAD_MAX_BYTES`; `/pair` is capped at 4 KiB |
| `HERMES_CHAT_PATH` | `session` | Which Hermes API carries a chat turn: `session` (`/api/sessions/{id}/chat/stream`) or `runs` (`/v1/runs`, which has approvals). Anything else fails at startup. See Chat path |
| `HERMES_MOBILE_RUN_RETAIN_S` | `1800` | How long a finished run's replay buffer is kept for resume (the run itself is never timed out by the bridge) |
| `HERMES_MOBILE_RUN_BUFFER_EVENTS` | `10000` | Per-run replay buffer cap, in events |
| `HERMES_MOBILE_RUN_BUFFER_BYTES` | `8388608` | Per-run replay buffer cap, in bytes (whichever cap is hit first) |
| `HERMES_MULTIPLEX_PROFILES` | unset | Set to `1` only once Hermes has `gateway.multiplex_profiles` on. Until then, users mapped to a non-`default` profile get `503 profile_isolation_unavailable`; they also need the `profile-confirm` Hermes patch, or they get `profile_unconfirmed` (see "Profile isolation") |
| `HERMES_MOBILE_PUSH_ORIGINS` | unset | Comma-separated origins (`scheme://host[:port]`, nothing else) that UnifiedPush endpoints may live on: the self-hosted ntfy server's tailnet URL, e.g. `https://<box>.<tailnet>.ts.net:<port>`. Set = `UnifiedPushSender`. Unset, or every entry invalid = the no-op `LogSender`. An entry must be https, or http to a loopback/Tailscale IP (`127/8`, `::1`, `localhost`, `100.64/10`, `fd7a:115c:a1e0::/48`). Bad entries are dropped and logged as `push origin_rejected reason=…`. `/health` → `push.sender` says which sender is live |
| `HERMES_MOBILE_CRON_POLL_S` | `60` | W1-B cron poller interval in seconds; `0` turns it off |
| `HERMES_MOBILE_RULES_CHECK_S` | `300` | HARDEN R1: how often the bridge re-checks that Block rules are enforced (config.yaml `command_denylist` non-empty needs Hermes `features.approval_rules.deny`, patch S5). `/health` and `/agent/status` also check. `0` turns the loop off |
| `HERMES_MOBILE_HERMES_CONFIG` | `$HERMES_HOME/config.yaml`, else `~/.hermes/config.yaml` | Read for `approvals.timeout` → an approval notification's `expires_at` (re-read per notification; missing/unreadable → 300 s). **W3-B: `PUT /approval-rules` writes this file** (only `command_allowlist`, `command_denylist`, `approvals.mode`; see Wave 3). Note: `Settings.from_env` doesn't read this variable today (pre-existing); the path is `$HERMES_HOME/config.yaml`, else `~/.hermes/config.yaml` |
| `HERMES_MOBILE_CONFIG_BACKUPS` | `$XDG_DATA_HOME/hermes-mobile/config-backups` | W3-B: a 0600 copy of config.yaml is written here before every rules write (last 20 kept), plus the writers' lock file `.config.lock` |
| `HERMES_MOBILE_REPO_DIR` | the checkout this package runs from | W3b-B: whose `.git` HEAD `/agent/status` reports as `bridge.commit` (read from files, no `git` call). Without `HERMES_MOBILE_SOURCE_REPO`, `undeployed` = this HEAD now ≠ HEAD at startup |
| `HERMES_MOBILE_SOURCE_REPO` | unset | A2: the working checkout deploys are cut from (`~/hermes-mobile` in the unit). Set = `undeployed` means the running commit ≠ `<source>`'s `HERMES_MOBILE_SOURCE_BRANCH` HEAD, plus `bridge.branch`/`branch_head`; its `.git` is only read |
| `HERMES_MOBILE_SOURCE_BRANCH` | `main` | A2: the branch deploys come from |
| `HERMES_MOBILE_PATCHES_DIR` | `<repo>/patches` | W3b-B: `apply-*.sh` run with `--check` only (in the background, 60 s timeout each; see A8) |
| `HERMES_MOBILE_PATCH_CHECK_S` | `600` | A8: how often the background patch `--check`s re-run; `0` = only the start-up run |
| `HERMES_MOBILE_PATCH_CHECK_DELAY_S` | `2` | A8: the start-up run begins this long after the bridge starts |
| `HERMES_MOBILE_UPLOADS_DIR` | `$XDG_DATA_HOME/hermes-mobile/uploads` (`~/.local/share/...`) | W2-B uploads root, `<dir>/<profile>/<user>/<upload_id>/<name>`. Keep it outside the repo; Hermes's agent must be able to read it. Set to empty to disable uploads (`503 uploads_unavailable`) |
| `HERMES_MOBILE_UPLOAD_MAX_BYTES` | `52428800` (50 MB) | ANYFILE: per-file upload cap (`413 upload_too_large`); reported to the app as `GET /health` → `uploads.max_bytes` |
| `HERMES_MOBILE_OPENROUTER_CATALOGUE` | `$HERMES_HOME/cache/openrouter_model_metadata.json`, else `~/.hermes/...` | Read only, for `GET /models` prices (see Model prices) |
| `HERMES_MOBILE_CONTEXT_CACHE` | `$HERMES_HOME/context_length_cache.yaml`, else `~/.hermes/...` | Read only, for `GET /sessions/{id}/context` → `context_window` |
| `HERMES_MOBILE_TZ` | `$HERMES_TIMEZONE`, else server local | IANA zone for `POST /jobs/schedule-preview` (match Hermes's `timezone`) |
| `GOOGLE_APPLICATION_CREDENTIALS` | unset | **Ignored (D5: no FCM).** If set, the bridge logs `push fcm_disabled` and carries on. `FcmSender` is still in the code but never picked |
| `FCM_PROJECT_ID` | the JSON's `project_id` | Override the Firebase project id (only used if FCM is re-enabled in code) |
| `HERMES_MOBILE_WIKI_ROOTS` | unset = wiki off | WIKI1 notes/wiki roots (opt-in): a JSON list of `{id, path, scope?: personal\|household, profile?: "default", writable?: true, owned?: false, title?}` (`~` expands). Unset or empty = the wiki is disabled (`503 wiki_unavailable`). Bad JSON, unknown keys, duplicate ids or overlapping paths fail at startup. See Notes / wiki |
| `HERMES_MOBILE_KANBAN_PYTHON` | `~/.local/share/uv/tools/hermes-agent/bin/python` | KANBAN v2: Hermes's own interpreter, which runs `native/kanban_sidecar.py` (the board is Hermes's native Kanban; see Kanban v2). The sidecar inherits the bridge's environment, so `HERMES_KANBAN_DB` / `HERMES_KANBAN_HOME` / `HERMES_HOME` pick the board exactly as they do for `hermes kanban` |
| `HERMES_MOBILE_DISPATCH_CONFIG` | `~/.config/hermes-mobile/dispatch.toml` | KANBAN dispatcher allowlist (D31). Missing or invalid = no claims (`423 dispatch_disabled`, `allowlist_invalid`) |
| `HERMES_MOBILE_DISPATCH_SWEEP_S` | `30` | Lease sweep (native expiry, handoff timeout, leader gone, quiet 4 h); `0` = only when a dispatch route is called |
| `BRIDGE_HOST` | — | Used by the *system* unit (and `swap-to-systemd.sh`): the Tailscale IPv4 to bind (the user unit template has a `100.x.y.z` placeholder to replace) |

## Pairing and devices

```sh
uv run hermes-mobile pair --user alice                    # first user → profile "default", admin
uv run hermes-mobile pair --user guest --profile guest    # another user, own Hermes profile
uv run hermes-mobile pair --user partner --profile default --share-default-profile  # shares alice's chats
uv run hermes-mobile pair --user ops --admin              # another admin (or promote an existing user)
uv run hermes-mobile devices list                         # `*` marks admins
uv run hermes-mobile devices revoke <id>
```

A new non-admin user needs `--profile`; `--profile default` additionally needs
`--share-default-profile`, because everyone on a profile sees its chats, files and
artifacts. An existing user just gets a new code. Device names are cleaned at pairing
(control characters such as ESC dropped, whitespace collapsed, at most 64 characters) and
again when `devices list` prints them.

**Monitoring tokens (R7).** Health checks and `deploy.sh --status` use a read-only
monitoring token (`hmon_…`, table `monitor_tokens`, sha256 only), not a device: it
belongs to no user and the auth dependency lets it call exactly `GET /health` and
`GET /agent/status` (an allowlist, so a new route is closed to it by default; every other
route answers `403 monitor_scope`). Both answer it with `"credential": "monitor"` and no
user, profile, device, model, jobs, crash or command details.

```sh
uv run hermes-mobile monitor-token create ops-healthcheck --token-file ~/.config/hermes-mobile/healthcheck_token
uv run hermes-mobile monitor-token rotate ops-healthcheck [--create] [--token-file F]
uv run hermes-mobile monitor-token revoke ops-healthcheck
uv run hermes-mobile monitor-token list
uv run hermes-mobile monitor-token check --token-file F   # exit 3: a full-privilege DEVICE token
```

Without `--token-file` the token is printed once on stdout. Migrating an old
`ops-healthcheck` device: docs/ops-runbook.md, "Healthcheck token".

`pair` prints a 10-character code (unambiguous alphabet, case and dashes
ignored). It works **once**, for **10 minutes**. The phone exchanges it:

```sh
curl -X POST https://<box>/pair -H 'content-type: application/json' \
     -d '{"code":"ABCDE-FGHJK","device_name":"pixel"}'
# → {"token":"<device token>","device_id":1,"user":"alice"}
```

Only `sha256(token)` is stored. Revocation takes effect on the next request.
`/pair` bodies are capped at 4 KiB (`413 too_large`). Failed attempts (wrong or expired
code, malformed body) are counted per client address: ten within 15 minutes give that
address `429 rate_limited` with `Retry-After` until the oldest one ages out (a sliding
window, so it always recovers). A coarse global window (100 failures / 15 minutes) caps
many-address floods the same way. Error codes the app relies on are unchanged
(`401 invalid_code`, `429 rate_limited`). A user's profile can't be remapped after creation.

With the shipped user unit the service DB is `~/.local/share/hermes-mobile/hermes-mobile.db`
(A2), the CLI's default, so the commands above already hit it from any directory. Under the system unit, run
the CLI as the service user instead:
`sudo -u hermes-mobile HERMES_MOBILE_DB=/var/lib/hermes-mobile/bridge.db /opt/hermes-mobile/bridge/.venv/bin/hermes-mobile pair --user alice`.

## API

All routes except `POST /pair`, `/internal/*` (internal listener only, see Notifications), the signed `/a/{token}/…` artifact URLs and the
public `/kit/v1/…` design kit need
`Authorization: Bearer <device token>`.
Errors look like `{"error": {"code": ..., "message": ...}}`. Upstream Hermes
errors (e.g. `404 session_not_found`) pass through with their status.

| Method | Path | Upstream |
| --- | --- | --- |
| POST | `/pair` | — |
| GET | `/health` | `GET /health` → `{status: ok\|degraded, api_version, bridge, upstream: {reachable, version, latency_ms}, user, admin, profile, approvals: {bound, reason}, ...}` (`admin`: this device's user may use the admin-only routes; `approvals.bound`: R1, false = Hermes lacks the approval-binding patch and every approval answer is refused, null = capabilities unreadable). With a monitoring token (R7): only `{status, api_version, bridge, upstream, rules, credential: "monitor"}` |
| GET | `/sessions?limit&offset` | `GET /p/{profile}/api/sessions` |
| POST | `/sessions` `{title?}` | `POST /p/{profile}/api/sessions` (only `title` is forwarded; Hermes mints the id) |
| PATCH | `/sessions/{id}` `{title}` | `PATCH /p/{profile}/api/sessions/{id}` (rename; only the trimmed `title` is forwarded, empty/whitespace → `400 invalid_title`; title is never logged) |
| DELETE | `/sessions/{id}` | `DELETE /p/{profile}/api/sessions/{id}` → `{object: "hermes.session.deleted", id, deleted}`; `409 stream_active` while a response is streaming for it. On success the bridge drops what it kept of the chat (uploads, cards, run buffers, its rows) |
| GET | `/sessions/{id}/messages` | `GET /p/{profile}/api/sessions/{id}/messages`; assistant messages that reference an artifact get an added `artifacts: [...]` |
| POST | `/sessions/{id}/messages` `{message}` | `session`: `POST /p/{profile}/api/sessions/{id}/chat/stream` (SSE), with the artifact/card instructions as `system_message`. `runs`: `POST /p/{profile}/v1/runs` + `GET .../v1/runs/{run_id}/events`, translated (see Chat path) |
| POST | `/sessions/{id}/cancel` | `session`: closes the upstream stream. `runs`: `POST /p/{profile}/v1/runs/{run_id}/stop` (see Cancellation) |
| POST | `/sessions/{id}/steer` `{text}` | `runs` only: `POST /p/{profile}/v1/runs/{run_id}/steer` `{text}` (host patch `hermes-0.19.0-steer`) → `{steered: true, session_id, run_id}`. See Steering |
| GET | `/sessions/{id}/runs/{run_id}/events?after=<seq>` | — resume: replay from the bridge's buffer, then tail live (see Resuming a stream) |
| POST | `/sessions/{id}/runs/{run_id}/approval` `{choice: once\|deny, approval_id}` | `runs` only. R2: `once`/`deny` only, for every user (`session`/`always` → `400 invalid_approval_choice`; permanent rules go through `PUT /approval-rules`). R1: `approval_id` (from the card's button or the GET below; missing/malformed → `400 invalid_approval_id`) must be one this run's `approval.request` carried and still pending, else `409 approval_stale` (answered, expired, unknown, other run), and Hermes must advertise `features.run_approval_binding` (host patch `hermes-0.19.0-approval-binding`), else `409 approval_binding_unavailable`. Forwarded as `POST /p/{profile}/v1/runs/{run_id}/approval {choice, approval_id}`; Hermes resolves exactly that approval or answers 409, which the bridge returns as `409 approval_stale`. `404 run_not_available` for another user's or session's run; `409 approval_not_supported` for a `session`-path run |
| GET | `/sessions/{id}/runs/{run_id}/approval` | R4: `{object: list, run_id, bound, data: [{approval_id, command, command_complete, description, expires_at, trigger}]}` (`trigger`: RD-B3, see Redesign routes), the run's pending approvals oldest first, from bridge state (Hermes-redacted text; never logged). Empty once answered, expired, the run ended, or after a bridge restart; empty with `bound: false` without the binding patch. Same 404 scoping as POST. The Inbox shows this command and enables Approve only for its notification's `approval_id` |
| GET | `/skills` | `GET /p/{profile}/v1/skills` → `{object: list, data: [{name, description, category}]}` (nothing else passes through) |
| GET | `/models` | `GET /p/{profile}/v1/models` → `{data: [{id, root, default, provider, price, price_status, price_note}], selectable: {available, reason}, pricing: {...}}` — same order as Hermes (its cost order); see Model prices |
| GET / POST | `/sessions/{id}/model` `{model: str\|null}` | bridge DB only (per user + profile + session). `400 unknown_model` if not in `/models`; `null` clears. Sent as `model` on `/v1/runs` |
| GET | `/sessions/{id}/usage` | `GET /p/{profile}/api/sessions/{id}` counters + `last_run: {run_id, status, usage}` from the run registry |
| POST | `/sessions/{id}/undo` | S1 `POST .../rewind` to the last user message |
| POST | `/sessions/{id}/retry` | S1 rewind of the last exchange, then that user message as a new turn (streams like `/messages`) |
| POST | `/sessions/{id}/compress` `{focus_topic?, keep_last?, preview?}` | S1 `POST .../compress`; on rotation returns the new `session_id` and the old id is refused from then on |
| POST | `/sessions/{id}/fork` `{title?}` | `POST .../fork` (F1.1) → `201 {session}` |
| POST | `/sessions/{id}/branch` `{message_id, title?}` | fork, then S1 rewind **of the fork** to `message_id` → `201 {session, branched_from, rewind}` |
| GET | `/artifacts/{id}` | — `{id, name, kind: file\|dir, size, modified_at, url: "/a/{token}/", url_expires_at}`; `404 artifact_not_found` |
| GET | `/kit/v1/{hermes.css,hermes.js,template.html}` | — the shared artifact design kit; public, fixed allowlist |
| POST | `/devices/push-token` `{token, platform: unifiedpush\|fcm\|apns, device_name}` | — register or rotate this device's push token (for `unifiedpush`, `token` is the endpoint URL from the distributor) → `{registered, platform, rotated}`; `400 invalid_push_endpoint` if the endpoint isn't on `HERMES_MOBILE_PUSH_ORIGINS` |
| DELETE | `/devices/push-token` | — remove the **calling** device's stored push token/endpoint (unregister, unpair). Always `204`, also when nothing was stored; never touches other devices or users |
| DELETE | `/devices/me` | — unpair: the **calling** device revokes itself (token and push endpoint gone at once) → `200 {revoked: true, device_id}` |
| GET | `/notifications?kind&since&limit` | — the Inbox, newest first, this user only (see Notifications); `unread` (RD-B5) = this user's notifications neither read nor dismissed, capped at 999 |
| GET | `/notifications/{event_id}` | — full content, fetched after a push ping; `404 notification_not_found` |
| POST | `/notifications/{event_id}/read`, `/dismiss` | — idempotent, returns the notification |
| POST | `/internal/notify` `{user, kind, title, body, data}` | — **internal listener only** (404 on the main one), no device token (`HERMES_MOBILE_INTERNAL_TOKEN` if set); for cron jobs and skills → `201 {event_id}` |
| GET | `/a/{token}/{path}` | — serves the artifact (signed URL, no header); `403 artifact_url_invalid` if expired, tampered or the device was revoked |

### API version

`/health` reports `api_version` (an integer, currently `1`): the major version
of this phone-facing contract, `API_VERSION` in `app.py`. Bump it only for a
change an already-installed app can't handle, such as a removed or renamed
field, route, or event name. Additive changes keep it. The app compares it with
its `SUPPORTED_API_MAJOR`: a higher value shows "App update needed" and holds
sends in the outbox; a missing value is treated as compatible.

### Streaming

`POST /sessions/{id}/messages` starts a turn and streams it event by event,
without waiting for the whole turn. Event names are Hermes's own (`run.started`,
`message.started`, `assistant.delta`, `tool.progress`, `tool.started`,
`tool.completed`, `tool.failed`, `assistant.completed`, `run.completed`,
`error`, `done`). Payloads are passed through unchanged, except that assistant
text has card fences and artifact `MEDIA:` lines removed (Cards). The bridge
adds `id: <seq>` to each event so a client can resume from `Last-Event-ID`.

The turn is owned by a background task in the bridge, not by the HTTP request
(`runs.py`). The task reads Hermes's stream and appends each event, as the
exact bytes the phone is sent, to the run's buffer. The POST response is just
the first reader of that buffer, and a resume (below) is another.

Each reader writes a `: keepalive` comment whenever it has sent nothing for
10 s (`KEEPALIVE_S` in `app.py`), e.g. while the agent is in a long tool call and
Hermes is silent. Without it the idle socket can be reaped over Tailscale when
the phone dims or locks. Comments carry no event or `id`, so `seq` and
`Last-Event-ID` are unaffected. Hermes's own keepalive comments are not relayed.

### Resuming a stream

`GET /sessions/{id}/runs/{run_id}/events?after=<seq>` replays the run's events with
seq > `after`, byte for byte as the live stream sent them (same `id: <seq>`
lines), then tails the run live until it ends. Once the run has finished, it
replays and closes. `after` defaults to 0, and `Last-Event-ID` is accepted
instead; the query param wins if both are sent. Resuming is a reader only: it
never starts a turn, and closing it never cancels the run. This is how the app
picks a turn back up after the phone locked or lost signal.

- Bridge events without an id (`card`, `artifact.created`, `bridge.cancelled`,
  `error`) are re-sent to a client resuming from the seq just before them
  (at-least-once). Clients dedupe cards by `card.id`.
- Buffers are in memory (`runs.py`): up to 10 000 events or 8 MB per run
  (configurable, see Environment). A finished run's buffer is kept for 30
  minutes (`HERMES_MOBILE_RUN_RETAIN_S`), and only the newest 16 are kept.
  The TTL applies to the buffer, never to the run. Closing, expiring or deleting
  a chat evicts its runs' buffers at once, for every user (R6): resume is then a 404.
- `404 run_not_available`: an unknown run, one whose buffer was pruned, or
  someone else's run (deliberately indistinguishable). This is the normal
  cold-start case after a long absence. The run finished and its reply is in
  Hermes history, so the app refetches `/sessions/{id}/messages`.
- `409 run_events_trimmed` (with `oldest_resumable_after`): events after `after`
  were dropped by the cap. The app refetches history instead of missing deltas.
- A bridge restart clears all buffers (resume is then a 404), and ends any run
  still in flight.

M0 deliberately does **not** translate to the PRD's `message.delta` envelope:
AGENTS.md requires preserving Hermes event names, and the native shapes
already carry `session_id`, `run_id`, `seq`, and `ts`.

Bridge-originated events: `bridge.cancelled` (after `/cancel`), `error`
with `{"message": "upstream stream failed"}` if the upstream connection breaks,
and `artifact.created` `{session_id, run_id, message_id, artifact: {id, name,
kind, size, modified_at}}` right after an `assistant.completed` that references
an artifact (one event per artifact, no `id:` line).
Only one live run per (user, session) at a time, attached or not; a second POST
gets `409 stream_active` until that run is terminal.

### Artifacts (A1, A3)

**Layout.** Each user has `<HERMES_MOBILE_ARTIFACTS_DIR>/<profile>/`. An
artifact is one top-level entry there: a file `report.html`, or a directory
`report/` with an `index.html` plus relative assets. Its id is that entry name.
Hermes writes; the bridge only reads (the user unit has `ProtectHome=read-only`).

**How Hermes learns about it, with no Hermes config change.** Every phone turn
sends a `system_message` (Hermes appends it to the system prompt for that turn
only; it is not stored) telling the agent to write self-contained HTML into the
user's own directory and reference it with `MEDIA:<absolute path>`. `MEDIA:` is
Hermes's own file-delivery tag (`gateway/platforms/base.py`; `.html` is an allowed
extension). The API server inlines only image `MEDIA:` tags, so an `.html` tag
reaches the bridge as plain text in `assistant.completed` and in history.

**Discovery.** The bridge scans assistant text for `MEDIA:` paths, resolves
them (symlinks included), and keeps only those inside the *caller's* profile
directory that exist and have an HTML entry. Anything else — another profile's
dir, `..`, `/etc/...`, a missing file — is ignored. Found artifacts become
`artifact.created` events on the stream and an `artifacts` field in history.
Message content is never rewritten.

**Viewing.** A WebView can't attach `Authorization` to the CSS, JS and images a
page loads, so the app calls `GET /artifacts/{id}` (device auth) and gets a
signed URL `/a/{token}/`. The token is an HMAC over (device id, artifact id,
expiry), valid `artifact_url_ttl_s` (1 h), keyed by a random per-process secret:
a bridge restart invalidates open links and the app just asks again. Every
request re-checks that the device is still paired and resolves against *that
device's* profile, so a token can never reach another user's files. Inside a
directory artifact only allowlisted file types are served (html, css, js, json,
svg, png, jpg, gif, webp, woff/woff2, txt, csv); dotfiles, `..`, and symlinks
that leave the artifact are 404.

**Lockdown (A3).** Every artifact page and file under `/a/{token}/` carries:

```
Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline';
  style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:;
  media-src 'self' data: blob:; connect-src 'self'; frame-src 'none'; worker-src 'none';
  object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff    Referrer-Policy: no-referrer
Cross-Origin-Resource-Policy: same-origin    Cache-Control: private, no-store
```

Cards (`/c/{token}/`), the kit files and the state route's own JSON answers use the
same policy with `connect-src 'none'` instead; uploads (`/u/`) get
`default-src 'none'; sandbox`.

Pages can run their own inline or bundled code and load sub-resources from the
bridge's own origin only. They **can** make network requests (`fetch`, XHR,
WebSocket, EventSource) to that same origin (`connect-src 'self'`): that is how
the kit saves and reads artifact state at `/a/{token}/state`. Those requests carry
no device token (the WebView adds no `Authorization` header), so every
device-authenticated route answers them 401; what they can reach is what a URL alone
authorizes: the page's own signed `/a/{token}/` paths (its files and state), any other
signed `/a/`, `/c/` or `/u/` URL the page was given, the unauthenticated `/kit/` files
and `POST /pair` (rate limited). They can't reach any other origin, load anything
from outside, post forms, or frame. CSP can't stop top-level navigation
(`location = ...`, link taps): the app's WebView must block every navigation
off `/a/{token}/` and expose no JS bridge (no `onMessage`, no injected JS).

**Design kit.** `bridge/src/hermes_mobile_bridge/kit/` holds what Claude's
artifact design guidance gives Claude, for Hermes: a stylesheet, a small helper
script, and a starter template.

- `hermes.css`: the app's colours (`app/src/components/theme.ts`) as `--h-*`
  variables, light and dark via `prefers-color-scheme`, safe-area padding, and
  mobile-first components: `.h-page`, `.h-header`, `.h-card`, `.h-grid.h-2/3/4`
  (reflow to one column), `.h-stat` + `.h-delta.h-up/down`, `.h-badge`,
  `.h-callout`, `.h-table-wrap` + `.h-table` (the only thing that scrolls
  sideways), `.h-kv`, `.h-list`, `.h-progress`, `.h-chart` + `.h-legend`,
  `details.h-card`, `.h-tabs`.
- `hermes.js` (optional, no dependencies): SVG bar/line/spark charts from a
  `data-chart` JSON attribute, sortable `<th data-sort>` columns, and tabs.
  Built with DOM APIs only (no `innerHTML`).
- `template.html`: a starter page using every component, with the rules in a
  comment at the top.

The kit is served **unauthenticated** at `/kit/v1/<name>` (fixed allowlist, no
user data): artifacts link it root-relative, it's the same origin as
`/a/{token}/` so the CSP's `'self'` allows it, and a WebView can't add a
header to those sub-resource requests anyway. The per-turn system message tells
the agent to read the template from its path on disk (Hermes runs as the same
user) and keep the two kit links. It also confines the agent's own preview
and test work (it likes to render-check an artifact) to
`<HERMES_MOBILE_ARTIFACTS_DIR>/.preview/<profile>/<slug>/` (mode 0700: the bridge creates it
when it can, the agent is told `mkdir -p -m 700`; never a shared, predictable `/tmp` path),
served on 127.0.0.1 only, and treats the
kit folder, this checkout and the artifacts dir as read-only apart from the
artifact itself. An earlier run had left a `webroot/` of symlinks in the repo. Bump the `v1` path for breaking class or
markup changes, so old artifacts keep rendering.

Checked in headless Chromium at 390×844 (light and dark): the template renders
as an artifact through a signed URL; under the CSP the kit loads, while a CDN
script, `fetch` to an outside origin, and a remote image are all blocked (a
same-origin `fetch` is allowed, see Lockdown).

**Logging.** Artifact names can describe their content, so logs carry a
10-char hash (`artifact=3f2a…`), and the access log prints `/artifacts/<id>`
and `/a/<token>/...` instead of real paths.

**Card height.** A card page (`/c/<token>/`) reports its height as
`document.title = "h:<px>"`, measured from `<body>` (see `cards/render.py`
`HEIGHT_JS`). react-native-webview 14 has no title-change event. It sends
navigation state only when a load starts or finishes. So after load, the page
also mirrors each new height into the fragment (`location.replace('#h:<px>')`),
which delivers navigation state with the current title. To check it in a browser,
open `/kit/v1/fixture-grow.html` (it grows 600 ms after load, with no resize event).

**System unit.** It has `ProtectHome=yes`, so point `HERMES_MOBILE_ARTIFACTS_DIR`
outside `/home` (somewhere Hermes can write) and add it as `ReadOnlyPaths=`.

### Chat path: `session` or `runs` (HERMES_CHAT_PATH)

Both paths share everything after the upstream call: the run task, the buffer,
resume, detach, cards/MEDIA and the `run_finished` notification. Only the
upstream adapter differs, so rollout and rollback are an env change.

`runs` (D1) uses Hermes `/v1/runs`, which has an approval gate. Its events have
no `event:` line, no seq, no message id, and no run.started / message.started /
tool.failed, so `runs_path.py` translates them to the session contract the apps
already speak:

| `/v1/runs` event | What the phone gets |
| --- | --- |
| (start) | `run.started`, `message.started {message: {id: msg_…}}` (synthesized) |
| `message.delta` | `assistant.delta {message_id, delta}` |
| `tool.started` / `tool.completed` | same names, `tool` -> `tool_name`; `error: true` -> `tool.failed` |
| `approval.request` | `approval.request {message_id, approval_id, command, description, pattern_key, choices, ...}`, plus a bridge-authored `approval` card whose buttons carry `approval_id` (no buttons when Hermes sent no id) |
| `approval.responded` | `approval.responded {message_id, choice, approval_id?}` |
| `run.completed` | `assistant.completed {message_id, content: output}`, `run.completed {messages, usage}`, `done` |
| `run.failed` | `error {message}`, `done` |
| `run.cancelled` | `bridge.cancelled` (no id, as on the session path) |
| `reasoning.available`, anything else | dropped |

- Every forwarded event gets a bridge-minted seq: monotonic and contiguous
  from 1 per run, in the payload and as `id: <seq>`. Bridge events (`card`,
  `artifact.created`, `bridge.cancelled`) carry none, as before.
- `/v1/runs` doesn't load the session's history, so the bridge passes
  `conversation_history`: the session's user and assistant messages,
  role/content only. Tool-call detail between turns is lost (the accepted cost
  of D1). `session_id` makes Hermes persist the turn into that session
  (verified live).
- The ephemeral artifact/card prompt goes in `instructions`.
- The run id the phone sees is Hermes's `run_…`, known before the first event.
- Hermes allows one events subscriber per run and keeps no backlog for a
  second one, so the bridge holds that connection for the whole run. If it
  drops anyway, the bridge polls `GET /v1/runs/{id}` and finishes the turn from
  its final `output` (the deltas in between are lost).
- **Approvals.** The card has buttons for `once`, `session` and `deny`, never
  `always`. Card pages only render buttons the app declared, so 1.2.x / 1.3.0
  get the card as text with no dead buttons; answering from the phone needs an
  app with the `approve` action (Wave 2). Hermes denies an unanswered approval
  after `approvals.timeout`.
- **Smart approval (D6: kept).** With `approvals.mode=smart`, an auxiliary LLM
  judges each flagged command, and only an ESCALATE or a DENY becomes an
  `approval.request`. The judge is nondeterministic. Measured on 27 Nov: `curl
  -s http://127.0.0.1:9/x | sh` and `rm -rf <scratch dir>` were auto-approved
  (both ran); a base64-obfuscated form of the same curl was escalated in 4 of 6
  runs (once as a smart DENY the owner could override) and auto-approved in 2.

### Slash commands (S2) and fork (F1.1)

`/health` → `commands` has one entry for each of `new, retry, undo, compress, model,
skills, usage, fork, branch`: `{available: bool, reason: str|null}`. The app greys out
anything false and shows the reason. A route for an unavailable command returns
`501 command_unavailable` with the same reason, and never reaches Hermes. The bridge
never imitates a command the box can't do. Decided in `commands.py` from:

- Hermes `GET /v1/capabilities` → `features`: read at startup, again on every
  `/health`, and by the command routes when the cache is more than 60 s old. If it
  can't be read (and the cache is stale), every command reports unavailable.
- `session_rewind` / `session_compress`: added by the S1 local patch
  (`patches/hermes-0.19.0-session-rewind-compress.patch`). They gate undo, retry and
  compress. **Fork and branch need `session_rewind` too.** Stock 0.19.0 fork doesn't
  write `_branched_from`, so the *source* chat then shows the fork's transcript
  (F1.0/D3b). S1 fixes that in the same patch, without a separate flag.
- `model`: needs `HERMES_CHAT_PATH=runs` (the session stream has no per-turn model)
  and at least 2 entries in `GET /v1/models` (`model_routes`, O1).

### Model prices (`GET /models`, MP)

Additive: `id`, `root`, `default`, `selectable` and the item order are exactly as
before (Hermes's `/v1/models` order, never re-sorted). Each item also carries:

- `provider`: the route's `provider` from Hermes `config.yaml`
  `platforms.api_server.extra.model_routes.<alias>`; for the primary (`default: true`)
  the config `model.provider`. `null` if the config has no entry (or is unreadable).
- `price`: `null`, or `{currency: "USD", unit: "per_million_tokens", input, output,
  cache_read, cache_write, request}`. All values are exact decimal strings
  (`Decimal(per-token) × 1e6`, normalized: `"5"`, `"0.075"`, `"25"`, `"0"`);
  `cache_*` are `null` when not listed; `request` is USD **per request**, not per token.
- `price_status`: `"known"` | `"unknown"`; `price_note`: why it is unknown
  (e.g. `No price data for provider ollama-cloud`), `null` when known.

Top level: `pricing: {basis: "openrouter_models_api", label, fetched_at, known, unknown}`.

**Basis.** The only price source is Hermes's own cached copy of OpenRouter's
models API, `<HERMES_HOME>/cache/openrouter_model_metadata.json` (Hermes refreshes
it; its mtime is `fetched_at`, ISO-8601 UTC). These are OpenRouter **list** prices,
not what a given call was billed. A price is `known` only when the provider is
`openrouter` **and** the route's `model` (looked up by model, never by alias) is in
the catalogue with non-negative numeric `prompt` and `completion`. Zero is a known
price. Negative (OpenRouter's "variable", e.g. `openrouter/auto`), missing, or any
other provider (no source for `ollama-cloud`) → `unknown`; nothing is estimated.
A missing or corrupt catalogue makes every price unknown with a note and
`fetched_at: null` — still `200`. Config and catalogue are read-only, parsed once per
(mtime, size) and never logged. The config read is the profile's (`HERMES_HOME` for
`default`, `HERMES_HOME/profiles/<p>/config.yaml` otherwise); the catalogue is the one
`HERMES_MOBILE_OPENROUTER_CATALOGUE` / `HERMES_HOME` file for every profile.
`POST /sessions/{id}/model` is unchanged: only ids in Hermes `/v1/models` are accepted.

Rules every command route follows: device token required; profile-scoped through
`/p/{profile}/`, so another profile's session is Hermes's `404`; `409 stream_active`
while a run (attached or detached) **or another command** is in flight on that session
(sends are refused during a command too). Transcript text is never logged, only
`command <name> session=… status=…`.

- **undo / retry**: find the last `role=user` row in `GET .../messages`, then rewind to
  it (soft delete, rows kept with `active=0`). Retry then starts a normal turn with that
  text, through the same code as `POST /messages` (`start_turn`). If the turn can't
  start after the rewind, the error carries `rewound: true` and `message_text`. With
  nothing to rewind: `409 nothing_to_undo` / `nothing_to_retry`.
- **compress**: upstream timeout 600 s (it runs a summarisation call). If the response's
  `session_id` differs from the one asked for (rotation, `compression.in_place: false`),
  the bridge records `old → new` in `session_rotations`, copies the `/model` choice,
  and from then on refuses every write to the old id (`/messages`, the commands,
  `/model`) with `409 session_rotated {session_id: <newest>}`. Chains are followed.
  Hermes would otherwise append to the ended parent (S1 finding). Reads
  (`GET .../messages`) still work, because Hermes resolves them forward. **Not
  covered:** a rotation from *auto*-compression in the middle of a run, which the
  bridge never sees as a response.
- **branch**: `message_id` must be a user message of the source (`400
  invalid_branch_target`, `404 message_not_found`). Fork copies the active rows in order
  with **new ids**, so the bridge maps the target by position and checks the role and
  content match. Then it rewinds the fork to it. The fork holds everything before that
  message, and the source isn't touched. If any step after the fork fails, the fork is
  deleted (`502 branch_failed`). Like any fork, the source ends up with
  `end_reason=branched` and stays usable.

### Cancellation (verified in Hermes source)

The `run_id` in `/api/sessions/{id}/chat/stream` is **not** registered in
Hermes's `_active_run_agents`, so `POST /v1/runs/{run_id}/stop` returns 404
for it. The only cancel signal the bridge can send is closing its upstream
connection, which it does in both cases below.

**Caveat: on stock Hermes 0.19.0 this does not stop the agent.** When the
client goes away, the handler notices on its next write (a delta, or the 30 s
keepalive) and calls `task.cancel()`. That only cancels the asyncio future
wrapping `run_in_executor`. The `agent.run_conversation()` thread keeps going:
LLM calls, tool calls, and new session messages continue until the turn ends.
The handler never gets an agent reference, so it never calls `agent.interrupt()`.
Stopping the run needs a Hermes-side patch, which this repo carries:
`patches/hermes-0.19.0-cancel-on-disconnect.patch` passes `agent_ref`,
shields the run, and on cancel calls `agent.interrupt()` and waits for the
thread to exit. Apply it with `patches/apply-hermes-cancel-on-disconnect.sh`
(idempotent; `--check` only reports). Re-run it after every `hermes update`,
then restart the gateway, since the running process keeps the old code.
Root cause, repro and measurements: `docs/upstream-cancel-on-disconnect.md`
(drafted as an upstream issue).

What the bridge does:

- **A run is never cancelled because a client disconnected; that matches the
  Telegram gateway, where replies are delivered whether or not the client was
  listening.** When the phone's socket closes, only that reader stops. The run
  becomes *detached*, keeps going to completion, and stays resumable (above).
  The bridge has no time limit of its own on a run. Runaway protection is
  Hermes's agent timeout, plus explicit cancel.
- On `HERMES_CHAT_PATH=runs`, cancel calls `POST /v1/runs/{id}/stop`: Hermes
  interrupts the agent and sends `run.cancelled`, which ends the run. If stop
  fails, or no `run.cancelled` arrives within 15 s, the bridge closes the
  stream as on the session path. A bridge shutdown closes the events stream
  but doesn't stop the run: Hermes finishes it into history.
- Cancellation is explicit only. `POST /sessions/{id}/cancel` works whether
  the run is attached or detached. It closes the upstream response, ends the
  run with `bridge.cancelled` (seen by every reader, and replayed on resume),
  and returns `{cancelled, pending, session_id, run_id}`. `pending: true` means
  the turn was still starting (Send safety, below): the Stop is recorded and
  applied as soon as Hermes names the run, or the turn is never sent at all.
- Bridge shutdown also ends in-flight runs, since the process can't keep them.

### Steering (STEER)

`POST /sessions/{id}/steer {"text": "..."}` adds guidance to the session's live run
without stopping it. Hermes (host patch `hermes-0.19.0-steer`) injects the text into the
running agent's next tool result: it is **not** a user message in history, starts no run,
and puts nothing on the relay (the stream, its `seq` and the replay buffer are unchanged).

- The run is the one Stop would act on (`state.streams`, else the pending start in
  `state.starting`); there is no second lookup.
- `400 empty_steer_text` (missing/blank `text`); `413 steer_too_long` (over 8192 UTF-8
  bytes); `429 too_many_steers` (32 steers already accepted for this run); `409 no_active_run` (nothing in flight,
  or Hermes answered `404 run_not_found` because the run just ended); `409 run_not_started`
  (accepted but Hermes hasn't returned a run id yet; the app queues the text as a message);
  Hermes `409` passes through with its code (e.g. `run_not_steerable`); Hermes `5xx` or
  unreachable → `502 upstream_error`.
- Availability: `/health` → `commands.steer` is available only when `GET /v1/capabilities`
  has `features.run_steer` **and** `HERMES_CHAT_PATH=runs`. Otherwise the route is
  `501 command_unavailable` with the reason (`host needs the steer patch
  (hermes-0.19.0-steer)`, or the chat-path one): a session `chat/stream` run id is not in
  Hermes's `_active_run_agents` (see Cancellation), so it can't be steered by id.
- Logged: `steer session=… run=… status=…` and refusals by reason. Never the text
  (`tests/test_steer.py` greps caplog for it).
- Steer takes `{text}` only — no `reply_to` (RX-FWD). A steer has no per-turn system
  message, and the [Reply context] block must never enter the user's text, so the app
  never steers a reply-to send: while a turn runs (or anything is queued) it queues it,
  with its `reply_to`, and sends it as a normal `POST /sessions/{id}/messages` turn when
  the run ends. The `replies` row and reply block then work exactly as for an idle send.

### Send safety: turn ids and turn startup (SEND)

Hermes drives Home Assistant, so a turn that runs twice, or a Stop that does
nothing, is a real-world hazard. Two rules, both covered by
`tests/test_send_safety.py` (the fake Hermes counts the runs it accepted).

**Turn ids (P1-A).** `POST /sessions/{id}/messages` takes an optional body field
`turn_id`: the app's id for one user message, 8-64 of `[A-Za-z0-9_-]`, the SAME
on every attempt to send that message (the app keeps it with the outbox entry).
A malformed one is `400 invalid_turn_id`. Without it nothing changes (older
apps). With it, the bridge keeps a `turns` row per (user, profile, turn_id):
session, state, Hermes run id, bridge run row, sha256 of the message (never the
text) and the history length before the turn. Rows older than 7 days are pruned.

| state | meaning | a repeat of the same turn_id gets |
| --- | --- | --- |
| `starting` | the bridge is opening the turn upstream | waits (up to 30 s) for it, then as below; `503 turn_pending` if still starting |
| `rejected` | Hermes refused it, or the request never left (connection refused) | starts it (safe: Hermes never had it) |
| `running` | the run is live | the run's stream, replayed from seq 0 and tailed (`X-Bridge-Turn: attached`) |
| `completed` / `failed` / `cancelled` | the run ended | its buffered stream while the bridge still has it; after that `200 {state:"completed"}`, `409 turn_failed`, `409 turn_cancelled` |
| `accepted` | the reply was lost but the turn showed up in the session history | `202 {turn_id, session_id, state:"accepted", run_id:null}`: history will have the reply |
| `uncertain` | the request may have reached Hermes and nothing says whether it did | `409 turn_uncertain` (re-checked against history each time); never started again |

A turn_id used on another chat is `409 turn_conflict`. A lost reply means any
error after the request may have been written (read error/timeout, protocol
error, a 5xx other than 503, a 2xx without a run id); connect errors and pool
timeouts mean it never left. On a lost reply the bridge looks for the turn
before answering: Hermes 0.19.0 has no way to list runs or find one by session
(`api_server.py`: only `GET /v1/runs/{run_id}`, and the id is a server-side
uuid), so the only check is the session's messages, looked at 3 times, 1 s
apart, for a new user row with the same hash. Hermes persists a turn after each
agent step, so not finding it is not proof it wasn't taken: that is `uncertain`,
and the app shows "May not have sent, check before resending" with a manual
Resend (a new turn_id) and never re-sends it by itself.

**Startup reservation (P1-B).** `start_turn` reserves the session in
`BridgeState.starting` synchronously, before its first await (temporary-chat
checks, the api-call count, history, `POST /v1/runs`). From then until the run
is registered, a second send (any turn) is `409 stream_active` at once, and
delete, commands and the temporary sweep treat the session as busy. A Stop in
that window returns `200 {cancelled: true, pending: true, run_id: null}` and is
recorded on the reservation: if the turn hasn't left yet it is never sent (the
send's stream is a single `bridge.cancelled`); otherwise the bridge applies it
(`POST /v1/runs/{id}/stop`, or closing the session stream) the moment the run
exists, and the turn ends `cancelled`. The reservation is released in a
`finally`, on every path including exceptions.

Logs: `turn starting|attached|repeat|lost_reply|reconciled|cancelled_before_send|cancel_applied`
and `cancel pending`, with session, state and run id only.
- Run states: `running` -> `completed | failed | cancelled`. Attached or
  detached is a separate attachment state, logged as
  `run detached session=… run=… events=<last seq> buffered_bytes=…` and
  `run reattached session=… run=… events=… after=… detached_ms=…`.
- A run that reaches `completed` or `failed` while detached creates one
  `run_finished` notification (see Notifications). A cancel doesn't, and
  neither does a run that ends while a reader is attached.

### Reactions and reply-to-message (RX)

Spec: `docs/plans/2026-12-07-reactions-and-reply.md`. Both bind something the
user did to one earlier Hermes message (an integer id from
`GET /sessions/{id}/messages`; a bool is refused) and both reach the agent only
through the per-turn `system_message` (`instructions` on the runs path), never
the user's message text, so history after reload is exactly what was typed.
`/health` advertises `commands.reactions` and `commands.reply` as
`{available: true, reason: null}` whenever Hermes's caps are known (like every
command, nothing is claimed while Hermes is unreachable).

| Method | Path | Body / response |
| --- | --- | --- |
| POST | `/sessions/{id}/reactions` | `{"message_id": 1234, "reaction": "up"}` -> `{message_id, reaction, state: "set"\|"cleared"}`. `400 bad_message_id` / `bad_reaction`, `404 unknown_session` (unknown or another profile's) |
| GET | `/sessions/{id}/reactions` | `{"reactions": {"1234": "up"}}`: the caller's current state |
| GET | `/sessions/{id}/replies` | `{"items": [{"message_id": 1300, "reply_to_id": 1234}]}`: resolved rows only |

`reaction` is one of `up down yes no too_long`. One per message per user:
the same one again clears it, another replaces it. **A reaction is never an
approval**: no reaction route starts a turn or touches
`/v1/runs/{id}/approval` (`tests/test_rx_runs.py` holds an approval pending
through every reaction). `up`/`down` are silent; `yes`/`no`/`too_long` are
sent by the app as a real turn with `reply_to`, so the turn is their record
and they never appear in the digest.

**Digest.** On the next turn the caller's unreported `up`/`down` rows in that
chat become a `[Phone reactions]` block (newest 12, oldest first, one line each
with a 40-char snippet of the message from Hermes history, or `(no text)`, between
nonce-fenced `<<<BEGIN/END UNTRUSTED MESSAGE EXCERPTS …>>>` markers as in F4). A row
whose `message_id` is not in that session's history is dropped. At most 500 reaction
rows are kept per user and chat (the oldest are evicted); `message_id` must be
0..2^53-1.
They get `reported_at` only once Hermes accepted the turn (chat/stream opened,
or `/v1/runs` gave a run id), so a refused or unreachable turn loses nothing;
rows beyond the 12 are marked with them and never reported later. A replaced
reaction is new feedback and is reported again.

**Reply.** `POST /sessions/{id}/messages` takes optional
`reply_to: {message_id: int, snippet?: str}` (`400 bad_message_id` /
`invalid_request`). The device's `snippet` is display-only and never reaches the
prompt (DR-1): the bridge quotes the target's own text from Hermes history (control
characters out, whitespace collapsed, 240 chars max with `…`) in a `[Reply context]`
block after the digest (order: artifacts, cards, reactions, reply), naming its role,
between nonce-fenced `<<<BEGIN/END UNTRUSTED QUOTED MESSAGE …>>>` markers. If the id is
not in this session's history, no reply block is sent. A `replies` row is
written at send time keyed by `turn_id` (or a bridge-made key when the app sent
none); when the run ends the bridge finds the user row Hermes stored for the
turn (same sha256, id above the target) and records its id. Not found leaves
it NULL and the app shows no quote line; it never fails the turn.

**Never blocks a turn.** Any read or write of these tables that fails is logged
with `kind=` and the turn starts anyway. Both tables are annotations keyed by
Hermes ids (no message text), added by `CREATE TABLE IF NOT EXISTS`, and
dropped with the session when it is purged.

Logs: `reaction session=… kind=set|cleared`, `digest session=… entries=N`,
`reply session=… bound=yes|no`, and `digest read_failed|mark_failed`,
`reply write_failed|bind_failed` with `kind=` only. Never message text or the
snippet (`tests/test_stream.py`, `tests/test_rx.py`).

## Notifications (M3)

The spine for the Inbox, Agent, Scheduled and Android-channel screens.
Code: `notify.py`, tables `notifications` and `push_tokens` in `db.py`, tests
`tests/test_notify.py`.

### The payload rule

**A push carries `event_id` and `kind`, and nothing else.** No title, no body,
no session, run or artifact id, no tool name. The content stays in the bridge's
`notifications` table. The app wakes on the ping, fetches
`GET /notifications/{event_id}` over Tailscale with its device token, and only
then shows anything. The push server (ntfy; formerly Google/Apple) sees only an
opaque random ID and one of five kind words.

This holds by construction, not by filtering. The only interface a sender gets
is `PushSender.send(event_id, kind, user)`, where `user` is `{id, name}`, so no
sender is ever handed content. The UnifiedPush body, which is the whole push
message, is built by `up_body(event_id, kind)`. These are the exact wire bytes,
with no whitespace and no extra ntfy headers (no `Title`, `Message` or `Tags`):

```
{"event_id":"<22 chars>","kind":"run_finished"}
```

The (disabled) FCM body is built by
`fcm_message(token, event_id, kind)`:

```json
{"message": {"token": "<fcm token>", "data": {"event_id": "<22 chars>", "kind": "run_finished"},
             "android": {"priority": "high"}}}
```

It is data-only (no `notification` block), so the OS shows nothing on its own.
The `test_privacy_*` tests create every kind with planted content and check the
arguments each sender is handed, every nested field of them, the exact HTTP body,
URL and headers `FcmSender` puts on the wire, and the log output. None of the
planted content, nor any fragment of it, may appear in any of them.

`event_id` is `secrets.token_urlsafe(16)` (128 random bits), not the row id. It
doesn't reveal how many events exist, and it can't be guessed from a neighbour.
Every lookup is scoped by user in SQL, so another user's id returns
`404 notification_not_found`, exactly like an id that doesn't exist (never 403).

### Store

`notifications`: `event_id` (unique), `user_id`, `profile`, `kind`
(`approval | alert | brief | run_finished | job_failed`), `title` (≤200),
`body` (≤4000), `data` (JSON; only `session_id`, `artifact_id`, `run_id`,
`job_id`, each an id-like string, so free text can't be smuggled in there),
`created_at`, `read_at`, `dismissed_at`, and `dedupe_key` (unique per user).

`push_tokens`: one row per device (`device_id`, `user_id`, `platform`, `token`,
`device_name`, `updated_at`). The token is stored in plaintext because it has to be
sent to the push server. For `unifiedpush` it is the endpoint URL, which is a
capability: anyone who knows the topic can read it. So it is never logged, either
by the bridge or by httpx (a filter on the `httpx` logger drops request lines
to the push origins). Re-registering rotates it in place. If the same
token turns up on another device row (a reinstall, or re-pairing as someone
else), the old row is deleted, so the previous user stops pinging that phone. A
revoked device's token is never used: `revoke_device` (`hermes-mobile devices revoke <id>`) deletes its `push_tokens` row in the same transaction, and at startup the bridge also deletes rows left behind by devices an older bridge revoked. UnifiedPush `404`/`410` (and FCM
`404`/`UNREGISTERED`) drops the token.

### Routes

- `GET /notifications?kind=&since=&limit=` → `{object: "list", data, has_more}`,
  newest first. `since` is epoch seconds (strictly newer than it); `limit`
  defaults to 50, max 200. Dismissed notifications are left out of the list but
  stay fetchable by id, for a late tap on a push.
- `GET /notifications/{event_id}` →
  `{event_id, kind, title, body, data, created_at, read_at, dismissed_at}`.
- `POST /notifications/{event_id}/read` and `/dismiss` set the timestamp once. A
  repeat keeps the first one.
- `POST /internal/notify` `{user: "<name>", kind, title, body?, data?}` →
  `201 {event_id}`. `404 unknown_user`, `400` for a bad kind or data, and for
  `kind: "approval"` (only the relay creates approval requests). It is for cron
  jobs and skills on the box:
  ```sh
  curl -s http://127.0.0.1:8644/internal/notify -H 'content-type: application/json' \
       -d '{"user":"alice","kind":"job_failed","title":"Backup failed","body":"…","data":{"job_id":"j1"}}'
  # with HERMES_MOBILE_INTERNAL_TOKEN set (token read from a 0600 file, kept out of argv):
  curl -s http://127.0.0.1:8644/internal/notify -H 'content-type: application/json' \
       -H @<(printf 'Authorization: Bearer %s\n' "$(cat ~/.config/hermes-mobile/internal_token)") -d '…'
  ```
  **Internal listener only, decided by the listener.** `/internal/*` routes are not on
  the main app at all: they live on `app.state.internal_app`, which `serve --internal-port
  8644` mounts on a `127.0.0.1:8644` socket in the same process (`app.ListenerRouter` picks
  the app from the local socket a connection was accepted on, never from the client
  address or a header). On the main (tailnet or proxied) listener `/internal/*` is a plain
  404, so a local reverse proxy in front of the main listener can't reach them. Inside the
  internal app the old checks stay as defence in depth: peer and local address must be
  loopback, and a request carrying `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or
  `Tailscale-User-Login` is refused (`403 loopback_only`). Optional shared secret:
  `HERMES_MOBILE_INTERNAL_TOKEN` (see Environment); without it any local process on the
  box can notify any user.

### Trigger: runs that finished with nobody watching

In `produce()`'s `finally`, where the run's end state is recorded, a run that was
detached calls `Notifier.run_finished(...)`. That is the only change to the relay.
`completed` gives the title "Hermes finished", `failed` gives "Hermes hit an
error", with `data: {session_id, run_id}`. `cancelled` doesn't notify. It is
deduped on `dedupe_key = "run:<runs.id>"`, so resumes, replays and a repeated
hook call can't make a second notification. The reply itself is in Hermes
history, so the notification text is generic.

### Senders

`Notifier.create()` writes the row synchronously, then schedules
`sender.send(...)` as a task. A failing sender is logged by exception type and
never loses the stored notification. Shutdown waits for pending pushes.

- `LogSender` (default): logs `push not_sent sender=log event=… kind=… user=…`
  and sends nothing.
- `UnifiedPushSender` (D5): chosen when `HERMES_MOBILE_PUSH_ORIGINS` has at
  least one valid origin. For each of the user's `unifiedpush` endpoints (paired,
  not revoked) it sends `POST <endpoint>` with `Content-Type: application/json` and
  the `up_body` bytes above, all endpoints in parallel. ntfy takes a plain POST, and
  the body is the message.
  - **No SSRF.** An endpoint is accepted at `/devices/push-token`, and checked
    again before every send, only if it is https (or http to a loopback/Tailscale
    IP), has no userinfo, fragment, whitespace, backslash or non-ASCII, is at
    most 1000 chars, and its scheme, host and port exactly equal an allowlisted
    origin. The path must be an ntfy UnifiedPush topic, `^/up[A-Za-z0-9]{8,64}$`,
    and the query must be empty or exactly `up=1`. That shape is
    `<ntfy base-url>/up<12 alnum>?up=1`, which is what the app registers (N0
    spike), and it is stored and POSTed verbatim, query included. The path rule
    means an allowlisted origin can't be used to reach ntfy's own `/v1/…` API
    or a non-`up` topic. The sender only ever POSTs: no `GET ?up=1` discovery
    (the production ntfy has `web-root: disable`, so discovery returns 404). `urllib` and `httpx` must agree on where the URL points. Redirects
    are never followed, and `HTTP(S)_PROXY` from the environment is ignored.
  - A hard 5 s wall-clock limit per POST. The response body is never read. A
    timeout or connection error is logged by exception type, and the endpoint
    is kept.
  - Optional `p256dh` and `auth` (base64url RFC 8291 subscriber keys: a
    65-byte uncompressed P-256 point and a 16-byte secret) may come with a
    `unifiedpush` registration. Send both or neither, and only for that platform.
    They are stored in `push_tokens.p256dh`/`auth` (added to old DBs by an
    `ALTER TABLE` at startup), cleared when the endpoint is re-registered without
    them, and never logged. **They are not used yet:** the body is still plaintext
    `{event_id, kind}`. RFC 8291 encryption is a later hardening item (t4
    decision). The UnifiedPush connector falls back to plaintext and logs a
    warning per push.
  - `404`/`410`: the distributor dropped the topic, so the endpoint is deleted
    (`push token_dropped`). Any other non-2xx, including a 3xx, is logged
    (`push rejected … status=…`) and the endpoint is kept.
  - Logs: `push sent|failed|rejected|skipped|token_dropped sender=unifiedpush
    event=… device=… [kind=… status=… reason=…]`. Never the URL.
- `FcmSender`: **disabled by D5** (no Firebase project). The code and its
  mock-transport tests stay. `make_sender` never picks it, so re-enabling it
  is a code change in `make_sender`, not an env flag. It would also need
  `google-auth` (`uv add google-auth requests`).

**UnifiedPush delivery checked against real ntfy 2.37.2 (27 Nov), not the
production instance.** A scratch `ntfy serve` on `127.0.0.1:2588` ran N2's
`server.yml` (8e8b1a7), with only the listen port, base-url and cache/auth paths
changed. The test drove the real app (pair, `/devices/push-token`,
`/internal/notify` for all five kinds) through the real `UnifiedPushSender`.
ntfy answered 200 to each POST. A read-only subscriber on the `up*` topic got
five messages whose `message` (and `/raw` lines) equal `up_body(...)` byte for
byte, with no title, tags or encoding added. Anonymous subscribe was 403
(`everyone:up*:wo`), and the bridge log had no line with the endpoint URL. Not
yet tested: delivery through `tailscale serve` to a phone (N2/N3), and a real
`410` (ntfy sends it only for a topic abandoned for 4 days). `FcmSender` has
only been tested against a mock transport.

## Wave 1 (W1-B): jobs, cron notifications, chat list

All routes need a device token and are profile-scoped like the rest: jobs go to
`/p/<profile>/api/jobs`, so another profile's job is Hermes's own `404`. Hermes's
jobs API answers errors as `{"error": "<text>"}`; the bridge returns its usual
`{"error": {"code", "message"}}` (`invalid_job_id` 400, `invalid_job` 400,
`job_not_found` 404, `jobs_unavailable` 501, `upstream_error`, `upstream_unreachable` 502).

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/jobs` | → `{jobs: [job]}`. Always asks Hermes with `include_disabled=true` (pausing disables a job, and Hermes hides disabled ones). Each job is Hermes's object as-is plus `app_delivery` (`off\|brief\|alert`, this user's, default `off`) and `paused` (bool: `state == "paused"` or `enabled == false`). Times are Hermes's ISO strings |
| POST | `/jobs` `{name, schedule, prompt, skills?, deliver?}` | only those fields are forwarded → `{job}` |
| GET / PATCH / DELETE | `/jobs/{id}` | PATCH forwards `name schedule prompt deliver skills repeat enabled` → `{job}`; DELETE → `{deleted: true, job_id}` and drops every user's `app_delivery` for it |
| POST | `/jobs/{id}/pause` `/resume` `/run` | → `{job}` |
| GET | `/jobs/{id}/runs?limit=` (default 20, max 100) | → `{runs: [{session_id, started_at, ended_at, end_reason, title}]}`, newest first, epoch seconds. Built from cron sessions `cron_<id>_*` (Hermes has no run-history route); pages through up to 1,000 cron sessions. A run's log is `GET /sessions/{session_id}/messages` |
| POST | `/jobs/schedule-preview` `{schedule}` | → `{valid, human, next_runs[5], reason?}` (ISO, `HERMES_MOBILE_TZ`). 5-field cron (croniter semantics: dom OR dow when both set, 0/7 = Sunday) or `every N m\|h\|d`; anything else (one-shots, 6 fields, natural language) is `valid: false` with a reason. Never calls Hermes |
| PUT | `/jobs/{id}/app-delivery` `{mode}` | → `{job_id, mode, app_delivery}`; 404 if the job doesn't exist |
| GET | `/runs?active=1` | the caller's live runs → `{object: "list", data: [{session_id, run_id, started_at, detached, last_seq}]}` |
| PUT / DELETE | `/sessions/{id}/pin`, `/sessions/{id}/archive` | per user, bridge DB → `{session_id, pinned, archived}`. PUT 404s for an unknown (or other-profile) session; DELETE is idempotent |
| GET | `/sessions?filter=all\|pinned\|cron\|archived` | adds `pinned`, `archived`, `display_title` (title, else the first user message cut to 60 chars + `…`, else `New chat`). `all` (default) = not archived, Hermes's paging (a page may be shorter than `limit`); `cron` = Hermes `source=cron`; `pinned` (not archived) / `archived` come from the bridge's flags (up to 100), sorted by `last_active`, paged by the bridge |

**Cron poller** (`cron.py`, every `HERMES_MOBILE_CRON_POLL_S`): per served profile,
GET `/api/jobs?include_disabled=true` and the newest 100 cron sessions. The first
pass ever for a profile records what exists and notifies nothing (no backfill).
After that, each newly *ended* cron session notifies every user who set that job
to `brief`/`alert` (kind = the mode, `data {job_id, session_id}`, body = the
run's last assistant reply, ≤ 280 chars, stored only in the bridge DB). A job
whose `last_status` turns `error` (from anything else) → `job_failed {job_id,
session_id?}` to its opted-in users. Dedupe keys `cron:<session_id>` and
`job_failed:<job>:<last_run_at>`, plus the `cron_seen` / `cron_job_status`
tables. Runs are recorded as seen whether or not anyone opted in, so opting in
later never backfills. The poller only ever GETs from Hermes.

**Approval while detached (relay-path hook, app.py `produce()`):** when
`approval.request` arrives on a run with no reader (`run.detached`), the bridge
stores an `approval` notification `data {session_id, run_id, approval_id
(Hermes's id; `"<run_id>:<index>"` from an unpatched Hermes, which can't be
answered), expires_at}`. R4: it never carries the command; the Inbox reads it
from `GET /sessions/{id}/runs/{run_id}/approval`. `GET /notifications…` adds `expires_at` and
`state`: `pending`, `resolved` (an `approval.responded` came through the relay)
or `expired` (now ≥ `expires_at`; Hermes has denied it, fails closed). Hermes's
event carries no deadline, so `expires_at` = now + `approvals.timeout` from
config.yaml (read-only, per notification). Both hooks are wrapped so a failure
loses only the notification, never the run.

## Wave 2 (W2-B): uploads, context meter, tool scope, message actions

Device token on every route, profile-scoped, and another user's or profile's
upload, session or message is `404` (attachments: `400 bad_attachment`).

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/sessions/{id}/uploads` | multipart, **exactly one part named `file`**, ≤ `HERMES_MOBILE_UPLOAD_MAX_BYTES` (default 50 MB; `413 upload_too_large`; a `Content-Length` past the cap is refused before the body is read). **Any type is accepted (ANYFILE)**; the bytes are sniffed into a kind: `image` (PNG/JPEG/GIF/WebP/HEIC/HEIF by magic, declared `image/*`, octet-stream or empty; stored as the sniffed type), `pdf` (sniffed, declared pdf/octet-stream/empty), `archive` (ZIP magic; mime = the declared docx/xlsx/pptx/odt/ods/odp/epub/apk/jar type, else `application/zip`), `text` (declared `text/*` incl. html/xml/js/css, valid UTF-8 without NULs; declared type stored as metadata), else `file` (`application/octet-stream`). A declared type that disagrees with the bytes is stored as `file` and logs both types. Empty body `400 empty_upload`. 404 for an unknown/other-profile session. → `201 {upload_id, kind (image\|pdf\|archive\|text\|file), size, name, mime, url, url_expires_at}`. `GET /health` → `uploads: {max_bytes, kinds}` |
| GET | `/uploads/{id}` | the same object; `url` = bridge-relative `/u/<token>/<name>` (same HMAC signing and TTL as `/a/`, its own token scope, so an artifact token can't open an upload or vice versa). The app prefixes its base URL |
| GET | `/u/<token>/<name>` | the bytes; no header needed (thumbnails). 403 expired/revoked, 404 gone or wrong name. **Invariant: no upload is ever served with an executable type on the bridge origin.** The served type follows the kind, never the declared mime (stored as metadata only): `image` inline as its sniffed raster `image/*`; `pdf` inline as `application/pdf`; `text` inline as `text/plain; charset=utf-8` (a declared `text/html` is stored as `text/html` but served as plain text, so it cannot execute); `archive` and `file` (incl. SVG) as `application/octet-stream` + `Content-Disposition: attachment; filename="<name>"`. Every response has `CSP: default-src 'none'; sandbox` + `nosniff` |
| DELETE | `/uploads/{id}` | removes the file, its directory and the row → `{deleted: true, upload_id}` |
| POST | `/sessions/{id}/messages` `{message?, attachments?: [upload_id], toolsets?: [name]}` | `attachments` (≤ 10, this user's, **this session's** uploads): one line per file is appended, `Attached: <abs path> (<mime>, <size> B)`, after a blank line, so history shows it and the agent can use its file/vision tools. `message` may be empty/absent with attachments; both empty `400`. Any bad id → `400 bad_attachment`, nothing sent. `toolsets` → see S4 below |
| GET | `/sessions/{id}/context` | `{session_id, used_tokens, context_window, percent, model, reason}`; null when unknown, `reason` says why (below) |
| GET | `/toolsets` | `{object: "list", data: [{name, label, description, enabled}]}` from Hermes `/v1/toolsets` (api_server platform) |
| POST | `/sessions/{id}/edit` `{message_id, text}` | needs `commands.edit` (S1 rewind). Rewinds to that **user** message (it and everything after are soft-deleted), then a new run with `text`; streams like `/messages`. 409 while a run/command is active; a start failure after the rewind carries `rewound: true, message_text` |
| POST | `/sessions/{id}/retry` `{model?}` | S2's retry, plus an optional one-turn model override (an id from `GET /models`; needs `commands.model`, else 501; unknown 400). The session's `/model` choice is not changed |
| POST | `/sessions/{id}/remember` `{message_id}` | a **visible** user turn `Please save this to memory:\n\n<that message's text>`; the agent uses its own memory tool. Streams like `/messages` |
| POST | `/sessions/{id}/save-skill` `{message_id, name?}` | the same, `Please save this as a skill named <name>:\n\n<text>` (or without the name). `name`: letters, digits, space, `. _ -`, ≤ 64 |

**Honest by design.** The bridge never writes Hermes memory or skills itself
(Hermes has `memory_write_api: false`); remember / save-skill are ordinary turns
the user can see in history, and the agent may decline.

**Uploads on disk.** `<HERMES_MOBILE_UPLOADS_DIR>/<profile>/<user>/<upload_id>/<name>`,
dirs 0700, files 0600 (`O_EXCL|O_NOFOLLOW`). `upload_id` = 24 URL-safe random chars
(the app maps a history note back to its thumbnail with `/([A-Za-z0-9_-]{16,})/[^/]+ \(`).
The client's file name is reduced to its basename in `[A-Za-z0-9._-]`, no leading
dot, and its extension made to fit the kind: images/PDFs get the sniffed type's (`image.exe` → `image.exe.png`); archives keep a ZIP-family extension, else the mime's default (`x.exe` → `x.exe.zip`); text keeps a `[a-z0-9]{1,10}` extension, else `.txt`; files keep a `[a-z0-9]{1,10}` extension, else none.
Metadata is the `uploads` table. Logs carry upload id, kind and size, never the
name or bytes; `/u/…` paths are logged as `/u/<token>/...`. A successful `DELETE
/sessions/{id}` (and branch's discard of a half-made fork) removes every upload into
that session, every user's: directories and rows. A failed delete (409, 404) keeps
them. **Out of scope (W2): any upload quota.** Uploads are bounded per file (50 MB default)
only. A compressed-away parent's uploads stay, since Hermes doesn't delete that session. **The user unit** has `ProtectHome=read-only`, so
it needs `ReadWritePaths=` the uploads dir, and that dir must exist before the unit
starts: `install -d -m 700 ~/.local/share/hermes-mobile/uploads` (the unit file lists
it with a `-` prefix, so a missing dir doesn't stop the bridge; uploads then 503).
The system unit runs as `hermes-mobile`; Hermes (another user) couldn't read its
0700 files, so uploads there need a shared group, not done.

**Context meter.** Hermes's run `usage.input_tokens` is the agent's
`session_prompt_tokens`, **summed over every model call in the run**
(`api_server.py` `_run_agent`). After a tool turn it overstates the context, so
the bridge reports a number only for a run that made **exactly one** call. It
counts calls from Hermes's session `api_call_count`, which goes up by 1 per model
call (`conversation_loop.py` → `update_token_counts(api_call_count=1)`). The bridge
GETs `/api/sessions/{id}` just before the turn starts and again after it ends, and
stores the delta in `runs.api_calls` next to `runs.input_tokens` (numbers only).
The last call's own prompt size isn't available anywhere Hermes exposes: no run
event carries per-call usage, and `messages.token_count` is never written on this
path (0 of 32,127 rows on this box, counted read-only on 27 Nov).

| `reason` | `used_tokens` / `percent` |
| --- | --- |
| `null` | the latest run made 1 call: its `input_tokens`; percent clamped to 0..100 |
| `multi_call` | null (tool turn or retries: the sum is not a context size) |
| `call_count_unknown` | null (a counter GET failed, the session rotated mid-turn, or the run predates this) |
| `no_run` | null (no finished run with usage for this user on this session) |
| `context_window_unknown` | `used_tokens` set, `percent` null |

`model` = the session's `/model` choice, else Hermes's session `model`.
`context_window` = that model's value in `context_length_cache.yaml` (keys
`<model>@<base_url>`). If base URLs disagree, it's null rather than a guessed provider.

**S4: per-message tool toggles.** `toolsets` (1–64 names) is passed to `/v1/runs`
only when `GET /v1/capabilities` has `features.run_toolsets` (Hermes S4 patch:
the run gets the intersection with `platform_toolsets.api_server`, never wider).
Otherwise `501 command_unavailable` (`command: "tool_toggles"`), and on
`HERMES_CHAT_PATH=session` always. `/health` → `commands.tool_toggles` and
`commands.edit` say which.

**Approval card (W2).** The bridge's approval card offers **Allow once / Deny**
only (no `session`, no `always`), and carries `expires_at` (epoch s = now +
`approvals.timeout`, read-only, 300 s default) for a countdown. R2: the approval
route accepts only `once` and `deny` too (`session`/`always` would persist a
permanent exception; that is the admin rules editor's job).

## Wave 3 (W3-B): approval rules + temporary chats

### Approval rules (D8: Hermes config is the one store)

Auto = `command_allowlist`, Block = `command_denylist` (Hermes patch S5), Ask =
neither. One set of rules for Telegram, cron and the app, in the **default
profile's** `config.yaml` (other profiles: `501 rules_unavailable`).

| Route | |
| --- | --- |
| `GET /approval-rules` | `{mode, cron_mode, etag, patterns:[{key, description, hardline, rule: auto\|ask\|block}], custom:[{glob, rule: auto\|block}], suggestions:[{key, count, days, last_at}]}` + `ETag: "<etag>"` (sha256 of the file bytes) |
| `PUT /approval-rules` | **Admin only** (`403 admin_required`). Header `If-Match: "<etag>"` **required** (missing/`*` → 428). A NEW auto-allow glob needs at least 3 literal characters besides wildcards, character classes and spaces (`*a*`, `*;*`, `rm*` → `400 glob_too_broad`); globs already allowed on disk stay editable. Body = the full desired state `{patterns:[{key, rule}], custom:[{glob, rule}], mode?}`; patterns left out = ask; a body `etag` is ignored. 200 = GET shape with the new etag. 400 validation, 409 `config_changed` (file changed since the GET) or `config_unsupported`, 423 `config_locked`, 501 no S5 |

**Capability gate.** Both routes are `501 rules_unavailable` unless `GET
/v1/capabilities` has `features.approval_rules == {deny: true, live_reload: true}`
(S5). Without S5 a Block rule does nothing and removals need a gateway restart,
so the screen would lie. Patterns come from S5's `GET /v1/approval-patterns`
(`{data:[{key, description, hardline}]}`).

**Validation.** Pattern keys must be ones S5 lists; HARDLINE keys (in patterns, or
as a custom glob) → 400 `hardline_locked`; globs: one printable line, ≤ 200 chars,
not empty and not only wildcards (`*`, `**`, `?*`…); custom rule only `auto` or
`block`; no duplicates; ≤ 200 of each; mode `manual|smart|off`. A pattern in both
lists shows as `block` (S5 order: HARDLINE → deny → allow).

**The writer (`rules.py`)**: a targeted text edit, not a YAML round-trip
library. ruamel.yaml keeps comments but re-emits the whole document (indentation,
flow spacing, quoting change on lines it never needed to touch); byte identity
outside the three keys is the requirement, so only each key's value span is
replaced and every other byte is left alone by construction. PyYAML 6.0.3 (the
parser Hermes loads config.yaml with) is the gate: the new text must parse to the
old document with only those keys changed, or nothing is written. Refused, never
guessed at: an anchor/alias/tag on an edited value, a duplicated key, flow
`approvals: {...}`. Comments inside an edited list are not kept; a comment on the
key line is. `mode: off` is written quoted (`'off'`; bare `off` is YAML false).
A no-op PUT changes no bytes and takes no backup.

Write sequence: `flock` on `<backups>/.config.lock` (2 s, else 423) → re-read
and compare the etag (409) → 0600 timestamped backup → temp file in the same
dir with the original mode → fsync → `os.replace` → fsync the dir. The lock only
serialises bridge writers; Hermes's own `save_config` (an "always" approval)
doesn't take it, which the etag check catches (the window between the check and
the rename is the accepted residue). A symlinked config.yaml is replaced at its
target. Logs say counts only (`allow=N deny=M`), never globs.

**Systemd.** The user unit's `ProtectHome=read-only` blocks the write (500
`config_write_failed`, nothing changed) unless `ReadWritePaths` adds `~/.hermes`
(the directory: rename needs it) and the backup dir. Both lines are in
`deploy/hermes-mobile-bridge.user.service`. The system unit can't reach
`~/.hermes` at all.

**Suggestions.** From the bridge's own `approval_history` table: each
`approval.request` on a bridge run stores its `pattern_keys` (never the
command); `POST .../approval` stores the answer. A key approved (`once`,
`session`, `always`) ≥ 3 times in 30 days that is still on Ask is suggested.
Read-only: nothing is ever applied without a PUT. Dismiss is phone-local.

### Temporary chats (D9)

- `POST /sessions {temporary: true, ttl_hours?}` (default 24, max 168) → the
  Hermes session plus `temporary: true, expires_at` (epoch seconds), on the
  session object and at top level. `GET /sessions` items carry both fields
  (`false`/`null` for normal chats).
- Needs `HERMES_CHAT_PATH=runs` + S4 `run_toolsets`, else `501
  temporary_unavailable` (nothing is created). **Every** turn (send, retry, edit)
  sends `toolsets` = `GET /v1/toolsets` enabled minus `memory`,
  `session_search` and all of `skills` (Hermes has no read-only split of
  skills), intersected with any requested list. No toolset list → 502, no turn.
- Refused with `409 temporary_chat`: compress (a rotation would move the chat
  out from under its purge), fork and branch (permanent copies), remember and
  save-skill.
- "Temporary" is the session's, not its creator's (R6): sessions are shared by a
  profile's users, so every one of them gets the flag, the narrowed toolsets and
  the refusals above, and any of them may close it.
- `POST /sessions/{id}/close` → cancels every live turn on it (Hermes `/stop`), then
  purges: Hermes `DELETE` (404 counts as gone), the chat's uploads, every bridge
  row naming it (flags, model, approval history, reactions/replies, rendered cards,
  turn and run-log rows, notifications pointing at it), and its runs' replay
  buffers (resume → 404 at once, not after `RUN_RETAIN_S`). 204; 404 when it isn't
  (or is no longer) a temporary chat in this profile, so a normal chat is never
  deleted by close. Rendered cards stored by a bridge from before R6 carry no chat
  id and are left as they are; re-reading their chat's history tags them. Hermes unreachable
  → 502, the row stays for the sweep.
- Sweep: once at startup (catches TTLs that passed while the bridge was down),
  then every 60 s; skips a chat with a live turn until it ends.
- Never notifies: no run-finished push, no approval Inbox item (an unattended
  approval in a temporary chat times out to deny, as Hermes does).

## Wave 3b (W3b-B): Agent tab, read-only memory, library

All routes need a device token and are profile-scoped. Everything under `/agent` is
**read-only**: nothing here writes Hermes config, memory, the checkout or site-packages.

- `GET /agent/status` → `{bridge: {version, commit, started_at, undeployed, chat_path},
  gateway: {state, version, active_agents, busy, platforms: {telegram: {state, error}}},
  patches: [{name, applied, detail}], model: {default, provider, fallbacks: [{model,
  provider}], routes: {alias: {model, provider}}}, jobs: {total, paused}, devices: [{id,
  name, last_seen, this_device}], errors: {part: reason}}`. A part that fails is `null`
  with a reason under `errors` (the rest still answers).
  - gateway: Hermes `GET /health/detailed` (gateway-wide, unprefixed).
  - patches: each `patches/apply-*.sh --check`, in parallel, `PYTHONDONTWRITEBYTECODE=1`,
    60 s timeout. **A8: never on the request path.** A background task runs them
    `HERMES_MOBILE_PATCH_CHECK_DELAY_S` (2 s) after start-up, then every
    `HERMES_MOBILE_PATCH_CHECK_S` (600 s), single flight; `/agent/status` answers at once
    from the last result plus `patch_check: {state, checked_at, running}`. `state` is
    `checking` before the first run completes (`patches: null`, no `errors.patches`: not a
    failure), then `ok` or `error` (the last completed run's outcome; `error` = no scripts
    found, with `errors.patches`). While a re-run is in flight the previous result is served
    with `running: true`. `POST /agent/status/recheck` (device token) forces a run and
    returns `{patches, patch_check, errors}` with the new result (200), or the last result
    with **202** if a run is already in flight (it doesn't start a second one). Exit 0 = applied; 3 = not applied (would
    apply); anything else (mismatch, refused, timeout) = not applied. `detail` = the last
    output line. TMPDIR = `<dir of HERMES_MOBILE_DB>/.patch-check-tmp` (0700; GNU `patch
    --dry-run` writes temp files, so this must not depend on PrivateTmp). Every script's `--check` exits before its first `cp`/`mv`/real `patch`
    (guarded by `test_real_patch_scripts_check_exits_before_any_write`), so it works under
    `ProtectSystem=strict` + `ProtectHome=read-only`.
  - model: from the profile's `config.yaml` (`model`, `fallback_providers` list or JSON
    string + legacy `fallback_model`, `platforms.api_server.extra.model_routes`).
- `GET /agent/memory` → `{memory, user, persona}`: `<home>/memories/MEMORY.md`,
  `<home>/memories/USER.md`, `<home>/SOUL.md` (home = `$HERMES_HOME`, or
  `$HERMES_HOME/profiles/<profile>`), each `{text, mtime}` or `null` (missing). At most
  256 KB is read; a longer file is cut and `errors.<name>` says so; an unreadable one is
  `null` + `errors.<name>`. D12: view only. Content is never logged.
- `GET /agent/skills` → same as `GET /skills`.
- `DELETE /devices/{id}` → 204; 409 `cannot_revoke_self` for the calling device (use
  `DELETE /devices/me`); 404 for unknown or, for a non-admin, another user's device (an
  admin may revoke any user's device). Also drops that device's push endpoint.
- `/agent/status` also returns `user: {name, profile, admin}`.
- `GET /library?tab=pages|files|images|pinned&limit=1..200(50)&cursor=` → `{items, next_cursor}`;
  item `{id, kind: artifact|upload, title, mime, size, created_at, session_id, thumb_url,
  url, url_expires_at, pinned}`. pages = artifacts (the profile's artifacts dir; title =
  `<title>`, created_at = mtime), files = this user's uploads, images = image uploads
  (artifacts are HTML-only, so there are no image artifacts), pinned = both, most recently
  pinned first. `url` is signed exactly like `/artifacts/{id}` and `/uploads/{id}`; an
  image's `thumb_url` is its `url` (no thumbnails are generated). An artifact's
  `session_id` is the chat the bridge last saw referencing it (`MEDIA:`, live or in
  history), else `null`. `cursor` is an opaque offset.
- `PUT` / `DELETE /library/{artifact|upload}/{id}/pin` → 204, idempotent; 404
  `library_item_not_found` for an unknown or foreign item. Table `library_pins`; deleting
  an upload drops its pin. Access log masks `/library/artifact/<id>/pin`.

## Redesign routes (RD-B1..B9)

For the four-tab app (Chats · Work · Library · You). All need a device token and answer
for the caller's user **and** profile only; another user's runs and approvals never
appear. Logs carry counts and codes only: never commands, previews, queries, titles or
snippets.

- **RD-B3 approval trigger.** Every pending approval carries `trigger: {label, rule:
  auto|ask|block|null, pattern_keys: [str], smart: bool}`: on `GET
  /sessions/{id}/runs/{run_id}/approval` items, on `GET /approvals` items, and on the
  bridge approval card as `card.approval = {run_id, approval_id, command, command_complete,
  description, expires_at, trigger}`. `pattern_keys` are Hermes's dangerous-pattern keys from the
  `approval.request` (malformed ones dropped); `smart` = Hermes's smart mode escalated it
  (`smart_denied`). `rule` is the configured rule of the first key, read from the same
  `config.yaml` as `GET /approval-rules` (cached by mtime): denylist → `block`, allowlist
  → `auto`, else `ask`; `null` when there is no key, the config can't be read, or the
  profile isn't `default` (the rules route serves only that one). `label`: `"Smart mode
  escalated"`, `"<Rule> · <description>"`, `"Manual mode"` (no key, mode manual) or
  `"Approval needed"`. Pushes and notifications stay content-free.
- **Command completeness (fix round F1-F3).** Every approval item (`GET .../approval`,
  `GET /approvals`, `card.approval`) carries `command_complete`: true only when the
  command is non-empty after trim and no limit cut it (the bridge keeps at most 4000
  chars; a longer one is kept cut and flagged false, never silently). `POST
  .../approval` with `once` answers `409 approval_incomplete` for an incomplete or empty
  command (description-only approvals included); `deny` always works for a bound
  approval. The approval card's text fits the card schema. One presentation limit (1800
  chars) applies to the command in the body and in the fallback text (the app's
  `card.text`): a complete command within it is shown whole in both and the card has an
  Allow button; otherwise neither shows a clipped command (the fallback says the command
  can't be shown here) and the card is Deny only, with a line saying why. A card that can't be built is logged (kind only) and
  skipped: the run keeps going and the approval stays answerable from the other surfaces.
- **RD-B2 `GET /approvals`** → `{object: list, bound, data: [{approval_id, session_id,
  run_id, session_title, command, command_complete, description, expires_at, trigger}]}`: every live
  pending approval of the caller across their runs (bridge memory), soonest deadline
  first, at most 50. Empty with `bound: false` when Hermes lacks the approval-binding
  patch (nothing would be answerable). Answers still go to the per-run POST
  (`once`/`deny` only).
- **RD-B4 `GET /runs?active=1`** items add `step` (tool.started count), `current_tool`,
  `current_preview` (≤ 120 chars of the running tool's argument preview; memory only,
  never persisted or logged; null between tools), `tool_count` (tools finished),
  `awaiting_approval`, `session_title` (Hermes's title, asked once per run, then at most
  once a minute while untitled, 2 s timeout; null if none).
- **RD-B5** `GET /notifications` adds top-level `unread` (see the API table).
- **RD-B1 `GET /pulse?since=<epoch s, default 24 h ago>&cap=<1..10, default 3>`** →
  `{needs_you: {approvals: [<B2 item>], approvals_total, blocked: [{task_id, title,
  question}], blocked_total}, running: {items: [<B4 item>], total}, today: {items:
  [<notification>]}, up_next: [{job_id, name, next_run_at, enabled}], counts: {unread,
  approvals, running, blocked}, errors: [code]}`. Built from the same functions as
  `/approvals`, `/runs`, the kanban board (blocked tasks with a question for you; the
  board is the profile's, as on `/kanban`), `/notifications` (kinds brief, alert,
  job_failed, run_finished; `created_at ≥ since`; not dismissed; newest first) and
  `/jobs` (enabled jobs due in `[now, since + 1 day)`, soonest first). Lists are capped at
  `cap`; totals are not. Meant to be polled every 10 s: no Hermes call per poll except
  the job list, cached 30 s per profile (10 s after a failure). A failing part is empty
  with a code in `errors` (`jobs_unavailable`, `kanban_unavailable`), never a 5xx for
  the whole pulse; no kanban configured → empty and 0, no error.
- **RD-B9** `GET /library` artifact items add `preview_text`: ≤ 200 chars of the page's
  visible text (`<head>`, scripts, styles, svg, noscript stripped; whitespace collapsed),
  from its first 64 KB, cached by (path, mtime, size).
- **RD-B7 `GET /search?q=<2..200 chars>&types=artifact,note,skill,agent&limit=<1..50,
  default 20>`** → `{items: [{type, id, title, snippet, updated_at, session_id?, root?,
  path?, url?, url_expires_at?}], truncated, errors}`. artifact: title or preview text
  (the profile's artifacts, as `/library`; signed `url`); note: the wiki search (the
  caller's visible roots; `root`, `path`; folders left out); skill: name or description
  (`GET /skills`, cached 60 s; `id` = name, `updated_at` null); agent: MEMORY.md /
  USER.md / SOUL.md of the caller's profile (`id` = memory|user|persona). Title hits
  first, then newest. A failing source is skipped and named in `errors`
  (`skill_unavailable`, `note_unavailable`, `note_truncated`). `400 invalid_request` for a
  bad q, types or limit.
- **RD-B8 `GET /library/recent?limit=<1..40, default 20>`** → `{items: [{type:
  artifact|note, id, title, preview, updated_at, session_id?, root?, path?, url?,
  url_expires_at?}]}`, newest first: artifacts by mtime, wiki pages by their file's
  mtime (tree scan). Skills are left out: the bridge can't get a modification time for them.
- **RD-B6 `GET /sessions/{id}/runs?limit=<1..50, default 20>`** → `[{run_id, started_at,
  ended_at, status, tool_count, duration_s}]`, the caller's runs of that chat newest
  first (`duration_s` null while running; a live run's `tool_count` from memory). Migration:
  `runs.tool_count`, `runs.tool_ms` (INTEGER, additive, written when a run ends).

## Notes / wiki (WIKI1, Wave 1)

Plan: `docs/plans/2026-11-28-notion-wiki.md` (Revision 2 + "Wave 1 wire details").
Markdown files on disk are the store; folders are shown **in place**, never moved.

### Roots

**No roots by default: the wiki is off until you configure it** (F9: a stranger's
`~/notes` must never become editable from a phone by accident). Set
`HERMES_MOBILE_WIKI_ROOTS` (a JSON list) in `bridge.env`, for example:

```sh
HERMES_MOBILE_WIKI_ROOTS='[{"id":"notes","path":"~/notes","owned":true,"title":"Notes"},
  {"id":"shared","path":"~/shared-notes","scope":"household"},
  {"id":"research","path":"~/wiki","writable":false,"title":"Research"}]'
```

| key | meaning |
| --- | --- |
| `id` | `[a-z][a-z0-9_-]{0,31}`, unique |
| `path` | absolute or `~/…`; roots may not nest |
| `scope` | `personal` (default: only `profile` sees it) or `household` (every profile) |
| `profile` | owner of a personal root (default `default`) |
| `writable` | default `true`; `false` = read-only |
| `owned` | default `false`; `true` = the app's layout (front matter ids, holds the `.trash`); at most one makes sense |
| `title` | display name |

A personal root is visible only to its profile (another profile gets 404 for its pages,
as if they didn't exist); a household root to every profile. A missing root dir lists as
`exists: false` with an empty tree. **Create the root dirs before the deploy**
(`install -d -m 700 ~/notes`), and give every WRITABLE root a `ReadWritePaths=-%h/<dir>`
line in the user unit (the template has a commented example): under the unit the bridge
can't create directories in `~`, and `ProtectHome=read-only` keeps the others read-only.

### Files and ids

- **Reads never modify a file.** The tree is each root's folder structure: a folder is a
  node (`folder: true`); `<stem>.md` next to `<stem>/` is one page with children.
  Ignored: dotfiles and dot-dirs (`.git`, `.obsidian`, `.stfolder`, `.stversions`,
  `.trash`), non-`.md` files. `*.sync-conflict-*.md` files are never pages; they're
  listed in the tree's `sync_conflicts`. A symlink is followed (read-only, `writable:
  false`) only when its target is inside a root its own audience can see (a personal root
  of the same profile, or a household root; a household root may only link to household
  roots); anything else is listed in `external` ("external, not shown").
- **Ids.** `ph_` + first 16 hex of sha256(`<root>/<relative path>`) (folders:
  `<root>/<dir>/`). In the owned root (`notes` in the example) only, a page carries `id: pg_<16>` front matter, written on
  its first bridge save; that id survives moves. Derived ids change when the file moves.
- **Writes.** In the owned root: `id:`, `title:` (rename = `title:` only; the file name stays,
  D19) and `created:` front matter, unknown keys kept byte for byte, files 0600. In
  other writable roots: **only the body changes**; the front-matter block is kept byte
  for byte, the file mode is kept, ids stay derived, a title change is 400
  `rename_not_supported`, and a folder isn't a page (400 `folder_not_page`). A new page in
  those roots is `# <title>` + body, no front matter, and only goes in a folder (or a page
  that already has a `<stem>/` dir; else 400 `parent_not_folder`). A read-only root (`research` in the example): every
  write is **403 `read_only_root`** (and the unit gives it no `ReadWritePaths`). Writes
  through a symlink: 403 `read_only_page`.
- **Order** (all roots) lives in the bridge DB, table `wiki_meta` keyed by
  `(root, path)`, never in the files. `notes` pages may also carry `order:` (read as a
  fallback). Siblings sort by order (missing last), then title. Moving with `index`
  renumbers siblings once (1..n) if any lacks an order, then takes the midpoint.
- **Atomic**: temp file in the same dir (`.<name>.hm-*.tmp`, a dotfile), `fsync`,
  `os.replace` (or `link` for a new file: no clobber). One lock serializes all wiki writes.
- **Trash**: delete moves the page (and its `<stem>/`) to
  `~/notes/.trash/<root>/<epoch>-<stem>/`, for every root (so `recipes`, a git repo, never
  grows a `.trash`). No writable owned root → 503 `trash_unavailable`.
- **Git**: the bridge writes working trees and never commits. `/wiki/roots` reports
  `git: {dirty: n}` (porcelain lines under that root, untracked included;
  `GIT_OPTIONAL_LOCKS=0`, so git doesn't write the index) for roots inside a work tree.
- **Cache**: each request re-walks the roots (stat only); a file is re-read only when its
  `(mtime_ns, size, inode)` changes, and `tree` and `tasks` share that parse. A hand or
  agent edit shows up on the next call.
- Limits: page ≤ 1 MiB (413 `page_too_large`), ≤ 5,000 pages per root (413
  `too_many_pages`; the tree adds a warning), depth ≤ 10.

Back up: the roots are plain dirs (`recipes`/`writing` are git repos, `~/wiki` is
Syncthing'd); `~/notes` (incl. `.trash`) should go in whatever backs up `~`. The DB holds
only order.

### Routes

All need a device token. Errors are `{error: {code, message}}`. 503 `wiki_unavailable`
when the wiki is disabled; `/health` adds `wiki: {available, reason}` (`reason`
`disabled` | `no_roots` | `null`).

| Method | Path | Result |
| --- | --- | --- |
| GET | `/wiki/roots` | `{items: [{id, title?, scope, writable, git?: {dirty}, exists?: false}]}` |
| GET | `/wiki/tree?root=` | `{root, writable, items: [{id, title, order, updated_at, path, folder?, children}], count, sync_conflicts: [{path}], external: [{path}], warnings?}`; `path` is root-relative. 400 without `root`, 404 `root_not_found` |
| GET | `/wiki/pages/{id}` | page + `ETag: "<etag>"` |
| POST | `/wiki/pages` | `{title, root?, parent_id?, body?}` (root required without a parent) → 201 page |
| PUT | `/wiki/pages/{id}` | `{body, title?}` + **`If-Match`**: 428 missing, 409 `{error: {code: "stale"}, etag}` → 200 page |
| POST | `/wiki/pages/{id}/move` | `{parent_id: string\|null, index?, root?}` (root: top-level target; a parent's root wins, mismatch 400 `root_mismatch`) → 200 page. 400 `move_cycle`; name collision → `-2`, … |
| DELETE | `/wiki/pages/{id}` | 204 (to the trash) |
| GET | `/wiki/tasks?from&to&open=1&undated=1&root=` | `{items, count, warnings}` (below) |
| POST | `/wiki/tasks/{key}/done` | WIKI2. `{done: bool, page_id?}` → `{key, done, changed, page_id, root, etag}` (below) |
| GET | `/wiki/search?q&root=&limit=` | WIKI2. `{items: [{id, root, title, path, snippet, folder?}], count, truncated}` (below) |

Page: `{id, title, parent_id, root, writable, body, etag, created_at, updated_at, path,
order, folder?}`. `etag` = sha256 of the file bytes (a folder: of empty bytes). `body`
is the text after the front matter.

### Todos (K15)

A todo is a GFM task line, `^\s*[-*+] \[( |x|X)\] `, with an optional marker at the
**end** of the line, after whitespace (or as the whole text):
`@YYYY-MM-DD[ HH:MM][!][ every:<rule>]`. Date = due; + time = reminder; + time + `!` =
alarm. `<rule>` = `day|weekday|week|month|year|<n>d` (n ≥ 1) or a lowercase weekday list
(`tue,fri`, `mon..fri`, `sat,mon..tue`; no wrap-around), returned raw in `every` plus
`weekdays` (Monday first, deduped; `null` otherwise). An impossible date/time or a bad
`every:` makes the whole tail plain text (+1 warning); `@date!` without a time keeps the
date, `alarm: false`, +1 warning. Fenced blocks (an unclosed fence runs to the end) and
inline code spans are never tasks or markers. Times are floating wall-clock.

Item: `{key, line, text, done, date, time, alarm, every, weekdays, indent, page_id,
page_title, root, scope}`; `line` is the 0-based body line; `key` = `tk_` + 16 hex of
sha256(`<page id>\n<text>\n<n>`), n = the index among identical texts on the page
(vector: `tk_3f9a58394466bcf1` for `pg_x`, `Buy filters`, 0). Dated items are filtered
by `from`/`to` (inclusive); undated ones appear only with `undated=1`; `open=1` drops
done ones. Sorted by date, then time (date-only first), root, page, line. `warnings` is a
count. The grammar is shared with the app: `tests/test_wiki_tasks.py` is a port of the
app's `wikiTasks.test.ts` case table; change both together.

### Ticking a todo (WIKI2)

`POST /wiki/tasks/{key}/done {done}` finds the line **by key, never by line number**,
under the store's write lock: it re-reads the file, re-parses its tasks, and changes the
one checkbox character (`x` for done, a space for open; an `[X]` unticks to `[ ]`).
Nothing else in the file changes, byte for byte (front matter, CRLF, the marker, a
missing final newline, the mode); the write is atomic (temp file + rename). Already in
that state → 200 `changed: false` and no write. `etag` is the file's new etag (a PUT
can follow with it). The key survives the tick, so the same key unticks it.

| Status | When |
| --- | --- |
| 403 `read_only_root` | the line is in a read-only root (`research`) |
| 403 `read_only_page` | the page is reached through a symlink |
| 409 `task_moved` `{page_id}` | the key no longer matches a line (its words changed or it was deleted): the phone opens `page_id`. Known keys = those served by `/wiki/tasks` (or ticked) since the bridge started, plus the `page_id` the phone may send |
| 404 `task_not_found` | unknown key, a malformed key, or a page the caller can't see (never 409 across profiles) |
| 400 `invalid_request` | `done` not a boolean, `page_id` not a string, body not JSON |

`every:` is not acted on yet (K19): ticking a recurring todo just ticks it.

### Search (WIKI2)

`GET /wiki/search?q=` — case-insensitive (casefold) substring over titles and bodies
(not front matter) of **every root the caller can see, research included**, or one with
`root=`. It reads the same scan + file cache as the tree, so a search re-reads only files
that changed. Title hits rank first, then root order, then path. `snippet` is ≤ 160
characters of the body around the first match, whitespace collapsed, `…` where cut (a
title-only hit gets the start of the body, minus a leading `# ` heading). `q` is 2..200
characters after trimming, else 400; `limit` defaults to 50 and is capped at 200
(`0`/non-numeric → 400); `count` is all matches, `truncated` says whether `items` was cut.

### Logging

`wiki op=<op> root=<root id> id=<page id> status=<n> [code=<code>]` and counts. Never
titles, bodies, task text, paths or file names (an `OSError` is logged by class only,
since its text names the file). `tests/test_wiki_routes.py` greps the captured logs.
WIKI2: search logs `n`, `returned` and `ms` only, never `q` (the access line logs the
path, never the query string); a task key is a hash of the todo's words, so it's logged
neither by `op=done` (the page id is) nor in the access line
(`/wiki/tasks/<key>/done`). `tests/test_wiki_done_search.py` greps for both.

## Kanban v2: an adapter over Hermes's native board (KD1)

Design: `docs/design/kanban-dispatcher.md` v2 (v2.2 mapping, v2.2a deviations incl. D38,
v2.3 adapter). Contract: still `docs/design/kanban-api.md` (v1 routes and JSON shapes,
unchanged, so app 1.11.5 works as is). Code: `routes/kanban.py` (the adapter),
`kanban.py` (validation, shapes, the native→v1 merge), `native_kanban.py` (the sidecar
client), `native/kanban_sidecar.py` (the sidecar), overlay tables in `db.py`,
`kanban_migrate.py` (the migration).

- **Where the board lives.** `~/.hermes/kanban.db` (Hermes's `default` board), shared with
  the dashboard, `hermes kanban` and Hermes chats. The bridge reaches it only through the
  **sidecar**: one long-lived child, `<HERMES_MOBILE_KANBAN_PYTHON> -I kanban_sidecar.py`,
  JSON lines on stdin/stdout, a fixed op allowlist (no SQL op), every write a `kanban_db`
  verb (or the dashboard's own direct status write, copied). It is started on the first
  `/kanban` call, restarted on exit, has a 5 s per-request timeout, and opens one
  `kanban_db` connection per op (a long-lived one pins a stale WAL snapshot; v2.2a).
- **Version gate.** On every start the sidecar checks hermes-agent 0.19.x and every
  function, constant and column it uses. A mismatch → every `/kanban/*` route answers
  `503 native_kanban_unavailable` (re-checked every 60 s), never stale data. Add
  "board opens in the app" to the after-`hermes update` checks.
- **Overlay** (bridge DB, keyed by native task id; never a copy of a native field):
  `kanban_overlay` (note, note kind, free-text workspace, the `@kd` opt-in record),
  `kanban_overlay_comments` (`author_kind`/`kind` of a native comment),
  `kanban_overlay_runs` (runs attached by hand; ids shown + 10^9), `kanban_id_map`
  (migration: old `k_` ids → native ids).
- **Mapping** (v2.2): Todo = native `scheduled` (D38: **parked**, never promoted by
  Hermes; an app task never sits in self-promoting native `todo`; one switch,
  `DEPENDENT_TODO_AUTOPROMOTE` in the sidecar), Running = `running`/`review`, archived is
  hidden, `DELETE` archives. Tenant = profile (`default` also sees untenanted tasks).
  Tasks made outside the app show "Created by <creator>".
- **Refusals** (new codes): `400 assignee_is_profile` (a profile assignee would make
  Hermes start a worker with no gates), `409 running_is_dispatcher_only`,
  `409 dependency_open` (Ready while a dependency is open), `409 link_cycle`,
  `409 task_running` (reassigning a claimed task), `409 transition_refused`,
  `503 native_kanban_unsafe` (writes while `kanban.auto_decompose` is on or config is
  unreadable), `503 native_kanban_unavailable`.
- **Loop breaker:** Hermes sends a second same-kind block (e.g. a second question) to
  Triage; the card says "Blocked again: sent to Triage by Hermes's loop breaker" (N4).
- **Migration (the owner's step, P4).** `hermes-mobile kanban migrate-native [--dry-run]`:
  refuses unless the gate passes and `auto_decompose` is off; copies each old task
  (native `idempotency_key bridge:<k_id>`), comments, links and hand runs; then renames the
  old tables to `kanban_*_retired_<YYYYMMDD>` (never drops). Safe to re-run; prints counts
  only.
- **Logging:** `kanban op=<op> task=<id> lane/from/to/status/code` and
  `kanban sidecar op=<op> ms=<n> code=<code>`. The sidecar's own stdout/stderr go to
  /dev/null. Titles, notes, workspaces, questions, comments and labels are never logged.
- **Tests:** `uv run pytest tests/test_kanban*.py`. The contract suite runs over a fake
  sidecar and the real one on a temp board (`tests/kanban_real.py`; every path
  redirected into tmp, an audit hook fails the test on any touch of `~/.hermes` or any
  process spawn).

## Kanban dispatcher (KD1 P1b)

Design: `docs/design/kanban-dispatcher.md` v1 §2-4 as amended by v2 §2.4-2.5 and v2.2b.
Code: `kanban_dispatch.py` (allowlist, service tokens, lease/gate store, gate questions),
`routes/kanban_dispatch.py` (routes, leases, sweep), the sidecar's dispatch ops,
`scripts/kanban_dispatch.py` (the picker, stdlib only), `scripts/kd_fake_leader.py` (tests).

- **Off by default.** `hermes-mobile dispatch on|off|status` or an admin's phone
  (`PUT /kanban/dispatch {enabled}`; non-admins get `403 admin_required`, as for revoking a
  credential from the phone). Off also asks the live lane to stop. It is also off,
  whatever the switch says, while Hermes's `config.yaml` doesn't say `kanban.auto_decompose:
  false` and `kanban.max_spawn: 0` (unreadable counts as unsafe), while the allowlist is
  invalid, or at the daily cap.
- **Credentials:** `hermes-mobile service-token create --scope picker|leader --name N`
  prints the token once (stdout). The owner writes it to `~/.config/hermes-mobile/kd-<scope>.token`
  (mode 600). Then `list`, `revoke <id>`, `rotate <id>`, or revoke from the phone. `hms_`
  tokens are refused on every device route. Service routes (`/internal/kanban/*`) exist only
  on the internal listener (`serve --internal-port`).
- **What gets dispatched:** only an `@kd` task opted in through the app and moved to Ready
  (or approved) by an admin device, with an allowlisted workspace, no open dependency, no pending
  gate, under the failure limit, and (R5) only while its content still matches what that admin
  approved: the overlay records `approved_hash/by/at` (sha256 of everything `kd show` briefs a
  lane with); a later non-admin edit or comment, or a demoted approver, makes the picker skip it,
  `kd show`/`accept` on an offered lease answer `409 approval_stale`, and a gate approved before
  the change is not listed in `approved_gates`. Design: `kanban-dispatcher.md` §v2.10. One live lease box-wide (a DB unique index). The native claim
  lock is `kd:<lease>`. Liveness = the picker's `alive` (every tick). Expiry = Hermes's own
  15-min TTL reclaim.
- **The leader's verbs:** `hermes-mobile kd status|show|accept|note|gate|gate-executed|complete|release`.
  They read `HERMES_MOBILE_KD_TOKEN_FILE` (default `~/.config/hermes-mobile/kd-leader.token`),
  talk to `HERMES_MOBILE_KD_URL` (default `http://127.0.0.1:8644`) and never open the bridge
  DB. `show` prints the task inside a `BEGIN BOARD DATA` / `END BOARD DATA` fence.
- **The picker** (`scripts/kanban_dispatch.py`, for the Hermes no-agent cron job, P4):
  `KD_BRIDGE_URL`, `KD_PICKER_TOKEN_FILE`, `KD_HC`, `KD_LEADER`, `KD_STATE_FILE`. It is silent
  unless something needs the owner (an orphan lane, two handoff failures in a row, bridge down 3
  ticks).
- **Tests:** `uv run pytest tests/test_kanban_dispatch*.py`. The contract suite runs over the
  fake and the real sidecar. The E2E runs the bridge on two ephemeral loopback ports (main +
  internal, as `serve --internal-port`), the real
  sidecar on a temp board, the picker, a fake `hc` and the fake leader, on a scratch git repo,
  with `dispatch_once(max_spawn=0)` after every tick.

## Profile isolation: decision

**We use the URL prefix**: every upstream call goes to `/p/{profile}/…`,
including `/p/default/…`. The Hermes API server mirrors every native route
under that prefix and scopes config, credentials, and the session DB to the
named profile. One upstream client, one key.

Caveat, from `_resolve_request_profile`: if `gateway.multiplex_profiles` is
**off**, Hermes ignores the prefix and serves the default profile. That would
silently merge users. So the bridge fails closed, twice:

1. **Config gate.** A user whose profile isn't `default` gets
   `503 profile_isolation_unavailable` until you set `HERMES_MULTIPLEX_PROFILES=1`
   after enabling multiplexing in Hermes.
2. **Upstream confirmation (R3).** The env var is only the operator's word, and
   it can drift from Hermes's config (an upgrade, a reset, a typo). So the bridge
   also requires Hermes to say which profile it actually served:
   `patches/apply-hermes-profile-confirm.sh` makes every API response (JSON, SSE
   and errors) carry `X-Hermes-Profile: <profile>`. In `upstream.py`, every call
   for a non-default profile must come back with its own profile in that header;
   otherwise the response is dropped unread and the phone gets
   `502 profile_unconfirmed`. Before anything that can change state (any non-GET
   request, and every SSE stream: chat turns, `/v1/runs` events), the bridge first
   sends `GET /p/<profile>/health` and sends nothing else unless the header
   confirms the profile (`503 profile_unconfirmed`). On a Hermes without the patch,
   non-default users are therefore refused outright. The `default` profile needs
   no header, so a single-user install keeps working on an unpatched Hermes (a
   header naming another profile is still refused).

Unknown profiles get a 404 from Hermes when multiplexing is on.

**Profiles separate people who trust each other; they are not a security
boundary.** They share one Hermes process, one OS user, one filesystem and the
same terminal/file tools: an agent run in any profile can read another profile's
files on disk. Truly untrusted users need their own Hermes process (and bridge)
under their own OS user, not a profile.

The cancel registry is also keyed by user, so one user can't cancel another
user's stream, even on a colliding session id.

## Logging and the run log

Logs carry metadata only: method, path, status, timing, event name, session
id, run id, seq, notification event id and kind. Never notification titles,
bodies or push tokens. No message text, tool names/args/previews, request bodies,
query strings, or tokens. `tests/test_stream.py::test_logs_never_contain_content_or_tool_args`
captures every logger at DEBUG during a full turn and a cancel, then greps
for a planted secret message and tool argument.

Every streamed turn writes one row to `runs`:
`id, user_id, device_id, profile, session_id, run_id, started_at, first_delta_ms, ended_at, last_seq, event_count, status`
(`running | completed | failed | cancelled | orphaned`; `failed` covers a Hermes `error`
event, a broken upstream connection and a bridge bug while relaying). The row is
closed exactly once, by the run's producer task; if that DB write fails it retries
with only `ended_at`+`status` and logs `run update_failed` (metadata only).
`orphaned` is written only by the boot reconcile (app startup, never the CLI): a row
still open at startup belonged to a bridge that died before closing it (SIGKILL,
OOM, power loss). Its `ended_at` is the reconcile time, not the run's end, so leave
`orphaned` rows out of duration stats; the turn itself finished in Hermes and is in
history. `hermes-mobile serve` bounds uvicorn's graceful shutdown to 5 s
(`cli.GRACEFUL_SHUTDOWN_S`), under the unit's `TimeoutStopSec=15`, so an open
resume stream no longer holds shutdown until SIGKILL and the lifespan shutdown
still closes live runs' rows. The `stream end` log line adds
`detached=True|False`, i.e. whether anyone was watching when the run ended.
The row id is returned to the phone as the `X-Bridge-Run-Row` response header.

### Reverse-mapping an event to a Hermes run

Every relayed event's `data` already includes `run_id`, `session_id`, and `seq`
straight from Hermes. Given any one of these, from a phone bug report, a
bridge log line (`stream end session=… run=… status=…`), or an
`X-Bridge-Run-Row` header:

```sh
sqlite3 ~/.local/share/hermes-mobile/hermes-mobile.db \   # system unit: /var/lib/hermes-mobile/bridge.db
  "SELECT r.*, d.name AS device, u.name AS user FROM runs r
     JOIN devices d ON d.id=r.device_id JOIN users u ON u.id=r.user_id
   WHERE r.run_id='run_…' OR r.id=<row>;"
```

That gives the profile and `session_id`. The turn itself is in Hermes:
`GET /p/{profile}/api/sessions/{session_id}/messages` (or the profile's
session DB), matched by `started_at`/`ended_at`.

## Running under systemd

Ops procedures (status, restart, logs, token rotation, reboot) are in
[`docs/ops-runbook.md`](../docs/ops-runbook.md).

### Shipped default: user unit

The files in `deploy/` are **templates**: they carry placeholders (`100.x.y.z` = your node's
`tailscale ip -4`, `<box>.<tailnet>.ts.net` = its MagicDNS name, `%h` = the home directory,
which systemd expands) and `REPLACE` comments. Read them before installing.

`deploy/hermes-mobile-bridge.user.service`, installed as
`~/.config/systemd/user/hermes-mobile-bridge.service`. It needs no root: it runs
as `<user>` from the release-pinned worktree `~/hermes-mobile-live` (A2: detached at a
`deploy-*` tag, moved only by `deploy/deploy.sh`; see "Deploys" below) and its `.venv`, and linger (`loginctl show-user <user> -p Linger`)
keeps it running across logout and reboot. `Restart=always` with `RestartSec=3`
and `StartLimitIntervalSec=0` (it keeps retrying until the Tailscale IP appears at boot).

| Path | Mode | Contents |
| --- | --- | --- |
| `~/.config/hermes-mobile/bridge.env` | 0600 | Non-secret settings (`HERMES_API_URL`, `HERMES_MULTIPLEX_PROFILES`); template in `deploy/bridge.user.env.example` |
| `~/.config/hermes-mobile/api_key` | 0600 | Hermes `API_SERVER_KEY` only. Given to the unit through `LoadCredential=` (private ramfs), not the environment |
| `~/.config/hermes-mobile/healthcheck_token` | 0600 | Device token for the `ops-healthcheck` device, used by `swap-to-systemd.sh` for authed health checks |
| `~/.local/share/hermes-mobile/hermes-mobile.db` | 0600 via `UMask` (dir 0700) | SQLite (`HERMES_MOBILE_DB`); also `.patch-check-tmp/`, `uploads/`, `config-backups/`, `artifacts/` there |

Hardening that works in a user manager: `NoNewPrivileges`, `PrivateTmp`,
`ProtectSystem=strict` + `ProtectHome=read-only` with `ReadWritePaths=` the
state dir `~/.local/share/hermes-mobile` (A2: the code checkout is read-only), plus the
optional uploads/backups/`~/.hermes` lines (and commented wiki-root examples), `RestrictAddressFamilies`, `RestrictSUIDSGID`,
`RestrictRealtime`, `LockPersonality`, `SystemCallArchitectures=native`, `UMask=0077`.

Install (or update) it:

```sh
install -d -m 700 ~/.config/hermes-mobile
install -m 600 bridge/deploy/bridge.user.env.example ~/.config/hermes-mobile/bridge.env
( umask 077; grep -m1 '^API_SERVER_KEY=' ~/.hermes/.env | cut -d= -f2- | tr -d '\r\n' \
    > ~/.config/hermes-mobile/api_key )                    # never echo it
install -m 644 bridge/deploy/hermes-mobile-bridge.user.service \
    ~/.config/systemd/user/hermes-mobile-bridge.service
"${EDITOR:-vi}" ~/.config/systemd/user/hermes-mobile-bridge.service   # replace 100.x.y.z etc.
systemd-analyze --user verify ~/.config/systemd/user/hermes-mobile-bridge.service
```

To cut over from a hand-started bridge, run
`BRIDGE_HOST=100.x.y.z bridge/deploy/swap-to-systemd.sh`
(`--check` first for a no-change preflight). It finds whoever owns
`$BRIDGE_HOST:8643` and refuses unless that's a `hermes-mobile serve`. It
mints the read-only `ops-healthcheck` monitoring token if needed (R7:
`hermes-mobile monitor-token`; `GET /health` and `GET /agent/status` only), stops the old process, then
`daemon-reload` + `enable` + `restart`s the unit, and waits up to 20 s for an
authed `GET /health` 200 *served by the unit's MainPID*. On failure it prints
the reason, the unit state and the last 20 journal lines, then stops and
disables the unit and relaunches the old ad-hoc command (detached, log in
`~/.local/state/hermes-mobile/adhoc-bridge.log`). If the unit is already
healthy on the port, it does nothing. Rehearse it on another port with
`SWAP_PORT`/`SWAP_UNIT`/`SWAP_DB`/`SWAP_TOKEN_FILE`.

### Deploys (A2)

The service never runs the working checkout (`~/hermes-mobile`, where lanes merge). It runs
`~/hermes-mobile-live`, a git worktree of the same repo, detached at a lightweight
`deploy-YYYYMMDD-HHMM` tag, with its own `bridge/.venv` (`uv sync --frozen`).
`bridge/deploy/deploy.sh <commit-ish>` checks the commit is on `main` (`HM_DEPLOY_BRANCH`), runs this
suite at that commit in a throwaway clone, tags it, moves the live worktree, syncs, and
**prints** the restart + health checks (it never restarts anything). `--rollback` = the
release live before the last deploy (recorded in `~/.hermes-mobile-deploy-state`), same steps; `--status` = running/live tag vs the branch HEAD
with the undeployed commits; `--dry-run` everywhere. Procedures: `docs/ops-runbook.md`
"Deploy"; one-time switch: `deploy/cutover.md`. `/agent/status` `bridge.tag` names the
running tag and `undeployed` compares with `HERMES_MOBILE_SOURCE_BRANCH` (`HERMES_MOBILE_SOURCE_REPO`).
`deploy.sh` reads the health token from a file and hands it to curl through a file
descriptor (`-H @<(…)`), never on the command line (`/proc/<pid>/cmdline` is world-readable).

User-unit limits, and what moving to the system unit later fixes:
- No ordering on `tailscaled.service`, because a user manager can't depend
  on system units. The restart loop covers it.
- It runs as the login user, so a bridge compromise can read the rest of
  `~` (`ProtectHome=read-only` blocks writes, not reads).
- No syscall filter or capability bounding. Those need a system unit.

### Hardening later: system unit (needs root)

`deploy/hermes-mobile-bridge.service` runs as the dedicated `hermes-mobile`
user, with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, and
`ReadWritePaths=/var/lib/hermes-mobile` (the SQLite dir only), plus a
syscall filter and an empty capability set. Not installed. It needs sudo,
which this box doesn't have passwordless. Stop and disable the user unit first,
since both bind :8643:

```sh
systemctl --user disable --now hermes-mobile-bridge
sudo useradd --system --no-create-home --shell /usr/sbin/nologin hermes-mobile
sudo mkdir -p /opt/hermes-mobile /etc/hermes-mobile /var/lib/hermes-mobile
sudo cp -r bridge /opt/hermes-mobile/ && (cd /opt/hermes-mobile/bridge && sudo uv sync --frozen --no-dev)
sudo cp bridge/deploy/bridge.env.example /etc/hermes-mobile/bridge.env    # edit BRIDGE_HOST
sudo install -m 0600 ~/.config/hermes-mobile/api_key /etc/hermes-mobile/hermes_api_key
sudo install -o hermes-mobile -m 0600 bridge/hermes-mobile.db /var/lib/hermes-mobile/bridge.db  # keeps paired devices
sudo cp bridge/deploy/hermes-mobile-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now hermes-mobile-bridge
```

### HTTPS

`tailscale serve` terminates TLS: `https://<box>.<tailnet>.ts.net:8443` →
`http://100.x.y.z:8643`. It is a background (`--bg`) config, stored in
tailscaled's state, so it survives tailscaled restarts and reboots.
(`tailscale serve status --json` shows no `Foreground` block; foreground
serves would vanish when their CLI exits.) Either unit is behind the same mapping
as long as it binds `100.x.y.z:8643`. The bridge itself never terminates TLS: see
"Security model".

## Known limitations

These are known and accepted for now (security review IDs in brackets):

- **[F13] Artifact files are resolved, then opened by path.** `ArtifactStore.resolve_file`
  resolves symlinks and checks containment, then `FileResponse` reopens the path, so a
  writer to the artifacts dir could swap in a symlink between the two. It matters only when
  the bridge runs as a different user with access the writer lacks (the system unit, where
  `ProtectHome` limits it). A fix would open with `O_NOFOLLOW` per component / `openat2`.
- **[F15] The default chat path (`HERMES_CHAT_PATH=session`) has no approval channel.**
  Whether Hermes then auto-denies or auto-runs a dangerous command is up to Hermes's own
  config. Use `HERMES_CHAT_PATH=runs` for approvals on the phone.
- **[F11] Device tokens never expire** (no idle timeout). Revoke lost devices; an admin can
  revoke any device, and a phone can unpair itself (`DELETE /devices/me`).
- **[F5] Weakening the approval rules sends no alert** to the other devices, and
  `approvals.mode: off` is still accepted from an admin device. Only admins can do it.
- **[F1] Without `HERMES_MOBILE_INTERNAL_TOKEN`, any local process can post to
  `/internal/notify`** (any kind but `approval`, which only the relay mints).
- **[F4] Artifacts can still save state without a user gesture**; it just no longer reaches
  the prompt unless `HERMES_MOBILE_ARTIFACT_STATE_PROMPT=1`.
- **[F9] Author-specific operations tooling** (`scripts/kd_*`, `scripts/kanban_dispatch.py`,
  `deploy/kd/*`, the background patch `--check`s of `<repo>/patches`) still ships in the
  tree; treat it as an example of one setup.
- **[F3] Behind a local reverse proxy (e.g. `tailscale serve` to a loopback bridge) every
  client has the proxy's address**, so the per-address `/pair` limit acts like a global one
  there (it still decays after 15 minutes).
- **[DR-7] Hermes's steer marker is forgeable** (upstream): its `[OUT-OF-BAND USER MESSAGE ...]`
  marker is a fixed string, so tool, web or file output containing it can pose as a steer.
- **[D1] Dependencies** were not audited online; run `pip-audit` (or `uv pip audit`) before a
  release.


## Hardening (28 Nov)

- **R1 Block rules enforced?** `/health` and `/agent/status` carry
  `rules: {enforced: true|false|null, state: enforced|no_rules|not_enforced|unknown, reason, deny_rules}`.
  `enforced` is `false` only when config.yaml has Block rules and a reachable Hermes lacks
  `features.approval_rules.deny` (S5 dropped, e.g. after `hermes update`); `null` when it
  can't be told (Hermes down, config unreadable). `/agent/status` then also lists
  `alerts: [{id: "rules_not_enforced", level: "red", title: "Block rules NOT enforced", detail}]`.
  The change into `not_enforced` sends ONE `alert` notification to every `default`-profile
  user; the last state is kept in `bridge_flags`, so neither repeated checks, an `unknown`
  blip nor a bridge restart re-alerts. Recovery and a second drop alert again. Counts
  only in logs and alerts (globs can be command text).
- **R5** In non-owned roots, delete/move of a folder is
  `403 folder_not_owned`, and of a page with a same-named sub-folder (`soup.md` + `soup/`)
  `403 page_has_subfolder`; a reorder in place still works. The owned root keeps the subtree
  behaviour. Trash purge is manual: `hermes-mobile wiki trash --older-than 30d [--dry-run]`.
- **U1 uploads** The sniffed type is stored and served. An image may be declared as any
  `image/*`, `application/octet-stream` or nothing (the picker re-encodes); a PDF as
  `application/pdf`, octet-stream or nothing. Everything else must match the bytes. Every
  415 logs `upload refused status=415 declared=<type> sniffed=<type>` (types only).
- **A1 crash reports** (the app reports its own crashes; app side in
  `app/modules/hermes-crash/README.md`).
  - `POST /diagnostics/crash` (device auth) `{id?, kind: native|js, app_version, version_code?,
    thread?, exception, message?, stack?, occurred_at}`; ≤ 32 KB (else `413 report_too_large`),
    bad fields `400 invalid_request`. `201 {stored: true, id, signature}`; a retried upload of
    the same `id` from the same device is `200 {stored: false, duplicate: true}`. Message,
    stack and thread are scrubbed again here (`crash.py`, same rules as the app, shared
    fixture `app/modules/hermes-crash/fixtures/scrub.json`); `occurred_at` is clamped to
    now. Stored in `crash_reports` (newest 200 rows kept, all users).
  - **Signature** = sha256(exception + top stack frame)[:16]. ONE `alert` notification
    ("Hermes Mobile crashed", exception class + version only) per signature per user per
    UTC day, via the notifications `dedupe_key` `crash:<signature>:<YYYY-MM-DD>`.
  - `GET /diagnostics/crashes?limit=` (≤ 100, default 50): this user's reports, newest
    first, `{id, kind, thread, app_version, version_code, exception, top_frame,
    occurred_at, received_at, signature}`: no message, no stack (those stay on the box).
  - `/agent/status` gains `crashes: {count_7d, count_24h, last: {app_version, exception,
    occurred_at} | null}` and, when `count_24h > 0`, the red alert
    `{id: "app_crashed", level: "red", title: "The app crashed", detail}`.
  - Logs: `crash stored device=… kind=… version=… sig=… duplicate=…` /
    `crash rejected device=… reason=too_large|invalid`. Never the exception, message or stack.
  - Reading a full report on the box:
    `sqlite3 ~/.local/share/hermes-mobile/hermes-mobile.db "SELECT datetime(occurred_at,'unixepoch'), app_version, kind, thread, exception, message, stack FROM crash_reports ORDER BY occurred_at DESC LIMIT 5"`.
