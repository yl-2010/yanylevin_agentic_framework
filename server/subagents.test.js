import "./fake-senders.js";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Before any import: everything this file writes stays in a folder of its own.
const ROOT = await mkdtemp(join(tmpdir(), "subagents-"));
Object.assign(process.env, {
  USAGE_DIR: join(ROOT, "usage"),
  USAGE_LIVE_DIR: join(ROOT, "usage-live"),
  GUEST_LIMITS_PATH: join(ROOT, "limits.json"),
  DELEGATE_WATCH_FILE: join(ROOT, "watches.json"),
  SUBAGENT_LIMITS_DIR: join(ROOT, "subagent-limits"),
  VAULT_ACCESS_DIR: join(ROOT, "vault-access"),
  CHANNEL_SEND_LOG_PATH: join(ROOT, "sends.jsonl"),
  OPEN_TURNS_FILE: join(ROOT, "open-turns.json"),
  SUBAGENT_TASKS_FILE: join(ROOT, "tasks.json"),
  T3_AGENT_HOME: join(ROOT, "t3"),
});
delete process.env.T3CODE_THREAD_ID;

const { setLocalAgentFactoryForTests } = await import("./agent-turns.js");
const { recordChannelSend } = await import("./channel-send-log.js");
const { evaluateGuestMention, loadLimitState, lostMentionCharges } = await import("./guest-agent.js");
const { chatHistoryDirRel, isSubagentId, listChatHistory, loadChatHistory, parseChatHistoryMessages, parseChatHistoryMeta } = await import("./home-chat-history.js");
const { markFutureAgentStatus, readFutureAgent } = await import("./future-agents.js");
const { FULL_ACCESS_EMAILS } = await import("./identity.js");
const { isMessageRow, isSubagentRow } = await import("./message-sender.js");
const { listOpenTurns } = await import("./open-turns.js");
const { changeSubagentTasks, latestTask, MAX_WAKE_TRIES, reloadSubagentTasksForTests, subagentTasks, wakeText } = await import("./subagents.js");
const { noteTurn } = await import("./usage-people.js");
const { readVaultAccess, saveVaultAccess } = await import("./vault-access.js");
const { setT3ChatSendEventsForTests, setT3ClientForTests, setT3DelegatePollForTests } = await import("./t3-runtime.js");
const {
  busySessionCount,
  channelTurnNeedsResume,
  discardAgentSessionForTests,
  findUnansweredChannelThreads,
  getActiveAgent,
  getAgentState,
  setParentRetryForTests,
  getModelOptions,
  getRunningAgents,
  installAgentSessionForTests,
  listAgentChats,
  messageAgent,
  recoverOpenTurns,
  restartFutureAgentLive,
  resumeAgent,
  scheduleFutureAgentLive,
  settleLostMentions,
  startScheduledTurnForTests,
  stopAgent,
} = await import("./personal-agent.js");

after(() => rm(ROOT, { recursive: true, force: true }));

// Not Yan: a finished turn of Yan's starts a memory pass on a real model.
const OWNER = "neighbor@example.com";
const FRIEND = "friend@example.com";
/** Someone with a personal agent of their own. */
const PERSON = [...FULL_ACCESS_EMAILS].find((email) => email !== "you@example.com") || "";
const WHERE = { workspace: "jype", root: ROOT };
const CHAT = "19:subagent-test";
const slug = "general-person";
const people = [{ id: `people/${slug}`, kind: "person", name: "General Person", fields: { emails: ["general@example.com"] } }];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what = "timed out", tries = 600) {
  for (let i = 0; i < tries; i += 1) {
    const got = await fn();
    if (got) return got;
    await wait(5);
  }
  throw new Error(typeof what === "function" ? what() : what);
}

/**
 * One message that reached a model. The test plays the model: it calls the
 * turn's tools and ends the turn.
 * @typedef {{ thread: string, text: string, tools: Record<string, Function>, over: boolean, done: (text?: string) => void, fail: (text?: string) => void }} Turn
 */
/** @type {Turn[]} */
let turns = [];
let made = 0;
/** What ends a turn by itself. @type {(turn: Turn) => void} */
let onTurn = () => {};
/** What goes on while T3 takes a message. @type {(text: string) => any} */
let handing = () => {};
/** A send that throws, as when T3 does not take it. @type {(text: string) => boolean} */
let refuse = () => false;

setLocalAgentFactoryForTests(async ({ agentId = `agent-${++made}` } = {}) => ({
  agentId,
  async send(payload, opts) {
    const text = typeof payload === "string" ? payload : payload.text || JSON.stringify(payload);
    await handing(text);
    if (refuse(text)) throw new Error("T3 did not take it");
    // A thread has one run. T3 ends the one before.
    for (const row of turns) if (row.thread === agentId && !row.over) row.fail("cancelled");
    let end;
    const over = new Promise((resolve) => (end = resolve));
    const turn = {
      thread: agentId,
      text,
      model: opts.model,
      sentAt: Date.now(),
      over: false,
      specs: opts.local?.customTools || {},
      tools: Object.fromEntries(Object.entries(opts.local?.customTools || {}).map(([name, tool]) => [name, tool.execute])),
      end(result) {
        turn.over = true;
        turn.result = result;
        end(result);
      },
      done: (reply = "Done") => turn.end({ status: "finished", result: reply }),
      fail: (error = "it broke") => turn.end({ status: "error", result: "", error }),
      /** A line between two steps. */
      line: (words) => lines.push({ type: "assistant", message: { content: [{ type: "text", text: words }] }, startedAt: new Date().toISOString() }),
    };
    const lines = [];
    saveVaultAccess(agentId, typeof opts.ownerTurn === "function" ? opts.ownerTurn() : opts.ownerTurn);
    await noteTurn({ thread: agentId, person: opts.person, job: opts.job, ...opts.asker?.() });
    turns.push(turn);
    onTurn(turn);
    return {
      async *stream() {
        while (!turn.over || lines.length) {
          if (lines.length) yield lines.shift();
          else await Promise.race([over, wait(2)]);
        }
      },
      wait: () => over,
      async stepAside({ always = false } = {}) {
        if (!always || turn.over) return false;
        turn.steered = true;
        turn.end({ status: "finished", result: "" });
        return true;
      },
      async cancel() {
        turn.stopped = true;
        if (!turn.over) turn.fail("cancelled");
      },
    };
  },
}));
setT3ChatSendEventsForTests(() => []);
setT3DelegatePollForTests(5);

/** The next message to a model that has these words. @param {string} words @returns {Promise<Turn>} */
let seen = new Set();
async function turn(words) {
  const found = await until(
    () => turns.find((row) => !seen.has(row) && row.text.includes(words)),
    () => `no turn with "${words}". There were: ${turns.map((row) => row.text.slice(-120)).join("\n---\n")}`
  );
  seen.add(found);
  return found;
}

/** @type {string[]} */
let chats = [];
let n = 0;
function chat(extra = {}) {
  const sid = `parent-${++n}`;
  const session = {
    agent: null,
    email: OWNER,
    workspace: "jype",
    status: "idle",
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    // Two earlier messages, so no title is written.
    messages: ["one", "two"].map((content, i) => ({ role: "user", content, at: new Date(Date.now() - 60_000 + i).toISOString() })),
    turnQueue: [],
    uploads: [],
    uploadDirRel: join(ROOT, "uploads", sid),
    historyRoot: ROOT,
    ephemeralPinned: true,
    // In its file from the start, so no title job looks at it.
    listTitle: "Summer Trip Plan",
    forceListTitle: true,
    ...extra,
  };
  installAgentSessionForTests(sid, session);
  chats.push(sid);
  return { sid, session };
}
const say = (sid, text, { email = OWNER, interrupt = false, ...opts } = {}) =>
  messageAgent(sid, email, text, [], { client: "web", workspace: "jype" }, interrupt, opts);
const state = (sid, opts = {}) => getAgentState(sid, OWNER, { ...WHERE, ...opts });
const load = (sid) => loadChatHistory({ email: OWNER, sessionId: sid, workspace: "jype", root: ROOT });
const start = async (from, title, task = `Do: ${title}`) => JSON.parse(await from.tools.run_subagent({ task, title })).taskId;
const boxes = async (sid) => (await state(sid)).subagents.map((row) => row.title);
/** What the chat shows after its two old messages. */
const shown = async (sid) => (await state(sid)).messages.slice(2).map((m) => m.content);
const results = async (sid) => (await state(sid)).messages.filter((m) => m.subagentResults).map((m) => m.subagentResults[0]);
const mainIs = (sid, status) => until(async () => (await state(sid)).main.status === status, `main never ${status}`);
/** Nothing is left to do in this chat. */
const quiet = async (sid) => {
  await until(async () => (await state(sid)).status !== "running", "never quiet");
  await wait(20);
};

/** A parent whose first turn started these and is over. */
async function launched(titles, extra) {
  const made = chat(extra);
  await say(made.sid, "Plan the trip");
  const main = await turn("Plan the trip");
  const ids = [];
  for (const title of titles) ids.push(await start(main, title));
  const kids = await Promise.all(titles.map((title) => turn(`Do: ${title}`)));
  main.done("On it");
  await mainIs(made.sid, "idle");
  return { ...made, main, ids, kids };
}

beforeEach(async () => {
  turns = [];
  seen = new Set();
  onTurn = () => {};
  refuse = () => false;
  handing = () => {};
  await rm(process.env.GUEST_LIMITS_PATH, { force: true });
});
afterEach(async () => {
  // The chats first, or a turn that fails here is tried again.
  for (const id of new Set([...chats, ...subagentTasks().map((task) => task.childId)])) discardAgentSessionForTests(id);
  for (const row of turns) if (!row.over) row.fail("test over");
  await wait(10);
  chats = [];
  changeSubagentTasks(subagentTasks(), { status: "cancelled", delivery: "none", told: true, saved: true });
});

