#!/usr/bin/env bash
# Deploy the bridge from a release-pinned checkout (hardening A2).
#
# TEMPLATE: the defaults below assume the layout in deploy/cutover.md (working checkout
# ~/hermes-mobile, live worktree ~/hermes-mobile-live, branch main). Set HM_BRIDGE_URL to
# your bridge's address (e.g. http://100.x.y.z:8643, your node's `tailscale ip -4`) for
# --status and the printed checks.
#
#   bridge/deploy/deploy.sh [--dry-run] <commit-ish>   deploy that commit
#   bridge/deploy/deploy.sh [--dry-run] --rollback     go back to the release active before
#                                                      the last deploy (the deploy state file)
#   bridge/deploy/deploy.sh --status                   running/live/previous vs main HEAD
#   bridge/deploy/deploy.sh [--dry-run] --init <commit-ish>
#                                   one-time (cutover.md): create the live worktree
#
# A deploy: (1) checks the commit is on main in the working checkout,
# (2) runs the bridge test suite at that commit in a throwaway clone (uv sync --frozen +
# pytest), (3) tags it deploy-YYYYMMDD-HHMM (reuses an existing deploy-* tag on that
# commit), (4) moves the live worktree (detached) to the tag, (5) `uv sync --frozen` in
# <live>/bridge, then (6) PRINTS the restart command and the post-restart checks.
# It NEVER restarts, stops or reconfigures anything: the restart is the owner's call.
#
# Deploy state (P2-2): every successful deploy records the commit/tag it moved OFF in
# $HM_DEPLOY_STATE (default <dir of the live checkout>/.hermes-mobile-deploy-state), a
# small history: `current <sha> <tag>` plus `previous <sha> <tag>` lines, newest last.
# --rollback pops the newest `previous` (so it returns to the release just moved off, even
# when an older already-tagged commit was redeployed), and refuses if `current` doesn't
# match the live checkout. With no state file yet (cut over before P2-2) it falls back to
# the old rule: the newest deploy-* tag older than the live one. A rollback is a deploy
# too (same suite + sync steps) but is not pushed onto the history.
#
# --dry-run prints every changing step instead of running it (and skips the test run).
# Read-only git commands still run, so the plan shows real commits and tags.
#
# Exit: 0 = live checkout moved + synced (restart pending), or --status/--dry-run done.
#       1 = failed before the live checkout moved (tests failed, ...): nothing changed
#           except possibly a removed new tag; or a sync failure that was restored.
#       2 = refused (bad args, commit not on the branch, dirty live checkout, ...).
#       3 = the live checkout moved and `uv sync` failed AND restoring the old commit
#           failed too: do NOT restart; fix <live>/bridge/.venv by hand (cutover.md).
#
# Overrides (tests point these at fakes): HM_SOURCE_REPO (~/hermes-mobile),
# HM_LIVE_DIR (~/hermes-mobile-live), HM_DEPLOY_BRANCH (main), UV_BIN (uv),
# GIT_BIN (git), HM_NOW (YYYYMMDD-HHMM), HM_BRIDGE_URL, HM_HEALTH_TOKEN_FILE, CURL_BIN,
# HM_RESTART_CMD (printed only, never run), HM_LOCK_FILE, HM_DEPLOY_STATE.
set -uo pipefail

