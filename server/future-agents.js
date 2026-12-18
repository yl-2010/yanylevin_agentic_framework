/**
 * One-time future agents. A personal or JYPE agent schedules a full
 * Grok 4.7 high run for later. The chat thread is written immediately.
 * The JSON file is what the timer and the dashboard rail read.
 *
 * CLI (Cursor Desktop, no live chat session):
 *   node server/future-agents.js schedule --at <ISO> --prompt "..." --context "..." --workspace personal --email you@example.com --teams-chat <id> [--history shown|hidden]
 *   node server/future-agents.js list
 *   node server/future-agents.js cancel --session <id>
 * The CLI talks to the running server on the local socket. If that
 * socket is down, the command fails.
 */

import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isHomeUser } from "./home-data.js";
import { personFromEmail } from "./usage-log.js";
import {
  patchChatHistoryScheduled,
  patchChatHistoryVisibility,
  persistChatHistory,
  withScheduledTitlePrefix,
} from "./home-chat-history.js";
import { canonicalizeEmail, isJypeAccessEmail } from "./identity.js";
import { LOCAL_SOCK } from "./local-ipc.js";
import { WHATSAPP_AGENT_ENABLED } from "./whatsapp-mention.js";
import { normalizeJypeWorkspace } from "./jype.js";
import { zonedLocalToUtc } from "./local-clock.js";
import { FUTURE_AGENTS_DIR } from "./onedrive-projects.js";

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
 * Alex's polls already say (no update). (no response) is the same signal.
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
  "If the task says to stay quiet unless something changed, the whole reply is exactly (no update) or (no response) and nothing else. Do not call send_chat_message. The server does not post those lines to Teams, iMessage, or WhatsApp, and it does not post a reply that ends with one of them. That is the exception to the rule that everything you write is posted. A task that asks you to send a message still posts your final reply.";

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

/**
 * Pacific label for the user bubble. "Tue, Oct 13, 2026, 9:35 AM PT"
 * @param {string} iso
 */
export function formatPacificScheduleLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(d);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
  return `${date}, ${time} PT`;
}

/**
 * Short rail label. "Oct 13 · 9:35 AM"
 * @param {string} iso
 */