describe("a thread and its subagents", () => {
  it("starts two side by side, ends its own turn, and is woken by each one", async () => {
    const { sid, ids, kids, main } = await launched(["Find hotels", "Find flights"]);
    assert.ok(ids.every(isSubagentId));
    assert.deepEqual(Object.keys(main.tools).filter((name) => name.includes("subagent")), ["run_subagent", "subagent_status", "message_subagent", "stop_subagent"]);
    const now = await state(sid);
    assert.equal(now.status, "running");
    assert.deepEqual(now.main, { status: "idle", workingLabel: null });
    assert.deepEqual(now.subagents.map((row) => [row.sessionId, row.title, row.status]), [[ids[0], "Find hotels", "running"], [ids[1], "Find flights", "running"]]);
    assert.ok(now.subagents.every((row) => row.workingLabel && Date.parse(row.startedAt) && row.lastUpdate === null));
    assert.equal(now.queueLength, 0);

    // The tools server keeps one description for each name, so they have to agree.
    for (const [name, spec] of Object.entries(kids[0].specs)) {
      assert.deepEqual([spec.description, spec.inputSchema], [main.specs[name].description, main.specs[name].inputSchema], name);
    }

    // A progress update shows on its box and in its own chat.
    await kids[1].tools.send_chat_message({ text: "Three  left\nto check" });
    assert.equal((await state(sid)).subagents[1].lastUpdate, "Three left to check");

    kids[0].done("The Grand has rooms");
    const wake = await turn("The Grand has rooms");
    assert.match(wake.text, /Nobody typed this message/);
    assert.match(wake.text, /Still running: "Find flights"/);
    const during = await state(sid);
    assert.equal(during.main.status, "running");
    assert.deepEqual(during.subagents.map((row) => row.title), ["Find flights"]);
    assert.deepEqual(await results(sid), [{ sessionId: ids[0], title: "Find hotels", status: "completed" }]);
    wake.done("Hotel is found");
    await mainIs(sid, "idle");
    assert.equal((await state(sid)).status, "running");

    kids[1].done("KLM at nine");
    (await turn("KLM at nine")).done("All set");
    await quiet(sid);
    assert.deepEqual(await shown(sid), ["Plan the trip", "On it", "Subagent finished: Find hotels", "Hotel is found", "Subagent finished: Find flights", "All set"]);
    assert.deepEqual((await state(sid)).subagents, []);
    assert.equal(turns.length, 5);
    assert.ok(ids.every((id) => latestTask(id).delivery === "delivered"));
    assert.deepEqual(listOpenTurns(), []);
  });

  it("has every tool the thread has, but for the thread's own row and screen", async () => {
    const { main, kids, ids } = await launched(["Find hotels"], { writePage: "page-1", origin: "write" });
    const own = ["open_home_page", "hide_chat_soon", "hide_chat", "set_chat_list", "keep_voice_chat", "voice_card"];
    const missing = Object.keys(main.tools).filter((name) => !kids[0].tools[name] && !own.includes(name));
    assert.deepEqual(missing, []);
    for (const name of ["schedule_future_agent", "message_agent", "send_chat_message"]) assert.ok(kids[0].tools[name], name);
    assert.ok(Object.keys(kids[0].tools).some((name) => name.startsWith("write_")));
    // What it writes to another thread can be answered.
    const other = chat();
    assert.match(await kids[0].tools.message_agent({ sessionId: other.sid, text: "Which week?" }), /mailed/);
    const asked = await turn("Which week?");
    assert.doesNotMatch(await asked.tools.message_agent({ sessionId: ids[0], text: "The first one" }), /that is a subagent/);
    kids[0].done("ok");
    asked.done("ok");
    await turn("The first one");
    // One it never heard from is not its to write to.
    assert.match(await main.tools.message_agent({ sessionId: ids[0], text: "Hello" }), /message_subagent/);
  });

  it("schedules for the chat its thread is in, also when only its own chat is loaded", async () => {
    const { sid, kids } = await launched(["Find hotels"], TEAMS);
    await until(() => load(sid), "never saved");
    const later = { runAt: new Date(Date.now() + 3 * 86400_000).toISOString(), prompt: "Check it" };
    const at = async () => (await readFutureAgent(JSON.parse(await kids[0].tools.schedule_future_agent(later)).sessionId, { root: ROOT })).origin?.chatId;
    assert.equal(await at(), CHAT);
    discardAgentSessionForTests(sid);
    assert.equal(await at(), CHAT);
    kids[0].done("The Grand");
    onTurn = (row) => row.done("ok");
    await turn("The Grand");
    await quiet(sid);
  });

  it("never looks idle between a subagent's end and the wake, and the row comes as the box goes", async () => {
    const { sid, kids } = await launched(["Find hotels"]);
    const steps = [];
    let looking = true;
    const look = (async () => {
      while (looking) {
        const s = await state(sid);
        steps.push({ status: s.status, main: s.main.status, boxes: s.subagents.length, rows: s.messages.filter((m) => m.subagentResults).length });
        await new Promise((r) => setImmediate(r));
      }
    })();
    kids[0].done("Found");
    await until(() => steps.some((s) => !s.boxes));
    const wake = await turn("Found");
    looking = false;
    await look;
    assert.ok(steps.every((s) => s.status === "running" && (s.boxes === 1 || s.main === "running")), JSON.stringify(steps));
    assert.ok(steps.every((s) => s.boxes + s.rows === 1), "the row is there as soon as the box is gone");
    wake.done();
    await quiet(sid);
  });

  it("keeps one copy when a wake closes with the line the chat already ends on", async () => {
    const { sid, kids } = await launched(["Find hotels", "Find flights"]);
    kids[0].done("The Grand");
    const first = await turn("The Grand");
    await first.tools.send_chat_message({ text: "The film is rendering", to: "chat" });
    first.done("The film is rendering");
    await mainIs(sid, "idle");
    kids[1].done("KLM at nine");
    (await turn("KLM at nine")).done("The film is rendering");
    await quiet(sid);
    const once = ["Plan the trip", "On it", "Subagent finished: Find hotels", "The film is rendering", "Subagent finished: Find flights"];
    assert.deepEqual(await shown(sid), once);
    // Someone asked, so the same words are an answer.
    await say(sid, "How is it going?");
    (await turn("How is it going?")).done("The film is rendering");
    await quiet(sid);
    assert.deepEqual(await shown(sid), [...once, "How is it going?", "The film is rendering"]);
  });

  it("puts a result that ends during a main turn in the chat at once, and wakes after that turn", async () => {
    const { sid, session } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    await start(main, "Find hotels");
    await start(main, "Find flights");
    const [a, b] = [await turn("Do: Find hotels"), await turn("Do: Find flights")];
    a.done("Report A");
    await until(async () => (await results(sid)).length === 1);
    let now = await state(sid);
    assert.deepEqual([now.status, now.main.status, now.subagents.length], ["running", "running", 1]);
    b.done("Report B");
    await until(async () => (await results(sid)).length === 2);
    assert.equal(turns.length, 3, "no wake while it works");
    assert.equal(session.turnQueue.length, 0);
    assert.equal((await state(sid)).queueLength, 0);
    main.done("Waiting for them");
    // Both in one.
    const wake = await turn("Report A");
    assert.match(wake.text, /Report B/);
    wake.done("All set");
    await quiet(sid);
    assert.equal(turns.length, 4);
    assert.equal((await results(sid)).length, 2, "a wake adds no second row");
    assert.equal((await shown(sid)).at(-1), "All set");
  });

  it("starts a message at once while only subagents run, and they go on", async () => {
    const { sid, kids } = await launched(["Find hotels"]);
    const reply = await say(sid, "Also check the weather");
    assert.equal(reply.queued, false);
    assert.equal(reply.queueLength, 0);
    assert.equal(reply.main.status, "running");
    assert.equal(reply.subagents.length, 1);
    const second = await turn("Also check the weather");
    // A message to a main turn that works waits in the queue, before the result.
    kids[0].done("The Grand");
    const queued = await say(sid, "And the food");
    assert.equal(queued.queued, true);
    second.done("Sunny");
    (await turn("And the food")).done("Good food");
    (await turn("The Grand")).done("All set");
    await quiet(sid);
    assert.equal((await shown(sid)).at(-1), "All set");
  });

  it("gives each ending a row, and wakes for a failure", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    // A run that fails is tried again first, and that has its own waits.
    onTurn = (row) => row.text.includes("Do: Find hotels") && !row.text.includes("[failed]") && row.fail("no network");
    kids[0].fail("no network");
    await until(() => latestTask(ids[0]).status === "failed", "never failed", 4000);
    const wake = await turn("[failed]");
    assert.match(wake.text, /What went wrong: .*no network/);
    assert.deepEqual(await results(sid), [{ sessionId: ids[0], title: "Find hotels", status: "failed" }]);
    assert.ok((await shown(sid)).includes("Subagent failed: Find hotels"));
    assert.equal((await state(ids[0])).subagent.status, "failed");
    wake.done("It failed");
    await quiet(sid);
  });

  it("does not wake for one the thread stopped, or whose report it read", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    const [a, b] = [await start(main, "Find hotels"), await start(main, "Find flights")];
    await turn("Do: Find hotels");
    (await turn("Do: Find flights")).done("KLM");
    await until(() => latestTask(b).status === "completed");
    assert.equal(JSON.parse(await main.tools.subagent_status({ taskId: b })).report, "KLM");
    assert.equal(JSON.parse(await main.tools.subagent_status({ taskId: a })).status, "running");
    assert.equal(await main.tools.stop_subagent({ taskId: a }), "stopped");
    assert.match(await main.tools.stop_subagent({ taskId: a }), /already ended/);
    assert.deepEqual((await results(sid)).map((row) => row.status).sort(), ["cancelled", "completed"]);
    assert.deepEqual(await boxes(sid), []);
    main.done("Done with both");
    await quiet(sid);
    assert.equal(turns.length, 3);
    // It knows, so the next turn is not told.
    await say(sid, "thanks");
    const next = await turn("thanks");
    assert.doesNotMatch(next.text, /were stopped since/);
    next.done();
    await quiet(sid);
  });

  it("tells the next turn about one a person stopped, once", async () => {
    const { sid, ids } = await launched(["Find hotels"]);
    assert.deepEqual(await stopAgent(ids[0], OWNER, WHERE), { ok: true, stopped: true });
    await quiet(sid);
    assert.equal(turns.length, 2, "no wake");
    assert.deepEqual((await results(sid)).map((row) => row.status), ["cancelled"]);
    assert.equal((await state(ids[0])).subagent.status, "cancelled");
    for (const [text, told] of [["what now", true], ["and then", false]]) {
      await say(sid, text);
      const next = await turn(text);
      assert.equal(/were stopped since your last turn: "Find hotels"/.test(next.text), told, text);
      next.done();
      await quiet(sid);
    }
  });

  it("stops the subagents with their parent", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    const under = await start(kids[0], "Look at one hotel");
    const deep = await turn("Do: Look at one hotel");
    await stopAgent(sid, OWNER, WHERE);
    await until(() => kids[0].over && deep.over);
    assert.deepEqual([ids[0], under].map((id) => latestTask(id).status), ["cancelled", "cancelled"]);
    await wait(30);
    assert.equal(turns.length, 3);
  });

  it("waits for a subagent's own subagent before its work is over", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    await start(kids[0], "Look at one hotel");
    const deep = await turn("Do: Look at one hotel");
    kids[0].done("Waiting for it");
    await until(async () => (await state(ids[0])).main.status === "idle");
    assert.equal(latestTask(ids[0]).status, "running");
    assert.deepEqual(await boxes(sid), ["Find hotels"]);
    deep.done("Nice pool");
    (await turn("Nice pool")).done("The Grand, nice pool");
    (await turn("The Grand, nice pool")).done("All set");
    await quiet(sid);
  });

  it("writes to a running one and to a finished one", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    const kid = await turn("Do: Find hotels");
    assert.match(await main.tools.message_subagent({ taskId: id, text: "Only with a pool" }), /^sent/);
    // The step it is on is not cut off, and nothing waits for the whole turn.
    const added = await turn("Only with a pool");
    assert.deepEqual([kid.steered, added.thread], [true, kid.thread]);
    assert.doesNotMatch(added.text, /interrupted/);
    assert.equal(listOpenTurns().filter((row) => row.sessionId === id).length, 1, "a restart finds it");
    added.done("With a pool");
    await until(() => latestTask(id).status === "completed");
    assert.equal(subagentTasks((task) => task.childId === id).length, 1);
    assert.match(await main.tools.message_subagent({ taskId: id, text: "Now the prices" }), /at work again/);
    assert.deepEqual(await boxes(sid), ["Find hotels"]);
    (await turn("Now the prices")).done("90 a night");
    await until(async () => (await results(sid)).length === 2);
    main.done("Waiting");
    const wake = await turn("90 a night");
    assert.match(wake.text, /With a pool/);
    wake.done();
    await quiet(sid);
    assert.match(await main.tools.message_subagent({ taskId: "subagent-nope", text: "x" }), /no subagent of yours/);
  });
});

