/**
 * One row for each run of our own agents: who asked, which agent, which model.
 * The brain's Agents page counts them. Rows are a file per day, on this Mac.
 *
 * rows.jsonl and the older day files also hold rows from the Cursor usage
 * collector, which was removed on December 22, 2026. Those have the source
 * "billing", "desktop" or "transcript". Nothing writes or shows them now.
 */

import { randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { listEntities } from "./brain-lib.js";
import { canonicalizeEmail, VISITOR_EMAIL } from "./identity.js";
import { createJsonlTail } from "./jsonl-tail.js";
import { USAGE_DIR as ONEDRIVE_USAGE_DIR } from "./onedrive-projects.js";

export const USAGE_DIR = process.env.USAGE_DIR || ONEDRIVE_USAGE_DIR;
/**
 * The files written every minute stay on this disk. OneDrive swaps in its own
 * copy of a file after each upload, and a write during the swap ends up in a
 * numbered copy such as "rows.jsonl 2.jsonl". The hourly backup copies this
 * folder to USAGE_DIR/live-copy. On a new Mac, copy that back here first.
 * A test run gets a temp folder, so its rows never reach the real log.
 */
export const USAGE_LIVE_DIR =
  process.env.USAGE_LIVE_DIR ||
  (process.env.NODE_TEST_CONTEXT || /\.test\.m?js$/.test(process.argv[1] || "")
    ? join(tmpdir(), `yanylevin-usage-test-${process.pid}`)
    : join(homedir(), "Library/Application Support/yanylevin/usage"));

const PROMPT_STORE_MAX = 80_000;
const OWNER = "Yan";
/** Visitors of the public site. They have no names, and are not one person. */
export const VISITORS = "Site visitors";
/** Display names that are not the first name on a person's card. Any other account finds its own, see personFromEmail. */
const PERSON_BY_EMAIL = {
  "you@example.com": OWNER,
  [VISITOR_EMAIL]: VISITORS,
};

/** @type {Promise<void>} */
let writeChain = Promise.resolve();

/** Row ids already on disk, kept current by reading only the new lines. */
/** @type {Set<string>} */
const rowIds = new Set();
const rowsTail = createJsonlTail(() => usageRowFiles());

/** Reading every card takes a second, so an account with no card is looked up again only this often. */
const CARD_AGAIN_MS = 60 * 60 * 1000;
/** @type {Map<string, { name: string, at: number }>} */
const cardNames = new Map();

/** The first name on the one people card with this email, or "". */
function nameOnCard(email) {
  const kept = cardNames.get(email);
  if (kept && (kept.name || Date.now() - kept.at < CARD_AGAIN_MS)) return kept.name;
  let name = "";
  try {
    const cards = listEntities().entities.filter(
      (card) => card.kind === "person" && Array.isArray(card.fields?.emails) && card.fields.emails.some((one) => canonicalizeEmail(String(one)) === email)
    );
    if (cards.length === 1) name = String(cards[0].name || "").trim().split(/\s+/)[0];
  } catch (err) {
    console.error("[usage] people cards", err instanceof Error ? err.message : err);
  }
  cardNames.set(email, { name, at: Date.now() });
  return name;
}

/**
 * The name an account's use counts under. No email means the owner. An account
 * nobody gave a name here is never the owner and never nobody: it goes by the
 * name on its card, or by its email.
 * @param {string|null|undefined} email
 */
export function personFromEmail(email) {
  const canonical = canonicalizeEmail(email);
  if (!canonical) return OWNER;
  if (PERSON_BY_EMAIL[canonical]) return PERSON_BY_EMAIL[canonical];
  const name = nameOnCard(canonical);
  return name && name !== OWNER ? name : canonical;
}

/**
 * The name a chat app guest's use counts under. Someone we cannot name goes by
 * the best thing we know, so it never counts as the owner's.
 * @param {{ displayName?: string, slug?: string, handle?: string }} guest
 */
export function personFromGuest(guest) {
  const name = String(guest?.displayName || "").trim();
  const known = String(guest?.handle || guest?.slug || "").trim();
  if (!name || name === "someone") return known || "Unknown sender";
  return name === OWNER ? `${name} (${known || "guest"})` : name;
}

export function kindFromPrefix(prefix) {
  const p = String(prefix || "").trim();
  if (!p || p === "test") return "unspecified";
  if (p.startsWith("daily-briefing")) return "daily-briefing";
  if (p.startsWith("nightly-")) return p.slice("nightly-".length) || "context-synthesis";
  if (p.startsWith("health-history")) return "health-history";
  if (p === "location-history") return "location-compose";
  if (p === "canvas-sync") return "canvas-nightly";
  if (p === "brain-extraction") return "brain-extract";
  if (p === "people-enrich" || p === "people-bootstrap" || p === "synthesis" || p === "context-synthesis") {
    return "context-synthesis";
  }
  return p;
}

/**
 * @param {string|undefined} header
 */
export function ingestTokenOk(header) {
  const expected = String(process.env.USAGE_INGEST_TOKEN || "");
  if (!expected) return false;
  const match = String(header || "").match(/^Bearer\s+(\S+)\s*$/i);
  if (!match) return false;
  const got = Buffer.from(match[1]);
  const want = Buffer.from(expected);
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

/**
 * @param {unknown} model
 */
export function describeModel(model) {
  if (!model) return { model: "", modelConfig: null };
  if (typeof model === "string") return { model: model.trim(), modelConfig: null };
  const id = String(/** @type {{ id?: string }} */ (model).id || "").trim();
  const raw = /** @type {{ params?: { id?: string, value?: unknown }[] }} */ (model).params;
  const params = Array.isArray(raw)
    ? raw
        .filter((p) => p && p.id)
        .map((p) => ({ id: String(p.id), value: String(p.value ?? "") }))
    : [];
  let name = id;
  const reasoning = params.find((p) => /reason|thinking/i.test(p.id));
  const fast = params.find((p) => p.id === "fast");
  if (reasoning?.value) name = `${name}-${reasoning.value}`;
  if (fast && /^(true|on|1)$/i.test(fast.value)) name = `${name}-fast`;
  return {
    model: name,
    modelConfig: id ? { id, params } : null,
  };
}

/**
 * @param {unknown} usage
 */
export function tokensFromUsage(usage) {
  if (!usage || typeof usage !== "object") return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const row = /** @type {Record<string, unknown>} */ (usage);
  return {
    input: num(row.inputTokens ?? row.input),
    output: num(row.outputTokens ?? row.output),
    cacheRead: num(row.cacheReadTokens ?? row.cacheRead),
    cacheWrite: num(row.cacheWriteTokens ?? row.cacheWrite),
    reasoning: num(row.reasoningTokens ?? row.reasoning),
  };
}

/**
 * @param {number} n
 */
function num(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * @param {string} text
 * @param {number} max
 */
function clip(text, max) {
  const s = String(text || "");
  if (s.length <= max) return s;
  return s.slice(0, max);
}

/**
 * @param {() => Promise<void>} fn
 */
function enqueue(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

/**
 * Where a usage folder's busy files are. Only the real folder has a separate one.
 * @param {string} dir
 */
export function usageLiveDir(dir) {
  return dir === USAGE_DIR ? USAGE_LIVE_DIR : dir;
}

/** @param {string} dir */
async function dayFiles(dir) {
  /** @type {string[]} */
  let names = [];
  try {
    names = await readdir(join(dir, "rows"));
  } catch (err) {
    if (!err || /** @type {{ code?: string }} */ (err).code !== "ENOENT") throw err;
  }
  return names
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
    .map((name) => join(dir, "rows", name));
}

/**
 * Every row file, oldest first. The last line for an id wins across all of them.
 * New rows go only to the live folder. The files in OneDrive are older.
 * @param {string} [dir]
 * @param {string} [live]
 */
export async function usageRowFiles(dir = USAGE_DIR, live = usageLiveDir(dir)) {
  const old = await dayFiles(dir);
  return [join(dir, "rows.jsonl"), ...old, ...(live === dir ? [] : await dayFiles(live))];
}

/**
 * The file a row written at `now` goes in.
 * @param {Date} [now]
 * @param {string} [dir]
 */
export function usageRowsPathFor(now = new Date(), dir = USAGE_LIVE_DIR) {
  return join(dir, "rows", `${now.toISOString().slice(0, 10)}.jsonl`);
}

/**
 * @param {string} line
 * @returns {object|null} null for a torn line
 */
function parseRow(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** @param {string} [dir] */
export async function readUsageRows(dir = USAGE_DIR) {
  /** @type {object[]} */
  const rows = [];
  await createJsonlTail(() => usageRowFiles(dir)).read({
    onLine: (line) => {
      const row = parseRow(line);
      if (row) rows.push(row);
    },
  });
  return rows;
}

async function knownRowIds() {
  await rowsTail.read({
    onReset: () => rowIds.clear(),
    onLine: (line) => {
      const row = parseRow(line);
      if (row?.id) rowIds.add(String(row.id));
    },
  });
  return rowIds;
}

/**
 * Log one agent run. Skips auth failures that never reported tokens.
 * @param {{
 *   person?: string,
 *   kind?: string,
 *   threadId?: string,
 *   conversationId?: string,
 *   prompt?: string,
 *   model?: unknown,
 *   result?: { id?: string, requestId?: string, status?: string, usage?: object }|null,
 *   startedAt?: string,
 *   repo?: string,
 *   always?: boolean,
 * }} input
 */
export async function logSdkResult(input) {
  const result = input?.result || null;
  const usage = result && typeof result === "object" ? result.usage : null;
  const status = result && typeof result === "object" ? String(result.status || "") : "";
  if (!usage && status !== "finished" && !input?.always) return;

  const described = describeModel(input.model || result?.model);
  const tokens = tokensFromUsage(usage);
  const requestId = String(result?.requestId || "").trim();
  const runId = String(result?.id || "").trim();
  const at = new Date().toISOString();
  const id = `sdk:${requestId || runId || randomUUID()}`;
  const prompt = clip(input.prompt || "", PROMPT_STORE_MAX);
  const conversationId = String(input.conversationId || "").trim();
  const row = {
    id,
    source: "sdk",
    at,
    startedAt: input.startedAt || at,
    endedAt: at,
    person: String(input.person || "Yan").trim() || "Yan",
    repo: input.repo || "yanylevin-agents",
    kind: String(input.kind || "unspecified").trim() || "unspecified",
    model: described.model,
    modelConfig: described.modelConfig,
    prompt,
    threadId: String(input.threadId || "").trim(),
    ...(conversationId ? { conversationId } : {}),
    requestId,
    runId,
    tokens,
  };
  await enqueue(async () => {
    if ((await knownRowIds()).has(id)) return;
    await mkdir(join(USAGE_LIVE_DIR, "rows"), { recursive: true });
    // One write per row. The API and the worker share this file, and Node splits
    // a write over 512 KB, which is well above the prompt limit.
    await appendFile(usageRowsPathFor(), `${JSON.stringify(row)}\n`, "utf8");
  });
}
