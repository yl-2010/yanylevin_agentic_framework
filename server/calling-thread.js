/**
 * Chats that have an @agent router. The agent sends the reply
 * itself. This list is no longer a block.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** AGENT_MENTIONS_DIR is for tests. */
export const CALLING_THREAD_PATH = join(
  process.env.AGENT_MENTIONS_DIR || join(repoRoot, "data", "agent-mentions"),
  "calling-threads.json"
);

export const AGENT_WORKER_ENV = "YAN_AGENT_WORKER";

export function markAgentWorkerProcess() {
  process.env[AGENT_WORKER_ENV] = "1";
}

/**
 * @param {unknown} value
 */
function keyText(value) {
  const text = String(value || "").trim();
  if (text.length < 3 || text.length > 200) return "";
  return text;
}

/**
 * @param {unknown} origin
 * @returns {string[]}
 */
export function callingThreadKeys(origin) {
  if (!origin || typeof origin !== "object") return [];
  const src = /** @type {Record<string, unknown>} */ (origin);
  /** @type {string[]} */
  const keys = [];
  const seen = new Set();
  for (const field of ["chatId", "to", "chat", "chatGuid", "handle", "key"]) {
    const text = keyText(src[field]);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    keys.push(text);
  }
  return keys;
}

/**
 * @param {unknown} raw
 * @returns {Set<string>}
 */
export function parseCallingThreadFile(raw) {
  /** @type {Set<string>} */
  const keys = new Set();
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return keys;
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? /** @type {{ keys?: unknown }} */ (parsed).keys
      : [];
  if (!Array.isArray(list)) return keys;
  for (const item of list) {
    const text = keyText(item);
    if (text) keys.add(text);
  }
  return keys;
}

/**
 * @param {string} [path]
 */
export async function loadCallingThreadKeys(path = CALLING_THREAD_PATH) {
  try {
    return parseCallingThreadFile(await readFile(path, "utf8"));
  } catch {
    return new Set();
  }
}

/**
 * @param {unknown} origin
 * @param {string} [path]
 */
export async function registerCallingThread(origin, path = CALLING_THREAD_PATH) {
  const fresh = callingThreadKeys(origin);
  if (!fresh.length) return [];
  const keys = await loadCallingThreadKeys(path);
  let changed = false;
  for (const key of fresh) {
    if (keys.has(key)) continue;
    keys.add(key);
    changed = true;
  }
  if (!changed) return [...keys];
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(
    tmp,
    `${JSON.stringify({ keys: [...keys].sort() }, null, 2)}\n`,
    "utf8"
  );
  await rename(tmp, path);
  return [...keys];
}

/**
 * @param {Iterable<string>} keys
 * @param {unknown[]} ids
 */
export function matchesCallingThread(keys, ids) {
  const known = keys instanceof Set ? keys : new Set(keys);
  if (!known.size) return false;
  for (const id of Array.isArray(ids) ? ids : []) {
    const text = keyText(id);
    if (text && known.has(text)) return true;
  }
  return false;
}

/**
 * The agent sends Teams and iMessage replies with the CLI. Do not block
 * those. Kept so older call sites stay quiet.
 * @param {{ serverPost?: boolean, ids?: unknown[], env?: NodeJS.ProcessEnv, keys?: Iterable<string>, path?: string }} [_opts]
 * @returns {Promise<null>}
 */
export async function refuseWorkerShellSend(_opts = {}) {
  return null;
}
