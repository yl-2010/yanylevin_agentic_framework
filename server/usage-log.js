/**
 * Cursor usage clumps. One user prompt is one row.
 * Billing that neither the Studio nor the MacBook can trace (no prompt, no
 * transcript on either machine) is Yan's cloud agents from UNTRACED.yanFrom.
 * Older rows are UNTRACED.before, and stay cursor-desktop and repo Other.
 * A tagged run, including someone else's @agent turns, still keeps the person
 * on the prompt or transcript.
 * Cloud agents started outside a desktop chat are always Yan (isGrokBotCloudAgent).
 * Files stay on the Mac under data/usage/. Gitignored.
 */

import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chatTitlesForSessions } from "./home-chat-history.js";
import { canonicalizeEmail } from "./identity.js";
import { createJsonlTail } from "./jsonl-tail.js";

import { zonedLocalToUtc } from "./local-clock.js";
import { USAGE_DIR as ONEDRIVE_USAGE_DIR } from "./onedrive-projects.js";
import { sourceOf } from "./usage-sources.js";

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
const PROMPT_API_MAX = 8_000;
const APPEND_MAX_BYTES = 512 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Display name for each account email. Any other email is "Other". */
const PERSON_BY_EMAIL = {
  "you@example.com": "Yan",
};
export const KNOWN_PEOPLE = Object.values(PERSON_BY_EMAIL);
/** First Pacific day when untraced billing is Yan's cloud agents, and whose it was before. */
export const UNTRACED = {
  yanFrom: "2000-01-01",
  before: "Other",
};
const CHAT_KINDS = new Set(["jype-agent", "personal-agent", "agent", "cursor-desktop", "teams-agent"]);
const CHANNEL_KINDS = new Set([
  "teams-agent",
  "imessage-agent",
  "personal-chat",
  "jype-chat",
  "tiktok-agent",
  "instagram-agent",
]);
const CHANNEL_LABEL = { Teams: "teams", iMessage: "iMessage" };

/** @type {Promise<void>} */
let writeChain = Promise.resolve();

/** @type {{ key: string, clumps: object[] | null, billedAt: string }} */
let builtCache = { key: "", clumps: null, billedAt: "" };
/** @type {{ key: string, promise: Promise<{ clumps: object[], billedAt: string }> } | null} */
let builtFlight = null;
/** Dedupe signatures by row id, kept current by reading only the new lines. */
/** @type {Map<string, string>} */
const rowSigs = new Map();
const rowsTail = createJsonlTail(() => usageRowFiles());

/**
 * Grok Bot usage rides the same Cursor billing feed (model grok-bot-*), but
 * it is its own pool. It is never a Cursor prompt.
 * @param {unknown} model
 */
export function isGrokBotModel(model) {
  return /^grok-bot(?:-|$)/i.test(String(model || "").trim());
}

const CLOUD_AGENT_ID = /^bc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cursor cloud agent runs bill under conversationId bc-<uuid>.
 * @param {unknown} id
 */
export function isCloudAgentId(id) {
  return CLOUD_AGENT_ID.test(String(id || "").trim());
}

/**
 * Repo name for a cloud agent Cursor already listed.
 * A path on this Mac, or `/agent/repos/<name>`, uses that folder name.
 * `/workspace` is the VM root, so the git URL wins there.
 * The URL's last segment is cased like a folder in `knownNames`
 * (`ExampleCo` on GitHub is `sockethr` on disk). Scratch `tmp-` slugs are temp.
 * @param {{ repoUrl?: string, workspaceRootPath?: string }|null|undefined} agent
 * @param {string[]} [knownNames]
 */
export function repoFromCloudAgent(agent, knownNames = []) {
  const root = String(agent?.workspaceRootPath || "").replace(/\/+$/, "");
  const folder = root ? basename(root) : "";
  const onDisk = root.startsWith("/Users/") || root.startsWith("/home/") || /\/agent\/repos\/[^/]+$/.test(root);
  const fromPath = onDisk && folder && folder !== "agent" && folder !== "repos" && folder !== "workspace" ? folder : "";
  const url = String(agent?.repoUrl || "")
    .trim()
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const slug = url ? url.split("/").filter(Boolean).pop() || "" : "";
  const raw = fromPath || slug;
  if (!raw || raw === "agent" || raw === "workspace") return "";
  if (/^tmp-/i.test(raw)) return "temp";
  const known = knownNames.find((name) => String(name).toLowerCase() === raw.toLowerCase());
  return known || raw;
}

/**
 * A cloud agent that did not start as a hand-clicked desktop chat.
 * Those runs are always Yan's. A version digit of 5 used to mean Grok Bot,
 * because only the API and SDK minted that id. Glass cloud agents use it now
 * too. The repo is the transcript the usage collector posts from Cursor's
 * cloud agent list. With no transcript, the repo is "Other".
 * A v4 run with no transcript follows billingOnlyClump.
 * A transcript row with kind grok-bot-cloud-agent marks any other run.
 * @param {unknown} id
 * @param {{ kind?: string }|null|undefined} [tag] transcript index entry for the run
 */
export function isGrokBotCloudAgent(id, tag) {
  const value = String(id || "").trim();
  if (!isCloudAgentId(value)) return false;
  if (value[17] === "5") return true;
  return canonicalKind(tag?.kind || "") === "grok-bot-cloud-agent";
}

/**
 * @param {string|null|undefined} email
 */
export function personFromEmail(email) {
  const canonical = canonicalizeEmail(email);
  if (!canonical) return "Yan";
  return PERSON_BY_EMAIL[canonical] || "Other";
}

/** Cursor Desktop agent, ask, and plan. Older rows stored these as agent, chat, and plan. */
const DESKTOP_MODES = new Set(["agent", "chat", "plan", "ask"]);

export function desktopKind(kind) {
  const value = String(kind ?? "agent").trim() || "agent";
  return DESKTOP_MODES.has(value) ? "cursor-desktop" : value;
}

/**
 * One name for the same nightly job. Older SDK rows say "synthesis".
 * JYPE site chats used to log as jype-chat. Same workspace as jype-agent.
 * @param {string|null|undefined} kind
 */
export function canonicalKind(kind) {
  const value = desktopKind(kind);
  if (value === "synthesis") return "context-synthesis";
  if (value === "jype-chat") return "jype-agent";
  return value;
}

/** Name shown in a report. */
export function visibleKind(kind) {
  return canonicalKind(kind);
}

/**
 * Collapsed thread name. Scheduled jobs stay the kind ("life state", "canvas hourly").
 * A chat turn named in the transcript is the person and channel ("Sam teams").
 * @param {{ kind?: string, prompt?: string }} input
 */
export function agentTypeLabel(input) {
  const raw = String(input?.kind || "agent").trim() || "agent";
  const kind = visibleKind(raw);
  if (CHAT_KINDS.has(raw) || CHAT_KINDS.has(kind) || CHAT_KINDS.has(desktopKind(raw))) {
    const called = String(input?.prompt || "").match(
      /Called by ([A-Za-z]+)(?: \([^)]*\))? on (Teams|iMessage)/
    );
    if (called) return called[1] + " " + (CHANNEL_LABEL[called[2]] || called[2].toLowerCase());
  }
  if (kind === "cloud-agent") return "cursor cloud";
  return kind.replace(/-/g, " ");
}

function personChannelLabel(label) {
  return / (teams|iMessage)$/.test(String(label || ""));
}

/**
 * @param {{ label?: string, labelAt?: number }} thread
 * @param {{ kind?: string, prompt?: string, at?: string }} row
 */
