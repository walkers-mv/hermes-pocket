#!/usr/bin/env bash
# Screenshot harness: real-device PNGs of the app's main screens, dark and light, on a
# throwaway emulator paired to a throwaway demo bridge with fictional data.
#
#   tools/screens/screens.sh <apk> <out-dir> [--keep]
#
# Writes <out-dir>/<mode>-<screen>.png for mode in dark, light. Exit 0 = every screen
# captured; 1 = some screens missing (the rest are written); 2 = setup failed.
#
# Never touches a phone, the live bridge, live Hermes, ~/.hermes or ~/.config/hermes-mobile:
# the bridge is tools/screens/demo_bridge.py (real bridge code, fake in-process Hermes, temp
# DB, HOME/HERMES_HOME/XDG all inside a temp dir, 127.0.0.1 only) and every adb call is
# pinned to its own emulator serial. The release APK only speaks https and trusts system
# CAs only, so a throwaway CA is added to THIS EMULATOR's system store in memory (tmpfs
# bind mounts, gone at shutdown); the shipped app is not changed. See README.md.
set -uo pipefail

usage() { echo "usage: $0 <apk> <out-dir> [--keep]" >&2; exit 2; }
APK=""; OUT=""; KEEP=0
for a in "$@"; do
  case "$a" in
    --keep) KEEP=1 ;;
    -h|--help) usage ;;
    -*) echo "unknown option: $a" >&2; usage ;;
    *) if [ -z "$APK" ]; then APK=$a; elif [ -z "$OUT" ]; then OUT=$a; else usage; fi ;;
  esac
done
[ -n "$APK" ] && [ -n "$OUT" ] || usage
[ -f "$APK" ] || { echo "no such apk: $APK" >&2; exit 2; }
mkdir -p "$OUT" || exit 2
OUT=$(cd "$OUT" && pwd)

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
export ANDROID_HOME=${ANDROID_HOME:-$HOME/toolchains/android-sdk}
export ANDROID_SDK_ROOT=$ANDROID_HOME
export ANDROID_AVD_HOME=${ANDROID_AVD_HOME:-$HOME/toolchains/avd}
AVD=${SCREENS_AVD:-hermes-smoke-35}
PORT=${SCREENS_PORT:-5586}             # emulator console port (smoke-apk uses 5584)
BRIDGE_PORT=${SCREENS_BRIDGE_PORT:-8743}
BOOT_TIMEOUT=${SCREENS_BOOT_TIMEOUT:-300}
SETTLE=${SCREENS_SETTLE:-4}            # seconds a screen gets to load before its capture
export SERIAL=emulator-$PORT
export ADB=$ANDROID_HOME/platform-tools/adb
AAPT=$ANDROID_HOME/build-tools/${SCREENS_BUILD_TOOLS:-36.0.0}/aapt
BRIDGE_URL=https://10.0.2.2:$BRIDGE_PORT

