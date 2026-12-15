#!/usr/bin/env bash
# Apply / check / revert hermes-0.19.0-run-toolsets.patch (package S4, decided
# D7) on the installed Hermes Agent. The patch touches ONE file,
# gateway/platforms/api_server.py, and adds:
#   POST /v1/runs  optional body field `toolsets: [name, ...]`. The run's agent
#                  gets the INTERSECTION with platform_toolsets.api_server
#                  (narrow only, never wider). Unknown name -> 400
#                  unknown_toolset; no overlap -> 400 toolsets_not_enabled;
#                  malformed -> 400 invalid_toolsets; field absent -> unchanged.
#                  The 202 body echoes the effective `toolsets` when given.
#   /v1/capabilities: features.run_toolsets = true
#
# STACKS on the other two local patches. Order after `hermes update`:
#   1. apply-hermes-cancel-on-disconnect.sh
#   2. apply-hermes-session-rewind-compress.sh   (S1)
#   3. apply-hermes-run-toolsets.sh              (this one, S4)
#   4. apply-hermes-approval-rules.sh            (S5, stacks on this one)
#   5. apply-hermes-steer.sh                     (steer, stacks on S5)
# This script refuses to apply unless 1 and 2 report "applied". Revert in the
# reverse order (S5 first: --revert here refuses while S5 is applied).
#
# Idempotent: applying twice is a no-op. It does NOT restart anything; the
# running gateway keeps the old code until a human restarts it.
#
# Safety gates (each one fails loudly and changes nothing):
#   * hermes-agent version must be exactly 0.19.0.
#   * cancel + S1 patches must already be applied (their own --check).
#   * sha256 of each function this patch edits or calls (located by AST, so
#     line shifts don't matter) must match the code it was written against:
#       gateway/platforms/api_server.py  APIServerAdapter._create_agent
#                                        APIServerAdapter._handle_runs
#                                        APIServerAdapter._handle_capabilities (S1 form)
#                                        APIServerAdapter._resolve_run_toolsets (absent or patched)
#       hermes_cli/tools_config.py       _get_platform_tools
#       toolsets.py                      validate_toolset
#       gateway/run.py                   _load_gateway_config
#     Each api_server.py function is accepted in its pre-patch or patched form.
#     _handle_runs must also keep its @_admit_api_agent_request decorator
#     (checked separately: the source-segment hash excludes decorators).
#
# Usage: patches/apply-hermes-run-toolsets.sh [--check|--revert]
#   (no flag)  apply. Exit 0 = applied now or already applied.
#   --check    report only. Exit 0 = applied, 3 = not applied but would apply
#              cleanly, 1 = version/hash/prerequisite/patch mismatch.
#   --revert   reverse the patch, then verify the file is byte-identical to the
#              backup taken before applying. Exit 0 = reverted or not applied.
#   HERMES_PY=/path/to/python   interpreter of the hermes-agent tool env
#                               (default: the uv tool install). Point it at a
#                               scratch copy to test.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/hermes-0.19.0-run-toolsets.patch"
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
TARGET="$("$HERMES_PY" -I -c 'import gateway.platforms.api_server as m; print(m.__file__)')"
VERSION="$("$HERMES_PY" -I -c 'import importlib.metadata as md; print(md.version("hermes-agent"))' 2>/dev/null || echo unknown)"
SITE="${TARGET%/gateway/platforms/api_server.py}"
BACKUP="$TARGET.orig-run-toolsets-$EXPECTED_VERSION"
echo "hermes-agent $VERSION"
echo "target: $TARGET"

