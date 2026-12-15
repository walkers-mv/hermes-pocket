#!/usr/bin/env bash
# Apply / check / revert hermes-0.19.0-profile-confirm.patch (lane profiles,
# finding R3) on the installed Hermes Agent. The patch touches ONE file,
# gateway/platforms/api_server.py, and makes every API response carry the
# profile it was ACTUALLY served as:
#   X-Hermes-Profile: <profile>   ("default" when there is no /p/ prefix, or when
#        gateway.multiplex_profiles is off and Hermes ignores the prefix).
#   The profile-prefix middleware records the served profile on the request;
#   an app.on_response_prepare hook stamps it before headers go out, so SSE
#   (StreamResponse) and error responses carry it too. A /p/<unknown>/ 404 from
#   the middleware carries none.
# The bridge (bridge/src/hermes_mobile_bridge/upstream.py) refuses any
# non-default-profile response that does not confirm the requested profile.
# No new route, no capabilities change (the header itself is the capability).
#
# STACKS SIXTH on the other local patches. Order after `hermes update`:
#   1. apply-hermes-cancel-on-disconnect.sh
#   2. apply-hermes-session-rewind-compress.sh   (S1)
#   3. apply-hermes-run-toolsets.sh              (S4)
#   4. apply-hermes-approval-rules.sh            (S5)
#   5. apply-hermes-steer.sh                     (steer)
#   6. apply-hermes-profile-confirm.sh           (this one)
#   7. apply-hermes-approval-binding.sh          (R1, stacks on this one)
# This script refuses to apply unless 1-5 report "applied". Revert in the
# reverse order (approval-binding first, then this one).
#
# Idempotent: applying twice is a no-op. It does NOT restart anything; the
# running gateway keeps the old code until a human restarts it.
#
# Safety gates (each one fails loudly and changes nothing):
#   * hermes-agent version must be exactly 0.19.0.
#   * the five patches above must already be applied (their own --check).
#   * sha256 of each function this patch edits or relies on (located by AST,
#     so line shifts don't matter) must match the code it was written against.
#     Edited functions are accepted in their pre-patch (steer-stacked) or
#     patched form; the new hook must be absent or in its patched form.
#   * --check (and apply) also import the installed module and exercise the
#     hook: a request served as "bob" must get X-Hermes-Profile: bob.
#
# Usage: patches/apply-hermes-profile-confirm.sh [--check|--revert]
#   (no flag)  apply. Exit 0 = applied now or already applied.
#   --check    report only. Exit 0 = applied (and hook works), 3 = not
#              applied but would apply cleanly, 1 = version/hash/prerequisite/
#              patch/hook mismatch.
#   --revert   reverse the patch, then verify the file is byte-identical to the
#              backup taken before applying. Exit 0 = reverted or not applied.
#   HERMES_PY=/path/to/python   interpreter of the hermes-agent tool env
#                               (default: the uv tool install). Point it at a
#                               scratch copy to test.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/hermes-0.19.0-profile-confirm.patch"
HERMES_PY="${HERMES_PY:-$HOME/.local/share/uv/tools/hermes-agent/bin/python}"
export HERMES_PY
EXPECTED_VERSION="0.19.0"
MODE="apply"
case "${1:-}" in
  "") ;;
  --check) MODE="check" ;;
  --revert) MODE="revert" ;;
  *) echo "usage: $0 [--check|--revert]" >&2; exit 2 ;;
esac

[[ -x "$HERMES_PY" ]] || { echo "hermes-agent python not found at $HERMES_PY" >&2; exit 2; }
command -v patch >/dev/null || { echo "'patch' is required" >&2; exit 2; }
[[ -r "$PATCH" ]] || { echo "patch file missing: $PATCH" >&2; exit 2; }

# -I: don't let the cwd shadow imports.
API_TARGET="$("$HERMES_PY" -I -c 'import gateway.platforms.api_server as m; print(m.__file__)')"
VERSION="$("$HERMES_PY" -I -c 'import importlib.metadata as md; print(md.version("hermes-agent"))' 2>/dev/null || echo unknown)"
SITE="${API_TARGET%/gateway/platforms/api_server.py}"
TARGETS=("$API_TARGET")
SUFFIX=".orig-profile-confirm-$EXPECTED_VERSION"
echo "hermes-agent $VERSION"
echo "target: $API_TARGET"

