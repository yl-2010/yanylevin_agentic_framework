/**
 * Which prompt started a piece of work, from Claude Code's own logs.
 *
 * Work can outlive the prompt that started it, and by then someone else may
 * have written in the chat. Claude Code logs everything under the chat's newest
 * prompt, so these follow the work back to the call that started it:
 *   a subagent, at any depth, and each step of a workflow
 *   a turn in which the chat answers work that reported back
 *   a session that a shell command started
 *   a T3 thread or a T3 scheduled task
 */

import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { createInterface } from "node:readline";

/** T3 Code tools that start or prompt another thread, and what their answer calls it. */
const STARTS = /__(?:delegate_task|t3_thread_launch|create_threads|t3_thread_send|schedule_task)$/;
const STARTED_ID = /"(?:childThreadId|threadId|scheduledTaskId)":"([^"\\]+)"/g;

const parts = (row) => (Array.isArray(row?.message?.content) ? row.message.content.filter((part) => part && typeof part === "object") : []);
const resultText = ({ content }) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text || "").join("\n") : "";

/**
 * A message the chat read in the middle of a turn. Claude Code gives it no
 * prompt of its own, though someone else can have sent it. A report on finished
 * work is not one, and stays part of the turn it came in.
 * @param {object} row a parsed line
 * @returns {{ id: string, at: string, text: string }|null}
 */
export function messageInTurn(row) {
  const sent = row?.type === "attachment" && row.attachment?.type === "queued_command" ? row.attachment : null;
  if (sent?.commandMode !== "prompt" || !row.uuid) return null;
  const text = (typeof sent.prompt === "string" ? sent.prompt : resultText({ content: sent.prompt })).trim();
  return /^Delegated task \S+ \(/.test(text) ? null : { id: row.uuid, at: sent.timestamp || row.timestamp, text };
}

/** @typedef {Record<string, { at: string, prompt: string }>} OpenCalls by tool use id */

/**
 * The threads and scheduled tasks a line says were started. A call and its
 * answer are two lines, so the call waits in `mark.open`.
 * @param {object} row a parsed line
 * @param {{ open?: OpenCalls, start?: string, within?: string, prompt?: string }} mark
 * @returns {{ call: string, at: string, prompt: string, id: string }[]}
 */
export function startedIds(row, mark) {
  /** @type {{ call: string, at: string, prompt: string, id: string }[]} */
  const found = [];
  for (const part of parts(row)) {
    if (part.type === "tool_use" && STARTS.test(part.name || "")) {
      mark.open = { ...mark.open, [part.id]: { at: row.timestamp, prompt: mark.start || mark.within || mark.prompt || "" } };
    }
    if (part.type !== "tool_result" || !mark.open?.[part.tool_use_id]) continue;
    const { [part.tool_use_id]: made, ...open } = mark.open;
    mark.open = open;
    const ids = new Set([...resultText(part).matchAll(STARTED_ID)].map((match) => match[1]));
    for (const id of ids) found.push({ call: part.tool_use_id, ...made, id });
  }
  return found;
}

/** @param {string} path @param {(line: string) => boolean|void} each true stops */
async function eachLine(path, each) {
  const stream = createReadStream(path, "utf8");
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) if (each(line)) return;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  } finally {
    stream.destroy();
  }
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null; // still being written
  }
}

/**
 * @param {string} root
 * @param {string[]} files every log under root, by its path from there
 */
export function createLogLinks(root, files) {
  /** @type {Map<string, string[]>} the main log first, then its subagents' */
  const bySession = new Map();
  for (const name of files) {
    const path = name.split(sep);
    const session = path.length > 2 ? path[1] : basename(name, ".jsonl");
    bySession.set(session, [...(bySession.get(session) || []), name]);
  }
  const isAgent = (name) => name.split(sep).length > 2;
  /** @type {Map<string, Promise<any>>} a log is read for this at most once a pass */
  const kept = new Map();
  const once = (key, work) => {
    if (!kept.has(key)) kept.set(key, work());
    return kept.get(key);
  };

  /** Every tool call in a session, with the message it was made for and when it ran. */
  const callsOf = (session) =>
    once(`calls|${session}`, async () => {
      /** @type {Map<string, { id: string, name: string, prompt: string, at: number, end: number, claude: boolean }>} */
      const calls = new Map();
      /** @type {Map<string, string>} the call behind each workflow run */
      const runs = new Map();
      for (const name of bySession.get(session) || []) {
        let turn = "";
        let prompt = "";
        await eachLine(join(root, name), (line) => {
          if (!/"promptId"|"tool_use"|"tool_result"|"queued_command"/.test(line)) return;
          const row = parse(line);
          prompt = messageInTurn(row)?.id || prompt;
          // A log also keeps copies of its messages, as they went to the API. Those have no time.
          if (row?.type !== "user" && row?.type !== "assistant") return;
          if (row.type === "user" && row.promptId && row.promptId !== turn) prompt = turn = row.promptId;
          const at = Date.parse(row.timestamp || "");
          for (const part of parts(row)) {
            if (part.type === "tool_use") {
              const input = part.input || {};
              calls.set(part.id, {
                id: part.id, name, prompt, at, end: Infinity,
                claude: part.name === "Bash" && /claude/.test(input.command || ""),
                background: input.run_in_background === true,
              });
            } else if (part.type === "tool_result") {
              const call = calls.get(part.tool_use_id);
              if (call && !call.background) call.end = at;
              if (row.toolUseResult?.runId) runs.set(row.toolUseResult.runId, part.tool_use_id);
            }
          }
        });
      }
      return { calls, runs };
    });

  /** The prompt behind a call. One a subagent made has the subagent's. */
  async function startOfCall(session, id) {
    const call = (await callsOf(session)).calls.get(id);
    if (!call) return "";
    return isAgent(call.name) ? startOf(call.name) : call.prompt;
  }

  /** The prompt a subagent's log belongs to, however deep it is. @returns {Promise<string>} */
  const startOf = (name) =>
    once(`start|${name}`, async () => {
      const session = name.split(sep)[1];
      const meta = parse(await readFile(join(root, name.replace(/\.jsonl$/, ".meta.json")), "utf8").catch(() => ""));
      const run = basename(dirname(name));
      const call = run.startsWith("wf_") ? (await callsOf(session)).runs.get(run) : meta?.toolUseId;
      const above = call ? await startOfCall(session, call) : "";
      if (above) return above;
      let first = "";
      await eachLine(join(root, name), (line) => !!(first = parse(line)?.promptId || ""));
      return first;
    });

  /** The prompt behind the work a notice reports on. `text` is the notice's line. */
  async function startOfWake(session, text) {
    const call = text.match(/<tool-use-id>([\w-]+)</)?.[1];
    const above = call ? await startOfCall(session, call) : "";
    if (above) return above;
    const task = text.match(/<task-id>([\w-]+)</)?.[1];
    const agent = task && bySession.get(session)?.find((name) => basename(name) === `agent-${task}.jsonl`);
    return agent ? startOf(agent) : "";
  }

  /** The prompt behind the shell command that started a session. The log names only the session it ran in. */
  async function startOfShell(name, parent) {
    let began = NaN;
    await eachLine(join(root, name), (line) => Number.isFinite((began = Date.parse(parse(line)?.timestamp || ""))));
    const { calls } = await callsOf(parent);
    const running = [...calls.values()].filter((call) => call.claude && call.at <= began && began <= call.end);
    const last = running.sort((a, b) => b.at - a.at)[0];
    return last ? startOfCall(parent, last.id) : "";
  }

  return { startOf, startOfWake, startOfShell };
}
