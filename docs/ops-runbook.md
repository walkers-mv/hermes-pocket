# Hermes Mobile bridge: ops runbook (my-box)

The bridge is the systemd **user** unit `hermes-mobile-bridge.service` (user
`<user>`, linger on), listening on `100.x.y.z:8643`. Phones reach it
through `tailscale serve` at `https://<box>.<tailnet>.ts.net:8443`. It talks
to the Hermes gateway (user unit `hermes-gateway.service`) on `127.0.0.1:8642`.
Details are in `bridge/README.md` under "Running under systemd".

**A2 (after the one-time cutover in `bridge/deploy/cutover.md`):** the service runs
`~/hermes-mobile-live/bridge`, a worktree detached at a `deploy-*` tag, never
the working checkout `~/hermes-mobile` that lanes merge into. Merging into
`main` changes nothing live until a **Deploy** (below). State (DB, uploads,
config backups, patch-check tmp) is in `~/.local/share/hermes-mobile/`; the code dir is
read-only to the service. Until the cutover is done, the old layout (code + DB in
`~/hermes-mobile/bridge`) still applies.

Run commands as `<user>`, from `~/hermes-mobile/bridge` (scripts and the CLI
via `uv run`). No sudo needed.

```sh
cd ~/hermes-mobile/bridge
AUTH() { printf 'Authorization: Bearer %s\n' "$(cat ~/.config/hermes-mobile/healthcheck_token)"; }
# the read-only ops-healthcheck monitoring token (see "Healthcheck token"), handed to
# curl as `-H @<(AUTH)`: through a file
# descriptor, never on the command line (argv is readable by every local user)
```

## Check it

```sh
systemctl --user status hermes-mobile-bridge --no-pager      # active (running)? NRestarts?
ss -ltnp 'sport = :8643'                                     # owned by the unit's MainPID?
curl -s -H @<(AUTH) http://100.x.y.z:8643/health
curl -s -H @<(AUTH) https://<box>.<tailnet>.ts.net:8443/health   # the phone's path
tailscale serve status                                       # :8443 -> http://100.x.y.z:8643
```

A healthy `/health` looks like `{"status":"ok", "upstream":{"reachable":true,...},
"credential":"monitor"}`. `401` means the token is bad (see "Healthcheck token");
`403 monitor_scope` means a monitoring token was used on a route other than
`GET /health` / `GET /agent/status`. `"status":"degraded"` or
`reachable:false` means Hermes is down; check `systemctl --user status hermes-gateway`.
`hermes-mobile-bridge.service` restarting over and over usually means the Tailscale IP
isn't up (`tailscale ip -4`) or something else holds :8643.

`bridge/deploy/swap-to-systemd.sh --check` is a no-change preflight that
checks all of the above in one go.

## Restart it

```sh
systemctl --user restart hermes-mobile-bridge
```

This drops in-flight SSE streams. The phone reconnects, and the upstream
Hermes run is cancelled when its stream closes. After editing the unit (A2: install it
from the LIVE checkout, so it matches the code it runs):
`install -m 644 ~/hermes-mobile-live/bridge/deploy/hermes-mobile-bridge.user.service ~/.config/systemd/user/hermes-mobile-bridge.service && systemctl --user daemon-reload && systemctl --user restart hermes-mobile-bridge`.
After editing `~/.config/hermes-mobile/bridge.env` or `api_key`: restart only.
A code change goes live only through **Deploy** below, then a restart.

## Deploy (A2)

The owner's call, queued by t4. `deploy.sh` never restarts anything; it prints the commands.

```sh
cd ~/hermes-mobile
bridge/deploy/deploy.sh --status                 # what runs vs main (+ undeployed commits)
bridge/deploy/deploy.sh --dry-run main   # the plan, changes nothing (skips the suite)
bridge/deploy/deploy.sh main             # or any commit-ish ON main
```

A deploy (1) refuses a commit that isn't on `main`, (2) runs the whole bridge
suite at that commit in a throwaway clone (`uv sync --frozen` + `pytest`; about a minute),
(3) tags it `deploy-YYYYMMDD-HHMM` (lightweight, in `~/hermes-mobile`; an existing
`deploy-*` tag on that commit is reused), (4) moves `~/hermes-mobile-live` (detached) to
the tag, (5) `uv sync --frozen` in `~/hermes-mobile-live/bridge`, then (6) prints the
restart command and post-restart checks. Run those:

