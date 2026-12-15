#!/usr/bin/env bash
# Cut the Hermes Mobile bridge over from a hand-started process to the systemd
# USER unit hermes-mobile-bridge.service, with automatic rollback.
#
#   bridge/deploy/swap-to-systemd.sh          # do it
#   bridge/deploy/swap-to-systemd.sh --check  # preflight only, change nothing (no token minting either)
#
# Safe to re-run: if the unit already owns the port and is healthy, it exits 0
# without touching anything. Never prints the API key or the healthcheck token.
#
# TEMPLATE: set BRIDGE_HOST (this node's `tailscale ip -4`; default: asks tailscale)
# before running.
#
# Health checks need a token. R7: it is a READ-ONLY monitoring token named
# "ops-healthcheck" (GET /health and GET /agent/status only; no user, no device), kept at
# ~/.config/hermes-mobile/healthcheck_token (0600). If that file is missing or rejected,
# the script mints one with `hermes-mobile monitor-token rotate ops-healthcheck --create
# --token-file ...` (on the DB, offline). Revoke it any time with
# `hermes-mobile monitor-token revoke ops-healthcheck`; the next run mints a new one.
# A file still holding an old full-privilege ops-healthcheck DEVICE token keeps working,
# with a warning (migrate: docs/ops-runbook.md, "Healthcheck token"). HC_USER is no
# longer needed (ignored).
#
# SWAP_PORT / SWAP_UNIT / SWAP_DB / SWAP_TOKEN_FILE override the production
# values, only for rehearsing against a test unit (e.g. port 8645).
set -uo pipefail
umask 077

# A2: after the cutover (deploy/cutover.md) the unit runs from the release-pinned
# ~/hermes-mobile-live with its DB under ~/.local/share/hermes-mobile; before it, the old paths.
if [[ -d $HOME/hermes-mobile-live/bridge ]]; then
  BRIDGE_DIR=$HOME/hermes-mobile-live/bridge
  DEFAULT_DB=$HOME/.local/share/hermes-mobile/hermes-mobile.db
else
  BRIDGE_DIR=$HOME/hermes-mobile/bridge
  DEFAULT_DB=$BRIDGE_DIR/hermes-mobile.db
fi
HOST=${BRIDGE_HOST:-$(tailscale ip -4 2>/dev/null | head -n1)}  # REPLACE or export BRIDGE_HOST=100.x.y.z
[[ -n $HOST ]] || { printf '[swap] FAILED: set BRIDGE_HOST (no `tailscale ip -4`)\n' >&2; exit 1; }
PORT=${SWAP_PORT:-8643}
UNIT=${SWAP_UNIT:-hermes-mobile-bridge.service}
UNIT_FILE=$HOME/.config/systemd/user/$UNIT
CONF_DIR=$HOME/.config/hermes-mobile
KEY_FILE=$CONF_DIR/api_key
ENV_FILE=$CONF_DIR/bridge.env
TOKEN_FILE=${SWAP_TOKEN_FILE:-$CONF_DIR/healthcheck_token}
DB=${SWAP_DB:-$DEFAULT_DB}
BIN=$BRIDGE_DIR/.venv/bin/hermes-mobile
WAIT_S=20
STATE_DIR=$HOME/.local/state/hermes-mobile
ROLLBACK_LOG=$STATE_DIR/adhoc-bridge${SWAP_PORT:+-$SWAP_PORT}.log
BASE=http://$HOST:$PORT

CHECK_ONLY=0
[[ ${1:-} == --check ]] && CHECK_ONLY=1

log()  { printf '[swap %(%H:%M:%S)T] %s\n' -1 "$*"; }
die()  { printf '[swap] FAILED: %s\n' "$*" >&2; exit 1; }

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/swap-$PORT.lock"
flock -n 9 || die "another swap-to-systemd.sh is running"

# --- helpers ---------------------------------------------------------------

port_pid() {  # pid listening on $HOST:$PORT, or empty
  ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -F "$HOST:$PORT" \
    | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1
}

unit_pid() { systemctl --user show -p MainPID --value "$UNIT" 2>/dev/null; }