describe("subagents of subagents", () => {
  const NAMES = ["Level one", "Level two", "Level three", "Level four", "Level five"];
  /** Each one starts the next, says that it waits, and ends its turn. */
  async function tower(depth = NAMES.length, opts = {}) {
    const { sid, session } = chat();
    await say(sid, "Plan the trip", opts);
    const main = await turn("Plan the trip");
    const levels = [{ id: sid, row: main }];
    for (const name of NAMES.slice(0, depth)) {
      const above = levels.at(-1);
      const id = await start(above.row, name);
      levels.push({ id, row: await turn(`Do: ${name}`) });
      above.row.done(`Waiting for ${name}`);
      await mainIs(above.id, "idle");
    }
    return { sid, session, levels, ids: levels.slice(1).map((one) => one.id), deepest: levels.at(-1).row };
  }
  /** Each level hears from the one below, and only then reports to the one above. */
  async function climb(ids, report) {
    for (let i = ids.length - 2; i >= 0; i -= 1) {
      const wake = await turn(report);
      for (const id of ids.slice(0, i + 1)) assert.equal(latestTask(id).status, "running", "not over before its own report");
      report = `${NAMES[i]} heard: ${report.length}`;
      wake.done(report);
    }
    return turn(report);
  }

  it("shows a box on each level, and wakes one level after the other", async () => {
    const { sid, ids, levels, deepest } = await tower();
    for (const [i, { id }] of levels.entries()) {
      const now = await state(id);
      assert.deepEqual([now.status, now.main.status, now.subagents.map((row) => row.sessionId)],
        ["running", i === ids.length ? "running" : "idle", ids.slice(i, i + 1)]);
      if (!i) continue;
      assert.equal(now.parent.sessionId, levels[i - 1].id);
      assert.deepEqual(now.subagent, { title: NAMES[i - 1], status: "running" });
      assert.deepEqual(levels[i].row.model, levels[0].row.model);
    }
    assert.match(deepest.text, /run_subagent works here as it does in a thread, at any depth/);
    const lists = JSON.stringify([await listAgentChats(OWNER, WHERE), await getRunningAgents(OWNER, WHERE)]);
    for (const id of ids) assert.ok(!lists.includes(id));
    deepest.done("The Grand");
    const wake = await climb(ids, "The Grand");
    assert.equal(turns.length, 11);
    assert.match(wake.text, /give the person the answer/);
    wake.done("Booked");
    await quiet(sid);
    for (const [i, { id }] of levels.slice(0, -1).entries()) {
      assert.deepEqual((await results(id)).map((row) => [row.sessionId, row.status]), [[ids[i], "completed"]]);
      assert.deepEqual(await boxes(id), []);
    }
    assert.ok(ids.every((id) => subagentTasks((task) => task.childId === id).length === 1));
  });

  it("tells a subagent that is woken to report to its thread", async () => {
    const { sid, ids, deepest } = await tower(2);
    deepest.done("The Grand");
    const wake = await turn("The Grand");
    assert.match(wake.text, /close with your own report when you have all of it/);
    assert.doesNotMatch(wake.text, /give the person the answer/);
    wake.done("First done");
    (await turn("First done")).done("ok");
    await quiet(sid);
    assert.equal(latestTask(ids[0]).result, "First done");
  });

  it("puts every level back to work when a person writes to the lowest one after all are done", async () => {
    const { sid, ids, deepest } = await tower(3);
    deepest.done("The Grand");
    (await climb(ids, "The Grand")).done("Booked");
    await quiet(sid);
    // Only its own chat is loaded, as after a restart.
    for (const id of ids) discardAgentSessionForTests(id);
    await state(ids[2]);
    await say(ids[2], "Any pool?", { email: FRIEND, app: true });
    const answer = await turn("Any pool?");
    for (const [i, id] of [sid, ids[0], ids[1]].entries()) {
      const now = await state(id);
      assert.deepEqual([now.status, now.main.status, now.subagents.map((row) => row.sessionId)], ["running", "idle", [ids[i]]]);
    }
    for (const id of ids) assert.equal(latestTask(id).sender.email, FRIEND);
    answer.done("Yes, on the roof");
    const wake = await climb(ids, "Yes, on the roof");
    assert.match(wake.text, /Then someone wrote to a subagent under it/);
    assert.match(wake.text, /Someone wrote to a subagent further down/);
    wake.done("It has a pool");
    await quiet(sid);
    assert.equal((await results(sid)).length, 2);
  });

  it("puts only the levels that had ended back to work, and the one still at work hears who wrote", async () => {
    const { sid, ids, levels, deepest } = await tower(3);
    const other = await start(levels[1].row, "Side job");
    const side = await turn("Do: Side job");
    deepest.done("The Grand");
    (await turn("The Grand")).done("Second done");
    (await turn("Second done")).done("Waiting for the side job");
    await until(() => latestTask(ids[1]).status === "completed");
    await say(ids[2], "Any pool?", { email: FRIEND, app: true });
    assert.deepEqual(ids.map((id) => subagentTasks((task) => task.childId === id).length), [1, 2, 2]);
    assert.deepEqual(latestTask(ids[0]).sender.alongside.map((one) => one.email), [FRIEND]);
    assert.equal(latestTask(other).status, "running");
    side.done("Side done");
    (await turn("Side done")).done("Still waiting");
    (await turn("Any pool?")).done("Yes, on the roof");
    (await climb(ids, "Yes, on the roof")).done("ok");
    await quiet(sid);
  });

  it("stops everything below, from any level, also what a person started again", async () => {
    const { sid, ids, deepest } = await tower(4);
    await stopAgent(ids[1], OWNER, WHERE);
    await until(() => deepest.over);
    assert.deepEqual(ids.map((id) => latestTask(id).status), ["running", "cancelled", "cancelled", "cancelled"]);
    // The first one waited for that and nothing else, and its thread waits for a report.
    const left = await turn("Stopped before it was done");
    assert.match(left.text, /The thread that started you still waits for your report/);
    left.done("Only half of it");
    (await turn("Only half of it")).done("ok");
    await quiet(sid);
    await say(ids[3], "Go on");
    const again = await turn("Go on");
    assert.deepEqual(ids.map((id) => latestTask(id).status), ["running", "running", "running", "running"]);
    await stopAgent(sid, OWNER, WHERE);
    await until(() => again.over);
    assert.deepEqual(ids.map((id) => latestTask(id).status), ["cancelled", "cancelled", "cancelled", "cancelled"]);
  });

  it("does not wake a subagent for one it stopped itself, and a stopped one starts nothing", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    const kid = await turn("Do: Find hotels");
    const under = await start(kid, "Read reviews");
    await turn("Do: Read reviews");
    assert.equal(await kid.tools.stop_subagent({ taskId: under }), "stopped");
    kid.done("Without reviews");
    await until(() => latestTask(id).status === "completed");
    assert.equal(latestTask(id).result, "Without reviews");
    await main.tools.message_subagent({ taskId: id, text: "Now the prices" });
    const more = await turn("Now the prices");
    await stopAgent(id, OWNER, WHERE);
    assert.match(await more.tools.run_subagent({ task: "Do: Late one", title: "Late one" }), /^not started/);
    assert.match(await more.tools.message_subagent({ taskId: under, text: "Go on" }), /^not sent/);
    main.done("ok");
    // The report from before the stop.
    (await turn("Without reviews")).done("ok");
    await quiet(sid);
    assert.equal(subagentTasks((task) => task.title === "Late one").length, 0);
  });

  it("goes on at every level after a restart", async () => {
    const { sid, ids, deepest } = await tower(3);
    await until(() => load(sid), "never saved");
    await wait(20);
    for (const id of [sid, ...ids]) discardAgentSessionForTests(id);
    reloadSubagentTasksForTests();
    t3AfterRestart();
    try {
      await recoverOpenTurns();
      assert.deepEqual([await boxes(sid), await boxes(ids[0]), await boxes(ids[1])], [[NAMES[0]], [NAMES[1]], [NAMES[2]]]);
      deepest.done("The Grand");
      (await climb(ids, "The Grand")).done("Booked");
      await quiet(sid);
      assert.equal((await shown(sid)).at(-1), "Booked");
    } finally {
      setT3ClientForTests(null);
    }
  });

  it("keeps the model someone picked for a level when that level is woken", async () => {
    const { sid, ids, deepest } = await tower(2, { app: true, modelChoice: { model: "sonnet", effort: "medium" } });
    await say(ids[0], "Be quick", { app: true, modelChoice: { model: "haiku", effort: "low" } });
    (await turn("Be quick")).done("Still waiting");
    await mainIs(ids[0], "idle");
    deepest.done("The Grand");
    const wake = await turn("The Grand");
    assert.equal(wake.model.id, "claude-haiku-5-5");
    wake.done("First done");
    const top = await turn("First done");
    assert.equal(top.model.id, "claude-sonnet-5-6");
    top.done("ok");
    await quiet(sid);
  });

  it("reports a failure when the wake of a subagent never works", async () => {
    const { sid, ids, deepest } = await tower(2);
    refuse = (text) => text.includes("close with your own report");
    changeSubagentTasks([latestTask(ids[1])], { tries: MAX_WAKE_TRIES - 1 });
    deepest.done("The Grand");
    const wake = await turn("What went wrong");
    assert.match(wake.text, /\[failed\]/);
    wake.done("ok");
    await quiet(sid);
    assert.equal(latestTask(ids[1]).delivery, "dropped");
  });

  it("lists every one at work, however many there are", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    for (let i = 0; i < 25; i += 1) await start(main, `Job ${i}`);
    const { subagents } = JSON.parse(await main.tools.subagent_status());
    assert.equal(subagents.length, 25);
    await stopAgent(sid, OWNER, WHERE);
    await until(() => turns.every((row) => row.over));
    await wait(100);
  });
});

