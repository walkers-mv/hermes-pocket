#!/usr/bin/env bash
# Apply / check / revert hermes-0.19.0-approval-binding.patch (lane approvals,
# finding R1) on the installed Hermes Agent. The patch touches TWO files:
#   tools/approval.py
#     * _await_gateway_decision mints approval_data["approval_id"] (32 hex
#       chars, secrets.token_hex, always fresh, never taken from the caller)
#       before it queues the entry and notifies; the API server copies
#       approval_data into the approval.request event, so the event names the
#       exact pending entry.
#     * new resolve_gateway_approval_by_id(session_key, approval_id, choice):
#       finds and removes THAT entry under _lock (consumed at most once) and
#       wakes its waiter. No match -> 0. It never falls back to the oldest
#       entry (resolve_gateway_approval's FIFO, still used by /approve etc.).
#   gateway/platforms/api_server.py
#     * POST /v1/runs/{run_id}/approval accepts "approval_id":
#         given  -> resolve_gateway_approval_by_id on this run's approval
#                   session only (so another run's id never matches);
#                   409 approval_stale when it is not pending (answered,
#                   timed out, unknown, other run); 400 invalid_approval_id
#                   when not a non-empty string <=128 chars or combined
#                   with all/resolve_all.
#         absent -> unchanged upstream FIFO behaviour (other clients).
#       approval.responded and the JSON reply carry approval_id.
#     * /v1/capabilities: features.run_approval_binding = true
#
# STACKS SEVENTH (LAST) on the other local patches. Order after `hermes update`:
#   1. apply-hermes-cancel-on-disconnect.sh
#   2. apply-hermes-session-rewind-compress.sh   (S1)
#   3. apply-hermes-run-toolsets.sh              (S4)
#   4. apply-hermes-approval-rules.sh            (S5)
#   5. apply-hermes-steer.sh                     (steer)
#   6. apply-hermes-profile-confirm.sh           (R3 profile-confirm)
#   7. apply-hermes-approval-binding.sh          (this one)
# This script refuses to apply unless 1-6 report "applied". Revert in the
# reverse order (this one first).
#
# The bridge needs this patch: without it, approval.request has no
# approval_id and the bridge refuses every approval answer (409
# approval_binding_unavailable; /health approvals.bound=false). Apply it in the
# same deploy as a bridge that has the R1 fix.
#
# Idempotent: applying twice is a no-op. It does NOT restart anything; the
# running gateway keeps the old code until a human restarts it.
#
# Safety gates (each one fails loudly and changes nothing):
#   * hermes-agent version must be exactly 0.19.0.
#   * cancel + S1 + S4 + S5 + steer + profile-confirm must already be applied
#     (their --check).
#   * sha256 of each function this patch edits or calls (located by AST, so
#     line shifts don't matter) must match the code it was written against.
#     Edited functions are accepted in their pre-patch (profile-confirm-stacked) or
#     patched form; the new function must be absent or in its patched form.
#   * --check (and apply) also import the installed module and exercise the
#     binding in-process: an id is minted per request, a wrong id resolves
#     nothing, the right one exactly once.
#
# Usage: patches/apply-hermes-approval-binding.sh [--check|--revert]
#   (no flag)  apply. Exit 0 = applied now or already applied.
#   --check    report only. Exit 0 = applied, 3 = not applied but would apply
#              cleanly, 1 = version/hash/prerequisite/patch mismatch.
#   --revert   reverse the patch, then verify both files are byte-identical to
#              the backups taken before applying. Exit 0 = reverted or not
#              applied.
#   HERMES_PY=/path/to/python   interpreter of the hermes-agent tool env
#                               (default: the uv tool install). Point it at a
#                               scratch copy to test.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/hermes-0.19.0-approval-binding.patch"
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
TARGETS=("$API_TARGET" "$SITE/tools/approval.py")
SUFFIX=".orig-approval-binding-$EXPECTED_VERSION"
echo "hermes-agent $VERSION"
echo "target: $API_TARGET"