```sh
systemctl --user restart hermes-mobile-bridge
systemctl --user is-active hermes-mobile-bridge
curl -fsS -H @<(AUTH) http://100.x.y.z:8643/health
bridge/deploy/deploy.sh --status                 # running = live = the new tag; undeployed: none
```

Between steps 4 and the restart the service keeps running the old code it loaded
(`--status` says `RESTART PENDING`). Exit codes: 0 = moved + synced (restart pending);
1 = failed with nothing live changed (suite red, or a sync failure that was restored);
2 = refused (not on the branch, dirty live checkout, no live checkout yet, bad args);
3 = the sync failed and restoring failed: **don't restart**, see `bridge/deploy/cutover.md`
"If deploy.sh exits 3". Never edit `~/hermes-mobile-live` by hand: deploy.sh refuses a
dirty live checkout.

## Roll back a deploy

```sh
bridge/deploy/deploy.sh --dry-run --rollback     # shows current tag -> previous tag
bridge/deploy/deploy.sh --rollback               # same steps (branch check, suite, sync)
systemctl --user restart hermes-mobile-bridge    # then the checks above
```

"Previous" = the release that was live before the last deploy, from the deploy state file
`~/.hermes-mobile-deploy-state` (next to `~/hermes-mobile-live`; `HM_DEPLOY_STATE` overrides;
`--status` prints it as `previous`). Every successful deploy records the commit/tag it moved
off, so redeploying an older, already-tagged commit and then rolling back returns to the one
just left (P2-2). Rolling back twice goes back two deploys; a rollback itself is not recorded.
deploy.sh refuses to roll back if the record's `current` doesn't match the live checkout
(moved by hand). With no state file yet it falls back to the newest `deploy-*` tag older
than the live one, and starts the record. To go to a specific older release instead:
`bridge/deploy/deploy.sh deploy-YYYYMMDD-HHMM` (a tag is a commit-ish). The DB is not
rolled back: schema changes are additive (`Store._migrate`), so older code runs on a
newer DB.

## Deploy status

`bridge/deploy/deploy.sh --status` prints `main`'s HEAD, the live checkout's
commit + tag, the running commit (from `/agent/status`, with the healthcheck token;
"unknown" if unreachable) and the commits on `main` that aren't running. The
Agent tab shows the same: `/agent/status` `bridge.tag`, and `bridge.undeployed` is true
when the running commit != `main` HEAD in `~/hermes-mobile` (read from `.git`,
never written).

The Agent tab's patch list (A8) comes from a background check (~2 s after start-up, then
every 10 min), so the tab answers at once; `patch_check.checked_at` says when it last ran.
`POST /agent/status/recheck` forces one (202 if one is already running).

Do **not** restart `hermes-gateway` to fix the bridge. It serves other platforms too.

## Read the logs and the run log

```sh
journalctl --user -u hermes-mobile-bridge -f                  # live
journalctl --user -u hermes-mobile-bridge --since '1 hour ago' --no-pager
journalctl --user -u hermes-mobile-bridge -b --no-pager | grep 'stream end'   # turns this boot
```

Log lines are metadata only (method, path, status, ms, session/run ids). They
never contain message text or tool args. The per-turn **run log** lives in SQLite:

```sh
# sqlite3 CLI isn't installed on the box; this opens the DB read-only.
# A2: ~/.local/share/hermes-mobile/hermes-mobile.db (before the cutover: bridge/hermes-mobile.db)
python3 - <<'EOF'
import os, sqlite3
c = sqlite3.connect("file:" + os.path.expanduser("~/.local/share/hermes-mobile/hermes-mobile.db") + "?mode=ro", uri=True)
for r in c.execute("""SELECT id, session_id, run_id, status, first_delta_ms, event_count,
                             datetime(started_at,'unixepoch','localtime')
                        FROM runs ORDER BY id DESC LIMIT 20"""):
    print(*r, sep="\t")
EOF
```

To map a phone error to a Hermes run, use its `X-Bridge-Run-Row` header, `run_id`,
or `session_id`; the query is under "Reverse-mapping" in `bridge/README.md`.

## Rotate a device token

Tokens can't be re-issued in place. Revoke the device and pair it again:

```sh
uv run hermes-mobile devices list                 # find the id (`*` = admin user)
uv run hermes-mobile devices revoke <id>          # takes effect on its next request
uv run hermes-mobile pair --user alice            # 10-min, single-use code -> enter in the app
```

