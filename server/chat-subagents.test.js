import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Before any import: everything this file writes stays in a folder of its own.
const ROOT = await mkdtemp(join(tmpdir(), "chat-subagents-"));
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.DELEGATE_WATCH_FILE = join(ROOT, "watches.json");
process.env.SUBAGENT_LIMITS_DIR = join(ROOT, "subagent-limits");

const {
  createT3LocalAgent,
  endedSubagentsNote,
  resumeT3LocalAgent,
  setT3ChatSendEventsForTests,
  setT3AtWorkForTests,
  setT3AwaitedForTests,
  setT3ClientForTests,
  setT3DelegatePollForTests,
  setT3LostForTests,
  setT3SteerReadForTests,
  t3OneShotPrompt,
} = await import("./t3-runtime.js");
const { UPDATES_CHOSEN_SINCE } = await import("./reply-style.js");
const { listDelegateWatches } = await import("./delegate-watch.js");
const { onHomeNotify } = await import("./home-events.js");
const { FULL_ACCESS_EMAILS, JYPE_ACCESS_EMAILS } = await import("./identity.js");
const {
  INTERRUPT_NOTE,
  STEER_NOTE,
  busySessionCount,
  discardAgentSessionForTests,
  getAgentState,
  getRunningAgents,
  installAgentSessionForTests,
  messageAgent,
  persistSessionHistoryForTests,
  promoteQueuedTurn,
  sendChatMessageToolForTests,
  sessionHasBackgroundWork,
  startDelegatedWatch,
  stopAgent,
} = await import("./personal-agent.js");

after(() => rm(ROOT, { recursive: true, force: true }));

const MODEL = { id: "claude-opus-5-6", params: [] };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what = "timed out") {
  for (let i = 0; i < 400; i += 1) {
    if (await fn()) return;
    await wait(5);
  }
  throw new Error(what);
}

/**
 * T3 as it was seen to behave: a run ends while its subagents go on, a report
 * starts a run by itself, an archive kills Claude's own background subagents
 * and is refused for delegates, and a stop ends all of them.
 */
function fakeT3() {
  let n = 0;
  const t3 = {
    registerTools: false,
    runs: [],
    items: [],
    tasks: new Map(),
    archived: 0,
    killed: [],
    sends: [],
    stops: 0,
    down: false,
    /** What the main agent does with a message. */
    onSend: () => {},
    /** What it does with one it reads during a run. null: too busy to read it. */
    onSteer: null,
    startRun(type, text) {
      const run = { runId: `run-${t3.runs.length + 1}`, status: "running", output: "" };
      t3.runs.push(run);
      t3.add(run, type, text);
      return run;
    },
    add(run, type, text) {
      t3.items.push({ itemId: `item-${++n}`, runId: run.runId, type, status: "completed", text });
    },
    say(run, text) {
      t3.add(run, "assistant_message", text);
      run.output = text;
    },
    subagent(id, kind = "subagent", native = true) {
      t3.tasks.set(id, { taskId: id, kind, native });
    },
    /** A background command the agent gave to t3_background_wait. */
    command(id, extra = {}) {
      t3.tasks.set(id, { taskId: id, kind: "command", native: true, description: id, awaited: true, ...extra });
    },
    /** A subagent ends. T3 gives the main agent its report. */
    report(id, reply) {
      t3.tasks.delete(id);
      const run = t3.startRun("notification", `Subagent "${id}" finished`);
      if (reply) {
        t3.say(run, reply);
        run.status = "completed";
      }
      return run;
    },
    async call(name, args) {
      if (t3.down) throw new Error("fetch failed");
      if (name === "t3_project_list") return { projects: [{ projectId: "p", workspaceRoot: args.cwd || "/tmp" }] };
      if (name === "t3_project_create") return { projectId: "p" };
      if (name === "t3_thread_configure") return { ok: true };
      if (name === "t3_thread_launch") {
        if (args.message) t3.onSend(t3.startRun("user_message", args.message), args.message);
        return { threadId: "thread" };
      }
      if (name === "t3_thread_send") {
        t3.sends.push({ mode: args.mode, message: String(args.message) });
        const live = t3.runs.findLast((run) => run.status === "running");
        if (args.mode === "steer" && live) {
          const messageId = `message-${t3.sends.length}`;
          const row = { itemId: `item-${++n}`, messageId, runId: live.runId, type: "user_message", text: String(args.message) };
          // T3 has it as completed for a moment before the agent can read it.
          t3.items.push(Object.assign(row, { status: "completed" }));
          setTimeout(() => (row.status = "pending"), 8);
          if (t3.onSteer) {
            setTimeout(() => {
              t3.items.splice(t3.items.indexOf(row), 1);
              t3.say(live, "Said before reading it");
              t3.items.push(Object.assign(row, { status: "completed" }));
              t3.onSteer(live, String(args.message));
            }, 25);
          }
          return { ok: true, runId: live.runId, messageId };
        }
        const run = t3.startRun("user_message", String(args.message));
        t3.onSend(run, String(args.message));
        return { ok: true, runId: run.runId };
      }
      if (name === "t3_thread_read") {
        const recent = t3.runs.slice(-args.runLimit);
        const ids = new Set(recent.map((run) => run.runId));
        return {
          thread: {
            threadId: args.threadId,
            pendingRequestCount: 0,
            providerInstanceId: "claudeAgent",
            // As in T3, a read says nothing about needsUserAction.
            pendingBackgroundTasks: [...t3.tasks.values()].map(({ needsUserAction, ...task }) => task),
          },
          recentRuns: [...recent].reverse().map((run) => ({ ...run })),
          items: t3.items.filter((item) => ids.has(item.runId)).map((item) => ({ ...item })),
        };
      }
      if (name === "t3_thread_wait") {
        const run = t3.runs.at(-1);
        if (!run || run.status === "running") {
          await wait(3);
          return { timedOut: true, status: "running" };
        }
        return { timedOut: false, status: run.status, runId: run.runId, output: run.output || null };
      }
      if (name === "t3_thread_interrupt") {
        t3.stops += 1;
        for (const run of t3.runs) if (run.status === "running") run.status = "interrupted";
        for (const item of t3.items) if (item.status === "pending") item.status = "cancelled";
        // T3 takes a moment to end them.
        setTimeout(() => t3.kill(), 20);
        return { ok: true };
      }
      if (name === "t3_thread_organize") {
        if (args.action !== "archive") return { ok: true };
        if ([...t3.tasks.values()].some((task) => !task.native)) {
          throw new Error("Thread thread has running delegated tasks. Wait for them or cancel them before archiving.");
        }
        t3.kill();
        t3.archived += 1;
        return { ok: true };
      }
      throw new Error(`unexpected t3 call ${name}`);
    },
    kill() {
      for (const [id, task] of t3.tasks) if (task.kind === "subagent" || task.awaited) t3.killed.push(id);
      t3.tasks.clear();
    },
  };
  return t3;
}