if [[ "$VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "REFUSING: patch written for hermes-agent $EXPECTED_VERSION, installed is $VERSION." >&2
  echo "Check whether upstream now reports the served profile (X-Hermes-Profile); otherwise re-port by hand." >&2
  exit 1
fi

# Prerequisites: the five patches this one stacks on. Their --check is
# read-only. (On --revert we skip this: removing it must always be possible.)
if [[ "$MODE" != "revert" ]]; then
  for pre in apply-hermes-cancel-on-disconnect.sh apply-hermes-session-rewind-compress.sh \
             apply-hermes-run-toolsets.sh apply-hermes-approval-rules.sh apply-hermes-steer.sh; do
    if "$HERE/$pre" --check >/dev/null 2>&1; then
      echo "ok   prerequisite $pre: applied"
    else
      echo "REFUSING: prerequisite $pre is not applied (run it first; order: cancel, S1, S4, S5, steer, profile-confirm)." >&2
      exit 1
    fi
  done
fi

# sha256 of one function's source text, located by AST (immune to line shifts).
fn_hash() {
  "$HERMES_PY" -I - "$1" "$2" <<'PY'
import ast, hashlib, sys
path, qual = sys.argv[1], sys.argv[2]
src = open(path, encoding="utf-8").read()
cls, _, name = qual.rpartition(".")
body = ast.parse(src).body
if cls:
    body = next((n.body for n in body if isinstance(n, ast.ClassDef) and n.name == cls), [])
fn = next((n for n in body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name), None)
print(hashlib.sha256(ast.get_source_segment(src, fn).encode()).hexdigest() if fn else "missing")
PY
}

FAIL=0
check_hash() {  # file qualname expected...
  local file="$1" qual="$2"; shift 2
  local got; got="$(fn_hash "$SITE/$file" "$qual")"
  for want in "$@"; do [[ "$got" == "$want" ]] && { echo "ok   $file::$qual"; return 0; }; done
  echo "CHANGED  $file::$qual  sha256=$got (expected ${*})" >&2
  FAIL=1
}

API=gateway/platforms/api_server.py
# name  pre-patch-hash (steer-stacked)  patched-hash   ("missing" = new in this patch)
EDITED=(
  "$API APIServerAdapter._make_profile_prefix_middleware cf83a4c58c8139e8d4211cffcbf809d4b85dc8cce38697f7537b90caa570c23f 36b4f4ac6e0470f0168a898f0a48237c0fae5084f03ab73c10d7c4b84f5762d2"
  "$API APIServerAdapter.connect ee8e84fd82239de5c7c0fb46175e3890002c3709e9445ffe3a4f85d604f507bb 2faf2671bfddc42ef8575979b58c8b1e6298d6b27e765d39f530bb71b36d0d7b"
  "$API APIServerAdapter._profile_confirm_on_prepare missing 10f0582086d5af99027f7031fd8bf5ddd783eb8b76c3b2c3227962436a138054"
)
# Relied on, unchanged: _resolve_request_profile returns None when multiplexing
# is off (the prefix is ignored: exactly the case the header must reveal) and
# the profile name only when it is really served; _profile_scope is what
# actually switches the profile home for that name.
CALLED=(
  "$API APIServerAdapter._resolve_request_profile c39fc8df53e4346f7cc3c3bca708f80ab5976a26e379e4398011179fefafd98e"
  "$API APIServerAdapter._profile_scope 519da3e00c04b0000c636d9079e9ccb2737795af8792d2bb3cc37bec22331e07"
)
for row in "${EDITED[@]}" "${CALLED[@]}"; do
  # shellcheck disable=SC2086
  check_hash $row
done
if (( FAIL )); then
  echo "REFUSING: upstream code this patch edits/calls changed since $EXPECTED_VERSION (+cancel+S1+S4+S5+steer)." >&2
  echo "Diff the function(s) above against the 0.19.0 source and re-port the patch." >&2
  exit 1
fi

# Hook behaviour, from the INSTALLED module (fresh interpreter, -I): the
# on_response_prepare hook must stamp the served profile, and connect() must
# register it. No adapter __init__, no config, no network.
route_present() {
  "$HERMES_PY" -I - <<'PY'
import asyncio, inspect
import gateway.platforms.api_server as m
class R(dict):
    pass
class Resp:
    def __init__(self):
        self.headers = {}
r = Resp()
asyncio.run(m.APIServerAdapter._profile_confirm_on_prepare(R(hermes_served_profile="bob"), r))
blank = Resp()
asyncio.run(m.APIServerAdapter._profile_confirm_on_prepare(R(), blank))
ok = (m.PROFILE_CONFIRM_HEADER == "X-Hermes-Profile" and r.headers == {"X-Hermes-Profile": "bob"}
      and blank.headers == {}
      and "on_response_prepare.append(self._profile_confirm_on_prepare)" in inspect.getsource(m.APIServerAdapter.connect))
print(("hook present: X-Hermes-Profile  (%s)" % m.__file__) if ok else "hook ABSENT or broken")
raise SystemExit(0 if ok else 1)
PY
}

applied() { patch -d "$SITE" -p1 -R --dry-run --silent -f < "$PATCH" >/dev/null 2>&1; }
applies() { patch -d "$SITE" -p1 --dry-run --silent -f < "$PATCH" >/dev/null 2>&1; }

if applied; then STATE=applied
elif applies; then STATE=clean
else STATE=mismatch
fi

case "$MODE:$STATE" in
  *:mismatch)
    echo "REFUSING: patch neither applies nor reverses cleanly under $SITE." >&2
    exit 1 ;;
  check:applied)
    route_present || { echo "REFUSING: patch reverses cleanly but the hook does not stamp the header." >&2; exit 1; }
    echo "applied"; exit 0 ;;
  check:clean)   echo "not applied; would apply cleanly"; exit 3 ;;
  apply:applied) echo "already applied; nothing to do"; exit 0 ;;
  revert:clean)  echo "not applied; nothing to revert"; exit 0 ;;
