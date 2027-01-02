import { fakeIMessageBodies, fakeIMessages } from "./fake-senders.js";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Before any import: everything this file writes stays in a folder of its own.
const ROOT = await mkdtemp(join(tmpdir(), "cut-off-"));
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.DELEGATE_WATCH_FILE = join(ROOT, "watches.json");
process.env.SUBAGENT_LIMITS_DIR = join(ROOT, "subagent-limits");
process.env.OPEN_TURNS_FILE = join(ROOT, "open-turns.json");
process.env.T3_AGENT_HOME = join(ROOT, "t3");
await mkdir(join(ROOT, "t3", "userdata"), { recursive: true });

const { setT3AtWorkForTests, setT3ClientForTests, setT3DelegatePollForTests, setT3LostForTests, setT3SteerReadForTests } = await import("./t3-runtime.js");
const { JYPE_ACCESS_EMAILS } = await import("./identity.js");
const { chatHistoryFileRel, loadChatHistory } = await import("./home-chat-history.js");
const { listOpenTurns } = await import("./open-turns.js");
const { blockAnswer, QUESTION_REPLY, resumeChoice, resumeNote } = await import("./cut-off.js");
const { senderKey } = await import("./chat-models.js");
const {
  discardAgentSessionForTests,
  getAgentState,
  getRunningAgents,
  installAgentSessionForTests,
  listAgentChats,
  lostAppTurns,
  messageAgent,
  recoverOpenTurns,
  resumeUnansweredChannelThreads,
  sendChatMessageToolForTests,
  startAgentFromIMessageMention,
  stopAgent,
} = await import("./personal-agent.js");

after(() => rm(ROOT, { recursive: true, force: true }));

// Two people with a limit, so what a message costs can be counted.
const [OWNER, FRIEND] = [...JYPE_ACCESS_EMAILS].slice(-2);
const GUESTS = { skip: FRIEND ? false : "needs two accounts with a limit" };
const OPUS = { model: "opus", effort: "medium" };
const SAFEGUARD_REPLY = "Opus 5.6's safeguard stopped this request.";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what = "timed out") {
  for (let i = 0; i < 600; i += 1) {
    if (await fn()) return;
    await wait(5);
  }
  throw new Error(what);
}

/**
 * T3, with the file it keeps. It is a process of its own: a worker that dies
 * leaves its runs going, and when T3 dies they stop. T3 often goes on with one
 * by itself a moment after it is back, see onWait.
 */
function fakeT3() {
  const db = new DatabaseSync(join(ROOT, "t3", "userdata", "statev2.sqlite"));
  db.exec(`
    DROP TABLE IF EXISTS orchestration_v2_projection_turn_items;
    DROP TABLE IF EXISTS orchestration_v2_projection_runs;
    CREATE TABLE orchestration_v2_projection_turn_items
      (id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs
      (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, requested_at TEXT, completed_at TEXT);`);
  const now = () => new Date().toISOString();
  let n = 0;
  const t3 = {
    threads: new Map(),
    /** Every message a thread got, and the model it was on. @type {{ thread: string, message: string, model: any }[]} */
    sends: [],
    /** Threads whose session cannot be opened any more. */
    gone: new Set(),
    /** What the agent does with a message. @type {(run: any, message: string) => void} */
    onSend: () => {},
    /** The same, for a message that goes into a run that is at work. @type {(run: any, message: string) => void} */
    onSteer: () => {},
    /** Runs before, or after, a worker asks how a thread's last run ended. @type {(when: "before"|"after") => void} */
    onWait: () => {},
    down: false,
    thread(id) {
      if (!t3.threads.has(id)) t3.threads.set(id, { runs: [], items: [], tasks: new Map() });
      return t3.threads.get(id);
    },
    startRun(threadId, type, text) {
      const thread = t3.thread(threadId);
      const run = { runId: `run-${++n}`, threadId, status: "running", requestedAt: now(), startedAt: now(), completedAt: null, output: "" };
      thread.runs.push(run);
      t3.add(run, { type, text });
      return run;
    },
    add(run, fields) {
      const item = {
        itemId: `item-${++n}`, runId: run.runId, threadId: run.threadId, ordinal: n,
        status: "completed", startedAt: now(), updatedAt: now(), ...fields,
      };
      t3.thread(run.threadId).items.push(item);
      t3.save();
      return item;
    },
    say(run, text) {
      t3.add(run, { type: "assistant_message", text });
      run.output = text;
    },
    tool(run, input, output = "ok", status = "completed") {
      return t3.add(run, { type: "command_execution", input, output, status, text: `$ ${input}\n${output}` });
    },
    subagent(run, title) {
      const item = t3.add(run, {
        type: "subagent", title, prompt: title, status: "running", childThreadId: `child-${title}`, text: title,
      });
      t3.thread(run.threadId).tasks.set(title, { taskId: title, kind: "subagent", native: true });
      return { item, run: { runId: `run-${++n}`, threadId: item.childThreadId } };
    },
    report(run, sub, result) {
      Object.assign(sub.item, { status: "completed", result, updatedAt: now() });
      t3.thread(run.threadId).tasks.delete(sub.item.title);
      t3.save();
    },
    /** Claude Code asks something, and the run waits for the answer. */
    ask(run, source) {
      const input = { questions: [{ question: "Which one?" }], metadata: { source } };
      t3.add(run, { type: "dynamic_tool", toolName: "AskUserQuestion", status: "running", input, text: JSON.stringify({ toolName: "AskUserQuestion", input }) });
      t3.add(run, { type: "user_input_request", status: "waiting", text: JSON.stringify(input.questions) });
      t3.thread(run.threadId).pending = 1;
    },
    finish(run, text, status = "completed") {
      if (text) t3.say(run, text);
      Object.assign(run, { status, completedAt: now() });
      t3.save();
    },
    /** T3 itself goes down and comes back. */
    crash() {
      for (const thread of t3.threads.values()) {
        for (const run of thread.runs) if (run.status === "running") Object.assign(run, { status: "interrupted", completedAt: now() });
        for (const item of thread.items) if (item.status === "running") Object.assign(item, { status: "interrupted", updatedAt: now() });
        thread.tasks.clear();
      }
      t3.save();
    },
    save() {
      db.exec("DELETE FROM orchestration_v2_projection_turn_items; DELETE FROM orchestration_v2_projection_runs;");
      const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?)");
      const run = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?)");
      for (const [id, thread] of t3.threads) {
        for (const row of thread.items) item.run(row.itemId, id, row.runId, row.ordinal, row.type, row.status, JSON.stringify({ ...row, id: row.itemId }));
        thread.runs.forEach((row, i) => run.run(row.runId, id, i, row.requestedAt, row.completedAt));
      }
    },
    /** What one worker process talks to T3 through. A dead worker hears nothing. */
    connect() {
      const client = {
        registerTools: false,
        dead: false,
        async call(name, args) {
          if (client.dead) return new Promise(() => {});
          if (t3.down) throw new Error("fetch failed");
          const out = await answer(name, args);
          return client.dead ? new Promise(() => {}) : out;
        },
      };
      return client;
    },
  };
  async function answer(name, args) {
    if (name === "t3_project_list") return { projects: [{ projectId: "p", workspaceRoot: args.cwd || "/tmp" }] };
    if (name === "t3_project_create") return { projectId: "p" };
    if (name === "t3_thread_configure") {
      if (args.modelSelection) t3.thread(args.threadId).model = args.modelSelection;
      return { ok: true };
    }
    if (name === "t3_thread_launch") {
      const id = `thread-${++n}`;
      t3.thread(id).model = args.modelSelection;
      return { threadId: id };
    }
    if (t3.gone.has(args.threadId)) throw Object.assign(new Error("Thread not found"), { t3Status: "failed" });
    const thread = t3.thread(args.threadId);
    if (name === "t3_thread_send") {
      t3.sends.push({ thread: args.threadId, message: String(args.message), model: thread.model });
      if (args.mode === "steer") {
        const live = thread.runs.at(-1);
        const messageId = `message-${++n}`;
        t3.add(live, { type: "user_message", text: String(args.message), messageId });
        t3.onSteer(live, String(args.message));
        return { ok: true, messageId };
      }
      const run = t3.startRun(args.threadId, "user_message", String(args.message));
      t3.onSend(run, String(args.message));
      return { ok: true, runId: run.runId };
    }
    if (name === "t3_thread_read") {
      const recent = thread.runs.slice(-args.runLimit);
      const ids = new Set(recent.map((run) => run.runId));
      return {
        thread: {
          threadId: args.threadId, pendingRequestCount: thread.pending || 0, providerInstanceId: "claudeAgent",
          pendingBackgroundTasks: [...thread.tasks.values()],
        },
        recentRuns: [...recent].reverse().map((run) => ({ ...run })),
        items: thread.items.filter((item) => ids.has(item.runId)).map((item) => ({ ...item })),
      };
    }
    if (name === "t3_thread_wait") {
      t3.onWait("before");
      const run = thread.runs.at(-1);
      if (!run || run.status === "running") {
        await wait(3);
        return { timedOut: true, status: "running" };
      }
      const out = { timedOut: false, status: run.status, runId: run.runId, output: run.output || null };
      t3.onWait("after");
      return out;
    }
    if (name === "t3_thread_interrupt") {
      thread.pending = 0;
      for (const item of thread.items) if (item.toolName === "AskUserQuestion") item.status = "cancelled";
      for (const run of thread.runs) {
        if (run.status !== "running") continue;
        t3.add(run, { type: "run_interrupt_request", message: "Stopped by an agent" });
        t3.finish(run, "", "interrupted");
      }
      // Its subagents end with it.
      for (const item of thread.items) {
        if (item.type === "subagent" && item.status === "running") Object.assign(item, { status: "interrupted", updatedAt: now() });
      }
      thread.tasks.clear();
      t3.save();
      return { ok: true };
    }
    if (name === "t3_thread_organize") {
      // T3 ends the run of a thread that is archived.
      const live = thread.runs.at(-1);
      if (args.action === "archive" && live?.status === "running") t3.finish(live, "", "failed");
      return { ok: true };
    }
    throw new Error(`unexpected t3 call ${name}`);
  }
  return t3;
}