T_START=$(date +%s)
log() { printf '[screens %3ss] %s\n' "$(( $(date +%s) - T_START ))" "$*"; }
adb() { timeout "${ADB_T:-60}" "$ADB" -s "$SERIAL" "$@"; }
ui() { python3 -I "$HERE/ui.py" "$@"; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/hermes-screens.XXXXXX")
EMU_PID=""; BRIDGE_PID=""
cleanup() {
  local rc=$?
  if [ -n "$BRIDGE_PID" ] && kill -0 "$BRIDGE_PID" 2>/dev/null; then
    kill -TERM "$BRIDGE_PID" 2>/dev/null
    for _ in $(seq 10); do kill -0 "$BRIDGE_PID" 2>/dev/null || break; sleep 1; done
    kill -KILL "$BRIDGE_PID" 2>/dev/null
    log "demo bridge stopped (pid $BRIDGE_PID)"
  fi
  if [ -n "$EMU_PID" ] && kill -0 "$EMU_PID" 2>/dev/null; then
    if [ "$KEEP" = 1 ]; then
      log "--keep: emulator left running: serial=$SERIAL pid=$EMU_PID (stop: $ADB -s $SERIAL emu kill)"
    else
      ADB_T=15 adb emu kill >/dev/null 2>&1
      for _ in $(seq 30); do kill -0 "$EMU_PID" 2>/dev/null || break; sleep 1; done
      if kill -0 "$EMU_PID" 2>/dev/null; then
        for c in $(pgrep -P "$EMU_PID"); do kill -TERM "$c" 2>/dev/null; done
        kill -TERM "$EMU_PID" 2>/dev/null; sleep 3
        for c in $(pgrep -P "$EMU_PID"); do kill -KILL "$c" 2>/dev/null; done
        kill -KILL "$EMU_PID" 2>/dev/null
      fi
      log "emulator stopped (pid $EMU_PID)"
    fi
  fi
  if [ "${SCREENS_KEEP_WORK:-0}" = 1 ]; then log "work dir kept: $WORK"; else rm -rf "$WORK"; fi
  exit $rc
}
trap cleanup EXIT
trap 'exit 2' INT TERM

# --- preflight ---------------------------------------------------------------------------
for t in "$ADB" "$ANDROID_HOME/emulator/emulator" "$AAPT" openssl uv python3; do
  command -v "$t" >/dev/null 2>&1 || [ -x "$t" ] || { echo "missing tool: $t" >&2; exit 2; }
done
[ -f "$ANDROID_AVD_HOME/$AVD.ini" ] || { echo "missing AVD $AVD (see tools/smoke-apk/README.md)" >&2; exit 2; }
PKG=$("$AAPT" dump badging "$APK" 2>/dev/null | sed -n "s/^package: name='\([^']*\)'.*/\1/p")
[ -n "$PKG" ] || { echo "cannot read the package from $APK" >&2; exit 2; }
"$AAPT" dump badging "$APK" | grep -q "native-code:.*x86_64" || { echo "apk has no x86_64 native code" >&2; exit 2; }
if "$ADB" devices | awk '{print $1}' | grep -qx "$SERIAL"; then
  echo "$SERIAL already exists; refusing to reuse someone else's emulator (set SCREENS_PORT)" >&2; exit 2
fi
if (exec 3<>"/dev/tcp/127.0.0.1/$BRIDGE_PORT") 2>/dev/null; then
  echo "127.0.0.1:$BRIDGE_PORT is in use (set SCREENS_BRIDGE_PORT)" >&2; exit 2
fi
log "apk: $(basename "$APK") ($PKG) -> $OUT"

# --- throwaway CA + server cert (10.0.2.2 is the host's loopback, seen from the emulator) --
(
  cd "$WORK" || exit 1
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Hermes screens throwaway CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout ca.key -out ca.pem &&
  openssl req -newkey rsa:2048 -nodes -subj "/CN=10.0.2.2" -keyout server.key -out server.csr &&
  printf 'subjectAltName=IP:10.0.2.2,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > ext.cnf &&
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile ext.cnf -out server.pem
) >"$WORK/openssl.log" 2>&1 || { cat "$WORK/openssl.log"; echo "cert generation failed" >&2; exit 2; }
CA_NAME=$(openssl x509 -in "$WORK/ca.pem" -noout -subject_hash_old).0

# --- demo bridge ---------------------------------------------------------------------------
# The venv's python itself (not `uv run`), so $BRIDGE_PID is the bridge and SIGTERM reaches it.
uv sync --frozen --quiet --project "$REPO/bridge" >"$WORK/uv.log" 2>&1 || { cat "$WORK/uv.log"; echo "uv sync failed" >&2; exit 2; }
"$REPO/bridge/.venv/bin/python" "$HERE/demo_bridge.py" --workdir "$WORK/bridge" \
  --port "$BRIDGE_PORT" --cert "$WORK/server.pem" --key "$WORK/server.key" --ca "$WORK/ca.pem" \
  >"$WORK/bridge.log" 2>&1 &
BRIDGE_PID=$!
for _ in $(seq 120); do
  [ -f "$WORK/bridge/ready.json" ] && break
  kill -0 "$BRIDGE_PID" 2>/dev/null || { cat "$WORK/bridge.log"; echo "demo bridge exited" >&2; exit 2; }
  sleep 1
done
[ -f "$WORK/bridge/ready.json" ] || { cat "$WORK/bridge.log"; echo "demo bridge not ready" >&2; exit 2; }
jget() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]] or "")' "$WORK/bridge/ready.json" "$1"; }
PAIR_CODE=$(jget pair_code); CHAT_SID=$(jget chat_session)
log "demo bridge pid=$BRIDGE_PID on 127.0.0.1:$BRIDGE_PORT ($(grep -o 'pulse counts=.*' "$WORK/bridge.log"))"

