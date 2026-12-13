#!/usr/bin/env bash
# Apply / check / revert hermes-0.19.0-session-rewind-compress.patch on the
# installed Hermes Agent. The patch touches ONE file,
# gateway/platforms/api_server.py, and adds:
#   POST /api/sessions/{id}/rewind    (wraps SessionDB.rewind_to_message)
#   POST /api/sessions/{id}/compress  (mirrors the gateway /compress command)
#   fork: writes the CLI /branch `_branched_from` marker into model_config
#   /v1/capabilities: features.session_rewind / session_compress + endpoints
#
# Idempotent: applying twice is a no-op. `hermes update` replaces
# site-packages, so run it again after every update. It does NOT restart
# anything; the running gateway keeps the old code until a human restarts it.
#
# Safety gates (each one fails loudly and changes nothing):
#   * hermes-agent version must be exactly 0.19.0.
#   * The upstream functions this patch mirrors or wraps must be byte-identical
#     (sha256 of the function's source) to the 0.19.0 code it was written
#     against. If an update changed any of them, re-port by hand:
#       gateway/slash_commands.py        GatewaySlashCommandsMixin._handle_compress_command
#       hermes_state.py                  SessionDB.rewind_to_message
#       agent/conversation_compression.py compress_context
#       gateway/platforms/api_server.py  APIServerAdapter._handle_fork_session
#                                        (accepted in its 0.19.0 or patched form)
#
# Usage: patches/apply-hermes-session-rewind-compress.sh [--check|--revert]
#   (no flag)  apply. Exit 0 = applied now or already applied.
#   --check    report only. Exit 0 = applied, 3 = not applied but would apply
#              cleanly, 1 = version/hash/patch mismatch.
#   --revert   reverse the patch, then verify the file is byte-identical to the
#              backup taken before applying. Exit 0 = reverted or not applied.
#   HERMES_PY=/path/to/python   interpreter of the hermes-agent tool env
#                               (default: the uv tool install). Point it at a
#                               scratch copy to test.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/hermes-0.19.0-session-rewind-compress.patch"
HERMES_PY="${HERMES_PY:-$HOME/.local/share/uv/tools/hermes-agent/bin/python}"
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
BACKUP="$TARGET.orig-rewind-compress-$EXPECTED_VERSION"
echo "hermes-agent $VERSION"
echo "target: $TARGET"

if [[ "$VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "REFUSING: patch written for hermes-agent $EXPECTED_VERSION, installed is $VERSION." >&2
  echo "Check whether upstream shipped rewind/compress routes; otherwise re-port by hand." >&2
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

FAIL=0
check_hash() {  # file qualname expected...
  local file="$1" qual="$2"; shift 2
  local got; got="$(fn_hash "$SITE/$file" "$qual")"
  for want in "$@"; do [[ "$got" == "$want" ]] && { echo "ok   $file::$qual"; return 0; }; done
  echo "CHANGED  $file::$qual  sha256=$got (expected ${*})" >&2
  FAIL=1
}
check_hash gateway/slash_commands.py GatewaySlashCommandsMixin._handle_compress_command \
  5d60f0120cc431b8b7c55bec556b37dec2ad1a1f47d3c402f5dc4a8c50ed305d
check_hash hermes_state.py SessionDB.rewind_to_message \
  924ad13da25c34aa7a32e78621b37b716c2202a089500efcd88f22588ea3d239
check_hash agent/conversation_compression.py compress_context \
  7b9a6fdba4d3b926c2602d4e1eb7374e1b7d4ccf9c4e9ff38b473f29c205ab3c
FORK_ORIG=2e5fbdb4a458ba3adcd5f4e8500186bea09e267503b311a9bedb35399e367b43
FORK_PATCHED=2af0496bd3947f28a71fbabb8d5b01206a5d1a3ce5cab9642b6a237efbc2f0c2
check_hash gateway/platforms/api_server.py APIServerAdapter._handle_fork_session "$FORK_ORIG" "$FORK_PATCHED"
if (( FAIL )); then
  echo "REFUSING: upstream code this patch mirrors/wraps changed since $EXPECTED_VERSION." >&2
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
  [[ "$(fn_hash "$TARGET" APIServerAdapter._handle_fork_session)" == "$FORK_PATCHED" ]] \
    || { echo "post-apply fork hash mismatch" >&2; exit 1; }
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