export function formatFutureAgentWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(d);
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
      `You are a scheduled agent. Another agent created this thread to run at ${when}.`,
      "That time has arrived. You are a normal agent for this chat. Do the task. Do not start a subagent.",
      "The first user message is the task. Do that task now. Do not copy the task into a new user bubble."
    );
  } else {
    const status = String(record?.status || "pending").trim() || "pending";
    lines.push(
      `You are a scheduled agent. This thread was set to run at ${when}.`,
      `Status: ${status}.`,
      "The first user message is the original task. If the status is done, do not repeat that task unless the new message asks. If the status is pending, answer the new message. The scheduled run still happens at that time."
    );
  }
  lines.push("", "Task:", task, "", "Situation from the agent that scheduled you:", context || "None stored.");
  const origin = record?.origin && typeof record.origin === "object" ? record.origin : {};
  const kind = String(origin.kind || "").trim();
  const asked = cleanAskedBy(record?.askedBy);
  if (asked) {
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
        `${asked.name} asked in a private ${where} DM. A real update goes there. Stay quiet when the task says to reply only if something changed.`
      );
    } else if (asked.kind === "group") {
      const room = asked.chat || "that group";
      lines.push(
        "",
        `${asked.name} asked in the ${where} group ${room}. A real update goes in that group. Stay quiet when the task says to reply only if something changed.`
      );
    } else {
      lines.push(
        "",
        `${asked.name} asked on ${where}. A real update goes in that same chat. Stay quiet when the task says to reply only if something changed.`
      );
    }
  }
  const repeatMinutes = cleanRepeatMinutes(record?.repeatMinutes);
  if (repeatMinutes) {
    lines.push(
      "",
      `This check repeats every ${repeatMinutes} minutes. When you finish, the server schedules the next one. If this is the last update, call cancel_future_agent with session ${String(record?.sessionId || "").trim()} before you finish.`
    );
  }
  if (record?.listHidden === true) {
    lines.push(
      "",
      "This thread is off the web and app chat history list. Leave it there. Do not call set_chat_list to show it.",
      "If you schedule another future agent, pass history hidden. That agent is told the same thing, and so is every agent after it."
    );
  }
  if (kickoff) lines.push("", QUIET_CHECK_LINE);
  if (kind === "teams" && origin.chatId) {
    lines.push(
      "",
      kickoff
        ? `This run answers in Teams chat ${origin.chatId}. Send a real update there yourself. Read the personal-agent skill, Teams @agent. A reply that is only (no update) or (no response), or that ends with that line, stays off Teams. Do not send on a quiet check.`
        : `The scheduled run was tied to Teams chat ${origin.chatId}. A later message typed in the app stays in the app unless this message asks you to post there.`
    );
  } else if (kind === "whatsapp" && (origin.to || origin.chatJid || origin.chatId)) {
    const target = origin.chat || origin.to || origin.chatJid || origin.chatId;
    lines.push(
      "",
      WHATSAPP_AGENT_ENABLED
        ? kickoff
          ? `This run answers in the WhatsApp chat ${target}. The server posts your final reply there, except a reply that is only (no update) or (no response), or that ends with that line. send_chat_message posts there too while you work. Do not call it on a quiet check. Do not send that same final text yourself.`
          : `The scheduled run was tied to WhatsApp chat ${target}. A later message typed in the app stays in the app unless this message asks you to send there.`
        : "This run stays in the app and website chat. Do not send it out."
    );
  } else if (kind === "imessage" && (origin.to || origin.chatGuid)) {
    const target = origin.chatGuid || origin.to;
    lines.push(
      "",
      kickoff
        ? `This run answers in the iMessage chat ${target}. Send a real update there yourself. Read the personal-agent skill, iMessage @agent. A reply that is only (no update) or (no response), or that ends with that line, stays off iMessage. Do not send on a quiet check.`
        : `The scheduled run was tied to iMessage chat ${target}. A later message typed in the app stays in the app unless this message asks you to text that chat.`
    );
  } else if (kind === "tiktok" && (origin.chatId || origin.to)) {
    const chatId = origin.chatId || origin.to;
    const sourceId = origin.key || origin.sourceId || "";
    const target = sourceId ? `${chatId} source ${sourceId}` : chatId;
    lines.push(
      "",
      kickoff
        ? `This run answers in the TikTok chat ${target}. The server sends a real update there with sendTikTok. A reply that is only (no update) or (no response), or that ends with that line, stays off TikTok. Do not send that same final text yourself.`
        : `The scheduled run was tied to TikTok chat ${target}. A later message typed in the app stays in the app unless this message asks you to send there.`
    );
  } else if (kind === "instagram" && (origin.threadId || origin.thread || origin.chatId || origin.to)) {
    const thread = origin.to || origin.key || origin.threadId || origin.thread || origin.chatId;
    lines.push(
      "",
      kickoff
        ? `This run answers in the Instagram chat ${thread}. The server sends a real update there with sendInstagram. A reply that is only (no update) or (no response), or that ends with that line, stays off Instagram. Do not send that same final text yourself.`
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
 * composer stays Composer. grok and grok-fast stay Grok.
 * Anything else means no pin.
 * @param {unknown} value
 * @returns {'composer'|'grok'|'grok-fast'|''}
 */
export function cleanModelLock(value) {
  const s = String(value || "").trim();
  if (s === "composer" || s === "grok" || s === "grok-fast") return s;
  return "";
}

/**
 * shown or hidden in the web and app chat list. An explicit value wins.
 * Omitted stays shown unless the scheduling thread is already hidden.
 * @param {unknown} history
 * @param {boolean} [parentHidden]
 * @returns {'shown'|'hidden'}
 */
export function resolveScheduleHistory(history, parentHidden = false) {
  const raw = String(history ?? "").trim().toLowerCase();
  if (raw === "hidden" || raw === "shown") return raw;
  return parentHidden === true ? "hidden" : "shown";
}

/**
 * Job flag. `history` wins when it is shown or hidden. Otherwise the boolean.
 * @param {object|null|undefined} input
 */
export function scheduleListHidden(input) {
  const raw = String(input?.history ?? "").trim().toLowerCase();
  if (raw === "hidden") return true;
  if (raw === "shown") return false;
  return input?.listHidden === true;
}

/**
 * A repeat stays hidden if the wake's record or the file on disk says so.
 * @param {object|null|undefined} record
 * @param {object|null|undefined} disk
 */
export function inheritListHidden(record, disk) {
  return record?.listHidden === true || disk?.listHidden === true;
}

export function cleanAskedBy(raw) {
  const src = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : null;
  if (!src) return null;
  const name = String(src.name || "").trim().slice(0, 80);
  if (!name) return null;
  const kind = String(src.kind || "").trim();
  return {
    name,
    kind: kind === "dm" || kind === "group" ? kind : "",
    chat: String(src.chat || "").trim().slice(0, 120),
  };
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
  if (kind === "whatsapp") {
    const to = String(origin.to || origin.chat || "").trim().slice(0, 200);
    const chatJid = String(origin.chatJid || origin.chatId || "").trim().slice(0, 200);
    if (!to && !chatJid) return { kind: "" };
    return {
      kind: "whatsapp",
      to,
      chat: String(origin.chat || to).trim().slice(0, 200),
      chatId: chatJid,
      chatJid,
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
 */
export async function deliverScheduledTikTok(origin, text) {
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
    text: body,
    group: origin?.group === "1" || origin?.group === true,
  });
}

/**
 * Post one scheduled reply into the Instagram thread that asked.
 * @param {object|null|undefined} origin
 * @param {string} text
 */
export async function deliverScheduledInstagram(origin, text) {
  if (isQuietScheduledReply(text)) return { ok: true, skipped: "quiet" };
  const threadId = String(
    origin?.to || origin?.key || origin?.threadId || origin?.thread || origin?.chatId || ""
  ).trim();
  if (!threadId) return { ok: false, skipped: "no-target" };
  const body = String(text || "").trim();
  if (!body) return { ok: false, skipped: "empty" };
  const { sendInstagram } = await import("./instagram-send.js");
  return sendInstagram({ threadId, text: body });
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
    repeatMinutes: cleanRepeatMinutes(raw?.repeatMinutes),
    askedBy: cleanAskedBy(raw?.askedBy),
    modelLock: cleanModelLock(raw?.modelLock),
  };
}

async function writeRecord(record, root) {
  const dir = futureAgentsDir(root);
  await mkdir(dir, { recursive: true });
  await writeFile(recordPath(record.sessionId, root), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/**
 * Personal channel schedules follow the @agent hide. JYPE stays listed.
 * A second user message means someone continued the thread in the app.
 * @param {object|null|undefined} record
 * @param {{ ephemeral?: boolean, visibility?: string, messages?: { role?: string }[] }|null|undefined} loaded
 */
export function scheduledThreadShouldInheritHide(record, loaded) {
  if (!record || record.ephemeral === true) return false;
  if (normalizeJypeWorkspace(record.workspace) === "jype") return false;
  if (record.status === "canceled") return false;
  const kind = String(record.origin?.kind || "");
  if (
    kind !== "imessage" &&
    kind !== "teams" &&
    kind !== "whatsapp" &&
    kind !== "tiktok" &&
    kind !== "instagram"
  ) {
    return false;
  }
  if (!loaded || loaded.ephemeral || loaded.visibility === "hidden") return false;
  const userTurns = (loaded.messages || []).filter((m) => m?.role === "user").length;
  return userTurns <= 1;
}

/**
 * @param {string} sessionId
 * @param {{ root?: string }} [opts]
 */
export async function markFutureAgentEphemeral(sessionId, opts = {}) {
  const record = await readFutureAgent(sessionId, opts);
  if (!record || record.ephemeral) return record;
  record.ephemeral = true;
  await writeRecord(record, opts.root);
  return record;
}

/**
 * @param {string} sessionId
 * @param {{ root?: string }} [opts]
 */
export async function readFutureAgent(sessionId, opts = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid) return null;
  try {
    const text = await readFile(recordPath(sid, opts.root), "utf8");
    return normalizeFutureAgentRecord(JSON.parse(text));
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") return null;
    return null;
  }
}

/**
 * @param {{ root?: string }} [opts]
 */
export async function listFutureAgentRecords(opts = {}) {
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
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const row = await readFutureAgent(name.slice(0, -5), opts);
    if (row) rows.push(row);
  }
  return rows;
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
    workspace: jype ? "jype" : "personal",
    workspaceLabel: jype ? "JYPE" : "Personal",
    prompt: prompt.length > 180 ? `${prompt.slice(0, 177).trim()}...` : prompt,
    title: record.title,
    href: `${jype ? "/jype/" : "/home/"}?chat=${encodeURIComponent(record.sessionId)}`,
  };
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
 *   ephemeral?: boolean,
 *   listHidden?: boolean,
 *   history?: string,
 *   root?: string,
 *   now?: number,
 *   sessionId?: string,
 *   modelLock?: string,
 * }} input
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
  const sessionId = String(input?.sessionId || "").trim() || randomUUID();
  const title = scheduledChatTitle(prompt);
  const createdAt = new Date().toISOString();
  // JYPE chats stay listed for the 10-minute channel hide. Personal chats
  // inherit that rule. listHidden is separate and drops the thread now.
  const ephemeral = input?.ephemeral === true && workspace !== "jype";
  const listHidden = scheduleListHidden(input);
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
    ephemeral,
    listHidden,
    repeatMinutes: cleanRepeatMinutes(input?.repeatMinutes),
    askedBy: cleanAskedBy(input?.askedBy),
    modelLock: cleanModelLock(input?.modelLock),
  };
  const bubble = formatScheduledUserBubble(runAt, prompt);
  await persistChatHistory({
    email,
    sessionId,
    workspace,
    root: input?.root,
    title,
    ephemeral,
    visibility: listHidden ? "hidden" : "showing",
    scheduled: true,
    scheduledRunAt: runAt,
    scheduledStatus: "pending",
    messages: [{ role: "user", content: bubble, at: createdAt }],
  });
  await writeRecord(record, input?.root);
  const pending = (await listUpcomingFutureAgents({
    root: input?.root,
    workspace,
    email,
  })).filter((row) => row.sessionId !== sessionId);
  return {
    ok: true,
    sessionId,
    runAt,
    runAtLocal: formatPacificScheduleLabel(runAt),
    history: workspace === "jype" ? "jype" : "personal",
    title,
    pending: pending.map((row) => ({
      sessionId: row.sessionId,
      runAtLocal: formatPacificScheduleLabel(row.runAt),
      prompt: row.prompt,
    })),
    record,
  };
}

