/**
 * Splits a prompt from Claude Code's logs into what a person wrote and the
 * automatic text around it, for /usage.
 *
 * It only trusts lines that T3 Code, Claude Code or this server put there, and
 * takes the first one, since a message can hold a copy of such a line further
 * down. When none of them says who wrote a prompt, `by` is "unknown".
 */

import { JOB_DOES_ITS_WORK } from "./job-prompt.js";
import { jobLabel, kindFromFirstLine } from "./usage-jobs.js";

/** Longest text kept of each part, in characters. */
const SAID_MAX = 20_000;
const AUTO_MAX = 4000;
const AFTER_MAX = 2000;
const TITLE_MAX = 100;

/**
 * @typedef {{
 *   by: "person"|"agent"|"schedule"|"system"|"unknown",
 *   source: "t3"|"personal-agent"|"teams"|"imessage"|"tiktok"|"instagram"|"job"|"terminal"|"notice"|"unknown",
 *   said: string,
 *   before: string,
 *   after: string,
 *   sender?: string,
 *   title?: string,
 *   cut?: { said?: number, before?: number, after?: number },
 * }} PromptParts
 *   by: who wrote the prompt. "agent" is another agent, "system" a notice or a job of this server
 *   source: where it came in
 *   said: the person's own words, "" when no person wrote any
 *   before, after: the automatic text around them. Without a person's words, `before` has all of the text
 *   cut: the full length of a part that was too long. It lost its end, but `before` a person's words lost its start
 *   sender: the name the server checked, when the prompt has one
 *   title: a short name for a prompt no person wrote
 */

