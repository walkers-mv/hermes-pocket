#!/usr/bin/env bash
# Apply / check / revert hermes-0.19.0-approval-rules.patch (package S5,
# decided D8) on the installed Hermes Agent. The patch touches TWO files:
#   tools/approval.py
#     * new config key `command_denylist` (Block), same entry format as
#       `command_allowlist` (Auto): a dangerous-pattern key ("recursive
#       delete"), an exact command, or a shell glob ("podman *"). A match is
#       DENIED after HARDLINE / sudo-stdin / approvals.deny and BEFORE yolo,
#       mode=off, the allowlist, the smart helper and any prompt. Result
#       message: "BLOCKED by approval rule '<key>' ...". Also honoured by the
#       execute_code guard for the key "execute_code".
#     * both lists are re-read through load_config_readonly() (cached on
#       config.yaml's mtime_ns/size); the in-memory permanent set is REPLACED
#       when command_allowlist changes, so adds and removals apply without a
#       restart. 'once' / 'session' approvals are untouched; 'always' still
#       writes command_allowlist (now appending, keeping the file's order).
#   gateway/platforms/api_server.py
#     * GET /v1/approval-patterns -> {object:"list", data:[{key, description,
#       hardline}]} (read-only, from the HARDLINE + dangerous-pattern tables)
#     * /v1/capabilities: features.approval_rules = {deny: true,
#       live_reload: true}, endpoints.approval_patterns
#
# STACKS on the other three local patches. Order after `hermes update`:
#   1. apply-hermes-cancel-on-disconnect.sh
#   2. apply-hermes-session-rewind-compress.sh   (S1)
#   3. apply-hermes-run-toolsets.sh              (S4)
#   4. apply-hermes-approval-rules.sh            (this one, S5)
#   5. apply-hermes-steer.sh                     (steer, stacks on this one)
# This script refuses to apply unless 1-3 report "applied". Revert in the
# reverse order (this one first; S4's --revert refuses while S5 is applied).
#
# Idempotent: applying twice is a no-op. It does NOT restart anything; the
# running gateway keeps the old code until a human restarts it.
#
# Safety gates (each one fails loudly and changes nothing):
#   * hermes-agent version must be exactly 0.19.0.
#   * cancel + S1 + S4 patches must already be applied (their own --check).
#   * sha256 of each function this patch edits or calls (located by AST, so
#     line shifts don't matter) must match the code it was written against.
#     Edited functions are accepted in their pre-patch or patched form; new
#     functions must be absent or in their patched form.
#
# Usage: patches/apply-hermes-approval-rules.sh [--check|--revert]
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
PATCH="$HERE/hermes-0.19.0-approval-rules.patch"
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
APPROVAL_TARGET="$SITE/tools/approval.py"
TARGETS=("$API_TARGET" "$APPROVAL_TARGET")
SUFFIX=".orig-approval-rules-$EXPECTED_VERSION"
echo "hermes-agent $VERSION"
echo "targets: $API_TARGET"
echo "         $APPROVAL_TARGET"