describe("the subagent as a chat", () => {
  it("opens with its prompt, names its parent, and leaves the active chat alone", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    await kids[0].tools.send_chat_message({ text: "Two so far" });
    const open = await resumeAgent(ids[0], OWNER, WHERE);
    assert.equal(open.parent.sessionId, sid);
    assert.match(open.parent.title, /Summer Trip Plan$/);
    assert.deepEqual(open.subagent, { title: "Find hotels", status: "running" });
    assert.deepEqual(open.messages.map((m) => [m.role, m.content, m.mailFrom]), [["user", "Do: Find hotels", sid], ["assistant", "Two so far", undefined]]);
    const main = await state(sid);
    assert.equal(main.parent, undefined);
    assert.equal(main.subagent, undefined);
    kids[0].done("The Grand");
    (await turn("The Grand")).done();
    await quiet(sid);
    // From its file, as after a restart.
    discardAgentSessionForTests(ids[0]);
    const again = await resumeAgent(ids[0], OWNER, WHERE);
    assert.deepEqual(again.messages.map((m) => m.content), ["Do: Find hotels", "Two so far", "The Grand"]);
    assert.equal(again.messages[0].mailFrom, sid);
    assert.equal(again.parent.sessionId, sid);
    assert.deepEqual(again.subagent, { title: "Find hotels", status: "completed" });
    await assert.rejects(resumeAgent(ids[0], "someone@example.com", WHERE));
  });

  it("shows the lines between its steps once, and leaves them out of the report and the main thread", async () => {
    const { sid, ids, kids } = await launched(["Find hotels", "Find flights"]);
    setT3ChatSendEventsForTests((thread) =>
      thread === kids[1].thread ? [{ text: "Asking KLM", at: new Date().toISOString() }, { text: "Two so far", at: new Date().toISOString(), chosen: true }] : []
    );
    kids[0].line("Looking at the Grand");
    kids[0].line("Looking at the Grand");
    await until(async () => (await state(sid)).subagents[0].lastUpdate === "Looking at the Grand", "no lastUpdate");
    kids[0].line("The Grand has rooms");
    kids[0].done("The Grand has rooms");
    const wake = await turn("The Grand has rooms");
    assert.doesNotMatch(wake.text, /Looking at the Grand/);
    assert.deepEqual((await state(ids[0])).messages.map((m) => m.content), ["Do: Find hotels", "Looking at the Grand", "The Grand has rooms"]);
    assert.equal((await shown(sid)).some((text) => text.includes("Looking at")), false);
    wake.done("ok");
    // One that is stopped reports what it sent, and not what it wrote on the way.
    kids[1].line("Asking KLM");
    await until(async () => (await state(sid)).subagents[0]?.lastUpdate === "Asking KLM");
    await kids[1].tools.send_chat_message({ text: "Two so far" });
    await stopAgent(ids[1], OWNER, WHERE);
    assert.equal(latestTask(ids[1]).result, "Two so far");
    setT3ChatSendEventsForTests(() => []);
    await quiet(sid);
  });

  it("never becomes the chat that opens by itself", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    const active = async () => (await getActiveAgent(OWNER, { workspace: "jype" })).sessionId;
    assert.equal(await active(), sid);
    await resumeAgent(ids[0], OWNER, WHERE);
    await say(ids[0], "With a pool", { app: true });
    assert.equal(await active(), sid);
    kids[0].done("ok");
    (await turn("With a pool")).done("The Plaza");
    (await turn("The Plaza")).done("ok");
    await quiet(sid);
    assert.equal(await active(), sid);
  });

  it("is in no list", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    const lists = async () =>
      JSON.stringify([
        await listAgentChats(OWNER, WHERE),
        (await getRunningAgents(OWNER, WHERE)).agents,
        await listChatHistory({ email: OWNER, workspace: "jype", root: ROOT, anyList: true }),
      ]);
    assert.equal((await lists()).includes(ids[0]), false);
    assert.deepEqual((await getRunningAgents(OWNER, WHERE)).agents.map((row) => row.sessionId), [sid]);
    kids[0].done("The Grand");
    (await turn("The Grand")).done();
    await quiet(sid);
    assert.equal((await lists()).includes(ids[0]), false);
    assert.ok((await lists()).includes(sid));
  });

  it("goes back to work when a person writes to a finished one, and wakes the main thread as that person", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    kids[0].done("The Grand");
    (await turn("The Grand")).done("Booked");
    await quiet(sid);
    await say(ids[0], "Does it have a pool?", { email: FRIEND, app: true });
    const now = await state(sid);
    assert.deepEqual(now.subagents.map((row) => row.sessionId), ids);
    assert.deepEqual([now.status, now.main.status], ["running", "idle"]);
    const task = latestTask(ids[0]);
    assert.equal(task.sender.email, FRIEND);
    assert.deepEqual([task.owed, task.ownerWork, task.typed.length], [false, false, 1]);
    (await turn("Does it have a pool?")).done("Yes, on the roof");
    const wake = await turn("Yes, on the roof");
    assert.match(wake.text, /wrote to this subagent:\n> > Does it have a pool\?/);
    assert.match(wake.text, /A person wrote to a subagent directly/);
    assert.match(wake.text, /Say here in a line what came of it, and do not repeat an earlier line/);
    assert.match(wake.text, /this is new work, after the report you know\.\n> Its report:\n> Yes, on the roof/);
    wake.done("It has a pool");
    await quiet(sid);
    assert.equal((await results(sid)).length, 2, "one row for each time it finished");
    assert.equal((await shown(sid)).at(-1), "It has a pool");
  });

  it("shows the model it runs on, and takes a pick as any chat does", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip", { app: true, modelChoice: { model: "sonnet", effort: "medium" } });
    const main = await turn("Plan the trip");
    const runsOn = async (id, email = OWNER) => {
      const { current } = await getModelOptions(email, { workspace: "jype", sessionId: id });
      return `${current.model} ${current.effort} ${current.fast}`;
    };
    const same = await start(main, "Find hotels");
    const { taskId: other } = JSON.parse(await main.tools.run_subagent({ task: "Do: Find flights", title: "Find flights", model: "haiku", effort: "low" }));
    const [hotels, flights] = [await turn("Do: Find hotels"), await turn("Do: Find flights")];
    assert.deepEqual([hotels.model.id, flights.model.id], ["claude-sonnet-5-6", "claude-haiku-5-5"]);
    assert.deepEqual([await runsOn(same), await runsOn(other)], ["sonnet medium false", "haiku low false"]);
    // The same for someone else, once it is done, and from its file.
    flights.done("KLM");
    await until(() => latestTask(other).status === "completed");
    await wait(20);
    discardAgentSessionForTests(other);
    await state(other);
    assert.equal(await runsOn(other, FRIEND), "haiku low false");
    // A pick changes it, also for what the parent asks next.
    await say(other, "Look again", { app: true, modelChoice: { model: "sonnet", effort: "low" } });
    const again = await turn("Look again");
    assert.equal(again.model.id, "claude-sonnet-5-6");
    assert.equal(await runsOn(other, FRIEND), "sonnet low false");
    again.done("Still KLM");
    await until(() => latestTask(other).status === "completed");
    await main.tools.message_subagent({ taskId: other, text: "And the price" });
    const price = await turn("And the price");
    assert.equal(price.model.id, "claude-sonnet-5-6");
    await assert.rejects(say(other, "Think hard", { app: true, modelChoice: { model: "opus", effort: "max" } }), { code: "model_not_allowed" });
    price.done("90");
    hotels.done("The Grand");
    main.done("ok");
    (await turn("The Grand")).done();
    await quiet(sid);
    assert.equal(await runsOn(sid), "sonnet medium false", "the main chat keeps its own");
  });

  it("marks what an agent wrote, and never what a person typed", async () => {
    const { sid } = chat();
    const from = async (id) => (await state(id)).messages.filter((m) => m.role === "user").map((m) => [m.content.replace(/^From "[^"]*":\s*/, ""), m.mailFrom]);
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    const kid = await turn("Do: Find hotels");
    await say(id, "With breakfast");
    await main.tools.message_subagent({ taskId: id, text: "With a pool" });
    const want = [["Do: Find hotels", sid], ["With breakfast", undefined], ["With a pool", sid]];
    assert.deepEqual((await from(id)).sort(), [...want].sort(), "also while they wait");
    (await turn("With a pool")).done("ok");
    (await turn("With breakfast")).done("ok");
    await until(() => latestTask(id).status === "completed");
    await main.tools.message_subagent({ taskId: id, text: "Now the price" });
    (await turn("Now the price")).done("90");
    await until(() => latestTask(id).status === "completed");
    await say(id, "Thanks");
    (await turn("Thanks")).done("ok");
    await until(() => latestTask(id).status === "completed");
    await wait(20);
    discardAgentSessionForTests(id);
    assert.deepEqual(await from(id), [want[0], want[2], want[1], ["Now the price", sid], ["Thanks", undefined]]);

    // Mail between two ordinary chats.
    const other = chat();
    main.done("ok");
    const wake = await turn("[completed]");
    assert.match(String(await wake.tools.message_agent({ sessionId: other.sid, text: "Is the car free?" })), /./);
    (await turn("Is the car free?")).done("Yes");
    wake.done("ok");
    await quiet(sid);
    await say(other.sid, "Good");
    (await turn("Good")).done("ok");
    await quiet(other.sid);
    assert.deepEqual((await from(other.sid)).slice(2), [["Is the car free?", sid], ["Good", undefined]]);
  });

  it("passes on what a person writes to a running one", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    const sent = await say(ids[0], "Only with breakfast");
    assert.equal(sent.subagent.status, "running");
    kids[0].done("The Grand");
    (await turn("Only with breakfast")).done("The Plaza");
    const wake = await turn("The Plaza");
    assert.match(wake.text, /> > Only with breakfast/);
    wake.done();
    await quiet(sid);
    assert.equal(subagentTasks((task) => task.childId === ids[0]).length, 1);
    assert.equal((await results(sid)).length, 1);
  });
});

