/**
 * Pure helpers for agent-to-agent mail.
 * No session map, no filesystem, no Cursor SDK.
 */

export const AGENT_MAIL_RULE =
  'You can mail another thread in this same workspace with message_agent. Pass sessionId and text. list_agent_threads returns session ids and titles, including threads hidden from the chat list. A mail is a user bubble. The first line is From "thread title": then a blank line, then the text. The sender session id is in the turn notes, not in the bubble. Answer by calling message_agent back to that session id. If the bubble is already the answer to what you asked, use it and stop. Mail again only when you have a new ask.';

/** Web, app, and @agent workers do the job in the thread they were given. */
export const WORKER_OWNS_THREAD =
  "Do the work in this thread. Do not follow the t3-coordinator rule. Do not spawn a T3 delegate. A subagent from the Agent tool is part of this thread and is allowed. Web, the app, @agent, @agent+, @agent!, @agent$, and @agentg stay in this thread.";

/** Routers keep their three tools. They do not add a T3 delegate layer. */
export const ORCHESTRATOR_SKIPS_T3 =
  "Do not follow the t3-coordinator rule. Do not spawn a T3 delegate. Keep start_subagent, message_agent, and list_agent_threads.";

export const ORCHESTRATOR_RULE = [
  "You route one Teams, iMessage, TikTok, or Instagram mention. You do not do the task. You do not look anything up, read files, run commands, write the answer, or post.",
  "One mention goes to one worker. Do not split it. Weather and a website in the same message is still one worker.",
  "Call message_agent with that worker's sessionId only when this mention continues that worker's job, and that worker's last work is less than 24 hours old. Do that even if the worker already finished. If it is still running, that call interrupts it. Do not start a second worker for a correction of the same job. A shared word, a person's name, or the same chat is not the same job. A different job is start_subagent once, even when a worker is recent.",
  "If every match is older than 24 hours, call start_subagent once even when the topic is the same. If nothing recent matches, call start_subagent once. The server sends the original message. Do not rewrite it. Do not pass a summary.",
  "Do not answer. Do not explain how the system would handle the ask. The worker talks to the chat.",
  ORCHESTRATOR_SKIPS_T3,
].join(" ");

/**
 * Recent iMessage or Teams lines for the router. The worker still gets the
 * longer origin block. This copy is only for choosing a worker.
 * @param {string} preview oldest-first lines, or empty when the fetch failed
 */
export function orchestratorThreadLines(preview) {
  const body = String(preview || "").trim();
  const rule =
    "Recent messages in this chat, oldest first. The last line is the newest. Read them before you pick a worker. message_agent only when these lines show this mention continues that worker's job. A shared word, a person's name, or this chat is not the same job. When the thread has moved on, start_subagent.";
  if (!body) {
    return `${rule}\nNo earlier messages were loaded. If the mention itself is not that worker's job, start_subagent.`;
  }
  return `${rule}\n${body}`;
}

const ORCHESTRATOR_TOOL_NAMES = [
  "start_subagent",
  "message_agent",
  "list_agent_threads",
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

export function unpinOrchestratorForMention(session) {
  if (!session || session.role !== "orchestrator") return false;
  session.ephemeralPinned = false;
  session.agentDeferHide = false;
  // appSpoke stays. A later mention does not erase a web or app send.
  return true;
}
