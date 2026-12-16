# screens: real-device screenshots of the main screens, dark and light

```bash
tools/screens/screens.sh <apk> <out-dir> [--keep]
```

Boots a throwaway emulator, pairs the APK (through its own Pair screen) to a throwaway demo
bridge full of fictional data, and writes 14 PNGs (1080×2400):

```
<out-dir>/{dark,light}-{chats,work,library,you,chat,inbox,launcher}.png
```

| Screen | What it shows |
| --- | --- |
| `chats` | Chats tab with Pulse: Needs you (an approval card + a blocked board task), Running (2 runs), Today cards |
| `work` | Work tab: needs-you, running runs with progress, Inbox items |
| `library` | Library tab: three HTML artifacts |
| `you` | You tab: bridge address, bridge/Hermes status, push status |
| `chat` | A chat with history (markdown list + table), a live run paused on an approval, and the approval card |
| `inbox` | Inbox (opened via `hermes://shortcut/inbox`) |
| `launcher` | Launcher (via `hermes://shortcut/launcher`) |

Exit: `0` all 14 written · `1` some screens missing (the rest are written; the log names them)
· `2` setup failed (nothing useful written). Typical run: 6–10 min (boot ~40–200 s depending on
host load). `--keep` leaves the emulator running for poking at; `SCREENS_KEEP_WORK=1` keeps the
temp dir (bridge log, certs). Knobs: `SCREENS_PORT` (emulator, default 5586, so it never
collides with `smoke-apk.sh`'s 5584), `SCREENS_BRIDGE_PORT` (default 8743), `SCREENS_AVD`,
`SCREENS_SETTLE` (seconds per screen, default 4), `SCREENS_BOOT_TIMEOUT`, `SCREENS_BOOT_SETTLE`.

Needs the same toolchain and AVD as `tools/smoke-apk.sh` (see `tools/smoke-apk/README.md`:
`hermes-smoke-35`, a Google APIs x86_64 image, `adb root`), plus `uv`, `openssl`, `python3`.

## What it never touches

- **No live bridge, no live Hermes, no real data.** `demo_bridge.py` runs the real bridge app
  (`create_app`) on a temp DB, but its Hermes upstream is an in-process `httpx.MockTransport`
  (no sockets) scripted with made-up chats, runs, jobs and artifacts. The kanban board is the
  test suite's in-process fake (`bridge/tests/fake_kanban.py`). Before importing the bridge it
  points `HOME`, `HERMES_HOME` and every `XDG_*` dir into the temp dir and drops
  `HERMES_API_KEY` & co. from its environment, so `~/.hermes` and `~/.config/hermes-mobile`
  can't be read or written. It listens on `127.0.0.1` only (the emulator's `10.0.2.2`).
- **No phone.** Every adb call is `adb -s emulator-$SCREENS_PORT`; the script refuses to start
  if that serial already exists.
- **Cleanup** (on any exit, including Ctrl-C): SIGTERM the demo bridge (KILL after 10 s),
  `adb emu kill` the emulator (then its own PID's children), `rm -rf` the temp dir (DB, certs,
  artifacts). Processes are stopped by PID, never by pattern. The AVD's userdata persists
  (like `smoke-apk.sh`, the app is uninstalled before install).

## How the seed data gets in

All through the bridge's own routes, as a second device of the same user ("Desk tablet"):
`POST /pair`; Inbox/Today items via `POST /internal/notify` (the internal app, as on-box cron
jobs do; `created_at` is then backdated in the temp DB so Today reads like a morning); board
tasks via `POST /kanban/tasks` + `/move` (one blocked with a question); two runs via
`POST /sessions/{id}/messages` with `HERMES_CHAT_PATH=runs`, read until the scripted
`approval.request` / `tool.started` and then dropped, so they live on detached, exactly as when
another device started them. That stream sends an app-style `X-Hermes-App` header, so the
bridge builds the approval card. The emulator app then pairs with a fresh code (from
`ready.json`), and sees the same user's Pulse.

The approval timeout is 30 min (`approvals.timeout` in the temp `config.yaml`), so the
countdown reads like a real one.

## https: why there is a throwaway CA, and why only on the emulator

A release APK will not talk to a plain-http bridge: the manifest has no
`usesCleartextTraffic` / network-security-config (Android's default for targetSdk ≥ 28 is no
cleartext), and the app itself refuses `http://` outside development builds
(`app/src/lib/api.ts`, `validateBridgeUrl` / APP-12). A release build also trusts **system**
CAs only (user-installed CAs are ignored without a network-security-config).

Options considered:

| Option | Verdict |
| --- | --- |
| Ship cleartext or a debug network-security-config in the app | No: weakens the shipped app |
| Screenshot a debug/dev build instead | Possible, but it isn't the APK users get (and Metro/dev menu differ) |
| Install the CA as a *user* CA | Doesn't work for a release build |
| `tailscale serve` with a real cert | Needs the tailnet and a real hostname; ties the harness to one box |
| **Add a throwaway CA to the emulator's system store, in memory** | **Used.** Nothing in the app changes |

How: the script makes a fresh CA + a server cert for `IP:10.0.2.2` (valid 2 days, in the temp
dir), and the demo bridge serves TLS with it. On the emulator (rooted Google APIs image) it
copies the conscrypt APEX's CA dir to a tmpfs, adds the CA, and bind-mounts that over
`/apex/com.android.conscrypt/cacerts` in init's and the zygotes' mount namespaces (Android 14+
reads system CAs from the APEX; apps fork from zygote, so the app launched afterwards sees
it). It's gone at the next boot; the AVD's system image is never written.

## Limits

- Needs a rooted Google APIs image (as `smoke-apk.sh`); a Google Play image can't `adb root`.
- Selectors survive restyles (verified on 1.22.2 and the Glass reskin build): Pair fields are
  found by their visible labels ("Bridge address", "Pairing code"), the button by its label,
  tabs by testID (`tab-<name>`, exposed as resource-id) or accessibility label. Pairing success
  is read from the demo bridge's DB (a second device), never from the screen. Screens that
  never go idle (Pulse ticks every second; Glass blurs) can't be dumped by uiautomator, so a
  tab that isn't found within a short try is tapped by position (4 tabs, bar at 94% of the
  height of the `pixel_6` AVD) and the log says so.
- On failure the script saves what was on screen: `<out-dir>/pair-missing.png`,
  `pair-fields.png` or `pair-failure.png`.
- On a loaded host the emulator is slow: `input text` can drop keys (the Pair fields are read
  back and retyped), System UI may ANR (`hide_error_dialogs` is set; a leftover dialog is
  dismissed with Wait), and the network can lag right after boot (pairing is retried 5×,
  each try waits up to 60 s).
- Times shown are the emulator's clock and timezone (UTC); the status bar is System UI demo
  mode (09:41, full signal, no notification icons).
- Content is whatever `demo_bridge.py` seeds: edit its data block to change what's on screen.
  Chats tab shows Pulse; the chat list itself is below the fold.
- No push: the demo bridge's sender is a no-op, and the You tab shows "No distributor".