esac

# uv hardlinks site-packages files to its cache. Break the links first so the
# edit doesn't also rewrite the cached wheel contents.
for t in "${TARGETS[@]}"; do cp -p "$t" "$t.tmp.$$" && mv -f "$t.tmp.$$" "$t"; done

if [[ "$MODE" == "apply" ]]; then
  # Pre-patch copies, taken once (never overwritten by a later run).
  for t in "${TARGETS[@]}"; do [[ -e "$t$SUFFIX" ]] || cp -p "$t" "$t$SUFFIX"; done
  patch -d "$SITE" -p1 --no-backup-if-mismatch -f < "$PATCH"
  for t in "${TARGETS[@]}"; do "$HERMES_PY" -I -m py_compile "$t"; done
  for row in "${EDITED[@]}"; do
    read -r file qual _orig want <<<"$row"
    [[ "$(fn_hash "$SITE/$file" "$qual")" == "$want" ]] \
      || { echo "post-apply hash mismatch: $file::$qual" >&2; exit 1; }
  done
  route_present || { echo "post-apply: X-Hermes-Profile hook not working" >&2; exit 1; }
  echo "applied. Pre-patch backups: *$SUFFIX next to each target"
  echo "Restart the Hermes gateway to load it (not done by this script)."
else
  patch -d "$SITE" -p1 -R --no-backup-if-mismatch -f < "$PATCH"
  RC=0
  for t in "${TARGETS[@]}"; do
    "$HERMES_PY" -I -m py_compile "$t"
    if [[ -e "$t$SUFFIX" ]]; then
      if cmp -s "$t" "$t$SUFFIX"; then
        echo "reverted; byte-identical to $t$SUFFIX"
      else
        echo "WARNING: reverted, but $t differs from $t$SUFFIX (another patch changed it since?)." >&2
        RC=1
      fi
    else
      echo "reverted $t (no backup on disk to compare against)"
    fi
  done
  echo "Restart the Hermes gateway to unload it (not done by this script)."
  exit $RC
fi
