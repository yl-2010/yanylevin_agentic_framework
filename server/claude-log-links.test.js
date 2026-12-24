/**
 * Everything a thread starts counts for whoever sent its first message. Each test writes logs as
 * Claude Code and T3 Code write them, and reads them with the collector's own
 * code into the server's own store. A turn is noted with its own sender here, as
 * it was until December 22, 2026, so these hold for older use too.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readNewUsage } from "./claude-logs.js";
import { createClaudeUsage } from "./claude-usage.js";
import { personFromEmail } from "./usage-log.js";

const OWNER = personFromEmail("");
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
const T3 = "mcp__t3-code__";
const SENT = (from) => `[T3 Code: the agent in T3 thread "${from}" sent this message, not the user.]\n\ngo`;

const thread = (session, id, sec, parent) => ({ t: "thread", id: session, home: "agents", thread: id, at: at(sec), ...(parent ? { parent, root: parent } : {}) });
const turn = (id, sec, person) => ({ t: "turn", id: `${id}|${at(sec)}`, at: at(sec), thread: id, person });

async function log(name, rows) {
  const path = join(root, "logs", "proj", `${name}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.flat().map((row) => `${JSON.stringify(row)}\n`).join(""));
}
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

/** Ana starts the chat, and Ben writes in it while her work runs. He starts some too. */
async function sharedChat() {
  await log("main", [
    typed("p-ana", 1, "build it"),
    says("ana-1", 2, [["agent", "Agent", { run_in_background: true }], ["flow", "Workflow"]]),
    result("p-ana", 3, "agent", "Async agent launched"),
    result("p-ana", 3, "flow", "Workflow launched", { runId: "wf_1" }),
    typed("p-ben", 101, "something else"),
    says("ben-1", 102, [["late", "Agent", { run_in_background: true }]]),
    notice("p-wake", 150, "bg", "agent"),
    says("wake-1", 151),
    typed("p-ben2", 200, "and this"),
    says("ben-2", 201),
  ]);
  await log("main/subagents/agent-bg", [
    typed("p-ana", 3, "do the work"),
    says("agent-1", 4),
    result("p-ben", 110, "x"),
    says("agent-2", 111, [["nested", "Agent"]]),
    says("agent-3", 125, [["shell", "Bash", { command: "claude -p 'hi'" }]]),
  ]);
  await log("main/subagents/agent-late", [typed("p-ben", 103, "for ben"), says("late-1", 104)]);
  await log("main/subagents/agent-deep", [typed("p-ben", 112, "deeper"), says("nested-1", 113, [["deepest", "Agent"]])]);
  await log("main/subagents/agent-deepest", [typed("p-ben", 114, "deepest"), says("nested-2", 115)]);
  await log("main/subagents/workflows/wf_1/agent-w1", [typed("p-ana", 5, "phase one"), says("flow-1", 6)]);
  await log("main/subagents/workflows/wf_1/agent-w2", [typed("p-ben", 105, "phase two"), says("flow-2", 106)]);
  await log("shell", [
    { type: "derived-from", sessionId: "shell", sessions: [{ type: "claude_code_session", id: "main", via: "subprocess" }] },
    typed("p-shell", 126, "hi"),
    says("shell-1", 127),
  ]);
  return [thread("main", "T", 0), turn("T", 0, "Ana"), turn("T", 100, "Ben"), turn("T", 199, "Ben")];
}
const SHARED = ["ana-1", "agent-1", "agent-2", "agent-3", "nested-1", "nested-2", "flow-1", "flow-2", "shell-1", "wake-1", "ben-1", "late-1", "ben-2"];
const all = (name) => Object.fromEntries(SHARED.map((call) => [call, name]));

for (const [first, next] of [["a guest", "the owner"], ["the owner", "a guest"], ["a guest", "another guest"]]) {
  test(`a thread that ${first} started stays theirs when ${next} writes in it, with all it starts, and the totals stay whole`, async () => {
    const names = { Ana: first === "the owner" ? OWNER : "Ana", Ben: next === "the owner" ? OWNER : "Ben" };
    const usage = store();
    await collect(usage, { rows: (await sharedChat()).map((row) => (row.person ? { ...row, person: names[row.person] } : row)) });
    assert.deepEqual(await who(usage, "main", "shell"), all(names.Ana));
    const index = await usage.index({ now: START + 3600_000 });
    assert.deepEqual(index.names.person, [names.Ana]);
    assert.equal(index.events.reduce((total, event) => total + event[12], 0), SHARED.length);
  });
}