A phone can also unpair itself (the app's Unpair calls `DELETE /devices/me`), and an
admin's phone can revoke another user's device. A NEW user needs its own `--profile`
(or `--profile default --share-default-profile`); `--admin` makes or promotes an admin.

## Healthcheck token

Monitoring (the checks above, `deploy.sh --status`, `swap-to-systemd.sh`) uses a
**read-only monitoring token** (`hmon_…`), not a device: it belongs to no user, can call
only `GET /health` and `GET /agent/status` (403 `monitor_scope` everywhere else), and
those answer it without any user, profile, device, model, jobs or crash details.

```sh
F=~/.config/hermes-mobile/healthcheck_token
uv run hermes-mobile monitor-token rotate ops-healthcheck --create --token-file $F  # mint / rotate (mode 600, never printed)
uv run hermes-mobile monitor-token list
uv run hermes-mobile monitor-token check --token-file $F    # exit 0 monitor, 3 = full-privilege device token
uv run hermes-mobile monitor-token revoke ops-healthcheck
```

Rotation takes effect at once (the old secret gets 401). Without `--token-file` the
token is printed once on stdout.

**Migrating an old full-privilege `ops-healthcheck` device.** Older
`swap-to-systemd.sh` runs paired a *device* named `ops-healthcheck` under an existing
user (maybe the admin), so `$F` can do anything that user can. It keeps working, but
`deploy.sh --status`, `swap-to-systemd.sh` and `monitor-token check` warn about it.
To migrate (after deploying a bridge with R7):

```sh
uv run hermes-mobile monitor-token rotate ops-healthcheck --create --token-file $F   # replaces $F
curl -fsS -H @<(AUTH) http://100.x.y.z:8643/health    # 200 with "credential":"monitor"
uv run hermes-mobile devices list                     # find the old ops-healthcheck device
uv run hermes-mobile devices revoke <id>
```

If the **Hermes API key** changes (`API_SERVER_KEY` in `~/.hermes/.env`), refresh the copy
without echoing it, then restart:

```sh
( umask 077; grep -m1 '^API_SERVER_KEY=' ~/.hermes/.env | cut -d= -f2- | tr -d '\r\n' \
    > ~/.config/hermes-mobile/api_key )
systemctl --user restart hermes-mobile-bridge
```

## After a reboot

Nothing should be needed: linger starts the user manager at boot,
`default.target` pulls in the bridge, and `tailscale serve` config persists
in tailscaled's state. To confirm:

```sh
loginctl show-user <user> -p Linger                    # Linger=yes
systemctl --user is-enabled hermes-mobile-bridge        # enabled
systemctl --user status hermes-mobile-bridge hermes-gateway --no-pager
tailscale status | head -3 && tailscale serve status    # :8443 mapping still there
```

If the bridge is in a restart loop right after boot, it is usually waiting for
`tailscaled` to bring `100.x.y.z` up. It retries every 3 s indefinitely.
If `tailscale serve status` is empty, re-add the mapping (the only change here
that needs care): `tailscale serve --bg --https=8443 http://100.x.y.z:8643`.

## After `hermes update`

Updating Hermes replaces its site-packages, which drops all four local patches
(cancel-on-disconnect, S1, S4, S5). Without S5, Block rules silently stop being
enforced: the bridge now flags that (`/health` `rules.enforced: false`, a red
"Block rules NOT enforced" item on the Agent tab, one push alert per change).

**Update with the guarded script, never bare `hermes update`:**

```sh
patches/hermes-update.sh --dry-run        # prints the plan, changes nothing
patches/hermes-update.sh --yes            # args after the flags go to `hermes update`
systemctl --user restart hermes-gateway   # YOUR step, only after the script exits 0 (or 1)
```

It records `hermes --version`, runs `hermes update`, re-applies the patches **in
order** (cancel → S1 → S4 → S5) and runs every `--check`. On any failure it
reinstalls the recorded version (`uv tool install hermes-agent==<ver> --force
--python 3.13`, how this box installs it), re-applies and re-checks, and says what failed.
It never restarts the gateway. Exit codes:

| exit | meaning | gateway restart |
| --- | --- | --- |
| 0 | updated (or already current), all four patches applied + checked | needed to load the new code |
| 1 | update failed, rolled back to the recorded version, patches re-applied + checked | optional (same version) |
| 2 | refused before changing anything (bad args, not a uv-tool install, version unreadable) | no |
| 3 | **rollback failed**: Hermes on disk is in an unknown state | **NO**: the running gateway still has the old patched code loaded; fix by hand (below) first |

It refuses anything but a uv-tool ("Install method: pip") install: on a git-checkout
install `hermes update` restarts every gateway itself (`hermes_cli/main.py`), before
the patches are back. On this box `hermes update` runs `uv tool upgrade hermes-agent`,
which respects the install pin (`hermes-agent==0.19.0` in uv-receipt.toml), so it
stays on 0.19.0 until the pin changes. Every patch script also refuses any version
but 0.19.0, so a real version bump means re-deriving the patches first; the guarded
script will roll back until then.

**By hand** (exit 3, or to debug): each script refuses on a version or hash mismatch
instead of guessing. S4 refuses unless cancel and S1 report "applied"; S5 refuses unless
cancel, S1 and S4 do; steer refuses unless all four do; profile-confirm refuses unless all five do;
approval-binding refuses unless all six do.

```sh
uv tool install hermes-agent==0.19.0 --force --python 3.13   # back to the known version
patches/apply-hermes-cancel-on-disconnect.sh                # idempotent; --check reports only
patches/apply-hermes-session-rewind-compress.sh             # S1: rewind, compress, fork marker
patches/apply-hermes-run-toolsets.sh                        # S4: per-request toolsets on /v1/runs
patches/apply-hermes-approval-rules.sh                      # S5: command_denylist + live allow/deny
patches/apply-hermes-steer.sh                               # steer: POST /v1/runs/{id}/steer
patches/apply-hermes-profile-confirm.sh                     # R3: X-Hermes-Profile on every response
patches/apply-hermes-approval-binding.sh                    # R1: approvals answered by approval_id only
for s in patches/apply-hermes-*.sh; do "$s" --check; echo "$s $?"; done   # all must be 0
systemctl --user restart hermes-gateway
```

`--check` exit codes: 0 = applied, 3 = would apply cleanly, 1 = refused (mismatch).
To back out, revert in **reverse** order (approval-binding, then profile-confirm, then steer, then S5, then S4, then S1).
Without approval-binding the bridge refuses every approval answer (`409 approval_binding_unavailable`,
`/health` `approvals.bound: false`), so phone approvals stop working until it is re-applied. S4's `--revert`
refuses while S5 is applied. S5's `--revert` does NOT check for steer: revert steer first.
`patches/hermes-update.sh` re-applies all seven in this order (its patch list is pinned by
`bridge/tests/test_hermes_update.py`).

Then verify: `/v1/capabilities` lists `session_rewind`, `session_compress`,
`run_toolsets`, `run_steer`, `run_approval_binding` and `approval_rules: {deny: true, live_reload: true}`,
`curl -si -H "Authorization: Bearer $KEY" http://127.0.0.1:8642/p/default/health` shows
`X-Hermes-Profile: default` (profile-confirm; non-default profiles need it),
`GET /v1/approval-patterns` answers 200, and the bridge's `/health` shows
`rules.enforced` true and `approvals.bound` true. If a script refuses after an update, upstream changed the code it
mirrors. Don't force it: re-derive the patch, or check whether upstream merged the
feature (`docs/upstream-session-rewind-compress.md`, `docs/upstream-run-toolsets.md`, `docs/upstream-approval-rules.md`).
Also check `model_routes` under `platforms.api_server.extra` in `~/.hermes/config.yaml`
(the `/model` choices) survived.

## Wiki trash

The wiki is off unless `HERMES_MOBILE_WIKI_ROOTS` is set (see `bridge/README.md` "Roots").
Deleting a page moves it to `<owned root>/.trash/<root>/<epoch>-<name>/` (e.g. `~/notes/.trash/…`). Nothing purges it
automatically. To purge by hand (prints counts only, never names):

```sh
hermes-mobile wiki trash --older-than 30d --dry-run
hermes-mobile wiki trash --older-than 30d
```

## App release checklist (A1 gate)

A release APK is published (copied to the `:8444` artifacts dir, announced, installed on the
phone) **only after `tools/smoke-apk.sh` exits 0 on that exact file**. Jest and JVM tests pass on
crashes that only a real R8 release build on Android shows (1.11.0 launch crash, the 1.4.0–1.11.0
push crash); this gate catches both. Details: `tools/smoke-apk/README.md`.

1. Build on EAS (never a local `assembleRelease`); download the APK.
2. Verify it as usual (signer, versionCode, permissions diff, no firebase/gms).
3. Smoke it, on the box, from a checkout that has `tools/smoke-apk.sh`:
   ```bash
   tools/smoke-apk.sh ~/hermes-mobile/artifacts/hermes-mobile-<v>.apk 2>&1 | tee /tmp/smoke-<v>.txt
   # want the last line: SMOKE PASS: ... and exit 0 (about 2-4 min: boot 45-105 s cold)
   ```
   - Exit `1` = FAIL: the crash is printed. Do not publish; fix and rebuild.
   - Exit `2` = the gate didn't run (boot timeout, setup). Not a pass: fix and re-run.
   - It only uses its own emulator (`emulator-5584`) and never touches the phone. Don't run
     two at once on the same `SMOKE_PORT`.
4. Publish. Then confirm on the phone as before (`adb logcat -b crash` clean, incl. a test push).

## Swap from a hand-started bridge (one-off)

`BRIDGE_HOST=100.x.y.z deploy/swap-to-systemd.sh` (required: the script is a template;
`HC_USER` is no longer used) mints the read-only `ops-healthcheck` monitoring token if
needed, stops whatever `hermes-mobile serve` owns :8643,
enables and starts the unit, and waits 20 s for an authed 200. If the check fails,
it rolls back to the ad-hoc process. It is safe to re-run. Live phone streams drop
for a few seconds during the swap.

---

# ntfy push server (N2, decided D5)

**Status: LIVE since 2026-11-27 22:05 on v2.38.1** (the owner waived the two-week rule by 3 days). Unit enabled, `:8446` served, phone user `alice` (password only in the owner's password manager; the box keeps just the hash in `user.db`. To reset: `NTFY_PASSWORD=… ntfy user --config ~/.config/ntfy/server.yml change-pass alice`), bridge `HERMES_MOBILE_PUSH_ORIGINS` set. **Go-live uses ntfy v2.38.1 or later**, not the tested 2.37.2:
2.38.1 (released 2026-11-16) fixes a denial-of-service bug that anyone able to publish can trigger. Under the
two-weeks-old dependency rule it's eligible from **30 Nov**. Until the bridge has
`HERMES_MOBILE_PUSH_ORIGINS` set (step 5 below), it only logs pushes, even with ntfy up.

Self-hosted [ntfy](https://ntfy.sh) is the UnifiedPush distributor's server. It runs as the
systemd **user** unit `ntfy.service` (user `<user>`, linger on, no root). It listens on
`127.0.0.1:2586` **only**. The tailnet reaches it through `tailscale serve` at
**`https://<box>.<tailnet>.ts.net:8446`**, which is ntfy's `base-url` and the origin
that N1's bridge sender must allow. Pushes carry only `{event_id, kind}`, and the phone
fetches the content from the bridge. **Limitation (accepted with D5):** a push arrives
only while the phone's Tailscale is connected. Missed pushes wait in ntfy's 12 h cache
and arrive on reconnect.

| What | Where |
| --- | --- |
| Binary | `~/toolchains/ntfy/ntfy_2.38.1_linux_amd64/ntfy`; `~/toolchains/ntfy/current` points to it (2.37.2 is kept for rollback). Tarball + `checksums.txt` in `~/toolchains/ntfy/dl-<v>/`. |
| Pin | **Live: v2.38.1** (released 2026-11-16), `ntfy_2.38.1_linux_amd64.tar.gz` sha256 `9727d45e5da86c3f338f0f329044485bddde76f3fbbbc3f9e695c14776f09c32`, matches `checksums.txt` and GitHub's digest; smoke test ALL PASS. **Tested so far: v2.37.2** (released 2026-11-04; the newest release at least 2 weeks old on 2026-11-27). `ntfy_2.37.2_linux_amd64.tar.gz` sha256 `e67f53d7fbed529b83faf3993b584110921ef3567b0ac0b033c6910879a4ffd1`, which matches both the release's `checksums.txt` and GitHub's asset digest. |
| Config (repo) | `bridge/deploy/ntfy/server.yml` |
| Config (live) | `~/.config/ntfy/server.yml` (0600). The unit reads this copy, so edits in a worktree never touch the live server. |
| Unit (repo / live) | `bridge/deploy/ntfy/ntfy.user.service` → `~/.config/systemd/user/ntfy.service` |
| Data | `~/.local/share/ntfy/cache.db` (message cache, 12 h) and `~/.local/share/ntfy/user.db` (users and ACL). This is the unit's only writable path. |
| Logs | journald: `journalctl --user -u ntfy`. At `info`, ntfy logs startup only, never message bodies. |
| Ports | `127.0.0.1:2586` (ntfy) and tailnet `:8446` (tailscale serve). `2587` is reserved for the smoke test. |

### Access policy (and the UnifiedPush exception)

- `auth-default-access: deny-all`. With no login, nothing can be read or written.
- **`everyone:up*:wo`** (in `server.yml`, declarative). UnifiedPush requires the
  *application server* (our bridge) to publish to the endpoint topic **without a login**,
  and all UnifiedPush topics start with `up`. Sources: ntfy `docs/config.md` "Example:
  UnifiedPush", and unifiedpush.org's "ntfy → Restricting Access with ACL" (Step 4).
  Anonymous access is **write-only**: anyone who can reach the server can publish to an
  `up…` topic whose name they already know, but cannot subscribe, read or list. Topic
  names are random secrets, and only tailnet devices can reach the server.
- **One ntfy user per phone owner** (e.g. `alice`) with `up*` **read-only**. The phone's
  ntfy app logs in as this user to subscribe. Users are created with the CLI at go-live,
  so no password or hash is ever in the repo.
- No web UI (`web-root: disable`), no sign-up or login API, no reservations, no
  attachments, no e-mail, web push, Firebase or upstream.
  *Side effect, from the source (`server/server.go:917`):* `GET /<topic>?up=1`
  (UnifiedPush endpoint *discovery*, used by Matrix-style gateways) sits behind
  `ensureWebEnabled`, so it returns 404. N1 must not depend on it. Publishing,
  including `POST ?up=1`, works.
- `behind-proxy: true`, so rate limits are per tailnet device (taken from tailscale serve's
  `X-Forwarded-For`), not shared by everyone at 127.0.0.1. The default limits are well
  above the expected push volume. `visitor-subscriber-rate-limiting` stays off; if it
  were on, UP publishes would need a live subscriber.

### Test it without touching anything live

```sh
bash bridge/deploy/ntfy/smoke-test.sh        # expects "ALL PASS"
```

The script runs the pinned binary with `server.yml` on scratch port 127.0.0.1:2587,
using a `mktemp` cache and auth DB. It checks: anonymous publish to `up*` → 200; the
phone user's JSON-stream subscriber receives it; WebSocket subscribe → 101; anonymous
read of `up*` → 403; any non-`up` topic → 403 both ways; the phone user can't publish
(read-only) → 403; a wrong password → 401; web UI → 404; the only socket is
`127.0.0.1:2587`; the log has no payload or password. Then it stops the server.
Unit syntax: `cp bridge/deploy/ntfy/ntfy.user.service /tmp/x/ntfy.service && systemd-analyze --user verify /tmp/x/ntfy.service`.

## Go live (t4 / the owner; one-off)

Run from the checkout that has `bridge/deploy/ntfy/` (after it's merged:
`~/hermes-mobile/bridge`).

```sh
# -1. the go-live binary (on/after 30 Nov): fetch + checksum + extract per "Upgrading the
#     binary" below, but there's no unit yet, so instead of restarting just repoint the symlink:
V=2.38.1                                             # or the newest release >= 2 weeks old
ln -sfn ntfy_${V}_linux_amd64 ~/toolchains/ntfy/current
~/toolchains/ntfy/current/ntfy --help | head -1      # runs; `readlink ~/toolchains/ntfy/current` = ntfy_${V}_linux_amd64

# 0. preflight: binary checksum, ports free, nothing served on 8446 yet
( cd ~/toolchains/ntfy/dl-$V && sha256sum -c --ignore-missing checksums.txt )
ss -ltn | grep -E ':(2586|8446) ' && echo "BUSY, stop here" || echo "ports free"
tailscale serve status | grep -q ':8446' && echo "8446 already served, stop here"
bash deploy/ntfy/smoke-test.sh                       # ALL PASS

# 1. install config + unit (does not start anything)
install -d -m 700 ~/.config/ntfy ~/.local/share/ntfy
install -m 600 deploy/ntfy/server.yml ~/.config/ntfy/server.yml
install -m 644 deploy/ntfy/ntfy.user.service ~/.config/systemd/user/ntfy.service
systemctl --user daemon-reload

# 2. start it (creates user.db + cache.db), then enable for boot
systemctl --user enable --now ntfy
systemctl --user status ntfy --no-pager              # active (running)
ss -ltnp 'sport = :2586'                             # 127.0.0.1:2586 ONLY, owned by ntfy

# 3. create the phone user (prompts for a password: pick a long random one and keep it
#    in your password manager; the phone needs it once)
N=~/toolchains/ntfy/current/ntfy; C=~/.config/ntfy/server.yml
$N user   --config $C add --role=user alice
$N access --config $C alice 'up*' read-only
$N access --config $C            # expect: alice ro up*; * wo up* (server config); no other access

# 4. publish it on the tailnet (own HTTPS port; do NOT touch /, 8443, 8444, 8445)
tailscale serve --bg --https=8446 http://127.0.0.1:2586
tailscale serve status                               # :8446 -> http://127.0.0.1:2586, tailnet only

# 5. point the bridge at it. Without this line the bridge keeps its no-op LogSender. A
#    bridge restart is needed (the owner's OK, as for any bridge restart).
grep -q '^HERMES_MOBILE_PUSH_ORIGINS=' ~/.config/hermes-mobile/bridge.env \
  || echo 'HERMES_MOBILE_PUSH_ORIGINS=https://<box>.<tailnet>.ts.net:8446' >> ~/.config/hermes-mobile/bridge.env
systemctl --user restart hermes-mobile-bridge
journalctl --user -u hermes-mobile-bridge -n 30 --no-pager | grep -i origin_rejected   # expect nothing
```

### Verify (from the box; repeat from a laptop on the tailnet if you like)

```sh
U=https://<box>.<tailnet>.ts.net:8446
curl -s $U/v1/health                                             # {"healthy":true,...}
T=upVerify$(head -c 32 /dev/urandom | tr -dc a-z0-9 | head -c 6)
curl -s -o /dev/null -w '%{http_code}\n' -d '{"event_id":"verify","kind":"test"}' $U/$T   # 200
curl -s -u alice "$U/$T/json?poll=1&since=all"                   # prompts; shows the message
curl -s -o /dev/null -w '%{http_code}\n' "$U/$T/json?poll=1"     # 403 (anon can't read)
curl -s -o /dev/null -w '%{http_code}\n' -d x $U/not-up          # 403
ss -ltnp | grep ntfy                                             # only 127.0.0.1:2586
journalctl --user -u ntfy -n 20 --no-pager                       # startup lines, no bodies
```

**Bridge → ntfy → phone, end to end** (after "Phone setup" below, once Hermes Mobile has
registered; this repeats N1's delivery check, which was only proven on 2.37.2):

```sh
# a test notification for alice through the bridge's internal listener (--internal-port 8644;
# /internal/* is a 404 on the main :8643 listener). If HERMES_MOBILE_INTERNAL_TOKEN is set, add
#   -H @<(printf 'Authorization: Bearer %s\n' "$(cat ~/.config/hermes-mobile/internal_token)")
curl -s -X POST http://127.0.0.1:8644/internal/notify -H 'Content-Type: application/json' \
  -d '{"user":"alice","kind":"alert","title":"Push test","body":"ntfy go-live check","data":{}}'
journalctl --user -u hermes-mobile-bridge -n 20 --no-pager | grep 'push '
#   want: push sent sender=unifiedpush ... status=200 (or 201), and a notification on the phone.
#   push skipped ... reason=no_endpoint  = the phone hasn't registered yet (open the app once).
#   push not_sent sender=log             = step 5 didn't take (env line missing / no restart).
```

### Rollback

```sh
# bridge first, so it stops pushing (back to the no-op LogSender):
sed -i '/^HERMES_MOBILE_PUSH_ORIGINS=/d' ~/.config/hermes-mobile/bridge.env && systemctl --user restart hermes-mobile-bridge
tailscale serve --https=8446 off           # removes ONLY the 8446 entry; never `tailscale serve reset`
systemctl --user disable --now ntfy
rm ~/.config/systemd/user/ntfy.service && systemctl --user daemon-reload
# optional, to wipe state: rm -r ~/.local/share/ntfy ~/.config/ntfy
```

Nothing else depends on ntfy until N1 is deployed. After that, a rollback just means
the bridge's pushes fail (and get logged). Chat, streaming and the Inbox still work.

## Day-to-day

```sh
systemctl --user status ntfy --no-pager
systemctl --user restart ntfy            # subscribers reconnect by themselves; cached messages kept
systemctl --user stop ntfy / start ntfy
systemctl --user reload ntfy             # SIGHUP: re-reads parts of the config (e.g. log-level)
journalctl --user -u ntfy -f
```

After editing `bridge/deploy/ntfy/server.yml`: run `install -m 600 deploy/ntfy/server.yml ~/.config/ntfy/server.yml && systemctl --user restart ntfy`.
After editing the unit: `install -m 644 …ntfy.user.service ~/.config/systemd/user/ntfy.service && systemctl --user daemon-reload && systemctl --user restart ntfy`.

### Rotate auth

```sh
N=~/toolchains/ntfy/current/ntfy; C=~/.config/ntfy/server.yml
$N user --config $C change-pass alice    # then update the password in the phone's ntfy app
$N user --config $C del alice            # lost phone: kills its subscription at once
$N user --config $C list
```

Changing the password or deleting the user refuses new logins at once. It is not proven
that this drops a subscription that's already open, so run `systemctl --user restart ntfy`
to force every client to log in again. A
leaked **endpoint URL** (an `up…` topic) only lets someone send content-free pushes to
that phone. To kill one, unregister and re-register UnifiedPush in the app (N3), which
creates a new topic. Then the bridge replaces the stored endpoint. The anonymous
`up*:wo` rule lives in `server.yml`, not the DB. Change it there and restart.

### Upgrading the binary

Download the new `ntfy_<v>_linux_amd64.tar.gz` and `checksums.txt` into a fresh
`~/toolchains/ntfy/dl-<v>/` (`gh release download v<v> -R binwiederhier/ntfy -p
'ntfy_<v>_linux_amd64.tar.gz' -p checksums.txt`). Run `sha256sum -c --ignore-missing
checksums.txt`, extract into `~/toolchains/ntfy/`, run the smoke test with
`NTFY_BIN=~/toolchains/ntfy/ntfy_<v>_linux_amd64/ntfy`, then
`ln -sfn ntfy_<v>_linux_amd64 ~/toolchains/ntfy/current && systemctl --user restart ntfy`.
Roll back by pointing the symlink at the old directory again.

## Phone setup (the owner, after go-live)

1. Make sure Tailscale is installed and connected on the phone. Pushes only arrive
   while it's on.
2. Install **ntfy** (`io.heckel.ntfy`) from F-Droid or Google Play.
3. Open it and allow notifications. When it asks about battery optimisation, choose
   **don't optimise / unrestricted**, so it keeps its connection in doze.
4. Settings → **Default server** → `https://<box>.<tailnet>.ts.net:8446`.
5. Settings → **Manage users** → **Add user**: server
   `https://<box>.<tailnet>.ts.net:8446`, username `alice`, and the password from go-live
   step 3.
6. That's it for now. Hermes Mobile registers with ntfy as its UnifiedPush distributor
   once the N3 APK ships. Until then, no subscription appears in the ntfy app; that's
   expected. (Optional check: add a subscription to any `up…` test topic on that server,
   then run the Verify `curl` publish. A notification should appear. Delete the
   subscription afterwards.)

Menu labels can vary slightly between ntfy app versions. What matters is the
default-server URL and a user for that server.

### Troubleshooting push (learned at go-live, 27 Nov)
- Bridge log `push_token rejected … reason=origin_not_allowed` and ntfy shows 0 visitors: the ntfy app made
  the UnifiedPush channel on another server (usually `ntfy.sh`, created before the default server changed).
  In ntfy, delete that entry, check Settings → Default server, force-stop Hermes Mobile, reopen, Retry.
- ntfy app errors always say `WebSocket upgrade failed with HTTP <n>`; the number is the cause. **401** = wrong password (re-add the user; passwords are now `xxxx-xxxx-…`, no lookalike characters). To see which, `sed -i 's/^log-level:.*/log-level: debug/' ~/.config/ntfy/server.yml && systemctl --user reload ntfy`, read `journalctl --user -u ntfy`, then set it back to "info" and reload.
- ntfy app error `WebSocket upgrade failed with HTTP 403`: it connected **without** the user (anonymous WS is
  403 by design; a wrong password is 401). Check Manage users has the exact server URL, and there are no
  non-`up…` subscriptions on this server.
