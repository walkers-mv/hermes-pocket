#!/usr/bin/env bash
# Re-apply hermes-0.19.0-cancel-on-disconnect.patch to the installed Hermes Agent.
# Idempotent: exits 0 without changes if the patch is already applied.
# `hermes update` / `uv tool upgrade` replaces site-packages, so run this again afterwards.
#
# Does NOT restart anything. The running gateway keeps the old code in memory
# until a human restarts it.
#
# Usage: patches/apply-hermes-cancel-on-disconnect.sh [--check]
#   HERMES_PY=/path/to/python   override the interpreter of the hermes-agent tool env
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH="$HERE/hermes-0.19.0-cancel-on-disconnect.patch"
HERMES_PY="${HERMES_PY:-$HOME/.local/share/uv/tools/hermes-agent/bin/python}"
CHECK_ONLY=0; [[ "${1:-}" == "--check" ]] && CHECK_ONLY=1

[[ -x "$HERMES_PY" ]] || { echo "hermes-agent python not found at $HERMES_PY" >&2; exit 2; }
command -v patch >/dev/null || { echo "'patch' is required" >&2; exit 2; }

# -I: don't let the cwd shadow imports.
TARGET="$("$HERMES_PY" -I -c 'import gateway.platforms.api_server as m; print(m.__file__)')"
VERSION="$("$HERMES_PY" -I -c 'import importlib.metadata as md; print(md.version("hermes-agent"))' 2>/dev/null || echo unknown)"
SITE="${TARGET%/gateway/platforms/api_server.py}"
echo "hermes-agent $VERSION"
echo "target: $TARGET"

if patch -d "$SITE" -p1 -R --dry-run --silent -f < "$PATCH" >/dev/null 2>&1; then
  echo "already applied; nothing to do"
  exit 0
fi
if ! patch -d "$SITE" -p1 --dry-run --silent -f < "$PATCH" >/dev/null 2>&1; then
  echo "patch does not apply cleanly to hermes-agent $VERSION (written for 0.19.0)." >&2
  echo "Check whether upstream already fixed _handle_session_chat_stream; otherwise re-port by hand." >&2
  exit 1
fi
if (( CHECK_ONLY )); then echo "not applied; would apply cleanly"; exit 3; fi

# Keep a pristine copy, once per version.
BACKUP="$TARGET.orig-$VERSION"
[[ -e "$BACKUP" ]] || cp -p "$TARGET" "$BACKUP"

# uv hardlinks site-packages files to its cache. Break the link first so the
# edit doesn't also rewrite the cached wheel contents.
cp -p "$TARGET" "$TARGET.tmp.$$" && mv -f "$TARGET.tmp.$$" "$TARGET"

patch -d "$SITE" -p1 --no-backup-if-mismatch -f < "$PATCH"
"$HERMES_PY" -I -m py_compile "$TARGET"
echo "applied. Backup: $BACKUP"
echo "Restart the Hermes gateway to load it (not done by this script)."