function applyThreadLabel(thread, row) {
  const next = agentTypeLabel(row);
  const rowTime = Date.parse(row.at || "") || 0;
  if (personChannelLabel(next)) {
    if (!personChannelLabel(thread.label) || rowTime >= (thread.labelAt || 0)) {
      thread.label = next;
      thread.labelAt = rowTime;
    }
    return;
  }
  if (personChannelLabel(thread.label) && CHAT_KINDS.has(String(row.kind || ""))) return;
  if (!thread.label || rowTime >= (thread.labelAt || 0)) {
    thread.label = next;
    thread.labelAt = rowTime;
  }
}

/**
 * @param {object[]} rows
 */
export function threadLabelFromRows(rows) {
  const thread = { label: "", labelAt: 0 };
  for (const row of rows) applyThreadLabel(thread, row);
  return thread.label || "cursor desktop";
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
  if (!usage || typeof usage !== "object") return emptyTokens();
  const row = /** @type {Record<string, unknown>} */ (usage);
  return {
    input: num(row.inputTokens ?? row.input),
    output: num(row.outputTokens ?? row.output),
    cacheRead: num(row.cacheReadTokens ?? row.cacheRead),
    cacheWrite: num(row.cacheWriteTokens ?? row.cacheWrite),
    reasoning: num(row.reasoningTokens ?? row.reasoning),
  };
}

export function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

/**
 * @param {ReturnType<typeof emptyTokens>} a
 * @param {ReturnType<typeof emptyTokens>} b
 */
function addTokensKeepBlank(a, b) {
  const sum = (x, y) => (x == null && y == null ? null : (Number(x) || 0) + (Number(y) || 0));
  const left = a || emptyTokens();
  const right = b || emptyTokens();
  return {
    input: (left.input || 0) + (right.input || 0),
    output: (left.output || 0) + (right.output || 0),
    cacheRead: sum(left.cacheRead, right.cacheRead),
    cacheWrite: sum(left.cacheWrite, right.cacheWrite),
    reasoning: (left.reasoning || 0) + (right.reasoning || 0),
  };
}

export function addTokens(a, b) {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
  };
}

export function tokenSum(tokens) {
  const t = tokens || emptyTokens();
  return (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);
}

/**
 * Cursor updates a usage event in place after the run finishes.
 * The timestamp stays at the start, so a later poll has to notice
 * the token and cents change itself.
 * @param {object} row
 */
export function billingSnapshotKey(row) {
  const tokens = tokensFromUsage(row?.tokenUsage || row?.tokens);
  return [
    tokens.input,
    tokens.output,
    tokens.cacheRead,
    tokens.cacheWrite,
    tokens.reasoning,
    Math.round(num(row?.chargedCents) * 10000),
  ].join(":");
}

/**
 * @param {object[]} rows
 * @param {Record<string, string>} [seen]
 */
export function billingSnapshotsToSend(rows, seen = {}) {
  /** @type {Record<string, string>} */
  const next = {};
  /** @type {object[]} */
  const changed = [];
  for (const row of rows) {
    const id = String(row?.usageEventId || "").trim();
    if (!id) continue;
    const key = billingSnapshotKey(row);
    next[id] = key;
    if (seen[id] !== key) changed.push(row);
  }
  return { changed, seen: next };
}

/**
 * The SDK folds cache read and cache write into inputTokens.
 * Billing reports those separately. Subtract cache out of input when it fits.
 * @param {ReturnType<typeof emptyTokens>} tokens
 */