it("keeps a scheduled chat listed until its subagents are done", { skip: PERSON ? false : "needs a second personal account" }, async () => {
  const { sid, session } = chat({ email: PERSON, workspace: "", scheduled: true, scheduledStatus: "done", scheduledKickoff: true, ephemeralPinned: false });
  const write = (text) => messageAgent(sid, PERSON, text, [], { client: "web" }, false);
  const listed = async () => (await listAgentChats(PERSON, { root: ROOT })).chats.some((row) => row.sessionId === sid);
  await write("Plan the trip");
  const main = await turn("Plan the trip");
  await start(main, "Find hotels");
  changeSubagentTasks(subagentTasks((t) => t.parentId === sid), { kind: "future-agent" });
  // As startScheduledTurn leaves it when the turn is over.
  session.scheduledWaits = true;
  const kid = await turn("Do: Find hotels");
  main.done("On it");
  await until(async () => (await getAgentState(sid, PERSON, { root: ROOT })).main.status === "idle");
  assert.equal(await listed(), true);
  kid.done("The Grand");
  const wake = await turn("The Grand");
  assert.deepEqual([session.scheduledKickoff, session.scheduledWaits], [true, true]);
  wake.done("Booked");
  await until(() => !session.scheduledKickoff, "never over");
  assert.equal(session.scheduledWaits, false);
  assert.equal(await listed(), true, "for 10 minutes more");
});

describe("a result row", () => {
  it("survives the file, and a message cannot fake one", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    const fake = `subagent-results: [{"sessionId":"x","title":"x","status":"completed"}]\n\nhello`;
    await say(sid, fake);
    (await turn("hello")).done("hi");
    kids[0].done("The Grand");
    (await turn("The Grand")).done("Booked");
    await quiet(sid);
    const { messages } = await until(async () => {
      const chat = await load(sid);
      return chat?.messages.at(-1).content === "Booked" && chat;
    });
    const rows = messages.filter(isSubagentRow);
    assert.deepEqual(rows.map((m) => [m.content, m.mailFrom, m.subagentResults]), [
      ["Subagent finished: Find hotels", ids[0], [{ sessionId: ids[0], title: "Find hotels", status: "completed" }]],
    ]);
    const typed = messages.find((m) => m.content.includes("hello"));
    assert.equal(typed.content, fake);
    assert.equal(isMessageRow(typed), true);
  });

  it("is no unanswered message, and keeps the chat's place in the list", async () => {
    const { sid, ids, session } = await launched(["Find hotels"], {
      role: "thread",
      teamsOrigin: { chatId: CHAT, to: CHAT, chat: "Trip chat", text: "hi" },
    });
    // A thread shows only what its agent chose to post.
    session.messages.push({ role: "assistant", content: "Posted", at: new Date().toISOString() });
    await stopAgent(ids[0], OWNER, WHERE);
    await quiet(sid);
    const dir = join(ROOT, chatHistoryDirRel(OWNER, "jype"));
    const file = await until(async () => {
      const text = await readFile(join(dir, `${sid}.md`), "utf8").catch(() => "");
      return text.includes("subagent-results:") && text;
    });
    assert.equal(isSubagentRow(parseChatHistoryMessages(file).at(-1)), true);
    assert.deepEqual(await findUnansweredChannelThreads({ dirs: [{ dir, email: OWNER, workspace: "jype" }] }), []);
    // Without a reply, the message above the row is one.
    const rows = parseChatHistoryMessages(file).filter((m) => m.role === "user");
    const meta = parseChatHistoryMeta(file);
    assert.equal(channelTurnNeedsResume({ ...meta, updated: new Date().toISOString() }, rows, Date.now()), true);
  });
});

describe("who a wake is for", () => {
  it("does not put the results of two people in one turn", async () => {
    const { sid } = chat();
    await say(sid, "Example Neighbor asks", { app: true });
    const one = await turn("Example Neighbor asks");
    await start(one, "Find hotels");
    const hotels = await turn("Do: Find hotels");
    one.done("ok");
    await mainIs(sid, "idle");
    await say(sid, "Example Friend asks", { email: FRIEND, app: true });
    const two = await turn("Example Friend asks");
    await start(two, "Find flights");
    const flights = await turn("Do: Find flights");
    hotels.done("Report A");
    flights.done("Report B");
    await until(async () => (await results(sid)).length === 2);
    two.done("ok");
    const first = await turn("Report A");
    assert.doesNotMatch(first.text, /Report B/);
    first.done();
    (await turn("Report B")).done();
    await quiet(sid);
    assert.deepEqual(subagentTasks((t) => t.parentId === sid).map((t) => t.sender.email), [OWNER, FRIEND]);
  });

  it("gives a guest's subagent no more than the guest has, and answers the chat after the wake", async () => {
    const guest = { displayName: "General Person", slug, audience: null, account: "teams:general" };
    const made = chat({ role: "thread", teamsOrigin: { chatId: CHAT, to: CHAT, chat: "Trip chat", text: "hi" }, guestCaller: guest, teamsDeliverFinal: true });
    const { sid } = made;
    const verdict = await evaluateGuestMention({ slug, name: "General Person", text: "@agent! hi", people }).catch(() => null);
    const charges = verdict?.charge ? [verdict.charge] : [];
    await messageAgent(sid, OWNER, "Find a hotel for me", [], { client: "teams", workspace: "jype" }, false, {
      from: { name: "General Person", operator: false, mayGoHigher: false, guest },
      ...(charges.length ? { charges } : {}),
    });
    const main = await turn("Find a hotel for me");
    const id = await start(main, "Find hotels");
    const kid = await turn("Do: Find hotels");
    assert.match(kid.text, /Who asked for it, saved by the server: General Person \(not Yan\), on Teams, in the chat "Trip chat" \(account confirmed: teams:general\)/);
    assert.equal(latestTask(id).owed, true);
    assert.equal(latestTask(id).sender.operator, false);
    assert.equal(latestTask(id).ownerWork, false);
    const extra = Object.keys(kid.tools).filter((name) => !Object.keys(main.tools).includes(name));
    assert.deepEqual(extra, []);
    main.done("Looking");
    await mainIs(sid, "idle");
    assert.equal(turns.length, 2, "no reminder to send while a subagent works on it");
    kid.done("The Grand");
    const wake = await turn("The Grand");
    process.env.T3CODE_THREAD_ID = wake.thread;
    await recordChannelSend({ kind: "teams", ids: [CHAT] });
    delete process.env.T3CODE_THREAD_ID;
    wake.done("Sent it");
    await quiet(sid);
    assert.equal(turns.length, 3, "it sent the reply, so nothing reminds it");
    assert.equal(made.session.wakeCharges?.length || 0, 0);
    assert.deepEqual((await loadLimitState()).pending || {}, {});
  });

  it("keeps the limits of a guest's thread that a thread of Yan's writes to, in what it starts and after a restart", async () => {
    const YAN = "you@example.com";
    const guest = { displayName: "General Person", slug, audience: null };
    const yans = chat({ email: YAN, workspace: "" });
    const { sid } = chat({ email: YAN, workspace: "", role: "thread", teamsOrigin: { chatId: CHAT, to: CHAT, chat: "Trip chat", text: "hi" }, guestCaller: guest });
    const mail = (to, text) =>
      messageAgent(to, YAN, text, [], { client: "agent", workspace: "" }, false, { from: { name: "Yan", operator: true, mayGoHigher: true, guest: null, email: YAN }, mail: { fromSessionId: yans.sid } });
    await mail(sid, "Look into hotels");
    const main = await turn("Look into hotels");
    const most = Object.keys(main.tools);
    const none = (row, what) => assert.deepEqual(Object.keys(row.tools).filter((name) => !most.includes(name)), [], what);
    const id = await start(main, "Find hotels");
    const kid = await turn("Do: Find hotels");
    none(kid, "a subagent");
    const deeper = await start(kid, "Read reviews");
    none(await turn("Do: Read reviews"), "a subagent's own subagent");
    // The worker is new, and only the file and the record are left.
    for (const one of [deeper, id]) discardAgentSessionForTests(one);
    changeSubagentTasks(subagentTasks((t) => [id, deeper].includes(t.childId)), { status: "completed", delivery: "acknowledged", told: true, endedAt: new Date().toISOString() });
    await getAgentState(id, YAN, { workspace: "", root: ROOT });
    await mail(id, "And parking?");
    none(await turn("And parking?"), "a subagent read from its file");
    await main.tools.run_subagent({ task: "Do: more", title: "More" });
    none(await turn("Do: more"), "a later one");
  });

  it("reminds the wake, and not the first turn, when the chat still waits for its reply", async () => {
    const { sid, kids } = await launched(["Find hotels"], {
      role: "thread",
      teamsOrigin: { chatId: CHAT, to: CHAT, chat: "Trip chat", text: "hi" },
      teamsDeliverFinal: true,
    });
    // launched() writes from the app, which owes no Teams reply.
    assert.equal(turns.length, 2);
    changeSubagentTasks(subagentTasks((t) => t.parentId === sid), { owed: true });
    kids[0].done("The Grand");
    (await turn("The Grand")).done("The Grand it is");
    const reminder = await until(() => turns.find((row) => !seen.has(row)), "no reminder");
    seen.add(reminder);
    onTurn = (row) => row.done("ok");
    reminder.done("ok");
    await quiet(sid);
  });
});

