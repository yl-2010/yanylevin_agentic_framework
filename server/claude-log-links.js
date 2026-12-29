/**
 * The T3 threads, scheduled tasks and Personal Agent subagents that a session
 * started, from Claude Code's own logs. T3 Code does not always say what started
 * a thread, and never what scheduled a task or started a subagent.
 */

/** Tools that start or prompt another agent, and what their answer calls it. */
const STARTS = /__(?:delegate_task|t3_thread_launch|create_threads|t3_thread_send|schedule_task|run_subagent|message_subagent)$/;
const STARTED_ID = /"(?:childThreadId|threadId|scheduledTaskId|taskId(?=":"subagent-))":"([^"\\]+)"/g;
/** Its answer names nobody, but the call does. */
const NAMES_IT = /__message_subagent$/;

const parts = (row) => (Array.isArray(row?.message?.content) ? row.message.content.filter((part) => part && typeof part === "object") : []);
const resultText = ({ content }) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text || "").join("\n") : "";

/** @typedef {Record<string, { at: string, to?: string }>} OpenCalls by tool use id. to: who the call itself names */

/**
 * The threads, scheduled tasks and subagents a line says were started or prompted. A call and its
 * answer are two lines, so the call waits in `mark.open`.
 * @param {object} row a parsed line
 * @param {{ open?: OpenCalls }} mark
 * @returns {{ call: string, at: string, id: string }[]}
 */
export function startedIds(row, mark) {
  /** @type {{ call: string, at: string, id: string }[]} */
  const found = [];
  for (const part of parts(row)) {
    if (part.type === "tool_use" && STARTS.test(part.name || "")) {
      const to = NAMES_IT.test(part.name) && String(part.input?.taskId || "").trim();
      mark.open = { ...mark.open, [part.id]: { at: row.timestamp, ...(to ? { to } : {}) } };
    }
    if (part.type !== "tool_result" || !mark.open?.[part.tool_use_id]) continue;
    const { [part.tool_use_id]: made, ...open } = mark.open;
    mark.open = open;
    const ids = new Set([...resultText(part).matchAll(STARTED_ID)].map((match) => match[1]));
    if (made.to) ids.add(made.to);
    for (const id of ids) found.push({ call: part.tool_use_id, at: made.at, id });
  }
  return found;
}