if [[ "$VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "REFUSING: patch written for hermes-agent $EXPECTED_VERSION, installed is $VERSION." >&2
  echo "Check whether upstream binds run approvals to an id; otherwise re-port by hand." >&2
  exit 1
fi

# Prerequisites: the six patches this one stacks on. Their --check is
# read-only. (On --revert we skip this: removing this one must always be possible.)
if [[ "$MODE" != "revert" ]]; then
  for pre in apply-hermes-cancel-on-disconnect.sh apply-hermes-session-rewind-compress.sh \
             apply-hermes-run-toolsets.sh apply-hermes-approval-rules.sh apply-hermes-steer.sh \
             apply-hermes-profile-confirm.sh; do
    if "$HERE/$pre" --check >/dev/null 2>&1; then
      echo "ok   prerequisite $pre: applied"
    else
      echo "REFUSING: prerequisite $pre is not applied (run it first; order: cancel, S1, S4, S5, steer, profile-confirm, approval-binding)." >&2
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
AP=tools/approval.py
# name  pre-patch-hash (profile-confirm-stacked)  patched-hash   ("missing" = new in this patch)
EDITED=(
  "$API APIServerAdapter._handle_capabilities bce8bc597528298807625e6ba646586dbe9f017bf5b7f8ab009c89fdf4ddc0e7 6cae77f1b9d222078f654bf419fa19f1975ae088b56e6ec92e73e636eef2a5c6"
  "$API APIServerAdapter._handle_run_approval da7a77b5a622026818d9c2ceef661abd9d56ecc1770d6090e45f419edda0d268 14ba048590a7135d5d20cfe0decff62aa5b4a0cc59e6ff3105c18b71a4464ff5"
  "$AP _await_gateway_decision 01aa3e2fa2840374b717bfe3059321e485d128ad31c2dfc6bec86c693d897faf bbe77fea3941c6d0a960dcfce7fad37fadc29ed7cf08241b18cc512ed87dc9be"
  "$AP resolve_gateway_approval_by_id missing e9be07109889d254a04fe9eca05355af4900dc52e1c961461cbaca8991e0a73f"
)
# Called or relied on, unchanged: _handle_runs holds the _approval_notify
# closure that copies approval_data (now with approval_id) into the
# approval.request event; _ApprovalEntry keeps that dict as .data;
# resolve_gateway_approval stays the no-id path; unregister_gateway_notify
# drops the queue when a run ends (so its ids go stale).
CALLED=(
  "$API APIServerAdapter._handle_runs 2366cedd2b2af1e4cc03647777a1788b9d8237d0546fa7fb83541a194a3552e9"
  "$API APIServerAdapter._check_auth 8425e23853d3915fff3744fee3db33cd2245be25c04d8b01251daaa958516592"
  "$API _openai_error 09f3f76cdccc25602ab303e58ece36610cfe1cecb7b36844ed3f50336988a2fc"
  "$AP _ApprovalEntry.__init__ 6943f5c7746b9b9622628fd1e2d7e2ef376a955b41456cc6eef8ac00be9c9826"
  "$AP resolve_gateway_approval 6ec41ebd1da00c97d565bf798a75be7cfb306441457559876f551631a38cafa1"
  "$AP unregister_gateway_notify 2e6297c77e125977cbf63e8058db911ce3e3c306a896fb15f0b0bb511ff07cb7"
)
for row in "${EDITED[@]}" "${CALLED[@]}"; do
  # shellcheck disable=SC2086
  check_hash $row
done
if (( FAIL )); then
  echo "REFUSING: upstream code this patch edits/calls changed since $EXPECTED_VERSION (+cancel+S1+S4+S5+steer+profile-confirm)." >&2
  echo "Diff the function(s) above against the 0.19.0 source and re-port the patch." >&2
  exit 1
fi

# Behaviour, from the INSTALLED module (fresh interpreter, -I): the by-id
# resolver exists, an id is minted per request, a wrong id resolves nothing
# and the right one exactly once. In-process only: no gateway, no config
# writes, no network; the answer arrives inside the notify callback, so
# nothing waits on the approval timeout.
binding_present() {
  "$HERMES_PY" -I - <<'PY'
import tools.approval as a
fn = getattr(a, "resolve_gateway_approval_by_id", None)
if fn is None:
    print("resolve_gateway_approval_by_id ABSENT"); raise SystemExit(1)
key = "__approval_binding_check__"
seen = {}
def notify(data):
    aid = data.get("approval_id")
    seen["id"] = aid
    seen["wrong"] = fn(key, "0" * 32, "deny")
    seen["right"] = fn(key, aid, "deny") if isinstance(aid, str) else -1
    seen["again"] = fn(key, aid, "deny") if isinstance(aid, str) else -1
out = a._await_gateway_decision(key, notify, {"command": "true", "pattern_key": "binding check"})
aid = seen.get("id")
ok = (isinstance(aid, str) and len(aid) == 32 and seen.get("wrong") == 0
      and seen.get("right") == 1 and seen.get("again") == 0
      and out.get("resolved") is True and out.get("choice") == "deny")
print(("approval binding live: %s" % a.__file__) if ok else
      "approval binding BROKEN: %r" % ({k: seen.get(k) for k in ("wrong", "right", "again")},))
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
    binding_present || { echo "REFUSING: patch reverses cleanly but the binding is not live in the installed module." >&2; exit 1; }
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
  binding_present || { echo "post-apply: approval binding check failed" >&2; exit 1; }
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
