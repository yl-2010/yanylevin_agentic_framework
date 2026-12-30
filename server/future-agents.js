/**
 * One-time and repeating future agents. A personal or JYPE agent schedules a
 * full run for later, on Sonnet 5.6 medium unless it names another model or
 * effort. The chat thread is written immediately.
 * The JSON file is what the timer and the dashboard rail read.
 *
 * CLI (no live chat session):
 *   node server/future-agents.js schedule --at <ISO> --prompt "..." --context "..." --workspace personal --email you@example.com --teams-chat <id> [--history shown|hidden] [--model haiku] [--effort low] [--repeat 5]
 *   node server/future-agents.js update --session <id> [--model haiku] [--effort low] [--repeat 5] [--history default|shown|hidden]
 *   node server/future-agents.js list
 *   node server/future-agents.js cancel --session <id>
 * The CLI talks to the running server on the local socket. If that
 * socket is down, the command fails.
 */

import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SWEEP_THREAD_MIN, sweepStats } from "./dir-stat-sweep.js";
import { isHomeUser } from "./home-data.js";
import { personFromEmail } from "./usage-log.js";
import {
  patchChatHistoryScheduled,
  patchChatHistoryVisibility,
  persistChatHistory,
  replaceFile,
  withScheduledTitlePrefix,
} from "./home-chat-history.js";
import { applyAgentSentFooter } from "./imessage-mention.js";
import { choiceFromLock, choiceLabel, choiceToLock, scheduleChoice } from "./chat-models.js";
import { canonicalizeEmail, isJypeAccessEmail } from "./identity.js";
import { LOCAL_SOCK } from "./local-ipc.js";
import { askersText } from "./message-sender.js";
import { normalizeJypeWorkspace } from "./jype.js";
import { nextRepeatAt, zonedLocalToUtc } from "./local-clock.js";
import { FUTURE_AGENTS_DIR, keepTestsOut } from "./onedrive-projects.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR_NAME = "future-agents";
const PROMPT_MAX = 4000;
const CONTEXT_MAX = 12000;
const PAST_SLACK_MS = 2 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_000_000;
const STATUSES = new Set(["pending", "running", "done", "failed", "canceled"]);

const QUIET_LINE_RE = /^\(?no (?:update|response|reply)\)?[.!?]?$/i;

/**
 * Check finished, send nothing.
 * (no update) and (no response) are the same signal.
 * A lone line is the normal case. A reply that ends on that line is the same
 * decision: the model wrote the comparison, then the token. Those sentences
 * used to go out on Teams because the check required the token to be alone.
 * News after the token still sends. A real update does not end on the token.
 * @param {unknown} text
 */
export function isQuietScheduledReply(text) {
  const lines = String(text || "")
    .replace(/\s*\/\/?\s*Sent by Yan's Personal Agent\s*$/i, "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  return QUIET_LINE_RE.test(lines[lines.length - 1]);
}

const QUIET_CHECK_LINE =
  "If the task says to stay quiet unless something changed, and nothing did, the whole reply is exactly (no update) or (no response). Do not send anything yourself either. The server does not post those lines, or any reply that ends with one, although it posts everything else you write. For a task that asks you to send a message, your final reply is posted.";

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function agentsDir(root) {
  const explicit = String(root || "").trim();
  if (explicit) return join(explicit, "data", DIR_NAME);
  return FUTURE_AGENTS_DIR;
}

export function futureAgentsDir(root) {
  return agentsDir(root);
}

function recordPath(sessionId, root) {
  return join(futureAgentsDir(root), `${sessionId}.json`);
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
const RUN_AT_WALL_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/i;

export function parseRunAt(raw) {
  const s = String(raw || "").trim();
  const wall = s.match(RUN_AT_WALL_RE);
  if (wall && !/^z$/i.test(wall[3] || "")) {
    return zonedLocalToUtc(wall[1], wall[2], "America/Los_Angeles").toISOString();
  }
  const ms = Date.parse(s);
  if (!s || !Number.isFinite(ms)) {
    throw httpError("runAt must be an ISO time with a timezone offset", 400);
  }
  return new Date(ms).toISOString();
}

/**
 * @param {string} iso
 * @param {number} [now]
 */
export function assertRunAtSchedulable(iso, now = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw httpError("runAt must be an ISO time with a timezone offset", 400);
  }
  if (ms < now - PAST_SLACK_MS) {
    throw httpError("runAt is in the past", 400);
  }
  return new Date(ms).toISOString();
}

const PACIFIC = "America/Los_Angeles";
const LABEL_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const LABEL_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const RAIL_WHEN = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/**
 * Pacific label for the user bubble. "Tue, Oct 13, 2026, 9:35 AM PT"
 * @param {string} iso
 */
export function formatPacificScheduleLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${LABEL_DATE.format(d)}, ${LABEL_TIME.format(d)} PT`;
}

/**
 * Short rail label. "Oct 13 · 9:35 AM"
 * @param {string} iso
 */
export function formatFutureAgentWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = RAIL_WHEN.formatToParts(d);
  const pick = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${pick("month")} ${pick("day")} · ${pick("hour")}:${pick("minute")} ${pick("dayPeriod")}`;
}

/**
 * @param {string} runAt
 * @param {string} prompt
 */
export function formatScheduledUserBubble(runAt, prompt) {
  const when = formatPacificScheduleLabel(runAt);
  const task = String(prompt || "").trim();
  return `Agent scheduled for ${when}:\n\n${task}`;
}

/**
 * @param {unknown} prompt
 */
export function scheduledChatTitle(prompt) {
  return withScheduledTitlePrefix(prompt);
}

/**
 * @param {object} record
 * @param {{ kickoff?: boolean }} [opts]
 */
