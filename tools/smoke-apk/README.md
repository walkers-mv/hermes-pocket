# smoke-apk: release APK smoke gate (A1)

`tools/smoke-apk.sh <apk> [--keep]` boots a headless x86_64 emulator, installs the release
APK, launches it, simulates a UnifiedPush ping, and fails on any crash entry for the app (package read from the APK, or `SMOKE_PACKAGE`)
in `logcat -b crash`. It exists because two crashes only showed on a real R8-minified release
build on Android, and jest/JVM tests passed both times:

| Release | Crash | Where the gate catches it |
| --- | --- | --- |
| 1.11.0 | `NoSuchMethodException androidx.work.impl.WorkDatabase_Impl.<init>` (R8 stripped WorkManager's Room constructor) | launch |
| 1.4.0–1.11.0 | `PatternSyntaxException` in hermes-push `Payload.PING` (Android ICU rejects a bare `}`) → `ExceptionInInitializerError` | simulated push |

Proof runs: `docs/evidence/smoke-apk/` (1.11.0 FAIL at launch, 1.10.0 FAIL on push, 1.11.3 PASS).

## Exit codes

- `0` PASS: launched, alive after 20 s, push handled (a `HermesPush` line was logged), no crash.
- `1` FAIL: a crash-buffer entry for the app, or the process is gone after launch. The crash is printed.
- `2` the gate could not run (setup error, boot timeout, or the push path was not reached).
  Not a pass. Fix the setup and re-run.

## Versions (installed 28 Nov 2026)

| Piece | Version | Path |
| --- | --- | --- |
| System image | `system-images;android-35;google_apis;x86_64` **rev 9** (Android 15, `AE3A.240806.043`, userdebug) | `~/toolchains/android-sdk/system-images/android-35/google_apis/x86_64` |
| Emulator | 37.3.10 | `~/toolchains/android-sdk/emulator` |
| AVD | `hermes-smoke-35` (pixel_6 profile, 2 vCPU, 2 GB RAM) | `~/toolchains/avd` (`ANDROID_AVD_HOME`) |
| Helper build | build-tools 36.0.0, platform android-36, JDK 17 | |

Google APIs (not Google Play) is deliberate: the gate needs `adb root` (see below).

Recreate the AVD:

```bash
export JAVA_HOME=~/toolchains/jdk17 ANDROID_HOME=~/toolchains/android-sdk ANDROID_AVD_HOME=~/toolchains/avd
~/toolchains/android-sdk/cmdline-tools/latest/bin/sdkmanager --install emulator "system-images;android-35;google_apis;x86_64"
echo no | ~/toolchains/android-sdk/cmdline-tools/latest/bin/avdmanager create avd -n hermes-smoke-35 \
  -k "system-images;android-35;google_apis;x86_64" -d pixel_6 --force
```

## How it runs

1. Preflight: the APK declares a package (`SMOKE_PACKAGE` pins one) and it ships x86_64 native code; the
   serial `emulator-$SMOKE_PORT` (default 5584) must not exist yet. Every adb call is
   `adb -s emulator-5584` with a timeout, so a phone on the same adb server is never touched.
2. Boot: `sg kvm -c 'exec emulator -avd hermes-smoke-35 -port 5584 -no-window -no-audio
   -no-snapshot-save -no-snapshot-load -no-boot-anim -gpu swiftshader_indirect'`. KVM is only
   reachable through the `kvm` group, hence `sg kvm`. The PID is that process; cleanup uses
   `adb emu kill`, then kills that PID's children and the PID itself (never by pattern).
3. `adb root`, uninstall any previous copy (userdata persists between runs), install the
   PushPoke helper and the APK, clear all logcat buffers, `am start -W` the launcher activity,
   wait 20 s, check the crash buffer and `pidof`.
4. Simulated push (below), wait 10 s, check the crash buffer again, and require a `HermesPush`
   log line as proof the push code ran.

### The simulated push

The real path on the phone: the distributor (ntfy app) sends an explicit broadcast
`org.unifiedpush.android.connector.MESSAGE` with extras `token` (String) and `bytesMessage`
(byte[]) → the connector's exported `MessagingReceiverImpl` (connector 3.3.5) looks the token up
in its SQLite DB (`databases/unifiedpush-connector`, table `tokens`) → binds
`HermesPushService` → `onMessage` → `PushCore.handleMessage` → `Payload.parsePing`. Read from
the connector AAR's bytecode (`javap`), not guessed.

Two things stop `adb` doing that directly, and the gate works around both without changing app code:

- **No registration on a fresh install.** Unknown tokens are dropped silently. As root, the gate
  writes one row into each of `distributors`, `registrations` and `tokens` (instance `default` =
  `PushCore.INSTANCE`), running `sqlite3` as the app's uid so ownership and SELinux labels stay right.
- **`am` cannot send a byte[] extra.** `PushPoke` (`src/io/github/walkersmv/smoke/PushPoke.java`) is a
  tiny test-only APK, built without Gradle by `build-pushpoke.sh` (javac → d8 → aapt2 → apksigner
  with a throwaway key, cached in `~/.cache/hermes-mobile-smoke/pushpoke`). `am broadcast`s to it
  with string extras, and it re-sends them as the real `MESSAGE` broadcast with
  `bytesMessage = payload.getBytes(UTF-8)`.

The ping is synthetic and well-formed (`{"event_id":"evt_SmokeTest0123456789","kind":"alert"}`).
On the unpaired emulator a working build logs `push dropped kind=alert reason=not_paired`, which
can only happen after `parsePing` accepted it. No message decryption runs (no keys row), which
matches production today (the bridge sends plaintext pings).

## Knobs (env)

`SMOKE_PORT` (5584), `SMOKE_AVD` (hermes-smoke-35), `SMOKE_BOOT_TIMEOUT` (300 s),
`SMOKE_LAUNCH_WAIT` (20 s), `SMOKE_PUSH_WAIT` (10 s), `SMOKE_CACHE`, `ANDROID_HOME`,
`ANDROID_AVD_HOME`, `JAVA_HOME`. `--keep` leaves the emulator running and prints its PID.

## What it does not cover

- Only the not-paired branch of the push path: no bridge fetch, no notification posted,
  no tap or deep link.
- One Android version (15) on x86_64. ARM-only or OEM ICU differences are not exercised.
- JS-level errors that don't kill the process (a red screen in release is a crash; a caught
  error is not), and anything after the first 30 s of a fresh, unpaired launch.