let t3;
beforeEach(() => {
  t3 = fakeT3();
  setT3ClientForTests(t3);
  setT3DelegatePollForTests(10);
  setT3ChatSendEventsForTests(() => []);
  setT3SteerReadForTests(200);
  setT3AwaitedForTests(() => [...t3.tasks.values()].filter((task) => task.awaited));
  setT3AtWorkForTests(() => [...t3.tasks.values()].filter((task) => task.kind === "subagent").map((task) => task.taskId));
});
afterEach(() => {
  setT3ClientForTests(null);
  setT3DelegatePollForTests(null);
  setT3ChatSendEventsForTests(null);
  setT3LostForTests(null);
  setT3AtWorkForTests(null);
  setT3AwaitedForTests(null);
  setT3SteerReadForTests(null);
});

/** The main agent starts these commands, waits for them, and ends its turn. */
function rendersAndReplies(ids, extra) {
  t3.onSend = (run) => {
    for (const id of ids) t3.command(id, extra);
    t3.say(run, "Rendering");
    run.status = "completed";
  };
}

/** The main agent starts these and replies at once. */
function startsAndReplies(ids, text = "Started") {
  t3.onSend = (run) => {
    for (const id of ids) t3.subagent(id);
    t3.say(run, text);
    run.status = "completed";
  };
}

