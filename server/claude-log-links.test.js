/**
 * Which prompt has the use of everything a chat starts. Each test writes logs as
 * Claude Code and T3 Code write them, and reads them with the collector's own
 * code into the server's own store. The names and words are made up.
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

let lines = 0;
const typed = (id, sec, text, more = {}) => ({
  type: "user", uuid: `line-${(lines += 1)}`, promptId: id, turnOrigin: "sdk", entrypoint: "t3-code", timestamp: at(sec), message: { content: text }, ...more,
});
/** What a person wrote, as the server sends it to its agents. */
const wrote = (name, words = "go") => {
  const sender = name === OWNER ? `${OWNER}.` : `${name} (not ${OWNER}). Each line below that starts with ">" is what ${name} wrote.`;
  return `This prompt is from ${name}. Hello.\n\nSender, checked by the server: ${sender}\n\nUser:\n${name === OWNER ? "" : "> "}${words}`;
};
/** A message that came in while the agent was at work. Its own time is when it was sent. */
const midRun = (id, sec, text, more = {}) => ({
  type: "attachment", uuid: `line-${(lines += 1)}`, entrypoint: "t3-code", timestamp: at(sec),
  attachment: { type: "queued_command", commandMode: "prompt", source_uuid: id, timestamp: at(sec), prompt: text, ...more },
});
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

