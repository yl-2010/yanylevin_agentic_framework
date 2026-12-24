/**
 * Pure helpers for agent-to-agent mail.
 * No session map, no filesystem, no agent runtime.
 */

export const AGENT_MAIL_RULE =
  'You can mail another thread in this workspace with message_agent, which takes sessionId and text. list_agent_threads gives the ids and titles, hidden threads too. A mail arrives as a user bubble that starts with From "thread title":. Answer it with message_agent to the session id in the turn notes. If it already answers what you asked, use it and stop. Do not mail a thread to deliver a reply that belongs in the chat that called you.';

/** What message_agent answers when the other thread is in the middle of a turn. */
export const MAIL_WAITS =
  "mailed, but that thread is still working and reads this only when it is done. It cannot change what that work posts, or where.";

/** In the prompt of every thread that does its own work: web, the app, and one a router started. */
export const THREAD_DOES_ITS_WORK =
  "Do the work in this thread. Do not follow the t3-coordinator rule or start a T3 delegate. A subagent from the Agent tool is part of this thread and is allowed. Never start a cloud agent.";

/** The whole job of a router. The turn adds the threads, the messages, and the mention. */
export const ROUTER_RULE = [
  "You are a router. You hand one mention to a thread, and that thread does the work and answers the people itself. You do not answer, post, explain, look anything up, read files, or run commands.",
  "One mention goes to one thread, once. Do not split it. Weather and a website in the same message is still one thread.",
  "Read the recent messages before you pick.",
  "- message_agent with that thread's sessionId: only when this mention continues that thread's job, and that thread's last work is less than 24 hours old. Use it even if the thread already finished. If it is still running, the call interrupts it, which is right for a correction of the same job.",
  "- Work this person started from another chat, when it is listed: message_agent with its sessionId only when the mention is about that work, such as a correction, a new place for the result, or a stop. When several are listed, pick the one the words fit. If the mention is clearly about one of them and you cannot tell which, call start_thread with unsure true, and that thread asks. A new request gets start_thread, whatever else this person has running.",
  "- start_thread: everything else. That covers a different job, no recent match, and the case where every match is older than 24 hours, even when the topic is the same.",
  "A shared word, a person's name, or the same chat is not the same job.",
  "The server sends the original message. Do not rewrite or summarize it.",
  "Do not follow the t3-coordinator rule or start a T3 delegate.",
].join("\n");

/**
 * Recent lines of the chat, for the router. This copy is only for choosing a
 * thread.
 * @param {string} preview oldest-first lines, or empty when the fetch failed
 */
export function routerThreadLines(preview) {
  const body = String(preview || "").trim();
  if (!body) {
    return "No earlier messages were loaded. If the mention itself is not a thread's job, start_thread.";
  }
  return `Recent messages in this chat, oldest first. The last line is the newest. When the chat has moved on, start_thread.\n${body}`;
}

/**
 * For the thread of a mention that is about earlier work, when the router could
 * not tell which. It says nothing about that work, because a group can read the reply.
 */
export const UNSURE_NOTE =
  "This message is about work this person already has going, and it does not say clearly which. Ask them in one line which request they mean, and do nothing else yet. Do not start that work over, do not say anything was changed or stopped, and do not say here that they have work going in another chat.";

/**
 * For a thread whose person wrote from another chat than the one it was working for.
 * @param {{ name: string, from: string, running: boolean, steered?: boolean }} move
 *   from: the chat it was working for. running: it was still at work.
 */
export function redirectNote({ name, from, running, steered = false }) {
  const state = !running
    ? `You had finished that work when this came in, so the answer may already be in ${from}.`
    : steered
      ? "Your subagents are still running. Stop the ones this message makes useless, and leave the others."
      : "You were stopped partway, so a change on disk or a send may be half done.";
  return [
    `${name} started this work from ${from}, and wrote the message below from another chat. The chat in this prompt is now that new one, and "here" means it. This is about the same job, so keep what you have and do only what the message changes.`,
    state,
    `Send your reply to the new chat. If the message changes the work and says nothing about the place, the result still belongs in ${from}, where ${name} called you: post it there once, and confirm in one line in the new chat.`,
    "Check what you already sent before you send again. What is posted stays posted, so say that it is, never that you stopped it, and do not post the same thing twice in one chat.",
    `What each chat may see still holds. Do not mention ${from}, or anything from it, where someone who is not in it can read it.`,
  ].join(" ");
}

