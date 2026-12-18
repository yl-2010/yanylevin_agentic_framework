/**
 * Sends the agent makes with school-teams.js, imessage-send.js,
 * instagram-send.js, or tiktok-send.js.
 * The Personal Agent turn reads this to see whether the chat got a message.
 * The CLI is a child process, so the note has to be a file.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const CHANNEL_SEND_LOG_PATH = join(
  repoRoot,
  "data",
  "agent-mentions",
  "channel-sends.jsonl"
);

/**
 * @param {unknown} value
 */
function sendId(value) {
  const text = String(value || "").trim();
  if (text.length < 3 || text.length > 300) return "";
  return text;
}

/**
 * @param {unknown} value
 * @returns {"imessage"|"teams"|"tiktok"|"instagram"|""}
 */
function channelKind(value) {
  const kind = String(value || "");
  if (kind === "imessage" || kind === "teams" || kind === "tiktok" || kind === "instagram") {
    return kind;
  }
  return "";
}

/**
 * @param {{ kind?: string, ids?: unknown[], at?: string, path?: string }} entry
 */
export async function recordChannelSend(entry = {}) {
  const kind = channelKind(entry.kind);
  if (!kind) return false;
  /** @type {string[]} */
  const ids = [];
  const seen = new Set();
  for (const raw of Array.isArray(entry.ids) ? entry.ids : []) {
    const id = sendId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (!ids.length) return false;
  const at = String(entry.at || new Date().toISOString());
  const path = entry.path || CHANNEL_SEND_LOG_PATH;
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify({ at, kind, ids })}\n`, "utf8");
  return true;
}

/**
 * @param {string} raw
 * @param {number} sinceMs
 * @param {string} kind
 * @param {Set<string>} wanted
 */
export function channelSendLogHas(raw, sinceMs, kind, wanted) {
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return false;
  if (!wanted.size) return false;
  const lines = String(raw || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || row.kind !== kind) continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at < sinceMs) continue;
    const ids = Array.isArray(row.ids) ? row.ids : [];
    for (const id of ids) {
      if (wanted.has(String(id || "").trim())) return true;
    }
  }
  return false;
}

/**
 * @param {{ kind?: string, ids?: unknown[], sinceMs?: number, path?: string }} query
 */
export async function channelHadSend(query = {}) {
  const kind = channelKind(query.kind);
  if (!kind) return false;
  const wanted = new Set();
  for (const raw of Array.isArray(query.ids) ? query.ids : []) {
    const id = sendId(raw);
    if (id) wanted.add(id);
  }
  if (!wanted.size) return false;
  const path = query.path || CHANNEL_SEND_LOG_PATH;
  let raw = "";
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return false;
  }
  if (raw.length > 400_000) raw = raw.slice(-200_000);
  return channelSendLogHas(raw, Number(query.sinceMs), kind, wanted);
}
