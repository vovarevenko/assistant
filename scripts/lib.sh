#!/bin/bash
# Shared helpers for the server scripts. Source this file; do not run it.

# Repository root: the parent of the directory this file lives in.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Prints the value of a variable from the .env file, or the given default.
# Usage: env_value NAME [default]
env_value() {
  local name="$1" fallback="${2:-}" line value
  line="$(grep -E "^${name}=" "$ROOT/.env" 2>/dev/null | tail -n 1 || true)"
  value="${line#*=}"
  # Strip one pair of surrounding quotes.
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  if [[ -n "$value" ]]; then printf '%s' "$value"; else printf '%s' "$fallback"; fi
}

# Absolute path of the data directory (DATA_DIR, relative paths are relative to the repository).
data_dir() {
  local dir
  dir="$(env_value DATA_DIR .data)"
  if [[ "$dir" = /* ]]; then printf '%s' "$dir"; else printf '%s' "$ROOT/$dir"; fi
}

say() { printf '%s\n' "$*"; }