export function formatScheduledSystemBlock(record, opts = {}) {
  const when = formatPacificScheduleLabel(record?.runAt) || "the scheduled time";
  const task = String(record?.prompt || "").trim() || "(none)";
  const context = String(record?.context || "").trim();
  const kickoff = opts.kickoff === true;
  /** @type {string[]} */
  const lines = [];
  if (kickoff) {
    lines.push(
      `You are a scheduled agent for this chat, set to run at ${when}. That time is now. Do the task below. The first user message repeats it.`
    );
  } else {
    const status = String(record?.status || "pending").trim() || "pending";
    lines.push(
      `You are a scheduled agent, set to run at ${when}. Status: ${status}.`,
      "Answer the new message. If the status is done, do not repeat the task unless that message asks. If it is pending, the run still happens at its time."
    );
  }
  lines.push("", "Task:", task, "", "Situation from the agent that scheduled you:", context || "None stored.");
  const origin = record?.origin && typeof record.origin === "object" ? record.origin : {};
  const kind = String(origin.kind || "").trim();
  const asked = cleanAskedBy(record?.askedBy);
  lines.push("", `Who asked for this, saved by the server: ${askersText(scheduledSender({ askedBy: asked, email: record?.email }))}.`);
  if (asked && !asked.owner && asked.email !== record.email) {
    const where =
      kind === "teams"
        ? "Teams"
        : kind === "imessage"
          ? "iMessage"
          : kind === "tiktok"
            ? "TikTok"
            : kind === "instagram"
              ? "Instagram"
              : "chat";
    if (asked.kind === "dm") {
      lines.push(
        "",
        `${asked.name} asked in a private ${where} DM. A real update goes there.`
      );
    } else if (asked.kind === "group") {
      const room = asked.chat || "that group";
      lines.push(
        "",
        `${asked.name} asked in the ${where} group ${room}. A real update goes in that group.`
      );
    } else {
      lines.push(
        "",
        `${asked.name} asked on ${where}. A real update goes in that same chat.`
      );
    }
  }
  const repeatMinutes = cleanRepeatMinutes(record?.repeatMinutes);
  if (repeatMinutes) {
    lines.push(
      "",
      `This check repeats every ${repeatMinutes} minutes. When you finish, the server schedules the next one for its planned time, however long this one takes. If this is the last update, call cancel_future_agent with session ${String(record?.sessionId || "").trim()} before you finish.`
    );
  }
  if (record?.keepHidden === true) {
    lines.push(
      "",
      `You are a hidden scheduled agent. Your thread is never in the web and app chat list or the phone's Live Activity, not even while you run. Leave that as it is unless the person asks. What you send still goes out as usual. If you schedule another future agent that carries on this task, hide it too: pass history hidden to schedule_future_agent, or --history hidden to future-agents.js. It is then told the same.${repeatMinutes ? " The runs that the server schedules for this repeat stay hidden by themselves." : ""}`
    );
  } else if (repeatMinutes && repeatMinutes < DAY_MINUTES) {
    lines.push(
      "",
      "This check repeats more than once a day, so its threads are never in the web and app chat list or the phone's Live Activity. What you send still goes out as usual."
    );
  } else if (record?.listHidden === true) {
    lines.push(
      "",
      "This thread is in the web and app chat list only during its run and for 10 minutes after. Leave the list as it is unless the person asks."
    );
  }
  if (kickoff) lines.push("", QUIET_CHECK_LINE);
  if (kind === "teams" && origin.chatId) {
    lines.push(
      "",
      kickoff
        ? `This run answers in Teams chat ${origin.chatId}. Send a real update there yourself, with the command above.`
        : `The scheduled run was tied to Teams chat ${origin.chatId}. A later message typed in the app stays in the app unless this message asks you to post there.`
    );
  } else if (kind === "imessage" && (origin.to || origin.chatGuid)) {
    const target = origin.chatGuid || origin.to;
    lines.push(
      "",
      kickoff
        ? `This run answers in the iMessage chat ${target}. Send a real update there yourself, with the command above.`
        : `The scheduled run was tied to iMessage chat ${target}. A later message typed in the app stays in the app unless this message asks you to text that chat.`
    );
  } else if (kind === "tiktok" && (origin.chatId || origin.to)) {
    const chatId = origin.chatId || origin.to;
    const sourceId = origin.key || origin.sourceId || "";
    const target = sourceId ? `${chatId} source ${sourceId}` : chatId;
    lines.push(
      "",
      kickoff
        ? `This run answers in the TikTok chat ${target}. The server sends a real update there. Do not send that text yourself.`
        : `The scheduled run was tied to TikTok chat ${target}. A later message typed in the app stays in the app unless this message asks you to send there.`
    );
  } else if (kind === "instagram" && (origin.threadId || origin.thread || origin.chatId || origin.to)) {
    const thread = origin.to || origin.key || origin.threadId || origin.thread || origin.chatId;
    lines.push(
      "",
      kickoff
        ? `This run answers in the Instagram chat ${thread}. The server sends a real update there. Do not send that text yourself.`
        : `The scheduled run was tied to Instagram chat ${thread}. A later message typed in the app stays in the app unless this message asks you to send there.`
    );
  } else if (kickoff) {
    lines.push(
      "",
      "This run stays in the app and website chat. Do not text or post to Teams unless the task says to."
    );
  }
  return lines.join("\n");
}

/**
 * Jobs the boot pass should fire now. Pending and already due, plus any
 * run left in `running` when the process died.
 * @param {object[]} records
 * @param {number|Date} [now]
 */
export function selectDueFutureAgents(records, now = Date.now()) {
  const t = now instanceof Date ? now.getTime() : Number(now);
  return (Array.isArray(records) ? records : []).filter((row) => {
    if (!row || typeof row !== "object") return false;
    if (row.status === "running") return true;
    if (row.status !== "pending") return false;
    const at = Date.parse(String(row.runAt || ""));
    return Number.isFinite(at) && at <= t;
  });
}

/**
 * How long to sleep before this job fires. A `running` record fires now.
 * A wait longer than setTimeout allows is split and rearmed.
 * @param {object} record
 * @param {number} [now]
 */