if [[ "$VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "REFUSING: patch written for hermes-agent $EXPECTED_VERSION, installed is $VERSION." >&2
  echo "Check whether upstream shipped command_denylist / live approval rules; otherwise re-port by hand." >&2
  exit 1
fi

# Prerequisites: the three patches this one stacks on. Their --check is
# read-only. (On --revert we skip this: removing S5 must always be possible.)
if [[ "$MODE" != "revert" ]]; then
  for pre in apply-hermes-cancel-on-disconnect.sh apply-hermes-session-rewind-compress.sh \
             apply-hermes-run-toolsets.sh; do
    if "$HERE/$pre" --check >/dev/null 2>&1; then
      echo "ok   prerequisite $pre: applied"
    else
      echo "REFUSING: prerequisite $pre is not applied (run it first; order: cancel, S1, S4, S5)." >&2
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

AP=tools/approval.py
API=gateway/platforms/api_server.py
# name  pre-patch-hash  patched-hash   ("missing" = new in this patch)
# Optional further hashes = the patched form with steer (apply-hermes-steer.sh)
# and then approval-binding stacked on top, so this --check stays truthful
# with them applied.
EDITED=(
  "$AP approve_permanent 174535e0be8afd8e7b81ff464a7e278acaa2740148091555c9c3a8968c1287ad 14b7f0199e9c0b30a81b41201553d7ab35805517bc533b79c2ff2d9519bb5a50"
  "$AP load_permanent 4524b3f4130aac18d4820a760f57e0199b1096e7717d11d9904a2c56f2a496d8 87bfd2df7af2eeb5744c6a8228a589557dc6604b2f6acdd94d80b076199a3741"
  "$AP is_approved 0a30cc13592578c14b601be6ae05b493807fe940b3a13a1d2830f64a236b57d4 799b9de1b607c84a3f91687e2813092a1c35edf9f3a02ea061e38dc36d6b02e5"
  "$AP _command_matches_permanent_allowlist 7591fd9d6f4572ce77cc8249f5bbc8d8ff08c6545defbd3194e96d42047f21a0 04acc873e471490e8590c99e329f956d5ab77172f411dc86208b85b8e305a96b"
  "$AP load_permanent_allowlist 9a0d297b9a9fff6e616461c0b8c6fcb787b847861c234a9e43dab706aaeb8c33 6b8bd23448baeb0d376a2b2f0d49d391bb3eaf61367cb91fe9b8244f5cb36cfe"
  "$AP save_permanent_allowlist e68437d0e4609d3c7c245a576bd6a62382ff8bd71b585bc02918e57a73c15940 03dd69cca694fd60f36ee90afc5f682de47e43f9d3997abf4329635fc4ae701a"
  "$AP check_dangerous_command 56de7c7b4973b101fb7d876f7f738fa35770841e4f7b93c709ebb75a8235bbcd 551773c00ce7ad27ab0787ff8cde7142e260768f5f3a1d9c334b3c24c2438ced"
  "$AP check_all_command_guards bdfade9db7b9ac126fc82b6e8fad0f48b0488f6e9851c7c60127170d0d3c4491 dfb17280d7f3d6619af480c3d159654fb62ea5966441ca644bab71afb67616a9"
  "$AP check_execute_code_guard 9aacd3839ddc10d16b45dd086dd13c151343acf66b1b04519d06aa24b70389f0 c332b88c6261c1c1325a300fe6905bf9943cb742d2fc55771a9b5ed05885c34b"
  "$AP _read_rule_list missing a990521286f8daa261f0b6c9e0ee2437469c41f65ccbf1e0e7fe19247bada192"
  "$AP _config_rule_lists missing 0fc179e1ec03852c437878cc9ff00664b7eceae3ae9ab768e1895d4c113b6ec6"
  "$AP _refresh_permanent_allowlist missing 150eecd31779ea859c0502b5c81c1eec6e9fe4b632b4bf39f47099fb32c1c168"
  "$AP _dangerous_pattern_keys missing 2d9a6bf4251294044130cf97d3361f9401098635d6e3d835fa470a4804e016c4"
  "$AP _denylist_candidates missing 988aa906c496494f947601c968c114fb2ff325287b39b7ac29d64aa33789297d"
  "$AP _match_command_denylist missing e35dd1f1eabc6901426d4512f3a41f40088c8e1278b996f67dd6468da240b6b4"
  "$AP _denylist_block_result missing 6ee665d64163afa1c698d97dee3f8e669fa21275d9e69f93408c58d172f1e3fc"
  "$AP list_approval_patterns missing 36e9f3aff1dac99865b6cbc06f7e2d7446671630c5b7a2356ccdbccef61a4c1a"
  "$API APIServerAdapter._handle_capabilities a8eb44f62a0e91a20d2cf39d3636cba764ccbd5fb9dd6741884854c3f1032ba0 ccabd8e1af3c4470d2138a2557266fbb70f5694feb1b355d0d3e9a05d962e769 bce8bc597528298807625e6ba646586dbe9f017bf5b7f8ab009c89fdf4ddc0e7 6cae77f1b9d222078f654bf419fa19f1975ae088b56e6ec92e73e636eef2a5c6"
  "$API APIServerAdapter._http_route_table 3302d79cec6711db33544c8122d0c8e0d46be8bb8d2130838f677dbed1d3336d a86fa431639ef243801323e548e32112272b1f6070502af55f6b7d9a4a038644 a0f19a44b2de86e622d6b6f2f5cfc9566aed6021f5f91099c278d5f75940fac2"
  "$API APIServerAdapter._handle_approval_patterns missing 769a6e8d1f17353c8ac9f0eda44296b1835a68a96456b1c994afd572010be61b"
)
# Called, unchanged: the patch relies on their contracts.
CALLED=(
  "$AP detect_dangerous_command a858667a817c752564200de4cb211f56925f548e5eb36a21ac8ebebc17c6e0ef"
  "$AP _command_detection_variants 3143151dc25e3af65d610e285ad3fb26065431b458fa335200f663bc0ebe7c03"
  "$AP _iter_top_level_shell_segments 6616fd37d1e56034a9099179a81f4745cbb3c329cb8976b8fb6d6c9ba7216945"
  "$AP _execution_flag_findings fe104921ab639c8c6b8b60cfe710cb71afb3f62483799b3adc99934f3c2a90b7"
  "$AP _approval_key_aliases f6ab9f673606a51b6618285e4e09c2d3da98f7d26831fbbe0702e070fcfea762"
  "$AP _normalize_command_for_detection 028a2c541cf5f25ce3aaf332f58af2e85bc14990e81fdd32aad5aac9e03a2162"
  "$AP _command_parser_limit_exceeded 826a8dce16b66271bcfefd7f2fb8cb5e7650ff24ffec466204bf16634f9b9bf9"
  "$AP _match_user_deny_rule a91e703d68568f7135775782c94449f4abab507b3ecdbb10d7cad0785c4040a0"
  "$API APIServerAdapter._check_auth 8425e23853d3915fff3744fee3db33cd2245be25c04d8b01251daaa958516592"
  "hermes_cli/config.py load_config_readonly 19587fb63a7ea757187ba52672edd5882b36b152998bdb3924466928e268e895"
  "hermes_cli/config.py _load_config_impl 85856b6b11eb702a8f0f772982a4588023a10be04ce12cc5e71f9769d242d0b4"
)
for row in "${EDITED[@]}" "${CALLED[@]}"; do
  # shellcheck disable=SC2086
  check_hash $row
done
if (( FAIL )); then
  echo "REFUSING: upstream code this patch edits/calls changed since $EXPECTED_VERSION (+cancel+S1+S4)." >&2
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
    echo "REFUSING: patch neither applies nor reverses cleanly under $SITE." >&2
    exit 1 ;;
  check:applied) echo "applied"; exit 0 ;;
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
