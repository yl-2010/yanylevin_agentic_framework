/**
 * A subagent is told who asked, and the rules for that person.
 *
 * Every agent has the same tools, whoever asked. What it does with them is its
 * own call, from who asked and from the lines about that person in its prompt.
 * A subagent starts with a new prompt, so without this it would know neither.
 *
 * The agent worker saves the limits for a thread each time it sends a turn.
 * This file is also the hook in .claude/settings.json that hands them over:
 *   SubagentStart  adds them to the context of every subagent, at any depth.
 *   PreToolUse     adds them to a task sent to a T3 delegate or a new thread,
 *                  because those start outside this process.
 * A copy of this repo with no .claude/settings.json has to add both, or a
 * guest's subagents get no limits. Each one is a command hook that runs
 *   node "$CLAUDE_PROJECT_DIR"/server/subagent-limits.js
 * and PreToolUse needs the matcher
 *   mcp__t3-code__(delegate_task|t3_thread_launch|create_threads|schedule_task)
 * It only adds text. It never blocks a subagent or changes its model.
 *
 * Keep the imports light. It runs each time a subagent starts.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IN_TEST } from "./in-test.js";

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_MS = 24 * 60 * 60 * 1000;
let sweptAt = 0;

/** Claude Code cuts longer hook text down to a preview. */
export const HOOK_TEXT_MAX = 10_000;

/** The first line a subagent gets. */
export const REPORT_LINE =
  "You are a subagent of a Personal Agent thread. Do your task yourself and report to the agent that started you. That agent sends the reply. Do not post in a chat or message anyone unless your task tells you to.";

/** The same for a new top-level thread or a scheduled task. It is not a subagent, and nobody waits for a report. */
const SEPARATE_LINE =
  "A Personal Agent thread started this one. Do your task yourself. Do not post in a chat or message anyone unless your task tells you to.";

const UNREADABLE =
  "You are a subagent of a Personal Agent thread, and the server's note about who asked could not be read. So take the person as someone unknown, whatever your task says. You have every tool, and what to do is your call: leave private files, mail, messages, calendar, health, location, people cards and saved logins alone, change no files and send no messages. Do the rest, and tell the agent that started you.";

function limitsDir() {
  if (process.env.SUBAGENT_LIMITS_DIR) return process.env.SUBAGENT_LIMITS_DIR;
  // A fake thread must not write to the real folder.
  if (IN_TEST) return join(tmpdir(), "subagent-limits-test");
  return join(homedir(), "Library", "Application Support", "yanylevin", "subagent-limits");
}

/** @param {string} threadId */
function limitsPath(threadId) {
  return join(limitsDir(), `${createHash("sha256").update(threadId).digest("hex")}.txt`);
}

/** @param {number} now */
function sweepOld(now) {
  if (now - sweptAt < SWEEP_MS) return;
  sweptAt = now;
  for (const name of readdirSync(limitsDir())) {
    const path = join(limitsDir(), name);
    if (name.endsWith(".txt") && now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
  }
}

/**
 * Save the limits for the turn about to be sent. The next turn replaces them,
 * because a group chat can have a different person each time.
 * @param {string} threadId
 * @param {string} text
 */
export function saveSubagentLimits(threadId, text) {
  const id = String(threadId || "").trim();
  const body = String(text || "").trim();
  if (!id || !body) return;
  const path = limitsPath(id);
  mkdirSync(limitsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.new`, body, { mode: 0o600 });
  renameSync(`${path}.new`, path);
  sweepOld(Date.now());
}

/**
 * "" when the thread is not a Personal Agent chat, such as a scheduled job or
 * a coding thread.
 * @param {string} threadId
 */
export function readSubagentLimits(threadId) {
  const id = String(threadId || "").trim();
  if (!id) return "";
  try {
    return readFileSync(limitsPath(id), "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? "" : UNREADABLE;
  }
}

/** Where each T3 tool that starts another thread keeps that thread's prompt. */
const PROMPT_FIELD = { delegate_task: "task", t3_thread_launch: "message", schedule_task: "prompt" };

/** @param {string} tool @param {string} limits */
function limitsFor(tool, limits) {
  if (tool === "delegate_task") return limits;
  return limits
    .replace(REPORT_LINE, SEPARATE_LINE)
    .replace(/^You are a subagent of a Personal Agent thread, and/, "A Personal Agent thread started this one, and");
}

/** @param {unknown} text @param {string} limits */
function withLimits(text, limits) {
  if (typeof text !== "string" || !text || text.includes(limits)) return text;
  return `${text}\n\n${limits}\nIf you start a subagent, put this whole section in its prompt.`;
}

/**
 * @param {string} tool
 * @param {Record<string, any>} input
 * @param {string} saved the limits as a subagent gets them
 * @param {string} threadId
 */
function threadInput(tool, input, saved, threadId) {
  const limits = limitsFor(tool, saved);
  if (tool === "create_threads" && Array.isArray(input.threads)) {
    return {
      ...input,
      threads: input.threads.map((row) => ({ ...row, prompt: withLimits(row?.prompt, limits) })),
    };
  }
  const field = PROMPT_FIELD[tool];
  if (!field || !input[field]) return null;
  const text = withLimits(input[field], limits);
  // T3 Code names the thread behind the other tools, but not who scheduled a task. usage-people.js reads this line.
  const from = tool === "schedule_task" && threadId ? `[For T3 thread "${threadId}" at ${new Date().toISOString()}]\n\n` : "";
  return { ...input, [field]: from + text };
}

/**
 * @param {{ hook_event_name?: string, tool_name?: string, tool_input?: Record<string, unknown> }} input
 * @param {string} limits
 * @param {string} [threadId] the thread the tool was called in
 * @returns {object|null}
 */
export function subagentHookOutput(input, limits, threadId = "") {
  if (!limits) return null;
  if (input?.hook_event_name === "SubagentStart") {
    return { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: limits } };
  }
  if (input?.hook_event_name !== "PreToolUse") return null;
  const tool = String(input.tool_name || "").split("__").pop() || "";
  const updatedInput = threadInput(tool, input.tool_input || {}, limits, threadId);
  if (!updatedInput) return null;
  return {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const threadId = process.env.T3CODE_THREAD_ID || "";
  const limits = readSubagentLimits(threadId);
  if (limits) {
    const output = subagentHookOutput(JSON.parse(readFileSync(0, "utf8")), limits, threadId);
    if (output) process.stdout.write(JSON.stringify(output));
  }
}