# Authed GET /health. Sets HEALTH_CODE (000 = no answer) and HEALTH_BODY;
# returns 0 iff 200. Call it directly, never in $(...), or the globals are lost.
HEALTH_CODE=000 HEALTH_BODY=
check_health() {
  local tok out
  tok=$(cat "$TOKEN_FILE" 2>/dev/null) || tok=
  out=$(curl -s -m 3 -w $'\n%{http_code}' -H @<(printf 'Authorization: Bearer %s\n' "$tok") \
        "$BASE/health" 2>/dev/null) || true
  HEALTH_BODY=${out%$'\n'*}
  HEALTH_CODE=${out##*$'\n'}
  [[ $HEALTH_CODE =~ ^[0-9]{3}$ ]] || HEALTH_CODE=000
  [[ $HEALTH_CODE == 200 ]]
}

warn_if_full_privilege() {  # R7: after a 200, say if the token is an old device token
  [[ $HEALTH_BODY == *'"credential":"monitor"'* ]] && return 0
  log "WARN: $TOKEN_FILE is a FULL-PRIVILEGE device token. Migrate to a read-only one:"
  log "WARN:   $BIN monitor-token rotate ops-healthcheck --create --token-file $TOKEN_FILE"
  log "WARN:   then revoke the old ops-healthcheck device (docs/ops-runbook.md, \"Healthcheck token\")"
}

ensure_token() {  # a 200 needs *some* bridge on $PORT serving $DB
  if check_health; then warn_if_full_privilege; return 0; fi
  if (( CHECK_ONLY )); then log "no working healthcheck token (--check won't mint one)"; return 1; fi
  log "no working healthcheck token; minting monitoring token 'ops-healthcheck' (read-only)"
  (cd "$BRIDGE_DIR" && HERMES_MOBILE_DB=$DB "$BIN" monitor-token rotate ops-healthcheck --create \
     --token-file "$TOKEN_FILE" >/dev/null) || { log "could not mint a monitoring token"; return 1; }
  [[ -n $(port_pid) ]] || return 1
  check_health && return 0
  log "the bridge on :$PORT refused the new monitoring token (HTTP $HEALTH_CODE); a bridge older than R7 does not know them"
  return 1
}

wait_healthy() {  # up to $WAIT_S seconds for 200 from the unit's own process
  local deadline=$((SECONDS + WAIT_S)) code=000
  while (( SECONDS < deadline )); do
    if check_health; then
      local p u; p=$(port_pid); u=$(unit_pid)
      [[ -n $p && $p == "$u" ]] && return 0
      code="200-but-port-owner-pid-$p-is-not-unit-pid-$u"
    else
      code=$HEALTH_CODE
    fi
    sleep 0.5
  done
  LAST_CODE=$code
  return 1
}

start_adhoc() {  # the pre-systemd command, detached so it outlives this script
  log "restarting ad-hoc bridge (log: $ROLLBACK_LOG)"
  (
    cd "$BRIDGE_DIR" || exit 1
    HERMES_API_KEY=$(cat "$KEY_FILE") HERMES_MOBILE_DB=$DB \
      setsid nohup "$BIN" serve --host "$HOST" --port "$PORT" >>"$ROLLBACK_LOG" 2>&1 </dev/null 9>&- &
  )
}

stop_pid() {  # TERM, then KILL after 10 s; wait for the port to be free
  local pid=$1 i
  kill -TERM "$pid" 2>/dev/null || return 0
  for i in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
  kill -0 "$pid" 2>/dev/null && { log "pid $pid ignored SIGTERM; SIGKILL"; kill -KILL "$pid" 2>/dev/null; sleep 0.5; }
  for i in $(seq 1 20); do [[ -z $(port_pid) ]] && return 0; sleep 0.25; done
  return 1
}

# --- preflight (changes nothing) -------------------------------------------

[[ -x $BIN ]]       || die "missing $BIN (run: cd $BRIDGE_DIR && uv sync)"
[[ -f $UNIT_FILE ]] || die "unit not installed at $UNIT_FILE"
[[ -f $ENV_FILE ]]  || die "missing $ENV_FILE"
[[ -s $KEY_FILE ]]  || die "missing/empty $KEY_FILE"
[[ $(stat -c %a "$KEY_FILE") == 600 ]] || die "$KEY_FILE must be mode 600"
systemd-analyze --user verify "$UNIT_FILE" >/dev/null 2>&1 \
  || die "systemd-analyze --user verify $UNIT_FILE failed"
ip -4 addr show | grep -qF "inet $HOST/" || die "$HOST is not on this box (tailscale down?)"

OLD_PID=$(port_pid)
U_PID=$(unit_pid)
U_ACTIVE=$(systemctl --user is-active "$UNIT" 2>/dev/null)

# Already done? Unit owns the port and is healthy -> just make sure it's enabled.
if [[ $U_ACTIVE == active && -n $OLD_PID && $OLD_PID == "$U_PID" ]]; then
  ensure_token || true
  if check_health; then
    systemctl --user is-enabled -q "$UNIT" || { (( CHECK_ONLY )) || systemctl --user enable "$UNIT"; }
    log "already on systemd: $UNIT pid $U_PID healthy on $BASE. Nothing to do."
    exit 0
  fi
fi

if [[ -n $OLD_PID ]]; then
  OLD_CMD=$(tr '\0' ' ' < "/proc/$OLD_PID/cmdline" 2>/dev/null)
  OLD_CWD=$(readlink "/proc/$OLD_PID/cwd" 2>/dev/null)
  log "current owner of $HOST:$PORT: pid $OLD_PID ($OLD_CMD) cwd=$OLD_CWD"
  case $OLD_CMD in *hermes-mobile*serve*) ;; *) die "pid $OLD_PID on :$PORT is not a hermes-mobile bridge; refusing to kill it";; esac
  if ensure_token; then
    log "pre-swap health: 200 $HEALTH_BODY"
  elif (( CHECK_ONLY )); then
    log "WARN: pre-swap authed health is HTTP $HEALTH_CODE; a real run will mint 'ops-healthcheck' first"
  else
    die "pre-swap health check against pid $OLD_PID failed (HTTP $HEALTH_CODE); not swapping"
  fi
