#!/bin/bash
# Installs the programs of the browser tools into .tools/ next to the code:
#   - Playwright MCP and the headless shell of Chromium it drives;
#   - Lightpanda, the light browser for reading;
#   - the Bitwarden command-line client, for the password vault.
#
# Run as the gateway user:   sudo -u assistant /opt/assistant/scripts/tools.sh
# update.sh and bootstrap.sh run it themselves. Safe to run again: what is in place stays.
# The versions are pinned below; a new version is a change of this file.
#
# Chromium also needs system libraries, which only root installs: the script names the missing
# ones at the end. See docs/browser.md.
set -uo pipefail

# shellcheck source=scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

PLAYWRIGHT_MCP_VERSION=0.0.88
BITWARDEN_CLI_VERSION=2026.11.2
LIGHTPANDA_VERSION=1.0.10
# sha256 of the release files of Lightpanda, as GitHub lists them.
lightpanda_sha256() {
  case "$1" in
    x86_64-linux) echo 72b2d02b9deddbd168e9aef5ee57636fd016585413d26f6d5846d48944343e82 ;;
    aarch64-linux) echo 3e48324f29e8894e37794f32d6169b8f5a69bbbeda4744389f8511f0ce6c1260 ;;
    x86_64-macos) echo 2eab5090e160c489a6bf32348935011f2b3191c6d6bfede66388496b9446f034 ;;
    aarch64-macos) echo b9d5c9ed8473f46e76e86fabe8fcb5d8b4e16311cfc300b455e39d20849ddb2e ;;
  esac
}

if [[ "$(env_value BROWSERS on)" == off ]]; then
  say "BROWSERS=off: the browser tools are not installed."
  exit 0
fi

tools="$ROOT/.tools"
# The executor user reads and runs what lies here.
umask 022
mkdir -p "$tools"
failed=0

# Installs an npm package into a folder of its own. The folder has its own package.json, so npm
# never takes the repository for the project, and replaces the previous version in one rename.
npm_tool() {
  local dir="$1" package="$2" version="$3"
  local manifest="$dir/node_modules/$package/package.json"
  if [[ -f "$manifest" ]] && [[ "$(node -p 'require(process.argv[1]).version' "$manifest")" == "$version" ]]; then
    say "$package $version is in place."
    return 0
  fi
  say "Installing $package $version"
  local next="$dir.next"
  rm -rf "$next" && mkdir -p "$next" || return 1
  printf '{"private":true}\n' > "$next/package.json"
  # Scripts of the packages do not run: neither needs them.
  npm install --prefix "$next" --no-audit --no-fund --no-save --no-package-lock \
    --ignore-scripts --loglevel=error "$package@$version" || { rm -rf "$next"; return 1; }
  rm -rf "$dir.old"
  if [[ -d "$dir" ]]; then mv "$dir" "$dir.old"; fi
  mv "$next" "$dir" && rm -rf "$dir.old"
}

if npm_tool "$tools/playwright" @playwright/mcp "$PLAYWRIGHT_MCP_VERSION"; then
  # The headless shell of the Chromium build this Playwright expects. Playwright skips what is
  # already there and removes the builds no installed Playwright uses any more.
  if ! PLAYWRIGHT_BROWSERS_PATH="$tools/ms-playwright" node \
    "$tools/playwright/node_modules/@playwright/mcp/cli.js" install-browser --no-progress chromium-headless-shell; then
    say "WARNING: Chromium could not be downloaded."
    failed=1
  fi
else
  say "WARNING: Playwright MCP could not be installed."
  failed=1
fi

if ! npm_tool "$tools/bitwarden" @bitwarden/cli "$BITWARDEN_CLI_VERSION"; then
  say "WARNING: the Bitwarden client could not be installed."
  failed=1
fi

lightpanda="$tools/lightpanda"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=x86_64-linux ;;
  Linux-aarch64 | Linux-arm64) platform=aarch64-linux ;;
  Darwin-x86_64) platform=x86_64-macos ;;
  Darwin-arm64) platform=aarch64-macos ;;
  *) platform="" ;;
esac
if [[ "$(cat "$lightpanda/VERSION" 2>/dev/null)" == "$LIGHTPANDA_VERSION" && -x "$lightpanda/lightpanda" ]]; then
  say "Lightpanda $LIGHTPANDA_VERSION is in place."
elif [[ -z "$platform" ]]; then
  say "WARNING: Lightpanda has no build for $(uname -sm)."
  failed=1
else
  say "Installing Lightpanda $LIGHTPANDA_VERSION"
  mkdir -p "$lightpanda"
  download="$lightpanda/lightpanda.download"
  url="https://github.com/lightpanda-io/browser/releases/download/$LIGHTPANDA_VERSION/lightpanda-$platform"
  if curl -fsSL --retry 3 -o "$download" "$url" &&
    node -e '
      const [file, expected] = process.argv.slice(1)
      const actual = require("crypto").createHash("sha256").update(require("fs").readFileSync(file)).digest("hex")
      if (actual !== expected) { console.error(`checksum mismatch: ${actual}`); process.exit(1) }
    ' "$download" "$(lightpanda_sha256 "$platform")"; then
    chmod 755 "$download"
    mv "$download" "$lightpanda/lightpanda"
    printf '%s\n' "$LIGHTPANDA_VERSION" > "$lightpanda/VERSION"
  else
    rm -f "$download"
    say "WARNING: Lightpanda could not be downloaded."
    failed=1
  fi
fi

# Libraries Chromium needs and the system lacks: only root installs them.
if [[ "$(uname -s)" == Linux ]] && command -v ldd >/dev/null; then
  for shell in "$tools"/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell; do
    [[ -x "$shell" ]] || continue
    missing="$(ldd "$shell" 2>/dev/null | awk '/not found/ { print $1 }' | sort -u | tr '\n' ' ')"
    if [[ -n "$missing" ]]; then
      say "WARNING: Chromium lacks system libraries: $missing"
      say "Install them as root, see docs/browser.md."
      failed=1
    fi
  done
  # Without fonts Chromium ends on the first page it draws.
  if [[ ! -e /etc/fonts/fonts.conf ]]; then
    say "WARNING: the system has no fonts (fontconfig); Chromium cannot draw pages."
    say "Install them as root, see docs/browser.md."
    failed=1
  fi
fi

exit "$failed"
