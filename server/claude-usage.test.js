import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import agentTree from "../dashboard/agents.js";
import { createClaudeUsage, limitKey } from "./claude-usage.js";
import { JOB_DOES_ITS_WORK } from "./job-prompt.js";
import { subagentHookOutput } from "./subagent-limits.js";
import { jobLabel } from "./usage-jobs.js";
import { YAN_EMAILS, YAN_PHONES } from "./brain-placement-lint.js";
import { personFromEmail, VISITORS } from "./usage-log.js";

let dir = "";
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "claude-usage-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const NOW = Date.parse("2030-01-10T12:00:00Z");
const RESET = "2030-01-12T08:00:00.000Z";
const ago = (hours) => new Date(NOW - hours * 3600_000).toISOString();
const call = (id, more = {}) => ({
  t: "call", id, at: ago(1), session: "s1", prompt: "p1", model: "claude-opus-5-6", effort: "high", project: "demo", app: "cli",
  in: 1, out: 1_000_000, read: 0, w5: 0, w1: 0, ...more,
});
const reading = (hours, percent) => ({
  at: ago(hours), plan: "Test plan", startedAt: ago(100),
  limits: [
    { kind: "weekly_all", group: "weekly", scope: "", percent, resetsAt: RESET },
    { kind: "weekly_scoped", group: "weekly", scope: "Fable", percent: 0, resetsAt: RESET },
  ],
});
const lines = async (name) => (await readFile(join(dir, name), "utf8")).trim().split("\n");

test("an empty folder answers with nothing, not with zeros for limits", async () => {
  const index = await createClaudeUsage(dir).index({ now: NOW });
  assert.equal(index.reading, null);
  assert.deepEqual(index.events, []);
  assert.equal(index.firstAt, "");
});

test("the same row twice is stored once, and survives a restart", async () => {
  const usage = createClaudeUsage(dir);
  assert.equal((await usage.ingest({ machine: "a", rows: [call("m1")] })).stored, 1);
  assert.equal((await usage.ingest({ machine: "a", rows: [call("m1")] })).stored, 0);
  assert.equal((await createClaudeUsage(dir).ingest({ machine: "a", rows: [call("m1")] })).stored, 0);
  const index = await createClaudeUsage(dir).index({ now: NOW });
  assert.equal(index.events.length, 1);
  assert.equal(index.events[0][10], 20.000004);
});

test("two posts at once cannot both store a row", async () => {
  const usage = createClaudeUsage(dir);
  const done = await Promise.all([usage.ingest({ rows: [call("m1")] }), usage.ingest({ rows: [call("m1")] })]);
  assert.deepEqual(done.map((one) => one.stored), [1, 0]);
});

test("a later count for a message replaces the first, and a resumed chat's copy stays with the first chat", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ rows: [call("m1", { out: 1 })] });
  await usage.ingest({ rows: [call("m1", { out: 9 })] });
  await usage.ingest({ rows: [call("m1", { out: 9, session: "s2", prompt: "p9", at: ago(0) })] });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(index.names.session, ["s1"]);
  assert.equal(index.events.reduce((sum, event) => sum + event[7], 0), 9);
});

test("the message a call was for can be added later, and an older collector does not take it away", async () => {
  const usage = createClaudeUsage(dir);
  const old = call("m1");
  const stored = async (row) => (await usage.ingest({ rows: [row] })).stored;
  assert.equal(await stored(old), 1);
  assert.equal(await stored({ ...old, ask: "a1" }), 1);
  assert.equal(await stored(old), 0);
  assert.equal(await stored({ ...old, ask: "a1" }), 0);
  // A new count from it is kept, and so is the message.
  assert.equal(await stored({ ...old, out: 2_000_000 }), 1);
  assert.equal(await stored({ ...old, out: 2_000_000, ask: "a1" }), 0);
  const { events } = await usage.index({ now: NOW });
  assert.deepEqual(events.map((event) => [event[7], event[12]]), [[2_000_000, 1]]);
});

test("a limit gets a line when it moves, or after half an hour", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ reading: reading(3, 10) });
  await usage.ingest({ reading: reading(2.9, 10) });
  assert.equal((await lines("limits.jsonl")).length, 1);
  await usage.ingest({ reading: reading(2.8, 11) });
  await usage.ingest({ reading: reading(2, 11) });
  assert.equal((await lines("limits.jsonl")).length, 3);
  const index = await usage.index({ now: NOW });
  assert.equal(index.plan.name, "Test plan");
  assert.equal(index.reading.at, ago(2));
  assert.deepEqual([...new Set(index.history.map((row) => row[1]))], ["weekly_all", "weekly_scoped:Fable"]);
});