# Local, per-machine settings (never in the repo): plain VAR=value lines, see cutover.md.
HM_DEPLOY_ENV="${HM_DEPLOY_ENV:-$HOME/.config/hermes-mobile/deploy.env}"
# Only fills variables that are not already set, so the environment always wins.
if [[ -f "$HM_DEPLOY_ENV" ]]; then
  while IFS='=' read -r _k _v; do
    [[ "$_k" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    _v="${_v%%#*}"; _v="${_v%"${_v##*[![:space:]]}"}"; _v="${_v//\$HOME/$HOME}"
    [[ -z "${!_k+x}" ]] && export "$_k=$_v"
  done < "$HM_DEPLOY_ENV"
  unset _k _v
fi
SRC="${HM_SOURCE_REPO:-$HOME/hermes-mobile}"
LIVE="${HM_LIVE_DIR:-$HOME/hermes-mobile-live}"
BRANCH="${HM_DEPLOY_BRANCH:-main}"
UV="${UV_BIN:-uv}"
GIT="${GIT_BIN:-git}"
CURL="${CURL_BIN:-curl}"
URL="${HM_BRIDGE_URL:-http://100.x.y.z:8643}"  # REPLACE 100.x.y.z (or set HM_BRIDGE_URL)
TOKEN_FILE="${HM_HEALTH_TOKEN_FILE:-$HOME/.config/hermes-mobile/healthcheck_token}"
RESTART_CMD="${HM_RESTART_CMD:-systemctl --user restart hermes-mobile-bridge}"
LOCK="${HM_LOCK_FILE:-${XDG_RUNTIME_DIR:-/tmp}/hermes-mobile-deploy.lock}"
STATE="${HM_DEPLOY_STATE:-$(dirname "$LIVE")/.hermes-mobile-deploy-state}"
STATE_KEEP=20  # previous-release lines kept
PREFIX="deploy-"
export LC_ALL=C  # tag names sort and compare bytewise (deploy-YYYYMMDD-HHMM[-N])

say() { printf 'deploy: %s\n' "$*"; }
refuse() { printf 'deploy: REFUSED: %s\n' "$*" >&2; exit 2; }
fail() { printf 'deploy: FAILED: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

DRY=0 MODE="" TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --rollback) MODE="${MODE:+x}rollback" ;;
    --status) MODE="${MODE:+x}status" ;;
    --init) MODE="${MODE:+x}init" ;;
    -h|--help) usage; exit 0 ;;
    -*) refuse "unknown option $1 (see --help)" ;;
    *) [ -z "$TARGET" ] || refuse "one commit-ish only"; TARGET="$1" ;;
  esac
  shift
done
case "$MODE" in
  x*) refuse "--rollback, --status and --init don't combine" ;;
  "") MODE=deploy; [ -n "$TARGET" ] || { usage >&2; exit 2; } ;;
  init) [ -n "$TARGET" ] || refuse "--init needs a commit-ish" ;;
  rollback|status) [ -z "$TARGET" ] || refuse "--$MODE takes no commit-ish" ;;
esac

g() { "$GIT" -C "$SRC" "$@"; }          # read-only queries on the working checkout
gl() { "$GIT" -C "$LIVE" "$@"; }         # read-only queries on the live checkout
run() {                                   # a changing step: printed, and run unless --dry-run
  if [ "$DRY" = 1 ]; then printf 'deploy: [dry-run] would run: %s\n' "$*"; return 0; fi
  say "run: $*"; "$@"
}
short() { printf '%s' "${1:0:12}"; }

g rev-parse --git-dir >/dev/null 2>&1 || refuse "$SRC is not a git checkout"
BRANCH_SHA="$(g rev-parse -q --verify "refs/heads/$BRANCH^{commit}" 2>/dev/null)" \
  || refuse "no branch $BRANCH in $SRC"

live_exists() { [ -e "$LIVE/.git" ]; }
live_sha() { gl rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null; }
# deploy-* tags (lightweight) pointing at $1, newest name last
tags_at() { g for-each-ref --format='%(refname:short)' --points-at "$1" "refs/tags/$PREFIX*" | sort; }
all_tags() { g for-each-ref --format='%(refname:short) %(objectname)' "refs/tags/$PREFIX*" | sort; }

# ------------------------------------------------------------------ deploy state (P2-2)
state_current() { [ -r "$STATE" ] && awk '$1=="current"{print $2" "$3}' "$STATE"; }
state_prev() { [ -r "$STATE" ] && awk '$1=="previous"{l=$2" "$3} END{if(l)print l}' "$STATE"; }
# write_state <sha> <tag> <push|pop|reset> [<moved-off sha> <moved-off tag>]; atomic replace.
write_state() {
  local sha="$1" tag="$2" how="$3" old="${4:-}" oldtag="${5:--}" prev tmp
  prev="$( [ -r "$STATE" ] && [ "$how" != reset ] && awk '$1=="previous"{print}' "$STATE")"
  [ "$how" = pop ] && prev="$(printf '%s\n' "$prev" | sed '$d')"
  [ "$how" = push ] && [ -n "$old" ] && [ "$old" != "$sha" ] && prev="$(printf '%s\nprevious %s %s' "$prev" "$old" "$oldtag")"
  prev="$(printf '%s\n' "$prev" | sed '/^$/d' | tail -n "$STATE_KEEP")"
  mkdir -p "$(dirname "$STATE")" || return 1
  tmp="$STATE.tmp.$$"
  { printf '# hermes-mobile deploy state, written by deploy.sh; do not edit by hand\n'
    printf 'current %s %s\n' "$sha" "${tag:--}"
    if [ -n "$prev" ]; then printf '%s\n' "$prev"; fi
  } >"$tmp" && mv -f "$tmp" "$STATE" || { rm -f "$tmp"; return 1; }
}