const ROUTER_TOOL_NAMES = [
  "start_thread",
  "start_subagent", // its name before 2026-12-22, see t3-agent-tools.js
  "message_agent",
  "list_agent_threads",
];

const BLOCKED_ROUTER_TOOL =
  /^(shell|bash|read|grep|glob|delete|write|edit|strreplace|task|webfetch|websearch|computer|await_shell|todowrite|todo_write|generateimage|generate_image)$/i;

/**
 * Custom tools arrive as prefix-name. Shell and Read are blocked.
 * An unknown wrapper name is allowed so a custom-tool envelope is not canceled.
 * @param {unknown} name
 */
export function routerToolAllowed(name) {
  const raw = String(name || "").trim();
  if (!raw) return true;
  const lower = raw.toLowerCase();
  for (const tool of ROUTER_TOOL_NAMES) {
    if (lower === tool || lower.endsWith(`-${tool}`) || lower.endsWith(`_${tool}`)) {
      return true;
    }
  }
  if (BLOCKED_ROUTER_TOOL.test(lower)) return false;
  const tail = lower.split(/[-_]/).pop() || "";
  if (BLOCKED_ROUTER_TOOL.test(tail)) return false;
  return true;
}

const STOP_SENTENCE = "If this is already the answer to what you asked, stop.";

function addId(set, id) {
  if (id == null) return;
  const text = String(id);
  if (!text) return;
  set.add(text);
}

function familyRouterId(sender) {
  if (!sender) return "";
  return sender.role === "thread" ? sender.routerSessionId : sender.sessionId;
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
    sender.role === "router" &&
    target.role === "thread" &&
    String(target.routerSessionId) === String(sender.sessionId) &&
    target.status === "running"
  );
}

export function mailFamilyIds(sender, rows) {
  const ids = new Set();
  if (!sender) return ids;
  const routerId = familyRouterId(sender);
  addId(ids, sender.sessionId);
  addId(ids, routerId);
  if (Array.isArray(sender.threadSessionIds)) {
    for (const id of sender.threadSessionIds) addId(ids, id);
  }
  addId(ids, sender.lastMailFromSessionId);

  const routerKey = routerId == null || routerId === "" ? "" : String(routerId);
  const selfKey =
    sender.sessionId == null || sender.sessionId === ""
      ? ""
      : String(sender.sessionId);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.sessionId == null || row.sessionId === "") continue;
    const sid = String(row.sessionId);
    const routerSession =
      row.routerSession == null || row.routerSession === ""
        ? ""
        : String(row.routerSession);
    const underRouter =
      routerKey !== "" && (sid === routerKey || routerSession === routerKey);
    const startedBySender = selfKey !== "" && routerSession === selfKey;
    if (underRouter || startedBySender) ids.add(sid);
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
  if (session.role === "router") return ROUTER_RULE;
  return "";
}

export function mailTurnNote(fromSessionId) {
  const id = fromSessionId == null ? "" : String(fromSessionId);
  return `This message was mailed from session ${id}. The session id is not part of the bubble. Answer with message_agent to that sessionId. ${STOP_SENTENCE}`;
}

export function incomingMailEffects(mail) {
  if (mail) return { pin: false, focus: false, channel: false };
  return { pin: true, focus: true, channel: true };
}

export function unpinRouterForMention(session) {
  if (!session || session.role !== "router") return false;
  session.ephemeralPinned = false;
  session.agentDeferHide = false;
  // appSpoke stays. A later mention does not erase a web or app send.
  return true;
}