test("an older reading never replaces a newer one, and a failure keeps the last reading with its time", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ reading: reading(1, 20) });
  await usage.ingest({ reading: reading(2, 10) });
  await usage.ingest({ limitError: "could not ask" });
  let index = await usage.index({ now: NOW });
  assert.equal(index.reading.limits[0].percent, 20);
  assert.equal(index.reading.at, ago(1));
  assert.equal(index.limitError, "could not ask");
  await usage.ingest({ reading: reading(0.5, 21) });
  index = await usage.index({ now: NOW });
  assert.equal(index.limitError, "");
});

test("sends this week and the last one, from the plan's own reset", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ reading: reading(1, 20), rows: [call("new"), call("old", { at: ago(24 * 20), session: "s0" })] });
  const index = await usage.index({ now: NOW });
  assert.equal(index.loadedFrom, "2029-12-29T08:00:00.000Z");
  assert.deepEqual(index.names.session, ["s1"]);
  assert.equal(index.firstAt, ago(24 * 20));
  assert.equal((await usage.index({ now: NOW, from: ago(24 * 30) })).names.session.length, 2);
});

test("a chat without a title takes its first prompt, and prompts carry what they and their subagents used", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    rows: [
      { t: "prompt", id: "p1", at: ago(1), session: "s1", text: "fix the\n page" },
      call("m1"), call("m2", { sub: true }),
    ],
  });
  assert.equal((await usage.index({ now: NOW })).titles.s1, "fix the page");
  await usage.ingest({ rows: [{ t: "session", id: "s1", title: "Page fix" }] });
  assert.equal((await usage.index({ now: NOW })).titles.s1, "Page fix");
  const { total, prompts } = await usage.sessionPrompts({ session: "s1" });
  assert.equal(total, 1);
  assert.deepEqual(prompts[0].parts.map((part) => [part.calls, part.tokens.output]), [[2, 2e6]]);
});

test("what a prompt used before and after the weekly reset is in two parts, each with a time in its week", async () => {
  const usage = createClaudeUsage(dir);
  const reset = Date.parse(RESET) - 7 * 24 * 3600_000;
  const at = (minutes) => new Date(reset + minutes * 60_000).toISOString();
  await usage.ingest({
    reading: reading(1, 20),
    rows: [
      { t: "prompt", id: "p1", at: at(-30), session: "s1", text: "go" },
      call("m1", { at: at(-20) }), call("m2", { at: at(-10) }), call("m3", { at: at(10) }),
    ],
  });
  const { prompts } = await usage.sessionPrompts({ session: "s1" });
  const parts = (list) => list.map((part) => [part.at, part.calls]);
  assert.deepEqual(parts(prompts[0].parts), [[at(-10), 2], [at(10), 1]]);
  assert.deepEqual(parts(prompts[0].attributed), parts(prompts[0].parts));
});

test("a chat with more messages than are sent still has every prompt with use", async () => {
  const usage = createClaudeUsage(dir);
  const at = (minutes) => new Date(NOW - 5 * 3600_000 + minutes * 60_000).toISOString();
  const ids = Array.from({ length: 230 }, (_, i) => `p${i}`);
  await usage.ingest({
    rows: ids.flatMap((id, i) => [{ t: "prompt", id, at: at(i), session: "s1", text: `message ${i}` }, ...(i % 2 ? [] : [call(`m${i}`, { prompt: id, at: at(i + 0.5) })])]),
  });
  const { total, prompts, unattributed } = await usage.sessionPrompts({ session: "s1" });
  assert.equal(total, 230);
  const used = prompts.flatMap((prompt) => prompt.attributed || []).concat(unattributed);
  assert.equal(used.reduce((sum, part) => sum + part.calls, 0), 115);
  assert.equal(prompts.length, 215); // the latest 200, and the 15 older ones with use
});


const OWNER = personFromEmail("");
const thread = (id, more = {}) => ({ t: "thread", id, home: "agents", thread: `t-${id}`, at: ago(5), ...more });
const turn = (name, hours, person) => ({ t: "turn", id: `${name}|${hours}`, at: ago(hours), thread: name, person });
/** Tokens by person, from what the page is sent. */
const byPerson = ({ names, events }) => {
  const sums = {};
  for (const event of events) sums[names.person[event[4]]] = (sums[names.person[event[4]]] || 0) + event[7];
  return sums;
};