/** A thread in a Teams chat, and a mention in it by a guest. */
const TEAMS = { role: "thread", teamsOrigin: { chatId: CHAT, to: CHAT, chat: "Trip chat", text: "hi" } };
const guestOf = (name, account) => ({ name, operator: false, mayGoHigher: false, guest: { displayName: name, slug: "", audience: null, account } });
const ANN = guestOf("Ann Person", "teams:ann");
const BOB = guestOf("Bob Person", "teams:bob");
const mention = (made, text, from) => {
  made.session.teamsDeliverFinal = true;
  return messageAgent(made.sid, OWNER, text, [], { client: "teams", workspace: "jype" }, false, { from });
};
const sentTo = async (row, mark = {}) => {
  process.env.T3CODE_THREAD_ID = row.thread;
  await recordChannelSend({ kind: "teams", ids: [CHAT], ...mark });
  delete process.env.T3CODE_THREAD_ID;
};
const reminders = () => turns.filter((row) => /finished without|without a Teams send|did not send|has not been sent/i.test(row.text));

describe("a wake goes on with the turn that started the work", () => {
  it("runs on the model that was picked, and so does what it starts", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip", { app: true, modelChoice: { model: "sonnet", effort: "medium" } });
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    (await turn("Do: Find hotels")).done("The Grand");
    main.done("On it");
    const wake = await turn("[completed]");
    assert.deepEqual(wake.model, main.model);
    await start(wake, "Find flights");
    const kid = await turn("Do: Find flights");
    assert.deepEqual(kid.model, main.model);
    wake.done("ok");
    kid.done("KLM");
    const second = await turn("KLM");
    assert.deepEqual(second.model, main.model, "a wake of a wake too");
    second.done("ok");
    await quiet(sid);
    // Someone else who writes to it pays for their own pick.
    await say(id, "Any pool?", { email: FRIEND, app: true, modelChoice: { model: "haiku", effort: "low" } });
    (await turn("Any pool?")).done("Yes, a pool");
    const theirs = await turn("Yes, a pool");
    assert.equal(theirs.model.id, "claude-haiku-5-5");
    theirs.done("ok");
    await quiet(sid);
  });

  it("does not hold back someone else's reply in the same chat", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    ann.done("ok");
    await mainIs(made.sid, "idle");
    await mention(made, "Bob asks", BOB);
    (await turn("Bob asks")).done("Here you go");
    const reminder = await until(() => turns.find((row) => !seen.has(row)), "Bob's reply was dropped");
    seen.add(reminder);
    assert.doesNotMatch(reminder.text, /Nobody typed this message/);
    await sentTo(reminder);
    reminder.done("Sent");
    await mainIs(made.sid, "idle");
    kid.done("The Grand");
    const wake = await turn("The Grand");
    await sentTo(wake);
    wake.done("Sent");
    await quiet(made.sid);
  });

  it("still answers a chat whose report another turn read", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    const id = await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    ann.done("ok");
    await mainIs(made.sid, "idle");
    // Ann asks in the app, and that turn answers there.
    await messageAgent(made.sid, OWNER, "how is it going", [], { client: "web", workspace: "jype" }, false, { from: ANN });
    const app = await turn("how is it going");
    kid.done("The Grand");
    await until(() => latestTask(id).status === "completed");
    assert.equal(JSON.parse(await app.tools.subagent_status({ taskId: id })).report, "The Grand");
    app.done("Done soon");
    const wake = await turn("Nobody typed this message");
    await sentTo(wake);
    wake.done("Sent");
    await quiet(made.sid);
  });

  it("answers with what there is when the last work a chat waits for is stopped", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    const a = await start(ann, "Find hotels");
    const b = await start(ann, "Find flights");
    const [hotels] = [await turn("Do: Find hotels"), await turn("Do: Find flights")];
    ann.done("ok");
    await mainIs(made.sid, "idle");
    hotels.done("The Grand");
    (await turn("The Grand")).done("Waiting for flights");
    await mainIs(made.sid, "idle");
    assert.equal(turns.length, 4, "no reminder yet");
    await stopAgent(b, OWNER, WHERE);
    const wake = await turn("Stopped before it was done");
    assert.match(wake.text, /"Find flights"/);
    await sentTo(wake);
    wake.done("Sent");
    await quiet(made.sid);
    assert.equal(turns.length, 5);
    assert.deepEqual([a, b].map((id) => latestTask(id).status), ["completed", "cancelled"]);
    // The turn that stops it answers by itself.
    await mention(made, "Ann again", ANN);
    const again = await turn("Ann again");
    const c = await start(again, "Find cars");
    await turn("Do: Find cars");
    assert.equal(await again.tools.stop_subagent({ taskId: c }), "stopped");
    await sentTo(again);
    again.done("Sent");
    await quiet(made.sid);
    assert.equal(turns.length, 7);
  });

  it("does not remind a chat that has its answer already", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    await sentTo(ann);
    await wait(5);
    ann.done("Sent");
    await mainIs(made.sid, "idle");
    kid.done("The Grand");
    (await turn("The Grand")).done("Nothing to add");
    await quiet(made.sid);
    assert.equal(turns.length, 3);
  });

  it("reminds a wake when only someone else was answered since", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    ann.done("On it");
    await mainIs(made.sid, "idle");
    await mention(made, "Bob asks", BOB);
    const bob = await turn("Bob asks");
    await sentTo(bob);
    bob.done("Sent to Bob");
    await mainIs(made.sid, "idle");
    await wait(5);
    kid.done("The Grand");
    (await turn("The Grand")).done("Nothing to add");
    const reminder = await until(() => turns.find((row) => !seen.has(row)), "Ann got nothing, and nothing reminded it");
    seen.add(reminder);
    assert.match(reminder.text, /neither is an answer to someone else/);
    await sentTo(reminder);
    reminder.done("Sent");
    await quiet(made.sid);
  });

  it("does not take a progress update for the answer", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    await sentTo(ann, { starting: true });
    ann.done("On it");
    await mainIs(made.sid, "idle");
    await wait(5);
    kid.done("The Grand");
    (await turn("The Grand")).done("Nothing to add");
    const reminder = await until(() => turns.find((row) => !seen.has(row)), "nothing reminded it");
    seen.add(reminder);
    reminder.done("ok");
    await quiet(made.sid);
    assert.equal(latestTask(subagentTasks((t) => t.parentId === made.sid)[0].childId).answered, undefined);
  });

  it("gives a mention back when its person got nothing, and keeps it when they did", async () => {
    for (const [answered, dies] of [[false, false], [true, false], [false, true], [true, true]]) {
      const made = chat({ ...TEAMS });
      const guest = { displayName: "General Person", slug, audience: null, account: "teams:general" };
      await rm(process.env.GUEST_LIMITS_PATH, { force: true });
      const message = { text: "@agent+ hi", from: "General Person", fromEmail: "general@example.com", chatId: CHAT, chatType: "group" };
      const { charge } = await evaluateGuestMention({ platform: "teams", people, messageKey: `charge-${answered}-${dies}`, message });
      const used = async () => (await loadLimitState()).teams[slug].plusDayCount;
      assert.equal(await used(), 1);
      made.session.teamsDeliverFinal = true;
      await messageAgent(made.sid, OWNER, `General asks ${answered} ${dies}`, [], { client: "teams", workspace: "jype" }, false, {
        from: { name: "General Person", operator: false, mayGoHigher: false, guest },
        charges: [charge],
      });
      const first = await turn(`General asks ${answered} ${dies}`);
      await start(first, `Hotels ${answered} ${dies}`);
      const kid = await turn(`Do: Hotels ${answered} ${dies}`);
      if (answered) await sentTo(first);
      first.done("ok");
      await mainIs(made.sid, "idle");
      await mention(made, `Bob asks ${answered} ${dies}`, BOB);
      const bob = await turn(`Bob asks ${answered} ${dies}`);
      await sentTo(bob);
      bob.done("Sent to Bob");
      await mainIs(made.sid, "idle");
      await wait(5);
      if (dies) {
        // The next worker has only the files.
        discardAgentSessionForTests(made.sid);
        const lost = await lostMentionCharges();
        assert.equal(lost.length, 1);
        changeSubagentTasks(subagentTasks((t) => t.parentId === made.sid), { status: "failed", delivery: "dropped", told: true, saved: true });
        await settleLostMentions(lost, { isWorking: async () => false });
      } else {
        onTurn = (row) => row.done("Nothing");
        kid.done("The Grand");
        await quiet(made.sid);
        onTurn = () => {};
      }
      assert.deepEqual((await loadLimitState()).pending || {}, {});
      assert.equal(await used(), answered ? 1 : 0, `answered: ${answered}, the worker died: ${dies}`);
    }
  });

  it("charges for a mention that was answered, also when a wake for the same person's next one is not", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    ann.done("ok");
    await mainIs(made.sid, "idle");
    const key = JSON.stringify(["teams:ann", latestTask(subagentTasks((t) => t.parentId === made.sid)[0].childId).chat]);
    const charges = ["paid", "open"].map((messageKey) => ({ messageKey }));
    for (const one of charges) {
      const message = { text: "@agent+ hi", from: "General Person", fromEmail: "general@example.com", chatId: CHAT, chatType: "group" };
      one.charge = (await evaluateGuestMention({ platform: "teams", people, messageKey: one.messageKey, message })).charge;
    }
    const used = async () => (await loadLimitState()).teams[slug].plusDayCount;
    assert.equal(await used(), 2);
    made.session.wakeCharges = [{ key, charges: [charges[0].charge], answered: true }, { key, charges: [charges[1].charge] }];
    onTurn = (row) => row.done("Nothing");
    kid.done("The Grand");
    await quiet(made.sid);
    assert.deepEqual([await used(), (await loadLimitState()).pending], [1, {}]);
  });

  it("ends as a mention does when its model never works: nothing in the chat, an error in the app, no charge", async () => {
    for (const wakes of [false, true]) {
      await rm(process.env.GUEST_LIMITS_PATH, { force: true });
      const made = chat({ ...TEAMS });
      const message = { text: "@agent+ hi", from: "General Person", fromEmail: "general@example.com", chatId: CHAT, chatType: "group" };
      const { charge } = await evaluateGuestMention({ platform: "teams", people, messageKey: `never-${wakes}`, message });
      const guest = { displayName: "General Person", slug, audience: null, account: "teams:general" };
      onTurn = (row) => wakes || row.fail("no network");
      made.session.teamsDeliverFinal = true;
      await messageAgent(made.sid, OWNER, `General asks ${wakes}`, [], { client: "teams", workspace: "jype" }, false, { from: { name: "General Person", operator: false, mayGoHigher: false, guest }, charges: [charge] });
      if (wakes) {
        const first = await turn(`General asks ${wakes}`);
        await start(first, "Find hotels");
        const kid = await turn("Do: Find hotels");
        first.done("On it");
        await mainIs(made.sid, "idle");
        const [task] = subagentTasks((t) => t.parentId === made.sid);
        refuse = (text) => text.includes("Nobody typed this message");
        changeSubagentTasks([task], { tries: MAX_WAKE_TRIES - 1 });
        kid.done("The Grand");
        await until(() => task.delivery === "dropped", "never given up", 4000);
      }
      await until(async () => (await state(made.sid)).status !== "running", "never over", 4000);
      assert.match((await shown(made.sid)).at(-1), /hit an error/, `wakes: ${wakes}`);
      assert.deepEqual([(await loadLimitState()).teams[slug].plusDayCount, (await loadLimitState()).pending], [0, {}], `wakes: ${wakes}`);
      assert.equal(reminders().length, 0);
    }
  });

  it("does not wake a chat that has its answer for work that is stopped", async () => {
    for (const early of [false, true]) {
      const made = chat({ ...TEAMS });
      await mention(made, "Ann asks", ANN);
      const ann = await turn("Ann asks");
      const id = await start(ann, "Find hotels");
      await turn("Do: Find hotels");
      await sentTo(ann);
      if (early) await stopAgent(id, OWNER, WHERE);
      ann.done("Sent");
      await mainIs(made.sid, "idle");
      const before = turns.length;
      if (!early) await stopAgent(id, OWNER, WHERE);
      await wait(30);
      assert.equal(turns.length, before, `woken again, stopped ${early ? "before" : "after"} the turn ended`);
      assert.deepEqual([latestTask(id).status, latestTask(id).delivery], ["cancelled", "none"]);
      await quiet(made.sid);
    }
  });

  it("is still the first one's when a second person wrote, and says that both did", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip", { app: true });
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    const kid = await turn("Do: Find hotels");
    main.done("ok");
    await mainIs(sid, "idle");
    await messageAgent(id, OWNER, "Bob here", [], { client: "teams", workspace: "jype" }, false, { from: BOB });
    assert.equal(latestTask(id).sender.email, OWNER);
    assert.deepEqual(latestTask(id).sender.alongside.map((one) => one.name), ["Bob Person"]);
    kid.done("The Grand");
    (await turn("Bob here")).done("Hi Bob");
    const wake = await turn("Hi Bob");
    assert.match(wake.text, /Bob Person, who is not Yan, wrote to this work too/);
    assert.deepEqual(Object.keys(wake.tools), Object.keys(main.tools));
    await start(wake, "Find flights");
    const next = await turn("Do: Find flights");
    wake.done("ok");
    next.done("KLM");
    (await turn("KLM")).done("ok");
    await quiet(sid);
  });
});