if [[ "$VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "REFUSING: patch written for hermes-agent $EXPECTED_VERSION, installed is $VERSION." >&2
  echo "Check whether upstream shipped per-request toolsets on /v1/runs; otherwise re-port by hand." >&2
  exit 1
fi

# Prerequisites: the two patches this one stacks on. Their --check is
# read-only. (On --revert we skip this: removing S4 must always be possible.)
if [[ "$MODE" != "revert" ]]; then
  for pre in apply-hermes-cancel-on-disconnect.sh apply-hermes-session-rewind-compress.sh; do
    if "$HERE/$pre" --check >/dev/null 2>&1; then
      echo "ok   prerequisite $pre: applied"
    else
      echo "REFUSING: prerequisite $pre is not applied (run it first; order: cancel, S1, S4)." >&2
      exit 1
    fi
  done
fi

# S5 sits on top of this patch: it must be reverted first.
if [[ "$MODE" == "revert" && -x "$HERE/apply-hermes-approval-rules.sh" ]] \
   && "$HERE/apply-hermes-approval-rules.sh" --check >/dev/null 2>&1; then
  echo "REFUSING: S5 (apply-hermes-approval-rules.sh) is applied on top; --revert it first." >&2
  exit 1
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

# Decorators of one method, by AST (the source-segment hash above excludes
# them, so a hunk landing between a decorator and its def would go unseen).
decorators() {
  "$HERMES_PY" -I - "$1" "$2" <<'PY'
import ast, sys
path, qual = sys.argv[1], sys.argv[2]
cls, _, name = qual.rpartition(".")
body = next(n.body for n in ast.parse(open(path, encoding="utf-8").read()).body
            if isinstance(n, ast.ClassDef) and n.name == cls)
fn = next((n for n in body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name), None)
print(",".join(ast.unparse(d) for d in fn.decorator_list) if fn else "missing")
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
CREATE_ORIG=c73aae1bfa01f6a121c9ff9f19fb52d52746d3de5cfc2c2dd312feb15798a5aa
CREATE_PATCHED=6e59613fcb0e67326486e9791b161a47c42683c3b0723717581e607fd506ea48
RUNS_ORIG=037ae3d912b69855d7c534c248c7e888d1db69d625d52c21c7cae88fe6004a1b
RUNS_PATCHED=2366cedd2b2af1e4cc03647777a1788b9d8237d0546fa7fb83541a194a3552e9
CAPS_ORIG=abb683000533158247dc95416769e10aeeae7ac188aef02b0f4e1028eab489a3   # S1-patched form
CAPS_PATCHED=a8eb44f62a0e91a20d2cf39d3636cba764ccbd5fb9dd6741884854c3f1032ba0
# S5 (approval rules) stacks on top and adds features.approval_rules here;
# accept that form so this --check stays truthful with S5 applied.
CAPS_S5=ccabd8e1af3c4470d2138a2557266fbb70f5694feb1b355d0d3e9a05d962e769
# steer (apply-hermes-steer.sh) stacks fifth and adds features/endpoints.run_steer.
CAPS_STEER=bce8bc597528298807625e6ba646586dbe9f017bf5b7f8ab009c89fdf4ddc0e7
# approval-binding (apply-hermes-approval-binding.sh) stacks last and adds
# features.run_approval_binding.
CAPS_BINDING=6cae77f1b9d222078f654bf419fa19f1975ae088b56e6ec92e73e636eef2a5c6
RESOLVE_PATCHED=76501fb7e622c5520f4cee9684230c21a80106770a2f5c6452dfb3f9d6aaf007
check_hash "$API" APIServerAdapter._create_agent "$CREATE_ORIG" "$CREATE_PATCHED"
check_hash "$API" APIServerAdapter._handle_runs "$RUNS_ORIG" "$RUNS_PATCHED"
check_hash "$API" APIServerAdapter._handle_capabilities "$CAPS_ORIG" "$CAPS_PATCHED" "$CAPS_S5" "$CAPS_STEER" "$CAPS_BINDING"
check_hash "$API" APIServerAdapter._resolve_run_toolsets missing "$RESOLVE_PATCHED"
check_hash hermes_cli/tools_config.py _get_platform_tools \
  d134416fb13ce239145279ec346cf00a1578371575ecb05b2fee8cc46edbab6d
check_hash toolsets.py validate_toolset \
  6cbb9ae01b490c1cd06cd6eaa9a3fb69942ff6408d92d6b0634643635a82cd03
check_hash gateway/run.py _load_gateway_config \
  a1d7b981866dd3d0e639f576435d4f5f221a13b3b494d41fb5d23065aeebd517
if [[ "$(decorators "$SITE/$API" APIServerAdapter._handle_runs)" != "_admit_api_agent_request" ]]; then
  echo "CHANGED  $API::APIServerAdapter._handle_runs decorators (expected _admit_api_agent_request)" >&2
  FAIL=1
fi
if (( FAIL )); then
  echo "REFUSING: upstream code this patch edits/calls changed since $EXPECTED_VERSION (+cancel+S1)." >&2
  echo "Diff the function(s) above against the 0.19.0 source and re-port the patch." >&2
  exit 1
fi

applied() { patch -d "$SITE" -p1 -R --dry-run --silent -f < "$PATCH" >/dev/null 2>&1; }
applies() { patch -d "$SITE" -p1 --dry-run --silent -f < "$PATCH" >/dev/null 2>&1; }

if applied; then STATE=applied
elif applies; then STATE=clean
else STATE=mismatch
fi

case "$MODE:$STATE" in
  *:mismatch)
    echo "REFUSING: patch neither applies nor reverses cleanly on $TARGET." >&2
    exit 1 ;;
  check:applied) echo "applied"; exit 0 ;;
  check:clean)   echo "not applied; would apply cleanly"; exit 3 ;;
  apply:applied) echo "already applied; nothing to do"; exit 0 ;;
  revert:clean)  echo "not applied; nothing to revert"; exit 0 ;;