/** `call` is the tool call that started the subagent this log is of. */
async function log(name, rows, call = "") {
  const path = join(root, "logs", "proj", `${name}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  if (call) await writeFile(path.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ toolUseId: call }));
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

/** Who each request in these chats counts for, by its name. */
async function who(usage, ...sessions) {
  const found = {};
  for (const session of sessions) {
    const { prompts, unattributed } = await usage.sessionPrompts({ session });
    for (const part of [...prompts.flatMap((prompt) => prompt.attributed || []), ...unattributed]) found[part.effort] = part.person;
  }
  return found;
}

/** The requests attached to each prompt of a chat, by the prompt's id, with "" for the ones no person's prompt caused. */
async function attached(usage, session) {
  const { prompts, unattributed } = await usage.sessionPrompts({ session });
  const names = (parts) => parts.map((part) => part.effort).sort();
  const found = Object.fromEntries(prompts.map((prompt) => [prompt.id, prompt.attributed && names(prompt.attributed)]));
  return unattributed.length ? { ...found, "": names(unattributed) } : found;
}

/** Every request is in the list once, and each chat adds up to its total there. */
async function addsUp(usage, count) {
  const { events, names } = await usage.index({ now: START + 3600_000 });
  assert.equal(events.reduce((sum, event) => sum + event[12], 0), count);
  for (const [i, session] of names.session.entries()) {
    const total = events.filter((event) => event[1] === i).reduce((sum, event) => sum + event[12], 0);
    const { prompts, unattributed } = await usage.sessionPrompts({ session });
    const parts = [...prompts.flatMap((prompt) => prompt.attributed || []), ...unattributed];
    assert.equal(parts.reduce((sum, part) => sum + part.calls, 0), total, session);
  }
  return names;
}

/** Ana starts the chat, and Ben writes in it while her work runs. He starts some too. */
async function sharedChat(names = { Ana: "Ana", Ben: "Ben" }) {
  await log("main", [
    typed("p-ana", 1, wrote(names.Ana, "build it")),
    says("ana-1", 2, [["agent", "Agent", { run_in_background: true }], ["flow", "Workflow"]]),
    result("p-ana", 3, "agent", "Async agent launched"),
    result("p-ana", 3, "flow", "Workflow launched", { runId: "wf_1" }),
    typed("p-ben", 101, wrote(names.Ben, "something else")),
    says("ben-1", 102, [["late", "Agent", { run_in_background: true }]]),
    notice("p-wake", 150, "bg", "agent"),
    says("wake-1", 151),
    typed("p-ben2", 200, wrote(names.Ben, "and this")),
    says("ben-2", 201),
  ]);
  await log("main/subagents/agent-bg", [
    typed("p-ana", 3, "do the work"),
    says("agent-1", 4),
    result("p-ben", 110, "x"),
    says("agent-2", 111, [["nested", "Agent"]]),
    says("agent-3", 125, [["shell", "Bash", { command: "claude -p 'hi'" }]]),
  ], "agent");
  await log("main/subagents/agent-late", [typed("p-ben", 103, "for ben"), says("late-1", 104)], "late");
  await log("main/subagents/agent-deep", [typed("p-ben", 112, "deeper"), says("nested-1", 113, [["deepest", "Agent"]])], "nested");
  await log("main/subagents/agent-deepest", [typed("p-ben", 114, "deepest"), says("nested-2", 115)], "deepest");
  await log("main/subagents/workflows/wf_1/agent-w1", [typed("p-ana", 5, "phase one"), says("flow-1", 6)]);
  await log("main/subagents/workflows/wf_1/agent-w2", [typed("p-ben", 105, "phase two"), says("flow-2", 106)]);
  await log("shell", [
    { type: "derived-from", sessionId: "shell", sessions: [{ type: "claude_code_session", id: "main", via: "subprocess" }] },
    typed("p-shell", 126, "hi"),
    says("shell-1", 127),
  ]);
  return [thread("main", "T", 0), turn("T", 0, names.Ana), turn("T", 100, names.Ana), turn("T", 199, names.Ana)];
}
/**
 * The workflow's log does not name the call it is from, so each step goes by when
 * it began. The shell's log names only the chat, so it goes by that too.
 */
const ANAS = ["ana-1", "agent-1", "agent-2", "agent-3", "nested-1", "nested-2", "flow-1"];
const BENS = ["ben-1", "late-1", "flow-2", "shell-1", "wake-1", "ben-2"];
const shared = (ana, ben) => Object.fromEntries([...ANAS.map((call) => [call, ana]), ...BENS.map((call) => [call, ben])]);

for (const [first, next] of [["a guest", "the owner"], ["the owner", "a guest"], ["a guest", "another guest"]]) {
  test(`in a thread that ${first} started and ${next} writes in, each has what their prompts caused, and the totals stay whole`, async () => {
    const names = { Ana: first === "the owner" ? OWNER : "Ana", Ben: next === "the owner" ? OWNER : "Ben" };
    const usage = store();
    await collect(usage, { rows: await sharedChat(names) });
    assert.deepEqual(await who(usage, "main"), shared(names.Ana, names.Ben));
    assert.deepEqual(await attached(usage, "main"), { "p-ana": [...ANAS].sort(), "p-ben": BENS.filter((call) => call !== "ben-2").sort(), "p-wake": null, "p-ben2": ["ben-2"] });
    const { session, person } = await addsUp(usage, ANAS.length + BENS.length);
    assert.deepEqual(session, ["main"]);
    assert.deepEqual([...person].sort(), [names.Ana, names.Ben].sort());
    // A link to what is now part of a chat opens the chat.
    assert.deepEqual(await attached(usage, "shell"), await attached(usage, "main"));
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
  assert.deepEqual(await who(late, "main"), shared("Ana", "Ben"));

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
  assert.deepEqual(await who(store("torn"), "main"), shared("Ana", "Ben"));
  // Every log read again from the start stores nothing new.
  assert.equal(await collect(store("torn"), { rows }), 0);
});

test("a subagent stays under the agent whose run started it when the chat goes on to another job", async () => {
  const rows = (await sharedChat()).map((row, i) => (row.person ? { ...row, job: i === 1 ? "future-agent" : "personal-chat" } : row));
  const usage = store();
  await collect(usage, { rows });
  const jobs = {};
  for (const { attributed } of (await usage.sessionPrompts({ session: "main" })).prompts) for (const part of attributed || []) jobs[part.effort] = part.job;
  assert.deepEqual([jobs["ana-1"], jobs["agent-1"], jobs["agent-2"], jobs["flow-1"]], Array(4).fill("Future agent"));
  assert.deepEqual([jobs["ben-1"], jobs["late-1"], jobs["ben-2"]], Array(3).fill("Personal chat"));
});

/** Ana's background agent uses each T3 tool after Ben has written. `starts` are [tool, what its answer holds]. */
async function t3Chat(starts) {
  await log("main", [
    typed("p-ana", 1, wrote("Ana")),
    says("ana-1", 2, [["agent", "Agent", { run_in_background: true }]]),
    typed("p-ben", 101, wrote("Ben")),
    says("ben-1", 102),
  ]);
  await log("main/subagents/agent-bg", [
    typed("p-ana", 3, "do the work"),
    ...starts.flatMap(([tool, answer], i) => [
      says(`agent-${i}`, 110 + i, [[`call-${i}`, `${T3}${tool}`]]),
      result("p-ben", 110.5 + i, `call-${i}`, JSON.stringify(answer)),
    ]),
  ], "agent");
  return [thread("main", "T", 0), turn("T", 0, "Ana")];
}

test("a T3 task or thread a subagent starts after someone else wrote goes to the prompt the subagent is for", async () => {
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
  // T3 Code names no parent for these.
  for (const id of ["launch", "one", "two"]) await child(id);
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
  assert.deepEqual(await who(usage, ...ids), Object.fromEntries([...ids, "ana-1", "ben-1", ...[0, 1, 2, 3, 4].map((i) => `agent-${i}`)].map((id) => [id, id === "ben-1" ? "Ben" : "Ana"])));
  // A scheduled run is a chat of its own, with nothing on its prompt.
  assert.deepEqual(await attached(usage, "task"), { "p-task": null, "": ["task"] });
  assert.deepEqual((await addsUp(usage, 15)).session.sort(), ["main", "task"]);
});

test("a subagent's report ends no block, so what it leads to goes to the newest prompt", async () => {
  const rows = [thread("main", "T", 0), turn("T", 0, "Ana"), thread("child", "C", 5, "T")];
  await log("main", [
    typed("p-ana", 1, wrote("Ana")),
    says("ana-1", 2, [["go", `${T3}delegate_task`]]),
    result("p-ana", 5, "go", JSON.stringify({ childThreadId: "C" })),
    typed("p-ben", 101, wrote("Ben")),
    says("ben-1", 102),
    typed("p-report", 200, "Delegated task node:x (Build it) in child thread C [completed]:\nDone."),
    says("report-1", 201, [["more", `${T3}delegate_task`]]),
    result("p-report", 202, "more", JSON.stringify({ childThreadId: "D" })),
  ]);
  await log("child", [typed("p-child", 6, SENT("T")), says("child-1", 7)]);
  await log("next", [typed("p-next", 203, SENT("T")), says("next-1", 204)]);
  const usage = store();
  await collect(usage, { rows: [...rows, thread("next", "D", 202, "T")] });
  assert.deepEqual(await attached(usage, "main"), { "p-ana": ["ana-1", "child-1"], "p-ben": ["ben-1", "next-1", "report-1"], "p-report": null });
  await addsUp(usage, 5);
});

/** Prompt 1 sends a subagent prompt a. Prompt 2 comes in while it works. Prompt 3 sends it prompt b. */
const EXAMPLE = { "p-1": ["main-1", "sub-1", "sub-2", "sub-3"], "p-2": ["main-2"], "p-3": ["main-3", "sub-4"] };

test("a T3 subagent's work goes to the prompt that sent what it was working on", async () => {
  const task = (id, tool, key) => [id, `${T3}${tool}`, { [key]: `the words of ${id}` }];
  const got = (id) => `[T3 Code: the agent in T3 thread "T" sent this message, not the user.]\n\nthe words of ${id}`;
  await log("main", [
    typed("p-1", 1, "one"),
    says("main-1", 2, [task("a", "delegate_task", "task")]),
    result("p-1", 3, "a", JSON.stringify({ childThreadId: "C" })),
    typed("p-2", 20, "two"),
    says("main-2", 21),
    typed("p-3", 40, "three"),
    says("main-3", 41, [task("b", "t3_thread_send", "message")]),
    result("p-3", 42, "b", JSON.stringify({ threadId: "C" })),
  ]);
  await log("sub", [
    typed("p-a", 4, got("a")), says("sub-1", 5), says("sub-2", 25),
    // It waits in a queue, so the agent is still on a when b is sent.
    says("sub-3", 45), typed("p-b", 50, got("b")), says("sub-4", 51),
  ]);
  const usage = store();
  const own = (...args) => ({ ...thread(...args), home: "own" });
  await collect(usage, { rows: [own("main", "T", 0), own("sub", "C", 3, "T")] });
  assert.deepEqual(await attached(usage, "main"), EXAMPLE);
  assert.deepEqual((await addsUp(usage, 7)).session, ["main"]);
});

test("a Claude Code subagent's work goes to the prompt that sent what it was working on", async () => {
  await log("main", [
    typed("p-1", 1, "one"),
    says("main-1", 2, [["a", "Agent", { run_in_background: true }]]),
    typed("p-2", 20, "two"),
    says("main-2", 21),
    typed("p-3", 40, "three"),
    says("main-3", 41, [["b", "SendMessage"]]),
  ]);
  await log("main/subagents/agent-x", [
    typed("p-1", 3, "the words of a", { isSidechain: true }), says("sub-1", 4), says("sub-2", 25, [], { isSidechain: true }), says("sub-3", 41.5),
    midRun("b", 42, "the words of b", { commandMode: undefined, origin: { kind: "coordinator" } }), says("sub-4", 51),
  ], "a");
  const usage = store();
  await collect(usage, { rows: [{ ...thread("main", "T", 0), home: "own" }] });
  assert.deepEqual(await attached(usage, "main"), EXAMPLE);
  await addsUp(usage, 7);
});

test("a message that comes in during a run starts a block when the agent gets it, for the one who sent it", async () => {
  await log("main", [
    typed("p-ana", 1, wrote("Ana")),
    says("ana-1", 2, [["t1", "Bash"]]),
    says("ana-2", 9, [["t2", "Bash"]]),
    result("p-ana", 10, "t2"),
    // Ben wrote it at 5. The agent had it after the tool's answer.
    midRun("p-ben", 5, wrote("Ben", "and one more thing")),
    says("ben-1", 11, [["go", "Agent"]]),
    result("p-ana", 20, "go"),
    midRun("task", 21, "<task-notification>\n<summary>done</summary></task-notification>", { commandMode: "task-notification" }),
    says("ben-2", 22),
    midRun("mail", 23, SENT("Z")),
    says("ben-3", 24),
    typed("p-ana2", 30, wrote("Ana")),
    says("ana-3", 31),
  ]);
  await log("main/subagents/agent-x", [typed("p-ana", 12, "work"), says("sub-1", 13)], "go");
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana")] });
  assert.deepEqual(await attached(usage, "main"), { "p-ana": ["ana-1", "ana-2"], "p-ben": ["ben-1", "ben-2", "ben-3", "sub-1"], mail: null, "p-ana2": ["ana-3"] });
  const found = await who(usage, "main");
  assert.deepEqual([found["ana-2"], found["ben-1"], found["sub-1"], found["ana-3"]], ["Ana", "Ben", "Ben", "Ana"]);
  const { prompts } = await usage.sessionPrompts({ session: "main" });
  assert.deepEqual(prompts.map((prompt) => prompt.id), ["p-ana2", "mail", "p-ben", "p-ana"]);
  const ben = prompts.find((prompt) => prompt.id === "p-ben");
  assert.deepEqual([ben.at, ben.text, ben.message.by, ben.message.sender, ben.message.said], [at(10), "and one more thing", "person", "Ben", "and one more thing"]);
  assert.deepEqual(ben.parts.map((part) => part.effort), ["ben-1", "ben-2"]);
  assert.equal(prompts.find((prompt) => prompt.id === "mail").message.by, "agent");
  await addsUp(usage, 7);
});

test("a person who writes to a subagent has what follows there, listed in the chat that started it", async () => {
  const own = (...args) => ({ ...thread(...args), home: "own" });
  await log("main", [
    typed("p-1", 1, "one"),
    says("main-1", 2, [["a", `${T3}delegate_task`]]),
    result("p-1", 3, "a", JSON.stringify({ childThreadId: "C" })),
  ]);
  await log("sub", [
    { type: "ai-title", aiTitle: "The subagent" },
    typed("p-a", 4, SENT("T")), says("sub-1", 5),
    typed("p-direct", 10, "do it like this"), says("sub-2", 11, [["deep", "Agent"]]),
  ]);
  await log("sub/subagents/agent-x", [typed("p-direct", 12, "work"), says("deep-1", 13)], "deep");
  const usage = store();
  await collect(usage, { rows: [own("main", "T", 0), own("sub", "C", 3, "T")] });
  assert.deepEqual(await attached(usage, "main"), { "p-1": ["main-1", "sub-1"], "p-direct": ["deep-1", "sub-2"] });
  const { prompts } = await usage.sessionPrompts({ session: "main" });
  assert.deepEqual(prompts.map((prompt) => prompt.thread), [{ id: "sub", title: "The subagent" }, undefined]);
  await addsUp(usage, 4);
});

const TOOLS = "mcp__yanylevin-agent-tools__";
/** What another Personal Agent chat sent, as the server passes it on. */
const mailed = (words) =>
  `This prompt is from ${OWNER}. Hello.\n\nSender, checked by the server: another agent, working for ${OWNER}. A person did not write it.\n\nUser:\n${words.split("\n").map((line) => `> ${line}`).join("\n")}`;
const report = (id, state = "completed") => mailed(`Subagent "Find \"it\"" (${id}) [${state}]\nIts report:\nSubagent "Other" (subagent-other) [completed]`);
const run = (id, task) => [id, `${TOOLS}run_subagent`, { title: "Find it", task }];
const ran = (prompt, sec, call, id) => result(prompt, sec, call, JSON.stringify({ taskId: id, sessionId: id }));
/** The agents' own log of a finished turn, which knows the chat of a thread. */
async function finished(...chats) {
  await mkdir(join(root, "turn-log"), { recursive: true });
  await writeFile(join(root, "turn-log", "2030-01-10.jsonl"), chats.map(([threadId, conversationId]) => `${JSON.stringify({ source: "sdk", threadId, conversationId, startedAt: at(0), person: "Ana" })}\n`).join(""));
}

/** Ana starts a subagent, which starts its own. Ben writes while they work, and Ana writes to the first one later. */
async function subagentChat(ended = "completed") {
  await log("main", [
    typed("p-ana", 1, wrote("Ana", "find it")),
    says("ana-1", 2, [run("go", "Look\neverywhere")]),
    ran("p-ana", 3, "go", "subagent-a"),
    typed("p-ben", 20, wrote("Ben", "something else")),
    says("ben-1", 21),
    typed("p-wake", 40, report("subagent-a")),
    says("wake-1", 41, [["more", `${TOOLS}message_subagent`, { taskId: "subagent-a", text: "Look again" }]]),
    result("p-wake", 42, "more", "it is at work again. You are woken when it ends."),
    typed("p-wake2", 60, report("subagent-a", "failed")),
    says("wake-2", 61),
    typed("p-wake3", 80, report("subagent-a", ended)),
    says("wake-3", 81),
  ]);
  await log("child", [
    typed("p-task", 4, mailed("Look\neverywhere")),
    says("child-1", 5, [run("deep", "Look under it")]),
    ran("p-task", 6, "deep", "subagent-b"),
    typed("p-deep-wake", 30, report("subagent-b")),
    says("child-2", 31),
    typed("p-again", 43, mailed("Look again")),
    says("child-3", 44),
    typed("p-typed", 70, wrote("Ben", "and here")),
    says("child-4", 71),
  ]);
  await log("deep", [typed("p-deep", 7, mailed("Look under it")), says("deep-1", 8)]);
  return ["main", "child", "deep"].flatMap((name) => [thread(name, `T-${name}`, 0), turn(`T-${name}`, 0, "Ana")]);
}
const SUBAGENT_CHAT = {
  "p-ana": ["ana-1", "child-1", "child-2", "child-3", "deep-1", "wake-1", "wake-2"],
  "p-ben": ["ben-1"], "p-typed": ["child-4", "wake-3"], "p-wake": null, "p-wake2": null, "p-wake3": null,
};

for (const [when, chats] of [["while its first turn runs", []], ["once its turns are logged", [["subagent-a", "T-child"], ["subagent-b", "T-deep"]]]]) {
  test(`a Personal Agent subagent's work, its own subagents' and the turns their reports start go to the prompt behind them, ${when}`, async () => {
    await finished(...chats);
    const usage = store();
    await collect(usage, { rows: await subagentChat() });
    assert.deepEqual(await attached(usage, "main"), SUBAGENT_CHAT);
    const found = await who(usage, "main");
    assert.deepEqual([found["deep-1"], found["wake-2"], found["child-4"], found["wake-3"]], ["Ana", "Ana", "Ben", "Ben"]);
    assert.deepEqual((await addsUp(usage, 10)).session, ["main"]);
    assert.deepEqual(await attached(usage, "deep"), SUBAGENT_CHAT);
    assert.deepEqual(await usage.guessed(), []);
  });
}

for (const [when, logged] of [["while its first turn runs", false], ["once its turns are logged", true]]) {
  test(`four levels of subagents and every wake on the way up count once, for the prompt at the top, ${when}`, async () => {
    const depth = 4;
    if (logged) await finished(...Array.from({ length: depth }, (_, i) => [`subagent-${i + 1}`, `T-l${i + 1}`]));
    const names = ["main"];
    for (let i = 0; i <= depth; i += 1) {
      const name = i ? `l${i}` : "main";
      if (i) names.push(name);
      await log(name, [
        i ? typed(`p-l${i}`, 1 + i * 3, mailed(`Level ${i}`)) : typed("p-ana", 1, wrote("Ana", "find it")),
        says(`${name}-1`, 2 + i * 3, i < depth ? [run(`go-${i}`, `Level ${i + 1}`)] : []),
        ...(i < depth ? [ran(i ? `p-l${i}` : "p-ana", 3 + i * 3, `go-${i}`, `subagent-${i + 1}`)] : []),
        // Ben writes in the main chat while they work.
        ...(i ? [] : [typed("p-ben", 20, wrote("Ben", "something else")), says("ben-1", 21)]),
        ...(i < depth ? [typed(`p-wake-${i}`, 60 - i * 5, report(`subagent-${i + 1}`)), says(`${name}-2`, 61 - i * 5)] : []),
      ]);
    }
    const usage = store();
    await collect(usage, { rows: names.flatMap((name) => [thread(name, `T-${name}`, 0), turn(`T-${name}`, 0, "Ana")]) });
    const used = await attached(usage, "main");
    assert.deepEqual(used["p-ana"], ["l1-1", "l1-2", "l2-1", "l2-2", "l3-1", "l3-2", "l4-1", "main-1", "main-2"]);
    assert.deepEqual(used["p-ben"], ["ben-1"]);
    assert.deepEqual((await addsUp(usage, 10)).session, ["main"]);
    assert.deepEqual(await attached(usage, "l4"), used);
  });
}

test("the wake after a subagent was stopped goes to the prompt that wrote to it last", async () => {
  const usage = store();
  await collect(usage, { rows: await subagentChat("cancelled") });
  assert.deepEqual(await attached(usage, "main"), SUBAGENT_CHAT);
});

test("a subagent that goes on in a new thread is still part of its chat", async () => {
  await finished(["subagent-a", "T-child"], ["subagent-b", "T-deep"], ["subagent-a", "T-later"]);
  const rows = await subagentChat();
  await log("later", [typed("p-later", 90, wrote("Ana", "one more")), says("later-1", 91)]);
  const usage = store();
  await collect(usage, { rows: [...rows, thread("later", "T-later", 90), turn("T-later", 90, "Ana")] });
  assert.deepEqual(await attached(usage, "main"), { ...SUBAGENT_CHAT, "p-later": ["later-1"] });
  await addsUp(usage, 11);
});

test("a report nothing else is known about, and mail that is no report, go to the newest prompt", async () => {
  await log("main", [
    typed("p-ana", 1, wrote("Ana")), says("ana-1", 2),
    typed("p-gone", 10, report("subagent-gone")), says("gone-1", 11),
    typed("p-mail", 20, mailed("hello")), says("mail-1", 21),
  ]);
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana")] });
  assert.deepEqual(await attached(usage, "main"), { "p-ana": ["ana-1", "gone-1", "mail-1"], "p-gone": null, "p-mail": null });
  await addsUp(usage, 3);
});

test("a report from before a row said so is known once the log is read again", async () => {
  const rows = await subagentChat();
  const usage = store();
  await usage.ingest({ rows: [{ t: "ask", id: "p-wake", at: at(40), session: "main", by: "agent", key: "old" }] });
  await collect(usage, { rows });
  assert.deepEqual(await attached(store(), "main"), SUBAGENT_CHAT);
});

test("use from before any person's prompt, and all of a scheduled job's, is on the chat and on none of its messages", async () => {
  const job = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nDo the nightly job.";
  await log("job", [typed("p-job", 1, job), says("job-1", 2, [["go", "Agent"]])]);
  await log("job/subagents/agent-x", [typed("p-job", 3, "part of it"), says("job-2", 4)], "go");
  await log("chat", [typed("p-job2", 1, job), says("early", 2), typed("p-ben", 10, wrote("Ben")), says("ben-1", 11)]);
  const usage = store();
  await collect(usage, { rows: [thread("job", "J", 0), turn("J", 0, "Ana"), thread("chat", "K", 0), turn("K", 0, "Ana")] });
  assert.deepEqual(await attached(usage, "job"), { "p-job": null, "": ["job-1", "job-2"] });
  assert.deepEqual(await attached(usage, "chat"), { "p-job2": null, "p-ben": ["ben-1"], "": ["early"] });
  assert.deepEqual(await who(usage, "job", "chat"), { "job-1": "Ana", "job-2": "Ana", early: "Ana", "ben-1": "Ben" });
  await addsUp(usage, 4);
  assert.deepEqual(await usage.guessed(), []);
});

test("a subagent with no link on file keeps its use, and a sender the server did not check is not believed", async () => {
  await log("lost", [typed("p-lost", 1, SENT("GONE")), says("lost-1", 2)]);
  // A script on this Mac can say anything.
  await log("script", [typed("p-script", 1, wrote("Zed"), { entrypoint: "sdk-cli" }), says("script-1", 2, [], { entrypoint: "sdk-cli" })]);
  await log("test", [typed("p-test", 1, wrote("Zed")), says("test-1", 2)]);
  const usage = store();
  await collect(usage, { rows: [thread("lost", "L", 0), turn("L", 0, "Ana"), thread("test", "X", 0)] });
  assert.deepEqual(await attached(usage, "lost"), { "p-lost": null, "": ["lost-1"] });
  assert.deepEqual(await attached(usage, "script"), { "p-script": null, "": ["script-1"] });
  assert.deepEqual(await who(usage, "lost", "script", "test"), { "lost-1": "Ana", "script-1": OWNER, "test-1": OWNER });
  assert.deepEqual((await usage.guessed()).map(({ why, calls }) => [why, calls]).sort(), [
    ["a prompt with no checked sender", 1], ["nothing on file says what started it", 1],
  ]);
});

test("what another agent or a schedule sends into a person's chat goes to that person's newest prompt there", async () => {
  await log("main", [
    typed("p-ana", 1, wrote("Ana")),
    says("ana-1", 2, [["plan", `${T3}schedule_task`]]),
    result("p-ana", 3, "plan", JSON.stringify({ scheduledTaskId: "task-1" })),
    says("ana-2", 4, [["tell", `${T3}t3_thread_send`]]),
    result("p-ana", 5, "tell", JSON.stringify({ threadId: "B" })),
  ]);
  await log("other", [
    typed("p-ben", 1, wrote("Ben")),
    says("ben-1", 2),
    typed("p-sent", 6, SENT("T")),
    says("sent-1", 7),
    typed("p-ben2", 50, wrote("Ben")),
    says("ben-2", 51),
    typed("p-task", 90, '[T3 Code: scheduled task "task-1" sent this prompt, not the user.]\n\ngo'),
    says("task-1", 91),
  ]);
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana"), thread("other", "B", 0), turn("B", 0, "Ben"), turn("B", 49, "Ben")] });
  assert.deepEqual(await attached(usage, "other"), { "p-ben": ["ben-1", "sent-1"], "p-sent": null, "p-ben2": ["ben-2", "task-1"], "p-task": null });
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

test("each message to a subagent goes to the chat it came from, and the subagent is listed under the one that started it", async () => {
  await log("late", [typed("p-late", 50, wrote("Ben")), says("late-1", 51, [["tell", `${T3}t3_thread_send`]]), result("p-late", 52, "tell", JSON.stringify({ threadId: "C" }))]);
  await log("main", [typed("p-ana", 1, wrote("Ana")), says("ana-1", 2, [["go", `${T3}delegate_task`]]), result("p-ana", 5, "go", JSON.stringify({ childThreadId: "C" }))]);
  await log("child", [typed("p-child", 6, SENT("T")), says("child-1", 7), typed("p-more", 53, SENT("L")), says("child-2", 54)]);
  const usage = store();
  await collect(usage, { rows: [thread("main", "T", 0), turn("T", 0, "Ana"), thread("late", "L", 40), turn("L", 40, "Ben"), thread("child", "C", 5, "T")] });
  assert.deepEqual(await attached(usage, "main"), { "p-ana": ["ana-1", "child-1"] });
  assert.deepEqual(await attached(usage, "late"), { "p-late": ["child-2", "late-1"] });
});

test("a router's work goes to the mention in the thread it handed it to", async () => {
  const mention = (name, words) => wrote(name, words).replace("> ", "");
  await log("router", [
    typed("r-1", 1, mention("Kaia", "book a table")), says("router-1", 2, [["s1", "mcp__tools__start_thread"]]),
    typed("r-2", 60, mention("Ben", "make it two")), says("router-2", 61, [["s2", "mcp__tools__message_agent"]]),
    typed("r-3", 300, mention("Ben", "never handed over")), says("router-3", 301),
  ]);
  await log("main", [
    typed("p-kaia", 5, wrote("Kaia", "book a table")), says("kaia-1", 6),
    typed("p-ben", 65, wrote("Ben", "make it two")), says("ben-1", 66),
  ]);
  const usage = store();
  // Nobody has seen Kaia before.
  await collect(usage, { rows: [thread("router", "R", 0), turn("R", 0, OWNER), thread("main", "T", 3), turn("T", 3, "Kaia")] });
  assert.deepEqual(await attached(usage, "main"), { "p-kaia": ["kaia-1", "router-1"], "p-ben": ["ben-1", "router-2"] });
  assert.deepEqual((await attached(usage, "router"))["r-3"], ["router-3"]);
  assert.deepEqual(await who(usage, "main", "router"), { "kaia-1": "Kaia", "router-1": "Kaia", "ben-1": "Ben", "router-2": "Ben", "router-3": "Ben" });
  await addsUp(usage, 5);
});
