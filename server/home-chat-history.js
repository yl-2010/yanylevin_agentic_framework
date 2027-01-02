/**
 * Indefinite text transcripts for Personal Agent chats.
 * Stored under home/<email>/.chat-history/. Unsaved uploads still
 * expire with the in-memory session; these markdown files do not.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCloudStoragePath, isTransientCloudError } from "./cloud-storage-io.js";
import { SWEEP_THREAD_MIN, sweepStats } from "./dir-stat-sweep.js";
import { canonicalizeEmail } from "./identity.js";
import { isMessageRow, sanitizeSender, UNKNOWN_NAME } from "./message-sender.js";
import { formatWidgetsAsFences, parseAgentReply } from "./chat-widgets.js";
import { stripAgentSentFooter } from "./imessage-mention.js";
import {
  JYPE_ROOT_REL,
  jypeGivenName,
  normalizeJypeWorkspace,
} from "./jype.js";
import { chatHistoryAbsDir, keepTestsOut } from "./onedrive-projects.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CHAT_HISTORY_DIRNAME = ".chat-history";
export const CHAT_HISTORY_READ_FILENAME = ".read.json";
export const TITLE_MAX = 40;
/** History titles for future agents. The prefix sits outside TITLE_MAX. */
export const SCHEDULED_TITLE_PREFIX = "Scheduled: ";
/** Titles of routers, which hand each mention to a thread. The prefix sits outside TITLE_MAX. */
export const ROUTER_TITLE_PREFIX = "Router: ";
/** Titles of threads a router started. The prefix sits outside TITLE_MAX. */
export const THREAD_TITLE_PREFIX = "Thread: ";
/** iMessage thread titles. The prefix sits outside TITLE_MAX. */
export const IMESSAGE_TITLE_PREFIX = "iMessage: ";
/** Teams thread titles. The prefix sits outside TITLE_MAX. */
export const TEAMS_TITLE_PREFIX = "Teams: ";
/** Voice thread titles. The prefix sits outside TITLE_MAX. Never Thread. */
export const VOICE_TITLE_PREFIX = "Voice: ";
/** Voice router titles. Longer than Voice:, so it is matched first. */
export const VOICE_ROUTER_TITLE_PREFIX = "Voice router: ";

/**
 * What these prefixes were until 2026-12-22, when a router was called an
 * orchestrator and the thread it starts a subagent. Saved chats still have them.
 */
const OLD_TITLE_PREFIXES = {
  "Voice orchestrator: ": VOICE_ROUTER_TITLE_PREFIX,
  "Orchestrator: ": ROUTER_TITLE_PREFIX,
  "Subagent: ": THREAD_TITLE_PREFIX,
};

const TITLE_ROLE_PREFIXES = [
  SCHEDULED_TITLE_PREFIX,
  VOICE_ROUTER_TITLE_PREFIX,
  ROUTER_TITLE_PREFIX,
  THREAD_TITLE_PREFIX,
  IMESSAGE_TITLE_PREFIX,
  TEAMS_TITLE_PREFIX,
  VOICE_TITLE_PREFIX,
  ...Object.keys(OLD_TITLE_PREFIXES),
];

/** A router is not one person's chat, so its title never gets a starter's name. */
const ROUTER_TITLE_PREFIXES = [
  ROUTER_TITLE_PREFIX,
  VOICE_ROUTER_TITLE_PREFIX,
  "Voice orchestrator: ",
  "Orchestrator: ",
];
const PREVIEW_MAX = 80;
const OWNER_EMAIL = "you@example.com";
const RECENT_LIMIT = 12;
const LIST_MAX = 500;
const CHAT_HISTORY_TZ = "America/Los_Angeles";
/** iMessage/Teams @agent threads drop from the UI list this long after the last persist. */
export const EPHEMERAL_HIDE_MS = 10 * 60 * 1000;
/** A hidden scheduled chat stays in the chat list this long after its run ends. */
export const SCHEDULED_SHOW_MS = 10 * 60 * 1000;

/**
 * @param {string} email
 * @returns {string}
 */
export function chatHistoryDirRel(email, workspace) {
  if (normalizeJypeWorkspace(workspace) === "jype") {
    return `${JYPE_ROOT_REL}/${CHAT_HISTORY_DIRNAME}`;
  }
  return `home/${canonicalizeEmail(email)}/${CHAT_HISTORY_DIRNAME}`;
}

/**
 * @param {unknown} sessionId
 * @returns {string}
 */
export function sanitizeSessionId(sessionId) {
  const s = String(sessionId || "").trim();
  if (!/^[a-zA-Z0-9._-]{8,80}$/.test(s)) return "";
  return s;
}

/** Subagents have a folder of their own, so nothing that lists a person's chats finds one. */
const SUBAGENT_DIRNAME = "subagents";

/** The id says it, so a file on disk needs no record to be known as one. @param {unknown} sessionId */
export function isSubagentId(sessionId) {
  return /^subagent-[0-9a-f]{8}-[0-9a-f-]{27}(?:\.md)?$/.test(String(sessionId || ""));
}

export function newSubagentId() {
  return `subagent-${randomUUID()}`;
}

/** Whose a chat's use counts as, see usagePerson. The starter is for titles, and a thread can have its router's. */
const sanitizePerson = (raw) => String(raw || "").replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * @param {string} email
 * @param {unknown} sessionId
 * @returns {string}
 */
export function chatHistoryFileRel(email, sessionId, workspace) {
  const sid = sanitizeSessionId(sessionId);
  if (!sid) return "";
  return `${chatHistoryDirRel(email, workspace)}/${isSubagentId(sid) ? `${SUBAGENT_DIRNAME}/` : ""}${sid}.md`;
}

/**
 * @param {string} email
 * @returns {string}
 */
