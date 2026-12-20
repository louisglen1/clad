#!/usr/bin/env bash
# Project-scoped MemoryGraph wrapper for clad (Apache 2.0 open source).
# Keeps all graph memory isolated to this repository under .memorygraph/.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MG_DIR="$REPO_ROOT/.memorygraph"
mkdir -p "$MG_DIR"
cd "$REPO_ROOT"

export MEMORY_BACKEND="${MEMORY_BACKEND:-falkordblite}"
export MEMORY_FALKORDBLITE_PATH="${MEMORY_FALKORDBLITE_PATH:-$MG_DIR/clad.falkor}"
export MEMORY_SQLITE_PATH="${MEMORY_SQLITE_PATH:-$MG_DIR/clad.db}"

if [ -f "$MG_DIR/tool/src/cli.ts" ]; then
  exec bun run "$MG_DIR/tool/src/cli.ts" "$@"
elif command -v memorygraph >/dev/null 2>&1; then
  exec memorygraph "$@"
else
  echo "error: memorygraph runtime not found at $MG_DIR/tool/src/cli.ts or on PATH" >&2
  exit 1
fi
