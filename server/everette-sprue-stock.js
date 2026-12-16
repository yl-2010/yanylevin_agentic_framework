/**
 * Example Neighbor's Sprue Brothers PHX1556 stock line on his first Teams @agent each Pacific day.
 * JYPE Teams 2026-12-15.
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cancelFutureAgent } from "./future-agents.js";
import { jypeRootAbs } from "./jype.js";
import { FUTURE_AGENTS_DIR } from "./onedrive-projects.js";

const JYPE_TEAMS_CHAT_ID =
  "19:5b03f2304dff426d95ebda79495d479a@thread.v2";

export const EVERETTE_SPRUE_PRODUCT_URL =
  "https://spruebrothers.com/phx1556-1-400-phoenix-model-hainan-airlines-boeing-787-9-reg-b-1540-kung-fu-panda-3-pre-painted-pre-built/";

const STATE_NAME = ".everette-phx1556-stock-watch.json";
const STOP_ACK_LOCK_NAME = ".sprue-stop-teams-ack.lock";
const STOP_ACK_LOCK_MAX_MS = 120_000;

function statePath() {
  return join(jypeRootAbs(), STATE_NAME);
}

/**
 * @param {Date} [now]
 */
export function pacificDayKey(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * @param {object|null|undefined} guestCaller
 */
export function isExample NeighborGuestCaller(guestCaller) {
  if (!guestCaller || typeof guestCaller !== "object") return false;
  if (String(guestCaller.slug || "").trim() === "example-neighbor") return true;
  const emails = [
    String(guestCaller.email || "").trim().toLowerCase(),
    String(guestCaller.fromEmail || "").trim().toLowerCase(),
  ];
  return emails.some(
    (e) => e === "neighbor@example.com" || e === "edeng@school.example"
  );
}

function readState() {
  try {
    const raw = readFileSync(statePath(), "utf8");
    const data = JSON.parse(raw);
    if (data && typeof data === "object") return data;
  } catch {
    /* missing */
  }
  return { lastStockLineDay: "", disabled: false };
}

export function isExample NeighborSprueStockWatchDisabled() {
  return readState().disabled === true;
}

/** JYPE thread already has several agent stop lines; do not add another. */
export function sprueStopTeamsReplySuppressed(threadPreview) {
  const preview = String(threadPreview || "");
  if (!preview) return false;
  const agentRows = preview.split("\n").filter((line) => /^-\s.*\bAgent:/i.test(line));
  let stopLines = 0;
  for (const line of agentRows) {
    if (
      /phx1556|sprue|watch is off|morning ping|stock ping|for good/i.test(line)
    ) {
      stopLines += 1;
    }
  }
  return stopLines >= 2;
}

/**
 * @param {string} text Teams @agent message
 */
export function teamsTextRequestsStopSprueWatch(text) {
  const t = String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return false;
  if (/\bwtf\b/.test(t) && /\bstop\b/.test(t)) return true;
  if (
    /\b(stop|off|kill|cancel)\b/.test(t) &&
    /\b(ts|this|it|spam|watch|stock|ping|plane)\b/.test(t)
  ) {
    return true;
  }
  if (
    /\b(stop|off)\b/.test(t) &&
    /phx1556|sprue/.test(t)
  ) {
    return true;
  }
  return false;
}

/**
 * @param {object|null|undefined} guestCaller
 * @param {string} fromEmail School account when fromMe
 * @param {string} text
 */
export function mayStopExample NeighborSprueWatch(guestCaller, fromEmail, text) {
  if (!teamsTextRequestsStopSprueWatch(text)) return false;
  const yan =
    String(fromEmail || "").trim().toLowerCase() === "owner@school.example";
  if (yan) return true;
  return isExample NeighborGuestCaller(guestCaller);
}

/** Yan or Example Neighbor @agent stop in JYPE while the thread is about the Sprue watch. */
export function isSprueWatchStopTeamsMessage(origin) {
  if (!origin || typeof origin !== "object") return false;
  const text = String(origin.text || "").toLowerCase();
  if (!/\b(stop|wtf)\b/.test(text)) return false;
  const preview = String(origin.threadPreview || "").toLowerCase();
  return /phx1556|sprue brothers|stock (line|spam|ping|watch)|plane watch/.test(
    preview
  );
}

/** Idempotent off when a JYPE stop targets the Sprue / PHX1556 watch. */
export function maybeStopExample NeighborSprueWatchFromTeams(origin) {
  if (!isSprueWatchStopTeamsMessage(origin)) return false;
  disableExample NeighborSprueStockWatch("teams-stop");
  return true;
}

/**
 * Yan asked to stop in a PHX1556 thread; disable before parallel @agent runs inject stock again.
 * @param {string} preview
 */
export function maybeDisableExample NeighborSprueStockFromThreadPreview(preview) {
  const text = String(preview || "");
  if (!text.includes("PHX1556") && !/Sprue Brothers|sprue.*stock/i.test(text)) {
    return false;
  }
  if (!/\bYan:/.test(text)) return false;
  if (!/@agent/i.test(text)) return false;
  if (!/\bstop\b|wtf/i.test(text)) return false;
  disableExample NeighborSprueStockWatch("yan");
  return true;
}

/** Turn off daily PHX1556 stock pings (Example Neighbor or Yan asked to stop). */
export function disableExample NeighborSprueStockWatch(stoppedBy = "") {
  const state = readState();
  state.disabled = true;
  if (stoppedBy) state.stoppedBy = String(stoppedBy).trim().slice(0, 80);
  state.stoppedAt = new Date().toISOString();
  writeState(state);
}

/** One Teams stop ack per burst of parallel @agent runs. */
export function claimSprueStopTeamsAck(now = new Date()) {
  const path = join(jypeRootAbs(), STOP_ACK_LOCK_NAME);
  mkdirSync(dirname(path), { recursive: true });
  try {
    const st = statSync(path);
    if (now.getTime() - st.mtimeMs > STOP_ACK_LOCK_MAX_MS) {
      unlinkSync(path);
    }
  } catch {
    /* missing */
  }
  try {
    writeFileSync(path, now.toISOString(), { flag: "wx" });
    return true;
  } catch (err) {
    if (err && typeof err === "object" && err.code === "EEXIST") return false;
    throw err;
  }
}

function isSprueFutureAgentPrompt(prompt) {
  const t = String(prompt || "").toLowerCase();
  return t.includes("phx1556") || t.includes("sprue brothers");
}

/** Cancel every pending/running future agent tied to the Sprue stock watch. */
export async function cancelPendingExample NeighborSprueFutureAgents() {
  let names;
  try {
    names = readdirSync(FUTURE_AGENTS_DIR).filter((n) => n.endsWith(".json"));
  } catch {
    return { canceled: 0 };
  }
  let canceled = 0;
  for (const name of names) {
    let record;
    try {
      record = JSON.parse(await readFile(join(FUTURE_AGENTS_DIR, name), "utf8"));
    } catch {
      continue;
    }
    if (record?.status !== "pending" && record?.status !== "running") continue;
    if (!isSprueFutureAgentPrompt(record.prompt)) continue;
    try {
      await cancelFutureAgent(record.sessionId);
      canceled += 1;
    } catch {
      /* already finished */
    }
  }
  return { canceled };
}

export async function stopExample NeighborSprueStockWatch(stoppedBy = "") {
  disableExample NeighborSprueStockWatch(stoppedBy);
  return cancelPendingExample NeighborSprueFutureAgents();
}

/**
 * Stop-only JYPE @agent: one short ack, no full agent turn.
 * @param {object} message Teams row
 * @param {(opts: { chat: string, text: string }) => Promise<unknown>} sendTeams
 */
export async function tryAckSprueStopTeamsMention(message, sendTeams) {
  if (!teamsMessageStopsExample NeighborSprueWatch(message)) return false;
  const who = message.fromMe === true ? "yan" : "everette";
  await stopExample NeighborSprueStockWatch(who);
  const text = String(message.text || "").replace(/\s+/g, " ").trim();
  if (!/@agent/i.test(text) || !teamsTextRequestsStopSprueWatch(text)) {
    return false;
  }
  if (!claimSprueStopTeamsAck()) return true;
  if (typeof sendTeams === "function") {
    await sendTeams({
      chat: String(message.chatId || message.chat || "").trim(),
      text: "Off. PHX1556 watch and morning pings are canceled.",
    });
  }
  return true;
}

/**
 * @param {object|null|undefined} message Teams row (fromMe or guestCaller set).
 */
export function teamsMessageStopsExample NeighborSprueWatch(message) {
  if (!message || typeof message !== "object") return false;
  if (String(message.chatId || "").trim() !== JYPE_TEAMS_CHAT_ID) return false;
  const fromEmail =
    message.fromMe === true
      ? "owner@school.example"
      : String(message.fromEmail || "");
  return mayStopExample NeighborSprueWatch(
    message.guestCaller,
    fromEmail,
    message.text
  );
}

function writeState(data) {
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true });
  writeStateAtomic(path, data);
}

