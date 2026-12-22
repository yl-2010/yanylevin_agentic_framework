/**
 * Everything a person's turn starts counts as theirs. Each test writes logs as
 * Claude Code and T3 Code write them, and reads them with the collector's own
 * code into the server's own store.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readNewUsage } from "./claude-logs.js";
import { createClaudeUsage } from "./claude-usage.js";
import { personFromEmail } from "./usage-log.js";

let root = "";
beforeEach(async () => (root = await mkdtemp(join(tmpdir(), "claude-log-links-"))));
afterEach(() => rm(root, { recursive: true, force: true }));

const START = Date.parse("2030-01-10T12:00:00Z");
const at = (seconds) => new Date(START + seconds * 1000).toISOString();

const typed = (id, sec, text) => ({ type: "user", promptId: id, turnOrigin: "sdk", timestamp: at(sec), message: { content: text } });
/** One request. The effort is its name here, so a test can ask who got it. */
const says = (name, sec, tools = [], more = {}) => ({
  type: "assistant", timestamp: at(sec), cwd: "/nowhere/demo", entrypoint: "sdk-ts", effort: name,
  message: {
    id: `msg-${name}`, model: "claude-opus-5-6", usage: { input_tokens: 1, output_tokens: 10 },
    content: tools.map(([id, tool, input = {}]) => ({ type: "tool_use", id, name: tool, input })),
  },
  ...more,
});
const result = (prompt, sec, tool, text = "ok", toolUseResult = {}) => ({
  type: "user", promptId: prompt, timestamp: at(sec), toolUseResult,
  message: { content: [{ type: "tool_result", tool_use_id: tool, content: [{ type: "text", text }] }] },
});
/** Claude Code writes a reminder first, under the same new prompt. */
const notice = (prompt, sec, task, tool) => [
  { type: "user", isMeta: true, promptId: prompt, timestamp: at(sec), message: { content: "<system-reminder>x</system-reminder>" } },
  {
    type: "user", promptId: prompt, turnOrigin: "task_notification", timestamp: at(sec),
    message: { content: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n</task-notification>` },
  },
];
/** The copy of a message that Claude Code keeps for the API. It has no time. */
const copy = (row) => ({ type: "api-request-blob", message: { role: "assistant", content: row.message.content } });

const T3 = "mcp__t3-code__";
const SENT = (from) => `[T3 Code: the agent in T3 thread "${from}" sent this message, not the user.]\n\ngo`;

const thread = (session, id, sec, parent) => ({ t: "thread", id: session, home: "agents", thread: id, at: at(sec), ...(parent ? { parent, root: parent } : {}) });
const turn = (id, sec, person) => ({ t: "turn", id: `${id}|${at(sec)}`, at: at(sec), thread: id, person });

async function log(name, rows) {
  const path = join(root, "logs", "proj", `${name}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.flat().map((row) => `${JSON.stringify(row)}\n`).join(""));
}
const meta = (name, value) => writeFile(join(root, "logs", "proj", `${name}.meta.json`), JSON.stringify(value));

const store = (name = "store") => createClaudeUsage(join(root, name), join(root, "turn-log"));

async function collect(usage, { marks = {}, rows = [] } = {}) {
  let stored = 0;
  const send = async (part) => (stored += (await usage.ingest({ machine: "studio", rows: part })).stored);
  await send(rows);
  await readNewUsage({ marks, root: join(root, "logs"), send });
  return stored;
}

/** Who each request in these sessions counts for, by its name. */
async function who(usage, ...sessions) {
  const found = {};
  for (const session of sessions) {
    for (const { parts } of (await usage.sessionPrompts({ session })).prompts) for (const part of parts) found[part.effort] = part.person;
  }
  return found;
}

/** Ana starts work in the background, and Ben writes while it runs. */
async function sharedChat() {
  const shell = says("agent-3", 125, [["shell", "Bash", { command: "claude -p 'hi'" }]]);
  await log("main", [
    typed("p-ana", 1, "build it"),
    says("ana-1", 2, [["agent", "Agent", { run_in_background: true }], ["flow", "Workflow"]]),
    result("p-ana", 3, "agent", "Async agent launched"),
    result("p-ana", 3, "flow", "Workflow launched", { runId: "wf_1" }),
    typed("p-ben", 101, "something else"),
    says("ben-1", 102),
    // This one comes while Ben's turn is going on, so it stays Ben's turn.
    notice("p-ben", 103, "other", "agent").slice(1),
    says("ben-2", 104),
    notice("p-wake", 150, "bg", "agent"),
    says("wake-1", 151),
    typed("p-ben2", 200, "and this"),
    says("ben-3", 201),
  ]);
  await log("main/subagents/agent-bg", [
    typed("p-ana", 3, "do the work"),
    says("agent-1", 4),
    { ...result("p-ben", 110, "x"), toolUseResult: undefined },
    says("agent-2", 111, [["nested", "Agent"]]),
    result("p-ben", 120, "nested"),
    shell,
    copy(shell),
    result("p-ben", 135, "shell"),
  ]);
  await meta("main/subagents/agent-bg", { toolUseId: "agent" });
  await log("main/subagents/agent-deep", [typed("p-ben", 112, "deeper"), says("nested-1", 113, [["deepest", "Agent"]]), result("p-ben", 119, "deepest")]);
  await meta("main/subagents/agent-deep", { parentAgentId: "bg", toolUseId: "nested" });
  await log("main/subagents/agent-deepest", [typed("p-ben", 114, "deepest"), says("nested-2", 115)]);
  await meta("main/subagents/agent-deepest", { parentAgentId: "deep", toolUseId: "deepest" });
  await log("main/subagents/workflows/wf_1/agent-w1", [typed("p-ana", 5, "phase one"), says("flow-1", 6)]);
  await log("main/subagents/workflows/wf_1/agent-w2", [typed("p-ben", 105, "phase two"), says("flow-2", 106)]);
  await log("shell", [
    { type: "derived-from", sessionId: "shell", sessions: [{ type: "claude_code_session", id: "main", via: "subprocess" }] },
    typed("p-shell", 126, "hi"),
    says("shell-1", 127),
  ]);
  return [thread("main", "T", 0), turn("T", 0, "Ana"), turn("T", 100, "Ben"), turn("T", 199, "Ben")];
}
const SHARED = {
  "ana-1": "Ana", "agent-1": "Ana", "agent-2": "Ana", "agent-3": "Ana", "nested-1": "Ana", "nested-2": "Ana",
  "flow-1": "Ana", "flow-2": "Ana", "shell-1": "Ana", "wake-1": "Ana", "ben-1": "Ben", "ben-2": "Ben", "ben-3": "Ben",
};

test("work that goes on after someone else writes stays with the person who started it, at any depth", async () => {
  const usage = store();
  await collect(usage, { rows: await sharedChat() });
  assert.deepEqual(await who(usage, "main", "shell"), SHARED);
});

test("a message that someone sends into a running turn starts that person's work", async () => {
  const within = (id, sec, prompt, commandMode = "prompt") => ({ type: "attachment", uuid: id, timestamp: at(sec), attachment: { type: "queued_command", prompt, commandMode, timestamp: at(sec) } });
  await log("main", [
    typed("p-ana", 1, "build it"),
    says("ana-1", 2, [["first", "Agent", { run_in_background: true }]]),
    result("p-ana", 3, "first", "Async agent launched"),
    within("notice", 50, "<task-notification>x</task-notification>", "task-notification"),
    within("report", 51, "Delegated task node:x (Build it) in child thread C [completed]:\nDone."),
    says("ana-2", 52),
    within("q-ben", 101, "also do this"),
    says("ben-1", 102, [["second", "Agent", { run_in_background: true }], ["go", `${T3}delegate_task`]]),
    result("p-ana", 103, "second", "Async agent launched"),
    result("p-ana", 104, "go", JSON.stringify({ childThreadId: "C2" })),
    says("ben-2", 105),
    notice("p-wake", 150, "a1", "first"),
    says("wake-1", 151),
    notice("p-wake2", 160, "a2", "second"),
    says("wake-2", 161),
  ]);
  await log("main/subagents/agent-a1", [typed("p-ana", 3, "one"), says("agent-1", 4), says("agent-1b", 110)]);
  await meta("main/subagents/agent-a1", { toolUseId: "first" });
  await log("main/subagents/agent-a2", [typed("p-ana", 103, "two"), says("agent-2", 104)]);
  await meta("main/subagents/agent-a2", { toolUseId: "second" });
  await log("child", [typed("p-child", 105, SENT("T")), says("child-1", 106)]);
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana"), turn("T", 100, "Ben"), thread("child", "C2", 104, "T")] });
  assert.deepEqual(await who(usage, "main", "child"), {
    "ana-1": "Ana", "ana-2": "Ana", "agent-1": "Ana", "agent-1b": "Ana", "wake-1": "Ana",
    "ben-1": "Ben", "ben-2": "Ben", "agent-2": "Ben", "wake-2": "Ben", "child-1": "Ben",
  });
});

test("the owner writing in a guest's chat takes over none of its work, and the totals stay whole", async () => {
  const usage = store();
  const rows = (await sharedChat()).map((row) => (row.person === "Ben" ? { ...row, person: personFromEmail("") } : row));
  await collect(usage, { rows });
  const index = await usage.index({ now: START + 3600_000 });
  const sum = (events) => events.reduce((total, event) => total + event[12], 0);
  const perPerson = index.names.person.map((_, i) => sum(index.events.filter((event) => event[13] === i)));
  assert.equal(sum(index.events), 13);
  assert.equal(perPerson.reduce((a, b) => a + b), 13);
  assert.equal(perPerson[index.names.person.indexOf("Ana")], 10);
});

test("rows can come in any order, and a restart in the middle changes nothing", async () => {
  const rows = await sharedChat();
  const all = [];
  await readNewUsage({ marks: {}, root: join(root, "logs"), send: async (part) => void all.push(...part) });
  // Children first, one post each, with the chat's thread and turns at the end.
  const late = store("late");
  for (const row of [...all].reverse()) await late.ingest({ machine: "studio", rows: [row] });
  await late.ingest({ machine: "studio", rows: rows.reverse() });
  assert.deepEqual(await who(late, "main", "shell"), SHARED);

  // The server restarts between posts, and the collector dies before it saves where it was.
  const marks = {};
  let posts = 0;
  const flaky = async (part) => {
    posts += 1;
    if (posts === 3) throw new Error("the server is restarting");
    await store("torn").ingest({ machine: "studio", rows: part });
  };
  await assert.rejects(readNewUsage({ marks, root: join(root, "logs"), send: flaky }));
  await readNewUsage({ marks: JSON.parse(JSON.stringify(marks)), root: join(root, "logs"), send: flaky });
  await store("torn").ingest({ machine: "studio", rows });
  assert.deepEqual(await who(store("torn"), "main", "shell"), SHARED);
  // Every log read again from the start stores nothing new.
  assert.equal(await collect(store("torn"), { rows }), 0);
});

test("logs read before links were kept are read once more, and only what is new is added", async () => {
  const usage = store();
  const rows = await sharedChat();
  const old = [];
  await readNewUsage({ marks: {}, root: join(root, "logs"), send: async (part) => void old.push(...part) });
  const before = old.filter((row) => row.t !== "from" && row.t !== "cause").map(({ by, prompt, ...row }) => (row.t === "start" ? { ...row, by } : { ...row, ...(prompt ? { prompt } : {}) }));
  await usage.ingest({ machine: "studio", rows: [...rows, ...before] });
  assert.equal((await who(usage, "main"))["agent-2"], "Ben");
  const marks = Object.fromEntries(old.map((row) => [join("proj", `${row.session || row.id}.jsonl`), { offset: 1e9 }]));
  await collect(usage, { marks });
  assert.deepEqual(await who(usage, "main", "shell"), SHARED);
});

/** Ana's background agent uses each T3 tool after Ben has written. `starts` are [tool, what its answer holds]. */
async function t3Chat(starts) {
  await log("main", [
    typed("p-ana", 1, "build it"),
    says("ana-1", 2, [["agent", "Agent", { run_in_background: true }]]),
    typed("p-ben", 101, "something else"),
    says("ben-1", 102),
  ]);
  await log("main/subagents/agent-bg", [
    typed("p-ana", 3, "do the work"),
    ...starts.flatMap(([tool, answer], i) => [
      says(`agent-${i}`, 110 + i, [[`call-${i}`, `${T3}${tool}`]]),
      result("p-ben", 110.5 + i, `call-${i}`, JSON.stringify(answer)),
    ]),
  ]);
  await meta("main/subagents/agent-bg", {});
  return [thread("main", "T", 0), turn("T", 0, "Ana"), turn("T", 100, "Ben")];
}

test("a T3 task, thread or schedule started after someone else wrote stays with the person it was for", async () => {
  const rows = await t3Chat([
    ["delegate_task", { childThreadId: "C-async", status: "running" }],
    // It waits for the answer, runs another model, and has its own checkout.
    ["delegate_task", { childThreadId: "C-wait", status: "completed" }],
    ["t3_thread_launch", { threadId: "C-launch" }],
    ["create_threads", { threads: [{ threadId: "C-one" }, { threadId: "C-two" }] }],
    ["schedule_task", { scheduledTaskId: "task-1" }],
  ]);
  const child = (id, more) => log(id, [typed(`p-${id}`, 120, SENT("T")), says(id, 121, [], more)]);
  await child("async");
  await child("wait", { cwd: "/nowhere/worktrees/demo-1" });
  // These two do not say who sent them.
  await log("launch", [typed("p-launch", 120, "go"), says("launch", 121)]);
  for (const id of ["one", "two"]) await child(id);
  await log("task", [typed("p-task", 900, '[T3 Code: scheduled task "task-1" sent this prompt, not the user.]\n\ngo'), says("task", 901)]);
  // A child's own child, and one below that.
  await log("grand", [typed("p-grand", 130, SENT("C-async")), says("grand", 131)]);
  await log("great", [typed("p-great", 140, SENT("C-grand")), says("great", 141)]);
  rows.push(
    thread("async", "C-async", 120, "T"), thread("wait", "C-wait", 120, "T"), thread("launch", "C-launch", 120),
    thread("one", "C-one", 120), thread("two", "C-two", 120), thread("task", "C-task", 900),
    thread("grand", "C-grand", 130, "C-async"), thread("great", "C-great", 140, "C-grand")
  );
  const usage = store();
  await collect(usage, { rows });
  const ids = ["async", "wait", "launch", "one", "two", "task", "grand", "great"];
  assert.deepEqual(await who(usage, ...ids), Object.fromEntries(ids.map((id) => [id, "Ana"])));
  assert.equal((await who(usage, "main"))["ben-1"], "Ben");
});

test("a delegated task's report is part of the turn that started it", async () => {
  const rows = [thread("main", "T", 0), turn("T", 0, "Ana"), turn("T", 100, "Ben"), thread("child", "C", 5, "T")];
  await log("main", [
    typed("p-ana", 1, "build it"),
    says("ana-1", 2, [["go", `${T3}delegate_task`]]),
    result("p-ana", 5, "go", JSON.stringify({ childThreadId: "C" })),
    typed("p-ben", 101, "something else"),
    says("ben-1", 102),
    typed("p-report", 200, "Delegated task node:x (Build it) in child thread C [completed]:\nDone."),
    says("report-1", 201, [["more", `${T3}delegate_task`]]),
    result("p-report", 202, "more", JSON.stringify({ childThreadId: "D" })),
  ]);
  await log("child", [typed("p-child", 6, SENT("T")), says("child-1", 7)]);
  await log("next", [typed("p-next", 203, SENT("T")), says("next-1", 204)]);
  const usage = store();
  await collect(usage, { rows: [...rows, thread("next", "D", 202, "T")] });
  assert.deepEqual(await who(usage, "main", "child", "next"), { "ana-1": "Ana", "ben-1": "Ben", "report-1": "Ana", "child-1": "Ana", "next-1": "Ana" });
});

test("what another agent or a schedule sends into someone's thread is not that person's", async () => {
  await log("main", [
    typed("p-ana", 1, "watch it"),
    says("ana-1", 2, [["plan", `${T3}schedule_task`]]),
    result("p-ana", 3, "plan", JSON.stringify({ scheduledTaskId: "task-1" })),
    says("ana-2", 4, [["tell", `${T3}t3_thread_send`]]),
    result("p-ana", 5, "tell", JSON.stringify({ threadId: "B" })),
  ]);
  await log("other", [
    typed("p-ben", 1, "mine"),
    says("ben-1", 2),
    typed("p-sent", 6, SENT("T")),
    says("sent-1", 7),
    typed("p-ben2", 50, "mine again"),
    says("ben-2", 51),
    typed("p-task", 90, '[T3 Code: scheduled task "task-1" sent this prompt, not the user.]\n\ngo'),
    says("task-1", 91),
  ]);
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana"), thread("other", "B", 0), turn("B", 0, "Ben"), turn("B", 49, "Ben")] });
  assert.deepEqual(await who(usage, "other"), { "ben-1": "Ben", "sent-1": "Ana", "ben-2": "Ben", "task-1": "Ana" });
});

test("two threads that keep writing to each other are still answered at once", async () => {
  const chat = (from) => Array.from({ length: 400 }, (_, i) => [typed(`${from}-${i}`, i * 2, SENT(from)), says(`to-${from}-${i}`, i * 2 + 1)]).flat();
  await log("a", chat("B"));
  await log("b", chat("A"));
  const usage = store();
  await collect(usage, { rows: [thread("a", "A", 0), thread("b", "B", 0)] });
  const began = Date.now();
  await usage.index({ now: START + 3600_000 });
  assert.ok(Date.now() - began < 5000);
});

test("someone nobody has seen before gets their own place, with all their agents did", async () => {
  const rows = (await sharedChat()).map((row) => (row.person === "Ana" ? { ...row, person: "Zed" } : row));
  const usage = store();
  await collect(usage, { rows });
  const { person } = (await usage.index({ now: START + 3600_000 })).names;
  assert.deepEqual([...person].sort(), ["Ben", "Zed"]);
  assert.equal(Object.values(await who(usage, "main", "shell")).filter((name) => name === "Zed").length, 10);
});
