/**
 * Reads Claude Code's own session logs (~/.claude/projects/**.jsonl) and hands
 * back what ran on the Claude plan: one row per API message, one per prompt,
 * one per chat title, what a session started, see claude-log-links.js, what the
 * person wrote in each prompt, see prompt-parts.js, and who sent what to which
 * agent, see usage-attribution.js.
 *
 * Claude Code writes which credential each request used. "login" is the
 * claude.ai plan. A request on an API key or a cloud provider is not plan use
 * and is left out, and so is a session another account owned. Claude models run
 * through any other app never write these logs, so they are never counted.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { startedIds } from "./claude-log-links.js";
import { beats, promptParts } from "./prompt-parts.js";
import { askBeats, askOf, messageKey } from "./usage-attribution.js";

export const CLAUDE_PROJECTS = join(homedir(), ".claude", "projects");
const PROMPT_MAX = 2000;
const CHUNK_BYTES = 8 * 1024 * 1024;
const NEWLINE = 0x0a;

/** Raise this when a line gives a new kind of row. Every log is then read once more, and the server drops what it has. */
const READER = 3;

/**
 * `start` is the first prompt in a subagent's file. `open` holds the calls that
 * start other threads and have no answer yet, with when each was made. `sent`
 * is the last request in a file of model calls, whose answer has the usage.
 * `ask` is the message a subagent works on, or in a chat the newest one that came
 * in during a run. `last` is the time of the newest line.
 * @typedef {{ offset: number, reader?: number, route?: string, owner?: string, prompt?: string, title?: string, named?: boolean, start?: string, ask?: string, last?: string, router?: boolean, sent?: { model: string, effort: string }, open?: import("./claude-log-links.js").OpenCalls }} FileMark
 */

/**
 * The repo in a workspace path whose slashes were turned into dashes.
 * @param {string} folderName
 * @param {string} [home]
 * @param {(path: string) => boolean} [exists]
 */