describe("starts and stops that cross", () => {
  it("does not start a subagent that was stopped while it was being started", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    // At each step of the way in.
    for (let i = 0; i < 40; i += 1) {
      await main.tools.message_subagent({ taskId: id, text: `Round ${i}` });
      for (let k = 0; k < i; k += 1) await new Promise((r) => setImmediate(r));
      await main.tools.stop_subagent({ taskId: id });
      await wait(3);
      const now = await state(id);
      assert.equal(now.main.status, "idle", `round ${i}`);
      assert.equal(turns.some((row) => row !== main && !row.over), false, `round ${i} still runs`);
    }
    main.done("ok");
    await quiet(sid);
  });

  it("does not go on unseen when a stop comes while a message is handed over", async () => {
    const { sid } = chat();
    await say(sid, "Plan the trip");
    const main = await turn("Plan the trip");
    const id = await start(main, "Find hotels");
    for (let i = 0; i < 60; i += 1) {
      const before = turns.length;
      if (latestTask(id).status !== "running") await main.tools.message_subagent({ taskId: id, text: `Again ${i}` });
      const kid = await until(() => turns.slice(i ? before : 0).find((row) => row !== main && !row.over));
      const sending = main.tools.message_subagent({ taskId: id, text: `Round ${i}` });
      if (i < 40) for (let k = 0; k < i; k += 1) await new Promise((r) => setImmediate(r));
      else await wait(i - 40);
      await main.tools.stop_subagent({ taskId: id });
      const answer = await sending;
      await wait(3);
      assert.equal(latestTask(id).status, "cancelled", answer);
      assert.equal((await state(id)).main.status, "idle", `round ${i}: ${answer}`);
      assert.deepEqual(turns.filter((row) => row !== main && !row.over).length, 0, `round ${i} still runs`);
      // The model reads the message in the same run, so the last turn of it has to be stopped.
      assert.equal(turns.filter((row) => row.thread === kid.thread).slice(-2).some((row) => row.stopped), true, `round ${i} was not stopped`);
    }
    main.done("ok");
    await quiet(sid);
  });

  it("goes on with a message that came while a stop was under way", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    const stopping = stopAgent(ids[0], OWNER, WHERE);
    await say(ids[0], "One more thing");
    await stopping;
    (await turn("One more thing")).done("Sure");
    (await turn("Sure")).done("ok");
    await quiet(sid);
    assert.equal(kids[0].over, true);
  });

  it("goes on with what waited behind a message that never started", async () => {
    const { sid, session } = chat();
    // Its file cannot be stored, and that takes a while: nobody reads the pipe.
    await mkdir(session.uploadDirRel, { recursive: true });
    const pipe = join(session.uploadDirRel, "a.txt");
    execFileSync("mkfifo", [pipe]);
    const data = Buffer.alloc(300_000, "a").toString("base64");
    const bad = messageAgent(sid, OWNER, "with a file", [{ name: "a.txt", mimeType: "text/plain", data }], { client: "web", workspace: "jype" }, false).then(() => "ok", () => "failed");
    assert.equal((await say(sid, "and this")).queued, true);
    const reader = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
    await wait(50);
    closeSync(reader);
    assert.equal(await bad, "failed");
    (await turn("and this")).done("ok");
    await quiet(sid);
  });

  it("tells the parent later when its file does not load at first", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    setParentRetryForTests(10);
    await wait(20);
    const file = join(ROOT, chatHistoryDirRel(OWNER, "jype"), `${sid}.md`);
    await until(() => readFile(file, "utf8").catch(() => ""));
    // A folder in its place cannot be read.
    await rename(file, `${file}.kept`);
    await mkdir(file);
    discardAgentSessionForTests(sid);
    kids[0].done("The Grand");
    await until(() => latestTask(ids[0]).status === "completed");
    await wait(40);
    await rm(file, { recursive: true });
    await rename(`${file}.kept`, file);
    const wake = await turn("The Grand");
    wake.done("ok");
    setParentRetryForTests(null);
    await getAgentState(sid, OWNER, WHERE);
    await quiet(sid);
  });
});

describe("a wake that fails", () => {
  it("is tried again, and the next turn is told when it never works", async () => {
    const { sid, session, kids } = await launched(["Find hotels"]);
    refuse = (text) => text.includes("Nobody typed this message");
    kids[0].done("The Grand");
    for (let i = 1; i < MAX_WAKE_TRIES; i += 1) {
      await until(() => session.wakeAt > Date.now() && subagentTasks((t) => t.parentId === sid)[0].delivery === "pending", `try ${i}`);
      // The chat still says it works, because it will.
      assert.equal((await state(sid)).main.status, "running");
      session.wakeAt = 0;
      // Any message that ends starts the wake too.
      await say(sid, `ping ${i}`);
      (await turn(`ping ${i}`)).done("pong");
    }
    await until(() => subagentTasks((t) => t.parentId === sid)[0].delivery === "dropped", "never given up");
    refuse = () => false;
    await quiet(sid);
    assert.equal((await results(sid)).length, 1);
    await say(sid, "and the hotel?");
    const next = await turn("and the hotel?");
    assert.match(next.text, /Reports you have not seen yet:[\s\S]*The Grand/);
    next.done();
    await quiet(sid);
  });

  it("is not tried again when a safeguard stopped it", async () => {
    const { sid, kids } = await launched(["A"]);
    kids[0].done("A is done");
    (await turn("A is done")).end({ status: "error", t3Status: "refused", result: "", error: "stopped" });
    await quiet(sid);
    assert.match((await shown(sid)).at(-1), /safeguard stopped this request/);
    assert.ok(subagentTasks((task) => task.parentId === sid).every((task) => task.delivery !== "pending"));
  });

  it("goes on with the same results on Sonnet when the person chooses that", async () => {
    const { sid, session, kids } = await launched(["A"]);
    kids[0].done("A is done");
    (await turn("A is done")).end({ status: "error", t3Status: "refused", result: "", error: "stopped" });
    await quiet(sid);
    const mark = session.messages.at(-1).blocked;
    assert.ok(mark.wake);
    mark.model = "opus";
    mark.choices = ["continue", "stop"];
    await messageAgent(sid, OWNER, "", [], WHERE, false, { app: true, block: { id: mark.id, answer: "continue" } });
    const again = await turn("A is done");
    assert.match(JSON.stringify(again.model), /sonnet-5-6/);
    again.done("Here is A.");
    await quiet(sid);
    assert.equal((await shown(sid)).at(-1), "Here is A.");
    assert.equal(session.messages.find((m) => m.blocked).blocked.answer, "continue");
  });

  it("tells the parent when a safeguard stopped a subagent", async () => {
    const { sid, kids, ids } = await launched(["A"]);
    kids[0].end({ status: "error", t3Status: "refused", result: "", error: "Claude's safeguard stopped the request" });
    const wake = await turn("What went wrong: Claude's safeguard stopped the request");
    assert.equal(latestTask(ids[0]).status, "failed");
    assert.match((await load(ids[0])).messages.at(-1).content, /safeguard stopped this request/);
    assert.match(wake.text, /do not send the task again, reword it, or give it to another model on your own/);
    wake.done("A was stopped");
    await quiet(sid);
  });

  it("keeps the mention's charge for the next try when the model fails once", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    ann.done("ok");
    await mainIs(made.sid, "idle");
    const [task] = subagentTasks((t) => t.parentId === made.sid);
    const charge = { chargeId: "c1", platform: "teams", personKey: "ann", slug: "", command: "agent", statePath: process.env.GUEST_LIMITS_PATH, threads: [] };
    made.session.wakeCharges = [{ key: JSON.stringify(["teams:ann", task.chat]), charges: [charge] }];
    let failing = true;
    onTurn = (row) => failing && row.text.includes("Nobody typed this message") && row.fail("no network");
    kid.done("The Grand");
    await until(() => made.session.wakeAt > Date.now() && task.delivery === "pending" && made.session.status !== "running", "never failed", 4000);
    failing = false;
    assert.equal(charge.settled, undefined);
    assert.deepEqual(made.session.wakeCharges.flatMap((row) => row.charges), [charge]);
    made.session.wakeAt = 0;
    await say(made.sid, "Still there?", { app: true });
    (await turn("Still there?")).done("pong");
    const wake = await until(() => turns.findLast((row) => !row.over && row.text.includes("Nobody typed")), "no second try");
    await sentTo(wake);
    wake.done("Sent");
    await quiet(made.sid);
  });

  it("gives way to a message that interrupts it, and comes after", async () => {
    const { sid, kids } = await launched(["Find hotels"]);
    kids[0].done("The Grand");
    const wake = await turn("The Grand");
    await say(sid, "wait, stop", { interrupt: true });
    await until(() => wake.over || turns.some((row) => row.text.includes("wait, stop")));
    (await turn("wait, stop")).done("ok");
    await quiet(sid);
    // The model had the report, so it does not come twice.
    assert.equal(turns.filter((row) => row.text.includes("The Grand")).length <= 2, true);
  });
});