export function splitCacheFromInput(tokens) {
  const t = tokensFromUsage(tokens);
  const cache = t.cacheRead + t.cacheWrite;
  if (cache > 0 && t.input >= cache) t.input -= cache;
  return t;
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

/**
 * Last line for an id wins.
 * @param {object[]} rows
 */
function latestById(rows) {
  /** @type {Map<string, object>} */
  const map = new Map();
  for (const row of rows) {
    const id = String(row?.id || "");
    if (!id) continue;
    map.set(id, row);
  }
  return [...map.values()];
}

/**
 * A re-sent row only earns a new line when this changes.
 * @param {object} row
 */
function rowSignature(row) {
  if (row?.source === "transcript") {
    const text = [row.person, row.repo, row.kind, row.prompt].map((v) => String(v || "")).join("\u0001");
    return "tx:" + createHash("sha1").update(text).digest("base64");
  }
  return billingSnapshotKey(row) + "|" + String(row?.parentComposerId || "");
}

async function knownRowSigs() {
  await rowsTail.read({
    onReset: () => rowSigs.clear(),
    onLine: (line) => {
      const row = parseRow(line);
      if (row?.id) rowSigs.set(String(row.id), rowSignature(row));
    },
  });
  return rowSigs;
}

/**
 * @param {object[]} rows
 */
async function appendRows(rows) {
  if (!rows.length) return;
  const path = usageRowsPathFor();
  await mkdir(join(USAGE_LIVE_DIR, "rows"), { recursive: true });
  // Node splits a write over 512 KB. The API and the worker share this file, and
  // the other one's row could land in the middle of a line.
  let piece = "";
  for (const row of rows) {
    const line = `${JSON.stringify(row)}\n`;
    if (piece && Buffer.byteLength(piece) + Buffer.byteLength(line) > APPEND_MAX_BYTES) {
      await appendFile(path, piece, "utf8");
      piece = "";
    }
    piece += line;
  }
  await appendFile(path, piece, "utf8");
  // The next knownRowSigs reads these lines back, along with any the other process added.
}

/**
 * Log one SDK run. Skips auth failures that never reported tokens.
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
    if ((await knownRowSigs()).has(id)) return;
    await appendRows([row]);
  });
}

/**
 * @param {{
 *   machine?: string,
 *   person?: string,
 *   prompts?: object[],
 *   billing?: object[],
 *   transcripts?: object[],
 *   periodStart?: string,
 *   plan?: object,
 *   billingOk?: boolean,
 * }} body
 */
export async function ingestUsageBatch(body) {
  const machine = String(body?.machine || "").trim().slice(0, 40);
  const person = String(body?.person || "Yan").trim().slice(0, 80) || "Yan";
  const prompts = Array.isArray(body?.prompts) ? body.prompts : [];
  const billing = Array.isArray(body?.billing) ? body.billing : [];
  const transcripts = Array.isArray(body?.transcripts) ? body.transcripts : [];
  const now = new Date().toISOString();
  /** @type {object[]} */
  const rows = [];

  for (const raw of prompts) {
    if (!raw || typeof raw !== "object") continue;
    const composerId = String(raw.composerId || "").trim();
    const bubbleId = String(raw.bubbleId || "").trim();
    if (!composerId || !bubbleId) continue;
    const id = `desk:${machine || "mac"}:${composerId}:${bubbleId}`;
    const described = describeModel(raw.model);
    rows.push({
      id,
      source: "desktop",
      at: isoOrEmpty(raw.at),
      composerCreatedAt: isoOrEmpty(raw.composerCreatedAt),
      composerUpdatedAt: isoOrEmpty(raw.composerUpdatedAt),
      person,
      repo: clip(raw.repo || "Other", 120) || "Other",
      kind: clip(desktopKind(raw.kind), 80) || "cursor-desktop",
      model: described.model || clip(raw.modelName || "", 120),
      modelConfig: described.modelConfig,
      prompt: clip(raw.prompt || "", PROMPT_STORE_MAX),
      threadId: composerId,
      composerId,
      parentComposerId: clip(raw.parentComposerId || "", 80),
      bubbleId,
      machine,
      usageUuids: stringList(raw.usageUuids).slice(0, 80),
      tokens: tokensFromUsage(raw.tokens),
      index: Number.isFinite(Number(raw.index)) ? Number(raw.index) : 0,
      windowEnd: isoOrEmpty(raw.windowEnd),
    });
  }

  for (const raw of billing) {
    if (!raw || typeof raw !== "object") continue;
    const usageEventId = String(raw.usageEventId || "").trim();
    if (!usageEventId) continue;
    const atMs = Number(raw.timestamp || raw.at);
    const at = Number.isFinite(atMs) && atMs > 1e11 ? new Date(atMs).toISOString() : isoOrEmpty(raw.at);
    rows.push({
      id: `bill:${usageEventId}`,
      source: "billing",
      at: at || new Date().toISOString(),
      usageEventId,
      conversationId: String(raw.conversationId || "").trim(),
      model: clip(raw.model || "", 120),
      billingKind: clip(raw.kind || raw.billingKind || "", 80),
      tokens: tokensFromUsage(raw.tokenUsage || raw.tokens),
      chargedCents: num(raw.chargedCents),
    });
  }

  for (const raw of transcripts) {
    if (!raw || typeof raw !== "object" || !machine) continue;
    const conversationId = String(raw.conversationId || "").trim().slice(0, 120);
    if (!conversationId) continue;
    rows.push({
      id: `tx:${machine}:${conversationId}`,
      source: "transcript",
      at: isoOrEmpty(raw.at) || now,
      conversationId,
      machine,
      person: clip(raw.person || person, 80) || person,
      repo: clip(raw.repo || "Other", 120) || "Other",
      kind: clip(raw.kind || "cursor-desktop", 80) || "cursor-desktop",
      prompt: clip(raw.prompt || "", PROMPT_STORE_MAX),
    });
  }

  let wrote = 0;
  await enqueue(async () => {
    if (rows.length) {
      const sigs = await knownRowSigs();
      /** @type {Map<string, string>} */
      const batch = new Map();
      /** @type {object[]} */
      const fresh = [];
      for (const row of rows) {
        const sig = rowSignature(row);
        if ((batch.get(row.id) ?? sigs.get(row.id)) === sig) continue;
        batch.set(row.id, sig);
        fresh.push(row);
      }
      await appendRows(fresh);
      wrote = fresh.length;
    }
    const periodStart = isoOrEmpty(body?.periodStart);
    const plan = planFromBody(body?.plan);
    if (!machine && !periodStart && !plan) return;
    const meta = await readMeta();
    if (periodStart) meta.periodStart = periodStart;
    if (plan) meta.plan = plan;
    if (machine) {
      const collectors = meta.collectors && typeof meta.collectors === "object" ? meta.collectors : {};
      const seen = { ...(collectors[machine] || {}), at: now };
      if (body?.billingOk || plan || billing.length) seen.billingAt = now;
      collectors[machine] = seen;
      meta.collectors = collectors;
    }
    await mkdir(USAGE_LIVE_DIR, { recursive: true });
    const path = join(USAGE_LIVE_DIR, "meta.json");
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(meta)}\n`, "utf8");
    await rename(tmp, path);
  });
  return { ok: true, wrote };
}

async function readMeta() {
  for (const dir of [USAGE_LIVE_DIR, USAGE_DIR]) {
    try {
      const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
      if (meta && typeof meta === "object") return meta;
    } catch {
      /* not there yet, so try the older one */
    }
  }
  return {};
}

/**
 * @param {unknown} value
 */
function isoOrEmpty(value) {
  if (typeof value === "number" && value > 1e11) return new Date(value).toISOString();
  const s = String(value || "").trim();
  if (!s) return "";
  if (/^\d{12,}$/.test(s)) return new Date(Number(s)).toISOString();
  const t = Date.parse(s);
  if (Number.isNaN(t)) return "";
  return new Date(t).toISOString();
}

/**
 * @param {unknown} value
 */
function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v || "").trim()).filter(Boolean);
}

/**
 * @param {object[]} rows
 * @param {Map<string, { person?: string, repo?: string, kind?: string, prompt?: string }>|null} [local]
 */
export function buildClumps(rows, local = null) {
  const all = latestById(rows);
  const index = transcriptIndex(all, local);
  const grokBotCloud = (r) => isGrokBotCloudAgent(r.conversationId, index.get(String(r.conversationId || "")));
  const billing = all.filter((r) => r.source === "billing" && !isGrokBotModel(r.model) && !grokBotCloud(r));
  const grokBotBills = all.filter((r) => r.source === "billing" && isGrokBotModel(r.model));
  const grokBotCloudBills = all.filter((r) => r.source === "billing" && !isGrokBotModel(r.model) && grokBotCloud(r));
  const prompts = all.filter((r) => r.source === "sdk" || r.source === "desktop");
  /** @type {Set<string>} */
  const explained = new Set();

  /** @type {object[]} */
  const clumps = [];
  const bills = indexBilling(billing, index);
  const sdk = prompts
    .filter((p) => p.source === "sdk")
    .map((prompt) => ({ ...prompt, tokens: splitCacheFromInput(prompt.tokens) }))
    .sort((a, b) => Date.parse(a.startedAt || a.at) - Date.parse(b.startedAt || b.at));
  for (const prompt of sdk) {
    const matched = matchSdkBilling(prompt, bills, explained);
    for (const bill of matched) explained.add(bill.id);
    clumps.push(toClump({ ...prompt, kind: canonicalKind(prompt.kind) }, matched));
  }
  const desktop = prompts.filter((p) => p.source === "desktop");
  const desktopMatches = matchDesktopGroups(desktop, bills, explained);
  for (const prompt of desktop) {
    const matched = desktopMatches.get(prompt.id) || [];
    for (const bill of matched) explained.add(bill.id);
    clumps.push(toClump(prompt, matched));
  }
  const folded = foldSubagents(clumps);
  clumps.length = 0;
  clumps.push(...folded);
  for (const bill of grokBotBills) clumps.push(billingOnlyClump(bill));
  for (const [conv, list] of groupByConversation(grokBotCloudBills)) {
    const hit = index.get(conv) || {};
    clumps.push(
      toClump(
        {
          id: `cloud:${conv}`,
          source: "cloud-agent",
          at: list.map((bill) => bill.at).sort().at(-1) || "",
          person: "Yan",
          repo: hit.repo || "Other",
          kind: "cloud-agent",
          model: dominantModel(list),
          prompt: hit.prompt || "",
          threadId: conv,
          machine: "",
          tokens: emptyTokens(),
        },
        list
      )
    );
  }
  /** @type {Map<string, object[]>} */
  const localGroups = new Map();
  for (const bill of billing) {
    if (explained.has(bill.id)) continue;
    const conv = String(bill.conversationId || "");
    if (!conv || !index.has(conv)) {
      clumps.push(billingOnlyClump(bill));
      continue;
    }
    const list = localGroups.get(conv) || [];
    list.push(bill);
    localGroups.set(conv, list);
  }
  for (const [conv, list] of localGroups) {
    const hit = index.get(conv) || {};
    clumps.push(
      toClump(
        {
          id: `local:${conv}`,
          source: "local",
          at: list.map((bill) => bill.at).sort().at(-1) || "",
          person: hit.person || "Yan",
          repo: hit.repo || "Other",
          kind: canonicalKind(hit.kind),
          model: dominantModel(list),
          prompt: hit.prompt || "",
          threadId: conv,
          machine: hit.machine || "",
          tokens: emptyTokens(),
        },
        list
      )
    );
  }
  clumps.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
  return clumps;
}

/**
 * @param {object[]} bills
 * @returns {Map<string, object[]>}
 */
function groupByConversation(bills) {
  /** @type {Map<string, object[]>} */
  const groups = new Map();
  for (const bill of bills) {
    const conv = String(bill.conversationId || "");
    const list = groups.get(conv) || [];
    list.push(bill);
    groups.set(conv, list);
  }
  return groups;
}

/**
 * Transcripts the MacBook reported, with this Studio's own index on top.
 * @param {object[]} rows
 * @param {Map<string, object>|null} local
 */
function transcriptIndex(rows, local) {
  const own = local instanceof Map ? local : new Map();
  const remote = rows.filter((row) => row.source === "transcript" && row.conversationId);
  if (!remote.length) return own;
  /** @type {Map<string, object>} */
  const index = new Map();
  for (const row of remote) {
    index.set(String(row.conversationId), {
      person: row.person,
      repo: row.repo,
      kind: row.kind,
      prompt: row.prompt,
      machine: row.machine,
    });
  }
  for (const [id, hit] of own) index.set(id, hit);
  return index;
}

/**
 * @typedef {{
 *   byEvent: Map<string, object>,
 *   byConv: Map<string, object[]>,
 *   timed: { bill: object, t: number, owner: string }[],
 *   times: number[],
 * }} BillingIndex
 */

/**
 * Billing sorted by time once, so each run only scans its own window.
 * @param {object[]} billing
 * @param {Map<string, { kind?: string }>} local
 * @returns {BillingIndex}
 */
function indexBilling(billing, local) {
  /** @type {Map<string, object>} */
  const byEvent = new Map();
  /** @type {Map<string, object[]>} */
  const byConv = new Map();
  /** @type {{ bill: object, t: number, owner: string }[]} */
  const timed = [];
  for (const bill of billing) {
    if (bill.usageEventId) byEvent.set(bill.usageEventId, bill);
    const conv = String(bill.conversationId || "");
    if (conv) {
      const list = byConv.get(conv) || [];
      list.push(bill);
      byConv.set(conv, list);
    }
    const t = Date.parse(bill.at);
    if (!Number.isNaN(t)) timed.push({ bill, t, owner: localAgentKind(local, conv) });
  }
  timed.sort((a, b) => a.t - b.t);
  return { byEvent, byConv, timed, times: timed.map((row) => row.t) };
}

/**
 * @param {number[]} sorted
 * @param {number} value
 */
function lowerBound(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * A transcript already named this run. A channel log (Teams, iMessage)
 * can wear that name. A different job cannot take the bill.
 * @param {string} owner
 * @param {string} promptKind
 */
function billingOwnedElsewhere(owner, promptKind) {
  if (!owner) return false;
  if (!promptKind || owner === promptKind) return false;
  return !CHANNEL_KINDS.has(promptKind);
}

/**
 * @param {Map<string, { kind?: string }>|null} local
 * @param {string} conversationId
 */
function localAgentKind(local, conversationId) {
  if (!local?.get) return "";
  const hit = local.get(String(conversationId || ""));
  const kind = canonicalKind(hit?.kind || "");
  if (!kind || kind === "cursor-desktop" || kind === "other" || kind === "unspecified") return "";
  if (CHANNEL_KINDS.has(kind)) return "";
  return kind;
}

/**
 * @param {object} prompt
 * @param {BillingIndex} bills
 * @param {Set<string>} explained
 */
function matchSdkBilling(prompt, bills, explained) {
  const conv = String(prompt.conversationId || "").trim();
  if (conv) {
    const start = Date.parse(prompt.startedAt || prompt.at) - 15_000;
    const end = Date.parse(prompt.endedAt || prompt.at) + 30_000;
    /** @type {object[]} */
    const owned = [];
    for (const bill of bills.byConv.get(conv) || []) {
      if (explained.has(bill.id)) continue;
      const t = Date.parse(bill.at);
      if (Number.isNaN(start) || Number.isNaN(end) || Number.isNaN(t) || t < start || t > end) continue;
      owned.push(bill);
    }
    if (owned.length) return owned;
  }

  /** @type {object[]} */
  const direct = [];
  for (const key of [prompt.requestId, prompt.runId]) {
    if (!key) continue;
    const hit = bills.byEvent.get(key);
    if (hit && !explained.has(hit.id)) direct.push(hit);
  }
  if (direct.length) return direct;

  const start = Date.parse(prompt.startedAt || prompt.at) - 5000;
  const end = Date.parse(prompt.endedAt || prompt.at) + 20_000;
  if (Number.isNaN(start) || Number.isNaN(end)) return [];
  const promptKind = canonicalKind(prompt?.kind);
  /** @type {object[]} */
  const window = [];
  for (let i = lowerBound(bills.times, start); i < bills.timed.length && bills.timed[i].t <= end; i++) {
    const { bill, owner } = bills.timed[i];
    if (explained.has(bill.id) || billingOwnedElsewhere(owner, promptKind)) continue;
    window.push(bill);
  }
  if (!window.length) return [];

  const want = prompt.tokens?.input || 0;
  if (!want) {
    const family = modelFamily(prompt.model);
    return window.filter((b) => !family || modelFamily(b.model) === family);
  }
  /** @type {object[]} */
  const taken = [];
  let sum = 0;
  for (const bill of window) {
    const next = sum + (bill.tokens?.input || 0);
    if (taken.length && next > want * 1.12) break;
    if (!taken.length && next > want * 1.25) continue;
    taken.push(bill);
    sum = next;
    if (sum >= want * 0.92) break;
  }
  return taken;
}

/**
 * Split a composer's billing events across its prompts.
 * usageUuid hits stick to that prompt. The rest go by time window,
 * or in order when the bubbles have no clock.
 * @param {object[]} desktops
 * @param {BillingIndex} bills
 * @param {Set<string>} explained
 */
function matchDesktopGroups(desktops, bills, explained) {
  /** @type {Map<string, object[]>} */
  const out = new Map();
  /** @type {Map<string, object[]>} */
  const groups = new Map();
  for (const prompt of desktops) {
    const key = String(prompt.composerId || prompt.id);
    const list = groups.get(key) || [];
    list.push(prompt);
    groups.set(key, list);
    out.set(prompt.id, []);
  }
  for (const prompts of groups.values()) {
    prompts.sort((a, b) => (a.index || 0) - (b.index || 0) || String(a.at).localeCompare(String(b.at)));
    /** @type {Set<string>} */
    const claimed = new Set();
    for (const prompt of prompts) {
      for (const id of prompt.usageUuids || []) {
        const bill = bills.byEvent.get(id);
        if (!bill || explained.has(bill.id) || claimed.has(bill.id)) continue;
        out.get(prompt.id).push(bill);
        claimed.add(bill.id);
      }
    }
    const conv = String(prompts[0].composerId || "");
    const pool = (bills.byConv.get(conv) || [])
      .filter((b) => !explained.has(b.id) && !claimed.has(b.id))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (!pool.length) continue;
    const timed = prompts.every((p) => p.at) && new Set(prompts.map((p) => p.at)).size === prompts.length;
    if (timed && prompts.length > 1) {
      for (const bill of pool) {
        const t = Date.parse(bill.at);
        let dest = prompts[0];
        for (const prompt of prompts) {
          if (Date.parse(prompt.at) <= t) dest = prompt;
        }
        out.get(dest.id).push(bill);
      }
      continue;
    }
    const size = Math.ceil(pool.length / prompts.length);
    prompts.forEach((prompt, i) => {
      out.get(prompt.id).push(...pool.slice(i * size, (i + 1) * size));
    });
  }
  return out;
}

/**
 * @param {string} model
 */
/**
 * @param {object[]} bills
 */
function dominantModel(bills) {
  /** @type {Map<string, number>} */
  const score = new Map();
  for (const bill of bills) {
    const model = String(bill.model || "");
    score.set(model, (score.get(model) || 0) + (Number(bill.chargedCents) || 0) + 0.0001);
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
}

function modelFamily(model) {
  return String(model || "")
    .toLowerCase()
    .replace(/-fast$/, "")
    .replace(/-(high|xhigh|low|medium|thinking.*)$/, "");
}

/**
 * @param {object} prompt
 * @param {object[]} matched
 */
function toClump(prompt, matched) {
  let tokens = emptyTokens();
  let chargedCents = 0;
  /** @type {object[]} */
  const calls = [];
  if (matched.length) {
    for (const bill of matched) {
      const part = tokensFromUsage(bill.tokens);
      tokens = addTokens(tokens, part);
      chargedCents += num(bill.chargedCents);
      calls.push({
        at: bill.at,
        model: bill.model || prompt.model || "",
        usageEventId: bill.usageEventId || "",
        tokens: part,
        chargedCents: num(bill.chargedCents),
      });
    }
    const own = tokensFromUsage(prompt.tokens);
    if (tokenSum(own) > tokenSum(tokens)) tokens = own;
  } else {
    tokens = tokensFromUsage(prompt.tokens);
    if (prompt.source === "desktop") {
      tokens = { ...tokens, cacheRead: null, cacheWrite: null };
    }
  }
  const model = prompt.model || calls.find((c) => c.model)?.model || "";
  return {
    id: prompt.id,
    source: prompt.source,
    at: prompt.at || prompt.composerUpdatedAt || prompt.startedAt || "",
    person: prompt.person || "Other",
    repo: prompt.repo || "Other",
    kind: prompt.kind ? canonicalKind(prompt.kind) : "",
    model,
    modelConfig: prompt.modelConfig || null,
    prompt: prompt.prompt || "",
    threadId: prompt.threadId || prompt.composerId || "",
    parentComposerId: prompt.parentComposerId || "",
    machine: prompt.machine || "",
    tokens,
    chargedCents,
    calls,
  };
}

/**
 * @param {object} bill
 */
function foldSubagents(clumps) {
  /** @type {Map<string, object[]>} */
  const parents = new Map();
  for (const row of clumps) {
    if (row.kind === "subagent" || !row.threadId) continue;
    const list = parents.get(row.threadId) || [];
    list.push(row);
    parents.set(row.threadId, list);
  }
  /** @type {object[]} */
  const kept = [];
  for (const row of clumps) {
    if (row.kind !== "subagent" || !row.parentComposerId) {
      kept.push(row);
      continue;
    }
    const list = parents.get(row.parentComposerId) || [];
    const parent = pickParentPrompt(list, row);
    if (!parent) {
      kept.push(row);
      continue;
    }
    parent.tokens = addTokensKeepBlank(parent.tokens, row.tokens);
    parent.chargedCents = num(parent.chargedCents) + num(row.chargedCents);
    parent.calls = [...(parent.calls || []), ...(row.calls || [])];
  }
  return kept;
}

/**
 * @param {object[]} parents
 * @param {object} child
 */
function pickParentPrompt(parents, child) {
  const t = Date.parse(child.at);
  let best = null;
  for (const parent of parents) {
    const pt = Date.parse(parent.at);
    if (Number.isNaN(pt)) continue;
    if (Number.isNaN(t) || pt <= t) {
      if (!best || Date.parse(best.at) < pt) best = parent;
    }
  }
  return best || parents[0] || null;
}

/**
 * @param {string} at
 */
function unattributedIsYan(at) {
  const day = pacificDay(at);
  return day !== "" && day >= UNTRACED.yanFrom;
}

function billingOnlyClump(bill) {
  const tokens = tokensFromUsage(bill.tokens);
  const grokBot = isGrokBotModel(bill.model);
  const yanCloud = !grokBot && unattributedIsYan(bill.at);
  return {
    id: bill.id,
    source: "billing",
    at: bill.at || "",
    person: grokBot || yanCloud ? "Yan" : UNTRACED.before,
    repo: grokBot ? "Grok Bot" : "Other",
    kind: grokBot ? "grok-bot" : yanCloud ? "cloud-agent" : "cursor-desktop",
    model: bill.model || "",
    modelConfig: null,
    prompt: "",
    threadId: bill.conversationId || "",
    machine: "",
    tokens,
    chargedCents: num(bill.chargedCents),
    calls: [
      {
        at: bill.at,
        model: bill.model || "",
        usageEventId: bill.usageEventId || "",
        tokens,
        chargedCents: num(bill.chargedCents),
      },
    ],
  };
}

/**
 * One prompt can bill more than one pool: a subagent on Claude under a
 * Composer chat, or Auto that picked a third-party model. Split it so each
 * source gets its own tokens and cents. Same-source prompts stay one part.
 * @param {object} row clump
 * @returns {{ model: string, tokens: ReturnType<typeof emptyTokens>, chargedCents: number }[]}
 */
export function sourceParts(row) {
  const whole = [{ model: row.model || "unknown", tokens: tokensFromUsage(row.tokens), chargedCents: num(row.chargedCents) }];
  const calls = Array.isArray(row.calls) ? row.calls.filter((c) => c && c.model) : [];
  if (!calls.length) return whole;
  const own = sourceOf(row.model);
  if (calls.every((c) => sourceOf(c.model) === own)) return whole;
  /** @type {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number, models: Map<string, number> }>} */
  const groups = new Map();
  for (const call of calls) {
    const source = sourceOf(call.model);
    const group = groups.get(source) || { tokens: emptyTokens(), cents: 0, models: new Map() };
    const cents = num(call.chargedCents);
    group.tokens = addTokens(group.tokens, tokensFromUsage(call.tokens));
    group.cents += cents;
    group.models.set(call.model, (group.models.get(call.model) || 0) + cents + 0.0001);
    groups.set(source, group);
  }
  return [...groups.entries()].map(([source, group]) => ({
    model:
      source === own && row.model
        ? row.model
        : [...group.models.entries()].sort((a, b) => b[1] - a[1])[0][0],
    tokens: group.tokens,
    chargedCents: group.cents,
  }));
}

const HOUR_MS = 60 * 60 * 1000;
const PACIFIC_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
/** Pacific date per UTC hour. The offset is whole hours, so a date never changes inside one. */
/** @type {Map<number, string>} */
const dayByHour = new Map();

/**
 * @param {string} iso
 */
export function pacificDay(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const hour = Math.floor(t / HOUR_MS);
  let day = dayByHour.get(hour);
  if (day == null) {
    day = PACIFIC_DATE.format(new Date(t));
    // Real rows cover a year or two. Bad dates must not grow this forever.
    if (dayByHour.size > 50_000) dayByHour.clear();
    dayByHour.set(hour, day);
  }
  return day;
}

/**
 * @param {object[]} clumps
 * @param {object} query
 */
export function filterClumps(clumps, query) {
  const person = String(query.person || "").trim();
  const repo = String(query.repo || "").trim();
  const kind = String(query.kind || "").trim();
  const model = String(query.model || "").trim();
  const threadId = String(query.threadId || query.thread || "").trim();
  const from = query.from ? Date.parse(query.from) : NaN;
  const to = query.to ? Date.parse(query.to) : NaN;
  return clumps.filter((row) => {
    if (person && row.person !== person) return false;
    if (repo && row.repo !== repo) return false;
    if (kind && row.kind !== kind) return false;
    if (model && row.model !== model) return false;
    if (threadId && row.threadId !== threadId) return false;
    const t = Date.parse(row.at || "");
    if (!Number.isNaN(from) && (Number.isNaN(t) || t < from)) return false;
    if (!Number.isNaN(to) && (Number.isNaN(t) || t > to)) return false;
    return true;
  });
}

/**
 * @param {object[]} clumps
 */
export function summarizeClumps(clumps) {
  let totals = emptyTokens();
  let cents = 0;
  /** @type {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number }>} */
  const byPerson = new Map();
  /** @type {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number }>} */
  const byModel = new Map();
  /** @type {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number }>} */
  const byRepo = new Map();
  /** @type {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number }>} */
  const byKind = new Map();
  /** @type {Map<string, Map<string, { total: number, cents: number }>>} */
  const byDay = new Map();

  for (const row of clumps) {
    const tokens = tokensFromUsage(row.tokens);
    const rowCents = num(row.chargedCents);
    totals = addTokens(totals, tokens);
    cents += rowCents;
    addMap(byPerson, row.person || "Other", tokens, rowCents);
    addMap(byModel, row.model || "unknown", tokens, rowCents);
    addMap(byRepo, row.repo || "Other", tokens, rowCents);
    addMap(byKind, visibleKind(row.kind) || "other", tokens, rowCents);
    const day = pacificDay(row.at);
    if (!day) continue;
    const weight = tokenSum(tokens);
    const people = byDay.get(day) || new Map();
    const person = row.person || "Other";
    const prev = people.get(person) || { total: 0, cents: 0 };
    people.set(person, { total: prev.total + weight, cents: prev.cents + rowCents });
    byDay.set(day, people);
  }

  const grand = tokenSum(totals) || 1;
  return {
    totals,
    total: tokenSum(totals),
    cents,
    byPerson: barsFrom(byPerson, grand),
    byModel: barsFrom(byModel, grand),
    byRepo: barsFrom(byRepo, grand),
    byKind: barsFrom(byKind, grand),
    byDay: [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, people]) => ({
        date,
        people: [...people.entries()]
          .map(([name, bucket]) => ({ name, total: bucket.total, cents: bucket.cents }))
          .sort((a, b) => b.total - a.total),
      })),
  };
}

/**
 * @param {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number }>} map
 * @param {string} key
 * @param {ReturnType<typeof emptyTokens>} tokens
 * @param {number} cents
 */
function addMap(map, key, tokens, cents) {
  const prev = map.get(key) || { tokens: emptyTokens(), cents: 0 };
  map.set(key, { tokens: addTokens(prev.tokens, tokens), cents: prev.cents + cents });
}

/**
 * @param {Map<string, { tokens: ReturnType<typeof emptyTokens>, cents: number }>} map
 * @param {number} grand
 */
function barsFrom(map, grand) {
  return [...map.entries()]
    .map(([name, bucket]) => {
      const total = tokenSum(bucket.tokens);
      return {
        name,
        total,
        cents: bucket.cents,
        share: total / grand,
      };
    })
    .filter((row) => row.total > 0 || row.cents > 0)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

/**
 * @param {unknown} raw
 */
function planFromBody(raw) {
  if (!raw || typeof raw !== "object") return null;
  const plan = /** @type {Record<string, unknown>} */ (raw);
  const totalSpend = num(plan.totalSpend);
  const totalPercentUsed = Number(plan.totalPercentUsed);
  if (!totalSpend || !Number.isFinite(totalPercentUsed)) return null;
  return {
    totalPercentUsed,
    apiPercentUsed: Number(plan.apiPercentUsed) || 0,
    autoPercentUsed: Number(plan.autoPercentUsed) || 0,
    totalSpend,
    limit: num(plan.limit),
    cycleStart: isoOrEmpty(plan.cycleStart),
    cycleEnd: isoOrEmpty(plan.cycleEnd),
    ...onDemandOnPlan(plan),
  };
}

/**
 * The on-demand spend limit, when the collector sent one.
 * @param {Record<string, unknown>} plan
 */
function onDemandOnPlan(plan) {
  const limit = num(plan.onDemandLimitCents);
  if (!(limit > 0) || plan.onDemandUsedCents == null) return {};
  return { onDemandLimitCents: limit, onDemandUsedCents: num(plan.onDemandUsedCents) };
}

async function readPlan() {
  try {
    return planFromBody((await readMeta()).plan);
  } catch {
    return null;
  }
}

/**
 * @param {object} query
 * @param {number} [now]
 */
export async function resolveRange(query, now = Date.now()) {
  const range = String(query.range || "30d");
  const to = now;
  if (range === "custom") {
    const from = Date.parse(String(query.from || ""));
    const until = Date.parse(String(query.to || ""));
    if (Number.isFinite(from) && Number.isFinite(until) && from <= until) {
      return { from: new Date(from).toISOString(), to: new Date(Math.min(until, to)).toISOString(), range };
    }
  }
  if (range === "7d") return { from: new Date(to - 7 * DAY_MS).toISOString(), to: new Date(to).toISOString(), range };
  if (range === "period") {
    let start = "";
    try {
      start = isoOrEmpty((await readMeta()).periodStart);
    } catch {
      start = "";
    }
    if (!start) {
      const day = pacificDay(new Date(to).toISOString());
      start = zonedLocalToUtc(
        `${day.slice(0, 8)}01`,
        "00:00",
        "America/Los_Angeles"
      ).toISOString();
    }
    return { from: start, to: new Date(to).toISOString(), range };
  }
  return { from: new Date(to - 30 * DAY_MS).toISOString(), to: new Date(to).toISOString(), range: "30d" };
}

async function fileStamp(path) {
  try {
    const info = await stat(path);
    return info.mtimeMs + ":" + info.size;
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") return "0:0";
    throw err;
  }
}

/** The report holds a few hundred MB while someone reads it. */
const REPORT_IDLE_MS = 10 * 60 * 1000;
/** The Studio collector checks in every minute, and refreshes the local index first. */
const COLLECTOR_FRESH_MS = 3 * 60 * 1000;

/** @type {{ tail: ReturnType<typeof createJsonlTail>, rows: Map<string, object>, billedAt: string, local: Map<string, object>|null, localKey: string } | null} */
let report = null;
/** @type {ReturnType<typeof setTimeout>|undefined} */
let reportIdle;

function keepReport() {
  clearTimeout(reportIdle);
  reportIdle = setTimeout(() => {
    report = null;
    builtCache = { key: "", clumps: null, billedAt: "" };
  }, REPORT_IDLE_MS);
  reportIdle.unref?.();
  report ||= {
    tail: createJsonlTail(() => usageRowFiles()),
    rows: new Map(),
    billedAt: "",
    local: null,
    localKey: "",
  };
  return report;
}

async function studioCollectorIsFresh() {
  const seen = (await readMeta()).collectors?.studio;
  const at = Date.parse(String(seen?.at || ""));
  return Number.isFinite(at) && Date.now() - at < COLLECTOR_FRESH_MS;
}

/**
 * Built clumps stay in memory until rows or the local index change.
 * Rebuilding from the jsonl is a few seconds, and filter clicks must not pay it.
 * A change reads only the new lines.
 */
async function loadBuiltClumps() {
  const { localIndexFiles, localIndexForReport, readLocalIndex } = await import("./usage-local.js");
  if (!(await studioCollectorIsFresh())) await localIndexForReport();
  const held = keepReport();
  const indexFiles = localIndexFiles();
  const stamps = [...indexFiles, ...(await usageRowFiles())];
  const marks = await Promise.all(stamps.map(fileStamp));
  const key = marks.join("|");
  const localKey = marks.slice(0, indexFiles.length).join("|");
  if (builtCache.key === key && builtCache.clumps) return { clumps: builtCache.clumps, billedAt: builtCache.billedAt };
  if (builtFlight && builtFlight.key === key) return builtFlight.promise;
  const promise = (async () => {
    if (!held.local || held.localKey !== localKey) {
      held.local = await readLocalIndex();
      held.localKey = localKey;
    }
    await held.tail.read({
      onReset: () => {
        held.rows.clear();
        held.billedAt = "";
      },
      onLine: (line) => {
        const row = parseRow(line);
        if (!row) return;
        if (row.source === "billing" && String(row.at || "") > held.billedAt) held.billedAt = String(row.at);
        if (row.id) held.rows.set(String(row.id), row);
      },
    });
    const billedAt = held.billedAt;
    const clumps = buildClumps([...held.rows.values()], held.local);
    builtCache = { key, clumps, billedAt };
    return { clumps, billedAt };
  })();
  builtFlight = { key, promise };
  try {
    return await promise;
  } finally {
    if (builtFlight && builtFlight.promise === promise) builtFlight = null;
  }
}

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning"];

/**
 * @param {string} iso
 * @param {number} from
 * @param {number} now
 */
function timeInWindow(iso, from, now) {
  const t = Date.parse(iso || "");
  return !Number.isNaN(t) && t >= from && t <= now;
}

/**
 * A thread stays in the index when the prompt time or any billed call
 * falls in the window. The last message is not the only clock.
 * @param {object} row
 * @param {number} from
 * @param {number} now
 */
function clumpInWindow(row, from, now) {
  if (timeInWindow(row.at, from, now)) return true;
  const calls = Array.isArray(row.calls) ? row.calls : [];
  return calls.some((call) => timeInWindow(call?.at, from, now));
}

/**
 * Integer shares that add up to `total`. Weights of 0 split the total evenly.
 * @param {number} total
 * @param {number[]} weights
 */
function allocateCounts(total, weights) {
  const n = weights.length;
  const whole = Math.round(num(total));
  if (!n || whole <= 0) return weights.map(() => 0);
  const sum = weights.reduce((acc, w) => acc + num(w), 0);
  if (!(sum > 0)) {
    const base = Math.floor(whole / n);
    let rem = whole - base * n;
    return weights.map(() => base + (rem-- > 0 ? 1 : 0));
  }
  const raw = weights.map((w) => (whole * num(w)) / sum);
  const floors = raw.map((v) => Math.floor(v));
  let rem = whole - floors.reduce((acc, v) => acc + v, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; k < rem; k++) floors[order[k].i] += 1;
  return floors;
}

/**
 * Float shares that add up to `total`.
 * @param {number} total
 * @param {number[]} weights
 */
function allocateFloats(total, weights) {
  const n = weights.length;
  const whole = num(total);
  if (!n || !(whole > 0)) return weights.map(() => 0);
  const sum = weights.reduce((acc, w) => acc + num(w), 0);
  const out =
    sum > 0 ? weights.map((w) => (whole * num(w)) / sum) : weights.map(() => whole / n);
  const drift = whole - out.reduce((acc, v) => acc + v, 0);
  out[out.length - 1] += drift;
  return out;
}

/**
 * Bills for one source, grouped by Pacific day. The stamp is the latest
 * call that day, so a later touch of the thread does not move the day.
 * @param {object[]} calls
 * @param {string} fallbackAt
 */
function callsByDay(calls, fallbackAt) {
  /** @type {Map<string, { at: string, tokens: ReturnType<typeof emptyTokens>, chargedCents: number }>} */
  const days = new Map();
  for (const call of calls) {
    const parsed = Date.parse(call.at || "");
    const at = Number.isNaN(parsed) ? fallbackAt : String(call.at);
    const day = pacificDay(at) || "";
    let bucket = days.get(day);
    if (!bucket) {
      bucket = { at, tokens: emptyTokens(), chargedCents: 0 };
      days.set(day, bucket);
    } else if ((Date.parse(at) || 0) > (Date.parse(bucket.at) || 0)) {
      bucket.at = at;
    }
    bucket.tokens = addTokens(bucket.tokens, tokensFromUsage(call.tokens));
    bucket.chargedCents += num(call.chargedCents);
  }
  return [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, bucket]) => bucket);
}

/**
 * Spread one source's tokens and cents across the days its calls ran.
 * The totals stay the same. Only the day changes.
 * @param {{ model: string, tokens: ReturnType<typeof emptyTokens>, chargedCents: number }} part
 * @param {{ at: string, tokens: ReturnType<typeof emptyTokens>, chargedCents: number }[]} buckets
 */
function splitPartAcrossDays(part, buckets) {
  /** @type {Record<string, number[]>} */
  const shares = {};
  for (const field of TOKEN_FIELDS) {
    shares[field] = allocateCounts(
      part.tokens?.[field],
      buckets.map((bucket) => bucket.tokens?.[field])
    );
  }
  const cents = allocateFloats(
    part.chargedCents,
    buckets.map((bucket) => bucket.chargedCents)
  );
  /** @type {{ model: string, tokens: ReturnType<typeof emptyTokens>, chargedCents: number, at: string }[]} */
  const out = [];
  for (let i = 0; i < buckets.length; i++) {
    const tokens = emptyTokens();
    for (const field of TOKEN_FIELDS) tokens[field] = shares[field][i];
    if (tokenSum(tokens) === 0 && !(cents[i] > 0)) continue;
    out.push({ model: part.model, tokens, chargedCents: cents[i], at: buckets[i].at });
  }
  return out.length ? out : [{ ...part, at: buckets[buckets.length - 1].at }];
}

/**
 * One packed row per source per Pacific day. A thread's last event used
 * to carry every earlier call, so Monday's Opus showed up on the day
 * someone sent a follow-up.
 * @param {object} row
 * @returns {{ model: string, tokens: ReturnType<typeof emptyTokens>, chargedCents: number, at: string }[]}
 */
function chartParts(row) {
  const at = row.at || "";
  const parts = sourceParts(row);
  const calls = Array.isArray(row.calls) ? row.calls.filter((call) => call && call.model) : [];
  if (!calls.length) return parts.map((part) => ({ ...part, at }));
  return parts.flatMap((part) => {
    const mine = calls.filter((call) => sourceOf(call.model) === sourceOf(part.model));
    const buckets = callsByDay(mine.length ? mine : calls, at);
    if (buckets.length <= 1) return [{ ...part, at: buckets[0]?.at || at }];
    return splitPartAcrossDays(part, buckets);
  });
}

/**
 * Compact events for the browser. Field order is the client contract.
 * [time, person, repo, kind, model, thread, label, input, output, cacheRead, cacheWrite, cents]
 * Time is the billed call's own time. A later message in the thread does not move older spend.
 * @param {object[]} clumps
 */
export function packUsageEvents(clumps) {
  const dict = { person: [], repo: [], kind: [], model: [], thread: [], label: [] };
  /** @type {Record<string, Map<string, number>>} */
  const index = {
    person: new Map(),
    repo: new Map(),
    kind: new Map(),
    model: new Map(),
    thread: new Map(),
    label: new Map(),
  };
  const idOf = (key, value) => {
    const text = String(value || "");
    const map = index[key];
    let id = map.get(text);
    if (id == null) {
      id = dict[key].length;
      dict[key].push(text);
      map.set(text, id);
    }
    return id;
  };
  const events = clumps.flatMap((row) =>
    chartParts(row).map((part) => {
      const tokens = part.tokens;
      return [
        Date.parse(part.at || "") || 0,
        idOf("person", row.person || "Other"),
        idOf("repo", row.repo || "Other"),
        idOf("kind", visibleKind(row.kind) || "other"),
        idOf("model", part.model || "unknown"),
        idOf("thread", row.threadId || row.id || ""),
        idOf("label", agentTypeLabel(row)),
        tokens.input || 0,
        tokens.output || 0,
        tokens.cacheRead || 0,
        tokens.cacheWrite || 0,
        num(part.chargedCents),
        tokens.reasoning || 0,
      ];
    })
  );
  return { dict, events };
}

/**
 * @param {{ dict: Record<string, string[]>, events: number[][] }} packed
 */
export function unpackUsageEvents(packed) {
  const dict = packed.dict;
  return packed.events.map((event) => ({
    at: new Date(event[0] || 0).toISOString(),
    person: dict.person[event[1]] || "Other",
    repo: dict.repo[event[2]] || "Other",
    kind: dict.kind[event[3]] || "other",
    model: dict.model[event[4]] || "unknown",
    threadId: dict.thread[event[5]] || "",
    label: dict.label[event[6]] || "cursor desktop",
    tokens: {
      input: event[7] || 0,
      output: event[8] || 0,
      cacheRead: event[9] || 0,
      cacheWrite: event[10] || 0,
      reasoning: event[12] || 0,
    },
    chargedCents: event[11] || 0,
  }));
}

/** Oldest day a typed range can reach back to. */
export const USAGE_INDEX_MAX_DAYS = 400;

/**
 * Lower bound for the index. A typed range (`?from=`) can reach further back
 * than the billing period and 30 days, up to USAGE_INDEX_MAX_DAYS.
 * @param {number} defaultFrom
 * @param {unknown} requested
 * @param {number} now
 */
export function indexFromBound(defaultFrom, requested, now) {
  const asked = Date.parse(String(requested || ""));
  if (!Number.isFinite(asked)) return defaultFrom;
  const floor = now - USAGE_INDEX_MAX_DAYS * DAY_MS;
  return Math.min(defaultFrom, Math.max(asked, floor));
}

/**
 * One payload covers billing period, 7 days, and 30 days, for the Cursor plan only.
 * Grok Bot rows stay on file and are left out here.
 * The page filters it locally. `query.from` widens it for a typed range.
 * @param {number} [now]
 * @param {{ from?: string }} [query]
 */
export async function usageIndex(now = Date.now(), query = {}) {
  const { clumps, billedAt } = await loadBuiltClumps();
  const period = await resolveRange({ range: "period" }, now);
  const week = await resolveRange({ range: "7d" }, now);
  const month = await resolveRange({ range: "30d" }, now);
  const plan = await readPlan();
  // Just after a reset the plan reading is still for the old cycle, and its percents need that cycle's spend.
  const cycleStart = Date.parse(plan?.cycleStart || "");
  const defaultFrom = Math.min(Date.parse(period.from), Date.parse(month.from), Number.isFinite(cycleStart) ? cycleStart : Infinity);
  const from = indexFromBound(defaultFrom, query?.from, now);
  /** @type {object[]} */
  const ranged = [];
  for (const row of clumps) {
    if (isGrokBotModel(row.model) || !clumpInWindow(row, from, now)) continue;
    ranged.push(row);
  }
  const packed = packUsageEvents(ranged);
  // Calls from before this window stay on their own day, so they are not in this payload.
  packed.events = packed.events.filter((event) => {
    const t = event[0] || 0;
    return t >= from && t <= now;
  });
  /** @type {Record<string, string>} */
  let titles = {};
  try {
    const ids = [];
    for (const row of ranged) {
      if (row.threadId) ids.push(row.threadId);
    }
    titles = await chatTitlesForSessions(ids);
  } catch (err) {
    console.error("[usage] chat titles", err);
  }
  return {
    ok: true,
    bounds: {
      period: { from: period.from, to: period.to },
      "7d": { from: week.from, to: week.to },
      "30d": { from: month.from, to: month.to },
    },
    loadedFrom: new Date(from).toISOString(),
    plan,
    sync: await readSync(billedAt),
    dict: packed.dict,
    events: packed.events,
    titles,
  };
}

/**
 * When each collector last checked in, and the newest billing event on file.
 * @param {string} billedAt
 */
async function readSync(billedAt) {
  const meta = await readMeta();
  /** @type {Record<string, { at: string, billingAt?: string }>} */
  const collectors = {};
  const raw = meta.collectors && typeof meta.collectors === "object" ? meta.collectors : {};
  for (const [machine, seen] of Object.entries(raw)) {
    const at = isoOrEmpty(seen?.at);
    if (!at) continue;
    collectors[machine] = { at };
    const billingAt = isoOrEmpty(seen?.billingAt);
    if (billingAt) collectors[machine].billingAt = billingAt;
  }
  return { billedAt: billedAt || "", collectors };
}

/**
 * @param {object} query
 */
export async function usageReport(query) {
  const bounds = await resolveRange(query);
  const { clumps: built } = await loadBuiltClumps();
  const ranged = filterClumps(built, { from: bounds.from, to: bounds.to });
  const clumps = filterClumps(ranged, query);
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 40));
  const threadOnly = String(query.threadId || query.thread || "").trim() && String(query.group || "") !== "thread";
  if (threadOnly) {
    return {
      ok: true,
      ...bounds,
      total: clumps.length,
      prompts: clumps.slice(offset, offset + limit).map(publicClump),
    };
  }
  const summary = summarizeClumps(clumps);
  summary.byPerson = summarizeClumps(filterClumps(ranged, { ...query, person: "" })).byPerson;
  summary.byModel = summarizeClumps(filterClumps(ranged, { ...query, model: "" })).byModel;
  summary.byRepo = summarizeClumps(filterClumps(ranged, { ...query, repo: "" })).byRepo;
  summary.byKind = summarizeClumps(filterClumps(ranged, { ...query, kind: "" })).byKind;
  summary.facets = {
    person: facetNames(ranged, "person"),
    model: facetNames(ranged, "model"),
    repo: facetNames(ranged, "repo"),
    kind: [...new Set(facetNames(ranged, "kind").map((name) => visibleKind(name)))].sort((a, b) =>
      a.localeCompare(b)
    ),
  };
  summary.plan = await readPlan();
  const group = String(query.group || "");

  if (group === "thread") {
    /** @type {Map<string, object>} */
    const threads = new Map();
    for (const row of clumps) {
      const key = row.threadId || row.id;
      const prev = threads.get(key);
      if (!prev) {
        const thread = {
          threadId: key,
          person: row.person,
          repo: row.repo,
          kind: visibleKind(row.kind),
          model: row.model,
          at: row.at,
          count: 1,
          tokens: tokensFromUsage(row.tokens),
          chargedCents: num(row.chargedCents),
          label: "",
          labelAt: 0,
        };
        applyThreadLabel(thread, row);
        threads.set(key, thread);
        continue;
      }
      prev.count += 1;
      prev.tokens = addTokens(prev.tokens, tokensFromUsage(row.tokens));
      prev.chargedCents = num(prev.chargedCents) + num(row.chargedCents);
      if (Date.parse(row.at) > Date.parse(prev.at)) {
        prev.at = row.at;
        prev.model = row.model || prev.model;
        prev.kind = visibleKind(row.kind) || prev.kind;
        prev.person = row.person || prev.person;
      }
      applyThreadLabel(prev, row);
    }
    const list = [...threads.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return {
      ok: true,
      ...bounds,
      summary,
      total: list.length,
      threads: list.slice(offset, offset + limit).map(publicThread),
    };
  }

  const page = clumps.slice(offset, offset + limit).map(publicClump);
  return {
    ok: true,
    ...bounds,
    summary,
    total: clumps.length,
    prompts: page,
  };
}

/**
 * @param {object} row
 */
/**
 * @param {object[]} rows
 * @param {string} key
 */
function facetNames(rows, key) {
  return [...new Set(rows.map((row) => String(row[key] || "").trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b)
  );
}

function publicClump(row) {
  const prompt = String(row.prompt || "");
  return {
    id: row.id,
    at: row.at,
    person: row.person,
    repo: row.repo,
    kind: visibleKind(row.kind),
    model: row.model,
    modelConfig: row.modelConfig,
    threadId: row.threadId,
    prompt: prompt.slice(0, PROMPT_API_MAX),
    promptTruncated: prompt.length > PROMPT_API_MAX,
    tokens: publicTokens(row.tokens),
    chargedCents: num(row.chargedCents),
    calls: Array.isArray(row.calls) ? row.calls : [],
  };
}

/**
 * @param {object} row
 */
function publicTokens(tokens) {
  const t = tokensFromUsage(tokens);
  if (tokens && tokens.cacheRead == null) t.cacheRead = null;
  if (tokens && tokens.cacheWrite == null) t.cacheWrite = null;
  return t;
}

function publicThread(row) {
  return {
    threadId: row.threadId,
    person: row.person,
    repo: row.repo,
    kind: visibleKind(row.kind),
    label: row.label || agentTypeLabel(row),
    model: row.model,
    at: row.at,
    count: row.count,
    tokens: publicTokens(row.tokens),
    chargedCents: num(row.chargedCents),
  };
}