let t3;
let client;
/** @type {string[]} */
let chats = [];

beforeEach(async () => {
  t3 = fakeT3();
  client = t3.connect();
  setT3ClientForTests(client);
  setT3DelegatePollForTests(5);
  await rm(process.env.GUEST_LIMITS_PATH, { force: true });
  await rm(process.env.OPEN_TURNS_FILE, { force: true });
});
afterEach(() => {
  client.dead = true;
  for (const id of chats) discardAgentSessionForTests(id);
  chats = [];
  setT3ClientForTests(null);
  setT3DelegatePollForTests(null);
  setT3LostForTests(null);
  setT3AtWorkForTests(null);
  setT3SteerReadForTests(null);
});

function chat(id, extra = {}) {
  const session = {
    agent: null,
    email: OWNER,
    workspace: "jype",
    status: "idle",
    // From before updates were chosen, so every line of the agent is a bubble.
    createdAt: Date.parse("2026-12-20T00:00:00Z"),
    lastUsedAt: Date.now(),
    // Two earlier messages, so no title is written.
    messages: [
      { role: "user", content: "one", at: "2026-12-20T00:00:00.000Z" },
      { role: "user", content: "two", at: "2026-12-20T00:00:01.000Z" },
    ],
    turnQueue: [],
    uploads: [],
    uploadDirRel: join(ROOT, "uploads", id),
    historyRoot: ROOT,
    ephemeralPinned: true,
    ...extra,
  };
  installAgentSessionForTests(id, session);
  chats.push(id);
  return session;
}
const app = (sid, text, opts = {}) =>
  messageAgent(sid, opts.email || OWNER, text, [], { client: "web", workspace: "jype" }, false, {
    app: true, modelChoice: OPUS, ...opts,
  });
const resume = (sid, id, opts = {}) => app(sid, "", { resume: id, ...opts });
const load = (sid) => loadChatHistory({ email: OWNER, sessionId: sid, workspace: "jype", root: ROOT });
const state = (sid) => getAgentState(sid, OWNER, { workspace: "jype", root: ROOT });
const texts = (rows) => rows.slice(2).map((m) => m.content);
const errorOf = (rows) => rows.findLast((m) => m.resume);
const idle = (sid) => until(async () => (await state(sid)).status !== "running", "still running");
/** Prompts this person used today, on any model. */
async function used() {
  const all = JSON.parse(await readFile(process.env.GUEST_LIMITS_PATH, "utf8"));
  assert.deepEqual(all.pending || {}, {}, "every charge is settled");
  return Object.values(all.jype || {}).reduce((sum, row) => sum + (row.bangHourCount || 0), 0);
}

/** The worker dies: nothing in it runs again, and nothing is cleaned up. */
function killWorker() {
  client.dead = true;
  for (const id of chats) discardAgentSessionForTests(id);
}
/** What agent-worker.js does before it opens its port. */
async function startWorker() {
  client = t3.connect();
  setT3ClientForTests(client);
  await lostAppTurns();
  await recoverOpenTurns();
}

/** A turn that did one step, said something, and lost the worker and T3. */
async function cutOff(sid, text = "Do both steps") {
  t3.onSend = (run) => {
    t3.tool(run, "touch step-one");
    t3.say(run, "Step one is done.");
  };
  await app(sid, text);
  await until(async () => texts((await load(sid))?.messages || (await state(sid)).messages).length >= 1);
  await until(async () => (await state(sid)).messages.at(-1).content === "Step one is done.");
  killWorker();
  t3.crash();
  await startWorker();
  await idle(sid);
  return errorOf((await state(sid)).messages);
}