export function futureAgentWait(record, now = Date.now()) {
  if (record?.status === "running") return { wait: 0, rearm: false };
  const at = Date.parse(String(record?.runAt || ""));
  const delay = Number.isFinite(at) ? Math.max(0, at - now) : 0;
  if (delay > MAX_TIMEOUT_MS) return { wait: MAX_TIMEOUT_MS, rearm: true };
  return { wait: delay, rearm: false };
}

/**
 * 5 minutes through one week. Anything else means no repeat.
 * @param {unknown} value
 */
export function cleanRepeatMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.round(n);
  if (rounded < 5 || rounded > 7 * 24 * 60) return 0;
  return rounded;
}

/**
 * Who asked, and whether that room was a DM. Empty when this was Yan.
 * @param {unknown} raw
 */
/**
 * The stored model of a scheduled agent. "haiku:low" is a model and an effort.
 * "opus" and "sonnet" are older records at that model's usual effort. A stored
 * Composer lock becomes Sonnet. grok and grok-fast become Opus. Empty means no
 * pin. An unknown one is kept as it is, so the run fails and names it.
 * @param {unknown} value
 * @returns {string}
 */
export function cleanModelLock(value) {
  const s = String(value || "").trim();
  if (s === "grok" || s === "grok-fast") return "opus";
  if (s === "composer") return "sonnet";
  return s.slice(0, 80);
}

/**
 * The model and effort a record runs on. Throws on a stored one that is unknown.
 * @param {object|null|undefined} record
 */
export function futureAgentChoice(record) {
  const lock = cleanModelLock(record?.modelLock);
  const choice = choiceFromLock(lock) || scheduleChoice({ model: lock || "sonnet" });
  return /** @type {import("./chat-models.js").ModelChoice} */ (choice);
}

/**
 * The lock for a new record. A named model or effort wins over a copied lock.
 * @param {{ model?: unknown, effort?: unknown, modelLock?: unknown }|null|undefined} input
 */
function lockFromInput(input) {
  const choice = scheduleChoice(input);
  return choice ? choiceToLock(choice) : cleanModelLock(input?.modelLock);
}

/** @param {object} record */
function futureAgentModelLabel(record) {
  try {
    return choiceLabel(futureAgentChoice(record));
  } catch {
    return `unknown: ${record.modelLock}`;
  }
}

/**
 * shown or hidden in the web and app chat list. An explicit value wins.
 * Omitted takes the default.
 * @param {unknown} history
 * @param {boolean} [hiddenByDefault]
 * @returns {'shown'|'hidden'}
 */
export function resolveScheduleHistory(history, hiddenByDefault = false) {
  const raw = String(history ?? "").trim().toLowerCase();
  if (raw === "hidden" || raw === "shown") return raw;
  return hiddenByDefault === true ? "hidden" : "shown";
}

/**
 * Job flag. `history` wins when it is shown or hidden, then the boolean.
 * With neither, a personal chat is hidden and a JYPE chat is listed.
 * @param {object|null|undefined} input
 */
export function scheduleListHidden(input) {
  const raw = String(input?.history ?? "").trim().toLowerCase();
  if (raw === "hidden") return true;
  if (raw === "shown") return false;
  if (typeof input?.listHidden === "boolean") return input.listHidden;
  return normalizeJypeWorkspace(input?.workspace) !== "jype";
}

/**
 * Out of the chat list for good, also during its runs. An agent asks for it
 * with `history` hidden. A JYPE chat has no other reason to be hidden.
 * @param {object|null|undefined} input a record, or what one is made from
 */
export function scheduleKeepHidden(input) {
  const raw = String(input?.history ?? "").trim().toLowerCase();
  if (raw === "hidden") return true;
  if (raw === "shown") return false;
  if (input?.keepHidden === true) return true;
  return input?.listHidden === true && normalizeJypeWorkspace(input?.workspace) === "jype";
}

/** Who asked for it, as the server saw it. owner: Yan. email: the account of someone who was signed in. alongside: others who wrote to that work. */
export function cleanAskedBy(raw) {
  const src = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : null;
  if (!src) return null;
  const name = String(src.name || "").trim().slice(0, 80);
  if (!name) return null;
  const kind = String(src.kind || "").trim();
  const alongside = (Array.isArray(src.alongside) ? src.alongside : []).map((one) => cleanAskedBy({ ...one, alongside: null })).filter(Boolean);
  return {
    name,
    ...(src.owner === true ? { owner: true } : {}),
    ...(src.email ? { email: canonicalizeEmail(String(src.email).trim().slice(0, 200)) } : {}),
    kind: kind === "dm" || kind === "group" ? kind : "",
    chat: String(src.chat || "").trim().slice(0, 120),
    ...(src.slug ? { slug: String(src.slug).trim().slice(0, 80) } : {}),
    ...(src.familyAccess === true ? { familyAccess: true } : {}),
    ...(src.account ? { account: String(src.account).trim().slice(0, 200) } : {}),
    ...(src.place ? { place: String(src.place).trim().slice(0, 160) } : {}),
    ...(alongside.length ? { alongside } : {}),
    ...(src.shared === true ? { shared: true } : {}),
  };
}

/** An older record has no account. The chat it came from had checked it. */
function withAccount(asked, createdAt) {
  if (!asked?.slug || asked.account || !(Date.parse(String(createdAt)) < Date.parse("2026-12-29T14:00:00Z"))) return asked;
  return { ...asked, account: asked.slug };
}

