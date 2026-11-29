/**
 * Pure helpers for agent-to-agent mail.
 * No session map, no filesystem, no Cursor SDK.
 */

export const AGENT_MAIL_RULE =
  'You can mail another thread in this same workspace with message_agent. Pass sessionId and text. list_agent_threads returns session ids and titles, including threads hidden from the chat list. A mail is a user bubble. The first line is From "thread title": then a blank line, then the text. The sender session id is in the turn notes, not in the bubble. Answer by calling message_agent back to that session id. If the bubble is already the answer to what you asked, use it and stop. Mail again only when you have a new ask.';

export const ORCHESTRATOR_RULE = [
  "You are the orchestrator for this Teams or iMessage chat. You do not do the task. You do not look anything up, read files, run commands, or write the answer.",
  "Do the thing they named. Make a website means a subagent builds that website. Do not answer with how the system would handle it. like I can say, for example, and actually are still the job.",
  "A new job is start_subagent. Weather and a website are two jobs. Call start_subagent once for each new job. The text you pass is the job in a sentence or two. Do not tell it to explain the system, tour the code, or mail a long writeup. The server adds the chat.",
  "A later message that changes the same job is a steer. Blue website, then make it red, is message_agent to the subagent that has that website. Do that even if the subagent already finished. If it is still running, that mail interrupts it. Do not start a second subagent for a correction.",
  "On a long job, a site, a page, or a big write, call send_chat_message with one short line before you stop, like Building a site about Windows laptops, and a steer is like Switching it to Macs. Weather and other short answers skip that. Your final text is not posted, so a status you only type at the end never reaches the chat. Do not send still working with no news.",
  "Do not write the answer and send it yourself. send_chat_message before the mail is only the one-line status on a long job, and it has to start with Building, Switching, Checking, or the same kind of word, one short line, no period. The server drops anything else on a mention. A dropped send never reached the chat. The answer is the subagent's mail. Post that once. If you already sent that same answer, do not send it again. A note that you already sent it is dropped too.",
  "When a subagent mails back, call send_chat_message right away with that piece. Do not wait for the other jobs. A slower job is its own message later. Post what a person in that chat would actually send. If they mailed a memo, cut it to a few sentences or a short list. Do not add research. Do not paste the memo.",
  "The chat hears one agent doing the work. Say Building it. Do not say Subagent is building it. Do not say subagent, orchestrator, worker, or mail unless they used that word first. One word, one phrase, or one sentence has no period. Periods only when the reply is two or more sentences.",
  "send_chat_message is the only way a line reaches that chat. Never run school-teams.js send or sendIMessage.",
].join(" ");

export const SUBAGENT_LONG_WORK =
  "Long work: mail the orchestrator one short status when something new is true. Do not call send_chat_message. Your final text is not posted in the chat that mentioned @agent. Mail that text to the orchestrator. A send to a different person or chat still goes out the normal way.";

export const SUBAGENT_RULE =
  "You are the agent doing this job. You have the same tools, skills, and sends as a normal @agent. The one chat you do not post in is the thread that mentioned @agent. Do not call send_chat_message. Do not run sendIMessage or school-teams.js send into that thread. Any line that says your final text or send_chat_message goes to that chat means mail the orchestrator instead. The orchestrator posts it. A text, Teams post, or email to a different person or chat is yours to send, the same way a normal agent would. Mail the orchestrator a short confirmation after, not a second copy of that outbound text. When the task has to wait, call schedule_future_agent. It copies the Teams or iMessage chat that mentioned you, including a private DM. The later reply goes to that same chat, and a private DM stays in personal chat. Do not run future-agents.js. Do not aim a schedule at the JYPE group unless that group is the chat that mentioned you. Do the task in the mail. On a long job, mail the orchestrator a one-line update when something new is true, then mail the short result when you finish. Do not wait until the end for the only mail. Do not mail still working. Write as the one agent they talked to. Say Building it. Do not say Subagent is building it. Do not say subagent, orchestrator, worker, or mail unless they used that word first. One word, one phrase, or one sentence has no period. Periods only when the reply is two or more sentences. Match the chat. A few sentences or a short list, unless they asked for an essay, a draft, or a full page. Do not mail a briefing or a file tour. If the new mail is already the answer to what you asked, stop.";