/**
 * @param {string} sessionId
 * @param {string} status
 * @param {{ root?: string }} [opts]
 */
export async function markFutureAgentStatus(sessionId, status, opts = {}) {
  const next = String(status || "").trim();
  if (!STATUSES.has(next)) throw httpError("bad status", 400);
  const record = await readFutureAgent(sessionId, opts);
  if (!record) return null;
  record.status = next;
  await writeRecord(record, opts.root);
  await patchChatHistoryScheduled({
    email: record.email,
    sessionId: record.sessionId,
    workspace: record.workspace,
    status: next,
    root: opts.root,
  });
  return record;
}

/**
 * Pending only. Hides the chat thread.
 * @param {string} sessionId
 * @param {{ root?: string }} [opts]
 */
export async function cancelFutureAgent(sessionId, opts = {}) {
  const record = await readFutureAgent(sessionId, opts);
  if (!record) throw httpError("scheduled agent not found", 404);
  if (record.status !== "pending" && record.status !== "running") {
    throw httpError(`cannot cancel a ${record.status} agent`, 400);
  }
  record.status = "canceled";
  await writeRecord(record, opts.root);
  await patchChatHistoryScheduled({
    email: record.email,
    sessionId: record.sessionId,
    workspace: record.workspace,
    status: "canceled",
    root: opts.root,
  });
  await patchChatHistoryVisibility({
    email: record.email,
    sessionId: record.sessionId,
    workspace: record.workspace,
    visibility: "hidden",
    root: opts.root,
  });
  return { ok: true, sessionId: record.sessionId, status: "canceled" };
}

