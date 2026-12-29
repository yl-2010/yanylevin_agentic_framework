#!/usr/bin/env bash
# Keep the cua-driver daemon running, and put ardia and cua-driver on the PATH
# of every LaunchAgent job. Run on the Mac Studio and the MacBook.
# It does not download the driver. That is Cua's installer:
#   /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LABEL="com.trycua.cua-driver"
DEST="$HOME/Library/LaunchAgents/${LABEL}.plist"
BIN="/Applications/CuaDriver.app/Contents/MacOS/cua-driver"

if [[ ! -x "$BIN" ]]; then
  echo "CuaDriver.app is not in /Applications. Run Cua's installer first." >&2
  exit 1
fi

# shellcheck source=service-log-dir.sh
source "$REPO/deploy/launchagents/service-log-dir.sh"

# LaunchAgent jobs have /opt/homebrew/bin on their PATH, but not ~/.local/bin.
ln -sfn "$BIN" "$HOME/.local/bin/cua-driver"
for name in ardia cua-driver; do
  link="/opt/homebrew/bin/$name"
  if [[ -e "$link" && ! -L "$link" ]]; then
    echo "kept $link: it is a real file" >&2
  elif [[ -e "$HOME/.local/bin/$name" ]]; then
    ln -sfn "$HOME/.local/bin/$name" "$link"
  fi
done

mkdir -p "$HOME/Library/LaunchAgents"
/usr/bin/sed "s|/Users/you/|$HOME/|g" "$REPO/deploy/launchagents/${LABEL}.plist" > "$DEST"

DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null && sleep 1
"$BIN" stop >/dev/null 2>&1 || true
yl_bootstrap_agent "$DOMAIN" "$DEST"

for _ in $(seq 1 20); do
  "$BIN" status >/dev/null 2>&1 && break
  sleep 0.5
done
"$BIN" status
echo "installed ${LABEL}, $("$BIN" --version)"
echo "logs: $SERVICE_LOG_DIR/yanylevin-cua-driver.log"