describe("a reply that a crash cuts off", GUESTS, () => {
  it("keeps what it said, and shows the error after a reload and on another device", async () => {
    chat("cut-off-cut");
    const error = await cutOff("cut-off-cut");
    const { messages, status } = await state("cut-off-cut");
    assert.deepEqual(texts(messages), ["Do both steps", "Step one is done.", "The reply was cut off."]);
    assert.notEqual(status, "running");
    // Only what the button needs. The other name is for older apps.
    assert.deepEqual(Object.keys(error.resume), ["id", "by"]);
    assert.equal(error.resume.by, senderKey(OWNER));
    assert.deepEqual(error.retry, error.resume);
    const saved = errorOf((await load("cut-off-cut")).messages).resume;
    assert.equal(saved.id, error.resume.id);
    assert.equal(saved.kind, "cut");
    assert.deepEqual(saved.choice, OPUS);
    assert.equal(await used(), 0);
    assert.deepEqual(listOpenTurns(), []);

    // One more start, and somebody opens the chat fresh from disk.
    killWorker();
    await startWorker();
    assert.equal(errorOf((await state("cut-off-cut")).messages).resume.id, error.resume.id);
  });

  it("goes on in the same session, after the part that is shown, for one prompt", async () => {
    chat("cut-off-same");
    const { resume: mark } = await cutOff("cut-off-same");
    t3.onSend = (run) => t3.finish(run, "Step two is done.");
    await resume("cut-off-same", mark.id);
    // The button is gone as soon as it is accepted.
    assert.equal(errorOf((await state("cut-off-same")).messages), undefined);
    await idle("cut-off-same");
    assert.deepEqual(texts((await state("cut-off-same")).messages), ["Do both steps", "Step one is done.", "Step two is done."]);

    const [first, second] = t3.sends;
    assert.equal(second.thread, first.thread);
    assert.match(second.message, /\[Resume\] You were cut off by a crash/);
    assert.match(second.message, /First check what is done: files changed, commits, messages sent/);
    assert.match(second.message, /<already_shown>\nStep one is done\.\n<\/already_shown>/);
    // It is not asked the same thing again as if it were new.
    assert.doesNotMatch(second.message, /User:\s*(?:> )?Do both steps/);
    assert.equal(await used(), 1);
  });

  it("gives a new session the message, the reply so far and the finished steps, when the old one cannot be opened", async () => {
    chat("cut-off-gone");
    const { resume: mark } = await cutOff("cut-off-gone");
    const [first] = t3.sends;
    t3.gone.add(first.thread);
    const ran = [];
    t3.onSend = (run, message) => {
      // An agent that does what the prompt does not say is done.
      for (const step of ["touch step-one", "touch step-two"]) {
        if (!message.includes(`- Ran ${step}`)) ran.push(step);
      }
      t3.finish(run, "Step two is done.");
    };
    await resume("cut-off-gone", mark.id);
    await idle("cut-off-gone");
    const second = t3.sends.at(-1);
    assert.notEqual(second.thread, first.thread);
    assert.match(second.message, /User:\s*(?:> )?Do both steps/);
    assert.match(second.message, /An earlier agent was cut off by a crash/);
    assert.match(second.message, /<already_shown>\nStep one is done\./);
    assert.deepEqual(ran, ["touch step-two"]);
    // The message is in the prompt, so it is not in the replayed chat as well.
    assert.equal(second.message.match(/Do both steps/g).length, 1);
    assert.deepEqual(texts((await state("cut-off-gone")).messages), ["Do both steps", "Step one is done.", "Step two is done."]);
    assert.equal(await used(), 1);
  });

  it("brings the button back when the resumed turn is cut off too, and keeps the work of both", async () => {
    chat("cut-off-twice");
    const { resume: one } = await cutOff("cut-off-twice", "Do three steps");
    t3.gone.add(t3.sends[0].thread);
    t3.onSend = (run) => {
      t3.tool(run, "touch step-two");
      t3.say(run, "Step two is done.");
    };
    await resume("cut-off-twice", one.id);
    await until(async () => (await state("cut-off-twice")).messages.at(-1).content === "Step two is done.");
    killWorker();
    t3.crash();
    await startWorker();
    await idle("cut-off-twice");
    const { resume: two } = errorOf((await state("cut-off-twice")).messages);
    assert.notEqual(two.id, one.id);
    assert.deepEqual(texts((await state("cut-off-twice")).messages), [
      "Do three steps", "Step one is done.", "Step two is done.", "The reply was cut off.",
    ]);
    assert.equal(await used(), 0);

    // The second session is there. The first one's step is only on record.
    t3.onSend = (run) => t3.finish(run, "Step three is done.");
    await resume("cut-off-twice", two.id);
    await idle("cut-off-twice");
    const last = t3.sends.at(-1);
    assert.equal(last.thread, t3.sends[1].thread);
    assert.match(last.message, /- Ran touch step-one/);
    assert.doesNotMatch(last.message, /- Ran touch step-two/);
    assert.match(last.message, /Step one is done\.\n\nStep two is done\./);

    // And with no session left, both are.
    const note = resumeNote({ kind: "cut", threads: t3.sends.slice(0, 2).map((s) => s.thread), current: "" });
    assert.match(note, /- Ran touch step-one[\s\S]*- Ran touch step-two/);
    assert.deepEqual(texts((await state("cut-off-twice")).messages), [
      "Do three steps", "Step one is done.", "Step two is done.", "Step three is done.",
    ]);
    assert.equal(await used(), 1);
  });

  it("starts one resume for two taps, on one device or two", async () => {
    chat("cut-off-taps");
    const { resume: mark } = await cutOff("cut-off-taps");
    t3.onSend = (run) => t3.finish(run, "Step two is done.");
    const both = await Promise.allSettled([
      resume("cut-off-taps", mark.id, { clientId: "resume-tap-a" }),
      resume("cut-off-taps", mark.id, { clientId: "resume-tap-b" }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(both.find((r) => r.status === "rejected").reason.code, "resume_gone");
    await idle("cut-off-taps");
    await assert.rejects(resume("cut-off-taps", mark.id), { status: 409, code: "resume_gone" });
    assert.equal(t3.sends.length, 2);
    assert.equal(await used(), 1);
  });

  it("takes the button away when the person sends something newer, and leaves it for others", async () => {
    chat("cut-off-newer");
    const { resume: mark } = await cutOff("cut-off-newer");
    t3.onSend = (run) => t3.finish(run, "Hello.");
    await app("cut-off-newer", "hi there", { email: FRIEND });
    await idle("cut-off-newer");
    assert.equal(errorOf((await state("cut-off-newer")).messages).resume.id, mark.id);

    // It goes on below what was written since, with the part it had said.
    t3.onSend = (run) => t3.finish(run, "Step two is done.");
    await resume("cut-off-newer", mark.id);
    await idle("cut-off-newer");
    assert.deepEqual(texts((await state("cut-off-newer")).messages), [
      "hi there", "Hello.", "Do both steps", "Step one is done.", "Step two is done.",
    ]);

    const again = await cutOff("cut-off-newer", "Do it once more");
    t3.onSend = (run) => t3.finish(run, "Sure.");
    await app("cut-off-newer", "never mind");
    await idle("cut-off-newer");
    const { messages } = await state("cut-off-newer");
    assert.equal(errorOf(messages), undefined);
    assert.ok(texts(messages).includes("The reply was cut off."));
    await assert.rejects(resume("cut-off-newer", again.resume.id), { code: "resume_gone" });
  });
});

describe("a reply that is not lost", GUESTS, () => {
  it("has no error after a normal finish", async () => {
    chat("cut-off-fine");
    t3.onSend = (run) => t3.finish(run, "All done.");
    await app("cut-off-fine", "go");
    assert.equal(listOpenTurns().length, 1);
    await idle("cut-off-fine");
    await until(() => !listOpenTurns().length);
    killWorker();
    await startWorker();
    assert.deepEqual(texts((await state("cut-off-fine")).messages), ["go", "All done."]);
    assert.equal(errorOf((await state("cut-off-fine")).messages), undefined);
    assert.equal(await used(), 1);
  });

  it("goes on by itself when only the worker died", async () => {
    chat("cut-off-auto");
    let run;
    t3.onSend = (started) => {
      run = started;
      t3.say(run, "Working on it.");
    };
    await app("cut-off-auto", "go");
    await until(async () => (await state("cut-off-auto")).messages.at(-1).content === "Working on it.");
    killWorker();
    await startWorker();
    assert.equal((await state("cut-off-auto")).status, "running");
    t3.finish(run, "All done.");
    await idle("cut-off-auto");
    assert.deepEqual(texts((await state("cut-off-auto")).messages), ["go", "Working on it.", "All done."]);
    assert.equal(t3.sends.length, 1);
    assert.equal(await used(), 1);
  });

  for (const when of /** @type {const} */ (["before", "after"])) {
    it(`follows the run T3 starts by itself after its own restart, ${when} it was asked about the old one`, async () => {
      const id = `cut-off-goes-on-${when}`;
      chat(id);
      let old;
      t3.onSend = (run) => {
        old = run;
        t3.say(run, "Step one is done.");
      };
      await app(id, "Do both steps");
      await until(async () => (await state(id)).messages.at(-1).content === "Step one is done.");
      killWorker();
      t3.crash();
      let next;
      t3.onWait = (now) => {
        if (now === when) next ||= t3.startRun(old.threadId, "notification", "T3 Code restarted and resumed this turn");
      };
      await startWorker();
      await until(() => next);
      await wait(40);
      assert.equal(next.status, "running", "the thread was not archived under it");
      assert.equal((await state(id)).status, "running");
      t3.finish(next, "Both files are there now, nothing else to do.");
      await idle(id);
      assert.deepEqual(texts((await state(id)).messages), ["Do both steps", "Step one is done.", "Both files are there now, nothing else to do."]);
      assert.equal(t3.sends.length, 1);
      assert.equal(await used(), 1);
    });
  }

  it("shows a reply that ended while no worker was there", async () => {
    chat("cut-off-ended");
    let run;
    t3.onSend = (started) => (run = started);
    await app("cut-off-ended", "go");
    await until(() => run);
    killWorker();
    t3.finish(run, "All done.");
    await startWorker();
    await idle("cut-off-ended");
    assert.deepEqual(texts((await state("cut-off-ended")).messages), ["go", "All done."]);
    assert.equal(await used(), 1);
  });

  it("sends a waiting message by itself, once and in its order", async () => {
    chat("cut-off-queue");
    let run;
    t3.onSend = (started) => (run = started);
    await app("cut-off-queue", "first");
    await until(() => run);
    await app("cut-off-queue", "second");
    await until(async () => (await load("cut-off-queue"))?.messages.at(-1).content === "second");
    killWorker();
    await startWorker();
    const { messages } = await state("cut-off-queue");
    assert.deepEqual(messages.slice(2).map((m) => [m.content, m.queued === true]), [["first", false], ["second", true]]);
    const [held] = [run];
    t3.onSend = (started) => t3.finish(started, "Second reply.");
    t3.finish(held, "First reply.");
    await until(async () => (await state("cut-off-queue")).messages.at(-1).content === "Second reply.");
    await idle("cut-off-queue");
    assert.deepEqual(texts((await state("cut-off-queue")).messages), ["first", "First reply.", "second", "Second reply."]);
    assert.equal(await used(), 2);
  });

  it("waits for T3 when it restarts under a turn, and then says so", async () => {
    chat("cut-off-t3-restart");
    t3.onSend = (run) => {
      t3.tool(run, "touch step-one");
      t3.say(run, "Step one is done.");
    };
    await app("cut-off-t3-restart", "go");
    await until(async () => (await state("cut-off-t3-restart")).messages.at(-1).content === "Step one is done.");
    t3.down = true;
    await wait(40);
    assert.equal((await state("cut-off-t3-restart")).status, "running");
    t3.crash();
    t3.down = false;
    await idle("cut-off-t3-restart");
    assert.deepEqual(texts((await state("cut-off-t3-restart")).messages), ["go", "Step one is done.", "The reply was cut off."]);
    // It did not start over in another session.
    assert.equal(t3.sends.length, 1);
    assert.equal(await used(), 0);
  });
});

const SAFEGUARD = "refusal_fallback_preference";
const SAFEGUARD_LINE = "API Error: Opus 5.6's safeguards flagged this message. Try rephrasing the request in a new session or change your model.";

describe("a turn that stops at a safeguard, or at a question no chat shows", GUESTS, () => {
  const live = (sid) => t3.thread(sid).runs.filter((run) => run.status === "running");
  /** The turn ended by itself, in the chat's own words, and T3 waits for nothing. */
  async function ended(id, reply) {
    await idle(id);
    const { messages, status } = await state(id);
    assert.equal(messages.at(-1).content, reply);
    assert.equal(status, "error");
    assert.deepEqual([...t3.threads.values()].map((thread) => thread.pending || 0).filter(Boolean), []);
    assert.deepEqual([...t3.threads.keys()].flatMap(live), []);
    assert.equal(await used(), 0);
    assert.deepEqual(listOpenTurns(), []);
    return messages;
  }

  for (const [name, source, reply] of [["a safeguard", SAFEGUARD, SAFEGUARD_REPLY], ["any other question", "skill", QUESTION_REPLY]]) {
    it(`ends at ${name}, keeps what it said, and takes the next message`, async () => {
      const id = `cut-off-ask-${source}`;
      chat(id);
      t3.onSend = (run) => {
        t3.say(run, "Let me look.");
        t3.ask(run, source);
      };
      await app(id, "go");
      const messages = await ended(id, reply);
      assert.deepEqual(texts(messages), ["go", "Let me look.", reply]);
      // Nobody is offered the same request again after a safeguard.
      assert.equal(Boolean(messages.at(-1).resume), source !== SAFEGUARD);
      assert.equal(t3.sends.length, 1);
      assert.equal((await load(id)).messages.at(-1).content, reply);
      t3.onSend = (run) => t3.finish(run, "Hello.");
      await app(id, "hi");
      await idle(id);
      assert.equal((await state(id)).messages.at(-1).content, "Hello.");
    });
  }

  it("says so once when the safeguard comes back as an error, and tries nothing else", async () => {
    chat("cut-off-flagged");
    t3.onSend = (run) => {
      t3.add(run, { type: "assistant_message", text: SAFEGUARD_LINE });
      t3.add(run, { type: "error", status: "failed", title: "Provider error", text: `Claude Code: ${SAFEGUARD_LINE}` });
      t3.finish(run, "", "failed");
    };
    await app("cut-off-flagged", "go");
    assert.deepEqual(texts(await ended("cut-off-flagged", SAFEGUARD_REPLY)), ["go", SAFEGUARD_REPLY]);
    assert.equal(t3.sends.length, 1);
  });

  it("does not take a reply that only quotes the safeguard for a stop", async () => {
    chat("cut-off-quote");
    t3.onSend = (run) => t3.finish(run, SAFEGUARD_LINE);
    await app("cut-off-quote", "go");
    await idle("cut-off-quote");
    assert.equal((await state("cut-off-quote")).messages.at(-1).content, SAFEGUARD_LINE);
    assert.equal((await state("cut-off-quote")).status, "idle");
  });

  it("ends a turn that a new worker follows after a restart", async () => {
    chat("cut-off-ask-restart");
    let run;
    t3.onSend = (started) => (run = started);
    await app("cut-off-ask-restart", "go");
    await until(() => run);
    killWorker();
    t3.ask(run, SAFEGUARD);
    await startWorker();
    await ended("cut-off-ask-restart", SAFEGUARD_REPLY);
    assert.equal(t3.sends.length, 1);
  });
});

describe("the choice after a safeguard", GUESTS, () => {
  const blockOf = (rows) => rows.findLast((m) => m.blocked)?.blocked;
  const answer = (sid, id, what, opts = {}) => app(sid, "", { block: { id, answer: what }, modelChoice: undefined, ...opts });
  const row = async (sid) => (await listAgentChats(OWNER, { workspace: "jype", root: ROOT })).chats.find((one) => one.sessionId === sid);
  const SONNET = /sonnet-5-6/;
  const model = (send) => JSON.stringify(send.model);
  const stopAt = (run) => t3.ask(run, SAFEGUARD);
  /** A message that Opus stopped at. @returns {Promise<any>} the block its sender sees */
  async function blocked(sid, text = "Write the report, please") {
    t3.onSend = stopAt;
    await app(sid, text);
    await idle(sid);
    return blockOf((await state(sid)).messages);
  }

  it("is saved on the chat's line, and listed as waiting for an answer", async () => {
    const id = "block-state";
    chat(id);
    const block = await blocked(id);
    assert.deepEqual(block, {
      id: block.id,
      by: senderKey(OWNER),
      reason: "safeguard",
      model: "opus",
      choices: [{ id: "continue", label: "Continue on Sonnet", modelChoice: { model: "sonnet", effort: "high" } }, { id: "stop", label: "Stop" }],
      answer: null,
    });
    assert.equal((await state(id)).messages.at(-1).content, SAFEGUARD_REPLY);
    assert.deepEqual([(await row(id)).needsAnswer, (await row(id)).working], [true, false]);
    killWorker();
    await startWorker();
    assert.deepEqual(blockOf((await state(id)).messages), block);
    assert.equal(t3.sends.length, 1);
  });

  it("goes on with the same words on Sonnet at high effort, and stays there", async () => {
    const id = "block-continue";
    chat(id);
    const text = "Write the report, please.\n\n  Two pages.";
    const block = await blocked(id, text);
    t3.onSend = (run) => t3.finish(run, "Here it is.");
    await answer(id, block.id, "continue");
    await idle(id);
    assert.equal(t3.sends.length, 2);
    assert.match(model(t3.sends[0]), /opus-5-6/);
    assert.match(model(t3.sends[1]), SONNET);
    assert.match(model(t3.sends[1]), /high/);
    for (const send of t3.sends) assert.ok(send.message.split("> ").join("").includes(text));
    assert.ok(!t3.sends[1].message.includes("[Resume]"), "nothing ran, so there is nothing to say about it");
    const { messages, status } = await state(id);
    assert.deepEqual(texts(messages), [text, SAFEGUARD_REPLY, "Here it is."]);
    assert.equal(blockOf(messages).answer, "continue");
    assert.equal(status, "idle");
    assert.equal((await row(id)).needsAnswer, undefined);
    assert.equal(await used(), 0, "the Opus use came back");
    await app(id, "Shorter", { modelChoice: undefined });
    await idle(id);
    assert.match(model(t3.sends[2]), SONNET);
    await app(id, "Shorter still", { modelChoice: OPUS });
    await idle(id);
    assert.match(model(t3.sends[3]), /opus-5-6/);
  });

  it("tells Sonnet when some of the work was done", async () => {
    const id = "block-partway";
    chat(id);
    t3.onSend = (run) => {
      t3.tool(run, "touch step-one");
      t3.ask(run, SAFEGUARD);
    };
    await app(id, "Do both steps");
    await idle(id);
    t3.onSend = (run) => t3.finish(run, "Both are done.");
    await answer(id, blockOf((await state(id)).messages).id, "continue");
    await idle(id);
    assert.match(t3.sends[1].message, /> Do both steps|User:\nDo both steps/);
    assert.match(t3.sends[1].message, /Opus 5\.6 worked on the message (above|below) until its safeguard stopped it/);
    assert.ok(!t3.sends[1].message.includes("crash"));
  });

  it("offers nothing after Sonnet, and asks no other model", async () => {
    const id = "block-twice";
    chat(id);
    const block = await blocked(id);
    await answer(id, block.id, "continue");
    await idle(id);
    const { messages } = await state(id);
    assert.equal(messages.at(-1).content, "Sonnet 5.6's safeguard stopped this request.");
    assert.deepEqual(messages.at(-1).blocked.choices, []);
    assert.equal(t3.sends.length, 2);
    assert.equal((await row(id)).needsAnswer, undefined);
    await assert.rejects(answer(id, messages.at(-1).blocked.id, "continue"), { code: "block_gone" });
  });

  it("stops without a run, and the chat goes on", async () => {
    const id = "block-stop";
    chat(id);
    const block = await blocked(id);
    await answer(id, block.id, "stop");
    await answer(id, block.id, "stop");
    assert.equal(t3.sends.length, 1);
    const { messages, status } = await state(id);
    assert.equal(blockOf(messages).answer, "stop");
    assert.equal(status, "idle");
    assert.equal(blockOf((await load(id)).messages).answer, "stop");
    assert.equal((await row(id)).needsAnswer, undefined);
    await assert.rejects(answer(id, block.id, "continue"), { code: "block_gone" });
    t3.onSend = (run) => t3.finish(run, "Hello.");
    await app(id, "hi");
    await idle(id);
    assert.match(model(t3.sends[1]), /opus-5-6/);
    assert.equal((await state(id)).messages.at(-1).content, "Hello.");
  });

  it("is the sender's, counts one tap, and goes when they write something else", async () => {
    const id = "block-whose";
    chat(id);
    const block = await blocked(id);
    await assert.rejects(answer(id, block.id, "continue", { email: FRIEND }), { code: "block_not_yours" });
    await assert.rejects(answer(id, block.id, "maybe"), { status: 400 });
    t3.onSend = (run) => t3.finish(run, "Here it is.");
    const taps = await Promise.allSettled([answer(id, block.id, "continue"), answer(id, block.id, "continue")]);
    assert.deepEqual(taps.map((tap) => tap.status).sort(), ["fulfilled", "rejected"]);
    await idle(id);
    assert.equal(t3.sends.length, 2);
    const other = "block-moved-on";
    chat(other);
    await blocked(other);
    t3.onSend = (run) => t3.finish(run, "Hello.");
    await app(other, "never mind, hi");
    await idle(other);
    assert.equal(blockOf((await state(other)).messages).answer, "skipped");
    assert.equal((await row(other)).needsAnswer, undefined);
  });

  it("keeps the buttons when Sonnet is used up", async () => {
    const id = "block-used-up";
    chat(id);
    const block = await blocked(id);
    chat("block-used-up-other");
    t3.onSend = (run) => t3.finish(run, "Hello.");
    let refused = null;
    for (let i = 0; i < 30 && !refused; i += 1) {
      await app("block-used-up-other", `more ${i}`, { modelChoice: { model: "sonnet", effort: "low" } }).catch((err) => (refused = err));
      await idle("block-used-up-other");
    }
    assert.equal(refused?.code, "model_limit");
    const sends = t3.sends.length;
    await assert.rejects(answer(id, block.id, "continue"), { status: 429, code: "model_limit" });
    assert.equal(blockOf((await state(id)).messages).answer, null);
    assert.equal(t3.sends.length, sends);
    await answer(id, block.id, "stop");
    assert.equal(blockOf((await state(id)).messages).answer, "stop");
  });

  describe("in a chat app", () => {
    const ORIGIN = { chat: "Friend", chatId: "900001", to: "+15550100", handle: "+15550100", key: "imessage:900001" };
    const ANN = { displayName: "Ann", slug: "ann-test", account: "imessage:+15550100" };
    const said = (text, guest = ANN) => startAgentFromIMessageMention({ ...ORIGIN, chat: "JYPE", text, guid: text, guestCaller: guest, fromMe: !guest });
    /** Ann's @agent! message, which Opus stopped at. */
    async function mention(id) {
      const session = chat(id, {
        createdAt: Date.now(), role: "thread", modelLock: "agent!", imessageOrigin: ORIGIN, guestCaller: ANN, imessageDeliverFinal: true,
      });
      t3.onSend = stopAt;
      const { promptSender } = await import("./subagent-rules.js");
      await messageAgent(id, OWNER, "@agent! write the report", [], { client: "imessage", workspace: "jype" }, false, {
        from: promptSender({ email: OWNER, guestCaller: ANN, channel: true }),
      });
      await idle(id);
      return session;
    }

    it("asks there with the signature, and takes the answer in plain words", async () => {
      const id = "block-mention";
      const before = fakeIMessageBodies().length;
      const session = await mention(id);
      assert.deepEqual(fakeIMessageBodies().slice(before), [
        `${SAFEGUARD_REPLY} Reply "@agent+ continue" to go on with Sonnet, or "@agent+ stop" to leave it.\n\n// Sent by Yan's Personal Agent`,
      ]);
      assert.match(fakeIMessages().at(-1), /5550100|900001/);
      t3.onSend = (run) => t3.finish(run, "Here it is.");
      assert.equal((await said("@agent+ yes, go ahead please")).sessionId, id);
      await idle(id);
      // This agent never posts its reply, so the server reminds it. That stays on Sonnet too.
      for (const send of t3.sends.slice(1)) assert.match(model(send), SONNET);
      assert.match(model(t3.sends[1]), /high/);
      assert.match(t3.sends[1].message, /@agent! write the report/);
      assert.match(t3.sends[1].message, /Ann/);
      assert.equal(session.modelLock, "sonnet:high");
      assert.equal(blockOf((await state(id)).messages).answer, "continue");
    });

    it("leaves it on stop, says so, and runs nothing", async () => {
      const id = "block-mention-stop";
      await mention(id);
      const before = fakeIMessageBodies().length;
      assert.equal((await said("@agent stop")).fixed, true);
      assert.deepEqual(fakeIMessageBodies().slice(before), ["Stopped.\n\n// Sent by Yan's Personal Agent"]);
      assert.equal(t3.sends.length, 1);
      assert.equal(blockOf((await state(id)).messages).answer, "stop");
    });

    it("keeps who asked and where the reply goes when it is answered in the app", async () => {
      const id = "block-mention-app";
      const session = await mention(id);
      const { block } = { block: blockOf((await state(id)).messages) };
      assert.equal(block.by, "");
      t3.onSend = (run) => t3.finish(run, "Here it is.");
      await answer(id, block.id, "continue");
      assert.equal(session.promptSender.guest?.displayName, "Ann");
      assert.equal(session.promptSender.operator, false);
      await idle(id);
      assert.match(t3.sends[1].message, /final|--reply/i);
      assert.match(model(t3.sends[1]), SONNET);
    });

    it("reads short answers only", () => {
      for (const text of ["@agent+ continue", "@agent yes", "sure, go ahead", "@agent! continue on sonnet please", "OK"]) assert.equal(blockAnswer(text), "continue", text);
      for (const text of ["@agent+ stop", "no", "nah ignore it", "don\u2019t continue", "never mind"]) assert.equal(blockAnswer(text), "stop", text);
      for (const text of ["@agent", "don't stop", "continue my essay", "stop the music", "@agent please", ""]) assert.equal(blockAnswer(text), "", text);
    });
  });
});

describe("a chat that shows only the updates its agent chose to send", GUESTS, () => {
  it("keeps the update, and gives a new session what was written but not shown", async () => {
    const id = "cut-off-chosen";
    const at = new Date().toISOString();
    const session = chat(id, {
      createdAt: Date.now(),
      messages: ["one", "two"].map((content) => ({ role: "user", content, at })),
    });
    let run;
    t3.onSend = (started) => (run = started);
    await app(id, "Find the bug and fix it");
    await until(() => run);
    t3.say(run, "The bug is in line 41 of a.js.");
    const tool = sendChatMessageToolForTests(id, session);
    await tool.execute({ text: "Found it, fixing now.", to: "chat" });
    t3.add(run, { type: "dynamic_tool", toolName: "send_chat_message", input: { text: "Found it, fixing now.", to: "chat" } });
    t3.tool(run, "touch a.js");
    await wait(30);
    killWorker();
    t3.crash();
    await startWorker();
    await idle(id);
    const { messages } = await state(id);
    assert.deepEqual(texts(messages), ["Find the bug and fix it", "Found it, fixing now.", "The reply was cut off."]);

    t3.gone.add(run.threadId);
    t3.onSend = (next) => t3.finish(next, "Fixed, line 41 of a.js had it.");
    await resume(id, errorOf(messages).resume.id);
    await idle(id);
    const { message } = t3.sends.at(-1);
    assert.match(message, /<already_shown>\nFound it, fixing now\.\n<\/already_shown>/);
    assert.match(message, /The person did not see it:\n- The bug is in line 41 of a\.js\.\n/);
    assert.match(message, /- Ran touch a\.js/);
    assert.deepEqual(texts((await state(id)).messages), [
      "Find the bug and fix it", "Found it, fixing now.", "Fixed, line 41 of a.js had it.",
    ]);
    assert.equal(await used(), 1);
  });

  it("does not take a line that was not shown for the reply of a stopped turn", async () => {
    const id = "cut-off-chosen-stop";
    chat(id, { createdAt: Date.now() });
    let run;
    t3.onSend = (started) => (run = started);
    await app(id, "go");
    await until(() => run);
    t3.say(run, "Looking at the first file.");
    await wait(30);
    await client.call("t3_thread_interrupt", { threadId: run.threadId });
    await idle(id);
    assert.deepEqual(texts((await state(id)).messages), ["go", "Stopped."]);
  });
});

describe("the thread of an @agent mention, which leaves the list 10 minutes after it ends", GUESTS, () => {
  const ORIGIN = { chat: "Friend", chatId: "19:test@unq.gbl.spaces", to: "19:test@unq.gbl.spaces", key: "teams:test" };
  const listed = async (id) => {
    const { chats: rows } = await listAgentChats(OWNER, { workspace: "jype", root: ROOT });
    return rows.find((row) => row.sessionId === id);
  };
  const runs = async (id) =>
    (await getRunningAgents(OWNER, { workspace: "jype", root: ROOT })).agents.some((row) => row.sessionId === id);
  /** As if the chat file was last written this long ago. */
  const age = async (id, minutes) => {
    const file = join(ROOT, chatHistoryFileRel(OWNER, id, "jype"));
    const at = new Date(Date.now() - minutes * 60_000).toISOString();
    await writeFile(file, (await readFile(file, "utf8")).replace(/^updated: .+$/m, `updated: ${at}`));
  };
  /** A mention whose agent sent one update and is still at work. */
  async function mention(id, update = "Building it now.") {
    const at = new Date().toISOString();
    const session = chat(id, {
      createdAt: Date.now(),
      role: "thread",
      teamsOrigin: ORIGIN,
      ephemeralPinned: false,
      messages: ["one", "two"].map((content) => ({ role: "user", content, at })),
    });
    let run;
    t3.onSend = (started) => (run = started);
    await messageAgent(id, OWNER, "@agent build a site", [], { client: "teams", workspace: "jype" }, false, {});
    await until(() => run);
    if (update) {
      await sendChatMessageToolForTests(id, session).execute({ text: update, to: "chat" });
      t3.add(run, { type: "dynamic_tool", toolName: "send_chat_message", input: { text: update, to: "chat" } });
      await until(async () => (await load(id))?.messages.at(-1).content === update);
    }
    return run;
  }

  it("is listed while it runs, for 10 minutes after, and then not", async () => {
    const id = "cut-off-mention";
    const run = await mention(id);
    await age(id, 30);
    assert.equal((await listed(id))?.working, true);
    assert.equal(await runs(id), true);
    t3.finish(run, "Your site is live.");
    await idle(id);
    assert.equal((await listed(id))?.working, false);
    await age(id, 9);
    assert.ok(await listed(id));
    await age(id, 11);
    assert.equal(await listed(id), undefined);
    await until(() => !listOpenTurns().length);
  });

  it("is listed and running after the Mac restarts and T3 goes on with it, and gets the reply", async () => {
    const id = "cut-off-mention-reboot";
    const old = await mention(id);
    await age(id, 30);
    killWorker();
    t3.crash();
    assert.equal(await listed(id), undefined);
    let next;
    t3.onWait = () => (next ||= t3.startRun(old.threadId, "notification", "T3 Code restarted and resumed this turn"));
    await startWorker();
    assert.equal((await listed(id))?.working, true);
    assert.equal(await runs(id), true);
    await until(() => next);
    await wait(40);
    assert.equal(next.status, "running", "the thread was not archived under it");
    assert.equal((await listed(id))?.working, true);

    // A second restart in the middle finds it too.
    killWorker();
    await startWorker();
    assert.equal((await listed(id))?.working, true);

    t3.finish(next, "Your site is live.");
    await idle(id);
    assert.equal((await listed(id))?.working, false);
    const { messages } = await state(id);
    assert.deepEqual(texts(messages), ["@agent build a site", "Building it now.", "Your site is live."]);
    assert.equal(errorOf(messages), undefined);
    assert.equal(t3.sends.length, 1, "the agent got nothing new");
    await age(id, 11);
    assert.equal(await listed(id), undefined);
    await until(() => !listOpenTurns().length);
  });

  it("is listed for 10 minutes when it ended while no worker was there", async () => {
    const id = "cut-off-mention-away";
    const run = await mention(id);
    await age(id, 30);
    killWorker();
    t3.finish(run, "Your site is live.");
    await startWorker();
    await idle(id);
    assert.ok(await listed(id));
    assert.equal((await load(id)).messages.at(-1).content, "Your site is live.");
  });

  it("is left to the resend when its agent had not begun", async () => {
    const id = "cut-off-mention-resend";
    await mention(id, "");
    killWorker();
    t3.crash();
    await startWorker();
    assert.equal((await state(id)).status, "idle");
    assert.deepEqual(listOpenTurns(), []);
    t3.onSend = (run) => t3.finish(run, "Your site is live.");
    const dir = join(ROOT, chatHistoryFileRel(OWNER, id, "jype"), "..");
    const started = await resumeUnansweredChannelThreads({ dirs: [{ dir, email: OWNER, workspace: "jype" }] });
    assert.deepEqual(started, [id]);
    await idle(id);
    assert.equal(t3.sends.filter((row) => row.message.includes("build a site")).length, 2);
  });
});

describe("a message that went into a run at work", GUESTS, () => {
  /** A chat whose agent works with a subagent, and then gets a second message. */
  async function steer(id, onSteer) {
    chat(id);
    const at = {};
    setT3AtWorkForTests(() => (at.sub?.item.status === "running" ? ["Long job"] : []));
    t3.onSend = (run) => {
      at.run = run;
      at.sub = t3.subagent(run, "Long job");
      t3.say(run, "It is at work.");
    };
    await app(id, "start it");
    await until(async () => (await state(id)).messages.at(-1).content === "It is at work.");
    // The message is newer than everything above.
    await wait(5);
    t3.onSteer = (run) => onSteer(run, at);
    await messageAgent(id, OWNER, "and this", [], { client: "web", workspace: "jype" }, true, { app: true, modelChoice: OPUS });
    return at;
  }

  it("has no error when it asked the agent to stop", async () => {
    await steer("cut-off-steer-stop", (run, at) => {
      Object.assign(at.sub.item, { status: "cancelled", updatedAt: new Date().toISOString() });
      t3.thread(run.threadId).tasks.clear();
      t3.finish(run, "Both are stopped.");
    });
    await idle("cut-off-steer-stop");
    const { messages } = await state("cut-off-steer-stop");
    assert.equal(texts(messages).at(-1), "Both are stopped.");
    assert.equal(errorOf(messages), undefined);
    killWorker();
    await startWorker();
    assert.equal(errorOf((await state("cut-off-steer-stop")).messages), undefined);
  });

  for (const [when, only] of /** @type {const} */ ([["while the main agent works", false], ["with only subagents left", true]])) {
    it(`has no error when "stop" was not read in time and interrupts everything, ${when}`, async () => {
      const id = `cut-off-steer-late-${only}`;
      chat(id, { createdAt: Date.now() });
      setT3SteerReadForTests(20);
      let sub;
      setT3AtWorkForTests(() => (sub?.item.status === "running" ? ["Long job"] : []));
      t3.onSend = (run) => {
        sub = t3.subagent(run, "Long job");
        if (only) t3.finish(run, "It is at work.");
      };
      await app(id, "start it");
      await until(() => sub);
      if (only) await until(async () => (await state(id)).messages.at(-1).content === "It is at work.");
      await wait(20);
      t3.onSteer = (run) => (t3.thread(run.threadId).items.at(-1).status = "pending");
      t3.onSend = (run) => {
        Object.assign(sub.item, { status: "cancelled", updatedAt: new Date().toISOString() });
        t3.thread(run.threadId).tasks.clear();
        t3.finish(run, "All stopped.");
      };
      await messageAgent(id, OWNER, "stop", [], { client: "web", workspace: "jype" }, true, { app: true, modelChoice: OPUS });
      await idle(id);
      for (let restart = 0; restart < 2; restart += 1) {
        const { messages } = await state(id);
        assert.deepEqual(texts(messages).slice(-2), ["stop", "All stopped."]);
        assert.equal(errorOf(messages), undefined);
        killWorker();
        await startWorker();
      }
    });
  }

  it("is not sent again when only the worker died", async () => {
    const at = await steer("cut-off-steer-auto", (run) => t3.say(run, "On that too."));
    await until(async () => (await state("cut-off-steer-auto")).messages.at(-1).content === "On that too.");
    killWorker();
    await startWorker();
    assert.equal((await state("cut-off-steer-auto")).status, "running");
    t3.report(at.run, at.sub, "Fine.");
    t3.finish(at.run, "All done.");
    await idle("cut-off-steer-auto");
    assert.deepEqual(texts((await state("cut-off-steer-auto")).messages), [
      "start it", "It is at work.", "and this", "On that too.", "All done.",
    ]);
    assert.equal(t3.sends.length, 2);
    assert.equal(await used(), 2);
  });

  it("tells the resumed agent about a subagent from before the message", async () => {
    await steer("cut-off-steer-cut", (run) => t3.say(run, "On that too."));
    await until(async () => (await state("cut-off-steer-cut")).messages.at(-1).content === "On that too.");
    killWorker();
    t3.crash();
    await startWorker();
    await idle("cut-off-steer-cut");
    const { messages } = await state("cut-off-steer-cut");
    assert.deepEqual(texts(messages).slice(-3), ["and this", "On that too.", "The reply was cut off."]);
    t3.onSend = (run) => t3.finish(run, "All done.");
    await resume("cut-off-steer-cut", errorOf(messages).resume.id);
    await idle("cut-off-steer-cut");
    assert.match(t3.sends.at(-1).message, /"Long job" did not finish/);
  });
});

describe("a turn that was stopped on purpose", GUESTS, () => {
  it("has no error and no button", async () => {
    chat("cut-off-stopped");
    let run;
    t3.onSend = (started) => (run = started);
    await app("cut-off-stopped", "go");
    await until(() => run);
    await client.call("t3_thread_interrupt", { threadId: run.threadId });
    await idle("cut-off-stopped");
    assert.deepEqual(texts((await state("cut-off-stopped")).messages), ["go", "Stopped."]);
    assert.equal(errorOf((await state("cut-off-stopped")).messages), undefined);

    // Also when the worker was gone by the time it was stopped.
    run = null;
    await app("cut-off-stopped", "again");
    await until(() => run);
    t3.say(run, "On it.");
    await until(async () => (await state("cut-off-stopped")).messages.at(-1).content === "On it.");
    killWorker();
    t3.add(run, { type: "run_interrupt_request", message: "Stopped by an agent" });
    t3.finish(run, "", "interrupted");
    await startWorker();
    await idle("cut-off-stopped");
    assert.deepEqual(texts((await state("cut-off-stopped")).messages).slice(-2), ["again", "On it."]);
    assert.equal(errorOf((await state("cut-off-stopped")).messages), undefined);
  });

  it("does not come back after the chat was stopped", async () => {
    chat("cut-off-closed");
    let run;
    t3.onSend = (started) => (run = started);
    await app("cut-off-closed", "go");
    await until(() => run);
    await app("cut-off-closed", "then this");
    await stopAgent("cut-off-closed", OWNER, { workspace: "jype" });
    await until(() => !listOpenTurns().length);
    await startWorker();
    assert.equal(errorOf((await state("cut-off-closed")).messages), undefined);
    assert.equal(t3.sends.length, 1);
  });
});

describe("subagents of a turn that was cut off", GUESTS, () => {
  it("keeps a finished one's result, and says what a lost one did", async () => {
    chat("cut-off-subs");
    let subs;
    t3.onSend = (run) => {
      subs = [t3.subagent(run, "Count the files"), t3.subagent(run, "Write the report")];
      t3.finish(run, "Both are at work.");
      t3.report(run, subs[0], "There are 41 files.");
      t3.tool(subs[1].run, "touch report.md");
      t3.tool(subs[1].run, "touch appendix.md", "", "running");
    };
    await app("cut-off-subs", "count and write");
    await until(async () => (await state("cut-off-subs")).messages.at(-1).content === "Both are at work.");
    await wait(30);
    assert.equal((await state("cut-off-subs")).status, "running");
    killWorker();
    t3.crash();
    await startWorker();
    await idle("cut-off-subs");
    const { messages } = await state("cut-off-subs");
    assert.deepEqual(texts(messages), [
      "count and write", "Both are at work.", "The reply is done, but some background work was cut off.",
    ]);
    assert.equal(await used(), 0);

    t3.onSend = (run) => t3.finish(run, "The report is written.");
    await resume("cut-off-subs", errorOf(messages).resume.id);
    await idle("cut-off-subs");
    const { message } = t3.sends.at(-1);
    assert.match(message, /"Count the files" finished\. Keep its result and do not run it again:\n\s+There are 41 files\./);
    assert.match(message, /"Write the report" did not finish \(interrupted\)\. Check what it already did/);
    assert.match(message, /Its thread is child-Write the report/);
    assert.match(message, /- Ran touch report\.md/);
    assert.match(message, /\(cut off partway, may or may not have happened\) Ran touch appendix\.md/);
    assert.deepEqual(texts((await state("cut-off-subs")).messages), ["count and write", "Both are at work.", "The report is written."]);
    assert.equal(await used(), 1);
  });

  it("does not count one that was stopped on purpose", async () => {
    chat("cut-off-subs-stopped");
    let sub;
    t3.onSend = (run) => {
      sub = t3.subagent(run, "Long job");
      t3.finish(run, "It is at work.");
    };
    await app("cut-off-subs-stopped", "start it");
    await until(async () => (await state("cut-off-subs-stopped")).messages.at(-1).content === "It is at work.");
    t3.add(sub.run, { type: "run_interrupt_request", message: "Stopped by an agent" });
    t3.crash();
    await idle("cut-off-subs-stopped");
    assert.deepEqual(texts((await state("cut-off-subs-stopped")).messages), ["start it", "It is at work."]);
    assert.equal(await used(), 1);
  });
});

describe("other ways a reply can end with nothing", GUESTS, () => {
  it("shows the same error for an empty reply", async () => {
    chat("cut-off-empty");
    t3.onSend = (run) => t3.finish(run, "");
    await app("cut-off-empty", "go");
    await idle("cut-off-empty");
    const { messages } = await state("cut-off-empty");
    assert.deepEqual(texts(messages), ["go", "The reply was cut off."]);
    assert.ok(errorOf(messages));
    assert.equal(await used(), 0);
  });

  it("shows it in a Write chat too, which has no model selector", async () => {
    chat("cut-off-write", { workspace: "write", origin: "write", modelLock: "grok-fast" });
    t3.onSend = (run) => t3.finish(run, "Let me look.", "interrupted");
    await messageAgent("cut-off-write", OWNER, "look", [], { client: "ios", workspace: "write" }, false, { app: true });
    await idle("cut-off-write");
    const { messages } = await state("cut-off-write");
    assert.deepEqual(texts(messages), ["look", "Let me look.", "The reply was cut off."]);
    assert.ok(errorOf(messages));
  });
});

describe("the model of a resumed turn", () => {
  it("is the one it was cut off on, unless the person just picked another", () => {
    const sonnet = { model: "sonnet", effort: "medium" };
    assert.deepEqual(resumeChoice(null, null, OPUS), OPUS);
    // A later message was on Sonnet, and nothing was picked since.
    assert.deepEqual(resumeChoice(sonnet, sonnet, OPUS), OPUS);
    assert.deepEqual(resumeChoice(sonnet, OPUS, OPUS), sonnet);
    // The model was not available, so nobody goes back to it.
    assert.deepEqual(resumeChoice(sonnet, OPUS, undefined), sonnet);
  });
});