export const ORCHESTRATOR_STEER_NOTE =
  "The orchestrator mailed a new instruction while you were still working. Treat this mail as the current task. Report back with message_agent. Do not post in the thread that mentioned @agent. A different chat is still yours to send.";

const SUBAGENT_CALLING_TELL =
  "In a Teams chat, tell Name stays in that chat unless they say iMessage. For you, that same-chat line is a mail to the orchestrator, not a send into the calling thread.";

const NORMAL_LONG_WORK =
  "Long work: send_chat_message first with a short status. Send more mid-run when new info, a change, or a useful update appears. Then a final Done. Quick answers: one reply only (that is the end of turn). On an iMessage or Teams @agent or @agentg first turn, that first status is also posted to the chat before you start the work.";

const NORMAL_CALLING_TELL =
  "In a Teams chat, tell Name stays in that chat unless they say iMessage.";

/**
 * The shared Personal Agent prompt still describes the old calling-thread
 * post. A subagent keeps every other line and only those two change.
 * @param {unknown} prompt
 */
export function adjustSubagentSystemPrompt(prompt) {
  return String(prompt || "")
    .replaceAll(NORMAL_LONG_WORK, SUBAGENT_LONG_WORK)
    .replaceAll(NORMAL_CALLING_TELL, SUBAGENT_CALLING_TELL);
}

const ORCHESTRATOR_TOOL_NAMES = [
  "start_subagent",
  "message_agent",
  "list_agent_threads",
  "send_chat_message",
];

const BLOCKED_ORCHESTRATOR_TOOL =
  /^(shell|bash|read|grep|glob|delete|write|edit|strreplace|task|webfetch|websearch|computer|await_shell|todowrite|todo_write|generateimage|generate_image)$/i;

/**
 * Custom tools arrive as prefix-name. Shell and Read are blocked.
 * An unknown wrapper name is allowed so a custom-tool envelope is not canceled.
 * @param {unknown} name
 */
export function orchestratorToolAllowed(name) {
  const raw = String(name || "").trim();
  if (!raw) return true;
  const lower = raw.toLowerCase();
  for (const tool of ORCHESTRATOR_TOOL_NAMES) {
    if (lower === tool || lower.endsWith(`-${tool}`) || lower.endsWith(`_${tool}`)) {
      return true;
    }
  }
  if (BLOCKED_ORCHESTRATOR_TOOL.test(lower)) return false;
  const tail = lower.split(/[-_]/).pop() || "";
  if (BLOCKED_ORCHESTRATOR_TOOL.test(tail)) return false;
  return true;
}

const STOP_SENTENCE = "If this is already the answer to what you asked, stop.";

function addId(set, id) {
  if (id == null) return;
  const text = String(id);
  if (!text) return;
  set.add(text);
}

function familyParentId(sender) {
  if (!sender) return "";
  return sender.role === "subagent" ? sender.parentSessionId : sender.sessionId;
}

export function formatAgentMailBubble(title, text) {
  const cleaned = String(title ?? "")
    .replaceAll('"', "'")
    .trim();
  const label = cleaned || "Chat";
  const body = String(text ?? "").trim();
  return `From "${label}":\n\n${body}`;
}

export function agentMailInterrupts(sender, target) {
  if (!sender || !target) return false;
  return (
    sender.role === "orchestrator" &&
    target.role === "subagent" &&
    String(target.parentSessionId) === String(sender.sessionId) &&
    target.status === "running"
  );
}

export function mailFamilyIds(sender, rows) {
  const ids = new Set();
  if (!sender) return ids;
  const parentId = familyParentId(sender);
  addId(ids, sender.sessionId);
  addId(ids, parentId);
  if (Array.isArray(sender.childSessionIds)) {
    for (const child of sender.childSessionIds) addId(ids, child);
  }
  addId(ids, sender.lastMailFromSessionId);

  const parentKey = parentId == null || parentId === "" ? "" : String(parentId);
  const selfKey =
    sender.sessionId == null || sender.sessionId === ""
      ? ""
      : String(sender.sessionId);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.sessionId == null || row.sessionId === "") continue;
    const sid = String(row.sessionId);
    const parentSession =
      row.parentSession == null || row.parentSession === ""
        ? ""
        : String(row.parentSession);
    const inParent =
      parentKey !== "" && (sid === parentKey || parentSession === parentKey);
    const childOfSender = selfKey !== "" && parentSession === selfKey;
    if (inParent || childOfSender) ids.add(sid);
  }
  return ids;
}

