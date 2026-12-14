#!/usr/bin/env bash
# A1 release smoke gate: boot a headless x86_64 emulator, install a release APK, launch it,
# simulate a UnifiedPush ping so hermes-push's Payload class loads and parsePing runs, and
# fail on any crash-buffer entry for the app (its package is read from the APK).
#
#   tools/smoke-apk.sh <apk> [--keep]
#
# Exit: 0 PASS · 1 FAIL (crash, or process gone after launch) · 2 gate could not run (setup
# error, timeout, push path not reached). A release ships only on exit 0.
#
# Only ever talks to its own emulator (adb -s emulator-$SMOKE_PORT); it refuses to start if
# that serial already exists. It never touches a phone, ~/.hermes or the bridge.
# See tools/smoke-apk/README.md for the image/AVD versions and how the push is simulated.
set -uo pipefail

usage() { echo "usage: $0 <apk> [--keep]" >&2; exit 2; }
APK=""; KEEP=0
for a in "$@"; do
  case "$a" in
    --keep) KEEP=1 ;;
    -h|--help) usage ;;
    -*) echo "unknown option: $a" >&2; usage ;;
    *) [ -z "$APK" ] && APK=$a || usage ;;
  esac
done
[ -n "$APK" ] || usage
[ -f "$APK" ] || { echo "no such apk: $APK" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
export ANDROID_HOME=${ANDROID_HOME:-$HOME/toolchains/android-sdk}
export ANDROID_SDK_ROOT=$ANDROID_HOME
export ANDROID_AVD_HOME=${ANDROID_AVD_HOME:-$HOME/toolchains/avd}
export JAVA_HOME=${JAVA_HOME:-$HOME/toolchains/jdk17}
AVD=${SMOKE_AVD:-hermes-smoke-35}
PORT=${SMOKE_PORT:-5584}
SERIAL=emulator-$PORT
# The app id under test: SMOKE_PACKAGE, else whatever the APK declares (forks and personal
# builds set their own android.package via app.config.js).
PKG=${SMOKE_PACKAGE:-}
BOOT_TIMEOUT=${SMOKE_BOOT_TIMEOUT:-300}
LAUNCH_WAIT=${SMOKE_LAUNCH_WAIT:-20}
PUSH_WAIT=${SMOKE_PUSH_WAIT:-10}
CACHE=${SMOKE_CACHE:-$HOME/.cache/hermes-mobile-smoke}
ADB_BIN=$ANDROID_HOME/platform-tools/adb
AAPT=$ANDROID_HOME/build-tools/${SMOKE_BUILD_TOOLS:-36.0.0}/aapt
TOKEN=smoke-connector-token
POKE_PKG=io.github.walkersmv.smoke.pushpoke
# A well-formed ping (bridge notify shape: exactly {event_id, kind}); synthetic, no content.
PING='{"event_id":"evt_SmokeTest0123456789","kind":"alert"}'

T_START=$(date +%s)
log() { printf '[smoke %3ss] %s\n' "$(( $(date +%s) - T_START ))" "$*"; }
# Every adb call is pinned to our emulator and bounded.
adb() { timeout "${ADB_T:-60}" "$ADB_BIN" -s "$SERIAL" "$@"; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/smoke-apk.XXXXXX")
EMU_PID=""
cleanup() {
  local rc=$?
  if [ -n "$EMU_PID" ] && kill -0 "$EMU_PID" 2>/dev/null; then
    if [ "$KEEP" = 1 ]; then
      log "--keep: emulator left running: serial=$SERIAL pid=$EMU_PID (stop: $ADB_BIN -s $SERIAL emu kill)"
    else
      ADB_T=15 adb emu kill >/dev/null 2>&1
      for _ in $(seq 30); do kill -0 "$EMU_PID" 2>/dev/null || break; sleep 1; done
      if kill -0 "$EMU_PID" 2>/dev/null; then
        # Children of OUR emulator process only (qemu, netsimd), then the process itself.
        for c in $(pgrep -P "$EMU_PID"); do kill -TERM "$c" 2>/dev/null; done
        kill -TERM "$EMU_PID" 2>/dev/null; sleep 3
        for c in $(pgrep -P "$EMU_PID"); do kill -KILL "$c" 2>/dev/null; done
        kill -KILL "$EMU_PID" 2>/dev/null
      fi
      log "emulator stopped (pid $EMU_PID)"
    fi
  fi
  rm -rf "$WORK"
  exit $rc
}
trap cleanup EXIT
trap 'exit 2' INT TERM

finish() { # finish <rc> <verdict line>
  log "boot=${BOOT_S:-?}s total=$(( $(date +%s) - T_START ))s"
  echo "SMOKE $2"
  exit "$1"
}

# --- preflight -------------------------------------------------------------------------
for t in "$ADB_BIN" "$ANDROID_HOME/emulator/emulator" "$AAPT"; do
  [ -x "$t" ] || { echo "missing tool: $t" >&2; exit 2; }
done
[ -f "$ANDROID_AVD_HOME/$AVD.ini" ] || { echo "missing AVD $AVD in $ANDROID_AVD_HOME (see tools/smoke-apk/README.md)" >&2; exit 2; }
APK_PKG=$("$AAPT" dump badging "$APK" 2>/dev/null | sed -n "s/^package: name='\([^']*\)'.*versionName='\([^']*\)'.*/\1 \2/p")
[ -n "$APK_PKG" ] || { echo "cannot read the package from $APK" >&2; exit 2; }
[ -n "$PKG" ] || PKG=${APK_PKG%% *}
[ "${APK_PKG%% *}" = "$PKG" ] || { echo "not a $PKG apk: $APK ($APK_PKG)" >&2; exit 2; }
"$AAPT" dump badging "$APK" | grep -q "native-code:.*x86_64" || { echo "apk has no x86_64 native code; the emulator cannot run it" >&2; exit 2; }
log "apk: $(basename "$APK") ($APK_PKG)"
if "$ADB_BIN" devices | awk '{print $1}' | grep -qx "$SERIAL"; then
  echo "$SERIAL already exists; refusing to reuse someone else's emulator (set SMOKE_PORT)" >&2; exit 2
fi

POKE_APK=$("$HERE/smoke-apk/build-pushpoke.sh" "$CACHE/pushpoke") || { echo "pushpoke build failed" >&2; exit 2; }

# --- boot --------------------------------------------------------------------------------
# KVM is only reachable through the kvm group, so the emulator runs under `sg kvm`.
# `exec` makes $! the emulator process itself (qemu is its child).
sg kvm -c "exec '$ANDROID_HOME/emulator/emulator' -avd '$AVD' -port $PORT -no-window -no-audio \
  -no-snapshot-save -no-snapshot-load -no-boot-anim -gpu swiftshader_indirect" >"$WORK/emulator.log" 2>&1 &
EMU_PID=$!
log "emulator pid=$EMU_PID serial=$SERIAL avd=$AVD"
T_BOOT=$(date +%s)
booted=0
while [ $(( $(date +%s) - T_BOOT )) -lt "$BOOT_TIMEOUT" ]; do
  kill -0 "$EMU_PID" 2>/dev/null || { tail -20 "$WORK/emulator.log"; echo "emulator exited during boot" >&2; exit 2; }
  [ "$(ADB_T=10 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && { booted=1; break; }
  sleep 2
done
BOOT_S=$(( $(date +%s) - T_BOOT ))
[ "$booted" = 1 ] || { tail -20 "$WORK/emulator.log"; echo "boot timed out after ${BOOT_TIMEOUT}s" >&2; exit 2; }
log "boot completed in ${BOOT_S}s"

# root (Google APIs images are userdebug) is needed to plant the connector token below.
ADB_T=30 adb root >/dev/null 2>&1; ADB_T=60 adb wait-for-device
[ "$(adb shell id -u | tr -d '\r')" = 0 ] || { echo "adb root unavailable (need a Google APIs image, not Google Play)" >&2; exit 2; }

# --- install + launch ---------------------------------------------------------------------
adb uninstall "$PKG" >/dev/null 2>&1        # userdata persists between runs; start clean
adb uninstall "$POKE_PKG" >/dev/null 2>&1
ADB_T=180 adb install -r "$POKE_APK" >/dev/null || { echo "pushpoke install failed" >&2; exit 2; }
ADB_T=300 adb install -r "$APK" > "$WORK/install.txt" 2>&1 || { cat "$WORK/install.txt"; echo "install failed" >&2; exit 2; }
log "installed"
adb logcat -b all -c
ACT=$(adb shell cmd package resolve-activity --brief -c android.intent.category.LAUNCHER "$PKG" | tail -1 | tr -d '\r')
case "$ACT" in "$PKG"/*) ;; *) echo "no launcher activity for $PKG ($ACT)" >&2; exit 2 ;; esac
ADB_T=90 adb shell am start -W -n "$ACT" > "$WORK/start.txt" 2>&1
log "launched $ACT; waiting ${LAUNCH_WAIT}s"
sleep "$LAUNCH_WAIT"

crash_check() { # crash_check <phase>: FAIL on any app entry in the crash buffer
  adb logcat -d -b crash > "$WORK/crash.txt" 2>&1
  if grep -q "$PKG" "$WORK/crash.txt"; then
    echo "----- logcat -b crash ($1) -----"
    cat "$WORK/crash.txt"
    echo "--------------------------------"
    finish 1 "FAIL: $PKG crashed ($1)"
  fi
}
crash_check launch
APP_PID=$(adb shell pidof "$PKG" | tr -d '\r')
if [ -z "$APP_PID" ]; then
  echo "----- logcat (ActivityManager/AndroidRuntime, last 40) -----"
  adb logcat -d -b main,system -s ActivityManager AndroidRuntime | tail -40
  finish 1 "FAIL: $PKG process missing ${LAUNCH_WAIT}s after launch"
fi
log "alive after launch (pid $APP_PID)"

# --- simulated push ------------------------------------------------------------------------
# Real path: distributor → connector MessagingReceiverImpl (exported, action MESSAGE, extras
# token + bytesMessage:byte[]) → token lookup in the connector DB → HermesPushService.onMessage
# → PushCore.handleMessage → Payload.parsePing. We plant a token for instance "default"
# (PushCore.INSTANCE) and send the broadcast from PushPoke, because `am` can't send byte[].
DB=/data/data/$PKG/databases/unifiedpush-connector
for _ in $(seq 10); do adb shell "[ -f $DB ]" && break; sleep 1; done
adb shell "[ -f $DB ]" || finish 2 "INCONCLUSIVE: connector DB not created; push not simulated"
APP_UID=$(adb shell stat -c %U "/data/data/$PKG" | tr -d '\r')
adb shell "su $APP_UID sqlite3 $DB \"INSERT OR REPLACE INTO distributors(distributor,fallback_from,ack,date_insertion) VALUES('$POKE_PKG',NULL,1,0); INSERT OR REPLACE INTO registrations(instance,message,vapid) VALUES('default','Hermes',NULL); INSERT OR REPLACE INTO tokens(connectorToken,instance,distributor) VALUES('$TOKEN','default','$POKE_PKG');\"" \
  || finish 2 "INCONCLUSIVE: could not plant connector token"
adb shell am broadcast -n "$POKE_PKG/io.github.walkersmv.smoke.PushPoke" --es target "$PKG" --es token "$TOKEN" \
  --es payload "'$PING'" > /dev/null || finish 2 "INCONCLUSIVE: push broadcast failed"
log "push ping sent; waiting ${PUSH_WAIT}s"
sleep "$PUSH_WAIT"

crash_check push
# Proof the push path ran: HermesPush logs one line per message after parsePing
# ("push dropped kind=… reason=not_paired" on an unpaired emulator).
adb logcat -d -b main -s HermesPush:I > "$WORK/push.txt" 2>&1
if grep -qE "push (dropped|kind=)" "$WORK/push.txt"; then
  log "push path ran: $(grep -E 'push (dropped|kind=)' "$WORK/push.txt" | tail -1 | sed 's/.*HermesPush: //')"
else
  adb logcat -d -b main -s UnifiedPush PushPoke | tail -20
  finish 2 "INCONCLUSIVE: no HermesPush line after the simulated push"
fi
[ -n "$(adb shell pidof "$PKG" | tr -d '\r')" ] || log "note: process not running after push (no crash recorded)"
finish 0 "PASS: $(basename "$APK") launched and handled a push with no crash"