function cleanOrigin(raw) {
  const origin = raw && typeof raw === "object" ? raw : {};
  const kind = String(origin.kind || "").trim().toLowerCase();
  if (kind === "teams") {
    const chatId = String(origin.chatId || origin.to || "").trim();
    if (!chatId) return { kind: "" };
    return {
      kind: "teams",
      chatId: chatId.slice(0, 200),
      chat: String(origin.chat || "").trim().slice(0, 200),
      to: String(origin.to || chatId).trim().slice(0, 200),
      text: String(origin.text || "").trim().slice(0, 500),
    };
  }
  if (kind === "imessage") {
    const to = String(origin.to || "").trim().slice(0, 200);
    const chatGuid = String(origin.chatGuid || "").trim().slice(0, 200);
    if (!to && !chatGuid) return { kind: "" };
    return {
      kind: "imessage",
      to,
      chatGuid,
      chat: String(origin.chat || "").trim().slice(0, 200),
      text: String(origin.text || "").trim().slice(0, 500),
    };
  }
  if (kind === "tiktok") {
    const chatId = String(origin.chatId || origin.to || "").trim().slice(0, 200);
    if (!chatId) return { kind: "" };
    const group = origin.group === "1" || origin.group === true ? "1" : origin.group === "0" ? "0" : "";
    return {
      kind: "tiktok",
      chatId,
      to: String(origin.to || chatId).trim().slice(0, 200),
      chat: String(origin.chat || "").trim().slice(0, 200),
      key: String(origin.key || origin.sourceId || "").trim().slice(0, 200),
      ...(group ? { group } : {}),
      text: String(origin.text || "").trim().slice(0, 500),
    };
  }
  if (kind === "instagram") {
    const threadId = String(origin.to || origin.key || origin.threadId || origin.thread || origin.chatId || "")
      .trim()
      .slice(0, 200);
    if (!threadId) return { kind: "" };
    const group = origin.group === "1" || origin.group === true ? "1" : origin.group === "0" ? "0" : "";
    return {
      kind: "instagram",
      threadId,
      key: String(origin.key || threadId).trim().slice(0, 200),
      chatId: String(origin.chatId || threadId).trim().slice(0, 200),
      to: String(origin.to || threadId).trim().slice(0, 200),
      chat: String(origin.chat || "").trim().slice(0, 200),
      ...(group ? { group } : {}),
      text: String(origin.text || "").trim().slice(0, 500),
    };
  }
  return { kind: "" };
}

/**
 * Post one scheduled reply into the TikTok chat that asked.
 * chatId is the conversation. key is the source id.
 * @param {object|null|undefined} origin
 * @param {string} text
 * @param {{ starting?: boolean }} [opts] starting: an update, not the answer
 */
export async function deliverScheduledTikTok(origin, text, opts = {}) {
  if (isQuietScheduledReply(text)) return { ok: true, skipped: "quiet" };
  const chatId = String(origin?.chatId || origin?.to || "").trim();
  const sourceId = String(origin?.key || origin?.sourceId || "").trim();
  if (!chatId || !sourceId) return { ok: false, skipped: "no-target" };
  const body = String(text || "").trim();
  if (!body) return { ok: false, skipped: "empty" };
  const { sendTikTok } = await import("./tiktok-send.js");
  return sendTikTok({
    chatId,
    sourceId,
    text: applyAgentSentFooter(body, { platform: "tiktok" }),
    group: origin?.group === "1" || origin?.group === true,
    starting: opts.starting === true,
  });
}

/**
 * Post one scheduled reply into the Instagram thread that asked.
 * @param {object|null|undefined} origin
 * @param {string} text
 * @param {{ starting?: boolean }} [opts] starting: an update, not the answer
 */
export async function deliverScheduledInstagram(origin, text, opts = {}) {
  if (isQuietScheduledReply(text)) return { ok: true, skipped: "quiet" };
  const threadId = String(
    origin?.to || origin?.key || origin?.threadId || origin?.thread || origin?.chatId || ""
  ).trim();
  if (!threadId) return { ok: false, skipped: "no-target" };
  const body = String(text || "").trim();
  if (!body) return { ok: false, skipped: "empty" };
  const { sendInstagram } = await import("./instagram-send.js");
  return sendInstagram({
    threadId,
    text: applyAgentSentFooter(body, { platform: "instagram" }),
    starting: opts.starting === true,
  });
}

function normalizeWorkspace(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "jype") return "jype";
  if (!s || s === "personal") return "";
  throw httpError("workspace must be personal or jype", 400);
}

/**
 * @param {object} raw
 */
export function normalizeFutureAgentRecord(raw) {
  const sessionId = String(raw?.sessionId || "").trim();
  const status = String(raw?.status || "").trim();
  if (!sessionId || !STATUSES.has(status)) return null;
  const runAt = parseRunAt(raw?.runAt);
  const workspace = normalizeJypeWorkspace(raw?.workspace);
  const email = canonicalizeEmail(raw?.email);
  if (!email) return null;
  const repeatMinutes = cleanRepeatMinutes(raw?.repeatMinutes);
  return {
    sessionId,
    runAt,
    status,
    workspace,
    email,
    person: String(raw?.person || "").trim() || personFromEmail(email),
    prompt: String(raw?.prompt || "").trim(),
    context: String(raw?.context || "").trim(),
    origin: cleanOrigin(raw?.origin),
    title: String(raw?.title || "").trim(),
    createdAt: String(raw?.createdAt || "").trim(),
    ephemeral: raw?.ephemeral === true,
    listHidden: raw?.listHidden === true,
    keepHidden: scheduleKeepHidden({ ...raw, history: "" }),
    repeatMinutes,
    repeatFrom: repeatStart(repeatMinutes, raw?.repeatFrom, runAt),
    askedBy: withAccount(cleanAskedBy(raw?.askedBy), raw?.createdAt),
    modelLock: cleanModelLock(raw?.modelLock),
  };
}

/** The planned time a repeat counts from. "" for an agent that runs once. */
function repeatStart(repeatMinutes, from, runAt) {
  if (!repeatMinutes) return "";
  const at = Date.parse(String(from || ""));
  return Number.isFinite(at) ? new Date(at).toISOString() : runAt;
}

