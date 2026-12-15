#!/usr/bin/env bash
# Guarded Hermes update (hardening A3a). One command instead of the runbook's
# eight: record the version, `hermes update`, re-apply the seven local patches in
# order, run every --check; on ANY failure, reinstall the recorded version, re-apply
# and re-check the patches, and exit non-zero saying what failed.
#
#   patches/hermes-update.sh [--dry-run] [--] [hermes update args...]
#
#   --dry-run   print the plan (versions, commands) and change nothing.
#   other args  passed through to `hermes update` (e.g. --yes).
#
# It NEVER restarts the gateway: the running gateway keeps the code it loaded
# until the owner restarts it (the command is printed at the end).
#
# Why it refuses non-"pip" installs: on a git-checkout install, `hermes update`
# restarts every gateway itself (hermes_cli/main.py, "Auto-restart ALL gateways
# after update"), which would load the code before the patches are back. On this
# box Hermes is a `uv tool` install ("Install method: pip"), where `hermes update`
# runs `uv tool upgrade hermes-agent` and restarts nothing (_cmd_update_pip).
#
# Rollback = `uv tool install hermes-agent==<recorded> --force --python <X.Y>`,
# matching how it is installed (uv-receipt.toml: hermes-agent==<ver>, Python 3.13).
#
# Exit: 0 = updated (or already current), patches applied + checked.
#       1 = update failed, rolled back to the recorded version, patches re-applied
#           and checked (safe state; restart optional).
#       2 = refused before changing anything (bad args, unknown version/method).
#       3 = ROLLBACK FAILED: Hermes on disk is in an unknown state. Do NOT restart
#           the gateway (the running one still has the old, patched code loaded).
#
# Overrides (tests point these at fakes): HERMES_BIN, UV_BIN, HERMES_PY,
# HERMES_PATCHES_DIR, HERMES_GATEWAY_RESTART_CMD (printed only, never run).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCHES_DIR="${HERMES_PATCHES_DIR:-$HERE}"
HERMES_BIN="${HERMES_BIN:-hermes}"
UV_BIN="${UV_BIN:-uv}"
HERMES_PY="${HERMES_PY:-$HOME/.local/share/uv/tools/hermes-agent/bin/python}"
export HERMES_PY
RESTART_CMD="${HERMES_GATEWAY_RESTART_CMD:-systemctl --user restart hermes-gateway}"
PATCHES=(  # order matters: each stacks on the ones before it
  apply-hermes-cancel-on-disconnect.sh   # cancel
  apply-hermes-session-rewind-compress.sh  # S1
  apply-hermes-run-toolsets.sh           # S4
  apply-hermes-approval-rules.sh         # S5
  apply-hermes-steer.sh                  # steer (stacks on S1+S4+S5)
  apply-hermes-profile-confirm.sh        # R3 profile-confirm (stacks on steer)
  apply-hermes-approval-binding.sh       # R1 approval binding (LAST: stacks on all six)
)

DRY=0
PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --) shift; PASS+=("$@"); break ;;
    *) PASS+=("$1") ;;
  esac
  shift
done
for a in "${PASS[@]+"${PASS[@]}"}"; do
  case "$a" in
    --gateway|--check) echo "hermes-update: refusing to pass $a through (not an install run)" >&2; exit 2 ;;
  esac
done

say() { printf 'hermes-update: %s\n' "$*"; }
die_refused() { printf 'hermes-update: REFUSED: %s\n' "$*" >&2; exit 2; }

hermes_version() {  # "Hermes Agent v0.19.0 (2026.7.20)" -> 0.19.0
  "$HERMES_BIN" --version 2>/dev/null | sed -n 's/^Hermes Agent v\([0-9][0-9A-Za-z.+-]*\).*/\1/p' | head -n1
}
install_method() {
  "$HERMES_BIN" --version 2>/dev/null | sed -n 's/^Install method: *\([A-Za-z0-9_-]*\).*/\1/p' | head -n1
}