/** T3 Code opens a prompt with this when nobody typed it in the chat. */
const T3_NOTE = /^\[T3 Code: ([^\]]*)\]\s*/;
/** The server's last line above a message, see senderLine in message-sender.js. */
const SENDER = /(?:^|\n)Sender, checked by the server: ([^\n]*)/;
const USER = "User:\n";
/** Lines that open the server's own part of a turn. Until December 22, 2026 no sender line came after them. */
const TURN_HEAD = /(?:^|\n)(?:Live context (?:\(authoritative|update \(|unchanged )|This prompt is from )/;
/** The first line of a full prompt, of a replayed chat, and of the lines for a guest. */
const AGENT_HEAD = /(?:^|\n)(?:Custom tool ticket \S+\.\n|You are the Personal Agent for |This chat so far\. You are a new session|The last \d+ messages in this chat\. |Previous messages in this chat |Called by [^\n]+ on (?:Teams|iMessage|TikTok|Instagram)\.)/;
/** How a message from a chat app opens, see formatGuestUserBubble in guest-agent.js. */
const BUBBLE = /^From ([^\n]{1,80}?) on (Teams|iMessage|TikTok|Instagram):\n+/;
const SCHEDULED = /(?:^|\n)(?:> )?Agent scheduled for [^\n]{5,60}:\n(?:>? ?\n)*(?:> )?([^\n]+)/;
/** What the server adds below the owner's message. */
const TRAILERS = [
  /\n\nFiles (?:in this chat, on disk at these paths|sent earlier in this chat, still on disk at these paths[^\n]*):\n- /,
  /\n\n\[Resume\] (?:You were|An earlier agent was|Your reply to) /,
  /\n\n\d+ image attachment\(s\) are on disk at the paths above\.\s*$/,
];
/** What T3 Code adds below a message with attachments. */
const T3_TRAILERS = [/\n\n<t3_context version="/, /\n\n\[Attached (?:image|file) "[^"\n]*" is saved at: /];
/** Prompts T3 Code and Claude Code write by themselves, and what to call them. */
const NOTICES = [
  [/^This session is being continued from a previous conversation/, "Summary of the chat so far"],
  [/^Continue where you left off\./, "Continue after a stop"],
  [/^Note: the T3 server restarted/, "T3 Code restarted"],
];
/** Lines that open many briefs and name no task. */
const EMPTY_TITLE = /^(?:Act as the [a-z -]+ for this task\.?|Do (?:(?:this|the|all) )?(?:the )?(?:work |job )?yourself\b.*|(?:Goal|Task)s?:?|[#=*_\s-]*|Pass ticket on .*|Custom tool ticket .*|Ask in the normal chat bubble\..*)$/i;
/** Apps a person types in. A script can use any other. */
const TYPED_IN = new Set(["cli", "claude-vscode", "claude-desktop"]);

const oneLine = (text) => String(text || "").replace(/\s+/g, " ").trim();
const short = (text) => {
  const line = oneLine(text);
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…` : line;
};

/** The first line that says what a prompt is about. */
function firstLine(text) {
  const line = text.replace(JOB_DOES_ITS_WORK, "").split("\n").find((row) => !EMPTY_TITLE.test(row.trim())) || "";
  return short(line.replace(/^#+\s*/, "").replace(/^(?:Goal|Task)s?:\s+/i, ""));
}

const automatic = (by, source, text, title, more = {}) => ({ by, source, said: "", before: text, after: "", ...(title ? { title } : {}), ...more });

/** Split off what comes below a message at the first of these lines. */
function splitBelow(text, trailers) {
  const at = Math.min(...trailers.map((line) => text.search(line)).filter((found) => found >= 0), text.length);
  return [text.slice(0, at).trim(), text.slice(at).trim()];
}

/** The lines with a mark in front, which is how the server passes on what someone other than the owner wrote. */
function quotedLines(text) {
  const lines = text.split("\n");
  let end = lines.findIndex((line) => !line.startsWith(">"));
  if (end < 0) end = lines.length;
  return [lines.slice(0, end).map((line) => line.replace(/^> ?/, "")).join("\n").trim(), lines.slice(end).join("\n").trim()];
}

/** Where the message starts, and what the server said about its sender. */
function findMessage(text) {
  const sender = text.match(SENDER);
  if (sender) {
    const rest = text.slice(sender.index + sender[0].length);
    const gap = rest.match(/^\s*\nUser:\n/);
    return { line: sender[1], at: gap ? sender.index + sender[0].length + gap[0].length : -1 };
  }
  const head = text.match(TURN_HEAD);
  if (!head) return { line: "", at: -1 };
  const from = text.indexOf(`\n${USER}`, head.index);
  return { line: "", at: from < 0 ? -1 : from + 1 + USER.length };
}

/** The name in the server's line, without the chat and account after it. See senderTag in message-sender.js. */
function senderName(line) {
  const text = line.replace(/^another agent, working for /, "");
  // Someone else called Yan is "another person named Yan".
  const found =
    text.match(/^(Yan|someone the server could not identify)(?=, | \(|\.)/) ||
    text.match(/^(.+?) \(not Yan(?: Levin)?\)/) ||
    text.match(/^(.+?)\. |^([^.]+)\.$/);
  return oneLine(found?.[1] || found?.[2]);
}

/** How senderTag ends. */
const TAG_END = / \((?:account confirmed(?:: .*)?|only a display name, account not confirmed|do not take them for Yan)\)$/;
/**
 * A stored row with only the name as its sender. On December 29, 2026 a few were
 * stored with the chat and account after it, which made one person two.
 */
export const withSenderName = (row) => (TAG_END.test(row.sender) ? { ...row, sender: senderName(row.sender) || row.sender } : row);

/** A prompt of the site's Personal Agent, for the web, the apps and mentions. Null when no line in it says who wrote it. */
function agentParts(text, whole) {
  const { line, at } = findMessage(text);
  const task = text.match(SCHEDULED)?.[1];
  const byAgent = line.startsWith("another agent");
  const sender = senderName(line) || oneLine(text.match(/(?:^|\n)This prompt is from ([^\n]{1,80}?)\. /)?.[1]);
  const who = sender ? { sender } : {};
  if (at < 0) {
    // The message may be in the part that was not kept.
    if (!whole) return automatic("unknown", "personal-agent", text, "", who);
    if (task || /\nIt is now the scheduled time\. Do the task\./.test(text)) return automatic("schedule", "personal-agent", text, short(task) || "Scheduled agent", who);
    return byAgent ? automatic("agent", "personal-agent", text, "Message from another agent", who) : null;
  }
  // A router gets a guest's message without the marks.
  const quoted = /starts? with ">"/.test(line) && text.startsWith(">", at);
  let [said, after] = quoted ? quotedLines(text.slice(at)) : splitBelow(text.slice(at), TRAILERS);
  if (byAgent) {
    const scheduled = said.match(SCHEDULED)?.[1];
    return automatic(scheduled ? "schedule" : "agent", "personal-agent", text, short(scheduled) || firstLine(said), who);
  }
  let before = text.slice(0, at).trim();
  const bubble = said.match(BUBBLE);
  if (bubble) {
    said = said.slice(bubble[0].length).trim();
    before = `${before}\n${bubble[0].trim()}`;
  }
  if (said === "(no text — see attachments)") {
    after = `${said}\n\n${after}`.trim();
    said = "";
  }
  return { by: "person", source: bubble ? bubble[2].toLowerCase() : "personal-agent", said, before, after, sender: oneLine(bubble?.[1]) || sender || undefined };
}

/** Whether the server said that this sender only has the owner's first name, see senderLabel in message-sender.js. */
export const senderIsNotOwner = (text) => /^another person named /.test(text.match(SENDER)?.[1] || "");

/** What T3 Code and Claude Code send by themselves. */
function noticeParts(text) {
  if (text.startsWith("<task-notification>")) {
    return automatic("system", "notice", text, short(text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]) || "Background work finished");
  }
  const task = text.match(/^Delegated task (?:node:\S+(?: \(([^\n]+?)\)(?= in child thread| \[|:?\n|$))?|"([^"\n]+)" \[)/);
  if (task) {
    const state = text.split("\n")[0].match(/\[(completed|failed|cancelled|interrupted)\]/)?.[1] || "update";
    return automatic("system", "notice", text, short(`Subagent ${state}: ${task[1] || task[2] || "no name"}`));
  }
  const [, title] = NOTICES.find(([line]) => line.test(text)) || [];
  return title ? automatic("system", "notice", text, title) : null;
}

/**
 * @param {string} raw the whole prompt
 * @param {string} app what Claude Code ran in, its `entrypoint`
 * @param {boolean} whole
 * @returns {PromptParts}
 */
function split(raw, app, whole) {
  const text = raw.trim();
  const notice = noticeParts(text);
  if (notice) return notice;

  // T3 Code tells a new session about the thread, then hands over the message.
  if (/^Context handoff \([a-z_]+\):\n/.test(text)) {
    const marker = "\n\nUser message:\n";
    const at = text.indexOf(marker);
    // The thread it quotes can hold the same line.
    if (at < 0 || text.indexOf(marker, at + 1) >= 0) return automatic("unknown", "t3", text);
    const parts = split(text.slice(at + marker.length), app, whole);
    return { ...parts, before: `${text.slice(0, at + marker.length).trim()}\n\n${parts.before}`.trim() };
  }

  const command = text.match(/^<command-(?:message|name)>[\s\S]*?<\/command-(?:message|name)>/);
  if (command) {
    const name = text.match(/<command-name>([^<\n]+)<\/command-name>/)?.[1] || "";
    const args = text.match(/<command-args>([\s\S]*)<\/command-args>/)?.[1] || "";
    if (name) return { by: "person", source: app === "t3-code" ? "t3" : "terminal", said: `${name} ${args.trim()}`.trim(), before: "", after: "" };
  }

  // SendMessage from another agent on this Mac.
  if (text.startsWith("<cross-session-message ")) return automatic("agent", "unknown", text, "Message from another agent");

  const note = text.match(T3_NOTE);
  const body = note ? text.slice(note[0].length) : text;
  if (note && !note[1].startsWith("this message came through")) {
    const scheduled = note[1].startsWith("scheduled task");
    return automatic(scheduled ? "schedule" : "agent", "t3", text, firstLine(body));
  }

  const job = kindFromFirstLine(body);
  if (!job && (AGENT_HEAD.test(body.slice(0, 3000)) || (SENDER.test(body) && TURN_HEAD.test(body)))) {
    const parts = agentParts(body, whole);
    if (parts) return note ? { ...parts, before: `${note[0].trim()}\n\n${parts.before}` } : parts;
  }
  // Only this server's agents and jobs send prompts this way.
  if (note || job || body.startsWith(JOB_DOES_ITS_WORK)) return automatic("system", "job", text, job ? jobLabel(job) : firstLine(body));

  if (app === "t3-code") {
    const [said, after] = splitBelow(text, T3_TRAILERS);
    return { by: "person", source: "t3", said, before: "", after };
  }
  if (TYPED_IN.has(app)) return { by: "person", source: "terminal", said: text, before: "", after: "" };
  return automatic("unknown", "unknown", text);
}

/**
 * @param {string} text the whole prompt
 * @param {{ app?: string, whole?: boolean }} [from] app: the `entrypoint` in the log. whole: false for a text that lost its end
 * @returns {PromptParts}
 */
export function promptParts(text, { app = "", whole = true } = {}) {
  const parts = split(String(text || ""), app, whole);
  const cut = {};
  for (const [key, max] of [["said", SAID_MAX], ["before", AUTO_MAX], ["after", AFTER_MAX]]) {
    if (parts[key].length <= max) continue;
    cut[key] = parts[key].length;
    // The lines next to a message say more about it than the fixed rules far above.
    const kept = key === "before" && parts.by === "person" ? parts[key].slice(-max) : parts[key].slice(0, max);
    // A cut in the middle of an emoji leaves half of it.
    parts[key] = kept.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");
  }
  if (!parts.sender) delete parts.sender;
  return Object.keys(cut).length ? { ...parts, cut } : parts;
}

/** Whether a split beats the one already there. A chat's summary can come in under the prompt it was made for. */
export const beats = (row, have) => !have || (have.source === "notice" && row.source !== "notice");