esac

# uv hardlinks site-packages files to its cache. Break the link first so the
# edit doesn't also rewrite the cached wheel contents.
cp -p "$TARGET" "$TARGET.tmp.$$" && mv -f "$TARGET.tmp.$$" "$TARGET"

if [[ "$MODE" == "apply" ]]; then
  # Pre-patch copy, taken once (never overwritten by a later run).
  [[ -e "$BACKUP" ]] || cp -p "$TARGET" "$BACKUP"
  patch -d "$SITE" -p1 --no-backup-if-mismatch -f < "$PATCH"
  "$HERMES_PY" -I -m py_compile "$TARGET"
  for pair in "_create_agent:$CREATE_PATCHED" "_handle_runs:$RUNS_PATCHED" \
              "_handle_capabilities:$CAPS_PATCHED" "_resolve_run_toolsets:$RESOLVE_PATCHED"; do
    [[ "$(fn_hash "$TARGET" "APIServerAdapter.${pair%%:*}")" == "${pair#*:}" ]] \
      || { echo "post-apply hash mismatch: ${pair%%:*}" >&2; exit 1; }
  done
  [[ "$(decorators "$TARGET" APIServerAdapter._handle_runs)" == "_admit_api_agent_request" \
     && "$(decorators "$TARGET" APIServerAdapter._resolve_run_toolsets)" == "staticmethod" ]] \
    || { echo "post-apply decorator mismatch on _handle_runs/_resolve_run_toolsets" >&2; exit 1; }
  echo "applied. Pre-patch backup: $BACKUP"
  echo "Restart the Hermes gateway to load it (not done by this script)."
else
  patch -d "$SITE" -p1 -R --no-backup-if-mismatch -f < "$PATCH"
  "$HERMES_PY" -I -m py_compile "$TARGET"
  if [[ -e "$BACKUP" ]]; then
    if cmp -s "$TARGET" "$BACKUP"; then
      echo "reverted; byte-identical to $BACKUP"
    else
      echo "WARNING: reverted, but the file differs from $BACKUP (another patch changed it since?)." >&2
      exit 1
    fi
  else
    echo "reverted (no backup on disk to compare against)"
  fi
  echo "Restart the Hermes gateway to unload it (not done by this script)."
fi