# ------------------------------------------------------------------ --status
running_commit() {  # "<commit> <credential>" from /agent/status; empty if unknown
  [ -r "$TOKEN_FILE" ] || return 0
  command -v "$CURL" >/dev/null 2>&1 || return 0
  # F10: the token goes through a file descriptor (printf is a builtin), never curl's argv,
  # which any local user can read in /proc/<pid>/cmdline.
  # R7: the credential is "monitor" for a read-only monitoring token; a device token
  # (full privilege) answers without the field.
  "$CURL" -fsS --max-time 5 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")") \
    "$URL/agent/status" 2>/dev/null \
    | python3 -c 'import json,sys
try:
    b = json.load(sys.stdin)
    if b["bridge"]["commit"]: print(b["bridge"]["commit"], b.get("credential") or "device")
except Exception: pass' 2>/dev/null
}

if [ "$MODE" = status ]; then
  say "branch   $BRANCH @ $(short "$BRANCH_SHA")"
  if live_exists; then
    L="$(live_sha)"
    say "live     $LIVE @ $(short "$L") tag=$(tags_at "$L" | tail -n1)"
  else
    L=""
    say "live     $LIVE does not exist (not cut over yet: see bridge/deploy/cutover.md)"
  fi
  R="$(running_commit)"
  CRED="${R#* }"; R="${R%% *}"
  if [ -n "$R" ] && [ "$CRED" != monitor ]; then
    say "WARNING: $TOKEN_FILE is a FULL-PRIVILEGE device token; use a read-only one:"
    say "  hermes-mobile monitor-token rotate ops-healthcheck --create --token-file $TOKEN_FILE"
    say "  then revoke the old ops-healthcheck device (docs/ops-runbook.md, \"Healthcheck token\")"
  fi
  if [ -n "$R" ]; then
    say "running  $(short "$R") tag=$(tags_at "$R" | tail -n1)"
    [ -n "$L" ] && [ "$R" != "$L" ] && say "RESTART PENDING: the live checkout moved but the service still runs $(short "$R")"
  else
    say "running  unknown (no healthcheck token, token refused, or bridge unreachable); assuming the live checkout"
    R="$L"
  fi
  if [ -n "$R" ]; then
    N="$(g rev-list --count "$R..$BRANCH_SHA" 2>/dev/null || echo '?')"
    if [ "$N" = 0 ]; then say "undeployed: none (running = $BRANCH)"
    else say "undeployed: $N commit(s) on $BRANCH not running:"; g log --oneline "$R..$BRANCH_SHA" | sed 's/^/  /'; fi
    g merge-base --is-ancestor "$R" "$BRANCH_SHA" 2>/dev/null \
      || say "WARNING: the running commit is not on $BRANCH"
  fi
  P="$(state_prev)"
  if [ -n "$P" ]; then
    say "previous ${P#* } ($(short "${P%% *}")) -- --rollback returns here"
  elif [ -r "$STATE" ]; then
    say "previous none recorded ($STATE); --rollback refuses"
  else
    say "previous no deploy state yet ($STATE); --rollback uses the deploy-* tag order"
  fi
  say "recent deploy tags:"; all_tags | tail -n5 | while read -r t s; do printf '  %s %s\n' "$t" "$(short "$s")"; done
  exit 0
fi

# ------------------------------------------------------------------ lock
if [ "$DRY" = 0 ]; then
  exec 9>"$LOCK" || refuse "can't open lock $LOCK"
  command -v flock >/dev/null 2>&1 && { flock -n 9 || refuse "another deploy is running ($LOCK)"; }
fi

# ------------------------------------------------------------------ pick the commit
OLD=""
if [ "$MODE" = init ]; then
  live_exists && refuse "$LIVE already exists; use a plain deploy"
  [ -e "$LIVE" ] && refuse "$LIVE exists but is not a checkout; move it away first"
else
  live_exists || refuse "$LIVE is not a checkout yet: do the one-time cutover first (bridge/deploy/cutover.md, --init)"
  OLD="$(live_sha)" || refuse "can't read the live checkout's HEAD"
  [ -z "$(gl status --porcelain --untracked-files=no 2>/dev/null)" ] \
    || refuse "$LIVE has local changes to tracked files; the live checkout is never edited by hand"
fi

OLD_TAG=""
[ -n "$OLD" ] && OLD_TAG="$(tags_at "$OLD" | tail -n1)"
C="$(state_current)"
[ -n "$OLD" ] && [ "${C%% *}" = "$OLD" ] && [ -n "${C#* }" ] && [ "${C#* }" != - ] && OLD_TAG="${C#* }"