else
  log "nothing listening on $HOST:$PORT"
fi

if (( CHECK_ONLY )); then log "preflight OK (--check: no changes made)"; exit 0; fi

# --- swap ------------------------------------------------------------------

if [[ -n $OLD_PID && $OLD_PID != "$U_PID" ]]; then
  log "stopping ad-hoc bridge pid $OLD_PID"
  stop_pid "$OLD_PID" || die "port $PORT still busy after stopping pid $OLD_PID (owner now: $(port_pid)); nothing else changed"
fi

log "systemctl --user daemon-reload && enable --now $UNIT"
FAIL=
if ! { systemctl --user daemon-reload && systemctl --user enable "$UNIT" && systemctl --user restart "$UNIT"; }; then
  FAIL="systemctl enable/restart of $UNIT returned non-zero"
elif ! wait_healthy; then
  FAIL="no authed 200 from $BASE/health owned by the unit within ${WAIT_S}s (last: ${LAST_CODE:-?})"
fi

if [[ -z $FAIL ]]; then
  # Unit must also have bootstrapped the token if there was no bridge before.
  log "OK: $UNIT pid $(unit_pid) is serving $BASE"
  log "health: $HEALTH_BODY"
  log "enabled: $(systemctl --user is-enabled "$UNIT"); linger: $(loginctl show-user "$USER" -p Linger --value)"
  exit 0
fi

# First-ever run with no prior bridge: no token yet, so mint one and check the unit.
if [[ -z $OLD_PID && $(systemctl --user is-active "$UNIT") == active ]] && ensure_token && wait_healthy; then
  log "OK: $UNIT pid $(unit_pid) is serving $BASE (token bootstrapped)"
  exit 0
fi

# --- rollback --------------------------------------------------------------

printf '[swap] FAILED: %s\n' "$FAIL" >&2
printf '[swap] unit state: %s\n' "$(systemctl --user show "$UNIT" -p ActiveState -p SubState -p Result -p NRestarts -p ExecMainStatus | tr '\n' ' ')" >&2
printf '[swap] last unit log lines:\n' >&2
journalctl --user -u "$UNIT" -n 20 --no-pager -o cat >&2 || true
log "ROLLBACK: stopping and disabling $UNIT"
systemctl --user disable --now "$UNIT" || true
stop_pid "$(port_pid)" 2>/dev/null || true
start_adhoc
deadline=$((SECONDS + WAIT_S))
while (( SECONDS < deadline )); do check_health && break; sleep 0.5; done
if [[ $HEALTH_CODE == 200 ]]; then
  log "ROLLBACK OK: ad-hoc bridge pid $(port_pid) healthy on $BASE (dies on reboot; not supervised)"
else
  printf '[swap] ROLLBACK ALSO FAILED: ad-hoc bridge health HTTP %s; see %s\n' "$HEALTH_CODE" "$ROLLBACK_LOG" >&2
fi
exit 1