/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const timers = new Map();

export function clearFutureAgentTimer(sessionId) {
  const sid = String(sessionId || "").trim();
  const handle = timers.get(sid);
  if (handle) clearTimeout(handle);
  timers.delete(sid);
}

/**
 * @param {object} record
 * @param {(record: object) => Promise<void>|void} kick
 * @param {number} [now]
 */
export function armFutureAgentTimer(record, kick, now = Date.now()) {
  const sid = String(record?.sessionId || "").trim();
  if (!sid) return;
  clearFutureAgentTimer(sid);
  const plan = futureAgentWait(record, now);
  const handle = setTimeout(() => {
    timers.delete(sid);
    if (plan.rearm) {
      armFutureAgentTimer(record, kick);
      return;
    }
    Promise.resolve(kick(record)).catch((err) => {
      console.error(
        "[future-agents] kick failed",
        sid,
        err instanceof Error ? err.message : err
      );
    });
  }, plan.wait);
  if (typeof handle.unref === "function") handle.unref();
  timers.set(sid, handle);
}

/**
 * @param {(record: object) => Promise<void>|void} kick
 * @param {{ root?: string }} [opts]
 */
export async function armStoredFutureAgents(kick, opts = {}) {
  const rows = await listFutureAgentRecords(opts);
  for (const record of rows) {
    if (record.status !== "pending" && record.status !== "running") continue;
    armFutureAgentTimer(record, kick);
  }
  return rows.filter((row) => row.status === "pending" || row.status === "running");
}

function ipcJson(method, path, body) {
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
    const history = argValue("--history").trim().toLowerCase();
    const data = await ipcJson("POST", "/future-agents/schedule", {
      runAt: argValue("--at"),
      prompt: argValue("--prompt"),
      context: argValue("--context"),
      workspace: argValue("--workspace") || "personal",
      email: argValue("--email"),
      person: argValue("--person"),
      origin,
      ...(history === "hidden" || history === "shown" ? { history } : {}),
    });
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  throw new Error("usage: future-agents.js schedule|list|cancel");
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