test("rows can come in any order, and a restart in the middle changes nothing", async () => {
  const rows = await sharedChat();
  const read = [];
  await readNewUsage({ marks: {}, root: join(root, "logs"), send: async (part) => void read.push(...part) });
  // Children first, one post each, with the chat's thread and turns at the end.
  const late = store("late");
  for (const row of [...read].reverse()) await late.ingest({ machine: "studio", rows: [row] });
  await late.ingest({ machine: "studio", rows: rows.reverse() });
  assert.deepEqual(await who(late, "main", "shell"), all("Ana"));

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
  assert.deepEqual(await who(store("torn"), "main", "shell"), all("Ana"));
  // Every log read again from the start stores nothing new.
  assert.equal(await collect(store("torn"), { rows }), 0);
});

test("a subagent stays under the agent whose run started it when the chat goes on to another job", async () => {
  const rows = (await sharedChat()).map((row) => (row.person ? { ...row, job: row.person === "Ana" ? "future-agent" : "personal-chat" } : row));
  const usage = store();
  await collect(usage, { rows });
  const jobs = {};
  for (const { parts } of (await usage.sessionPrompts({ session: "main" })).prompts) for (const part of parts) jobs[part.effort] = part.job;
  assert.deepEqual([jobs["ana-1"], jobs["agent-1"], jobs["agent-2"], jobs["flow-1"]], Array(4).fill("Future agent"));
  assert.deepEqual([jobs["ben-1"], jobs["late-1"], jobs["ben-2"]], Array(3).fill("Personal chat"));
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
  return [thread("main", "T", 0), turn("T", 0, "Ana"), turn("T", 100, "Ben")];
}

test("a T3 task, thread or schedule started after someone else wrote stays with the thread's person", async () => {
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
});

test("a delegated task's report, and what the thread starts next, are the thread's", async () => {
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
  assert.deepEqual(await who(usage, "main", "child", "next"), { "ana-1": "Ana", "ben-1": "Ana", "report-1": "Ana", "child-1": "Ana", "next-1": "Ana" });
});

test("what another agent or a schedule sends into a thread counts for whoever started that thread", async () => {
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
  assert.deepEqual(await who(usage, "other"), { "ben-1": "Ben", "sent-1": "Ben", "ben-2": "Ben", "task-1": "Ben" });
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

test("a message to a thread with no person on file does not make it the sender's", async () => {
  await log("late", [typed("p-late", 50, "tell it"), says("late-1", 51, [["tell", `${T3}t3_thread_send`]]), result("p-late", 52, "tell", JSON.stringify({ threadId: "C" }))]);
  await log("child", [typed("p-child", 6, SENT("T")), says("child-1", 7), typed("p-more", 53, SENT("L")), says("child-2", 54)]);
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana"), thread("late", "L", 40), turn("L", 40, "Ben"), thread("child", "C", 5)] });
  assert.deepEqual(await who(usage, "child"), { "child-1": "Ana", "child-2": "Ana" });
});

test("a row that says who really wrote first beats the notes, for the thread and all it started", async () => {
  const usage = store();
  await collect(usage, { rows: [...(await sharedChat()), { t: "first", id: "T", thread: "T", person: "Kaia" }] });
  assert.deepEqual(await who(usage, "main", "shell"), all("Kaia"));
});

test("a guest's mention is split: the router is the owner's, and the thread it starts is the guest's", async () => {
  await log("router", [typed("p-1", 1, "a mention"), says("router-1", 2), typed("p-2", 60, "another one"), says("router-2", 61)]);
  await sharedChat();
  const usage = store();
  // As noteTurn writes them now. Nobody has seen Kaia before.
  await collect(usage, { rows: [thread("router", "R", 0), turn("R", 0, OWNER), turn("R", 59, OWNER), thread("main", "T", 3), turn("T", 3, "Kaia"), turn("T", 100, "Kaia")] });
  assert.deepEqual(await who(usage, "router"), { "router-1": OWNER, "router-2": OWNER });
  assert.deepEqual(await who(usage, "main", "shell"), all("Kaia"));
  assert.deepEqual((await usage.index({ now: START + 3600_000 })).names.person, [OWNER, "Kaia"]);
});
