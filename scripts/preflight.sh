#!/bin/bash
# Runs before every start of the gateway (ExecStartPre).
#
# After an update the gateway removes the update marker as soon as it is up. If the marker
# is still there, the previous starts of the new version failed; after three such starts
# this script puts the previous commit back, so that a broken update cannot leave the owner
# without the assistant.
set -euo pipefail

# shellcheck source=scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

state="$(data_dir)/state"
marker="$state/update.json"
failures="$state/update.failures"
attempts_allowed=3

[[ -f "$marker" ]] || exit 0

count=$(( $(cat "$failures" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "$failures"
(( count > attempts_allowed )) || exit 0

previous="$(sed -n 's/.*"previous":"\([0-9a-f]\{7,40\}\)".*/\1/p' "$marker")"
current="$(git -C "$ROOT" rev-parse HEAD)"
if [[ -z "$previous" ]]; then
  rm -f "$marker" "$failures"
  exit 0
fi

echo "The new version ${current:0:7} did not start; restoring ${previous:0:7}" >&2
git -C "$ROOT" reset --hard --quiet "$previous"
pnpm --dir "$ROOT" install --frozen-lockfile
printf '{"failed":"%s","restored":"%s"}\n' "$current" "$previous" > "$state/rollback.json"
rm -f "$marker" "$failures"