test("a call goes to the person who wrote first, in a chat two people share", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("s1"), turn("t-s1", 4, "Ana"), turn("t-s1", 2, "Ben"),
      { t: "prompt", id: "p1", at: ago(3.9), session: "s1", text: "one" },
      { t: "prompt", id: "p2", at: ago(1.9), session: "s1", text: "two" },
      call("m1", { prompt: "p1", app: "t3-code", out: 10, at: ago(3.8) }),
      // Still running for Ana's prompt after Ben asked.
      call("m2", { prompt: "p1", app: "t3-code", out: 5, at: ago(1.5), sub: true }),
      call("m3", { prompt: "p2", app: "t3-code", out: 7, at: ago(1.8) }),
    ],
  });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(byPerson(index), { Ana: 22 });
  const { prompts } = await usage.sessionPrompts({ session: "s1" });
  assert.deepEqual(prompts.map((prompt) => [...new Set(prompt.parts.map((part) => part.person))]), [["Ana"], ["Ana"]]);
});

test("the owner's own number or email behind his name is him, and anyone else's is not", async () => {
  const usage = createClaudeUsage(dir);
  const names = [...YAN_PHONES].map((phone) => `${OWNER} (+1${phone})`).concat([...YAN_EMAILS].map((email) => `${OWNER} (${email})`));
  const others = [`${OWNER} (yan-other)`, `${OWNER} (+15550100)`, `${OWNER} (guest)`, `${OWNER}ny`];
  const people = [OWNER, ...names, ...others];
  await usage.ingest({
    machine: "studio",
    rows: people.flatMap((person, i) => [thread(`s${i}`), turn(`t-s${i}`, 4, person), call(`m${i}`, { session: `s${i}`, prompt: `p${i}`, app: "t3-code", out: 1 })]),
  });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(byPerson(index), { [OWNER]: names.length + 1, ...Object.fromEntries(others.map((name) => [name, 1])) });
  assert.equal(index.names.person.length, others.length + 1);
  const { prompts } = await usage.sessionPrompts({ session: "s1" });
  assert.equal(prompts[0].parts[0].person, OWNER);
});

test("a thread another one started is for the person who started that one", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("top"), turn("t-top", 4, "Ana"), turn("t-top", 2, "Ben"),
      thread("child", { at: ago(3), parent: "t-top", root: "t-top" }),
      thread("grandchild", { at: ago(1), parent: "t-child", root: "t-top" }),
      call("m1", { session: "child", prompt: "c", out: 3 }),
      call("m2", { session: "grandchild", prompt: "g", out: 4 }),
    ],
  });
  assert.deepEqual(byPerson(await usage.index({ now: NOW })), { Ana: 7 });
});

test("use that nothing puts a name to counts as the owner's, and the reason is kept off the page", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("agents"), thread("own", { home: "own" }), thread("late"),
      call("m1", { session: "agents", prompt: "a", app: "t3-code", out: 1 }),
      call("m2", { session: "gone", prompt: "b", app: "t3-code", out: 2 }),
      call("m3", { session: "late", prompt: "c", app: "t3-code", out: 4, at: ago(3) }),
      call("m4", { session: "own", prompt: "d", app: "t3-code", out: 8 }),
      call("m5", { session: "typed", prompt: "e", app: "cli", out: 16 }),
      call("m6", { session: "script", prompt: "f", app: "sdk-cli", out: 32 }),
    ],
  });
  await usage.ingest({ machine: "laptop", rows: [call("m7", { session: "laptop", prompt: "g", app: "t3-code", out: 64 })] });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(byPerson(index), { [OWNER]: 127 });
  assert.doesNotMatch(JSON.stringify(index), /unattributed/i);
  const list = await usage.defaulted();
  assert.deepEqual(list.map((chat) => [chat.session, chat.calls, /no T3 thread/.test(chat.why)]).sort(), [
    ["agents", 1, false], ["gone", 1, true], ["late", 1, false], ["script", 1, true],
  ]);
  for (const chat of list) assert.ok(!JSON.stringify(index).includes(chat.why));
});