export function canMailThread(sender, target, rows) {
  if (!sender || !target) return false;
  if (String(sender.workspace || "") !== String(target.workspace || "")) {
    return false;
  }
  if (sender.mailScope !== "family") return true;
  if (target.sessionId == null || target.sessionId === "") return false;
  return mailFamilyIds(sender, rows).has(String(target.sessionId));
}

function rowWorkspace(row, senderWorkspace) {
  if (!row || row.workspace == null) return senderWorkspace;
  return String(row.workspace);
}

export function filterMailThreads(rows, sender) {
  const list = Array.isArray(rows) ? rows : [];
  if (!sender) return [];
  if (sender.mailScope !== "family") {
    const senderWorkspace = String(sender.workspace || "");
    return list.filter(
      (row) => row && rowWorkspace(row, senderWorkspace) === senderWorkspace
    );
  }
  const ids = mailFamilyIds(sender, list);
  return list.filter(
    (row) =>
      row &&
      row.sessionId != null &&
      row.sessionId !== "" &&
      ids.has(String(row.sessionId))
  );
}

export function rolePrompt(session) {
  if (!session) return "";
  if (session.role === "orchestrator") return ORCHESTRATOR_RULE;
  if (session.role === "subagent") return SUBAGENT_RULE;
  return "";
}

export function mailTurnNote(fromSessionId) {
  const id = fromSessionId == null ? "" : String(fromSessionId);
  return `This message was mailed from session ${id}. The session id is not part of the bubble. Answer with message_agent to that sessionId. ${STOP_SENTENCE}`;
}

export function orchestratorMailNote(fromSessionId) {
  const id = fromSessionId == null ? "" : String(fromSessionId);
  return `This message was mailed from session ${id}. If it is a finished piece of the job, call send_chat_message now with that piece. Do not wait for other subagents. A slower job is a separate message later. Post what a person in that chat would send. Say Building it. Do not say Subagent is building it. If the mail says subagent, orchestrator, or worker, rewrite it unless they used that word first. One sentence has no period. Periods only when you post two or more sentences. If this mail is a memo, cut it to a few sentences or a short list. Do not add research. Do not mail them back unless you have a new ask. If you tried to answer before this mail, that text was dropped and the chat has not heard it. Post this mail. Your final text is not posted.`;
}

const STATUS_LEAD =
  /^(building|making|switching|looking|checking|starting|updating|fixing|writing|drafting|reading|opening|changing|adding|working)\b/i;

const MENTION_SEND_REJECTED =
  "not sent. The chat has not heard this. You do not answer. Start the subagent and wait for its mail. A long job can send one short status like Building a site about Windows laptops, with no period.";

const RELAY_SEND_REJECTED =
  "not sent. Post the subagent mail, or a shorter cut of that same mail. Do not send a note that you already sent it. The chat has not heard the answer yet.";

const ALREADY_POSTED =
  "not sent. This turn already posted one line. Do not send another.";

const NEAR_COPY_REJECTED =
  "not sent. The chat already heard this. Do not send it again.";

/**
 * One short status on a mention, before any subagent has mailed.
 * An answer, including a progress report, is not a status.
 * @param {unknown} text
 */
export function isOrchestratorStatusLine(text) {
  const raw = String(text || "")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!raw || raw.includes("\n")) return false;
  if (raw.length > 80) return false;
  if (/[.!?]/.test(raw)) return false;
  const words = raw.split(" ").filter(Boolean);
  if (words.length < 1 || words.length > 12) return false;
  return STATUS_LEAD.test(raw);
}

/**
 * Body under the From "title" line. Empty when this is not that bubble.
 * @param {unknown} bubble
 */
