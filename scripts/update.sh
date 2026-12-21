#!/bin/bash
# Updates the running assistant to the newest commit of the branch it is checked out on.
#
# Run as the gateway user:   sudo -u assistant /opt/assistant/scripts/update.sh
# The gateway runs the same script when the owner confirms a deploy of the assistant project.
#
# Order: fetch, fast-forward, install, check, and only then restart. A failed check puts the
# previous commit back and leaves the running gateway alone. A new version that passes the
# checks but cannot start is rolled back by preflight.sh.
#
# The checks are the ones that tell whether the version works: types and tests. Formatting
# and linters are checked before a commit and are not run on the server.
set -euo pipefail

# shellcheck source=scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cd "$ROOT"
branch="$(git symbolic-ref --short HEAD)"
state="$(data_dir)/state"

previous="$(git rev-parse HEAD)"
git fetch --quiet origin "$branch"
target="$(git rev-parse "origin/$branch")"

if [[ "$previous" == "$target" ]]; then
  say "Already at the newest version: ${previous:0:7}."
  exit 0
fi

say "Updating ${previous:0:7} → ${target:0:7}"
git merge --ff-only --quiet "origin/$branch"

if ! pnpm install --frozen-lockfile || ! pnpm run check:types || ! pnpm run check:test; then
  say "The checks failed. Restoring ${previous:0:7}; the gateway was not restarted."
  git reset --hard --quiet "$previous"
  pnpm install --frozen-lockfile
  exit 1
fi

# The browser tools are optional: a failure leaves the gateway without them, not without the update.
if ! "$ROOT/scripts/tools.sh"; then
  say "WARNING: the browser tools are incomplete, see docs/browser.md. The update goes on."
fi

mkdir -p "$state"
printf '{"previous":"%s","current":"%s"}\n' "$previous" "$target" > "$state/update.json"

# The service restarts whenever its main process exits, so stopping that process is the restart.
# The gateway first lets its running turns end (SESSION_DRAIN_SECONDS at most) and keeps what
# comes meanwhile for the new version; the script does not wait for it.
pid="$(systemctl show --property MainPID --value assistant.service 2>/dev/null || echo 0)"
if [[ "${pid:-0}" -gt 0 ]]; then
  say "The checks passed. The gateway restarts once its running turns end."
  kill -TERM "$pid"
else
  say "The checks passed. The service is not running: start the gateway by hand."
fi
