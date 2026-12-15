#!/usr/bin/env bash
# Apply / check / revert hermes-0.19.0-steer.patch (lane steer-agent) on the
# installed Hermes Agent. The patch touches ONE file,
# gateway/platforms/api_server.py, and adds:
#   POST /v1/runs/{run_id}/steer  body {"text": "..."}. Calls the live run's
#        AIAgent.steer(text) (run_agent.py): no interrupt; the text lands in
#        the model's context after the current tool batch / before the next
#        API call, the same mechanism as display.busy_input_mode: steer on
#        Telegram/Discord/CLI.
#          200 {"run_id", "steered": true, "status": "steered"}
#          404 run_not_found      (neither _active_run_agents nor _active_run_tasks)
#          409 run_not_steerable  (no live agent yet, agent lacks steer(), run
#                                  stopping or its task done, or steer() -> False)
#          400 invalid_json       (body not a JSON object)
#          400 empty_steer_text   (text missing / not a string / blank)
#        Auth: self._check_auth(request), like every other run route. The
#        steering text is never logged (length only).
#   /v1/capabilities: features.run_steer = true, endpoints.run_steer
#
# STACKS FIFTH on the other local patches. Order after `hermes update`:
#   1. apply-hermes-cancel-on-disconnect.sh
#   2. apply-hermes-session-rewind-compress.sh   (S1)
#   3. apply-hermes-run-toolsets.sh              (S4)
#   4. apply-hermes-approval-rules.sh            (S5)
#   5. apply-hermes-steer.sh                     (this one)
# This script refuses to apply unless 1-4 report "applied". Revert in the
# reverse order (this one first).
#
# Idempotent: applying twice is a no-op. It does NOT restart anything; the
# running gateway keeps the old code until a human restarts it.
#
# Safety gates (each one fails loudly and changes nothing):
#   * hermes-agent version must be exactly 0.19.0.
#   * cancel + S1 + S4 + S5 patches must already be applied (their own --check).
#   * sha256 of each function this patch edits or calls (located by AST, so
#     line shifts don't matter) must match the code it was written against.
#     Edited functions are accepted in their pre-patch (S5-stacked) or patched
#     form; the new handler must be absent or in its patched form.
#   * --check (and apply) also import the installed module and assert the
#     ("POST", "/v1/runs/{run_id}/steer", _handle_steer_run) row is in
#     APIServerAdapter._http_route_table().
#
# Usage: patches/apply-hermes-steer.sh [--check|--revert]
#   (no flag)  apply. Exit 0 = applied now or already applied.
#   --check    report only. Exit 0 = applied (and route present), 3 = not
#              applied but would apply cleanly, 1 = version/hash/prerequisite/
#              patch/route mismatch.
#   --revert   reverse the patch, then verify the file is byte-identical to the
#              backup taken before applying. Exit 0 = reverted or not applied.
#   HERMES_PY=/path/to/python   interpreter of the hermes-agent tool env
#                               (default: the uv tool install). Point it at a
#                               scratch copy to test.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/hermes-0.19.0-steer.patch"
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
SUFFIX=".orig-steer-$EXPECTED_VERSION"
echo "hermes-agent $VERSION"
echo "target: $API_TARGET"