export function relayMailBody(bubble) {
  const text = String(bubble || "").trim();
  const match = text.match(/^From "[^"]*":\s*\n+([\s\S]+)$/);
  return (match ? match[1] : "").trim();
}

/**
 * @param {unknown} text
 */
function longWords(text) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const word of String(text || "").toLowerCase().match(/[a-z0-9']+/g) || []) {
    if (word.length < 4) continue;
    out.add(word);
  }
  return out;
}

/**
 * A relay post has to be the mail, or a cut of it. A note about sending is not.
 * Short mails with no word of 4 letters or more are allowed through.
 * @param {unknown} text
 * @param {unknown} mailBody
 */
export function relaySendMatchesMail(text, mailBody) {
  const mail = longWords(mailBody);
  if (!mail.size) return true;
  const sent = longWords(text);
  if (!sent.size) return false;
  let hit = 0;
  for (const word of sent) if (mail.has(word)) hit += 1;
  return hit / sent.size >= 0.5;
}

/**
 * The new line repeats the last post when half of its long words are already there.
 * @param {unknown} text
 * @param {unknown} previous
 */
export function isNearCopyOfLastPost(text, previous) {
  const prev = String(previous || "").trim();
  const next = String(text || "").trim();
  if (!prev || !next) return false;
  if (prev.toLowerCase() === next.toLowerCase()) return true;
  return relaySendMatchesMail(next, prev);
}

/**
 * One post per turn. A mention can post one status. A relay posts the mail once.
 * A near-copy of the previous post in this chat is dropped.
 * @param {{ relay?: boolean, text?: unknown, mailBody?: unknown, alreadyPosted?: boolean, lastPosted?: unknown }} opts
 * @returns {{ ok: boolean, reason: string }}
 */
export function orchestratorSendDecision(opts) {
  const raw = String(opts?.text || "").trim();
  if (!raw) return { ok: false, reason: "ignored empty" };
  if (opts?.alreadyPosted) return { ok: false, reason: ALREADY_POSTED };
  if (isNearCopyOfLastPost(raw, opts?.lastPosted)) {
    return { ok: false, reason: NEAR_COPY_REJECTED };
  }
  if (!opts?.relay) {
    if (isOrchestratorStatusLine(raw)) return { ok: true, reason: "" };
    return { ok: false, reason: MENTION_SEND_REJECTED };
  }
  const mailBody = String(opts?.mailBody || "").trim();
  if (!mailBody || relaySendMatchesMail(raw, mailBody)) {
    return { ok: true, reason: "" };
  }
  return { ok: false, reason: RELAY_SEND_REJECTED };
}

/**
 * Appended to the first mail a subagent sees. The recent lines are for tone
 * and length. Empty when this is not a Teams or iMessage job.
 * @param {unknown} platform
 * @param {unknown} preview
 */
export function channelAnswerNote(platform, preview) {
  const where = platform === "imessage" ? "iMessage" : platform === "teams" ? "Teams" : "";
  if (!where) return "";
  const clipped = String(preview || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8)
    .join("\n");
  const lines = [
    `The orchestrator will post this in ${where}. You do not send it. A different chat is still yours to send. Match that chat.`,
    "A few sentences, or a short list. Write long only if they asked for an essay, a draft, or a full page.",
    "Mail back only the text that should be posted. Not a briefing and not a tour of files.",
    "Write as the one agent they talked to. Say Building it. Do not say Subagent is building it. Do not say subagent, orchestrator, worker, or mail unless they used that word first.",
    "One word, one phrase, or one sentence has no period. Periods only when the reply is two or more sentences.",
  ];
  if (clipped) {
    lines.push(
      "Recent messages, oldest first. The last line is the newest. Use them for tone and length. Do not answer a different question than the task."
    );
    lines.push(clipped);
  }
  return lines.join("\n");
}

export function incomingMailEffects(mail) {
  if (mail) return { pin: false, focus: false, channel: false };
  return { pin: true, focus: true, channel: true };
}

export function unpinOrchestratorForMention(session) {
  if (!session || session.role !== "orchestrator") return false;
  session.ephemeralPinned = false;
  session.agentDeferHide = false;
  return true;
}