describe("a T3 turn with subagents", () => {
  async function turn(opts) {
    const agent = await createT3LocalAgent({ model: MODEL, cwd: "/tmp" });
    const run = await agent.send("go", opts);
    const said = [];
    const reading = (async () => {
      for await (const event of run.stream()) {
        if (event.type === "assistant") said.push(event.message.content[0].text);
      }
    })();
    const state = { agent, run, said, result: null };
    state.done = Promise.all([run.wait(), reading]).then(([result]) => (state.result = result));
    return state;
  }

  it("goes on after the main reply, and does not kill Claude's own subagent", async () => {
    startsAndReplies(["a"]);
    const state = await turn();
    await until(() => state.run.held());
    await wait(60);
    assert.equal(state.result, null);
    assert.deepEqual([t3.archived, t3.killed], [0, []]);
    assert.deepEqual(state.said, ["Started"]);
    t3.report("a", "It is done");
    await state.done;
    assert.equal(state.result.status, "finished");
    assert.equal(state.result.result, "It is done");
    assert.deepEqual(state.said, ["Started", "It is done"]);
    assert.deepEqual([t3.archived, t3.killed], [1, []]);
  });

  it("waits for the last of several, and shows two reports that land together", async () => {
    startsAndReplies(["a", "b", "c"]);
    const state = await turn();
    await until(() => state.run.held());
    t3.report("a", "A is in");
    await until(() => state.said.includes("A is in"));
    await wait(40);
    assert.equal(state.result, null);
    t3.report("b", "B is in");
    t3.report("c", "C is in");
    await state.done;
    assert.deepEqual(state.said, ["Started", "A is in", "B is in", "C is in"]);
    assert.equal(state.result.result, "C is in");
    assert.deepEqual(t3.killed, []);
  });

  it("waits for a subagent that a finished subagent started", async () => {
    startsAndReplies(["middle"]);
    const state = await turn();
    await until(() => state.run.held());
    t3.subagent("nested");
    t3.report("middle", "The first one is back");
    await until(() => state.said.length === 2);
    await wait(40);
    assert.equal(state.result, null);
    t3.report("nested", "All of it is back");
    await state.done;
    assert.equal(state.result.result, "All of it is back");
    assert.deepEqual(t3.killed, []);
  });

  it("does not miss a report whose run starts just after the subagent is gone", async () => {
    startsAndReplies(["a"]);
    const state = await turn();
    await until(() => state.run.held());
    t3.tasks.clear();
    await wait(8);
    const run = t3.startRun("notification", "finished");
    run.status = "starting";
    await wait(40);
    assert.equal(t3.archived, 0);
    t3.say(run, "Late");
    run.status = "completed";
    await state.done;
    assert.equal(state.result.result, "Late");
  });

  it("ends when a subagent fails or is lost and nothing reports", async () => {
    startsAndReplies(["a"]);
    const state = await turn();
    await until(() => state.run.held());
    t3.tasks.clear();
    await state.done;
    assert.equal(state.result.status, "finished");
    assert.equal(state.result.result, "Started");
    assert.equal(t3.archived, 1);
  });

  it("ends when T3 cuts the main run off", async () => {
    t3.onSend = (run) => (run.status = "interrupted");
    const state = await turn();
    await state.done;
    assert.equal(state.result.status, "error");
    assert.equal(state.result.t3Status, "cancelled");
  });

  it("does not wait for a background shell command", async () => {
    t3.onSend = (run) => {
      t3.subagent("dev-server", "command");
      t3.say(run, "It is up");
      run.status = "completed";
    };
    const state = await turn();
    await state.done;
    assert.equal(state.result.result, "It is up");
  });

  it("waits for a command the agent waits for, and gives the reply after it", async () => {
    rendersAndReplies(["render"]);
    const state = await turn();
    await until(() => state.run.held());
    await wait(60);
    assert.equal(state.result, null);
    assert.equal(state.run.needsPerson(), false);
    assert.deepEqual([t3.archived, t3.killed], [0, []]);
    t3.report("render", "The video is done");
    await state.done;
    assert.equal(state.result.result, "The video is done");
    assert.deepEqual(state.said, ["Rendering", "The video is done"]);
    assert.deepEqual([t3.archived, t3.killed], [1, []]);
  });

  it("waits for the last of several commands, next to a dev server nobody waits for", async () => {
    rendersAndReplies(["one", "two"]);
    const state = await turn();
    t3.subagent("dev-server", "command");
    await until(() => state.run.held());
    t3.report("one", "One is in");
    await until(() => state.said.includes("One is in"));
    await wait(40);
    assert.equal(state.result, null);
    t3.report("two", "Both are in");
    await state.done;
    assert.equal(state.result.result, "Both are in");
    assert.deepEqual([t3.archived, t3.killed], [1, []]);
  });

  it("ends when such a command is killed and nothing reports, or the agent no longer waits for it", async () => {
    rendersAndReplies(["render"]);
    const killed = await turn();
    await until(() => killed.run.held());
    t3.tasks.clear();
    await killed.done;
    assert.equal(killed.result.status, "finished");
    assert.equal(t3.archived, 1);

    rendersAndReplies(["server"]);
    const cleared = await turn();
    await until(() => cleared.run.held());
    // waiting=false
    delete t3.tasks.get("server").awaited;
    await cleared.done;
    assert.equal(cleared.result.status, "finished");
    assert.equal(t3.archived, 2);
  });

  it("says when only the person can end the command, and only then", async () => {
    rendersAndReplies(["sign-in"], { needsUserAction: true });
    const state = await turn();
    await until(() => state.run.held());
    assert.equal(state.run.needsPerson(), true);
    t3.command("render");
    await until(() => !state.run.needsPerson());
    t3.tasks.delete("render");
    await until(() => state.run.needsPerson());
    assert.equal(t3.archived, 0);
    const run = t3.report("sign-in");
    await until(() => !state.run.held());
    assert.equal(state.run.needsPerson(), false);
    t3.say(run, "Signed in");
    run.status = "completed";
    await state.done;
    assert.equal(state.result.result, "Signed in");
  });

  it("stops such a command with the turn", async () => {
    rendersAndReplies(["render"]);
    const state = await turn();
    await until(() => state.run.held());
    await state.run.cancel();
    await state.done;
    assert.equal(state.result.t3Status, "cancelled");
    assert.deepEqual(t3.killed, ["render"]);
  });

  it("keeps a scheduled job's awaited command alive too", async () => {
    rendersAndReplies(["render"]);
    let result = null;
    const job = t3OneShotPrompt("job", { model: MODEL, cwd: "/tmp" }).then((r) => (result = r));
    await wait(60);
    assert.equal(result, null);
    assert.deepEqual([t3.archived, t3.killed], [0, []]);
    t3.report("render", "Job done");
    await job;
    assert.equal(result.result, "Job done");
    assert.equal(t3.archived, 1);
  });

  it("stops the subagents with the main agent, before and after its reply", async () => {
    startsAndReplies(["a", "b"]);
    const late = await turn();
    await until(() => late.run.held());
    await late.run.cancel();
    await late.done;
    assert.equal(late.result.t3Status, "cancelled");
    assert.deepEqual(t3.killed, ["a", "b"]);
    assert.equal(t3.tasks.size, 0);
    t3.onSend = () => t3.subagent("c");
    const early = await turn();
    await early.run.cancel();
    await early.done;
    assert.deepEqual(t3.killed, ["a", "b", "c"]);
  });

  it("lets go for the next message, which waits for the same subagents", async () => {
    startsAndReplies(["a"]);
    const first = await turn();
    assert.equal(first.run.release(), false);
    await until(() => first.run.held());
    assert.equal(first.run.release(), true);
    await first.done;
    assert.equal(first.result.result, "Started");
    assert.deepEqual([t3.archived, t3.killed, t3.stops], [0, [], 0]);
    t3.onSend = (run) => {
      t3.say(run, "Still going");
      run.status = "completed";
    };
    const run = await first.agent.send("how is it going?");
    const ended = run.wait();
    await until(() => run.held());
    t3.report("a", "Now it is done");
    assert.equal((await ended).result, "Now it is done");
    assert.deepEqual([t3.stops, t3.killed], [0, []]);
  });

  it("puts a message behind a report the main agent is reading, and stops nothing", async () => {
    startsAndReplies(["a", "b"]);
    const first = await turn();
    await until(() => first.run.held());
    first.run.release();
    await first.done;
    const reading = t3.report("a");
    t3.onSend = (run) => {
      reading.status = "completed";
      t3.say(run, "Hi");
      run.status = "completed";
      t3.tasks.clear();
    };
    const run = await first.agent.send("hello");
    await run.wait();
    assert.equal(t3.sends.at(-1).mode, "queue");
    assert.deepEqual([t3.stops, t3.killed], [0, []]);
  });

  it("lives through T3 being out of reach, and ends when it stays away", async () => {
    startsAndReplies(["a"]);
    const back = await turn();
    await until(() => back.run.held());
    t3.down = true;
    await wait(40);
    t3.down = false;
    assert.equal(back.result, null);
    t3.report("a", "Back");
    await back.done;
    assert.equal(back.result.result, "Back");

    setT3LostForTests(30);
    startsAndReplies(["b"]);
    const gone = await turn();
    await until(() => gone.run.held());
    t3.down = true;
    await gone.done;
    assert.equal(gone.result.status, "finished");
    assert.equal(gone.result.result, "Started");
  });

  it("attaches after a worker restart, without the lines of earlier turns", async () => {
    startsAndReplies([], "Old reply");
    await (await turn()).done;
    startsAndReplies(["a"]);
    const lost = await turn();
    await until(() => lost.run.held());
    const again = await resumeT3LocalAgent({ agentId: "thread", model: MODEL, cwd: "/tmp" });
    const run = await again.watch();
    const said = [];
    const reading = (async () => {
      for await (const event of run.stream()) if (event.type === "assistant") said.push(event.message.content[0].text);
    })();
    await until(() => run.held());
    t3.report("a", "After the restart");
    const result = await run.wait();
    await reading;
    assert.equal(result.status, "finished");
    assert.equal(result.result, "After the restart");
    assert.deepEqual(said, ["Started", "After the restart"]);
    await lost.done;
  });

  it("keeps a scheduled job's subagent alive too", async () => {
    startsAndReplies(["a"]);
    let result = null;
    const job = t3OneShotPrompt("job", { model: MODEL, cwd: "/tmp" }).then((r) => (result = r));
    await wait(60);
    assert.equal(result, null);
    assert.deepEqual(t3.killed, []);
    t3.report("a", "Job done");
    await job;
    assert.equal(result.result, "Job done");
  });
});

