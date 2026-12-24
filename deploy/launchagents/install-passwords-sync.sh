#!/usr/bin/env bash
# Install or reload the password vault sync. Pair the two Macs first: see
# "Two Macs" in .cursor/skills/passwords/SKILL.md. The pairing decides which
# job this Mac gets, the one that connects (MacBook) or the one that answers
# (Mac Studio).

set -euo pipefail

REPO="${EDU_SYNC_REPO:-$HOME/yanylevin_agentic_framework}"
NODE_BIN="${EDU_SYNC_NODE:-/opt/homebrew/bin/node}"
CONFIG="$HOME/.yanylevin/passwords/sync/config.json"

if [[ ! -f "$CONFIG" ]]; then
  echo "this Mac is not paired yet: no $CONFIG" >&2
  exit 1
fi
case "$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).role' "$CONFIG")" in
  client) LABEL="com.yanylevin.passwords-sync" OTHER="com.yanylevin.passwords-sync-serve" ;;
  server) LABEL="com.yanylevin.passwords-sync-serve" OTHER="com.yanylevin.passwords-sync" ;;
  *) echo "no role in $CONFIG" >&2; exit 1 ;;
esac

# shellcheck source=service-log-dir.sh
source "$REPO/deploy/launchagents/service-log-dir.sh"

DOMAIN="gui/$(id -u)"
DEST="$HOME/Library/LaunchAgents/${LABEL}.plist"
mkdir -p "$HOME/Library/LaunchAgents"
/usr/bin/sed \
  -e "s|$HOME/yanylevin_agentic_framework|${REPO}|g" \
  -e "s|/opt/homebrew/bin/node|${NODE_BIN}|g" \
  -e "s|/Users/you/|${HOME}/|g" \
  "$REPO/deploy/launchagents/${LABEL}.plist" > "$DEST"

for old in "$LABEL" "$OTHER"; do
  if launchctl print "$DOMAIN/$old" >/dev/null 2>&1; then
    launchctl bootout "$DOMAIN/$old" 2>/dev/null || true
    sleep 1
  fi
done
rm -f "$HOME/Library/LaunchAgents/${OTHER}.plist"
launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
yl_bootstrap_agent "$DOMAIN" "$DEST"

echo "installed ${LABEL}"
echo "check: node $REPO/server/passwords-sync.js status"