if [ "$MODE" = rollback ] && [ -r "$STATE" ]; then
  [ "${C%% *}" = "$OLD" ] \
    || refuse "the deploy state ($STATE) says the live checkout is at $(short "${C%% *}") but it is at $(short "$OLD") (moved by hand?); deploy a commit-ish instead"
  P="$(state_prev)"
  [ -n "$P" ] || refuse "no previous release recorded in $STATE to roll back to; deploy a commit-ish instead"
  SHA="${P%% *}" TAG="${P#* }"
  g rev-parse -q --verify "$SHA^{commit}" >/dev/null || refuse "the recorded previous commit $(short "$SHA") is gone from $SRC"
  # use the recorded tag only if it still points there; otherwise the tag step finds/makes one
  [ "$TAG" != - ] && [ "$(g rev-parse -q --verify "refs/tags/$TAG^{commit}" 2>/dev/null)" = "$SHA" ] || TAG=""
  say "rollback: ${OLD_TAG:-$(short "$OLD")} ($(short "$OLD")) -> ${TAG:-$(short "$SHA")} ($(short "$SHA")) [deploy state]"
elif [ "$MODE" = rollback ]; then
  say "rollback: no deploy state yet ($STATE); using the deploy-* tag order"
  CUR_TAG="$(tags_at "$OLD" | tail -n1)"
  [ -n "$CUR_TAG" ] || refuse "the live commit $(short "$OLD") has no $PREFIX* tag, so 'previous' is undefined; deploy a commit-ish instead"
  TAG="" SHA=""
  while read -r t s; do  # newest tag older than the current one, on a different commit
    [ -n "$t" ] || continue
    [[ "$t" < "$CUR_TAG" ]] && [ "$s" != "$OLD" ] && { TAG="$t"; SHA="$s"; }
  done < <(all_tags)
  [ -n "$TAG" ] || refuse "no $PREFIX* tag before $CUR_TAG to roll back to"
  say "rollback: $CUR_TAG ($(short "$OLD")) -> $TAG ($(short "$SHA"))"
else
  SHA="$(g rev-parse -q --verify "$TARGET^{commit}" 2>/dev/null)" || refuse "unknown commit-ish '$TARGET'"
  TAG=""
fi

g merge-base --is-ancestor "$SHA" "$BRANCH_SHA" \
  || refuse "$(short "$SHA") is not on $BRANCH (HEAD $(short "$BRANCH_SHA")); deploys come from $BRANCH only"
[ -n "$OLD" ] && [ "$OLD" = "$SHA" ] && say "the live checkout is already at $(short "$SHA"); re-checking and re-syncing"

# ------------------------------------------------------------------ test at that commit
TEST_DIR=""
cleanup() { [ -n "$TEST_DIR" ] && rm -rf "$TEST_DIR"; }
trap cleanup EXIT
if [ "$DRY" = 1 ]; then
  say "[dry-run] would run the bridge suite at $(short "$SHA") in a throwaway clone (skipped)"
else
  TEST_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-deploy-test.XXXXXX")" || fail "mktemp"
  say "testing $(short "$SHA") in $TEST_DIR"
  "$GIT" clone -q --shared --no-checkout "$SRC" "$TEST_DIR/repo" || fail "clone for the test run"
  "$GIT" -C "$TEST_DIR/repo" checkout -q --detach "$SHA" || fail "checkout $SHA for the test run"
  # The suite is hermetic (fake Hermes, tmp HERMES_HOME/XDG dirs); strip live settings anyway.
  ( cd "$TEST_DIR/repo/bridge" \
    && env -u HERMES_MOBILE_DB -u HERMES_API_KEY -u HERMES_API_URL -u CREDENTIALS_DIRECTORY \
         "$UV" sync --frozen -q \
    && env -u HERMES_MOBILE_DB -u HERMES_API_KEY -u HERMES_API_URL -u CREDENTIALS_DIRECTORY \
         "$UV" run --frozen pytest -q -p no:cacheprovider ) \
    || fail "the bridge suite failed at $(short "$SHA"); nothing deployed"
  say "suite green at $(short "$SHA")"
  rm -rf "$TEST_DIR"; TEST_DIR=""
fi