# --- boot ----------------------------------------------------------------------------------
sg kvm -c "exec '$ANDROID_HOME/emulator/emulator' -avd '$AVD' -port $PORT -no-window -no-audio \
  -no-snapshot-save -no-snapshot-load -no-boot-anim -gpu swiftshader_indirect" >"$WORK/emulator.log" 2>&1 &
EMU_PID=$!
log "emulator pid=$EMU_PID serial=$SERIAL avd=$AVD"
T_BOOT=$(date +%s); booted=0
while [ $(( $(date +%s) - T_BOOT )) -lt "$BOOT_TIMEOUT" ]; do
  kill -0 "$EMU_PID" 2>/dev/null || { tail -20 "$WORK/emulator.log"; echo "emulator exited during boot" >&2; exit 2; }
  [ "$(ADB_T=10 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && { booted=1; break; }
  sleep 2
done
[ "$booted" = 1 ] || { tail -20 "$WORK/emulator.log"; echo "boot timed out" >&2; exit 2; }
log "booted in $(( $(date +%s) - T_BOOT ))s"
sleep "${SCREENS_BOOT_SETTLE:-15}"   # a cold image is busy for a while (System UI ANRs otherwise)
ADB_T=30 adb root >/dev/null 2>&1; ADB_T=60 adb wait-for-device
[ "$(adb shell id -u | tr -d '\r')" = 0 ] || { echo "adb root unavailable (need a Google APIs image)" >&2; exit 2; }
# No ANR/crash dialogs: on a loaded host System UI "isn't responding" steals focus mid-typing.
adb shell settings put global hide_error_dialogs 1

# --- trust the throwaway CA, this emulator only, until it shuts down ------------------------
# Android 14+ reads system CAs from the conscrypt APEX; a tmpfs copy with our CA added is
# bind-mounted over it in init's and the zygotes' mount namespaces (apps fork from zygote).
adb push "$WORK/ca.pem" "/data/local/tmp/$CA_NAME" >/dev/null || exit 2
adb shell sh -s >"$WORK/ca.log" 2>&1 <<EOF
set -e
D=/data/local/tmp/screens-cacerts
rm -rf \$D; mkdir -p \$D
cp /apex/com.android.conscrypt/cacerts/* \$D/
mv /data/local/tmp/$CA_NAME \$D/
mount -t tmpfs tmpfs /system/etc/security/cacerts
cp \$D/* /system/etc/security/cacerts/
chown root:root /system/etc/security/cacerts/*
chmod 644 /system/etc/security/cacerts/*
chcon u:object_r:system_file:s0 /system/etc/security/cacerts /system/etc/security/cacerts/*
mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts
for z in \$(pidof zygote zygote64); do
  nsenter --mount=/proc/\$z/ns/mnt -- mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts
done
rm -rf \$D
ls /apex/com.android.conscrypt/cacerts/$CA_NAME
EOF
[ $? = 0 ] || { cat "$WORK/ca.log"; echo "could not add the throwaway CA" >&2; exit 2; }
log "throwaway CA trusted on $SERIAL ($CA_NAME)"

# --- install + pair through the app's own Pair screen --------------------------------------
adb uninstall "$PKG" >/dev/null 2>&1
ADB_T=300 adb install -r "$APK" >"$WORK/install.txt" 2>&1 || { cat "$WORK/install.txt"; echo "install failed" >&2; exit 2; }
log "installed"
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1
ACT=$(adb shell cmd package resolve-activity --brief -c android.intent.category.LAUNCHER "$PKG" | tail -1 | tr -d '\r')
case "$ACT" in "$PKG"/*) ;; *) echo "no launcher activity for $PKG ($ACT)" >&2; exit 2 ;; esac
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell cmd uimode night yes >/dev/null
fail_shot() { adb exec-out screencap -p >"$OUT/$1.png" 2>/dev/null; }
launch() { adb shell am force-stop "$PKG"; ADB_T=90 adb shell am start -W -n "$ACT" >/dev/null 2>&1; }
deeplink() { ADB_T=60 adb shell am start -W -a android.intent.action.VIEW -d "'$1'" "$PKG" >/dev/null 2>&1; }
launch
ui wait 'Pair this phone|Pairing code' 90 >/dev/null || { fail_shot pair-missing; ui dump; echo "pair screen not shown" >&2; exit 2; }
log "pair screen up"
ui fill 'Bridge address' "$BRIDGE_URL" && ui fill 'Pairing code' "$PAIR_CODE" \
  || { fail_shot pair-fields; exit 2; }
adb shell input keyevent KEYCODE_BACK   # hide the keyboard
# Paired = the demo bridge has a second device (the seed "Desk tablet" is the first). Asked
# of its DB, not of the screen: a restyled or never-idle screen can't break this check.
devices() { "$REPO/bridge/.venv/bin/python" -I -c 'import sqlite3,sys
print(sqlite3.connect(sys.argv[1]).execute("SELECT count(*) FROM devices WHERE revoked_at IS NULL").fetchone()[0])' "$WORK/bridge/bridge.db" 2>/dev/null || echo 0; }
paired=0
for attempt in 1 2 3 4 5; do   # right after boot the emulator's network can lag behind
  UI_TRIES=3 ui tap 'Pair this phone' 30 >/dev/null || { [ "$(devices)" -ge 2 ] && paired=1; break; }
  for _ in $(seq 30); do
    sleep 2
    [ "$(devices)" -ge 2 ] && { paired=1; break; }
  done
  [ "$paired" = 1 ] && break
  log "pairing attempt $attempt did not finish; retrying"
  UI_TRIES=2 ui dump 2>/dev/null | grep -iE "can.t reach|code is wrong|failed" | head -2
  sleep 10
done
if [ "$paired" != 1 ]; then
  fail_shot pair-failure; UI_TRIES=2 ui dump
  adb logcat -d -b main 2>/dev/null | grep -iE 'ssl|certif|trust anchor|cleartext' | tail -5
  tail -20 "$WORK/bridge.log"; echo "pairing did not finish (screen: $OUT/pair-failure.png)" >&2; exit 2
fi
log "paired with the demo bridge"

# Clean status bar: System UI demo mode (fixed clock, full signal and battery, no icons).
adb shell settings put global sysui_demo_allowed 1
demo() { adb shell am broadcast -a com.android.systemui.demo -e command "$@" >/dev/null; }
demo enter
demo clock -e hhmm 0941
demo network -e wifi show -e level 4 -e mobile show -e level 4 -e datatype none
demo battery -e level 100 -e plugged false
demo notifications -e visible false

# --- capture --------------------------------------------------------------------------------
MISSING=0
shot() { # shot <mode> <name>
  sleep "$SETTLE"
  adb exec-out screencap -p >"$OUT/$1-$2.png" && [ -s "$OUT/$1-$2.png" ] \
    || { rm -f "$OUT/$1-$2.png"; MISSING=$((MISSING + 1)); log "MISSING $1-$2"; return 1; }
  log "  $1-$2.png"
}
# Tabs: by testID (resource-id tab-<name>) or accessibility label first; uiautomator can't
# dump a screen that never goes idle (Pulse ticks every second, Glass blurs), so after a
# short try they fall back to position: 4 tabs, bar centre at 94% of the height.
read -r SCREEN_W SCREEN_H < <(adb shell wm size | sed -n 's/.*: \([0-9]*\)x\([0-9]*\).*/\1 \2/p' | tail -1)
TAB_NAMES=(chats work library you)
tab() { # tab <index 0..3>
  local name=${TAB_NAMES[$1]}
  UI_TRIES=2 ui tap "tab-$name|${name}(,.*)?" 4 >/dev/null 2>&1 && return 0
  log "  tab $name: not found by id/label, tapping by position"
  adb shell input tap $(( SCREEN_W * (2 * $1 + 1) / 8 )) $(( SCREEN_H * 94 / 100 ))
}

for MODE in dark light; do
  if [ "$MODE" = dark ]; then adb shell cmd uimode night yes >/dev/null; else adb shell cmd uimode night no >/dev/null; fi
  launch
  sleep 6
  shot "$MODE" chats
  tab 1 && shot "$MODE" work
  tab 2 && shot "$MODE" library
  tab 3 && shot "$MODE" you
  deeplink "hermes://session/$CHAT_SID" && shot "$MODE" chat
  deeplink "hermes://shortcut/inbox" && shot "$MODE" inbox
  deeplink "hermes://shortcut/launcher" && shot "$MODE" launcher
done

log "$(ls "$OUT"/*.png 2>/dev/null | wc -l) PNGs in $OUT"
[ "$MISSING" = 0 ] || { log "$MISSING screens missing"; exit 1; }
exit 0