// Not an owner: a finished turn of theirs starts a memory pass on a real model.
const MEMBER = [...JYPE_ACCESS_EMAILS].find((email) => !FULL_ACCESS_EMAILS.has(email));

describe("a chat with subagents", { skip: MEMBER ? false : "needs a second account" }, () => {
  const WHERE = { workspace: "jype", root: ROOT };
  const events = [];
  let off;
  before(async () => {
    off = onHomeNotify((_email, event, data) => {
      if (event === "change" && data.source === "agent") events.push([data.sessionId, data.status]);
    });
  });
  after(() => {
    off?.();
  });
  beforeEach(() => (events.length = 0));

  /** Two earlier messages from the person, so no title is written. */
  function openChat(sid, extra = {}) {
    const session = {
      agent: null,
      email: MEMBER,
      workspace: "jype",
      status: "idle",
      createdAt: UPDATES_CHOSEN_SINCE,
      lastUsedAt: Date.now(),
      messages: ["one", "two"].map((content, i) => ({ role: "user", content, at: `2026-12-20T00:00:0${i}.000Z` })),
      turnQueue: [],
      uploads: [],
      uploadDirRel: join(ROOT, "uploads", sid),
      historyRoot: ROOT,
      ephemeralPinned: true,
      ...extra,
    };
    installAgentSessionForTests(sid, session);
    return session;
  }
  const send = (sid, text, interrupt = false) =>
    messageAgent(sid, MEMBER, text, [], { client: "web", workspace: "jype" }, interrupt);
  const status = async (sid) => (await getAgentState(sid, MEMBER, WHERE)).status;
  const runningIds = async () => (await getRunningAgents(MEMBER, WHERE)).agents.map((row) => row.sessionId);
  const shown = (session) => session.messages.slice(2).map((m) => `${m.role[0]}:${m.content}`);
  const held = (session) => until(() => session.activeRun?.held?.(), "never held");
  const idle = (session) => until(() => session.status === "idle", "never idle");

  it("is running for every client until the last subagent is done", async () => {
    const sid = "sub-basic";
    const session = openChat(sid);
    startsAndReplies(["a"]);
    const before = busySessionCount();
    await send(sid, "go");
    await held(session);
    assert.deepEqual(shown(session), ["u:go", "a:Started"]);
    // A page that loads now, or a stream that comes back, asks for these.
    const { rev } = await getAgentState(sid, MEMBER, { ...WHERE, sync: { rev: "" } });
    const again = await getAgentState(sid, MEMBER, { ...WHERE, sync: { rev: "" } });
    assert.equal(again.status, "running");
    assert.equal(await status(sid), "running");
    assert.deepEqual(await runningIds(), [sid]);
    assert.equal(busySessionCount(), before + 1);
    assert.equal(sessionHasBackgroundWork(session), true);
    assert.equal(listDelegateWatches().some((row) => row.sessionId === sid), true);
    assert.equal(events.some(([, s]) => s === "idle"), false);
    t3.report("a", "All done");
    await idle(session);
    const step = await getAgentState(sid, MEMBER, { ...WHERE, sync: { rev } });
    assert.equal(step.status, "idle");
    assert.deepEqual(step.messages.map((m) => m.content), ["All done"]);
    assert.deepEqual(await runningIds(), []);
    assert.equal(busySessionCount(), before);
    assert.equal(listDelegateWatches().some((row) => row.sessionId === sid), false);
    assert.deepEqual(events.at(-1), [sid, "idle"]);
    discardAgentSessionForTests(sid);
  });

  /** A turn that talks on the way, starts a subagent, and closes with a line. */
  function talksOnTheWay() {
    t3.onSend = (run) => {
      t3.say(run, "Downloads are still running, only my script stopped");
      t3.add(run, "command_execution", "ls");
      t3.say(run, "The first shot is rendering now");
      t3.subagent("a");
      t3.say(run, "Two parts are being made side by side");
      run.status = "completed";
    };
  }

  it("shows the line each run closed with, and nothing it wrote on the way", async () => {
    const sid = "updates-chosen";
    const session = openChat(sid);
    talksOnTheWay();
    await send(sid, "go");
    await held(session);
    await until(() => shown(session).length > 1);
    assert.deepEqual(shown(session), ["u:go", "a:Two parts are being made side by side"]);
    const run = t3.report("a");
    t3.say(run, "Reading the report");
    t3.add(run, "command_execution", "ls");
    t3.say(run, "The film is up");
    run.status = "completed";
    await idle(session);
    assert.deepEqual(shown(session), ["u:go", "a:Two parts are being made side by side", "a:The film is up"]);
    discardAgentSessionForTests(sid);
  });

  it("keeps every line of a thread from before updates were chosen", async () => {
    const sid = "updates-earlier";
    const session = openChat(sid, { createdAt: UPDATES_CHOSEN_SINCE - 1 });
    talksOnTheWay();
    await send(sid, "go");
    await held(session);
    t3.report("a", "The film is up");
    await idle(session);
    assert.deepEqual(shown(session), [
      "u:go",
      "a:Downloads are still running, only my script stopped",
      "a:The first shot is rendering now",
      "a:Two parts are being made side by side",
      "a:The film is up",
    ]);
    discardAgentSessionForTests(sid);
  });

  it("keeps one copy when a turn closes with its last update word for word", async () => {
    const sid = "updates-same-line";
    const session = openChat(sid);
    t3.onSend = (run) => {
      void sendChatMessageToolForTests(sid, session).execute({ text: "The first shot is rendering", to: "chat" });
      t3.say(run, "The first shot is rendering");
      run.status = "completed";
    };
    await send(sid, "go");
    await idle(session);
    assert.deepEqual(shown(session), ["u:go", "a:The first shot is rendering"]);
    discardAgentSessionForTests(sid);
  });

  for (const interrupt of [false, true]) {
    it(`answers a message sent meanwhile${interrupt ? " with interrupt" : ""}, and keeps the subagent`, async () => {
      const sid = `sub-send-${interrupt}`;
      const session = openChat(sid);
      startsAndReplies(["a"]);
      await send(sid, "go");
      await held(session);
      t3.onSend = (run) => {
        t3.say(run, "Hello");
        run.status = "completed";
      };
      events.length = 0;
      await send(sid, "hi", interrupt);
      await until(() => shown(session).includes("a:Hello"));
      await held(session);
      assert.deepEqual(t3.killed, []);
      assert.equal(await status(sid), "running");
      t3.report("a", "All done");
      await idle(session);
      assert.deepEqual(shown(session), ["u:go", "a:Started", "u:hi", "a:Hello", "a:All done"]);
      assert.deepEqual(events.filter(([, s]) => s !== "running"), [[sid, "idle"]]);
      discardAgentSessionForTests(sid);
    });
  }

  it("runs a message that was queued during the main turn as soon as that turn has replied", async () => {
    const sid = "sub-queued";
    const session = openChat(sid);
    let main;
    t3.onSend = (run) => (main = run);
    await send(sid, "go");
    await until(() => main);
    await send(sid, "next");
    assert.equal(session.turnQueue.length, 1);
    t3.subagent("a");
    t3.say(main, "Started");
    t3.onSend = (run) => {
      t3.say(run, "Second");
      run.status = "completed";
    };
    main.status = "completed";
    await until(() => shown(session).includes("a:Second"));
    assert.deepEqual(t3.killed, []);
    t3.report("a", "All done");
    await idle(session);
    assert.deepEqual(shown(session), ["u:go", "a:Started", "u:next", "a:Second", "a:All done"]);
    discardAgentSessionForTests(sid);
  });

  /** The main agent has started these and is still at work. */
  async function working(sid, ids) {
    const session = openChat(sid);
    let main;
    t3.onSend = (run) => {
      main = run;
      for (const id of ids) t3.subagent(id);
    };
    await send(sid, "go");
    await until(() => main && session.activeRun);
    return { session, main };
  }

  for (const how of ["a held send", "a held queued message"]) {
    it(`gives ${how} to an agent at work, which stops one subagent and keeps the other`, async () => {
      const sid = `steer-part-${how.length}`;
      const { session, main } = await working(sid, ["a", "b"]);
      t3.onSteer = (run) => {
        t3.tasks.delete("a");
        t3.say(run, "Stopped a");
        run.status = "completed";
      };
      if (how === "a held send") await send(sid, "stop a", true);
      else {
        await send(sid, "stop a");
        await promoteQueuedTurn(sid, MEMBER, session.turnQueue[0].queueId);
      }
      await held(session);
      assert.equal(t3.stops, 0);
      assert.deepEqual(t3.killed, []);
      assert.deepEqual(t3.sends.map((row) => row.mode), ["auto", "steer"]);
      assert.ok(t3.sends[1].message.includes(STEER_NOTE));
      assert.equal(await status(sid), "running");
      assert.equal(main.status, "completed");
      t3.report("b", "b is done");
      await idle(session);
      assert.deepEqual(shown(session), ["u:go", "u:stop a", "a:Stopped a", "a:b is done"]);
      discardAgentSessionForTests(sid);
    });
  }

  it("ends when the agent stopped every subagent, without an error", async () => {
    const sid = "steer-all";
    const { session } = await working(sid, ["a", "b"]);
    t3.onSteer = (run) => {
      t3.tasks.clear();
      t3.say(run, "Stopped");
      run.status = "completed";
    };
    events.length = 0;
    await send(sid, "stop", true);
    await idle(session);
    assert.deepEqual(shown(session), ["u:go", "u:stop", "a:Stopped"]);
    assert.deepEqual(events.filter(([, s]) => s !== "running"), [[sid, "idle"]]);
    assert.equal(t3.sends.length, 2);
    assert.equal(listDelegateWatches().some((row) => row.sessionId === sid), false);
    discardAgentSessionForTests(sid);
  });

  it("interrupts an agent too busy to read, and says which subagents that ended", async () => {
    const sid = "steer-busy";
    setT3SteerReadForTests(30);
    const { session } = await working(sid, ["a", "b"]);
    t3.onSend = (run) => {
      t3.say(run, "Stopped");
      run.status = "completed";
    };
    await send(sid, "stop", true);
    await idle(session);
    assert.equal(t3.stops, 1);
    assert.deepEqual(t3.killed, ["a", "b"]);
    assert.deepEqual(t3.sends.map((row) => row.mode), ["auto", "steer", "auto"]);
    assert.ok(t3.sends[2].message.startsWith(endedSubagentsNote(["a", "b"])));
    assert.deepEqual(shown(session), ["u:go", "u:stop", "a:Stopped"]);
    discardAgentSessionForTests(sid);
  });

  it("interrupts at once when no subagent is at work", async () => {
    const sid = "steer-none";
    const { session } = await working(sid, []);
    t3.onSend = (run) => {
      t3.say(run, "Stopped");
      run.status = "completed";
    };
    await send(sid, "stop", true);
    await idle(session);
    assert.equal(t3.stops, 1);
    assert.deepEqual(t3.sends.map((row) => row.mode), ["auto", "auto"]);
    assert.ok(t3.sends[1].message.includes(INTERRUPT_NOTE));
    discardAgentSessionForTests(sid);
  });

  it("puts a message that adds to the work in the live run, however long the step takes", async () => {
    const agent = await createT3LocalAgent({ model: MODEL, cwd: "/tmp" });
    let main;
    t3.onSend = (run) => (main = run);
    const first = await agent.send("go");
    await until(() => main);
    assert.equal(await first.stepAside(), false, "a person's message interrupts");
    assert.equal(await first.stepAside({ always: true }), true);
    const next = agent.send("With a pool");
    await until(() => t3.sends.length === 2 || t3.sends.at(-1)?.mode === "steer");
    // Longer than a person's message would wait.
    t3.say(main, "Still in that step");
    await wait(300);
    assert.equal(t3.stops, 0);
    const row = t3.items.findLast((item) => item.type === "user_message");
    row.status = "completed";
    t3.say(main, "With a pool: the Plaza");
    main.status = "completed";
    const run = await next;
    const said = [];
    for await (const event of run.stream()) if (event.type === "assistant") said.push(event.message.content[0].text);
    assert.equal((await run.wait()).result, "With a pool: the Plaza");
    assert.deepEqual(said, ["Still in that step", "With a pool: the Plaza"]);
    assert.equal(t3.stops, 0);
  });

  it("sends such a message again when the run ends before it is read, and lets go when the turn is stopped", async () => {
    for (const how of ["ends", "stopped"]) {
      const agent = await createT3LocalAgent({ model: MODEL, cwd: "/tmp" });
      let main;
      let stopped = false;
      t3.sends.length = 0;
      t3.onSend = (run) => (main = run);
      const first = await agent.send("go");
      await until(() => main);
      await first.stepAside({ always: true });
      const next = agent.send("With a pool", { stopped: () => stopped });
      await until(() => t3.sends.at(-1)?.mode === "steer");
      await wait(20);
      if (how === "ends") main.status = "completed";
      else stopped = true;
      t3.onSend = (run) => {
        t3.say(run, "The Plaza");
        run.status = "completed";
      };
      const run = await next;
      if (how === "stopped") {
        await run.cancel();
        assert.equal(t3.sends.at(-1).mode, "steer");
      } else {
        assert.equal((await run.wait()).result, "The Plaza");
        assert.equal(t3.sends.at(-1).message.includes("With a pool"), true);
        assert.equal(t3.sends.at(-1).mode, "auto");
      }
    }
  });

  it("cuts off no step and sends nothing twice when T3 is away for a moment", async () => {
    for (const when of ["before it steps aside", "at the start of the send", "while it waits to be read"]) {
      const agent = await createT3LocalAgent({ model: MODEL, cwd: "/tmp" });
      let main;
      t3.sends.length = 0;
      t3.stops = 0;
      t3.onSend = (run) => (main = run);
      const first = await agent.send("go", { keepWaiting: true });
      await until(() => main);
      const away = async () => {
        t3.down = true;
        setTimeout(() => (t3.down = false), 40);
      };
      if (when === "before it steps aside") away();
      assert.equal(await first.stepAside({ always: true }), true, when);
      if (when === "at the start of the send") away();
      const next = agent.send("With a pool", { keepWaiting: true });
      await until(() => t3.sends.at(-1)?.mode === "steer");
      if (when === "while it waits to be read") {
        await wait(15);
        away();
      }
      await wait(120);
      assert.equal(t3.stops, 0, when);
      t3.items.findLast((item) => item.type === "user_message").status = "completed";
      t3.say(main, "With a pool: the Plaza");
      main.status = "completed";
      assert.equal((await (await next).wait()).result, "With a pool: the Plaza");
      assert.equal(t3.stops, 0, when);
      assert.deepEqual(t3.sends.map((row) => row.mode), ["auto", "steer"], when);
    }
  });

  it("interrupts for it once T3 has been away for a while", async () => {
    setT3LostForTests(30);
    try {
      const agent = await createT3LocalAgent({ model: MODEL, cwd: "/tmp" });
      t3.onSend = () => {};
      const first = await agent.send("go");
      assert.equal(await first.stepAside({ always: true }), true);
      const { call } = t3;
      let steered = false;
      t3.call = async (name, args) => {
        if (args?.mode === "steer") steered = true;
        if (steered && name === "t3_thread_read" && !t3.stops) throw new Error("fetch failed");
        return call(name, args);
      };
      t3.onSend = (run) => {
        t3.say(run, "The Plaza");
        run.status = "completed";
      };
      assert.equal((await (await agent.send("With a pool")).wait()).result, "The Plaza");
      assert.equal(t3.stops, 1);
    } finally {
      setT3LostForTests(null);
    }
  });

  it("gives a person's message the whole wait when the run ends before it is read, as it always did", async () => {
    setT3SteerReadForTests(3000);
    const sid = "steer-ends";
    const { session, main } = await working(sid, ["a"]);
    const sending = send(sid, "and this", true);
    await until(() => t3.sends.at(-1)?.mode === "steer");
    await wait(20);
    main.status = "completed";
    // Longer than the four looks after which it once gave up.
    await wait(1700);
    assert.equal(t3.stops, 0, "its helpers were stopped too soon");
    assert.equal(t3.tasks.has("a"), true);
    const row = t3.items.findLast((item) => item.type === "user_message");
    row.status = "completed";
    await sending;
    t3.tasks.clear();
    await until(() => session.status !== "running", "never idle").catch(() => {});
    discardAgentSessionForTests(sid);
  });

  it("does not start again when a stopped delegate reports", async () => {
    const sid = "steer-late";
    const session = openChat(sid);
    startsAndReplies(["a"]);
    await send(sid, "go");
    await held(session);
    t3.tasks.clear();
    const run = t3.startRun("user_message", "Delegated task [canceled] child thread thread-a");
    run.status = "completed";
    await idle(session);
    assert.equal(t3.sends.length, 1);
    discardAgentSessionForTests(sid);
  });

  it("stops the subagents and ends for every client", async () => {
    const sid = "sub-stop";
    const session = openChat(sid);
    startsAndReplies(["a", "b"]);
    await send(sid, "go");
    await held(session);
    await stopAgent(sid, MEMBER, WHERE);
    assert.deepEqual(t3.killed, ["a", "b"]);
    assert.deepEqual(events.at(-1), [sid, "stopped"]);
    assert.deepEqual(await runningIds(), []);
    assert.equal(listDelegateWatches().some((row) => row.sessionId === sid), false);
  });

  it("shows running again after a worker restart, then ends", async () => {
    const sid = "sub-restart";
    const first = openChat(sid);
    startsAndReplies(["a"]);
    await send(sid, "go");
    await held(first);
    // The worker is gone. The subagent is not, because it runs in T3.
    discardAgentSessionForTests(sid);
    const session = openChat(sid, { messages: first.messages, cursorAgentId: "thread" });
    assert.equal(await startDelegatedWatch(sid, MEMBER), true);
    assert.equal(await status(sid), "running");
    await held(session);
    t3.report("a", "All done");
    await idle(session);
    assert.deepEqual(shown(session), ["u:go", "a:Started", "a:All done"]);
    discardAgentSessionForTests(sid);
  });

  it("is running until a command the agent waits for is done, also after a worker restart", async () => {
    const sid = "wait-restart";
    const first = openChat(sid);
    rendersAndReplies(["render"]);
    await send(sid, "go");
    await held(first);
    assert.equal(await status(sid), "running");
    assert.equal(listDelegateWatches().some((row) => row.sessionId === sid), true);
    discardAgentSessionForTests(sid);
    const session = openChat(sid, { messages: first.messages, cursorAgentId: "thread" });
    assert.equal(await startDelegatedWatch(sid, MEMBER), true);
    await held(session);
    const state = await getAgentState(sid, MEMBER, WHERE);
    assert.deepEqual([state.status, state.main.status, state.subagents], ["running", "running", []]);
    t3.report("render", "The video is done");
    await idle(session);
    assert.equal(await status(sid), "idle");
    assert.deepEqual(await runningIds(), []);
    assert.deepEqual(shown(session), ["u:go", "a:Rendering", "a:The video is done"]);
    assert.equal(listDelegateWatches().some((row) => row.sessionId === sid), false);
    discardAgentSessionForTests(sid);
  });

  it("answers a message while a command runs, and the command goes on", async () => {
    const sid = "wait-message";
    const session = openChat(sid);
    rendersAndReplies(["render"]);
    await send(sid, "go");
    await held(session);
    t3.onSend = (run) => {
      t3.say(run, "Half way");
      run.status = "completed";
    };
    await send(sid, "how far?", true);
    await until(() => shown(session).includes("a:Half way"));
    await held(session);
    assert.deepEqual([t3.stops, t3.killed, t3.archived], [0, [], 0]);
    t3.report("render", "The video is done");
    await idle(session);
    assert.equal(shown(session).at(-1), "a:The video is done");
    discardAgentSessionForTests(sid);
  });

  it("puts an interrupting message in the live run when a command would die with it", async () => {
    const sid = "wait-steer";
    const session = openChat(sid);
    t3.onSend = () => t3.command("render");
    await send(sid, "go");
    await until(() => t3.tasks.size && session.activeRun);
    t3.onSteer = (run, text) => {
      t3.say(run, "Read it");
      run.status = "completed";
    };
    await send(sid, "one more thing", true);
    await held(session);
    assert.deepEqual([t3.stops, t3.killed], [0, []]);
    t3.report("render", "The video is done");
    await idle(session);
    discardAgentSessionForTests(sid);
  });

  it("stops a command the agent waits for, and ends for every client", async () => {
    const sid = "wait-stop";
    const session = openChat(sid);
    rendersAndReplies(["render"]);
    await send(sid, "go");
    await held(session);
    await stopAgent(sid, MEMBER, WHERE);
    assert.deepEqual(t3.killed, ["render"]);
    assert.deepEqual(events.at(-1), [sid, "stopped"]);
    assert.deepEqual(await runningIds(), []);
  });

  it("does not show working while only the person can end the command", async () => {
    const sid = "wait-person";
    const session = openChat(sid);
    rendersAndReplies(["sign-in"], { needsUserAction: true });
    await send(sid, "go");
    await held(session);
    const state = await getAgentState(sid, MEMBER, WHERE);
    assert.deepEqual([state.status, state.workingLabel, state.main.status], ["idle", null, "idle"]);
    assert.deepEqual(await runningIds(), []);
    assert.deepEqual(events.at(-1), [sid, "idle"]);
    assert.deepEqual([t3.archived, t3.killed], [0, []]);
    const run = t3.report("sign-in");
    await until(() => !session.activeRun.held());
    assert.equal(await status(sid), "running");
    assert.deepEqual(events.at(-1), [sid, "running"]);
    t3.say(run, "Signed in");
    run.status = "completed";
    await idle(session);
    assert.equal(shown(session).at(-1), "a:Signed in");
    assert.equal(t3.archived, 1);
    discardAgentSessionForTests(sid);
  });

  it("keeps a router running while a thread it started is, nested ones too", async () => {
    const top = openChat("nested-top", { role: "router", threadSessionIds: ["nested-mid"] });
    openChat("nested-mid", { routerSessionId: "nested-top", threadSessionIds: ["nested-leaf"] });
    const leaf = openChat("nested-leaf", { routerSessionId: "nested-mid" });
    for (const sid of ["nested-top", "nested-mid"]) await persistSessionHistoryForTests(sid);
    startsAndReplies(["a"]);
    await send("nested-leaf", "go");
    await held(leaf);
    assert.equal(top.status, "idle");
    for (const sid of ["nested-top", "nested-mid", "nested-leaf"]) assert.equal(await status(sid), "running");
    const { status: synced } = await getAgentState("nested-top", MEMBER, { ...WHERE, sync: { rev: "" } });
    assert.equal(synced, "running");
    assert.equal(events.some(([sid, s]) => sid === "nested-top" && s === "running"), true);
    // The router on top is in no chat list, so it is not named here either.
    assert.deepEqual((await runningIds()).sort(), ["nested-leaf", "nested-mid"]);
    events.length = 0;
    t3.report("a", "All done");
    await idle(leaf);
    for (const sid of ["nested-top", "nested-mid", "nested-leaf"]) assert.equal(await status(sid), "idle");
    assert.deepEqual(events.filter(([sid]) => sid === "nested-top"), [["nested-top", "idle"]]);

    startsAndReplies(["b"]);
    await send("nested-leaf", "again");
    await held(leaf);
    await stopAgent("nested-top", MEMBER, WHERE);
    assert.deepEqual(t3.killed, ["b"]);
    assert.deepEqual(await runningIds(), []);
    for (const sid of ["nested-top", "nested-mid", "nested-leaf"]) discardAgentSessionForTests(sid);
  });
});