if [[ "$VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "REFUSING: patch written for hermes-agent $EXPECTED_VERSION, installed is $VERSION." >&2
  echo "Check whether upstream shipped POST /v1/runs/{run_id}/steer; otherwise re-port by hand." >&2
  exit 1
fi

# Prerequisites: the four patches this one stacks on. Their --check is
# read-only. (On --revert we skip this: removing steer must always be possible.)
if [[ "$MODE" != "revert" ]]; then
  for pre in apply-hermes-cancel-on-disconnect.sh apply-hermes-session-rewind-compress.sh \
             apply-hermes-run-toolsets.sh apply-hermes-approval-rules.sh; do
    if "$HERE/$pre" --check >/dev/null 2>&1; then
      echo "ok   prerequisite $pre: applied"
    else
      echo "REFUSING: prerequisite $pre is not applied (run it first; order: cancel, S1, S4, S5, steer)." >&2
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
# name  pre-patch-hash (S5-stacked)  patched-hash   ("missing" = new in this patch)
# An optional third hash = the patched form with approval-binding
# (apply-hermes-approval-binding.sh) stacked on top, so --check stays truthful.
EDITED=(
  "$API APIServerAdapter._http_route_table a86fa431639ef243801323e548e32112272b1f6070502af55f6b7d9a4a038644 a0f19a44b2de86e622d6b6f2f5cfc9566aed6021f5f91099c278d5f75940fac2"
  "$API APIServerAdapter._handle_capabilities ccabd8e1af3c4470d2138a2557266fbb70f5694feb1b355d0d3e9a05d962e769 bce8bc597528298807625e6ba646586dbe9f017bf5b7f8ab009c89fdf4ddc0e7 6cae77f1b9d222078f654bf419fa19f1975ae088b56e6ec92e73e636eef2a5c6"
  "$API APIServerAdapter._handle_steer_run missing 1510a7ab6ecc9f37d60720b56dd9f084eed119956037e2c9bb6aa655b4f56bc2"
)
# Called or mirrored, unchanged: the patch relies on their contracts.
#   _handle_stop_run is the model the new handler mirrors and sits directly
#   above it (the patch's context lines); steer/_drain_pending_steer are the
#   agent-side contract (steer(text) -> bool, False on blank; thread-safe).
CALLED=(
  "$API APIServerAdapter._handle_stop_run 5b604e6723e4c1db3fd45bde6d2f6863f6da75574f321408e9efda4385b260e0"
  "$API APIServerAdapter._check_auth 8425e23853d3915fff3744fee3db33cd2245be25c04d8b01251daaa958516592"
  "$API _openai_error 09f3f76cdccc25602ab303e58ece36610cfe1cecb7b36844ed3f50336988a2fc"
  "run_agent.py AIAgent.steer bacc472bc46b12469388b0bb2ec4a76a23388fa32e6d99b2deafbde4e103eca6"
  "run_agent.py AIAgent._drain_pending_steer f97b9ca8a1eb17b202bb7448eabde59d980a9bc4f191e193846db3281779de97"
)
for row in "${EDITED[@]}" "${CALLED[@]}"; do
  # shellcheck disable=SC2086
  check_hash $row
done
if (( FAIL )); then
  echo "REFUSING: upstream code this patch edits/calls changed since $EXPECTED_VERSION (+cancel+S1+S4+S5)." >&2
  echo "Diff the function(s) above against the 0.19.0 source and re-port the patch." >&2
  exit 1
fi

# Route presence, from the INSTALLED module (fresh interpreter, -I): the steer
# row must be in APIServerAdapter._http_route_table() and bound to the new
# handler. No adapter __init__, no config, no network.
route_present() {
  "$HERMES_PY" -I - <<'PY'
import gateway.platforms.api_server as m
a = object.__new__(m.APIServerAdapter)
rows = [(meth, path, getattr(h, "__name__", "?")) for meth, path, h in a._http_route_table()]
want = ("POST", "/v1/runs/{run_id}/steer", "_handle_steer_run")
print(("route present: %r  (%s)" % (want, m.__file__)) if want in rows else "route ABSENT")
raise SystemExit(0 if want in rows else 1)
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
    route_present || { echo "REFUSING: patch reverses cleanly but the route is not in the route table." >&2; exit 1; }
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
    read -r file qual _orig want _stacked <<<"$row"
    [[ "$(fn_hash "$SITE/$file" "$qual")" == "$want" ]] \
      || { echo "post-apply hash mismatch: $file::$qual" >&2; exit 1; }
  done
  route_present || { echo "post-apply: steer route missing from _http_route_table()" >&2; exit 1; }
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
