/**
 * Sends the agent makes with school-teams.js, imessage-send.js,
 * instagram-send.js, or tiktok-send.js.
 * The Personal Agent turn reads this to see whether the chat got a message.
 * The CLI is a child process, so the note has to be a file.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** node --test sets NODE_TEST_CONTEXT. A made-up send must not land in the real log. */
export const CHANNEL_SEND_LOG_PATH =
  process.env.CHANNEL_SEND_LOG_PATH ||
  (process.env.NODE_TEST_CONTEXT
    ? join(tmpdir(), `yanylevin-channel-sends-test-${process.pid}.jsonl`)
    : join(repoRoot, "data", "agent-mentions", "channel-sends.jsonl"));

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

/** What a send's options say about its line in the log. @param {{ starting?: boolean, serverPost?: boolean }} opts */
export function sendMarks(opts) {
  return { starting: opts?.starting === true, server: opts?.serverPost === true };
}

/**
 * @param {{ kind?: string, ids?: unknown[], at?: string, path?: string, starting?: boolean, server?: boolean }} entry
 *   starting: only says that work is starting. The answer comes later.
 *   server: a notice the server posts by itself, such as a used-up limit.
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
  // T3 sets this in every command a thread runs, so it says which agent sent it.
  const thread = String(process.env.T3CODE_THREAD_ID || "").trim();
  const row = {
    at,
    kind,
    ids,
    ...(entry.starting === true ? { starting: true } : {}),
    ...(entry.server === true ? { server: true } : thread ? { thread } : {}),
  };
  await appendFile(path, `${JSON.stringify(row)}\n`, "utf8");
  return true;
}

/**
 * An answer from one of these threads. A send with no thread on it still
 * counts, because not every runtime sets one.
 * @param {{ starting?: boolean, server?: boolean, thread?: string }} row
 * @param {string[]} threads
 */
function isAnswerFrom(row, threads) {
  if (row.starting || row.server) return false;
  return !row.thread || !threads.length || threads.includes(String(row.thread));
}

/**
 * @param {string} raw
 * @param {number} sinceMs
 * @param {string} kind
 * @param {Set<string>} wanted
 * @param {string[]} [answerFrom] see channelHadSend
 */
export function channelSendLogHas(raw, sinceMs, kind, wanted, answerFrom) {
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
    if (answerFrom && !isAnswerFrom(row, answerFrom)) continue;
    const ids = Array.isArray(row.ids) ? row.ids : [];
    for (const id of ids) {
      if (wanted.has(String(id || "").trim())) return true;
    }
  }
  return false;
}

/**
 * @param {{ kind?: string, ids?: unknown[], sinceMs?: number, path?: string, answerFrom?: string[] }} query
 *   answerFrom: count only an answer, and only from these threads.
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
  return channelSendLogHas(raw, Number(query.sinceMs), kind, wanted, query.answerFrom);
}
