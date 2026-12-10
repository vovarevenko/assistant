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
realms="$(env_value REALMS_DIR "$data/realms")"

install -d -m 0700 "$out"

# Secrets and instance settings.
install -m 0600 "$ROOT/.env" "$out/env"

# The MusicKit key of Apple Music: Apple gives the file once.
music_key="$(env_value APPLE_MUSIC_KEY_FILE)"
if [[ -n "$music_key" ]]; then
  [[ "$music_key" = /* ]] || music_key="$ROOT/$music_key"
  if [[ -f "$music_key" ]]; then install -m 0600 "$music_key" "$out/musickit.p8"; fi
fi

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
rebuilt=(--exclude node_modules --exclude .next --exclude dist --exclude build --exclude .venv --exclude target --exclude .cache)
[[ -d "$workspace" ]] && rsync -a --delete "${rebuilt[@]}" "$workspace/" "$out/workspace/"

# The additional realms: the same set for each, in realms/<number>/. Every folder is there even
# when empty, so that the restore steps in docs/backup.md work for every realm alike.
for file in "$ROOT"/.env.*; do
  key="${file##*/.env.}"
  if [[ ! -f "$file" || ! "$key" =~ ^[1-9][0-9]{0,2}$ ]]; then continue; fi
  own="$data/realms/$key"
  shared="$realms/$key"
  to="$out/realms/$key"
  install -d -m 0700 "$to" "$to/home" "$to/transcripts-assistant" "$to/transcripts-executor"
  # The workspace keeps the mode of the live one, which a restore copies: both unix users write
  # there. What lies above it is closed anyway.
  install -d -m 2775 "$to/workspace"
  install -m 0600 "$file" "$to/env"
  if [[ -d "$own/home" ]]; then rsync -a --delete "$own/home/" "$to/home/"; fi
  if [[ -d "$own/claude-assistant/projects" ]]; then
    rsync -a --delete "$own/claude-assistant/projects/" "$to/transcripts-assistant/"
  fi
  if [[ -d "$shared/claude-executor/projects" ]]; then
    rsync -a --delete "$shared/claude-executor/projects/" "$to/transcripts-executor/"
  fi
  if [[ -d "$shared/workspace" ]]; then
    rsync -a --delete "${rebuilt[@]}" "$shared/workspace/" "$to/workspace/"
  fi
done

# A removed realm leaves the backup as well: its accounts and tokens must not come back on restore.
for dir in "$out"/realms/*/; do
  key="$(basename "$dir")"
  if [[ -d "$dir" && ! -f "$ROOT/.env.$key" ]]; then rm -rf "$dir"; fi
done

say "Data collected in $out ($(du -sh "$out" | cut -f1))."