test("a guest's use stays theirs when their agent runs claude in a shell, starts a thread or schedules a task", async () => {
  const usage = createClaudeUsage(dir);
  const hooked = { hook_event_name: "PreToolUse", tool_name: "mcp__t3-code__schedule_task", tool_input: { prompt: "later" } };
  const task = subagentHookOutput(hooked, "LIMITS", "t-chat").hookSpecificOutput.updatedInput.prompt.replace(/at [^\]]+/, `at ${ago(3.5)}`);
  const prompt = (id, hours, text) => ({ t: "prompt", id, session: id, at: ago(hours), text });
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("chat"), turn("t-chat", 4, "Ana"), turn("t-chat", 2, "Ben"),
      { t: "start", id: "shell", by: "chat" }, { t: "start", id: "deeper", by: "shell" },
      call("m1", { session: "shell", prompt: "a", app: "t3-code", out: 1, at: ago(3) }),
      call("m2", { session: "deeper", prompt: "b", app: "t3-code", out: 2, at: ago(3) }),
      thread("launched"), prompt("launched", 3, '[T3 Code: the agent in T3 thread "t-chat" sent this message, not the user.]\n\ngo'),
      call("m3", { session: "launched", prompt: "launched", app: "t3-code", out: 4, at: ago(3) }),
      // It ran after Ben asked for something else, and it is still Ana's.
      thread("task"), prompt("task", 1, `[T3 Code: scheduled task "x" sent this prompt, not the user typing in this chat.]\n\n${task}`),
      call("m4", { session: "task", prompt: "task", app: "t3-code", out: 8, at: ago(0.9) }),
      // Someone who only writes such a line is not believed.
      thread("quoted"), prompt("quoted", 1, 'say: [T3 Code: the agent in T3 thread "t-chat" sent this message, not the user.]'),
      call("m5", { session: "quoted", prompt: "quoted", app: "t3-code", out: 16, at: ago(0.9) }),
    ],
  });
  assert.deepEqual(byPerson(await usage.index({ now: NOW })), { Ana: 15, [OWNER]: 16 });
  assert.deepEqual((await usage.defaulted()).map((chat) => chat.session), ["quoted"]);
});

test("threads that point at each other still end", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("a", { parent: "t-b", root: "t-b" }), thread("b", { parent: "t-a", root: "t-a" }),
      { t: "start", id: "x", by: "y" }, { t: "start", id: "y", by: "x" },
      call("m1", { session: "a", prompt: "a", app: "t3-code", out: 1 }), call("m2", { session: "x", prompt: "b", app: "t3-code", out: 2 }),
    ],
  });
  assert.deepEqual(byPerson(await usage.index({ now: NOW })), { [OWNER]: 3 });
});

test("people add up to the whole in every range, and keep one order", async () => {
  const usage = createClaudeUsage(dir);
  const rows = [thread("s1"), turn("t-s1", 1, "Ana"), thread("s2"), turn("t-s2", 1, "Zed"), thread("s3"), turn("t-s3", 1, VISITORS)];
  const session = (i) => (i % 7 === 0 ? "gone" : i > 30 ? "s2" : i > 10 ? "s1" : "s3");
  for (let i = 0; i < 60; i++) rows.push(call(`m${i}`, { session: session(i), prompt: `p${i}`, app: "t3-code", out: i + 1, at: ago(i * 10) }));
  rows.push(call("mine", { session: "x", prompt: "x", out: 1000 }));
  await usage.ingest({ machine: "studio", rows });
  for (const from of [undefined, ago(24 * 20), ago(24 * 60)]) {
    const index = await usage.index({ now: NOW, from });
    assert.deepEqual(index.names.person, [OWNER, "Zed", "Ana", VISITORS]);
    const inRange = rows.filter((row) => row.t === "call" && Date.parse(row.at) >= Date.parse(index.loadedFrom));
    const sums = byPerson(index);
    assert.equal(Object.values(sums).reduce((a, b) => a + b, 0), inRange.reduce((sum, row) => sum + row.out, 0));
  }
});

test("a finished turn in the agents' own log names its person, also for use from before turns were noted", async () => {
  const log = join(dir, "turn-log");
  await mkdir(log);
  const done = { source: "sdk", conversationId: "t-s1", startedAt: ago(2), person: "Ana", prompt: "hi" };
  await appendFile(join(log, "2030-01-10.jsonl"), `${JSON.stringify({ source: "billing", at: ago(1) })}\n${JSON.stringify(done)}\n`);
  const usage = createClaudeUsage(dir, log);
  await usage.ingest({ machine: "studio", rows: [thread("s1"), call("m1", { app: "t3-code", out: 3 })] });
  assert.deepEqual(byPerson(await usage.index({ now: NOW })), { Ana: 3 });
});

/** Output tokens by agent, from what the page is sent. */
const byJob = ({ names, events }) => {
  const sums = {};
  for (const event of events) sums[names.job[event[5]]] = (sums[names.job[event[5]]] || 0) + event[7];
  return sums;
};
const total = (sums) => Object.values(sums).reduce((a, b) => a + b, 0);
const NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n";

