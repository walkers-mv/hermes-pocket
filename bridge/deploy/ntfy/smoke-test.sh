#!/usr/bin/env bash
# Smoke test for bridge/deploy/ntfy/server.yml. It touches no live state:
# it runs the pinned ntfy binary by hand on a scratch loopback port with a
# throwaway cache/auth dir, checks the ACL and UnifiedPush behaviour, checks that
# nothing listens off-loopback, and then stops it.
#
#   bash bridge/deploy/ntfy/smoke-test.sh            # port 2587
#   NTFY_BIN=... PORT=... bash bridge/deploy/ntfy/smoke-test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CONF="$HERE/server.yml"
NTFY_BIN="${NTFY_BIN:-$HOME/toolchains/ntfy/current/ntfy}"
PORT="${PORT:-2587}"
B="http://127.0.0.1:$PORT"
S="$(mktemp -d)"
TOPIC="upSmk$(head -c 64 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 9)"   # 14 chars, like UP topics
PASS="$(head -c 64 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 20)"
U="phone:$PASS"
fail=0; pid=""

cleanup() { [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf "$S"; }
trap cleanup EXIT

if ss -ltn | grep -q ":$PORT "; then echo "port $PORT busy"; exit 2; fi

"$NTFY_BIN" serve --config "$CONF" --listen-http "127.0.0.1:$PORT" \
  --cache-file "$S/cache.db" --auth-file "$S/user.db" >"$S/server.log" 2>&1 &
pid=$!
for _ in $(seq 30); do curl -fs -o /dev/null "$B/v1/health" && break; sleep 0.2; done

A=(--config "$CONF" --auth-file "$S/user.db")
NTFY_PASSWORD="$PASS" "$NTFY_BIN" user "${A[@]}" add --role=user phone >/dev/null
"$NTFY_BIN" access "${A[@]}" phone 'up*' read-only >/dev/null

check() {  # check <label> <expected> <curl args...>
  local label="$1" want="$2"; shift 2
  local got; got="$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$@" || true)"
  if [[ "$got" == "$want" ]]; then echo "PASS $label ($got)"; else echo "FAIL $label (want $want, got $got)"; fail=1; fi
}

# 1. subscriber (phone user) receives an anonymous publish to an up* topic
curl -s -N -m 4 -u "$U" "$B/$TOPIC/json" >"$S/sub.out" & sub=$!
sleep 1
check "anon publish to up* topic" 200 -X POST -H 'Content-Type: application/json' \
  --data-raw '{"event_id":"evt_smoke","kind":"smoke"}' "$B/$TOPIC"
wait "$sub" || true
if grep -q '"event":"message"' "$S/sub.out" && grep -q 'evt_smoke' "$S/sub.out"; then
  echo "PASS phone subscriber received the message"; else echo "FAIL phone subscriber got nothing"; fail=1; fi
check "anon UnifiedPush-style POST ?up=1"   200 --data-binary 'opaque' "$B/$TOPIC?up=1"
check "phone websocket subscribe"           101 --http1.1 -u "$U" -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$B/$TOPIC/ws"

# 2. deny-all everywhere else
check "anon subscribe up* (write-only)"     403 "$B/$TOPIC/json?poll=1"
check "anon publish to non-up topic"        403 -d x "$B/othertopic"
check "anon read non-up topic"              403 "$B/othertopic/json?poll=1"
check "phone publish up* (read-only)"       403 -u "$U" -d x "$B/$TOPIC"
check "phone read non-up topic"             403 -u "$U" "$B/othertopic/json?poll=1"
check "wrong password"                      401 -u phone:wrong "$B/$TOPIC/json?poll=1"
check "web app disabled"                    404 "$B/"

# 3. nothing listens on a non-loopback interface
socks="$(ss -Hltunp | grep "pid=$pid," | awk '{print $5}')"
echo "ntfy sockets: ${socks:-none}"
if [[ -n "$socks" ]] && ! grep -qv '^127\.0\.0\.1:' <<<"$socks"; then echo "PASS loopback only"; else echo "FAIL non-loopback socket"; fail=1; fi

# 4. the server log holds no payloads or passwords
if grep -qE "evt_smoke|opaque|$PASS" "$S/server.log"; then echo "FAIL log contains payload/secret"; fail=1; else echo "PASS log has no payload/secret"; fi

kill "$pid"; wait "$pid" 2>/dev/null || true; pid=""
if ss -ltn | grep -q ":$PORT "; then echo "FAIL still listening"; fail=1; else echo "PASS stopped"; fi
[[ $fail == 0 ]] && echo "ALL PASS" || { echo "SOME FAILED"; exit 1; }