export function projectRepo(folderName, home = homedir(), exists = existsSync) {
  const name = String(folderName || "");
  if (!name || name === "empty-window" || /^\d+$/.test(name) || /^var-folders-/i.test(name)) return "temp";
  const prefix = `Users-${basename(home)}-`;
  if (!name.startsWith(prefix) && name !== `Users-${basename(home)}`) return "Other";
  let rest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
  rest = rest.replace(/-[0-9a-f]{16,}$/i, "");
  if (!rest) return "temp";
  const parts = rest.split("-");
  let current = home;
  let i = 0;
  while (i < parts.length) {
    let found = -1;
    for (let j = parts.length; j > i; j--) {
      const candidate = join(current, parts.slice(i, j).join("-"));
      if (exists(candidate)) {
        found = j;
        break;
      }
    }
    if (found < 0) break;
    current = join(current, parts.slice(i, found).join("-"));
    i = found;
  }
  if (current === home) return "Other";
  let dir = current;
  while (dir.startsWith(home)) {
    if (exists(join(dir, ".git"))) return basename(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return basename(current);
}

/** Folders that hold tests and scratch work. A repo in one is not a project. */
const TEMP = /^(\/private)?\/(tmp|var\/folders)(\/|$)|\/\.t3(-agent)?\/scratch(\/|$)/;

/**
 * The repo a folder belongs to. A worktree or a scratch copy counts as its repo.
 * @param {string} cwd
 * @param {string} [home]
 */
export function projectOf(cwd, home = homedir()) {
  const path = String(cwd || "");
  if (!path) return "Other";
  const worktree = path.match(/\/\.t3\/worktrees\/([^/]+)/);
  if (worktree) return worktree[1];
  // Claude Code's scratch folder is /private/tmp/claude-<uid>/<project path with dashes>/<session>.
  const scratch = path.match(/\/claude-\d+\/-([^/]+)/);
  if (scratch) return scratch[1].match(/--t3-worktrees-(.+?)-(?:t3-[0-9a-f]{8}|main)(?:-|$)/)?.[1] || projectRepo(scratch[1], home);
  if (path === home) return "Home folder";
  for (let dir = path; dir !== dirname(dir); dir = dirname(dir)) {
    const git = join(dir, ".git");
    if (!existsSync(git)) continue;
    const main = statSync(git).isDirectory() ? null : readFileSync(git, "utf8").match(/gitdir:\s*(.+?)\/\.git\/worktrees\//);
    const repo = main ? main[1] : dir;
    return TEMP.test(repo) ? "temp" : basename(repo);
  }
  if (TEMP.test(path)) return "temp";
  const gone = path.startsWith(`${home}/github/`) ? path.slice(home.length + 8).split("/")[0] : "";
  return gone || basename(path) || "Other";
}

/** All the text a prompt line holds. Tool results and reminders are not prompts. */
function wholeText(row) {
  return row?.type !== "user" || row.isMeta || row.isSidechain || row.toolUseResult ? "" : textOf(row.message?.content);
}

/** The text in a message, "" for a tool result. */
function textOf(content) {
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((part) => part?.type === "tool_result")) return "";
    text = content.map((part) => (part?.type === "text" ? part.text : "")).filter(Boolean).join("\n");
  }
  return text.trim();
}

/** What Yan typed or sent. Notices and compaction summaries are not prompts. */
export function promptText(row) {
  const text = wholeText(row);
  if (/^(\[Request interrupted|This session is being continued from a previous|<local-command|<command-name>|<task-notification)/.test(text)) return "";
  return text.length > PROMPT_MAX ? text.slice(0, PROMPT_MAX) : text;
}

/** Lines Claude Code logs for itself. Only /compact makes a call of its own. */
const LOCAL = /^(\[Request interrupted|<local-command|<command-name>(?!\/compact<))/;

/** Who wrote a prompt and what, for the notices too, since their answers are use. */
function partsRows(row, session) {
  const text = row.promptId ? wholeText(row) : "";
  if (!text || LOCAL.test(text)) return [];
  const parts = promptParts(text, { app: row.entrypoint });
  return [
    { t: "parts", id: row.promptId, at: row.timestamp, ...parts },
    { t: "ask", id: row.promptId, at: row.timestamp, session, ...askOf(text, parts) },
  ];
}

/** Who a message in a subagent's log can be from, after its first one. */
const FROM_AGENT = new Set(["coordinator", "peer"]);

/** A prompt a subagent of Claude Code got. Its words stay out, since another agent wrote them. */
function subagentAsk(row, mark, { session, agent }) {
  if (row.toolUseResult || (mark.ask && !FROM_AGENT.has(row.origin?.kind)) || !row.uuid) return null;
  const first = mark.ask ? {} : { ...(agent.call ? { call: agent.call } : {}) };
  mark.ask = `${agent.id}|${row.uuid}`;
  return { t: "ask", id: mark.ask, at: row.timestamp, session, agent: agent.id, ...(agent.up ? { up: agent.up } : {}), ...first, by: "agent" };
}

/**
 * A message that came in while the agent was at work. Claude Code logs it under
 * the prompt it was on, once the agent gets it, with the time it was sent.
 */
function midRunRows(row, mark, { session, agent }) {
  const { prompt, commandMode, origin, source_uuid: source, timestamp } = row.attachment;
  const byAgent = FROM_AGENT.has(origin?.kind);
  if (commandMode !== "prompt" && !byAgent) return [];
  const text = typeof prompt === "string" ? prompt.trim() : textOf(prompt).trim();
  const sentAt = timestamp || row.timestamp;
  const at = mark.last > sentAt ? mark.last : sentAt;
  const uuid = source || row.uuid;
  if (!text || !uuid || LOCAL.test(text)) return [];
  const when = { at, ...(at === sentAt ? {} : { sentAt }), session };
  if (agent) {
    mark.ask = `${agent.id}|${uuid}`;
    return [{ t: "ask", id: mark.ask, ...when, agent: agent.id, ...(agent.up ? { up: agent.up } : {}), by: "agent", mid: true }];
  }
  const parts = promptParts(text, { app: row.entrypoint });
  if (parts.source === "notice") return [];
  if (byAgent) Object.assign(parts, { by: "agent", said: "", before: parts.before || parts.said });
  mark.ask = uuid;
  return [{ t: "parts", id: uuid, at, ...parts }, { t: "ask", id: uuid, ...when, ...askOf(text, parts), mid: true }];
}

/** Tools that start or prompt another agent, and the one only a router has. */
const SENDS = /^(?:Agent|Task|Workflow)$|__(?:delegate_task|t3_thread_launch|create_threads|t3_thread_send|run_subagent|message_subagent)$/;
const ROUTES = /__start_thread$/;

/** What an assistant line sent to other agents. */
function sentRows(row, mark, { session, agent }) {
  const rows = [];
  for (const part of Array.isArray(row.message?.content) ? row.message.content : []) {
    if (part?.type !== "tool_use") continue;
    if (ROUTES.test(part.name) && !mark.router) {
      mark.router = true;
      rows.push({ t: "router", id: session });
    }
    if (!SENDS.test(part.name)) continue;
    const key = agent || !part.name.includes("__") ? "" : messageKey(part.input?.task || part.input?.message || part.input?.prompt || part.input?.text);
    const ask = mark.ask || mark.prompt;
    rows.push({ t: "sent", id: part.id, at: row.timestamp, session, ...(agent ? { agent: agent.id } : {}), ...(ask ? { ask } : {}), ...(key ? { key } : {}) });
  }
  return rows;
}

const count = (value) => (Number(value) > 0 ? Math.round(Number(value)) : 0);

/** @returns {object|null} the row for one assistant line, or null when no request was made */
export function callRow(row, mark, session, projectName, agent = null) {
  const message = row?.message;
  const usage = message?.usage;
  if (row?.type !== "assistant" || !usage || !message.id || !message.model || message.model === "<synthetic>") return null;
  const made = usage.cache_creation || {};
  const w1 = count(made.ephemeral_1h_input_tokens);
  const w5 = count(usage.cache_creation_input_tokens) - w1;
  return {
    t: "call",
    id: message.id,
    at: row.timestamp,
    session,
    prompt: mark.prompt || "",
    // Claude Code logs a subagent under the chat's newest prompt, which can be for another job.
    ...(mark.start && mark.start !== mark.prompt ? { by: mark.start } : {}),
    ...(agent ? { agent: agent.id } : {}),
    ...(mark.ask ? { ask: mark.ask } : {}),
    model: message.model,
    effort: row.effort || "",
    ...(usage.speed === "fast" ? { fast: true } : {}),
    project: projectName(row.cwd),
    app: row.entrypoint || "",
    ...(row.isSidechain ? { sub: true } : {}),
    in: count(usage.input_tokens),
    out: count(usage.output_tokens),
    read: count(usage.cache_read_input_tokens),
    w5: Math.max(0, w5),
    w1,
  };
}

/** Skip lines that cannot matter before parsing them. Some hold a whole request. */
const WANTED = /"type":"(?:assistant|user|session-owner|derived-from|api-request-route|custom-title|ai-title|model_call|queued_command)"/;

/**
 * Claude Code makes some calls for the chat itself, such as compacting it. They
 * are in no transcript, only in subagents/model-calls/calls.jsonl.record, as a
 * request and then its answer. This turns the answer into an assistant line.
 */
function modelCallLine(row, mark) {
  const { sent, came } = row.attachment;
  if (sent) mark.sent = { model: sent.model, effort: sent.output_config?.effort || "" };
  if (!came?.usage || !mark.sent) return null;
  const { model, effort } = mark.sent;
  return { ...row, type: "assistant", isSidechain: false, effort, message: { id: came.requestId, model, usage: came.usage } };
}

/**
 * @param {string} line
 * @param {FileMark} mark
 * @param {{ session: string, account: string, projectName: (cwd: string) => string, rows: object[], skipped: { count: number }, agent?: { id: string, call?: string, up?: string }|null }} to
 *   agent: the subagent of Claude Code this log is of
 */
export function readLogLine(line, mark, to) {
  if (!WANTED.test(line)) return;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  const { session, rows, agent } = to;
  if (row.attachment?.type === "queued_command") return void rows.push(...midRunRows(row, mark, to));
  if (row.attachment?.type === "model_call") row = modelCallLine(row, mark);
  switch (row?.type) {
    case "session-owner":
      mark.owner = row.accountUuid || "";
      return;
    case "derived-from": {
      const by = row.sessions?.find((from) => from?.via === "subprocess" && from.id && from.id !== session)?.id;
      if (by) rows.push({ t: "start", id: session, by });
      return;
    }
    case "api-request-route":
      mark.route = `${row.provider || ""}:${row.credential || ""}`;
      return;
    case "custom-title":
    case "ai-title": {
      const own = row.type === "custom-title";
      const title = String(own ? row.customTitle : row.aiTitle || "").trim();
      if (!title || title === mark.title || (mark.named && !own)) return;
      mark.title = title;
      mark.named = own;
      rows.push({ t: "session", id: session, title });
      return;
    }
    case "user": {
      const text = promptText(row);
      mark.last = row.timestamp;
      if (agent) {
        const ask = subagentAsk(row, mark, to);
        if (ask) rows.push(ask);
      } else if (row.promptId && row.promptId !== mark.prompt) delete mark.ask;
      if (row.promptId) mark.prompt = row.promptId;
      if (agent && !mark.start) mark.start = mark.prompt;
      if (text && row.promptId && !agent) rows.push({ t: "prompt", id: row.promptId, at: row.timestamp, session, text });
      if (!agent) rows.push(...partsRows(row, session));
      for (const { call, at, id } of startedIds(row, mark)) {
        rows.push({ t: "from", id: `${id}|${call}`, started: id, at, session });
      }
      return;
    }
    case "assistant": {
      startedIds(row, mark);
      rows.push(...sentRows(row, mark, to));
      const call = callRow(row, mark, session, to.projectName, agent);
      mark.last = row.timestamp;
      if (!call) return;
      // Older logs name no credential. Those count, because this only runs when Claude Code is on the plan.
      const onPlan = !mark.route || mark.route === "anthropic:login";
      const mine = !mark.owner || !to.account || mark.owner === to.account;
      if (onPlan && mine) rows.push(call);
      else to.skipped.count += 1;
      return;
    }
    default:
  }
}

/** Session files first, so a subagent's file can take its session's credential and owner. */
async function logFiles(root) {
  let names = [];
  try {
    names = await readdir(root, { recursive: true });
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  return names.filter((name) => /\.jsonl(\.record)?$/.test(name)).sort((a, b) => a.split(sep).length - b.split(sep).length);
}

/** The subagent a log is of, with the call that started it, from the file next to it. */
async function agentOf(path) {
  const id = basename(path).match(/^agent-(.+)\.jsonl$/)?.[1];
  if (!id) return null;
  const meta = await readFile(path.replace(/\.jsonl$/, ".meta.json"), "utf8").then(JSON.parse).catch(() => ({}));
  return { id, ...(meta.toolUseId ? { call: meta.toolUseId } : {}), ...(meta.parentAgentId ? { up: meta.parentAgentId } : {}) };
}

/**
 * Hand over what is new since the marks were saved, a chunk at a time.
 * `send` runs before a mark moves, so rows that could not be sent are read again.
 * @param {{ marks: Record<string, FileMark>, account?: string, root?: string, send: (rows: object[]) => Promise<void>, save?: () => Promise<void> }} opts
 */
export async function readNewUsage({ marks, account = "", root = CLAUDE_PROJECTS, send, save }) {
  const names = new Map();
  const projectName = (cwd) => {
    if (!names.has(cwd)) names.set(cwd, projectOf(cwd));
    return names.get(cwd);
  };
  const skipped = { count: 0 };
  const files = await logFiles(root);
  for (const name of files) {
    const path = join(root, name);
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    const parts = name.split(sep);
    const session = parts.length > 2 ? parts[1] : basename(name, ".jsonl");
    let mark = marks[name];
    if (!mark || info.size < mark.offset || mark.reader !== READER) mark = { offset: 0, reader: READER };
    if (info.size === mark.offset) continue;
    if (parts.length > 2) {
      const parent = marks[join(parts[0], `${session}.jsonl`)];
      mark = { route: parent?.route, owner: parent?.owner, ...mark };
    }
    const agent = parts.length > 2 ? await agentOf(path) : null;
    const fh = await open(path, "r");
    try {
      let size = CHUNK_BYTES;
      while (mark.offset < info.size) {
        const buf = Buffer.allocUnsafe(Math.min(size, info.size - mark.offset));
        const { bytesRead } = await fh.read(buf, 0, buf.length, mark.offset);
        if (!bytesRead) break;
        const end = buf.lastIndexOf(NEWLINE, bytesRead - 1) + 1;
        if (!end) {
          if (bytesRead < size) break; // the last line is still being written
          size *= 2; // one line longer than the chunk
          continue;
        }
        const next = { ...mark };
        /** @type {object[]} */
        const rows = [];
        for (const line of buf.toString("utf8", 0, end).split("\n")) {
          readLogLine(line, next, { session, account, projectName, rows, skipped, agent });
        }
        // One message is several lines with the same id. The last one has the whole count.
        const last = new Map();
        for (const row of rows) {
          const key = `${row.t}:${row.id}`;
          const better = row.t === "parts" ? beats : row.t === "ask" ? askBeats : null;
          if (!better || better(row, last.get(key))) last.set(key, row);
        }
        if (last.size) await send([...last.values()]);
        next.offset += end;
        mark = next;
        marks[name] = mark;
        size = CHUNK_BYTES;
      }
    } finally {
      await fh.close();
    }
    if (save) await save();
  }
  // Claude Code deletes old logs. Drop their marks.
  const present = new Set(files);
  for (const name of Object.keys(marks)) if (!present.has(name)) delete marks[name];
  return { files: files.length, skipped: skipped.count };
}