test("every agent is listed before it has run, and nothing sorts use by chat or subagent", async () => {
  const { names } = await createClaudeUsage(dir).index({ now: NOW });
  assert.deepEqual(Object.keys(names).sort(), ["effort", "job", "model", "person", "project", "session"]);
  for (const label of ["Nightly brain", "Daily briefing", "Chat titles", "Personal chat"]) assert.ok(names.job.includes(label), label);
  assert.equal(new Set(names.job).size, names.job.length);
});

test("a run has the job it said when it started, and so does everything it starts", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("s1"), { ...turn("t-s1", 4, OWNER), job: "synthesis" },
      thread("child", { at: ago(3), parent: "t-s1", root: "t-s1" }),
      thread("deep", { at: ago(2), parent: "t-child", root: "t-s1" }),
      call("m1", { app: "t3-code", out: 1 }),
      call("m2", { app: "t3-code", out: 2, sub: true }),
      call("m3", { app: "t3-code", out: 4, session: "child", prompt: "c" }),
      call("m4", { app: "t3-code", out: 8, session: "deep", prompt: "d" }),
      thread("new"), { ...turn("t-new", 4, OWNER), job: "some-new-job" }, call("m5", { app: "t3-code", out: 16, session: "new", prompt: "n" }),
      thread("none"), call("m6", { app: "t3-code", out: 32, session: "none", prompt: "x" }),
      thread("own", { home: "own" }), call("m7", { app: "t3-code", out: 64, session: "own", prompt: "o" }),
      call("m8", { app: "cli", out: 128, session: "typed", prompt: "t" }),
    ],
  });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(byJob(index), { "Nightly brain": 15, "Some new job": 16, Other: 32, "Coding chats": 192 });
  assert.equal(total(byJob(index)), total(byPerson(index)));
  const { prompts } = await usage.sessionPrompts({ session: "child" });
  assert.deepEqual(prompts[0].parts.map((part) => part.job), ["Nightly brain"]);
});

test("a chat with a title that says nothing has the name of the agent that used the most in it", async () => {
  const usage = createClaudeUsage(dir);
  const run = (id, title, job, out) => [
    thread(id), { ...turn(`t-${id}`, 4, OWNER), ...(job && { job }) }, { t: "session", id, title },
    call(`m-${id}`, { app: "t3-code", session: id, prompt: `p-${id}`, out, at: ago(3) }),
  ];
  await usage.ingest({
    machine: "studio",
    rows: [
      ...run("plain", "Scheduled agent", "chat-title", 1),
      ...run("mixed", "Personal Agent", "personal-chat", 1), { ...turn("t-mixed", 2, OWNER), job: "future-agent" },
      call("m-more", { app: "t3-code", session: "mixed", prompt: "later", out: 9 }),
      ...run("real", "Page fix", "personal-chat", 1),
      ...run("unknown", "Scheduled agent", "", 1),
      { t: "session", id: "typed", title: "Personal Agent" }, call("m-typed", { session: "typed", prompt: "t" }),
    ],
  });
  const { titles } = await usage.index({ now: NOW });
  assert.deepEqual(titles, { plain: "Chat titles", mixed: "Future agent", real: "Page fix", unknown: "Scheduled agent", typed: "Personal Agent" });
});

test("an agent's chat goes by its saved title, and only for a reader who can open that chat", async () => {
  const turnLog = join(dir, "turn-log");
  await mkdir(turnLog);
  const finished = { source: "sdk", conversationId: "t-old", threadId: "chat-old", startedAt: ago(4), person: OWNER, kind: "teams-agent" };
  await appendFile(join(turnLog, "2030-01-10.jsonl"), `${JSON.stringify(finished)}\n`);
  const run = (id, job, chat) => [
    thread(id), { ...turn(`t-${id}`, 4, OWNER), job, ...(chat && { chat: { id: chat } }) }, { t: "session", id, title: "Personal Agent" },
    call(`m-${id}`, { app: "t3-code", session: id, prompt: `p-${id}`, at: ago(3) }),
  ];
  const usage = createClaudeUsage(dir, turnLog);
  await usage.ingest({
    machine: "studio",
    rows: [...run("old", "teams-agent"), ...run("running", "personal-chat", "chat-new"), ...run("helper", "chat-title", "chat-new"), ...run("gone", "future-agent", "chat-gone"), ...run("none", "calendar-on-demand")],
  });
  const chatTitles = new Map([["chat-old", "Teams: <b>Flights</b>"], ["chat-new", "Packet review"]]);
  const mine = await usage.index({ now: NOW, chatTitles });
  assert.deepEqual(mine.titles, { old: "Teams: <b>Flights</b>", running: "Packet review", helper: "Packet review", gone: jobLabel("future-agent"), none: jobLabel("calendar-on-demand") });
  assert.deepEqual(mine.agents, { old: jobLabel("teams-agent"), running: jobLabel("personal-chat"), helper: jobLabel("chat-title") });
  // A new title shows at once, and nothing of it stays for someone else.
  assert.equal((await usage.index({ now: NOW, chatTitles: new Map([["chat-old", "Renamed"]]) })).titles.old, "Renamed");
  const other = await usage.index({ now: NOW });
  assert.equal(other.titles.old, jobLabel("teams-agent"));
  assert.deepEqual(other.agents, {});
});