OLD="$(hermes_version)"
[ -n "$OLD" ] || die_refused "could not read the current version from '$HERMES_BIN --version'"
METHOD="$(install_method)"
[ "$METHOD" = "pip" ] || die_refused "install method is '${METHOD:-unknown}', not 'pip' (uv tool): a non-pip 'hermes update' restarts the gateway itself"
PYVER="$("$HERMES_PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)"
[ -n "$PYVER" ] || die_refused "could not run the hermes-agent interpreter ($HERMES_PY)"
for p in "${PATCHES[@]}"; do
  [ -x "$PATCHES_DIR/$p" ] || die_refused "missing or not executable: $PATCHES_DIR/$p"
done

REINSTALL=("$UV_BIN" tool install "hermes-agent==$OLD" --force --python "$PYVER")

if [ "$DRY" = 1 ]; then
  say "DRY RUN: nothing will be changed. Plan:"
  say "  recorded version: $OLD (install method $METHOD, python $PYVER)"
  say "  1. $HERMES_BIN update ${PASS[*]-}"
  n=2
  for p in "${PATCHES[@]}"; do say "  $n. $PATCHES_DIR/$p"; n=$((n + 1)); done
  for p in "${PATCHES[@]}"; do say "  $n. $PATCHES_DIR/$p --check   (must exit 0)"; n=$((n + 1)); done
  say "  on any failure: ${REINSTALL[*]}"
  say "                  then re-apply and --check all seven again"
  say "  never run: $RESTART_CMD   (printed for you at the end)"
  exit 0
fi

apply_and_check() {  # sets FAILED to a one-line reason on failure
  local p rc
  for p in "${PATCHES[@]}"; do
    say "apply $p"
    "$PATCHES_DIR/$p"; rc=$?
    if [ $rc -ne 0 ]; then FAILED="$p exited $rc"; return 1; fi
  done
  for p in "${PATCHES[@]}"; do
    "$PATCHES_DIR/$p" --check >/dev/null 2>&1; rc=$?
    if [ $rc -ne 0 ]; then FAILED="$p --check exited $rc (0 = applied)"; return 1; fi
    say "check $p: applied"
  done
  return 0
}

rollback() {  # $1 = what failed
  local why="$1" now rc
  say "FAILED: $why"
  say "rolling back to $OLD: ${REINSTALL[*]}"
  "${REINSTALL[@]}"; rc=$?
  now="$(hermes_version)"
  if [ $rc -ne 0 ] || [ "$now" != "$OLD" ]; then
    rollback_failed "$why" "reinstall exited $rc, version now '${now:-unknown}'"
  fi
  FAILED=""
  if ! apply_and_check; then
    rollback_failed "$why" "after reinstalling $OLD: $FAILED"
  fi
  echo >&2
  echo "hermes-update: UPDATE FAILED ($why)." >&2
  echo "hermes-update: Rolled back to $OLD; all seven patches re-applied and checked." >&2
  echo "hermes-update: The gateway was not touched. Restarting it is safe but not needed: $RESTART_CMD" >&2
  exit 1
}

rollback_failed() {
  echo >&2
  echo "hermes-update: ROLLBACK FAILED. Update failure: $1. Rollback failure: $2." >&2
  echo "hermes-update: Hermes on disk is in an unknown state. Do NOT restart the gateway:" >&2
  echo "hermes-update: the running one still has the old, patched code loaded. See docs/ops-runbook.md." >&2
  exit 3
}

say "current version $OLD (install method $METHOD, python $PYVER)"
say "running: $HERMES_BIN update ${PASS[*]-}"
"$HERMES_BIN" update "${PASS[@]+"${PASS[@]}"}"; rc=$?
[ $rc -eq 0 ] || rollback "hermes update exited $rc"
NEW="$(hermes_version)"
[ -n "$NEW" ] || rollback "could not read the version after the update"
say "version now $NEW (was $OLD)"
FAILED=""
apply_and_check || rollback "on $NEW: $FAILED"

echo
say "OK: Hermes $OLD -> $NEW, all seven patches applied and checked."
say "The gateway still runs the old code. Restart it when ready (not done here):"
say "  $RESTART_CMD"
say "then verify /v1/capabilities (session_rewind, session_compress, run_toolsets, approval_rules, run_steer, run_approval_binding)"
say "and that /p/<profile>/health answers with X-Hermes-Profile: <profile> (profile-confirm)."
exit 0
