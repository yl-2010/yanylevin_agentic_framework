#!/usr/bin/env bash
# Daily rotation for yanylevin service logs.
# Copies each non-empty live log into archive/, gzip-compresses it, and
# truncates the live file in place so launchd keeps writing to the same inode.
# Archives are never deleted.
set -euo pipefail

SERVICE_LOG_DIR="${SERVICE_LOG_DIR:-$HOME/Library/Logs/yanylevin}"
ARCHIVE_DIR="${SERVICE_LOG_ARCHIVE_DIR:-$SERVICE_LOG_DIR/archive}"
mkdir -p "$SERVICE_LOG_DIR" "$ARCHIVE_DIR"

# Default stamp is yesterday: this job runs just after midnight local time.
if [[ -n "${ROTATE_STAMP:-}" ]]; then
  STAMP="$ROTATE_STAMP"
else
  STAMP="$(date -v-1d +%Y-%m-%d)"
fi

LOGS=(
  personal-agent-server.log
  personal-agent-worker.log
  personal-agent-claude-usage.log
  personal-agent-home-sync.log
  yanylevin-passwords-sync.log
  yanylevin-onedrive-backup.log
  yanylevin-onedrive-guard.log
  yanylevin-leftover-cleanup.log
  yanylevin-home-comparison.log
  yanylevin-app-updates.log
  personal-agent-lmstudio.log
  yanylevin-voice-speech.log
  yanylevin-voice-narrator.log
  cloudflared-personal-agent.log
  personal-agent-computer-use.log
  yanylevin-brain-data.log
  yanylevin-cua-driver.log
  personal-agent-logs-rotate.log
)

rotate_one() {
  local name="$1"
  local src="$SERVICE_LOG_DIR/$name"
  [[ -f "$src" ]] || return 0
  local size
  size="$(stat -f%z "$src" 2>/dev/null || stat -c%s "$src")"
  [[ "$size" -gt 0 ]] || return 0

  local stem="${name%.log}"
  local dest="$ARCHIVE_DIR/${stem}-${STAMP}.log"
  local dest_gz="${dest}.gz"
  local tmp merged
  tmp="$(mktemp "${TMPDIR:-/tmp}/yanylevin-logrotate.XXXXXX")"

  # copytruncate: launchd and helpers keep the original inode open.
  cp "$src" "$tmp"
  : > "$src"

  if [[ -f "$dest_gz" ]]; then
    merged="$(mktemp "${TMPDIR:-/tmp}/yanylevin-logrotate.XXXXXX")"
    gzip -dc "$dest_gz" > "$merged"
    cat "$tmp" >> "$merged"
    gzip -n -c "$merged" > "$dest_gz"
    rm -f "$merged" "$tmp"
  elif [[ -f "$dest" ]]; then
    cat "$tmp" >> "$dest"
    rm -f "$tmp"
    gzip -n "$dest"
  else
    mv "$tmp" "$dest"
    gzip -n "$dest"
  fi
  echo "rotated $name -> ${dest}.gz"
}

for name in "${LOGS[@]}"; do
  rotate_one "$name"
done
