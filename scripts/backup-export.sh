#!/bin/bash
# Collects everything that is not under git into one directory, ready for a backup tool.
#
# Run as root:   sudo /opt/assistant/scripts/backup-export.sh [/var/backups/assistant]
# What is collected and why is described in docs/backup.md.
set -euo pipefail

# shellcheck source=scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

out="${1:-/var/backups/assistant}"
data="$(data_dir)"
workspace="$(env_value WORKSPACE_DIR "$data/workspace")"
executor_config="$(env_value EXECUTOR_CONFIG_DIR "$data/claude-executor")"

install -d -m 0700 "$out"

# Secrets and instance settings.
install -m 0600 "$ROOT/.env" "$out/env"

# The state database, copied through SQLite so that the copy is consistent while the gateway runs.
if [[ -f "$data/state/assistant.db" ]]; then
  rm -f "$out/assistant.db"
  sqlite3 "$data/state/assistant.db" ".backup '$out/assistant.db'"
fi

# The home repository: a second copy next to its git remote, the only copy if no remote is set.
[[ -d "$data/home" ]] && rsync -a --delete "$data/home/" "$out/home/"

# Session transcripts of both profiles: needed to resume and fork sessions after a restore.
[[ -d "$data/claude-assistant/projects" ]] && rsync -a --delete "$data/claude-assistant/projects/" "$out/transcripts-assistant/"
[[ -d "$executor_config/projects" ]] && rsync -a --delete "$executor_config/projects/" "$out/transcripts-executor/"

# Project folders: files that are not in git (books, media, the inbox) and work that was not pushed.
# What can be rebuilt from the repository is left out.
[[ -d "$workspace" ]] && rsync -a --delete \
  --exclude node_modules --exclude .next --exclude dist --exclude build --exclude .venv --exclude target --exclude .cache \
  "$workspace/" "$out/workspace/"

say "Data collected in $out ($(du -sh "$out" | cut -f1))."
