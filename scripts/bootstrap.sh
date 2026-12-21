#!/bin/bash
# Prepares a freshly set-up Ubuntu or Debian server to run the assistant.
#
# Run as root from the cloned repository:   sudo /opt/assistant/scripts/bootstrap.sh
# Safe to run again: every step checks what is already in place.
#
# What it does:
#   - installs system packages, Node.js, pnpm and the GitHub CLI;
#   - creates the two unix users (the gateway and the executor) and their shared group;
#   - creates the data and workspace directories with the right owners;
#   - allows the gateway to start processes as the executor through one launcher;
#   - installs dependencies, the browser tools and the systemd unit (enabled, not started);
#   - on Ubuntu, replaces the AppArmor profile for bwrap if it keeps the sandbox from starting.
set -euo pipefail

# shellcheck source=scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

GATEWAY_USER=assistant
EXECUTOR_USER=executor
SHARED_GROUP=workspace
DATA_DIR=/var/lib/assistant
WORKSPACE_DIR=/srv/workspace
REALMS_DIR=/srv/realms
NODE_MAJOR=26
ADMIN_USER="${SUDO_USER:-}"

if [[ $EUID -ne 0 ]]; then
  echo "Run through sudo: sudo $0" >&2
  exit 1
fi

step() { printf '\n==> %s\n' "$*"; }

# Runs a command as another user with that user's home directory, whichever sudo is installed.
as_user() {
  local user="$1"
  shift
  sudo -u "$user" env HOME="$(getent passwd "$user" | cut -d: -f6)" "$@"
}

step "System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg git bubblewrap socat sqlite3 rsync

step "Node.js $NODE_MAJOR"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt $NODE_MAJOR ]]; then
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/nodesource.gpg
  chmod 644 /usr/share/keyrings/nodesource.gpg
  cat > /etc/apt/sources.list.d/nodesource.sources <<EOF
Types: deb
URIs: https://deb.nodesource.com/node_${NODE_MAJOR}.x
Suites: nodistro
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /usr/share/keyrings/nodesource.gpg
EOF
  printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodejs
  apt-get update -qq
  apt-get install -y -qq nodejs
fi
say "node $(node --version)"

step "pnpm"
command -v pnpm >/dev/null || npm install --global --silent pnpm@12
say "pnpm $(pnpm --version)"

step "GitHub CLI"
if ! command -v gh >/dev/null; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
  chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list
  apt-get update -qq
  apt-get install -y -qq gh
fi
say "$(gh --version | head -n 1)"

step "Users and group"
getent group "$SHARED_GROUP" >/dev/null || groupadd --system "$SHARED_GROUP"
id "$GATEWAY_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$GATEWAY_USER"
id "$EXECUTOR_USER" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$EXECUTOR_USER"
usermod -aG "$SHARED_GROUP" "$GATEWAY_USER"
usermod -aG "$SHARED_GROUP" "$EXECUTOR_USER"
# The administrator drops large files into the inbox, so they need the group too.
if [[ -n "$ADMIN_USER" && "$ADMIN_USER" != root ]]; then usermod -aG "$SHARED_GROUP" "$ADMIN_USER"; fi

step "Folders"
# Private to the gateway: state, the home repository, assistant transcripts.
install -d -o "$GATEWAY_USER" -g "$GATEWAY_USER" -m 0700 "$DATA_DIR"
# Shared through the group, with the setgid bit so that new files keep the group.
install -d -o "$EXECUTOR_USER" -g "$SHARED_GROUP" -m 2775 "$WORKSPACE_DIR" "$WORKSPACE_DIR/inbox"
# The additional realms: the gateway creates a folder per realm in here, shared through the
# group. The folder itself is the gateway's: every name in it is taken for a realm.
install -d -o "$GATEWAY_USER" -g "$SHARED_GROUP" -m 2755 "$REALMS_DIR"
# The executor's Claude Code settings and transcripts of the main realm.
install -d -o "$EXECUTOR_USER" -g "$EXECUTOR_USER" -m 0700 "/home/$EXECUTOR_USER/.claude"
# The gateway makes a temporary folder per realm and profile at start (/tmp/assistant-<realm>,
# /tmp/executor-<realm>). Aged out while the gateway runs, a folder would be made again by its
# realm's next session, and a command of another realm already running would see it open. The
# folders stay; what lies in them ages as the rest of /tmp does.
cat > /etc/tmpfiles.d/assistant.conf <<'EOF'
X /tmp/assistant-*
X /tmp/executor-*
EOF
# The code is public; the executor needs to read it to run the Claude Code binary and the launcher.
chown -R "$GATEWAY_USER:$GATEWAY_USER" "$ROOT"
chmod 755 "$ROOT"