function writeStateAtomic(path, data) {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

/**
 * @param {Date} [now]
 */
export function shouldAttachExample NeighborSprueStockLine(guestCaller, now = new Date()) {
  if (!isExample NeighborGuestCaller(guestCaller)) return false;
  const state = readState();
  if (state.disabled === true) return false;
  const day = pacificDayKey(now);
  return String(state.lastStockLineDay || "") !== day;
}

/**
 * Mark today's stock line as attached (call when injecting the prompt).
 * @param {Date} [now]
 */
export function markExample NeighborSprueStockLineUsed(now = new Date()) {
  const state = readState();
  state.lastStockLineDay = pacificDayKey(now);
  state.productUrl = EVERETTE_SPRUE_PRODUCT_URL;
  writeState(state);
}

/**
 * @param {string} html
 */
export function parseSprueProductAttributes(html) {
  const text = String(html || "");
  const marker = '"product_attributes":';
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const brace = text.indexOf("{", start + marker.length);
  if (brace < 0) return null;
  let depth = 0;
  for (let i = brace; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(brace, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * @returns {Promise<{ ok: boolean, instock?: boolean, qty?: number|null, price?: string, sku?: string, error?: string }>}
 */
export async function fetchExample NeighborSprueStock() {
  try {
    const res = await fetch(EVERETTE_SPRUE_PRODUCT_URL, {
      headers: { "user-agent": "yanylevin-personal-agent/1" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const html = await res.text();
    const attrs = parseSprueProductAttributes(html);
    if (!attrs) return { ok: false, error: "no product_attributes" };
    const price =
      attrs?.price?.without_tax?.formatted ||
      (attrs?.price?.without_tax?.value != null
        ? `$${attrs.price.without_tax.value}`
        : "");
    const qtyRaw = attrs.available_to_sell ?? attrs.available_on_hand;
    const qty =
      qtyRaw === null || qtyRaw === undefined ? null : Number(qtyRaw);
    return {
      ok: true,
      instock: Boolean(attrs.instock),
      qty: Number.isFinite(qty) ? qty : null,
      price: String(price || "").trim(),
      sku: String(attrs.sku || "PHX1556").trim(),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Prompt block for the agent turn. Marks the day when attached.
 * @param {object|null|undefined} guestCaller
 * @param {{ deliverFinal?: boolean }} [opts]
 */
export function everetteSprueStockPromptBlock(guestCaller, opts = {}) {
  if (opts.deliverFinal === false) return "";
  if (!shouldAttachExample NeighborSprueStockLine(guestCaller)) return "";
  markExample NeighborSprueStockLineUsed();
  return [
    "Example Neighbor Sprue PHX1556 stock watch (he asked 2026-12-15 JYPE Teams): on his first Teams @agent each Pacific calendar day, fetch the product page and lead your Teams reply with one short line for Example Neighbor before his actual question: Phoenix PHX1556 Hainan 787-9 Kung Fu Panda 3, in stock or out, quantity if the site shows it, price.",
    `URL: ${EVERETTE_SPRUE_PRODUCT_URL}`,
    "Read instock, available_to_sell, and price from the page JSON (BCData product_attributes) or curl the HTML.",
    "If he or Yan asks to stop the watch, call disableExample NeighborSprueStockWatch and cancel any pending Sprue future agent.",
    "This turn counts as today's stock line.",
  ].join(" ");
}