async function writeRecord(record, root) {
  const dir = futureAgentsDir(root);
  keepTestsOut(dir);
  await mkdir(dir, { recursive: true });
  // Swapped in whole. A plain write on a full disk leaves an empty record.
  await replaceFile(recordPath(record.sessionId, root), `${JSON.stringify(record, null, 2)}\n`);
}

/** Last queued change per record file. */
/** @type {Map<string, Promise<void>>} */
const recordQueues = new Map();

/**
 * Run `fn` after earlier changes to the same record in this process. Each one
 * reads the file and writes it back, so two at once could undo a cancel.
 * @template T
 * @param {string} sessionId
 * @param {string|undefined} root
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withRecord(sessionId, root, fn) {
  const path = recordPath(String(sessionId || "").trim(), root);
  const run = (recordQueues.get(path) || Promise.resolve()).then(fn);
  const settled = run.then(
    () => {},
    () => {}
  );
  recordQueues.set(path, settled);
  settled.then(() => {
    if (recordQueues.get(path) === settled) recordQueues.delete(path);
  });
  return run;
}

/** Saves the status in the record, then in the chat header. */
async function writeStatus(record, status, root) {
  record.status = status;
  await writeRecord(record, root);
  await patchChatHistoryScheduled({
    email: record.email,
    sessionId: record.sessionId,
    workspace: record.workspace,
    status,
    root,
  });
  return record;
}

/**
 * The record is there, but its text did not come back whole. `retry` tells
 * the scheduler to ask again.
 */
function unreadableRecord(sessionId, reason, cause) {
  const err = new Error(`scheduled agent ${sessionId} could not be read (${reason})`, { cause });
  return Object.assign(err, { status: 503, code: reason, retry: true });
}

/**
 * Null means the file is gone. A read that fails, or a file that does not hold
 * a whole record, throws. A caller must not take that for a deleted agent.
 * @param {string} sessionId
 * @param {{ root?: string }} [opts]
 */
export async function readFutureAgent(sessionId, opts = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid) return null;
  let text = "";
  try {
    text = await readFile(recordPath(sid, opts.root), "utf8");
  } catch (err) {
    const code = String(/** @type {{ code?: string }} */ (err)?.code || "read failed");
    if (code === "ENOENT") return null;
    throw unreadableRecord(sid, code, err);
  }
  let record = null;
  try {
    record = normalizeFutureAgentRecord(JSON.parse(text));
  } catch {
    // Half written or half synced. The parser's message quotes the file.
  }
  if (!record) throw unreadableRecord(sid, "not a whole record");
  return record;
}

/** Parsed records by file path. A changed file has a new stamp and is read again. */
/** @type {Map<string, { stamp: string, row: object }>} */
const listedRecords = new Map();

/**
 * One unreadable file is left out, and `onUnreadable` hears about it.
 * @param {{ root?: string, onUnreadable?: (sessionId: string, err: unknown) => void }} [opts]
 */
export async function listFutureAgentRecords(opts = {}) {
  // Callers may write on what they get.
  return (await sharedFutureAgentRecords(opts)).map((row) => structuredClone(row));
}

/**
 * The same list without the copies, for a caller that only looks.
 * @param {{ root?: string, onUnreadable?: (sessionId: string, err: unknown) => void }} [opts]
 * @returns {Promise<object[]>}
 */
export async function sharedFutureAgentRecords(opts = {}) {
  const dir = futureAgentsDir(opts.root);
  let names = [];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") return [];
    throw err;
  }
  /** @type {object[]} */
  const rows = [];
  const files = names.filter((name) => name.endsWith(".json"));
  /** @type {Float64Array|null} */
  let stats = null;
  if (files.length >= SWEEP_THREAD_MIN) {
    stats = await sweepStats(dir, files).catch(() => null);
  }
  const present = new Set();
  for (const [i, name] of files.entries()) {
    const path = join(dir, name);
    const stamp = stats && !Number.isNaN(stats[i * 2]) ? `${stats[i * 2]}:${stats[i * 2 + 1]}` : "";
    present.add(path);
    const hit = stamp ? listedRecords.get(path) : null;
    // The sweep came first, so a write after it shows up as a new stamp next time.
    let row = hit && hit.stamp === stamp ? hit.row : null;
    if (!row) {
      const sid = name.slice(0, -5);
      try {
        row = await readFutureAgent(sid, opts);
      } catch (err) {
        opts.onUnreadable?.(sid, err);
      }
    }
    if (!row) continue;
    if (stamp && hit?.row !== row) listedRecords.set(path, { stamp, row });
    rows.push(row);
  }
  if (stats) {
    for (const path of listedRecords.keys()) {
      if (dirname(path) === dir && !present.has(path)) listedRecords.delete(path);
    }
  }
  return rows;
}

const DAY_MINUTES = 24 * 60;
/** Runs further apart than this can be a daily job whose clock time moved. */
const CHAIN_GAP_MS = 20 * 60 * 60 * 1000;
/** A run that schedules the next one does it while it works. */
const CHAIN_MADE_MS = 30 * 60 * 1000;
/** Two can be one task that was put off once. */
const CHAIN_RUNS = 3;

/** The same task in the same chat, as one string per record. @type {WeakMap<object, string>} */
const taskKeys = new WeakMap();

/** @param {object} record */
function taskKey(record) {
  let key = taskKeys.get(record);
  if (key == null) {
    const { workspace, email, prompt, origin } = record;
    key = JSON.stringify([workspace, email, prompt, origin?.kind, origin?.chatId || origin?.threadId || origin?.to]);
    taskKeys.set(record, key);
  }
  return key;
}

/** @param {object} record */
const repeatsOften = (record) => record.repeatMinutes > 0 && record.repeatMinutes < DAY_MINUTES;

/**
 * The runs of every check that repeats more than once a day. No chat list has
 * them, see chatIsListed. A record says so with its repeatMinutes. A one-time
 * run counts when it is a link in a chain of the same task in the same chat:
 * each run was scheduled while the one before it worked, less than a day apart.
 * The chain needs three runs, or one with a repeat like that.
 * @param {object[]} records
 * @returns {Set<string>} session ids
 */