# ------------------------------------------------------------------ tag
NEW_TAG=0
if [ -z "$TAG" ]; then
  TAG="$(tags_at "$SHA" | tail -n1)"
  if [ -n "$TAG" ]; then
    say "reusing tag $TAG"
  else
    BASE="$PREFIX${HM_NOW:-$(date +%Y%m%d-%H%M)}"
    TAG="$BASE"; n=2
    while g rev-parse -q --verify "refs/tags/$TAG" >/dev/null; do TAG="$BASE-$n"; n=$((n + 1)); done
    run "$GIT" -C "$SRC" tag "$TAG" "$SHA" || fail "couldn't create tag $TAG"
    NEW_TAG=1
  fi
fi

# ------------------------------------------------------------------ move the live checkout
if [ "$MODE" = init ]; then
  run "$GIT" -C "$SRC" worktree add -q --detach "$LIVE" "$TAG" \
    || { [ "$NEW_TAG" = 1 ] && [ "$DRY" = 0 ] && g tag -d "$TAG" >/dev/null; fail "couldn't create $LIVE"; }
else
  run "$GIT" -C "$LIVE" checkout -q --detach "$TAG" \
    || { [ "$NEW_TAG" = 1 ] && [ "$DRY" = 0 ] && g tag -d "$TAG" >/dev/null; fail "couldn't move $LIVE to $TAG"; }
fi

if [ "$DRY" = 1 ]; then
  printf 'deploy: [dry-run] would run: (cd %s/bridge && %s sync --frozen)\n' "$LIVE" "$UV"
elif ! ( cd "$LIVE/bridge" && say "run: $UV sync --frozen (in $LIVE/bridge)" && "$UV" sync --frozen ); then
  if [ -z "$OLD" ]; then
    printf 'deploy: FAILED: uv sync in the new %s/bridge; the service is not using it yet (fix, then re-run uv sync --frozen there)\n' "$LIVE" >&2
    exit 1
  fi
  say "uv sync failed: restoring $LIVE to $(short "$OLD")"
  [ "$NEW_TAG" = 1 ] && g tag -d "$TAG" >/dev/null
  if "$GIT" -C "$LIVE" checkout -q --detach "$OLD" && ( cd "$LIVE/bridge" && "$UV" sync --frozen ); then
    fail "uv sync failed at $TAG; live checkout restored to $(short "$OLD") and re-synced. No restart needed."
  fi
  printf 'deploy: ROLLBACK FAILED: %s is at an unknown state. Do NOT restart the bridge. See cutover.md "uv sync failed".\n' "$LIVE" >&2
  exit 3
fi

# ------------------------------------------------------------------ record (P2-2)
if [ "$DRY" = 1 ]; then
  say "[dry-run] would record the deploy in $STATE"
else
  case "$MODE" in
    init) HOW=reset ;;
    rollback) [ -r "$STATE" ] && HOW=pop || HOW=push ;;  # legacy rollback starts the record
    *) HOW=push ;;
  esac
  if [ "$MODE" = rollback ] && [ "$HOW" = push ]; then
    write_state "$SHA" "$TAG" reset  # nothing older is known; don't record the release left
  elif [ -n "$OLD" ] && [ "$OLD" = "$SHA" ] && [ -r "$STATE" ] && [ "${C%% *}" = "$SHA" ]; then
    :  # same commit re-synced: nothing to record
  else
    write_state "$SHA" "$TAG" "$HOW" "$OLD" "$OLD_TAG"
  fi || printf 'deploy: WARNING: could not write the deploy state %s; --rollback may not know the previous release\n' "$STATE" >&2
fi

# ------------------------------------------------------------------ hand over
DRYTAG=""; [ "$DRY" = 1 ] && DRYTAG="[dry-run] would leave "
cat <<EOF
deploy: ${DRYTAG}$LIVE is at $TAG ($(short "$SHA")); the running service is unchanged.
deploy: NOT restarted. To go live (the owner's OK), run:

    $RESTART_CMD

deploy: then check it (want: active, /health 200 status ok, bridge.commit = $SHA):

    systemctl --user is-active hermes-mobile-bridge
    # $TOKEN_FILE: the read-only monitoring token (hermes-mobile monitor-token)
    AUTH() { printf 'Authorization: Bearer %s\n' "\$(cat $TOKEN_FILE)"; }   # keeps the token out of argv
    curl -fsS -H @<(AUTH) $URL/health
    curl -fsS -H @<(AUTH) $URL/agent/status | python3 -c 'import json,sys; b=json.load(sys.stdin)["bridge"]; print(b["commit"], b["tag"], "undeployed=%s" % b["undeployed"]); sys.exit(b["commit"] != "$SHA")'
    $0 --status

deploy: if it's unhealthy: $0 --rollback, then the restart command again.
EOF
exit 0