step "The .env file"
if [[ ! -f "$ROOT/.env" ]]; then
  cp "$ROOT/.env.example" "$ROOT/.env"
  # Server values for the paths and the executor user; everything else is filled in by hand.
  sed -i \
    -e "s|^#\?DATA_DIR=.*|DATA_DIR=$DATA_DIR|" \
    -e "s|^#\?WORKSPACE_DIR=.*|WORKSPACE_DIR=$WORKSPACE_DIR|" \
    -e "s|^#\?REALMS_DIR=.*|REALMS_DIR=$REALMS_DIR|" \
    -e "s|^#\?EXECUTOR_USER=.*|EXECUTOR_USER=$EXECUTOR_USER|" \
    -e "s|^#\?EXECUTOR_CONFIG_DIR=.*|EXECUTOR_CONFIG_DIR=/home/$EXECUTOR_USER/.claude|" \
    "$ROOT/.env"
  say "Created $ROOT/.env: fill it in before the first start."
fi
# The settings files of the additional realms hold tokens as well.
for file in "$ROOT/.env" "$ROOT"/.env.[0-9]*; do
  [[ -f "$file" ]] || continue
  chown "$GATEWAY_USER:$GATEWAY_USER" "$file"
  chmod 600 "$file"
done

step "Permission to start the executor"
sudoers="$(mktemp)"
cat > "$sudoers" <<EOF
# The gateway starts processes of the executor user through this one launcher.
$GATEWAY_USER ALL = ($EXECUTOR_USER) NOPASSWD: $ROOT/deploy/bin/run-as-executor
EOF
visudo -cf "$sudoers" >/dev/null
install -o root -g root -m 0440 "$sudoers" /etc/sudoers.d/50-assistant-executor
rm -f "$sudoers"

step "git"
# Both users work in folders created by the other one.
git config --system --replace-all safe.directory "$WORKSPACE_DIR/*"
git config --system --add safe.directory "$REALMS_DIR/*"
# `git` over HTTPS asks the GitHub CLI for credentials; the CLI takes the token from the environment.
for user in "$GATEWAY_USER" "$EXECUTOR_USER"; do
  as_user "$user" gh auth setup-git --hostname github.com --force
done

step "Dependencies"
as_user "$GATEWAY_USER" pnpm --dir "$ROOT" install --frozen-lockfile

step "Browsers"
# The libraries and fonts the headless shell of Chromium needs; see docs/browser.md.
apt-get install -y -qq libasound2t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 \
  libgbm1 libnspr4 libnss3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
  libxrandr2 fontconfig fonts-liberation fonts-dejavu-core ||
  say "WARNING: the libraries of Chromium could not be installed, see docs/browser.md."
as_user "$GATEWAY_USER" "$ROOT/scripts/tools.sh" ||
  say "WARNING: the browser tools are incomplete, see docs/browser.md."

step "The systemd service"
sed "s|/opt/assistant|$ROOT|g" "$ROOT/deploy/systemd/assistant.service" > /etc/systemd/system/assistant.service
systemctl daemon-reload
systemctl enable assistant.service >/dev/null

step "Sandbox check"
# Claude Code's sandbox starts bwrap, and inside it a helper that creates one more user namespace.
# `unshare` stands in for that helper.
sandbox_works() {
  as_user "$1" bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid \
    -- unshare --user --map-root-user true 2>/dev/null
}
if ! sandbox_works "$EXECUTOR_USER" && [[ -f /etc/apparmor.d/bwrap-userns-restrict ]]; then
  # Ubuntu's stock profile strips capabilities from everything bwrap starts; see the profile we install.
  say "Replacing the AppArmor profile bwrap-userns-restrict with $ROOT/deploy/apparmor/bwrap-unconfined"
  mkdir -p /etc/apparmor.d/disable
  ln -sf /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/bwrap-userns-restrict
  apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict 2>/dev/null || true
  install -m 644 "$ROOT/deploy/apparmor/bwrap-unconfined" /etc/apparmor.d/bwrap-unconfined
  apparmor_parser -r /etc/apparmor.d/bwrap-unconfined
fi
for user in "$GATEWAY_USER" "$EXECUTOR_USER"; do
  if sandbox_works "$user"; then
    say "bubblewrap runs as user $user"
  else
    say "WARNING: bubblewrap does not run as user $user. See the sandbox troubleshooting section of README.md."
  fi
done

cat <<EOF

Done. Next:
  1. Fill in $ROOT/.env          sudo -u $GATEWAY_USER nano $ROOT/.env
  2. Check the setup:            $ROOT/scripts/ctl doctor
  3. Start the gateway:          $ROOT/scripts/ctl start
  4. Follow the log:             $ROOT/scripts/ctl logs
EOF