export function chatHistoryReadFileRel(email, workspace) {
  return `${chatHistoryDirRel(email, workspace)}/${CHAT_HISTORY_READ_FILENAME}`;
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function isoOrNow(raw) {
  const s = String(raw || "").trim();
  if (s && !Number.isNaN(Date.parse(s))) return new Date(s).toISOString();
  return new Date().toISOString();
}

/**
 * Sentence appended to a spoken turn so the thread can open the file.
 * The prompt keeps it. Chat files and the thread do not.
 * @param {unknown} audioPath
 */
export function voiceRecordingLine(audioPath) {
  const path = String(audioPath || "").trim();
  if (!path) return "";
  return `The recording is at ${path}. It is kept for 24 hours. If the transcript looks wrong, listen to that file.`;
}

const VOICE_RECORDING_NOTE_RE =
  /(?:\n{2}|\n)?The recording is at [\s\S]*?\. It is kept for 24 hours\. If the transcript looks wrong, listen to that file\.\s*$/;

/**
 * Drop the recording sentence from text Yan can read.
 * @param {unknown} content
 */
export function stripVoiceRecordingNote(content) {
  return String(content || "")
    .replace(VOICE_RECORDING_NOTE_RE, "")
    .trim();
}

/**
 * Add the recording sentence from `source` onto `body` when `body` does not
 * already end with it. Channel text without that sentence is unchanged.
 * @param {unknown} body
 * @param {unknown} source
 */
export function withVoiceRecordingNote(body, source) {
  const match = String(source || "").match(VOICE_RECORDING_NOTE_RE);
  if (!match) return String(body || "").trim();
  const note = match[0].replace(/^\n+/, "").trim();
  const base = stripVoiceRecordingNote(body);
  if (!base) return note;
  if (base.endsWith(note)) return base;
  return `${base}\n\n${note}`;
}

/**
 * @param {unknown} content
 * @returns {string}
 */
function messageBody(content) {
  const text = stripVoiceRecordingNote(content);
  // A message that holds a heading line would read back as one more message.
  return text.replace(/^(?=\\*## (?:User|Assistant) — )/gm, "\\") || "(empty)";
}

/** @param {string} body as it was before messageBody */
function unescapeBody(body) {
  return body.replace(/^\\(?=\\*## (?:User|Assistant) — )/gm, "");
}

const CHAT_FILES_FENCE_RE = /```chat-files\s*\n([\s\S]*?)\n```/g;
const LEGACY_FILE_TAG_RE = /(?:^|\n)\[\d+ files?: ([^\]]+)\]\s*$/;

/**
 * Basename only. Rejects path pieces.
 * @param {unknown} raw
 * @returns {string}
 */
export function safeChatFileName(raw) {
  const name = String(raw || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .trim();
  if (!name || name === "." || name === ".." || name.length > 180) return "";
  if (/[\r\n\0]/.test(name)) return "";
  return name;
}

/**
 * @param {unknown} raw
 * @returns {{ name: string, mimeType: string }[]}
 */
export function normalizeChatFiles(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {{ name: string, mimeType: string }[]} */
  const out = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const name = safeChatFileName(/** @type {{ name?: unknown }} */ (row).name);
    if (!name) continue;
    const mimeType = String(/** @type {{ mimeType?: unknown }} */ (row).mimeType || "")
      .trim()
      .slice(0, 120);
    out.push({ name, mimeType });
    if (out.length >= 16) break;
  }
  return out;
}

/**
 * Pull structured files and the old `[N files: a, b]` tag out of a bubble.
 * @param {unknown} raw
 * @returns {{ content: string, files: { name: string, mimeType: string }[] }}
 */
export function splitChatMessageFiles(raw) {
  let text = String(raw || "");
  /** @type {{ name: string, mimeType: string }[]} */
  const fromFence = [];
  text = text.replace(CHAT_FILES_FENCE_RE, (_, body) => {
    try {
      fromFence.push(...normalizeChatFiles(JSON.parse(String(body || ""))));
    } catch {
      /* leave the fence out either way */
    }
    return "\n";
  });
  const tag = text.match(LEGACY_FILE_TAG_RE);
  /** @type {{ name: string, mimeType: string }[]} */
  let fromTag = [];
  if (tag) {
    fromTag = normalizeChatFiles(
      tag[1]
        .split(", ")
        .map((name) => ({ name }))
    );
    text = text.slice(0, tag.index).trim();
  } else {
    text = text.trim();
  }
  const files = fromFence.length ? fromFence : fromTag;
  if (files.length && (text === "(empty)" || text === "(attachment)")) text = "";
  return { content: text, files };
}

/**
 * @param {unknown} files
 * @returns {string}
 */
function formatChatFilesFence(files) {
  const list = normalizeChatFiles(files);
  if (!list.length) return "";
  return "```chat-files\n" + JSON.stringify(list) + "\n```";
}

/**
 * One-line thread title for the history list.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeChatTitle(raw) {
  let s = String(raw || "")
    .trim()
    .split(/\r?\n/)[0]
    .trim();
  s = s.replace(/^["'`“”]+|["'`“”]+$/g, "");
  s = s.replace(/[—–]/g, "-");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/[.!?]+$/g, "").trim();
  return s;
}

function clampChatTitle(s, max) {
  if (s.length > max) {
    s = s.slice(0, max).replace(/\s+\S*$/, "").trim();
  }
  return s;
}

/** TITLE_MAX for a title. A one-word "Name: " in front sits outside it, so a name cuts nothing off. */
function clampTitleBody(s) {
  const name = s.match(/^[^\s:]{1,20}: /)?.[0] || "";
  return `${name}${clampChatTitle(s.slice(name.length), TITLE_MAX)}`.trim();
}

/**
 * Scheduled, Router, Thread, iMessage, Teams, and Voice sit outside TITLE_MAX.
 * An empty tail after the prefix is not a title.
 * @param {string} s
 * @returns {string|null} null when s has none of those prefixes
 */
function sanitizePrefixedChatTitle(s) {
  for (const prefix of TITLE_ROLE_PREFIXES) {
    const lead = prefix.trimEnd();
    if (!s.toLowerCase().startsWith(lead.toLowerCase())) continue;
    const rest = clampTitleBody(s.slice(lead.length).trim());
    return rest ? `${prefix}${rest}` : "";
  }
  return null;
}

export function sanitizeChatTitle(raw) {
  const s = normalizeChatTitle(raw);
  const prefixed = sanitizePrefixedChatTitle(s);
  if (prefixed !== null) return prefixed;
  return clampTitleBody(s);
}

/**
 * A saved title with its old prefix changed to the one used now. Only for a
 * router and a thread it started. Any other chat keeps the name it was given.
 * @param {string} title
 * @param {string} role the chat's role or voice value
 */
function currentTitlePrefix(title, role) {
  if (!role) return title;
  const old = Object.keys(OLD_TITLE_PREFIXES).find((prefix) => title.startsWith(prefix));
  return old ? `${OLD_TITLE_PREFIXES[old]}${title.slice(old.length)}` : title;
}

/**
 * Force the Scheduled: prefix. The name after it still uses TITLE_MAX.
 * @param {unknown} title
 */
export function withScheduledTitlePrefix(title) {
  const s = sanitizeChatTitle(title);
  if (s.startsWith(SCHEDULED_TITLE_PREFIX)) return s;
  const bare = clampTitleBody(s) || "Agent";
  return `${SCHEDULED_TITLE_PREFIX}${bare}`;
}

/**
 * Drop one leading Scheduled, Router, Thread, iMessage, Teams, or Voice prefix.
 * @param {string} title
 */
export function stripLeadingRoleTitlePrefix(title) {
  const s = String(title || "").trim();
  for (const prefix of TITLE_ROLE_PREFIXES) {
    const lead = prefix.trimEnd();
    if (!s.toLowerCase().startsWith(lead.toLowerCase())) continue;
    return s.slice(lead.length).trim();
  }
  return s;
}

/**
 * Router: on a router's title, or the prefix of a thread it started.
 * A thread on iMessage uses iMessage:. A thread on Teams uses Teams:.
 * Any other thread uses Thread:. Every other role uses Router:.
 * Voice threads use withVoiceTitlePrefix instead.
 * Existing role prefixes are stripped first so they do not stack.
 * @param {unknown} role
 * @param {unknown} title
 * @param {unknown} [channel] imessage or teams, for a thread
 */
export function withRoleTitlePrefix(role, title, channel) {
  let s = normalizeChatTitle(title);
  for (let i = 0; i < TITLE_ROLE_PREFIXES.length + 1; i++) {
    const next = stripLeadingRoleTitlePrefix(s);
    if (next === s) break;
    s = next;
  }
  const bare = clampTitleBody(s) || "Chat";
  const which = String(role || "").trim().toLowerCase();
  const kind = String(channel || "").trim().toLowerCase();
  let prefix = ROUTER_TITLE_PREFIX;
  if (which === "thread") {
    if (kind === "imessage") prefix = IMESSAGE_TITLE_PREFIX;
    else if (kind === "teams") prefix = TEAMS_TITLE_PREFIX;
    else prefix = THREAD_TITLE_PREFIX;
  }
  return `${prefix}${bare}`;
}

/**
 * Voice: or Voice router: on a thread title. Strips Scheduled,
 * Router, Thread, and Voice first so they do not stack.
 * router and transcript use Voice router. A thread stays Voice:.
 * @param {unknown} title
 * @param {unknown} [kind]
 */
export function withVoiceTitlePrefix(title, kind) {
  let s = normalizeChatTitle(title);
  for (let i = 0; i < TITLE_ROLE_PREFIXES.length + 1; i++) {
    const next = stripLeadingRoleTitlePrefix(s);
    if (next === s) break;
    s = next;
  }
  const bare = clampTitleBody(s) || "Chat";
  const which = String(kind || "").trim().toLowerCase();
  const prefix =
    which === "router" || which === "transcript"
      ? VOICE_ROUTER_TITLE_PREFIX
      : VOICE_TITLE_PREFIX;
  return `${prefix}${bare}`;
}

const ROUTER_PLATFORM_LABEL = {
  teams: "Teams",
  imessage: "iMessage",
  tiktok: "TikTok",
  instagram: "Instagram",
};

/**
 * True for a group, false for a DM, null when the id does not say.
 * @param {unknown} platform
 * @param {{ chatId?: string, to?: string, chatGuid?: string }|null|undefined} origin
 * @returns {boolean|null}
 */
export function channelOriginIsGroup(platform, origin) {
  const plat = String(platform || "").trim().toLowerCase();
  const chatId = String(origin?.chatId || origin?.to || "");
  const guid = String(origin?.chatGuid || "");
  if (plat === "tiktok" || plat === "instagram") {
    if (origin?.group === "1") return true;
    if (origin?.group === "0") return false;
    return null;
  }
  if (plat === "teams") {
    if (/@thread\.v2\b/i.test(chatId)) return true;
    if (/@unq\.gbl\.spaces\b/i.test(chatId)) return false;
    return null;
  }
  if (guid.includes(";+;")) return true;
  if (guid.includes(";-;")) return false;
  if (/^chat\d/i.test(chatId)) return true;
  return null;
}

/** A longer group name would leave no room for the title on a phone. */
const GROUP_NAME_MAX = 24;

/**
 * What a group is called, or "" when it has no name of its own. A list of its
 * members is not a name.
 * @param {unknown} platform
 * @param {{ chat?: string, chatId?: string, groupName?: string }|null|undefined} origin
 */
export function groupChatName(platform, origin) {
  if (channelOriginIsGroup(platform, origin) !== true) return "";
  const chat = String(origin?.chat || "");
  let name = chat;
  if (typeof origin?.groupName === "string") name = origin.groupName;
  // iMessage gives the id, and TikTok a list with each name in isolate marks.
  else if (platform === "imessage") name = chat === origin?.chatId || /^chat\d+$/i.test(chat) ? "" : chat;
  else if (platform === "tiktok") name = /^\u2068[^\u2069]*\u2069(?:, |$)/.test(chat) ? "" : chat;
  // Saved before groupName was, so it can be the members.
  else if (chat === "(chat)" || chat.includes(", ")) name = "";
  name = name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
  const letters = [...new Intl.Segmenter().segment(name)].map((part) => part.segment);
  return letters.length > GROUP_NAME_MAX ? `${letters.slice(0, GROUP_NAME_MAX - 1).join("").trim()}…` : name;
}

/**
 * A DM whose chat label is still a phone number, not a person's name.
 * @param {unknown} raw
 */
export function isPhoneChatLabel(raw) {
  const name = String(raw || "").replace(/\s+/g, " ").trim();
  return /^\+?\d[\d\s().-]{6,}$/.test(name);
}

/**
 * DM titles use the person's first name. Group titles use the chat name.
 * A phone number stays a phone number. The caller replaces it with a
 * person label before the title is built.
 * @param {unknown} chatName
 * @param {boolean|null} group
 */
export function routerChatName(chatName, group) {
  const name = String(chatName || "").replace(/\s+/g, " ").trim();
  if (!name) return "Chat";
  if (group !== false) return name;
  if (isPhoneChatLabel(name)) return name;
  const parts = name.split(" ");
  if (parts.length >= 2 && !/\b(and|&|of|family|group|class|chat|team)\b/i.test(name)) {
    return parts[0];
  }
  return name;
}

/**
 * Copy of a DM origin whose title should use a person label instead of
 * the phone number. Groups and named chats are left alone. The phone
 * stays on `to` and `chatId`.
 * @param {unknown} platform
 * @param {object|null|undefined} origin
 * @param {unknown} label
 */
export function routerTitleOrigin(platform, origin, label) {
  if (!origin || typeof origin !== "object") return origin;
  if (channelOriginIsGroup(platform, origin) !== false) return origin;
  const chat = String(origin.chat || origin.to || "").trim();
  if (!isPhoneChatLabel(chat)) return origin;
  const name = String(label || "").replace(/\s+/g, " ").trim();
  if (!name || isPhoneChatLabel(name)) return origin;
  return { ...origin, titleName: name };
}

/** Marks an @agentg router. Sits in the title body, before the chat name. */
export const ROUTER_GROK_MARK = "[grok] ";

/**
 * List title for a mention router. The platform stays on the end
 * even when the chat name is long. agentg and grok insert [grok] so that
 * router is not the same line as the @agent router for the same chat.
 * @param {unknown} platform
 * @param {{ chat?: string, chatId?: string, to?: string, chatGuid?: string, titleName?: string }|null|undefined} origin
 * @param {unknown} [kind]
 */
export function routerListTitle(platform, origin, kind) {
  const plat = String(platform || "").trim().toLowerCase();
  const label = ROUTER_PLATFORM_LABEL[plat] || "iMessage";
  const suffix = ` (${label})`;
  const rawKind = String(kind || "").trim().toLowerCase();
  const mark = rawKind === "agentg" || rawKind === "grok" ? ROUTER_GROK_MARK : "";
  const group = channelOriginIsGroup(plat, origin);
  const pinned = normalizeChatTitle(origin?.titleName || "");
  const named =
    pinned ||
    normalizeChatTitle(routerChatName(origin?.chat || origin?.to || "", group));
  const room = Math.max(1, TITLE_MAX - suffix.length - mark.length);
  const bare = clampChatTitle(named, room) || "Chat";
  return `${ROUTER_TITLE_PREFIX}${mark}${bare}${suffix}`;
}

/**
 * First user bubble written when a future agent is scheduled.
 * Returns the task under the date line, or "".
 * @param {unknown} raw
 */
export function scheduledTaskFromUserMessage(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/^Agent scheduled for .+:\s*\n+([\s\S]+)$/);
  return match ? String(match[1] || "").trim() : "";
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function fallbackChatTitle(raw) {
  return sanitizeChatTitle(raw) || String(raw || "").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
}

export const CHAT_GUEST_WRAP_RE = /^From\s+(.+?)\s+on\s+(Teams|iMessage):\s*/i;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * First given name from a guest @agent caller object.
 * @param {{ displayName?: string }|null|undefined} guest
 */
export function chatStarterFromGuest(guest) {
  return String(guest?.displayName || "")
    .trim()
    .split(/\s+/)[0] || "";
}

/**
 * Guest @agent first bubbles start with "From Name on Teams/iMessage:".
 * @param {unknown} raw
 */
export function starterFromGuestUserMessage(raw) {
  const s = String(raw || "").trim();
  const wrap = s.match(CHAT_GUEST_WRAP_RE);
  if (!wrap) return "";
  return String(wrap[1] || "")
    .trim()
    .split(/\s+/)[0] || "";
}

/**
 * Who the title should be attributed to.
 * JYPE always prefixes the person who started the thread.
 * Personal Agent only prefixes someone other than the folder owner. When the
 * owner writes @agent in someone's DM, the name is the router's starter, the
 * other person, because the thread is about them.
 * @param {{
 *   workspace?: string,
 *   email?: string,
 *   starter?: string,
 *   guest?: { displayName?: string }|null,
 *   firstUserMessage?: string,
 * }} [opts]
 */
export function resolveChatStarter(opts = {}) {
  const workspace = normalizeJypeWorkspace(opts.workspace);
  const email = canonicalizeEmail(opts.email);
  const fromGuest = chatStarterFromGuest(opts.guest);
  const fromMessage = starterFromGuestUserMessage(opts.firstUserMessage);
  const named = String(fromGuest || fromMessage || opts.starter || "").trim();
  if (workspace === "jype") {
    return named || jypeGivenName(email) || "";
  }
  const owner = jypeGivenName(email);
  if (!named) return "";
  if (owner && named.toLowerCase() === owner.toLowerCase()) return "";
  return named;
}

export function stripChatTitlePrefix(title, starter) {
  const t = sanitizeChatTitle(title);
  const s = String(starter || "").trim();
  if (!s || !t) return t;
  const escaped = escapeRegExp(s);
  const colon = new RegExp(`^${escaped}:\\s*`, "i");
  let next = t.replace(colon, "").trim();
  if (next !== t) {
    next = next.replace(colon, "").trim();
    next = next.replace(new RegExp(`^${escaped}\\s+`, "i"), "").trim();
  }
  return next;
}

/** Take the name out of "Teams: Name: Title". */
function stripChatTitleName(title, starter) {
  const prefix = TITLE_ROLE_PREFIXES.find((lead) => title.startsWith(lead)) || "";
  return `${prefix}${stripChatTitlePrefix(title.slice(prefix.length), starter)}`;
}

export function prefixChatTitle(title, starter) {
  const t = sanitizeChatTitle(title);
  const s = String(starter || "").trim();
  if (!s || !t) return t;
  const prefix = `${s}: `;
  if (t.toLowerCase().startsWith(prefix.toLowerCase())) return t;
  return sanitizeChatTitle(`${prefix}${t}`);
}

/**
 * Final list title: JYPE always `Name: …`. Personal Agent never `Yan:`.
 * An @agent thread in Yan's personal history keeps the other person's `Name:`.
 * A prefix stays first, as in `Teams: Name: …`. The apps swap the two on screen.
 * @param {unknown} title
 * @param {{
 *   workspace?: string,
 *   email?: string,
 *   starter?: string,
 *   guest?: { displayName?: string }|null,
 *   firstUserMessage?: string,
 * }} [opts]
 */
export function applyChatTitleStarter(title, opts = {}) {
  const resolved = resolveChatStarter(opts);
  let t = sanitizeChatTitle(title);
  const prefix = TITLE_ROLE_PREFIXES.find((lead) => t.startsWith(lead));
  if (prefix) {
    if (!resolved || ROUTER_TITLE_PREFIXES.includes(prefix)) return t;
    const bare = stripChatTitlePrefix(t.slice(prefix.length), resolved);
    return sanitizeChatTitle(`${prefix}${resolved}: ${bare}`);
  }
  if (resolved) {
    return prefixChatTitle(stripChatTitlePrefix(t, resolved), resolved);
  }
  const owner = jypeGivenName(opts.email);
  if (owner) t = stripChatTitlePrefix(t, owner);
  return t;
}

/**
 * UI list visibility. Missing or unknown values are showing.
 * Hidden threads stay on disk; listChatHistory omits them.
 * @param {unknown} raw
 * @returns {'showing'|'hidden'}
 */
export function sanitizeChatVisibility(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  return s === "hidden" ? "hidden" : "showing";
}

/**
 * Write-tab list. Missing or unknown means the file was never split.
 * @param {unknown} raw
 * @returns {'showing'|'hidden'|''}
 */
export function sanitizeWriteVisibility(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "hidden" || s === "showing") return s;
  return "";
}

/**
 * Chat tab history. `visibility` is that list.
 * @param {{ visibility?: string }|null|undefined} row
 */
export function chatShownInMain(row) {
  return sanitizeChatVisibility(row?.visibility) !== "hidden";
}

/**
 * Write tab history. An explicit writeVisibility wins.
 * An old file with no writeVisibility line stays on the old rule:
 * origin write, and not hidden.
 * @param {{ visibility?: string, writeVisibility?: string, origin?: string }|null|undefined} row
 */
export function chatShownInWrite(row) {
  const write = sanitizeWriteVisibility(row?.writeVisibility);
  if (write === "hidden") return false;
  if (write === "showing") return true;
  return (
    sanitizeChatOrigin(row?.origin) === "write" &&
    sanitizeChatVisibility(row?.visibility) !== "hidden"
  );
}

/**
 * iMessage/Teams @agent threads. Missing or unknown values are permanent.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function sanitizeChatEphemeral(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return s === "true" || s === "yes" || s === "1";
}

/**
 * A parsed ISO time, or "" when the line is missing or junk.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeChatEphemeralAt(raw) {
  const s = String(raw || "").trim();
  if (!s || Number.isNaN(Date.parse(s))) return "";
  return new Date(s).toISOString();
}

/** Role and voice values in chats saved before 2026-12-22. */
const OLD_ROLE_NAMES = { orchestrator: "router", subagent: "thread" };

/** @param {unknown} raw a role or voice value, by its old name or its new one */
function currentRoleName(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return Object.hasOwn(OLD_ROLE_NAMES, s) ? OLD_ROLE_NAMES[s] : s;
}

/**
 * router, or thread for one a router started. Anything else is omitted, and
 * so is a chat a person opened.
 * @param {unknown} raw
 * @returns {'router'|'thread'|''}
 */
function sanitizeChatRole(raw) {
  const s = currentRoleName(raw);
  if (s === "router" || s === "thread") return s;
  return "";
}

/**
 * Voice history kind. The router file is the spoken transcript and
 * the routing turn. A thread file is the thread that did the job.
 * @param {unknown} raw
 * @returns {'router'|'transcript'|'thread'|''}
 */
export function sanitizeVoiceHistory(raw) {
  const s = currentRoleName(raw);
  if (s === "router" || s === "transcript" || s === "thread") return s;
  return "";
}

/**
 * Each person's last model choice in this chat, by email. chat-models.js
 * checks a choice against the current models before it is used.
 * @param {unknown} raw object, or the JSON of one
 * @returns {Record<string, { model: string, effort: string }>}
 */
function sanitizeModelChoices(raw) {
  let rows = raw;
  if (typeof raw === "string") {
    try {
      rows = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  /** @type {Record<string, { model: string, effort: string }>} */
  const out = {};
  if (!rows || typeof rows !== "object") return out;
  for (const [email, row] of Object.entries(rows)) {
    const model = String(row?.model || "");
    const effort = String(row?.effort || "");
    if (!email.includes("@") || !/^[a-z]{1,20}$/.test(model) || !/^[a-z]{1,20}$/.test(effort)) continue;
    out[canonicalizeEmail(email)] = { model, effort };
  }
  return out;
}

/**
 * A stored Composer lock becomes Sonnet. grok becomes Opus.
 * grok-fast is a Write chat. Resume keeps that lock so Write stays pinned.
 * @param {unknown} raw
 * A scheduled chat keeps its model and effort, such as haiku:low.
 * @returns {string}
 */
function sanitizeModelLock(raw) {
  // An older lock can end in ":fast", which is ignored.
  const s = String(raw || "").trim().toLowerCase().replace(/:fast$/, "");
  if (s === "grok" || s === "grok-fast") return s === "grok-fast" ? "grok-fast" : "opus";
  if (s === "composer") return "sonnet";
  if (
    s === "opus" ||
    s === "sonnet" ||
    s === "agent" ||
    s === "agent+" ||
    s === "agent!" ||
    s === "agent$" ||
    /^[a-z]+:[a-z]+$/.test(s)
  ) {
    return s;
  }
  return "";
}

/**
 * Write chats are the only origin stored on the history file.
 * Channel delivery uses channelOrigin, not this line.
 * @param {unknown} raw
 * @returns {'write'|''}
 */
export function sanitizeChatOrigin(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return s === "write" ? "write" : "";
}

/**
 * Notebook, section, page, and batch ids. One token, no spaces.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeWriteId(raw) {
  const s = String(raw || "").trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(s)) return "";
  return s;
}

/**
 * One header token. No spaces.
 * @param {unknown} raw
 * @param {number} [max]
 */
function sanitizeHeaderToken(raw, max = 200) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > max || /\s/.test(s)) return "";
  return s;
}

/**
 * Router key. Colons stay. The whole remainder of the line is the key.
 * @param {unknown} raw
 */
function sanitizeRouterKey(raw) {
  const s = String(raw ?? "")
    .replace(/[\r\n\0]/g, "")
    .trim();
  return s;
}

/**
 * Chat a thread should schedule into. Not the delivery origin.
 * @param {unknown} raw
 */
export function sanitizeRelayOrigin(raw) {
  let src = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return null;
    try {
      src = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!src || typeof src !== "object") return null;
  const row = /** @type {Record<string, unknown>} */ (src);
  const kind = String(row.kind || "").trim();
  if (
    kind !== "teams" &&
    kind !== "imessage" &&
    kind !== "tiktok" &&
    kind !== "instagram"
  ) {
    return null;
  }
  const clip = (value) => String(value || "").trim().slice(0, 200);
  const out = {
    kind,
    chatId: clip(row.chatId),
    chat: clip(row.chat),
    to: clip(row.to),
    chatGuid: clip(row.chatGuid),
  };
  if (kind === "tiktok" || kind === "instagram") {
    out.key = clip(row.key);
    if (row.group === "1" || row.group === "0") out.group = String(row.group);
  }
  if (kind === "instagram") {
    const threadId = clip(row.threadId || row.thread);
    if (threadId) out.threadId = threadId;
  }
  if (kind === "teams" && !out.chatId && !out.to) return null;
  if (kind === "imessage" && !out.to && !out.chatGuid) return null;
  if (
    (kind === "tiktok" || kind === "instagram") &&
    !out.chatId &&
    !out.to &&
    !out.threadId
  ) {
    return null;
  }
  return out;
}

/**
 * Teams or iMessage origin stored on a thread so a restart can rebuild
 * the direct @agent prompt. One header line, clipped.
 * @param {unknown} raw
 */
export function sanitizeChannelOrigin(raw) {
  let src = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return null;
    try {
      src = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!src || typeof src !== "object") return null;
  const row = /** @type {Record<string, unknown>} */ (src);
  const kind = String(row.kind || "");
  if (kind !== "teams" && kind !== "imessage" && kind !== "tiktok" && kind !== "instagram") {
    return null;
  }
  const originRaw = row.origin;
  if (!originRaw || typeof originRaw !== "object") return null;
  const origin = /** @type {Record<string, unknown>} */ (originRaw);
  const clip = (value, max = 200) => String(value || "").trim().slice(0, max);
  const guestRaw = row.guest;
  const guest =
    guestRaw && typeof guestRaw === "object"
      ? /** @type {Record<string, unknown>} */ (guestRaw)
      : null;
  const audienceRaw = guest?.audience;
  const audience =
    audienceRaw && typeof audienceRaw === "object"
      ? /** @type {Record<string, unknown>} */ (audienceRaw)
      : null;
  const viewers = Array.isArray(audience?.viewers)
    ? audience.viewers
        .map((v) => clip(v, 80))
        .filter(Boolean)
        .slice(0, 20)
    : [];
  const storedOrigin = {
    chat: clip(origin.chat),
    chatId: clip(origin.chatId),
    to: clip(origin.to),
    handle: clip(origin.handle),
    key: clip(origin.key),
    chatGuid: clip(origin.chatGuid),
    messageGuid: clip(origin.messageGuid),
    text: clip(origin.text, 2000),
    threadPreview: clip(origin.threadPreview, 8000),
  };
  if (origin.group === "1" || origin.group === "0") storedOrigin.group = String(origin.group);
  if (typeof origin.groupName === "string") storedOrigin.groupName = clip(origin.groupName, 80);
  const threadId = clip(origin.threadId || origin.thread);
  if (threadId) storedOrigin.threadId = threadId;
  const chatType = clip(origin.chatType, 40);
  if (chatType) storedOrigin.chatType = chatType;
  if (Array.isArray(origin.members) && origin.members.length) {
    storedOrigin.members = origin.members
      .map((v) => clip(typeof v === "string" ? v : v?.name || v?.email, 80))
      .filter(Boolean)
      .slice(0, 12);
  }
  return {
    kind,
    origin: storedOrigin,
    guest: guest
      ? {
          displayName: clip(guest.displayName),
          slug: clip(guest.slug),
          ...(guest.familyAccess === true ? { familyAccess: true } : {}),
          audience: audience
            ? {
                kind: clip(audience.kind, 40),
                threadLabel: clip(audience.threadLabel),
                gradeWide: audience.gradeWide === true,
                viewers,
              }
            : null,
        }
      : null,
  };
}

/**
 * Session ids, comma-separated, no spaces.
 * @param {unknown} raw
 * @returns {string[]}
 */
function sanitizeThreadIds(raw) {
  const parts = Array.isArray(raw) ? raw : String(raw || "").split(",");
  /** @type {string[]} */
  const out = [];
  for (const part of parts) {
    const sid = sanitizeSessionId(part);
    if (!sid || out.includes(sid)) continue;
    out.push(sid);
  }
  return out;
}

/**
 * A subagent that finished, on the row its parent chat shows for it.
 * @typedef {{ sessionId: string, title: string, status: "completed"|"failed"|"cancelled" }} SubagentResult
 */

/** @param {unknown} raw @returns {SubagentResult[]} */
export function sanitizeSubagentResults(raw) {
  return (Array.isArray(raw) ? raw : []).flatMap((row) => {
    const sessionId = sanitizeSessionId(row?.sessionId);
    if (!sessionId || !["completed", "failed", "cancelled"].includes(row.status)) return [];
    return [{ sessionId, title: String(row.title || "").replace(/\s+/g, " ").trim().slice(0, 120), status: row.status }];
  });
}

/** It comes right after the sender, and above mail-from. @param {string} body */
function takeSubagentResults(body) {
  const m = body.match(/^subagent-results: (\[[^\n]*\])[ \t]*(?:\r?\n|$)/);
  if (!m) return { results: [], body };
  try {
    const results = sanitizeSubagentResults(JSON.parse(m[1]));
    return results.length ? { results, body: body.slice(m[0].length) } : { results: [], body };
  } catch {
    return { results: [], body };
  }
}

/**
 * mail-from sits on the line under a User heading. Only a real session id counts.
 * @param {unknown} raw
 * @returns {{ mailFrom: string, body: string }}
 */
function takeMailFrom(raw) {
  const text = String(raw || "");
  const m = text.match(/^mail-from:\s+(\S+)[ \t]*(?:\r?\n)*/);
  if (!m) return { mailFrom: "", body: text };
  const mailFrom = sanitizeSessionId(m[1]);
  if (!mailFrom) return { mailFrom: "", body: text };
  return { mailFrom, body: text.slice(m[0].length) };
}

/**
 * What the Resume button under an error needs. `id` names the turn that was
 * cut off, and `by` is the sender (senderKey). The rest stays on the server.
 *
 * kind: "" nothing ran, such as when the model was unavailable. "cut" the
 *   reply stopped partway, and some of its work may be done. "background" the
 *   reply is whole, and work it left running was lost.
 * choice: the model it ran on. closed: the sender moved on, so no button.
 * since: when the message first went out, in ms. threads: every agent session
 *   that worked on it, so a second resume still knows about the first attempt.
 * ui: the web page the message was sent from. Resume can be pressed on another.
 * @typedef {{
 *   id: string,
 *   by: string,
 *   kind?: "cut"|"background",
 *   choice?: { model: string, effort: string },
 *   since?: number,
 *   threads?: string[],
 *   ui?: Record<string, unknown>,
 *   closed?: true,
 * }} ResumeMark
 */

/**
 * from is the first line under a User heading: who the server says sent it.
 * A message that opens with such a line is written one row lower, as text.
 * @param {string} body
 */
function takeSender(body) {
  const m = body.match(/^from: (\{[^\n]*\})[ \t]*(?:\r?\n|$)(?:\r?\n)?/);
  if (!m) return { from: null, body };
  try {
    const from = sanitizeSender(JSON.parse(m[1]));
    return from ? { from, body: body.slice(m[0].length) } : { from: null, body };
  } catch {
    return { from: null, body };
  }
}

/**
 * @param {unknown} raw
 * @returns {ResumeMark|null}
 */
export function sanitizeResume(raw) {
  const row = /** @type {any} */ (raw);
  const id = String(row?.id || "");
  const by = String(row?.by || "");
  if (!/^[\w-]{8,80}$/.test(id) || !/^[a-f0-9]{12}$/.test(by)) return null;
  /** @type {ResumeMark} */
  const out = { id, by };
  if (row.kind === "cut" || row.kind === "background") out.kind = row.kind;
  const { model = "", effort = "" } = row.choice || {};
  if (/^[a-z]{2,20}$/.test(model) && /^[a-z]{2,20}$/.test(effort)) {
    out.choice = { model, effort };
  }
  if (Number.isFinite(row.since) && row.since > 0) out.since = row.since;
  const threads = (Array.isArray(row.threads) ? row.threads : []).filter((t) => /^\S{1,300}$/.test(t));
  if (threads.length) out.threads = threads;
  if (row.ui && typeof row.ui === "object") out.ui = row.ui;
  if (row.closed === true) out.closed = true;
  return out;
}

/** @param {ResumeMark} mark */
function resumeLine({ id, by, ...rest }) {
  return `resume: ${id} ${by}${Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : ""}`;
}

/**
 * resume sits on the line under an Assistant heading. Files saved before
 * 2026-12-22 call it retry.
 * @param {string} body
 * @returns {{ resume: ResumeMark|null, body: string }}
 */
function takeResume(body) {
  const none = { resume: null, body };
  const m = body.match(/^(?:resume|retry): ([\w-]{8,80}) ([a-f0-9]{12})(?: (\{[^\n]*\}))?[ \t]*(?:\r?\n)+/);
  if (!m) return none;
  try {
    const resume = sanitizeResume({ ...JSON.parse(m[3] || "{}"), id: m[1], by: m[2] });
    return resume ? { resume, body: body.slice(m[0].length) } : none;
  } catch {
    return none;
  }
}

/**
 * A turn that a model's safeguard stopped. It sits on the chat's line about it.
 * `id` names the turn, `by` is the sender (senderKey), and empty when they have
 * no account here. The rest after answer stays on the server.
 *
 * model: the one that stopped it. choices: what the person can answer. Empty
 *   when there is nothing to choose, as after Sonnet.
 * answer: what the person chose. skipped: they wrote something else instead.
 * kind, since, threads, ui: as in a ResumeMark. from: who the turn was for.
 * owed: the reply goes to the chat app the turn came from.
 * wake: the turn only had results of subagents, under this id.
 * @typedef {{
 *   id: string,
 *   by: string,
 *   model: string,
 *   choices: ("continue"|"stop")[],
 *   answer?: "continue"|"stop"|"skipped",
 *   kind?: "cut",
 *   since?: number,
 *   threads?: string[],
 *   ui?: Record<string, unknown>,
 *   from?: import("./message-sender.js").MessageSender,
 *   owed?: true,
 *   wake?: string,
 * }} BlockMark
 */

const BLOCK_CHOICES = ["continue", "stop"];

/**
 * @param {unknown} raw
 * @returns {BlockMark|null}
 */
export function sanitizeBlock(raw) {
  const row = /** @type {any} */ (raw);
  const id = String(row?.id || "");
  if (!/^[\w-]{8,80}$/.test(id)) return null;
  /** @type {BlockMark} */
  const out = {
    id,
    by: /^[a-f0-9]{12}$/.test(row.by) ? row.by : "",
    model: /^[a-z]{2,20}$/.test(row.model) ? row.model : "",
    choices: BLOCK_CHOICES.filter((one) => Array.isArray(row.choices) && row.choices.includes(one)),
  };
  if ([...BLOCK_CHOICES, "skipped"].includes(row.answer)) out.answer = row.answer;
  const { kind, since, threads, ui } = sanitizeResume({ ...row, by: "0".repeat(12) }) || {};
  if (kind === "cut") Object.assign(out, { kind, ...(since ? { since } : {}), ...(threads ? { threads } : {}) });
  if (ui) out.ui = ui;
  const from = row.from ? sanitizeSender(row.from) : null;
  if (from) out.from = from;
  if (row.owed === true) out.owed = true;
  if (/^[\w-]{8,80}$/.test(row.wake || "")) out.wake = row.wake;
  return out;
}

/** True while the person still has to choose. @param {BlockMark|null|undefined} mark */
export function blockIsOpen(mark) {
  return Boolean(mark?.choices?.length && !mark.answer);
}

/**
 * blocked sits on the line under an Assistant heading.
 * @param {string} body
 * @returns {{ blocked: BlockMark|null, body: string }}
 */
function takeBlock(body) {
  const none = { blocked: null, body };
  const m = body.match(/^blocked: (\{[^\n]*\})[ \t]*(?:\r?\n)+/);
  if (!m) return none;
  try {
    const blocked = sanitizeBlock(JSON.parse(m[1]));
    return blocked ? { blocked, body: body.slice(m[0].length) } : none;
  } catch {
    return none;
  }
}

/**
 * Voice, iMessage, and Teams routers stay on disk and stay off
 * the web and app chat list. A thread they started stays listed. A stale
 * list index can omit role and voice, so the title counts too. Router: alone
 * does not, because a chat about a Wi-Fi router can have that name.
 * @param {{ role?: string, voice?: string, title?: string }|null|undefined} row
 */
export function historyHidesRouterThread(row) {
  if (!row) return false;
  const role = String(row.role || "").trim().toLowerCase();
  if (role === "router") return true;
  const voice = String(row.voice || "").trim().toLowerCase();
  if (voice === "router" || voice === "transcript") return true;
  const title = String(row.title || "");
  if (title.startsWith(ROUTER_TITLE_PREFIX)) return / \((?:Teams|iMessage|TikTok|Instagram)\)$/.test(title);
  return [VOICE_ROUTER_TITLE_PREFIX, "Voice orchestrator: ", "Orchestrator: "].some((prefix) => title.startsWith(prefix));
}

/**
 * iMessage and Teams threads show iMessage: and Teams: in the chat list
 * even when the file still says Thread:. Voice threads stay Voice:.
 * @param {{ title?: string, role?: string, voice?: string, channelKind?: string }|null|undefined} row
 */
function channelThreadListTitle(row) {
  const title = String(row?.title || "");
  if (!title) return title;
  if (
    title.startsWith(VOICE_ROUTER_TITLE_PREFIX) ||
    title.startsWith(VOICE_TITLE_PREFIX)
  ) {
    return title;
  }
  const role = String(row?.role || "").trim().toLowerCase();
  const voice = String(row?.voice || "").trim().toLowerCase();
  if (role !== "thread" || voice === "thread") return title;
  const kind = String(row?.channelKind || "").trim().toLowerCase();
  if (kind !== "imessage" && kind !== "teams") return title;
  return withRoleTitlePrefix("thread", title, kind);
}

/**
 * In the JYPE list every chat is from the same group, so a row shows who sent
 * the first message and the platform, such as "Alex Teams". The saved
 * starter can be the router's, so it counts only when no sender was saved.
 * @param {{ sender?: string, channelKind?: string }} row
 * @param {string} title
 * @param {string} starter
 * @returns {{ title: string, starter: string }}
 */
function jypeListedTitle(row, title, starter) {
  const platform = ROUTER_PLATFORM_LABEL[row.channelKind];
  if (!title || !platform || title.startsWith(VOICE_TITLE_PREFIX)) return { title, starter };
  const known = String(row.sender || starter).trim();
  const name = !known || known === UNKNOWN_NAME ? "Unknown" : known.split(/\s+/)[0];
  let bare = stripLeadingRoleTitlePrefix(title);
  if (starter && bare.startsWith(`${starter}: `)) bare = bare.slice(starter.length + 2);
  if (row.channelKind === "teams" || row.channelKind === "imessage") {
    return { title: `${platform}: ${name}: ${bare}`, starter: name };
  }
  // The apps know no TikTok or Instagram prefix, so the name carries that.
  return { title: `${name} ${platform}: ${bare}`, starter: `${name} ${platform}` };
}

/**
 * The title and the name in it, as the chat list sends them. The owner's own
 * thread in a group shows the group where another thread shows a person. Only
 * the list has it: the file keeps who started the thread, and its own title.
 * The apps know no TikTok or Instagram prefix, so the name carries that.
 * @param {{ title?: string, starter?: string, groupName?: string|null, channelKind?: string, workspace?: string, sender?: string }} row
 * @returns {{ title: string, starter: string }}
 */
function listedTitle(row) {
  const title = channelThreadListTitle(row);
  const starter = String(row.starter || "");
  if (row.workspace === "jype" && row.channelKind) return jypeListedTitle(row, title, starter);
  const owner = jypeGivenName(OWNER_EMAIL);
  if (!title || typeof row.groupName !== "string" || (starter && starter !== owner)) return { title, starter };
  const prefix = TITLE_ROLE_PREFIXES.find((lead) => title.startsWith(lead)) || "";
  let bare = title.slice(prefix.length);
  if (starter && bare.startsWith(`${starter}: `)) bare = bare.slice(starter.length + 2);
  if (row.channelKind === "teams" || row.channelKind === "imessage") {
    return { title: `${prefix}${row.groupName ? `${row.groupName}: ` : ""}${bare}`, starter: row.groupName };
  }
  const label = `${row.groupName} ${ROUTER_PLATFORM_LABEL[row.channelKind]}`.trim();
  return { title: `${label}: ${bare}`, starter: label };
}

/**
 * Old list-index rows lack channelKind. Re-read a thread once so the
 * chat list can swap Thread: for iMessage: or Teams:. Rows saved before
 * 2026-12-23 lack neverRan, so a scheduled chat is read once more too. JYPE
 * rows saved before 2026-12-29 lack sender.
 * @param {object|null|undefined} row
 */
function cachedChatListRowCurrent(row) {
  if (!row) return false;
  if (!Object.hasOwn(row, "neverRan") && String(row.preview || "").startsWith("Agent scheduled for ")) {
    return false;
  }
  if (row.role === "thread" && !Object.hasOwn(row, "groupName")) return false;
  if (row.workspace === "jype" && row.channelKind && !Object.hasOwn(row, "sender")) return false;
  if (Object.prototype.hasOwnProperty.call(row, "channelKind")) return true;
  const role = String(row.role || "");
  const title = String(row.title || "");
  if (role === "thread" || title.startsWith("Subagent: ")) return false;
  return true;
}

/**
 * Hide an ephemeral thread from the UI list once it has sat idle.
 * ephemeralAt is the hide_chat_soon clock. Teams and iMessage files omit
 * that line and use updated. A later turn starts the 10 minutes again, so the
 * later of the two counts. Working sessions stay listed.
 * @param {{ sessionId?: string, ephemeral?: boolean, updated?: string, ephemeralAt?: string }|null|undefined} row
 * @param {Date} [now]
 * @param {Iterable<string>|Set<string>|undefined} workingIds
 */
export function chatHistoryIsEphemeralHidden(row, now = new Date(), workingIds) {
  if (!row?.ephemeral) return false;
  const sid = String(row.sessionId || "");
  const working =
    workingIds instanceof Set ? workingIds : new Set(workingIds || []);
  if (sid && working.has(sid)) return false;
  const clock = Math.max(
    ...[row.ephemeralAt, row.updated].map((at) => Date.parse(String(at || ""))).filter(Number.isFinite)
  );
  if (!Number.isFinite(clock)) return false;
  const t = now instanceof Date ? now.getTime() : Date.now();
  return t - clock >= EPHEMERAL_HIDE_MS;
}

/**
 * A chat that is only there for a scheduled agent whose first run has not
 * started. The scheduler saves `running` when a run starts, so the time it was
 * due does not matter. `failed` counts as run, or nobody would see the failure.
 * @param {{ scheduled?: boolean, scheduledStatus?: string, scheduledRan?: boolean }} meta
 */
function scheduledChatNeverRan(meta) {
  if (!meta.scheduled || meta.scheduledRan) return false;
  return meta.scheduledStatus === "pending" || meta.scheduledStatus === "canceled";
}

/**
 * When a personal scheduled chat leaves the Chat tab, in ms. It starts hidden,
 * and is there during its run and for 10 minutes after. 0 means it is not
 * there for a run. With keepHidden it stays out: someone hid the chat, or it was
 * scheduled as hidden. So does a JYPE one, which is hidden only for those reasons.
 * @param {object} row
 * @param {Date} now
 * @param {Set<string>|undefined} scheduledIds chats whose scheduled run is under way
 */
function scheduledShownUntil(row, now, scheduledIds) {
  if (row.keepHidden || row.workspace === "jype") return 0;
  if (scheduledIds?.has(row.sessionId)) return Infinity;
  const until = Date.parse(row.scheduledEndedAt || "") + SCHEDULED_SHOW_MS;
  return until > now.getTime() ? until : 0;
}

/**
 * The one rule for whether a person sees a thread. The chat lists use it, and
 * so does everything else that names running chats, such as the Live Activity.
 * A new kind of hidden thread belongs here. A scheduled chat that never ran is
 * hidden even when its visibility says showing. The hidden ones that
 * scheduledShownUntil lets in are never in the Write list. A run of a check
 * that repeats more than once a day is hidden whatever its header says, until
 * someone types in it in the web or iOS app.
 * @param {object|null|undefined} row a chat list row
 * @param {{ list?: "main"|"write"|"any", now?: Date, workingIds?: Iterable<string>|Set<string>, scheduledIds?: Set<string>, frequentIds?: Set<string> }} [opts]
 *   list any: seen in the Chat tab or in Write
 *   frequentIds: see frequentCheckIds in future-agents.js
 */
export function chatIsListed(row, { list = "main", now = new Date(), workingIds, scheduledIds, frequentIds } = {}) {
  if (!row || row.neverRan || isSubagentId(row.sessionId) || historyHidesRouterThread(row)) return false;
  if (frequentIds?.has(row.sessionId) && !row.appSpoke) return false;
  if (list !== "write" && scheduledShownUntil(row, now, scheduledIds)) return true;
  const shown =
    (list !== "write" && chatShownInMain(row)) || (list !== "main" && chatShownInWrite(row));
  return shown && !chatHistoryIsEphemeralHidden(row, now, workingIds);
}

/**
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   messages?: { role?: string, content?: string, at?: string, widgets?: object[] }[],
 *   startedAt?: string,
 *   updatedAt?: string,
 *   title?: string,
 *   visibility?: string,
 *   writeVisibility?: string,
 *   ephemeral?: boolean,
 *   role?: string,
 *   cursorAgent?: string,
 *   routerSession?: string,
 *   modelLock?: string,
 *   modelChoices?: Record<string, { model: string, effort: string }>,
 *   routerKey?: string,
 *   threads?: string[]|string,
 * }} opts
 */
export function formatChatHistoryMarkdown(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const messages = Array.isArray(opts?.messages) ? opts.messages : [];
  const updatedAt = isoOrNow(opts?.updatedAt);
  const startedAt = isoOrNow(
    opts?.startedAt || messages.find((m) => m?.at)?.at || updatedAt
  );
  const title = sanitizeChatTitle(opts?.title);
  const visibility = sanitizeChatVisibility(opts?.visibility);
  const writeVisibility = sanitizeWriteVisibility(opts?.writeVisibility);
  const ephemeral = sanitizeChatEphemeral(opts?.ephemeral);
  /** @type {string[]} */
  const lines = [
    "# Personal Agent chat",
    `session: ${sessionId}`,
    `email: ${email}`,
    `started: ${startedAt}`,
    `updated: ${updatedAt}`,
  ];
  if (title) lines.push(`title: ${title}`);
  // For the chat list, which only reads the top of the file.
  if (messages.some((m) => blockIsOpen(m?.blocked))) lines.push("needsAnswer: true");
  const workspace = normalizeJypeWorkspace(opts?.workspace);
  if (workspace) lines.push(`workspace: ${workspace}`);
  const starter = String(opts?.starter || "").trim();
  if (starter) lines.push(`starter: ${starter}`);
  const person = sanitizePerson(opts?.person);
  if (person) lines.push(`person: ${person}`);
  const origin = sanitizeChatOrigin(opts?.origin);
  const writePage = sanitizeWriteId(opts?.writePage);
  const writeBatch = sanitizeWriteId(opts?.writeBatch);
  if (origin) lines.push(`origin: ${origin}`);
  if (writePage) lines.push(`writePage: ${writePage}`);
  if (writeBatch) lines.push(`writeBatch: ${writeBatch}`);
  lines.push(`visibility: ${visibility}`);
  if (writeVisibility) lines.push(`writeVisibility: ${writeVisibility}`);
  if (ephemeral) {
    lines.push("ephemeral: true");
    const ephemeralAt = sanitizeChatEphemeralAt(opts?.ephemeralAt);
    if (ephemeralAt) lines.push(`ephemeralAt: ${ephemeralAt}`);
  }
  if (opts?.scheduled) {
    lines.push("scheduled: true");
    const runAt = String(opts.scheduledRunAt || "").trim();
    if (runAt) lines.push(`scheduledRunAt: ${runAt}`);
    const status = String(opts.scheduledStatus || "").trim();
    if (status) lines.push(`scheduledStatus: ${status}`);
    if (opts.scheduledRan) lines.push("scheduledRan: true");
    if (opts.scheduledEndedAt) lines.push(`scheduledEndedAt: ${opts.scheduledEndedAt}`);
    if (opts.keepHidden) lines.push("keepHidden: true");
  }
  const role = sanitizeChatRole(opts?.role);
  const appSpoke = opts?.appSpoke === true;
  const cursorAgent = sanitizeHeaderToken(opts?.cursorAgent);
  const routerSession = sanitizeSessionId(opts?.routerSession);
  const modelLock = sanitizeModelLock(opts?.modelLock);
  const routerKey = sanitizeRouterKey(opts?.routerKey);
  const threads = sanitizeThreadIds(opts?.threads);
  if (role) lines.push(`role: ${role}`);
  const voice = sanitizeVoiceHistory(opts?.voice);
  if (voice) lines.push(`voice: ${voice}`);
  if (appSpoke) lines.push("appSpoke: true");
  if (cursorAgent) lines.push(`cursorAgent: ${cursorAgent}`);
  if (routerSession) lines.push(`routerSession: ${routerSession}`);
  if (modelLock) lines.push(`modelLock: ${modelLock}`);
  const modelChoices = sanitizeModelChoices(opts?.modelChoices);
  if (Object.keys(modelChoices).length) lines.push(`modelChoices: ${JSON.stringify(modelChoices)}`);
  if (routerKey) lines.push(`routerKey: ${routerKey}`);
  const subagentOf = sanitizeSessionId(opts?.subagentOf);
  if (subagentOf) lines.push(`subagentOf: ${subagentOf}`);
  const relayOrigin = sanitizeRelayOrigin(opts?.relayOrigin);
  if (relayOrigin) lines.push(`relay: ${JSON.stringify(relayOrigin)}`);
  const channelOrigin = sanitizeChannelOrigin(opts?.channelOrigin);
  if (channelOrigin) lines.push(`channelOrigin: ${JSON.stringify(channelOrigin)}`);
  if (threads.length) lines.push(`threads: ${threads.join(",")}`);
  lines.push("");
  for (const m of messages) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const who = m.role === "assistant" ? "Assistant" : "User";
    const at = m.at ? isoOrNow(m.at) : updatedAt;
    lines.push(`## ${who} — ${at}`);
    const from = who === "User" ? sanitizeSender(m.from) : null;
    const mailFrom = who === "User" ? sanitizeSessionId(m.mailFrom) : "";
    if (from) lines.push(`from: ${JSON.stringify(from)}`, "");
    const results = who === "User" ? sanitizeSubagentResults(m.subagentResults) : [];
    if (results.length) lines.push(`subagent-results: ${JSON.stringify(results)}`);
    if (who === "User" && !mailFrom && /^\s*(?:from: \{|mail-from:|subagent-results: \[)/.test(String(m.content || ""))) lines.push("");
    if (mailFrom) {
      lines.push(`mail-from: ${mailFrom}`);
      lines.push("");
    }
    const resume = who === "Assistant" ? sanitizeResume(m.resume) : null;
    const blocked = who === "Assistant" && !resume ? sanitizeBlock(m.blocked) : null;
    const opening = String(m.content || "").trimStart();
    if (resume) lines.push(resumeLine(resume), "");
    else if (blocked) lines.push(`blocked: ${JSON.stringify(blocked)}`, "");
    // A reply that opens with such a line starts one row lower, where it is text.
    else if (who === "Assistant" && (takeResume(opening).resume || takeBlock(opening).blocked)) lines.push("");
    lines.push(messageBody(m.content));
    const fileFence = m.role === "user" ? formatChatFilesFence(m.files) : "";
    if (fileFence) {
      lines.push("");
      lines.push(fileFence);
    }
    const fences = formatWidgetsAsFences(m.widgets);
    if (fences) {
      lines.push("");
      lines.push(fences);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * @param {string} markdown
 * @returns {{
 *   session: string,
 *   email: string,
 *   started: string,
 *   updated: string,
 *   title: string,
 *   visibility: 'showing'|'hidden',
 *   writeVisibility: ''|'showing'|'hidden',
 *   ephemeral: boolean,
 *   ephemeralAt: string,
 *   preview: string,
 *   workspace: string,
 *   starter: string,
 *   person: string,
 *   scheduled: boolean,
 *   scheduledRunAt: string,
 *   scheduledStatus: string,
 *   scheduledRan: boolean,
 *   scheduledEndedAt: string,
 *   keepHidden: boolean,
 *   role: ''|'router'|'thread',
 *   cursorAgent: string,
 *   routerSession: string,
 *   modelLock: ''|'composer'|'grok'|'grok-fast',
 *   origin: ''|'write',
 *   writePage: string,
 *   writeBatch: string,
 *   routerKey: string,
 *   threads: string[],
 * }}
 */
export function parseChatHistoryMeta(markdown) {
  const text = String(markdown || "");
  // Header only, here and below. A message can hold a line like role: router.
  const header = text.split(/^## /m, 1)[0];
  const field = (key) => {
    const m = header.match(new RegExp(`^${key}:\\s+(\\S+)`, "m"));
    return m ? m[1] : "";
  };
  // Rest of the line. Colons in a key or in JSON belong to it.
  const rest = (key) => {
    const m = header.match(new RegExp(`^${key}:\\s+(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };
  const head = (...keys) => {
    for (const key of keys) {
      const m = header.match(new RegExp(`^${key}:\\s+(.+)$`, "m"));
      if (m) return m[1].trim();
    }
    return "";
  };
  const role = sanitizeChatRole(head("role"));
  const voice = sanitizeVoiceHistory(head("voice"));
  const titleMatch = text.match(/^title:\s+(.+)$/m);
  let preview = "";
  const userIdx = text.search(/^## User\b/m);
  if (userIdx >= 0) {
    const after = text.slice(userIdx);
    const body = after.split("\n").slice(1).join("\n");
    const nextHeading = body.search(/^## /m);
    const chunk = (nextHeading >= 0 ? body.slice(0, nextHeading) : body).trim();
    const mailed = takeMailFrom(takeSubagentResults(takeSender(chunk).body).body);
    const shown = splitChatMessageFiles(mailed.body.trim());
    preview = stripVoiceRecordingNote(shown.content || shown.files[0]?.name || "")
      .replace(/\s+/g, " ")
      .slice(0, PREVIEW_MAX);
  }
  return {
    session: field("session"),
    email: field("email"),
    started: field("started"),
    updated: field("updated"),
    title: currentTitlePrefix(sanitizeChatTitle(titleMatch ? titleMatch[1] : ""), role || voice),
    visibility: sanitizeChatVisibility(field("visibility")),
    writeVisibility: sanitizeWriteVisibility(field("writeVisibility")),
    ephemeral: sanitizeChatEphemeral(field("ephemeral")),
    ephemeralAt: sanitizeChatEphemeralAt(field("ephemeralAt")),
    workspace: normalizeJypeWorkspace(field("workspace")),
    starter: field("starter"),
    person: sanitizePerson(head("person")),
    scheduled: field("scheduled") === "true",
    scheduledRunAt: field("scheduledRunAt"),
    scheduledStatus: field("scheduledStatus"),
    scheduledRan: field("scheduledRan") === "true",
    scheduledEndedAt: field("scheduledEndedAt"),
    needsAnswer: field("needsAnswer") === "true",
    keepHidden: field("keepHidden") === "true",
    role,
    voice,
    appSpoke: field("appSpoke") === "true",
    cursorAgent: sanitizeHeaderToken(field("cursorAgent")),
    // The second name is what the line was called before 2026-12-22.
    routerSession: sanitizeSessionId(head("routerSession", "parentSession")),
    modelLock: sanitizeModelLock(field("modelLock")),
    modelChoices: sanitizeModelChoices(head("modelChoices")),
    origin: sanitizeChatOrigin(field("origin")),
    writePage: sanitizeWriteId(field("writePage")),
    writeBatch: sanitizeWriteId(field("writeBatch")),
    routerKey: sanitizeRouterKey(head("routerKey", "orchestratorKey")),
    relayOrigin: sanitizeRelayOrigin(rest("relay")),
    channelOrigin: sanitizeChannelOrigin(rest("channelOrigin")),
    threads: sanitizeThreadIds(head("threads", "children")),
    subagentOf: sanitizeSessionId(head("subagentOf")),
    preview,
  };
}

const MESSAGE_HEADING_RE = /^## (User|Assistant) — (.+)$/gm;

/**
 * @param {string} markdown
 * @returns {{ role: 'user'|'assistant', content: string, at: string, widgets?: object[], mailFrom?: string, from?: import("./message-sender.js").MessageSender }[]}
 */
export function parseChatHistoryMessages(markdown) {
  const text = String(markdown || "");
  /** @type {{ role: 'user'|'assistant', content: string, at: string, widgets?: object[], mailFrom?: string }[]} */
  const messages = [];
  const matches = [...text.matchAll(MESSAGE_HEADING_RE)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const who = m[1];
    const at = isoOrNow(m[2]);
    const start = (m.index || 0) + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const rawBody = text.slice(start, end).replace(/^\r?\n/, "");
    const role = who === "Assistant" ? "assistant" : "user";
    const sent = role === "user" ? takeSender(rawBody) : { from: null, body: rawBody };
    const done = role === "user" ? takeSubagentResults(sent.body) : { results: [], body: rawBody };
    const mailed = role === "user" ? takeMailFrom(done.body) : { mailFrom: "", body: rawBody };
    const failed = role === "assistant" ? takeResume(mailed.body) : { resume: null, body: mailed.body };
    const held = role === "assistant" && !failed.resume ? takeBlock(failed.body) : { blocked: null, body: failed.body };
    const body = unescapeBody(held.body.trim());
    if (role === "assistant") {
      const parsed = parseAgentReply(body);
      /** @type {{ role: 'user'|'assistant', content: string, at: string, widgets?: object[], resume?: ResumeMark, blocked?: BlockMark }} */
      const row = {
        role,
        content: stripVoiceRecordingNote(
          stripAgentSentFooter(
            parsed.content || (parsed.widgets.length ? "" : body || "(empty)")
          )
        ),
        at,
      };
      if (parsed.widgets.length) row.widgets = parsed.widgets;
      if (failed.resume) row.resume = failed.resume;
      if (held.blocked) row.blocked = held.blocked;
      messages.push(row);
    } else {
      const shown = splitChatMessageFiles(body);
      /** @type {{ role: 'user'|'assistant', content: string, at: string, files?: { name: string, mimeType: string }[], mailFrom?: string, from?: import("./message-sender.js").MessageSender, subagentResults?: SubagentResult[] }} */
      const row = {
        role,
        content:
          stripVoiceRecordingNote(shown.content) ||
          (shown.files.length ? "" : "(empty)"),
        at,
      };
      if (sent.from) row.from = sent.from;
      if (mailed.mailFrom) row.mailFrom = mailed.mailFrom;
      if (done.results.length) row.subagentResults = done.results;
      if (shown.files.length) row.files = shown.files;
      messages.push(row);
    }
  }
  return messages;
}

/**
 * @param {{
 *   email: string,
 *   currentSessionId?: string,
 *   recent?: { sessionId: string, updated: string, preview: string, title?: string, visibility?: string }[],
 * }} opts
 */
export function formatChatHistoryHint(opts) {
  const email = canonicalizeEmail(opts?.email);
  const dir = absChatDir(email, opts?.workspace, opts?.root);
  const current = sanitizeSessionId(opts?.currentSessionId);
  const recent = Array.isArray(opts?.recent) ? opts.recent : [];
  /** @type {string[]} */
  const lines = [
    "Past Personal Agent chats (text kept forever; the UI lists showing threads and can reopen them):",
    `Folder: ${dir}/  — Grep/Read when earlier chats could matter (callbacks, last time, decisions, unfinished work). Do not recap unprompted. Do not read another user's .chat-history/. Chat uploads stay in .chat-uploads for that thread.`,
    "Chat tab history is visibility. Write history is writeVisibility. Set visibility: hidden to drop a thread from the Chat tab only, or writeVisibility: hidden to drop it from Write only. Leave the other line alone. A missing writeVisibility line is an old file: leave it listed where it is listed today. Do not delete the file.",
  ];
  if (current) {
    lines.push(`This thread file: ${dir}/${current}.md`);
  }
  const others = recent.filter(
    (row) => row && sanitizeSessionId(row.sessionId) && row.sessionId !== current
  );
  if (!others.length) {
    lines.push("Older threads: none yet.");
    return lines.join("\n");
  }
  lines.push("Older threads:");
  for (const row of others.slice(0, RECENT_LIMIT)) {
    const sid = sanitizeSessionId(row.sessionId);
    const when = String(row.updated || "").trim() || "unknown";
    const label =
      sanitizeChatTitle(row.title) ||
      String(row.preview || "").trim() ||
      "(no preview)";
    const hidden =
      sanitizeChatVisibility(row.visibility) === "hidden" ? "  (hidden)" : "";
    lines.push(`- ${when}  ${sid}.md  ${label}${hidden}`);
  }
  return lines.join("\n");
}

/** A test temp dir. The repo root means the live OneDrive trees. */
function customRoot(root) {
  const explicit = String(root || "").trim();
  if (!explicit) return "";
  if (resolve(explicit) === resolve(ROOT)) return "";
  return resolve(explicit);
}

/**
 * Write beside the file, then rename over it. A kill part way leaves the old
 * text whole. The chat list and OneDrive both skip `.tmp` names.
 * @param {string} abs
 * @param {string} text
 */
export async function replaceFile(abs, text) {
  keepTestsOut(abs);
  const tmp = `${abs}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, "utf8");
    await retryCloudRead(() => rename(tmp, abs));
  } catch (err) {
    await unlink(tmp).catch(() => {});
    // OneDrive can refuse the swap. Saving the message matters more.
    if (!isTransientCloudError(err)) throw err;
    await writeFile(abs, text, "utf8");
  }
}

/** Last queued write per chat file or read-mark file. */
/** @type {Map<string, Promise<unknown>>} */
const chatFileQueues = new Map();

/**
 * Run `fn` after earlier work on the same file in this process. Every writer
 * here reads the file, changes it, and writes it back, so two at once could
 * drop messages, tear the text, or undo a new title.
 * @template T
 * @param {string} abs
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withChatFile(abs, fn) {
  const before = chatFileQueues.get(abs) || Promise.resolve();
  const run = before.then(fn);
  const settled = run.then(
    () => {},
    () => {}
  );
  chatFileQueues.set(abs, settled);
  settled.then(() => {
    if (chatFileQueues.get(abs) === settled) chatFileQueues.delete(abs);
  });
  return run;
}

/**
 * Queue a writer on the chat file its options name. A call with no valid
 * chat goes straight through, and the writer returns its own empty answer.
 * @template T
 * @param {{ email?: string, sessionId?: string, workspace?: string, root?: string }} opts
 * @param {(opts: any) => Promise<T>} write
 * @returns {Promise<T>}
 */
function queueChatWrite(opts, write) {
  const email = canonicalizeEmail(opts?.email);
  const rel = chatHistoryFileRel(email, opts?.sessionId, opts?.workspace);
  if (!email || !rel) return write(opts);
  return withChatFile(absChatFile(email, rel, opts?.workspace, opts?.root), () => write(opts));
}

function absChatDir(email, workspace, root) {
  const custom = customRoot(root);
  if (custom) return join(custom, chatHistoryDirRel(email, workspace));
  return chatHistoryAbsDir(email, workspace);
}

function absChatFile(email, rel, workspace, root) {
  const custom = customRoot(root);
  if (custom) return join(custom, rel);
  const name = String(rel || "").split("/").pop() || "";
  return join(absChatDir(email, workspace, root), isSubagentId(name) ? SUBAGENT_DIRNAME : "", name);
}

/**
 * @param {string} email
 * @param {{ workspace?: string, root?: string }|undefined} opts
 */
function chatReadFileAbs(email, opts) {
  return absChatFile(email, chatHistoryReadFileRel(email, opts?.workspace), opts?.workspace, opts?.root);
}

/**
 * Router and thread rows stay read in web and the app while every
 * message arrived from Teams, iMessage, or another agent. Typing in that
 * thread from web or the app sets appSpoke. A pin from before that flag
 * counts as the same thing, but not in JYPE, where every thread is pinned.
 * @param {{ role?: string, appSpoke?: boolean, ephemeral?: boolean, workspace?: string }|null|undefined} row
 */
export function historySkipsDelegatedUnread(row) {
  const role = row?.role;
  if (role !== "router" && role !== "thread") return false;
  if (row.appSpoke === true) return false;
  return row.ephemeral !== false || row.workspace === "jype";
}

/**
 * @param {unknown} updated
 * @param {unknown} lastRead
 * @returns {boolean}
 */
export function chatHistoryIsUnread(updated, lastRead) {
  const u = Date.parse(String(updated || ""));
  const r = Date.parse(String(lastRead || ""));
  if (!Number.isFinite(u) || !Number.isFinite(r)) return false;
  return u > r;
}

/**
 * @param {{ email: string, root?: string }} opts
 * @returns {Promise<Record<string, string>>}
 */
export async function loadChatLastReadMap(opts) {
  const email = canonicalizeEmail(opts?.email);
  if (!email) return {};
  const abs = absChatFile(email, chatHistoryReadFileRel(email, opts?.workspace), opts?.workspace, opts?.root);
  let text;
  try {
    text = await retryCloudRead(() => readFile(abs, "utf8"));
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return {};
    }
    if (isTransientCloudError(err)) return {};
    throw err;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const sid = sanitizeSessionId(key);
    const iso = String(value || "").trim();
    if (!sid || !iso || Number.isNaN(Date.parse(iso))) continue;
    out[sid] = new Date(iso).toISOString();
  }
  return out;
}

/**
 * @param {{ email: string, root?: string, map: Record<string, string> }} opts
 */
async function writeChatLastReadMap(opts) {
  const email = canonicalizeEmail(opts?.email);
  if (!email) return;
  const rel = chatHistoryReadFileRel(email, opts?.workspace);
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  keepTestsOut(abs);
  await mkdir(dirname(abs), { recursive: true });
  const map = opts?.map && typeof opts.map === "object" ? opts.map : {};
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [key, value] of Object.entries(map)) {
    const sid = sanitizeSessionId(key);
    const iso = String(value || "").trim();
    if (!sid || !iso || Number.isNaN(Date.parse(iso))) continue;
    clean[sid] = new Date(iso).toISOString();
  }
  await replaceFile(abs, `${JSON.stringify(clean, null, 2)}\n`);
}

/**
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   at?: string,
 *   root?: string,
 * }} opts
 * @returns {Promise<string|null>}
 */
export async function markChatHistoryRead(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  if (!email || !sessionId) return null;
  const at = isoOrNow(opts?.at);
  return withChatFile(chatReadFileAbs(email, opts), async () => {
    const map = await loadChatLastReadMap(opts);
    const prev = Date.parse(String(map[sessionId] || ""));
    const next = Date.parse(at);
    if (Number.isFinite(prev) && Number.isFinite(next) && prev >= next) {
      return map[sessionId];
    }
    map[sessionId] = at;
    await writeChatLastReadMap({ ...opts, email, map });
    return at;
  });
}

/**
 * First persist: lastRead matches this write so the new thread is not unread.
 * Later persist with no lastRead yet: snapshot the previous updated so the
 * new bubbles become unread without backfilling every old thread.
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   isNew: boolean,
 *   previousUpdated?: string,
 *   updatedAt: string,
 *   root?: string,
 * }} opts
 */
async function rememberChatHistoryReadOnPersist(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  if (!email || !sessionId) return;
  await withChatFile(chatReadFileAbs(email, opts), async () => {
    const map = await loadChatLastReadMap(opts);
    if (map[sessionId]) return;
    if (opts?.isNew) {
      map[sessionId] = isoOrNow(opts?.updatedAt);
    } else {
      map[sessionId] = isoOrNow(opts?.previousUpdated || opts?.updatedAt);
    }
    await writeChatLastReadMap({ ...opts, email, map });
  });
}

/**
 * Overlay live working ids onto list rows. Working wins over unread.
 * @param {{ sessionId?: string, unread?: boolean }[]} chats
 * @param {Iterable<string>|Set<string>} workingIds
 */
export function applyChatWorkingStatus(chats, workingIds) {
  const working = workingIds instanceof Set ? workingIds : new Set(workingIds || []);
  return (chats || []).map((row) => {
    const sid = String(row?.sessionId || "");
    const isWorking = Boolean(sid && working.has(sid));
    return {
      ...row,
      working: isWorking,
      unread: isWorking ? false : Boolean(row?.unread),
    };
  });
}

/**
 * Rewrite the session markdown from the committed transcript.
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   messages: { role?: string, content?: string, at?: string, widgets?: object[] }[],
 *   root?: string,
 *   title?: string,
 *   visibility?: string,
 *   writeVisibility?: string,
 *   ephemeral?: boolean,
 *   markRead?: boolean,
 * }} opts
 */
export function persistChatHistory(opts) {
  return queueChatWrite(opts, persistChatHistoryNow);
}

/**
 * Move a chat's file to another person's or workspace's folder.
 * @param {{ email: string, sessionId: string, workspace?: string, root?: string }} from
 * @param {{ email: string, workspace?: string }} to
 */
export function moveChatHistory(from, to) {
  const fileOf = ({ email, workspace }) =>
    absChatFile(email, chatHistoryFileRel(email, from.sessionId, workspace), workspace, from.root);
  return queueChatWrite(from, async () => {
    const target = fileOf(to);
    keepTestsOut(fileOf(from), target);
    await mkdir(dirname(target), { recursive: true });
    await retryCloudRead(() => rename(fileOf(from), target)).catch((err) => {
      if (err?.code !== "ENOENT") throw err;
    });
  });
}

async function persistChatHistoryNow(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const messages = Array.isArray(opts?.messages) ? opts.messages : [];
  if (!email || !sessionId || !messages.length) return null;

  const rel = chatHistoryFileRel(email, sessionId, opts?.workspace);
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  keepTestsOut(abs);
  await mkdir(dirname(abs), { recursive: true });

  let startedAt = "";
  let title = sanitizeChatTitle(opts?.title);
  const requestedVisibility = String(opts?.visibility || "").trim();
  let visibility = requestedVisibility
    ? sanitizeChatVisibility(requestedVisibility)
    : "";
  /** @type {'showing'|'hidden'|''|null} */
  let writeVisibility = null;
  let ephemeral = null;
  if (
    opts &&
    Object.prototype.hasOwnProperty.call(opts, "ephemeral") &&
    opts.ephemeral != null
  ) {
    ephemeral = sanitizeChatEphemeral(opts.ephemeral);
  }
  let previousUpdated = "";
  let isNew = false;
  let starter = String(opts?.starter || "").trim();
  let person = sanitizePerson(opts?.person);
  let scheduled = opts?.scheduled === true ? true : opts?.scheduled === false ? false : null;
  let scheduledRunAt = String(opts?.scheduledRunAt || "").trim();
  let scheduledStatus = String(opts?.scheduledStatus || "").trim();
  let scheduledRan = false;
  let scheduledEndedAt = "";
  let keepHidden = opts?.keepHidden === true;
  let keepEphemeralAt = "";
  const stampEphemeralClock = opts?.stampEphemeralClock === true;
  const provided = (key) =>
    Boolean(opts && Object.prototype.hasOwnProperty.call(opts, key));
  let role = provided("role") ? sanitizeChatRole(opts.role) : null;
  let voice = provided("voice") ? sanitizeVoiceHistory(opts.voice) : null;
  let appSpoke = provided("appSpoke") ? opts.appSpoke === true : null;
  let cursorAgent = provided("cursorAgent") ? sanitizeHeaderToken(opts.cursorAgent) : null;
  let routerSession = provided("routerSession") ? sanitizeSessionId(opts.routerSession) : null;
  let modelLock = provided("modelLock") ? sanitizeModelLock(opts.modelLock) : null;
  let modelChoices = provided("modelChoices") ? opts.modelChoices : null;
  let origin = provided("origin") ? sanitizeChatOrigin(opts.origin) : null;
  if (provided("writeVisibility")) {
    writeVisibility = sanitizeWriteVisibility(opts.writeVisibility);
  }
  let writePage = provided("writePage") ? sanitizeWriteId(opts.writePage) : null;
  let writeBatch = provided("writeBatch") ? sanitizeWriteId(opts.writeBatch) : null;
  let routerKey = provided("routerKey")
    ? sanitizeRouterKey(opts.routerKey)
    : null;
  let threads = provided("threads") ? sanitizeThreadIds(opts.threads) : null;
  let subagentOf = sanitizeSessionId(opts?.subagentOf);
  let relayOrigin = provided("relayOrigin") ? sanitizeRelayOrigin(opts.relayOrigin) : null;
  let channelOrigin = provided("channelOrigin")
    ? sanitizeChannelOrigin(opts.channelOrigin)
    : null;
  try {
    const existing = await readFile(abs, "utf8");
    const meta = parseChatHistoryMeta(existing);
    startedAt = meta.started;
    previousUpdated = meta.updated;
    if (!title) {
      // A thread moved to someone else's DM takes their name for the old one.
      title = starter && meta.starter && starter !== meta.starter
        ? stripChatTitleName(meta.title, meta.starter)
        : meta.title;
    }
    if (!visibility) visibility = meta.visibility;
    if (writeVisibility == null) writeVisibility = meta.writeVisibility;
    if (ephemeral == null) ephemeral = meta.ephemeral;
    keepEphemeralAt = meta.ephemeralAt || "";
    if (!starter) starter = meta.starter;
    if (!person) person = meta.person;
    if (scheduled == null) scheduled = meta.scheduled;
    if (!scheduledRunAt) scheduledRunAt = meta.scheduledRunAt;
    if (!scheduledStatus) scheduledStatus = meta.scheduledStatus;
    scheduledRan = meta.scheduledRan;
    scheduledEndedAt = meta.scheduledEndedAt;
    keepHidden ||= meta.keepHidden;
    if (role == null) role = meta.role;
    if (voice == null) voice = meta.voice;
    if (appSpoke == null) appSpoke = meta.appSpoke === true;
    else if (meta.appSpoke) appSpoke = true;
    if (cursorAgent == null) cursorAgent = meta.cursorAgent;
    if (routerSession == null) routerSession = meta.routerSession;
    if (modelLock == null) modelLock = meta.modelLock;
    if (modelChoices == null) modelChoices = meta.modelChoices;
    if (origin == null) origin = meta.origin;
    if (writePage == null) writePage = meta.writePage;
    if (writeBatch == null) writeBatch = meta.writeBatch;
    if (routerKey == null) routerKey = meta.routerKey;
    if (threads == null) threads = meta.threads;
    if (!subagentOf) subagentOf = meta.subagentOf;
    if (!provided("relayOrigin")) relayOrigin = meta.relayOrigin;
    if (!provided("channelOrigin")) channelOrigin = meta.channelOrigin;
  } catch {
    isNew = true;
  }
  if (role == null) role = "";
  if (voice == null) voice = "";
  if (appSpoke == null) appSpoke = false;
  if (cursorAgent == null) cursorAgent = "";
  if (routerSession == null) routerSession = "";
  if (modelLock == null) modelLock = "";
  if (origin == null) origin = "";
  if (writeVisibility == null) writeVisibility = "";
  if (isNew) {
    if (!visibility) visibility = origin === "write" ? "hidden" : "showing";
    if (!writeVisibility) {
      writeVisibility = origin === "write" ? "showing" : "hidden";
    }
  }
  if (writePage == null) writePage = "";
  if (writeBatch == null) writeBatch = "";
  if (routerKey == null) routerKey = "";
  if (threads == null) threads = [];
  const firstUser =
    messages.find(isMessageRow)?.content || "";
  starter = resolveChatStarter({
    email,
    workspace: opts?.workspace,
    starter,
    firstUserMessage: firstUser,
  });
  // A subagent has its title from the thread, and no list to tell people apart in.
  if (title && !subagentOf) {
    title = applyChatTitleStarter(title, {
      email,
      workspace: opts?.workspace,
      starter,
      firstUserMessage: firstUser,
    });
  }
  if (title && role === "thread" && voice !== "thread") {
    const kind = String(channelOrigin?.kind || "").trim().toLowerCase();
    if (kind === "imessage" || kind === "teams") {
      title = withRoleTitlePrefix("thread", title, kind);
    }
  }

  const updatedAtRaw = new Date();
  let updatedAt = updatedAtRaw.toISOString();
  if (previousUpdated) {
    const prev = Date.parse(previousUpdated);
    if (Number.isFinite(prev) && updatedAtRaw.getTime() <= prev) {
      updatedAt = new Date(prev + 1).toISOString();
    }
    // The chat keeps its place in the list, and nothing turns unread.
    if (opts?.keepUpdated && Number.isFinite(prev)) updatedAt = new Date(prev).toISOString();
  }
  if (isSubagentId(sessionId)) {
    // No list shows it, so it is never unread.
  } else if (opts?.markRead) {
    await markChatHistoryRead({
      email,
      sessionId,
      at: updatedAt,
      root: opts?.root,
      workspace: opts?.workspace,
    });
  } else {
    await rememberChatHistoryReadOnPersist({
      email,
      sessionId,
      isNew,
      previousUpdated,
      updatedAt,
      root: opts?.root,
      workspace: opts?.workspace,
    });
  }

  let ephemeralAt = "";
  if (ephemeral) {
    const requested = sanitizeChatEphemeralAt(opts?.ephemeralAt);
    if (requested) ephemeralAt = requested;
    else if (stampEphemeralClock) ephemeralAt = updatedAt;
    else ephemeralAt = keepEphemeralAt;
  }
  const markdown = formatChatHistoryMarkdown({
    email,
    sessionId,
    messages,
    startedAt,
    updatedAt,
    title,
    visibility: visibility || "showing",
    writeVisibility,
    ephemeral: Boolean(ephemeral),
    ephemeralAt,
    workspace: opts?.workspace,
    starter,
    person,
    scheduled: Boolean(scheduled),
    scheduledRunAt,
    scheduledStatus,
    scheduledRan,
    scheduledEndedAt,
    keepHidden,
    role,
    voice,
    appSpoke,
    cursorAgent,
    routerSession,
    modelLock,
    modelChoices,
    origin,
    writePage,
    writeBatch,
    routerKey,
    relayOrigin,
    channelOrigin,
    threads,
    subagentOf,
  });
  await replaceFile(abs, markdown);
  return rel;
}

/**
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   title: string,
 *   root?: string,
 * }} opts
 * @returns {Promise<string|null>}
 */
export function patchChatHistoryTitle(opts) {
  return queueChatWrite(opts, patchChatHistoryTitleNow);
}

async function patchChatHistoryTitleNow(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const title = sanitizeChatTitle(opts?.title);
  const rel = chatHistoryFileRel(email, sessionId, opts?.workspace);
  if (!email || !sessionId || !title || !rel) return null;
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  let next = text;
  if (/^title:\s+/m.test(next)) {
    next = next.replace(/^title:\s+.*$/m, `title: ${title}`);
  } else {
    next = next.replace(/^(updated:\s+\S+)\s*$/m, `$1\ntitle: ${title}`);
  }
  if (Object.prototype.hasOwnProperty.call(opts, "starter")) {
    const starter = String(opts.starter || "").trim();
    if (starter) {
      if (/^starter:\s+/m.test(next)) {
        next = next.replace(/^starter:\s+.*$/m, `starter: ${starter}`);
      } else if (/^workspace:\s+/m.test(next)) {
        next = next.replace(/^(workspace:\s+\S+)\s*$/m, `$1\nstarter: ${starter}`);
      } else if (/^title:\s+/m.test(next)) {
        next = next.replace(/^(title:\s+.*)$/m, `$1\nstarter: ${starter}`);
      } else {
        next = next.replace(/^(updated:\s+\S+)\s*$/m, `$1\nstarter: ${starter}`);
      }
    } else {
      next = next.replace(/^starter:\s+.*\r?\n/m, "");
    }
  }
  if (next === text) return title;
  await replaceFile(abs, next);
  return title;
}

/**
 * After a title rewrite, put `Name:` back (or strip `Yan:` on personal chats).
 * @param {{
 *   email?: string,
 *   sessionId?: string,
 *   workspace?: string,
 *   starter?: string,
 * }[]} rows
 * @param {string} [root]
 */
export async function reapplyChatTitleStarters(rows, root) {
  let changed = 0;
  for (const row of rows || []) {
    const email = canonicalizeEmail(row.email);
    const sessionId = sanitizeSessionId(row.sessionId);
    const workspace = normalizeJypeWorkspace(row.workspace);
    if (!email || !sessionId) continue;
    const loaded = await loadChatHistory({
      email,
      sessionId,
      workspace,
      root,
    });
    if (!loaded) continue;
    const firstUser =
      loaded.messages.find(isMessageRow)?.content ||
      loaded.preview ||
      "";
    const starter = resolveChatStarter({
      email,
      workspace,
      starter: loaded.starter || row.starter,
      firstUserMessage: firstUser,
    });
    const title = applyChatTitleStarter(loaded.title, {
      email,
      workspace,
      starter,
      firstUserMessage: firstUser,
    });
    if (!title) continue;
    if (title === loaded.title && starter === (loaded.starter || "")) {
      continue;
    }
    const patched = await patchChatHistoryTitle({
      email,
      sessionId,
      title,
      starter,
      root,
      workspace,
    });
    if (patched) changed += 1;
  }
  return changed;
}

/**
 * @param {string} text
 * @param {string} key
 * @param {string} value
 */
function upsertHeaderLine(text, key, value) {
  const line = `${key}: ${value}`;
  const re = new RegExp(`^${key}:\\s+.*$`, "m");
  if (re.test(text)) return text.replace(re, line);
  if (key === "writeVisibility" && /^visibility:\s+/m.test(text)) {
    return text.replace(/^(visibility:\s+.*)$/m, `$1\n${line}`);
  }
  if (/^title:\s+/m.test(text)) {
    return text.replace(/^(title:\s+.+)$/m, `$1\n${line}`);
  }
  return text.replace(/^(updated:\s+\S+)\s*$/m, `$1\n${line}`);
}

/**
 * list main updates visibility. list write updates writeVisibility.
 * Hiding a Chat-tab row on an old Write file pins writeVisibility showing
 * first, so that hide does not also drop the Write list.
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   visibility: string,
 *   list?: 'main'|'write',
 *   keepHidden?: boolean,
 *   root?: string,
 * }} opts
 *   keepHidden: true keeps a scheduled chat out of the list during its run too, and false ends that
 * @returns {Promise<'showing'|'hidden'|null>}
 */
export function patchChatHistoryVisibility(opts) {
  return queueChatWrite(opts, patchChatHistoryVisibilityNow);
}

async function patchChatHistoryVisibilityNow(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const requested = String(opts?.visibility || "")
    .trim()
    .toLowerCase();
  if (requested !== "hidden" && requested !== "showing") return null;
  const visibility = requested === "hidden" ? "hidden" : "showing";
  const list = opts?.list === "write" ? "write" : "main";
  const rel = chatHistoryFileRel(email, sessionId, opts?.workspace);
  if (!email || !sessionId || !rel) return null;
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  const meta = parseChatHistoryMeta(text);
  let next = text;
  if (list === "write") {
    next = upsertHeaderLine(next, "writeVisibility", visibility);
  } else {
    const writeShownNow =
      !sanitizeWriteVisibility(meta.writeVisibility) &&
      meta.origin === "write" &&
      meta.visibility !== "hidden";
    if (writeShownNow && visibility === "hidden") {
      next = upsertHeaderLine(next, "writeVisibility", "showing");
    }
    next = upsertHeaderLine(next, "visibility", visibility);
    if (typeof opts?.keepHidden === "boolean" && meta.scheduled && meta.keepHidden !== opts.keepHidden) {
      next = upsertHeaderLine(next, "keepHidden", String(opts.keepHidden));
    }
  }
  if (next === text) return visibility;
  await replaceFile(abs, next);
  return visibility;
}

/**
 * Hide a thread 10 minutes from now without moving updated.
 * The row stays put and does not turn unread.
 * @param {{ email: string, sessionId: string, workspace?: string, root?: string, at?: string }} opts
 * @returns {Promise<boolean>}
 */
export function patchChatHistoryDeferHide(opts) {
  return queueChatWrite(opts, patchChatHistoryDeferHideNow);
}

async function patchChatHistoryDeferHideNow(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const rel = chatHistoryFileRel(email, sessionId, opts?.workspace);
  if (!email || !sessionId || !rel) return false;
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return false;
    }
    throw err;
  }
  const at = isoOrNow(opts?.at);
  let next = text;
  if (/^ephemeral:\s+/m.test(next)) {
    next = next.replace(/^ephemeral:\s+.*$/m, "ephemeral: true");
  } else if (/^visibility:\s+/m.test(next)) {
    next = next.replace(/^(visibility:\s+\S+)\s*$/m, "$1\nephemeral: true");
  } else {
    return false;
  }
  if (/^ephemeralAt:\s+/m.test(next)) {
    next = next.replace(/^ephemeralAt:\s+.*$/m, `ephemeralAt: ${at}`);
  } else {
    next = next.replace(/^(ephemeral:\s+true)\s*$/m, `$1\nephemeralAt: ${at}`);
  }
  if (next === text) return true;
  await replaceFile(abs, next);
  return true;
}

/**
 * Update scheduledStatus on an existing future-agent thread. `running` also
 * leaves scheduledRan, which stays when that run is canceled later.
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   status: string,
 *   root?: string,
 *   workspace?: string,
 * }} opts
 */
export function patchChatHistoryScheduled(opts) {
  return queueChatWrite(opts, patchChatHistoryScheduledNow);
}

async function patchChatHistoryScheduledNow(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const status = String(opts?.status || "").trim();
  const rel = chatHistoryFileRel(email, sessionId, opts?.workspace);
  if (!email || !sessionId || !status || !rel) return null;
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  if (!/^scheduled:\s+true\s*$/m.test(text)) return null;
  let next;
  if (/^scheduledStatus:\s+/m.test(text)) {
    next = text.replace(/^scheduledStatus:\s+.*$/m, `scheduledStatus: ${status}`);
  } else if (/^scheduledRunAt:\s+/m.test(text)) {
    next = text.replace(/^(scheduledRunAt:\s+\S+)\s*$/m, `$1\nscheduledStatus: ${status}`);
  } else {
    next = text.replace(/^(scheduled:\s+true)\s*$/m, `$1\nscheduledStatus: ${status}`);
  }
  if (status === "running" && !parseChatHistoryMeta(text).scheduledRan) {
    next = next.replace(/^(scheduledStatus:\s+.*)$/m, "$1\nscheduledRan: true");
  }
  if (next === text) return status;
  await replaceFile(abs, next);
  return status;
}

/**
 * Save when a scheduled run ended, however it ended. The chat list counts from it.
 * @param {{ email: string, sessionId: string, workspace?: string, root?: string, at?: string }} opts
 */
export function patchChatHistoryScheduledEnd(opts) {
  return queueChatWrite(opts, async () => {
    const rel = chatHistoryFileRel(opts.email, opts.sessionId, opts.workspace);
    if (!rel) return;
    const abs = absChatFile(opts.email, rel, opts.workspace, opts.root);
    const text = await readFile(abs, "utf8");
    if (!parseChatHistoryMeta(text).scheduled) return;
    await replaceFile(abs, upsertHeaderLine(text, "scheduledEndedAt", isoOrNow(opts.at)));
  });
}

/**
 * @param {{ email: string, sessionId: string, root?: string }} opts
 * @returns {Promise<{
 *   sessionId: string,
 *   title: string,
 *   visibility: 'showing'|'hidden',
 *   ephemeral: boolean,
 *   started: string,
 *   updated: string,
 *   preview: string,
 *   messages: { role: 'user'|'assistant', content: string, at: string, widgets?: object[], mailFrom?: string }[],
 *   role: ''|'router'|'thread',
 *   cursorAgent: string,
 *   routerSession: string,
 *   modelLock: ''|'composer'|'grok'|'grok-fast',
 *   origin: ''|'write',
 *   writePage: string,
 *   writeBatch: string,
 *   routerKey: string,
 *   threads: string[],
 * }|null>}
 */
export async function loadChatHistory(opts) {
  const email = canonicalizeEmail(opts?.email);
  const sessionId = sanitizeSessionId(opts?.sessionId);
  const rel = chatHistoryFileRel(email, sessionId, opts?.workspace);
  if (!email || !sessionId || !rel) return null;
  const abs = absChatFile(email, rel, opts?.workspace, opts?.root);
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  const meta = parseChatHistoryMeta(text);
  return {
    sessionId,
    title: meta.title,
    visibility: meta.visibility,
    writeVisibility: meta.writeVisibility,
    ephemeral: meta.ephemeral,
    started: meta.started,
    updated: meta.updated,
    preview: meta.preview,
    workspace: meta.workspace || normalizeJypeWorkspace(opts?.workspace),
    starter: meta.starter,
    person: meta.person,
    scheduled: meta.scheduled,
    scheduledRunAt: meta.scheduledRunAt,
    scheduledStatus: meta.scheduledStatus,
    role: meta.role,
    voice: meta.voice,
    appSpoke: meta.appSpoke === true,
    cursorAgent: meta.cursorAgent,
    routerSession: meta.routerSession,
    modelLock: meta.modelLock,
    modelChoices: meta.modelChoices,
    origin: meta.origin,
    writePage: meta.writePage,
    writeBatch: meta.writeBatch,
    routerKey: meta.routerKey,
    relayOrigin: meta.relayOrigin,
    channelOrigin: meta.channelOrigin,
    threads: meta.threads,
    subagentOf: meta.subagentOf,
    messages: parseChatHistoryMessages(text),
  };
}

/**
 * @param {{
 *   email: string,
 *   excludeSessionId?: string,
 *   limit?: number,
 *   root?: string,
 * }} opts
 */
const CHAT_LIST_HEAD_BYTES = 20 * 1024;
// One read at a time. A handful of overlapping File Provider opens fills
// libuv's thread pool and the list never returns.
const CHAT_LIST_READ_WIDTH = 1;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry a File Provider deadlock without the process-wide CloudStorage queue.
 * The chat list reads many small headers at once. One-at-a-time is what made
 * the sidebar time out.
 * @template T
 * @param {() => Promise<T>} fn
 */
async function retryCloudRead(fn) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isTransientCloudError(err) || i === 3) throw err;
      await delay(40 * (i + 1));
    }
  }
  throw last;
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} width
 * @param {(item: T, index: number) => Promise<void>} fn
 */
async function mapPool(items, width, fn) {
  let cursor = 0;
  const runners = Math.min(width, items.length);
  await Promise.all(
    Array.from({ length: runners }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await fn(items[index], index);
      }
    })
  );
}

export function chatIndexPath(dir) {
  const key = createHash("sha1").update(dir).digest("hex").slice(0, 16);
  return join(homedir(), "Library/Application Support/yanylevin/chat-history-index", `${key}.json`);
}

/**
 * An index row saved before 2026-12-22 has the old names. Changing them here
 * saves reading every chat file from the cloud again.
 * @param {Record<string, any>} row
 */
function currentIndexRow(row) {
  if (Object.hasOwn(row, "parentSession")) {
    row.routerSession ??= row.parentSession;
    delete row.parentSession;
  }
  if (Object.hasOwn(row, "role")) row.role = sanitizeChatRole(row.role);
  row.voice = sanitizeVoiceHistory(row.voice);
  row.title = currentTitlePrefix(String(row.title || ""), row.role || row.voice);
}

/**
 * @param {string} dir
 * @returns {Promise<Map<string, { mtimeMs: number, size: number, row: object }>>}
 */
async function loadChatListIndex(dir) {
  /** @type {Map<string, { mtimeMs: number, size: number, row: object }>} */
  const map = new Map();
  try {
    const parsed = JSON.parse(await readFile(chatIndexPath(dir), "utf8"));
    const files = parsed?.files;
    if (!files || typeof files !== "object") return map;
    for (const [sessionId, entry] of Object.entries(files)) {
      if (!entry || typeof entry !== "object") continue;
      const row = /** @type {{ row?: object, mtimeMs?: number, size?: number }} */ (entry);
      if (!row.row || typeof row.row !== "object") continue;
      currentIndexRow(row.row);
      if (!Object.prototype.hasOwnProperty.call(row.row, "role")) continue;
      if (!Object.prototype.hasOwnProperty.call(row.row, "routerSession")) continue;
      if (!Object.prototype.hasOwnProperty.call(row.row, "origin")) continue;
      map.set(sessionId, {
        mtimeMs: Number(row.mtimeMs) || 0,
        size: Number(row.size) || 0,
        row: row.row,
      });
    }
  } catch {
    /* first list, or a torn index */
  }
  return map;
}

/**
 * @param {string} dir
 * @param {Map<string, { mtimeMs: number, size: number, row: object }>} map
 */
export async function saveChatListIndex(dir, map) {
  const file = chatIndexPath(dir);
  /** @type {Record<string, { mtimeMs: number, size: number, row: object }>} */
  const files = {};
  for (const [sessionId, entry] of map) files[sessionId] = entry;
  await mkdir(dirname(file), { recursive: true });
  // Two lists in this process used to share one temp name. The first rename
  // removed it, and the second rename threw ENOENT.
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ version: 1, files }));
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * @param {string} abs
 */
async function readChatListHead(abs) {
  const fh = await open(abs, "r");
  try {
    const buf = Buffer.alloc(CHAT_LIST_HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, CHAT_LIST_HEAD_BYTES, 0);
    return buf.slice(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

/** The index only speeds up the first list after a start, so a burst of changes is one write. */
const CHAT_INDEX_SAVE_GAP_MS = 30_000;

/**
 * @typedef {{ mtimeMs: number, size: number, row: object }} ChatListEntry
 * @typedef {{ sessionId: string, abs: string, name: string }} ChatListFile
 * @typedef {{ rows: object[], fileIds: string[], failed: number }} ChatListScan
 * @typedef {{
 *   entries: Map<string, ChatListEntry>|null,
 *   sorted: object[]|null,
 *   savedAt: number,
 *   saveTimer: ReturnType<typeof setTimeout>|null,
 *   running: Promise<unknown>|null,
 *   queued: Promise<ChatListScan>|null,
 * }} ChatListState
 */

/**
 * Parsed rows per chat folder. Each person and workspace has its own folder.
 * Every list still checks each file's mtime and size, because other processes
 * and OneDrive write here too.
 * @type {Map<string, ChatListState>}
 */
const chatListStates = new Map();

/** @param {string} dir */
function chatListState(dir) {
  let state = chatListStates.get(dir);
  if (!state) {
    state = {
      entries: null,
      sorted: null,
      savedAt: 0,
      saveTimer: null,
      running: null,
      queued: null,
    };
    chatListStates.set(dir, state);
  }
  return state;
}

/**
 * @param {string} dir
 * @param {ChatListState} state
 */
async function saveChatListState(dir, state) {
  state.savedAt = Date.now();
  try {
    await saveChatListIndex(dir, state.entries || new Map());
  } catch (err) {
    console.error("[chat-history] index", err);
  }
}

/**
 * @param {string} dir
 * @param {ChatListState} state
 */
async function noteChatListChanged(dir, state) {
  if (state.saveTimer) return;
  const wait = state.savedAt + CHAT_INDEX_SAVE_GAP_MS - Date.now();
  if (wait <= 0) {
    await saveChatListState(dir, state);
    return;
  }
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    void saveChatListState(dir, state);
  }, wait);
  state.saveTimer.unref?.();
}

/**
 * mtime and size per file, in order. null means that file needs its own stat.
 * @param {string} dir
 * @param {ChatListFile[]} files
 * @returns {Promise<({ mtimeMs: number, size: number }|null)[]>}
 */
async function sweepChatFiles(dir, files) {
  if (files.length < SWEEP_THREAD_MIN) return files.map(() => null);
  try {
    const out = await sweepStats(dir, files.map((file) => file.name));
    return files.map((_, i) =>
      Number.isNaN(out[i * 2]) ? null : { mtimeMs: out[i * 2], size: out[i * 2 + 1] }
    );
  } catch (err) {
    console.error("[chat-history] stat thread", err);
    return files.map(() => null);
  }
}

/**
 * @param {string} dir
 * @param {unknown} workspace
 * @param {ChatListState} state
 * @returns {Promise<ChatListScan>}
 */
async function scanChatFolder(dir, workspace, state) {
  let names;
  try {
    names = await retryCloudRead(() => readdir(dir));
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") {
      return { rows: [], fileIds: [], failed: 0 };
    }
    throw err;
  }

  /** @type {ChatListFile[]} */
  const files = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const sessionId = sanitizeSessionId(name.slice(0, -3));
    if (!sessionId) continue;
    files.push({ sessionId, abs: join(dir, name), name });
  }
  const fileIds = files.map((file) => file.sessionId);

  const indexed = isCloudStoragePath(dir);
  if (!state.entries) state.entries = indexed ? await loadChatListIndex(dir) : new Map();
  const entries = state.entries;
  let changed = false;
  let failed = 0;
  /** Rows for files that could not be read this time. */
  let fallback = false;
  /** @type {object[]} */
  const rows = [];
  /** @type {{ sessionId: string, abs: string, mtimeMs: number, size: number }[]} */
  const stale = [];

  const swept = await sweepChatFiles(dir, files);
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const prev = entries.get(file.sessionId);
    let info = swept[i];
    if (!info) {
      try {
        info = await retryCloudRead(() => stat(file.abs));
      } catch (err) {
        if (isTransientCloudError(err)) failed += 1;
        fallback = true;
        if (prev?.row) rows.push(prev.row);
        continue;
      }
    }
    if (
      prev &&
      prev.mtimeMs === info.mtimeMs &&
      prev.size === info.size &&
      cachedChatListRowCurrent(prev.row)
    ) {
      rows.push(prev.row);
      continue;
    }
    stale.push({
      sessionId: file.sessionId,
      abs: file.abs,
      mtimeMs: info.mtimeMs,
      size: info.size,
    });
  }

  await mapPool(stale, CHAT_LIST_READ_WIDTH, async (file) => {
    try {
      const text = await retryCloudRead(() => readChatListHead(file.abs));
      const meta = parseChatHistoryMeta(text);
      const jype = (meta.workspace || normalizeJypeWorkspace(workspace)) === "jype";
      const row = {
        sessionId: file.sessionId,
        title: meta.title,
        visibility: meta.visibility,
        writeVisibility: meta.writeVisibility || "",
        ephemeral: meta.ephemeral,
        ephemeralAt: meta.ephemeralAt || "",
        updated: meta.updated || new Date(file.mtimeMs).toISOString(),
        preview: meta.preview,
        started: meta.started,
        starter: meta.starter,
        workspace: meta.workspace || normalizeJypeWorkspace(workspace),
        origin: meta.origin || "",
        writePage: meta.writePage || "",
        writeBatch: meta.writeBatch || "",
        role: meta.role || "",
        voice: meta.voice || "",
        channelKind: meta.channelOrigin?.kind || "",
        // "" is a group with no name, and null is no thread of a group.
        groupName:
          meta.role === "thread" && channelOriginIsGroup(meta.channelOrigin?.kind, meta.channelOrigin?.origin)
            ? groupChatName(meta.channelOrigin.kind, meta.channelOrigin.origin)
            : null,
        // Who sent the first message. Only the JYPE list shows it.
        ...(jype && meta.channelOrigin?.kind
          ? { sender: sanitizeSender(parseChatHistoryMessages(text).find(isMessageRow)?.from)?.name || "" }
          : {}),
        appSpoke: meta.appSpoke === true,
        routerSession: meta.routerSession || "",
        neverRan: scheduledChatNeverRan(meta),
        scheduledEndedAt: meta.scheduledEndedAt,
        keepHidden: meta.keepHidden,
        ...(meta.needsAnswer ? { needsAnswer: true } : {}),
        mtimeMs: file.mtimeMs,
      };
      // The fields are slices of the 20 KB head. A copy lets that text go.
      const kept = JSON.parse(JSON.stringify(row));
      rows.push(kept);
      entries.set(file.sessionId, { mtimeMs: file.mtimeMs, size: file.size, row: kept });
      changed = true;
    } catch (err) {
      if (isTransientCloudError(err)) failed += 1;
      fallback = true;
      const prev = entries.get(file.sessionId);
      if (prev?.row) rows.push(prev.row);
    }
  });

  if (entries.size > files.length || changed) {
    const present = new Set(fileIds);
    for (const sessionId of entries.keys()) {
      if (present.has(sessionId)) continue;
      entries.delete(sessionId);
      changed = true;
    }
  }

  if (!changed && !fallback && state.sorted) {
    return { rows: state.sorted, fileIds, failed };
  }
  rows.sort(
    (a, b) =>
      Date.parse(b.updated) - Date.parse(a.updated) ||
      b.mtimeMs - a.mtimeMs ||
      a.sessionId.localeCompare(b.sessionId)
  );
  state.sorted = fallback ? null : rows;
  if (changed && indexed) await noteChatListChanged(dir, state);
  return { rows, fileIds, failed };
}

/**
 * One scan at a time per folder. A list that arrives during a scan waits for
 * the next one, never the one under way, so it always sees a file written
 * before it asked. Lists that wait together share that scan.
 * @param {string} dir
 * @param {unknown} workspace
 * @returns {Promise<ChatListScan>}
 */
function scanChatFolderShared(dir, workspace) {
  const state = chatListState(dir);
  if (state.queued) return state.queued;
  const before = state.running || Promise.resolve();
  const scan = before.then(() => {
    state.queued = null;
    const work = scanChatFolder(dir, workspace, state);
    state.running = work.then(
      () => {},
      () => {}
    );
    return work;
  });
  state.queued = scan;
  return scan;
}

/**
 * Newest first. The rows are shared with later lists, so copy before changing one.
 */
async function readChatHistoryRows(opts) {
  const email = canonicalizeEmail(opts?.email);
  const exclude = sanitizeSessionId(opts?.excludeSessionId);
  const dir = absChatDir(email, opts?.workspace, opts?.root);
  const scan = await scanChatFolderShared(dir, opts?.workspace);
  const rows = exclude ? scan.rows.filter((row) => row.sessionId !== exclude) : scan.rows;
  if (!rows.length && scan.failed && scan.fileIds.some((id) => id !== exclude)) {
    const err = new Error("chat history could not be read");
    err.status = 503;
    throw err;
  }
  return rows;
}

/**
 * @param {{ updated?: string, started?: string, mtimeMs?: number }} row
 * @returns {number}
 */
export function chatHistoryTouchMs(row) {
  const updated = Date.parse(String(row?.updated || ""));
  if (Number.isFinite(updated)) return updated;
  const started = Date.parse(String(row?.started || ""));
  if (Number.isFinite(started)) return started;
  const mtime = Number(row?.mtimeMs);
  return Number.isFinite(mtime) ? mtime : 0;
}

/**
 * Full file rows for title refresh (path included).
 * @param {{
 *   email: string,
 *   excludeSessionId?: string,
 *   root?: string,
 * }} opts
 */
export async function listChatHistoryFiles(opts) {
  const email = canonicalizeEmail(opts?.email);
  const workspace = normalizeJypeWorkspace(opts?.workspace);
  const rows = await readChatHistoryRows(opts);
  const dir = absChatDir(email, workspace, opts?.root);
  return rows.map((row) => ({
    ...row,
    email,
    workspace: row.workspace || workspace,
    path: `${dir}/${row.sessionId}.md`,
  }));
}

/**
 * @param {{
 *   email: string,
 *   excludeSessionId?: string,
 *   limit?: number,
 *   root?: string,
 * }} opts
 */
export async function listRecentChatHistory(opts) {
  const limit = Math.max(1, Math.min(40, Number(opts?.limit) || RECENT_LIMIT));
  const rows = await readChatHistoryRows(opts);
  return rows.slice(0, limit).map(
    ({ sessionId, updated, preview, title, visibility }) => ({
      sessionId,
      updated,
      preview,
      title,
      visibility,
    })
  );
}

/**
 * Full list for the past-chats UI (newest first).
 * Router threads are left out. The files stay.
 * anyList takes the threads of the Chat tab and of Write together.
 * @param {{
 *   email: string,
 *   excludeSessionId?: string,
 *   limit?: number,
 *   root?: string,
 *   now?: Date,
 *   workingIds?: Iterable<string>|Set<string>,
 *   scheduledIds?: Set<string>,
 *   frequentIds?: Set<string>,
 *   onLeaves?: (sessionId: string, at: number) => void,
 *   anyList?: boolean,
 * }} opts
 *   onLeaves: a listed chat that goes at that time, because its scheduled run ended
 */
export async function listChatHistory(opts) {
  const limit = Math.max(1, Math.min(LIST_MAX, Number(opts?.limit) || LIST_MAX));
  const originFilter = sanitizeChatOrigin(opts?.origin);
  const rows = await readChatHistoryRows(opts);
  const lastRead = await loadChatLastReadMap(opts);
  const now = opts?.now instanceof Date ? opts.now : new Date();
  const workingIds =
    opts?.workingIds instanceof Set
      ? opts.workingIds
      : new Set(opts?.workingIds || []);
  const list = opts?.anyList === true ? "any" : originFilter === "write" ? "write" : "main";
  const { scheduledIds, frequentIds } = opts;
  return rows
    .filter((row) => chatIsListed(row, { list, now, workingIds, scheduledIds, frequentIds }))
    .slice(0, limit)
    .map((row) => {
      const until = scheduledShownUntil(row, now, scheduledIds);
      if (until && until !== Infinity) opts.onLeaves?.(row.sessionId, until);
      const { title, starter } = listedTitle(row);
      /** @type {Record<string, unknown>} */
      const item = {
        sessionId: row.sessionId,
        title,
        updated: row.updated,
        preview: row.preview,
        started: row.started,
        unread: historySkipsDelegatedUnread(row)
          ? false
          : chatHistoryIsUnread(row.updated, lastRead[row.sessionId]),
      };
      // The apps style a leading "Name: " only when it is this name.
      if (starter) item.starter = starter;
      if (row.needsAnswer) item.needsAnswer = true;
      if (row.origin) item.origin = row.origin;
      if (row.writePage) item.writePage = row.writePage;
      if (row.writeBatch) item.writeBatch = row.writeBatch;
      return item;
    });
}

/**
 * @param {string} iso
 * @param {Date} [now]
 * @returns {string}
 */
export function relativeChatAge(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const ms = now.getTime() - d.getTime();
  if (ms < 60 * 1000) return "now";
  const mins = Math.floor(ms / (60 * 1000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return "";
}

/**
 * @param {Date} date
 * @param {string} timeZone
 * @returns {string}
 */
function zonedDateKey(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const pick = (type) => {
    const raw = parts.find((p) => p.type === type)?.value || "";
    const digits = raw.replace(/\D/g, "");
    return digits.padStart(type === "year" ? 4 : 2, "0");
  };
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

/**
 * Today / Yesterday / weekday buckets on Pacific calendar days.
 * Device and UTC midnight must not move a morning chat into Yesterday.
 *
 * @param {string} iso
 * @param {Date} [now]
 * @param {string} [timeZone]
 * @returns {{ key: string, label: string, showAge: boolean }}
 */
export function chatHistoryGroup(
  iso,
  now = new Date(),
  timeZone = CHAT_HISTORY_TZ
) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return { key: "older", label: "Older", showAge: false };
  }
  const that = zonedDateKey(d, timeZone);
  const today = zonedDateKey(now, timeZone);
  if (that === today) {
    return { key: "today", label: "Today", showAge: true };
  }
  const thatNoon = Date.parse(`${that}T12:00:00.000Z`);
  const todayNoon = Date.parse(`${today}T12:00:00.000Z`);
  const diffDays = Math.round((todayNoon - thatNoon) / 86400000);
  if (diffDays === 1) {
    return { key: that, label: "Yesterday", showAge: false };
  }
  if (diffDays > 1 && diffDays < 7) {
    const label = d.toLocaleDateString("en-US", {
      timeZone,
      weekday: "long",
    });
    return { key: that, label, showAge: false };
  }
  return { key: "older", label: "Older", showAge: false };
}

/**
 * @param {{ sessionId: string, updated: string }[]} chats
 * @param {Date} [now]
 * @param {string} [timeZone]
 * @returns {{ key: string, label: string, showAge: boolean, chats: typeof chats }[]}
 */
export function groupChatHistory(
  chats,
  now = new Date(),
  timeZone = CHAT_HISTORY_TZ
) {
  const list = Array.isArray(chats) ? chats : [];
  /** @type {Map<string, { key: string, label: string, showAge: boolean, chats: typeof list }>} */
  const byKey = new Map();
  /** @type {{ key: string, label: string, showAge: boolean, chats: typeof list }[]} */
  const sections = [];
  for (const chat of list) {
    const g = chatHistoryGroup(chat?.updated, now, timeZone);
    let sec = byKey.get(g.key);
    if (!sec) {
      sec = { key: g.key, label: g.label, showAge: g.showAge, chats: [] };
      byKey.set(g.key, sec);
      sections.push(sec);
    }
    sec.chats.push(chat);
  }
  return sections;
}

/**
 * @param {{ email: string, currentSessionId?: string, root?: string }} opts
 */
export async function loadChatHistoryHint(opts) {
  const email = canonicalizeEmail(opts?.email);
  const currentSessionId = sanitizeSessionId(opts?.currentSessionId);
  const recent = await listRecentChatHistory({
    email,
    excludeSessionId: currentSessionId,
    root: opts?.root,
  });
  return formatChatHistoryHint({ email, currentSessionId, recent });
}
