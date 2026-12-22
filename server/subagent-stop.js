/**
 * Stopping a subagent does not stop the ones it started. They go on with nobody
 * to report to, and neither T3 nor the chat shows them. This is the hook in
 * .claude/settings.json that runs after TaskStop and tells the agent which ones
 * are left, so it can stop them too. A copy of this repo needs
 *   PostToolUse, matcher "TaskStop": node "$CLAUDE_PROJECT_DIR"/server/subagent-stop.js
 * It only adds text. It stops nothing by itself.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** @param {string} path */
function lastRow(path) {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const row = JSON.parse(lines[i]);
      if (row?.message) return row;
    } catch {
      /* a line that is still being written */
    }
  }
  return null;
}

/** A transcript ends with a final answer, or with the line a stop leaves. */
function ended(row) {
  const message = row?.message;
  if (row?.type === "assistant") return ["end_turn", "stop_sequence", "max_tokens"].includes(message.stop_reason);
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.some((part) => /^\[Request interrupted/.test(String(part?.text || "")));
}

/**
 * Everything under a subagent that is still at work, at any depth.
 * @param {string} dir the session's subagents folder
 * @param {string} stoppedId
 * @returns {{ id: string, description: string }[]}
 */
export function runningUnder(dir, stoppedId) {
  /** @type {Map<string, { id: string, description: string }[]>} */
  const children = new Map();
  for (const name of readdirSync(dir)) {
    const id = name.match(/^agent-(.+)\.meta\.json$/)?.[1];
    if (!id) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!meta.parentAgentId) continue;
      const rows = children.get(meta.parentAgentId) || [];
      rows.push({ id, description: String(meta.description || "") });
      children.set(meta.parentAgentId, rows);
    } catch {
      /* one unreadable file does not hide the others */
    }
  }
  const found = [];
  const todo = [stoppedId];
  const seen = new Set(todo);
  while (todo.length) {
    for (const child of children.get(todo.pop()) || []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      todo.push(child.id);
      let row = null;
      try {
        row = lastRow(join(dir, `agent-${child.id}.jsonl`));
      } catch {
        /* no transcript yet: it has just started */
      }
      if (!ended(row)) found.push(child);
    }
  }
  return found;
}

/**
 * @param {{ hook_event_name?: string, tool_name?: string, transcript_path?: string, tool_input?: any, tool_response?: any }} input
 * @returns {object|null}
 */
export function stopHookOutput(input) {
  if (input?.hook_event_name !== "PostToolUse" || input.tool_name !== "TaskStop") return null;
  const id = String(input.tool_response?.task_id || input.tool_input?.task_id || "");
  const transcript = String(input.transcript_path || "");
  if (!id || !transcript.endsWith(".jsonl")) return null;
  let left;
  try {
    left = runningUnder(join(transcript.slice(0, -".jsonl".length), "subagents"), id);
  } catch {
    return null;
  }
  if (!left.length) return null;
  const list = left.map((row) => `${row.id} (${row.description || "no description"})`).join(", ");
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: `The subagent you stopped had started others, and they are still running: ${list}. Stop each of them with TaskStop too, unless the person asked to keep that work.`,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = stopHookOutput(JSON.parse(readFileSync(0, "utf8")));
  if (output) process.stdout.write(JSON.stringify(output));
}