test("each effort of a model has its own row, and they add up to the model", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ rows: [call("m1", { out: 1 }), call("m2", { out: 2 }), call("m3", { out: 4, effort: "medium" }), call("m4", { out: 8, effort: undefined })] });
  const { names, events } = await usage.index({ now: NOW });
  assert.deepEqual(names.model, ["Opus 5.6"]);
  assert.deepEqual(events.map((event) => [names.effort[event[13]], event[7]]).sort(), [["", 8], ["high", 3], ["medium", 4]]);
});

test("one chat's turns can be different jobs", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("s1"), { ...turn("t-s1", 4, "Ana"), job: "personal-chat" }, { ...turn("t-s1", 2, "Ana"), job: "future-agent" },
      call("m1", { app: "t3-code", out: 1, prompt: "p1", at: ago(3) }), call("m2", { app: "t3-code", out: 2, prompt: "p2", at: ago(1) }),
    ],
  });
  assert.deepEqual(byJob(await usage.index({ now: NOW })), { "Personal chat": 1, "Future agent": 2 });
});

test("a turn from before jobs were noted has the job its chat says next, and its thread keeps its person", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("s1"), turn("t-s1", 4, "Ana"), { ...turn("t-s1", 2, "Ben"), job: "personal-chat" }, { ...turn("t-s1", 0.5, "Ben"), job: "future-agent" },
      thread("child", { at: ago(3.5), parent: "t-s1", root: "t-s1" }),
      call("m1", { app: "t3-code", out: 1, prompt: "p1", at: ago(3) }), call("m2", { app: "t3-code", out: 2, prompt: "p2", at: ago(1) }),
      call("m3", { app: "t3-code", out: 4, session: "child", prompt: "c", at: ago(3) }),
      thread("s2"), turn("t-s2", 4, "Ana"), call("m4", { app: "t3-code", out: 8, session: "s2", prompt: "x" }),
    ],
  });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(byJob(index), { "Personal chat": 7, Other: 8 });
  assert.deepEqual(byPerson(index), { Ana: 15 });
});


test("an older run gets its job from the agents' log, by its whole prompt, and nothing stored changes", async () => {
  const log = join(dir, "turn-log");
  await mkdir(log);
  const long = "Compose the day.\n" + "x".repeat(5000);
  const row = (kind, prompt, more) => JSON.stringify({ source: "sdk", kind, prompt, startedAt: ago(3), at: ago(2), person: OWNER, ...more }) + "\n";
  await appendFile(
    join(log, "2030-01-10.jsonl"),
    row("location-history", long) + row("lint", "Same words") + row("actions", "Same words") + row("lint", "Same words") + row("imessage-agent", "hello", { conversationId: "t-chat" })
  );
  const usage = createClaudeUsage(dir, log);
  const prompt = (session, text) => ({ t: "prompt", id: `p-${session}`, at: ago(2.9), session, text: (NOTE + text).slice(0, 2000) });
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("a"), prompt("a", long), call("m1", { app: "t3-code", session: "a", prompt: "p-a", out: 1 }),
      thread("b"), prompt("b", "Same words"), call("m2", { app: "t3-code", session: "b", prompt: "p-b", out: 2 }),
      thread("c"), prompt("c", "Reply with only a short chat list title for this first user message.\nhi"), call("m3", { app: "t3-code", session: "c", prompt: "p-c", out: 4 }),
      thread("own", { home: "own" }), prompt("own", long), call("m4", { app: "t3-code", session: "own", prompt: "p-own", out: 8 }),
      thread("chat"), call("m5", { app: "t3-code", session: "chat", prompt: "p-chat", out: 16 }),
    ],
  });
  const stored = async () => lines("rows/" + (await readdir(join(dir, "rows")))[0]);
  const before = await stored();
  assert.deepEqual(byJob(await usage.index({ now: NOW })), { "Location history": 1, Other: 2, "Chat titles": 4, "Coding chats": 8, "iMessage agent": 16 });
  assert.deepEqual(await stored(), before);
});