export function frequentCheckRuns(records) {
  const ids = new Set();
  /** @type {Map<string, object[]>} */
  const tasks = new Map();
  for (const record of records) {
    if (repeatsOften(record)) ids.add(record.sessionId);
    // A daily or slower repeat is never part of a chain.
    else if (record.repeatMinutes) continue;
    const key = taskKey(record);
    const runs = tasks.get(key);
    if (runs) runs.push(record);
    else tasks.set(key, [record]);
  }
  for (const runs of tasks.values()) {
    if (runs.length < 2 || runs.every(repeatsOften)) continue;
    const rows = runs
      .map((record) => ({ record, at: Date.parse(record.runAt), made: Date.parse(record.createdAt) }))
      .sort((a, b) => a.at - b.at);
    /** @type {Map<object, object[]>} the chain that each run is in */
    const chains = new Map();
    for (const [i, row] of rows.entries()) {
      let before = i - 1;
      while (before >= 0 && !(rows[before].at <= row.made && rows[before].at < row.at)) before -= 1;
      const prev = rows[before];
      const linked = prev && row.made - prev.at <= CHAIN_MADE_MS && row.at - prev.at <= CHAIN_GAP_MS;
      const chain = linked ? chains.get(prev) : [];
      chain.push(row.record);
      chains.set(row, chain);
    }
    for (const chain of new Set(chains.values())) {
      if (chain.length < CHAIN_RUNS && !(chain.length > 1 && chain.some(repeatsOften))) continue;
      for (const record of chain) ids.add(record.sessionId);
    }
  }
  return ids;
}

/** The last good answer of each folder. @type {Map<string, Set<string>>} */
const lastFrequent = new Map();

/**
 * frequentCheckRuns for the saved records. When the folder cannot be read, the
 * last answer stands, so a list never fails or fills up because of it.
 * @param {{ root?: string }} [opts]
 * @returns {Promise<Set<string>>}
 */
export async function frequentCheckIds(opts = {}) {
  const dir = futureAgentsDir(opts.root);
  try {
    lastFrequent.set(dir, frequentCheckRuns(await sharedFutureAgentRecords(opts)));
  } catch (err) {
    console.error("[future-agents] frequent checks", err instanceof Error ? err.message : err);
  }
  return lastFrequent.get(dir) || new Set();
}

/**
 * Pending and running, soonest first.
 * @param {{ root?: string, workspace?: string, email?: string }} [opts]
 */
export async function listUpcomingFutureAgents(opts = {}) {
  const workspace =
    opts.workspace == null ? null : normalizeJypeWorkspace(opts.workspace);
  const email = opts.email ? canonicalizeEmail(opts.email) : "";
  const rows = await listFutureAgentRecords(opts);
  return rows
    .filter((row) => row.status === "pending" || row.status === "running")
    .filter((row) => (workspace == null ? true : row.workspace === workspace))
    .filter((row) => {
      if (!email || workspace === "jype") return true;
      if (workspace == null) return true;
      return row.email === email;
    })
    .sort((a, b) => Date.parse(a.runAt) - Date.parse(b.runAt) || a.sessionId.localeCompare(b.sessionId));
}

/**
 * @param {object} record
 */
export function publicFutureAgentEntry(record) {
  const jype = record.workspace === "jype";
  const prompt = String(record.prompt || "").trim();
  return {
    sessionId: record.sessionId,
    runAt: record.runAt,
    when: formatFutureAgentWhen(record.runAt),
    status: record.status,
    model: futureAgentModelLabel(record),
    repeatMinutes: record.repeatMinutes,
    hidden: record.keepHidden,
    workspace: jype ? "jype" : "personal",
    workspaceLabel: jype ? "JYPE" : "Personal",
    prompt: prompt.length > 180 ? `${prompt.slice(0, 177).trim()}...` : prompt,
    title: record.title,
    href: `${jype ? "/jype/" : "/home/"}?chat=${encodeURIComponent(record.sessionId)}`,
  };
}

/** Who the task is for. An agent wrote the text of it. */
function scheduledSender({ askedBy, email }) {
  const owner = email === "you@example.com";
  return { ...(askedBy || { name: owner ? "Yan" : email, owner, email }), via: "schedule", agent: true };
}

/**
 * @param {{
 *   runAt: string,
 *   prompt: string,
 *   context?: string,
 *   workspace?: string,
 *   email: string,
 *   person?: string,
 *   origin?: object,
 *   listHidden?: boolean,
 *   keepHidden?: boolean,
 *   history?: string,
 *   root?: string,
 *   now?: number,
 *   sessionId?: string,
 *   model?: string,
 *   effort?: string,
 *   modelLock?: string,
 *   repeatFrom?: string,
 * }} input
 * modelLock is a stored lock, and repeatFrom the time a repeat counts from. A
 * repeat hands both to its next run.
 */