/** T3 is a process of its own: what the models did goes on when the worker dies. */
function t3AfterRestart() {
  const run = (row) => ({
    runId: `run-${turns.indexOf(row)}`,
    threadId: row.thread,
    status: row.over ? (row.result.status === "finished" ? "completed" : "failed") : "running",
    requestedAt: new Date(row.sentAt).toISOString(),
    startedAt: new Date(row.sentAt).toISOString(),
    completedAt: row.over ? new Date().toISOString() : null,
    output: row.result?.result || "",
  });
  const of = (id) => turns.filter((row) => row.thread === id);
  setT3ClientForTests({
    registerTools: false,
    async call(name, args) {
      if (name === "t3_project_list") return { projects: [{ projectId: "p", workspaceRoot: args.cwd || "/tmp" }] };
      if (name === "t3_project_create") return { projectId: "p" };
      if (name === "t3_thread_configure" || name === "t3_thread_organize") return { ok: true };
      if (name === "t3_thread_interrupt") {
        for (const row of of(args.threadId)) if (!row.over) row.fail("cancelled");
        return { ok: true };
      }
      if (name === "t3_thread_send") {
        for (const row of of(args.threadId)) if (!row.over) row.fail("cancelled");
        const row = { thread: args.threadId, text: args.message, sentAt: Date.now(), over: true, result: { status: "finished", result: "ok" } };
        turns.push(row);
        return { ok: true, runId: run(row).runId };
      }
      const rows = of(args.threadId);
      if (name === "t3_thread_read") {
        return {
          thread: { threadId: args.threadId, pendingRequestCount: 0, providerInstanceId: "claudeAgent", pendingBackgroundTasks: [] },
          recentRuns: rows.map(run).reverse(),
          items: rows.flatMap((row) => {
            const base = { runId: run(row).runId, threadId: row.thread, status: "completed", startedAt: run(row).startedAt, updatedAt: run(row).startedAt };
            const at = turns.indexOf(row) * 2;
            return [
              { ...base, itemId: `item-${at}`, ordinal: at, type: "user_message", text: row.text },
              ...(row.result?.result ? [{ ...base, itemId: `item-${at + 1}`, ordinal: at + 1, type: "assistant_message", text: row.result.result }] : []),
            ];
          }),
        };
      }
      if (name === "t3_thread_wait") {
        const last = rows.at(-1);
        if (!last || !last.over) {
          await wait(3);
          return { timedOut: true, status: "running" };
        }
        const r = run(last);
        return { timedOut: false, status: r.status, runId: r.runId, output: r.output || null };
      }
      throw new Error(`unexpected t3 call ${name}`);
    },
  });
}

describe("a worker that dies", () => {
  afterEach(() => setT3ClientForTests(null));

  /** Nothing in memory is left. T3 still has every message. @param {string[]} ids */
  async function restart(...ids) {
    await wait(20);
    for (const id of ids) discardAgentSessionForTests(id);
    reloadSubagentTasksForTests();
    t3AfterRestart();
    await recoverOpenTurns();
  }

  it("with a subagent at work: the box stays, and its end wakes the parent", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    await restart(sid, ids[0]);
    const now = await state(sid);
    assert.deepEqual([now.status, now.main.status, now.subagents.length], ["running", "idle", 1]);
    kids[0].done("The Grand");
    (await turn("The Grand")).done("Booked");
    await quiet(sid);
    assert.deepEqual(await shown(sid), ["Plan the trip", "On it", "Subagent finished: Find hotels", "Booked"]);
    assert.deepEqual((await state(ids[0])).messages.map((m) => m.content), ["Do: Find hotels", "The Grand"]);
    assert.equal(turns.length, 3);
  });

  it("with a wake at work: the model is not asked twice", async () => {
    const { sid, ids, kids } = await launched(["Find hotels"]);
    kids[0].done("The Grand");
    const wake = await turn("The Grand");
    await restart(sid, ids[0]);
    assert.equal((await state(sid)).main.status, "running");
    wake.done("Booked");
    await quiet(sid);
    assert.equal(turns.length, 3);
    assert.deepEqual(await shown(sid), ["Plan the trip", "On it", "Subagent finished: Find hotels", "Booked"]);
  });

  it("with a wake at work that owes a chat its reply: it still sees to that", async () => {
    const made = chat({ ...TEAMS });
    await mention(made, "Ann asks", ANN);
    const ann = await turn("Ann asks");
    const id = await start(ann, "Find hotels");
    const kid = await turn("Do: Find hotels");
    ann.done("ok");
    await mainIs(made.sid, "idle");
    kid.done("The Grand");
    const wake = await turn("The Grand");
    await restart(made.sid, id);
    wake.done("The Grand it is");
    const reminder = await until(() => turns.find((row) => !seen.has(row)), "nothing reminded it");
    seen.add(reminder);
    assert.doesNotMatch(reminder.text, /Nobody typed this message/);
    await quiet(made.sid);
  });

  // What the record can say when the worker dies between two steps.
  for (const [name, change, wakes] of [
    ["before the parent had the row", { delivery: "pending", saved: false }, 1],
    ["while a wake was prepared", { delivery: "claimed", wakeId: "gone", saved: true }, 1],
    ["after the parent read the report", { delivery: "acknowledged", saved: false }, 0],
  ]) {
    it(`${name}: one row, and ${wakes ? "one wake" : "no wake"}`, async () => {
      const { sid, ids, kids } = await launched(["Find hotels"]);
      // The parent is gone first, so nothing is woken yet.
      await wait(20);
      kids[0].over = true;
      discardAgentSessionForTests(sid);
      discardAgentSessionForTests(ids[0]);
      const [task] = subagentTasks((t) => t.childId === ids[0]);
      changeSubagentTasks([task], { status: "completed", result: "The Grand", endedAt: new Date().toISOString(), ...change });
      const closed = listOpenTurns().map((row) => row.id);
      const { closeOpenTurn } = await import("./open-turns.js");
      closed.forEach(closeOpenTurn);
      await restart();
      if (wakes) (await turn("The Grand")).done("Booked");
      await quiet(sid);
      assert.equal(turns.length, 2 + wakes);
      // Saved says that the row is in the file, so it is not added again.
      assert.equal((await results(sid)).length, change.saved ? 0 : 1);
      const [after] = subagentTasks((t) => t.childId === ids[0]);
      await until(() => after.saved, "its row was never saved");
      assert.deepEqual([after.delivery, after.saved], [wakes ? "delivered" : "acknowledged", true]);
    });
  }

  it("before the subagent's message reached the model: it is sent", async () => {
    const { sid, ids } = await launched(["Find hotels"]);
    const { closeOpenTurn } = await import("./open-turns.js");
    await wait(20);
    listOpenTurns().forEach((row) => closeOpenTurn(row.id));
    await restart(sid, ids[0]);
    (await turn("Do: Find hotels")).done("The Grand");
    (await turn("The Grand")).done("Booked");
    await quiet(sid);
    assert.equal((await shown(sid)).at(-1), "Booked");
  });
});

it("keeps only the start of a report that was read a while ago, and finds the rest in the subagent's chat", async () => {
  const { sid, ids, kids, session } = await launched(["Find hotels"]);
  const report = `The Grand. ${"é".repeat(9000)}`;
  kids[0].done(report);
  const wake = await turn("The Grand. ");
  const size = () => Buffer.byteLength(latestTask(ids[0]).result);
  assert.equal(size() > 9000, true);
  wake.done("ok");
  await quiet(sid);
  // Another change comes later.
  changeSubagentTasks([latestTask(ids[0])], { endedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
  assert.deepEqual([size() <= 4000, latestTask(ids[0]).cut], [true, true]);
  await say(sid, "what did it say");
  const next = await turn("what did it say");
  discardAgentSessionForTests(ids[0]);
  assert.equal(JSON.parse(await next.tools.subagent_status({ taskId: ids[0] })).report, report);
  next.done("ok");
  await quiet(sid);
  assert.ok(session);
  // The usage page gets the row of the wake, and not the server's own prompt.
  const files = (await readdir(ROOT, { recursive: true })).filter((name) => /^usage.*\.jsonl$/.test(name));
  const rows = (await Promise.all(files.map((name) => readFile(join(ROOT, name), "utf8")))).join("\n").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const mine = rows.filter((row) => row.threadId === sid).map((row) => row.prompt);
  assert.deepEqual(mine, ["Plan the trip", "Subagent finished: Find hotels", "what did it say"]);
});

it("cuts a long report in the wake, and says where the rest is", () => {
  const task = { childId: "subagent-1", title: "Long", status: "completed", result: "é".repeat(20_000) };
  const text = wakeText([task, { ...task, childId: "subagent-2" }]);
  assert.ok(Buffer.byteLength(text) < 16_600, String(Buffer.byteLength(text)));
  assert.match(text, /subagent_status with taskId subagent-2 has all of it/);
  assert.doesNotMatch(text, /\uFFFD/);
});

it("leaves nothing at work", () => {
  assert.equal(busySessionCount(), 0);
});