test("an agent in the dashboard's tree has the same name here", async () => {
  const { names } = await createClaudeUsage(dir).index({ now: NOW });
  const inTree = agentTree.agents.flatMap(({ name, runs }) => runs.filter((run) => run.job).map((run) => ({ ...run, agent: name })));
  assert.ok(inTree.length > 20);
  for (const run of inTree) assert.equal(jobLabel(run.job), run.agent);
  // A part has no row of its own.
  const agents = new Set(agentTree.agents.map((agent) => agent.name));
  for (const run of inTree) assert.ok(agents.has(run.name) || !names.job.includes(run.name), run.name);
  assert.ok(names.job.includes("Daily briefing"));
});

test("an agent's parts add up under its name", async () => {
  const usage = createClaudeUsage(dir);
  const run = (id, job, out) => [thread(id), { ...turn(`t-${id}`, 3, OWNER), job }, call(`m-${id}`, { app: "t3-code", session: id, prompt: `p-${id}`, out })];
  await usage.ingest({
    machine: "studio",
    rows: [
      ...run("fix", "urgent-fix", 1), ...run("news", "daily-briefing-news", 2), ...run("recap", "daily-briefing-agent-recap", 4),
      ...run("unslop", "daily-briefing-unslop", 8), ...run("old", "daily-briefing", 16),
      ...run("compose", "location-compose", 32), ...run("triage", "triage", 64), ...run("people", "context-synthesis", 128),
    ],
  });
  assert.deepEqual(byJob(await usage.index({ now: NOW })), { "Daily briefing": 31, "Location history": 32, "Nightly brain": 192 });
});


test("the T3 home splits the agents' project from this one, and only another repo keeps its name", async () => {
  const usage = createClaudeUsage(dir);
  const home = basename(join(import.meta.dirname, ".."));
  const day = { app: "t3-code", project: "2030-01-10" };
  await usage.ingest({
    machine: "studio",
    rows: [
      thread("s1"), call("m1", { ...day, out: 1 }),
      call("m2", { project: home, out: 2 }),
      { t: "start", id: "shell", by: "s1" }, call("m3", { project: home, app: "sdk-cli", out: 4, session: "shell", prompt: "s" }),
      thread("own", { home: "own" }), call("m4", { ...day, out: 8, session: "own", prompt: "o" }),
      call("m5", { project: "temp", app: "sdk-cli", out: 16, session: "test", prompt: "t" }),
      call("m6", { project: home, out: 32, session: "own", prompt: "o" }),
      call("m7", { project: "demo", out: 64, session: "own", prompt: "o" }),
    ],
  });
  const { names, events } = await usage.index({ now: NOW });
  const sums = {};
  for (const event of events) sums[names.project[event[3]]] = (sums[names.project[event[3]]] || 0) + event[7];
  assert.deepEqual(sums, { [`${home}-agents`]: 7, [home]: 56, demo: 64 });
  const { prompts } = await usage.sessionPrompts({ session: "shell" });
  assert.deepEqual(prompts[0].parts.map((part) => part.project), [`${home}-agents`]);
});

test("the same thread, turn or start is stored once", async () => {
  const usage = createClaudeUsage(dir);
  const rows = [thread("s1"), turn("t-s1", 1, "Ana"), { t: "start", id: "s2", by: "s1" }];
  assert.equal((await usage.ingest({ machine: "studio", rows })).stored, 3);
  assert.equal((await usage.ingest({ machine: "studio", rows })).stored, 0);
});

test("keeps only the kinds of row it knows", async () => {
  const usage = createClaudeUsage(dir);
  assert.equal((await usage.ingest({ rows: [{ t: "other", id: "x" }, null, { t: "call" }] })).stored, 0);
  assert.deepEqual((await readdir(dir)).sort(), ["status.json"]);
});

test("a model limit has its own key", () => {
  assert.equal(limitKey({ kind: "weekly_all", scope: "" }), "weekly_all");
  assert.equal(limitKey({ kind: "weekly_scoped", scope: "Fable" }), "weekly_scoped:Fable");
});