export async function scheduleFutureAgent(input) {
  const email = canonicalizeEmail(input?.email);
  const workspace = normalizeWorkspace(input?.workspace);
  if (!email) throw httpError("email required", 400);
  if (workspace === "jype") {
    if (!isJypeAccessEmail(email)) throw httpError("forbidden", 403);
  } else if (!isHomeUser(email)) {
    throw httpError("forbidden", 403);
  }
  const prompt = String(input?.prompt || "").trim();
  if (!prompt) throw httpError("prompt required", 400);
  if (prompt.length > PROMPT_MAX) throw httpError("prompt is too long", 400);
  const context = String(input?.context || "").trim();
  if (context.length > CONTEXT_MAX) throw httpError("context is too long", 400);
  const runAt = assertRunAtSchedulable(parseRunAt(input?.runAt), input?.now ?? Date.now());
  const modelLock = lockFromInput(input);
  const sessionId = String(input?.sessionId || "").trim() || randomUUID();
  const title = scheduledChatTitle(prompt);
  const createdAt = new Date().toISOString();
  const keepHidden = scheduleKeepHidden(input);
  const listHidden = keepHidden || scheduleListHidden(input);
  const repeatMinutes = cleanRepeatMinutes(input?.repeatMinutes);
  const record = {
    sessionId,
    runAt,
    status: "pending",
    workspace,
    email,
    person: String(input?.person || "").trim() || personFromEmail(email),
    prompt,
    context,
    origin: cleanOrigin(input?.origin),
    title,
    createdAt,
    listHidden,
    keepHidden,
    repeatMinutes,
    repeatFrom: repeatStart(repeatMinutes, input?.repeatFrom, runAt),
    askedBy: cleanAskedBy(input?.askedBy),
    modelLock,
  };
  const bubble = formatScheduledUserBubble(runAt, prompt);
  await persistChatHistory({
    email,
    sessionId,
    workspace,
    root: input?.root,
    title,
    person: record.person,
    visibility: listHidden ? "hidden" : "showing",
    keepHidden,
    scheduled: true,
    scheduledRunAt: runAt,
    scheduledStatus: "pending",
    messages: [{ role: "user", content: bubble, at: createdAt, from: scheduledSender(record) }],
  });
  await writeRecord(record, input?.root);
  // The agent is saved by now. A failed list must not report it as not
  // scheduled, or the caller schedules a second one.
  const upcoming = await listUpcomingFutureAgents({
    root: input?.root,
    workspace,
    email,
  }).catch(() => []);
  const pending = upcoming.filter((row) => row.sessionId !== sessionId);
  return {
    ok: true,
    sessionId,
    runAt,
    runAtLocal: formatPacificScheduleLabel(runAt),
    history: workspace === "jype" ? "jype" : "personal",
    title,
    model: futureAgentModelLabel(record),
    hidden: keepHidden,
    pending: pending.map((row) => ({
      sessionId: row.sessionId,
      runAtLocal: formatPacificScheduleLabel(row.runAt),
      prompt: row.prompt,
      model: futureAgentModelLabel(row),
      repeatMinutes: row.repeatMinutes,
      hidden: row.keepHidden,
    })),
    record,
  };
}

/**
 * The run of the same repeat after this one, whatever became of it. When there
 * is one, this run is over.
 * @param {object} record
 * @param {{ root?: string }} [opts]
 */
export async function laterRepeatRun(record, opts = {}) {
  if (!record?.repeatMinutes) return null;
  const series = ({ workspace, email, prompt, repeatFrom, origin }) =>
    JSON.stringify([workspace, email, prompt, repeatFrom, origin?.kind, origin?.chatId || origin?.threadId || origin?.to]);
  const key = series(record);
  const at = Date.parse(record.runAt);
  return (await sharedFutureAgentRecords(opts)).find((row) => Date.parse(row.runAt) > at && row.repeatMinutes && series(row) === key) || null;
}

/**
 * What to schedule after a good run of a repeat, for scheduleFutureAgent. Null
 * when the repeat ends here, or its next run is there already.
 * @param {object} record the run that ended
 * @param {{ root?: string, now?: number }} [opts]
 */
export async function nextRepeatRun(record, opts = {}) {
  if (!record?.email) return null;
  // The file wins. update_future_agent may have changed it during the run.
  const disk = await readFutureAgent(record.sessionId, opts).catch(() => null);
  const last = disk || record;
  const repeatMinutes = cleanRepeatMinutes(last.repeatMinutes);
  const prompt = String(last.prompt || record.prompt || "").trim();
  if (!repeatMinutes || !prompt) return null;
  // A list that cannot be read must not end the repeat.
  if (await laterRepeatRun(last, opts).catch(() => null)) return null;
  return {
    sessionId: randomUUID(),
    runAt: nextRepeatAt({ ...last, repeatMinutes }, opts.now),
    prompt,
    context: String(last.context || ""),
    modelLock: cleanModelLock(disk?.modelLock || record.modelLock),
    workspace: record.workspace,
    email: record.email,
    person: record.person,
    origin: record.origin,
    listHidden: last.listHidden,
    keepHidden: last.keepHidden,
    repeatMinutes,
    repeatFrom: last.repeatFrom || last.runAt,
    askedBy: record.askedBy || disk?.askedBy || null,
  };
}

/**
 * Change the model, the effort, the repeat, or the chat list setting of an agent
 * that has not finished.
 * The next run it starts has the change. A run already under way keeps its
 * model, and hands the change to the one after it.
 * @param {string} sessionId
 * @param {{ model?: string, effort?: string, repeatMinutes?: number, history?: string }} changes
 *   repeatMinutes 0 ends the repeat after the next run. history is hidden, shown or default.
 * @param {{ root?: string }} [opts]
 */
export async function updateFutureAgent(sessionId, changes, opts = {}) {
  return withRecord(sessionId, opts.root, async () => {
    const record = await readFutureAgent(sessionId, opts);
    if (!record) throw httpError("scheduled agent not found", 404);
    if (record.status !== "pending" && record.status !== "running") {
      throw httpError(`cannot change a ${record.status} agent`, 400);
    }
    // An unknown stored model must not block the change that repairs it.
    let base;
    try {
      base = futureAgentChoice(record);
    } catch {
      base = undefined;
    }
    const choice = scheduleChoice(changes, base);
    const repeat = changes?.repeatMinutes;
    const history = String(changes?.history ?? "").trim().toLowerCase();
    if (history && !["hidden", "shown", "default"].includes(history)) {
      throw httpError("history must be hidden, shown or default", 400);
    }
    if (!choice && repeat == null && !history) throw httpError("nothing to change", 400);
    if (repeat != null) {
      const minutes = cleanRepeatMinutes(repeat);
      if (!minutes && Number(repeat) !== 0) throw httpError("repeatMinutes must be 0, or 5 to 10080", 400);
      if (minutes !== record.repeatMinutes) record.repeatFrom = repeatStart(minutes, "", record.runAt);
      record.repeatMinutes = minutes;
    }
    if (choice) record.modelLock = choiceToLock(choice);
    if (history) {
      const input = { history, workspace: record.workspace };
      record.keepHidden = scheduleKeepHidden(input);
      record.listHidden = scheduleListHidden(input);
    }
    await writeRecord(record, opts.root);
    if (history) {
      await patchChatHistoryVisibility({
        email: record.email,
        sessionId: record.sessionId,
        workspace: record.workspace,
        visibility: record.listHidden ? "hidden" : "showing",
        keepHidden: record.keepHidden,
        root: opts.root,
      });
    }
    return {
      ok: true,
      sessionId: record.sessionId,
      status: record.status,
      runAtLocal: formatPacificScheduleLabel(record.runAt),
      model: futureAgentModelLabel(record),
      repeatMinutes: record.repeatMinutes,
      hidden: record.keepHidden,
    };
  });
}