test("an opened chat says who wrote each prompt, and that text is in a file of its own", async () => {
  const usage = createClaudeUsage(dir);
  const text = "Automatic text. ".repeat(125);
  const parts = { t: "parts", id: "p1", at: ago(1), by: "person", source: "teams", sender: "Sam", said: "hello", before: text, after: "" };
  const rows = [call("m1"), { t: "prompt", id: "p1", at: ago(1), session: "s1", text }, parts];
  assert.equal((await usage.ingest({ rows })).stored, 3);
  assert.equal((await usage.ingest({ rows })).stored, 0);
  assert.equal((await createClaudeUsage(dir).ingest({ rows: [parts] })).stored, 0);
  const { prompts } = await usage.sessionPrompts({ session: "s1" });
  assert.equal(prompts[0].text, text);
  assert.deepEqual(prompts[0].message, { by: "person", source: "teams", sender: "Sam", said: "hello", before: text, after: "" });
  assert.deepEqual(await readdir(join(dir, "parts")), [`${ago(1).slice(0, 10)}.jsonl`]);
  assert.ok(!(await readFile(join(dir, "rows", (await readdir(join(dir, "rows")))[0]), "utf8")).includes('"said"'));
  assert.ok(!JSON.stringify(await usage.index({ now: NOW })).includes('"said"'));
});

test("a sender stored with the chat and account after the name is still one person, and never a guest called the same", async () => {
  const usage = createClaudeUsage(dir);
  const ask = (id, sender, more = {}) => ({ t: "ask", id, at: ago(2), session: `s-${id}`, by: "person", sender, ...more });
  const tagged = "Yan, in the web app (account confirmed)";
  const asks = [ask("a", "Yan"), ask("b", tagged), ask("c", "Yan (account confirmed)", { guest: true }), ask("d", 'Sam (not Yan), on Teams (account confirmed: teams:sam)'), ask("e", "Sam")];
  await usage.ingest({
    rows: asks.flatMap((row) => [
      { t: "thread", id: row.session, home: "agents", thread: `t-${row.id}`, at: ago(3) },
      { t: "turn", id: `t-${row.id}|x`, thread: `t-${row.id}`, at: ago(3), person: row.id === "c" ? "Yan (yan-other)" : "Kaia" },
      row,
      call(`m-${row.id}`, { session: row.session, prompt: row.id, app: "sdk-ts" }),
    ]).concat({ t: "parts", id: "b", at: ago(2), by: "person", source: "personal-agent", sender: tagged, said: "hi", before: "", after: "" }),
  });
  const { names, events } = await usage.index({ now: NOW });
  const calls = Object.fromEntries(names.person.map((name, i) => [name, events.filter((event) => event[4] === i).reduce((sum, event) => sum + event[12], 0)]));
  assert.deepEqual(calls, { Yan: 2, Sam: 2, "Yan (yan-other)": 1 });
  assert.equal((await usage.sessionPrompts({ session: "s-b" })).prompts[0].message.sender, "Yan");
});

test("a prompt with no parts on file is split from the text there is, and says when that is not all of it", async () => {
  const usage = createClaudeUsage(dir);
  const at = ago(1);
  const long = "[T3 Code: the agent in T3 thread \"x\" sent this message, not the user.]\n\nGoal: tidy up.\n".padEnd(2000, "z");
  await usage.ingest({
    rows: [
      call("m1", { app: "t3-code" }), { t: "prompt", id: "p1", at, session: "s1", text: "fix it" },
      call("m2", { app: "t3-code", prompt: "p2" }), { t: "prompt", id: "p2", at, session: "s1", text: long },
      call("m3", { prompt: "p3" }),
    ],
  });
  const { prompts } = await usage.sessionPrompts({ session: "s1" });
  const message = Object.fromEntries(prompts.map((row) => [row.id, row.message]));
  assert.deepEqual(message.p1, { by: "person", source: "t3", said: "fix it", before: "", after: "" });
  assert.deepEqual([message.p2.by, message.p2.title, message.p2.incomplete], ["agent", "tidy up.", true]);
  assert.equal(message.p3, null);
});

test("a notice is found by its first answer, also past midnight, and a real prompt replaces it", async () => {
  const usage = createClaudeUsage(dir);
  const notice = { t: "parts", id: "p1", at: "2030-01-09T23:59:59Z", by: "system", source: "notice", said: "", before: "x", after: "", title: "Build finished" };
  await usage.ingest({ rows: [call("m1", { at: "2030-01-10T00:00:05Z" }), notice, { ...notice, id: "../p", at: "../../x" }] });
  assert.equal((await usage.sessionPrompts({ session: "s1" })).prompts[0].message.title, "Build finished");
  assert.deepEqual(await readdir(join(dir, "parts")), ["2030-01-09.jsonl"]);
  await usage.ingest({ rows: [{ ...notice, by: "person", source: "t3", said: "go on" }, notice] });
  assert.equal((await usage.sessionPrompts({ session: "s1" })).prompts[0].message.said, "go on");
});