/**
 * A canceled agent stays canceled. The record that comes back says so.
 * @param {string} sessionId
 * @param {string} status
 * @param {{ root?: string }} [opts]
 */
export async function markFutureAgentStatus(sessionId, status, opts = {}) {
  const next = String(status || "").trim();
  if (!STATUSES.has(next)) throw httpError("bad status", 400);
  return withRecord(sessionId, opts.root, async () => {
    const record = await readFutureAgent(sessionId, opts);
    if (!record || record.status === "canceled") return record;
    return writeStatus(record, next, opts.root);
  });
}

/**
 * Pending and due, or left in `running` by a run that never finished.
 * @param {object|null|undefined} record
 * @param {number} [now]
 */
export function isFutureAgentDue(record, now = Date.now()) {
  if (record?.status === "running") return true;
  return record?.status === "pending" && Date.parse(record.runAt) <= now;
}

/**
 * Save `running` just before the turn starts. Null means it was canceled,
 * moved to a later time, or deleted since the caller looked.
 * @param {string} sessionId
 * @param {{ root?: string }} [opts]
 */
export async function claimFutureAgent(sessionId, opts = {}) {
  return withRecord(sessionId, opts.root, async () => {
    const record = await readFutureAgent(sessionId, opts);
    if (!isFutureAgentDue(record)) return null;
    return writeStatus(record, "running", opts.root);
  });
}

/**
 * Pending or running. Hides the chat thread.
 * @param {string} sessionId
 * @param {{ root?: string }} [opts]
 */
export async function cancelFutureAgent(sessionId, opts = {}) {
  return withRecord(sessionId, opts.root, async () => {
    const record = await readFutureAgent(sessionId, opts);
    if (!record) throw httpError("scheduled agent not found", 404);
    if (record.status !== "pending" && record.status !== "running") {
      throw httpError(`cannot cancel a ${record.status} agent`, 400);
    }
    await writeStatus(record, "canceled", opts.root);
    await patchChatHistoryVisibility({
      email: record.email,
      sessionId: record.sessionId,
      workspace: record.workspace,
      visibility: "hidden",
      root: opts.root,
    });
    return { ok: true, sessionId: record.sessionId, status: "canceled" };
  });
}

/** A request to the running server, over the local socket. */
export function ipcJson(method, path, body) {
  const payload = body == null ? "" : JSON.stringify(body);
  return new Promise((resolvePromise, reject) => {
    const req = http.request(
      {
        socketPath: LOCAL_SOCK,
        path,
        method,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let data = {};
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {
            data = { ok: false, error: raw.slice(0, 200) };
          }
          if ((res.statusCode || 500) >= 400 || data.ok === false) {
            const err = new Error(data.error || `socket ${res.statusCode}`);
            err.status = res.statusCode || 500;
            reject(err);
            return;
          }
          resolvePromise(data);
        });
      }
    );
    req.on("error", (err) => {
      const wrapped = new Error(
        "Future agent server is not running. The local socket is down."
      );
      wrapped.cause = err;
      reject(wrapped);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  if (i === -1) return "";
  return String(process.argv[i + 1] || "");
}

async function cliMain() {
  const cmd = String(process.argv[2] || "").trim();
  if (cmd === "list") {
    const data = await ipcJson("GET", "/future-agents/list");
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (cmd === "cancel") {
    const sessionId = argValue("--session");
    const data = await ipcJson("POST", "/future-agents/cancel", { sessionId });
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  const model = argValue("--model");
  const effort = argValue("--effort");
  const repeat = argValue("--repeat");
  const history = argValue("--history").trim().toLowerCase();
  const picked = {
    ...(history ? { history } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(repeat ? { repeatMinutes: Number(repeat) } : {}),
  };
  if (cmd === "update") {
    const data = await ipcJson("POST", "/future-agents/update", { sessionId: argValue("--session"), ...picked });
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (cmd === "schedule") {
    const teamsChat = argValue("--teams-chat");
    const imessageTo = argValue("--imessage-to");
    /** @type {object} */
    let origin = { kind: "" };
    if (teamsChat) origin = { kind: "teams", chatId: teamsChat, to: teamsChat };
    else if (imessageTo) {
      origin = {
        kind: "imessage",
        to: imessageTo,
        chatGuid: argValue("--imessage-guid"),
      };
    }
    const data = await ipcJson("POST", "/future-agents/schedule", {
      runAt: argValue("--at"),
      prompt: argValue("--prompt"),
      context: argValue("--context"),
      workspace: argValue("--workspace") || "personal",
      email: argValue("--email"),
      person: argValue("--person"),
      // T3 sets this in every command an agent runs, so the run counts as the use of whoever that agent works for.
      thread: process.env.T3CODE_THREAD_ID || "",
      origin,
      ...picked,
    });
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  throw new Error("usage: future-agents.js schedule|update|list|cancel");
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  cliMain().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
