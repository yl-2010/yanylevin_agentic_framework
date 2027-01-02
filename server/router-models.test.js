/**
 * A router hands a mention only to a thread on the model the mention asked
 * for. A thread can still write to one on another model.
 */
import "./fake-senders.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";

// Before any import: everything this file saves stays in a folder of its own.
const ROOT = await mkdtemp(join(tmpdir(), "router-models-"));
process.env.AGENT_MENTIONS_DIR = join(ROOT, "mentions");
process.env.CHANNEL_SEND_LOG_PATH = join(ROOT, "sends.jsonl");
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");
process.env.SUBAGENT_TASKS_FILE = join(ROOT, "tasks.json");

const { MAIL_WAITS } = await import("./agent-mail.js");
const { routerKey, writeRouter } = await import("./agent-routers.js");
const { setLocalAgentFactoryForTests } = await import("./agent-turns.js");
const { choiceFromSpec } = await import("./chat-models.js");
const { senderRecord } = await import("./message-sender.js");
const { promptSender } = await import("./subagent-rules.js");
const { setT3OneShotForTests } = await import("./t3-runtime.js");
const {
  discardAgentSessionForTests, installAgentSessionForTests, messageAgent, startAgentFromIMessageMention, startAgentFromInstagramMention,
  startAgentFromTeamsMention, startAgentFromTikTokMention,
} = await import("./personal-agent.js");

const YAN = "you@example.com";
const MODEL = { "agent": "haiku", "agent+": "sonnet", "agent!": "opus", "agent$": "fable" };
const STARTERS = {
  teams: startAgentFromTeamsMention,
  imessage: startAgentFromIMessageMention,
  tiktok: startAgentFromTikTokMention,
  instagram: startAgentFromInstagramMention,
};
const alex = { displayName: "Alex", slug: "", account: "alex-example", audience: { kind: "dm" } };
const sentBy = (caller) => promptSender({ email: YAN, channel: true, guestCaller: caller });

/** @type {{ sid: string, role: string, model: string, text: string, tools: any }[]} */
let sent = [];
/** What the router does with its tools. @type {(tools: any) => Promise<any>} */
let route;
let answer = "";
let chats = new Set();
let n = 0;

function agent(sid = "") {
  return {
    agentId: `fake-${++n}`,
    async send(payload, opts) {
      const tools = opts.local.customTools;
      sent.push({ sid, role: opts.role, model: choiceFromSpec(opts.model)?.model, text: payload.text || payload, tools });
      if (opts.role === "router") answer = String(await route(tools));
      // Ends without what follows a reply.
      return { cancel: async () => {}, async *stream() {}, wait: async () => { throw Object.assign(new Error("agent runtime unavailable"), { isRetryable: false }); } };
    },
    close() {},
    async [Symbol.asyncDispose]() {},
  };
}
function chat(id, extra) {
  const session = {
    agent: agent(id), email: YAN, workspace: "", status: "idle", createdAt: Date.now(), lastUsedAt: Date.now(), messages: [], turnQueue: [],
    uploads: [], uploadDirRel: join(ROOT, "uploads", id), historyRoot: ROOT, ephemeralPinned: true, threadSessionIds: [], ...extra,
  };
  installAgentSessionForTests(id, session);
  chats.add(id);
  return session;
}
const originOf = () => ({ chat: "Robotics", chatId: "chat-1", to: "chat-1", threadPreview: "- what is the answer to 4" });
const originField = (platform) => ({ [`${platform}Origin`]: originOf() });

/** The saved router of one command in the chat, and its threads. */
async function routerOf(command, { platform = "teams", threads = [], ...extra } = {}) {
  const id = `router-${command.replace(/\W/, (c) => c.charCodeAt(0))}`;
  const key = routerKey(platform, "chat-1", command);
  const session = chat(id, { role: "router", modelLock: command, routerKey: key, threadSessionIds: threads, ...originField(platform), ...extra });
  await writeRouter(key, { sessionId: id, workspace: "", email: YAN, platform, origin: originOf() });
  return { id, session };
}
/** A thread that worked a minute ago, or still does. */
function threadOf(id, command, router, { platform = "teams", starter = null, running = false, ...extra } = {}) {
  const from = sentBy(starter);
  const session = chat(id, {
    role: "thread", modelLock: command, routerSessionId: router, listTitle: `Teams: ${id} work`, startedBy: from, promptSender: from, ...originField(platform),
    messages: [{ role: "user", content: "what is the answer to 4", at: new Date(Date.now() - 60_000).toISOString(), from: senderRecord(from, { via: platform }) }],
    ...extra,
  });
  if (running) {
    session.status = "running";
    session.channelReplyOwed = platform;
    session.stopped = 0;
    session.activeRun = { cancel: async () => { session.stopped += 1; session.activeRun = null; } };
  }
  return session;
}
const until = async (check, what) => {
  for (let i = 0; i < 300; i++) {
    const found = check();
    if (found) return found;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error(`never happened: ${what}`);
};
const toThreads = () => sent.filter((row) => row.role === "thread");
/** A mention as the poller of that app hands it over. Returns the turn of the thread that got it. */
async function mention(text, { platform = "teams", caller = null } = {}) {
  sent = [];
  await STARTERS[platform]({ ...originOf(), text, fromMe: !caller, guestCaller: caller });
  const got = await until(() => toThreads()[0], "a thread with the mention");
  // Time for a second one, if the code would send it twice.
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(toThreads().length, 1, "handed over once");
  assert.ok(got.text.includes(text), "the message itself");
  return got;
}
const handTo = (sessionId) => async (tools) => tools.message_agent.execute({ sessionId });
const routerText = () => sent.find((row) => row.role === "router").text;

before(() => {
  setLocalAgentFactoryForTests(async () => agent());
  setT3OneShotForTests(async () => ({ status: "finished", result: "Example title" }));
  mock.method(globalThis, "fetch", async () => {
    throw new Error("no network in this test");
  });
  for (const name of ["error", "warn", "log"]) mock.method(console, name, () => {});
});
after(async () => {
  setLocalAgentFactoryForTests(null);
  setT3OneShotForTests(null);
  mock.restoreAll();
  await rm(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
beforeEach(() => {
  route = async (tools) => tools.start_thread.execute({});
});
afterEach(async () => {
  for (const id of chats) discardAgentSessionForTests(id);
  chats = new Set();
  await rm(process.env.AGENT_MENTIONS_DIR, { recursive: true, force: true });
});

for (const platform of Object.keys(STARTERS)) {
  describe(`a mention on ${platform}`, () => {
    for (const command of Object.keys(MODEL)) {
      it(`@${command} goes to a ${MODEL[command]} thread and no other`, async () => {
        const own = await routerOf(command, { platform, threads: ["same-thread"] });
        threadOf("same-thread", command, own.id, { platform });
        for (const other of Object.keys(MODEL).filter((one) => one !== command)) {
          const { id } = await routerOf(other, { platform, threads: [`on-${MODEL[other]}-thread`] });
          threadOf(`on-${MODEL[other]}-thread`, other, id, { platform });
        }

        route = handTo("same-thread");
        assert.deepEqual([(await mention(`@${command} and 5`, { platform })).sid, answer], ["same-thread", "forwarded"]);
        assert.equal(sent.find((row) => row.sid === "same-thread").model, MODEL[command]);
        // The router sees none of the others, by any list or tool.
        assert.match(routerText(), /- same-thread: /);
        assert.doesNotMatch(routerText(), /- on-/);
        assert.deepEqual(Object.keys(sent[0].tools).sort(), ["message_agent", "start_thread"]);

        // It names one anyway. The message gets a new thread on its own model.
        for (const other of Object.keys(MODEL).filter((one) => one !== command)) {
          route = handTo(`on-${MODEL[other]}-thread`);
          const got = await mention(`@${command} try this again`, { platform });
          assert.equal(got.model, MODEL[command], other);
          assert.equal(own.session.threadSessionIds.at(-1), answer, other);
          chats.add(answer);
          assert.match(got.text, new RegExp(`- on-${MODEL[other]}-thread: [^\\n]*in this chat\\)\\. Saved in [^\\n]*on-${MODEL[other]}-thread\\.md`));
        }
      });
    }
  });
}

describe("which model a mention and a thread are on", () => {
  it("takes the model from the command, so a name in the text changes nothing", async () => {
    await routerOf("agent");
    assert.equal((await mention("@agent use Opus, not Haiku, like @agents do")).model, "haiku");
  });

  it("makes @agentg the same as @agent+ once it is on", async () => {
    await routerOf("agent+", { threads: ["plus-thread"] });
    threadOf("plus-thread", "agent+", "router-agent43");
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-02-01T12:00:00-08:00") });
    try {
      assert.equal((await mention("@agentg hi")).model, "sonnet");
    } finally {
      mock.timers.reset();
    }
  });

  const cases = [
    ["no saved model", { modelLock: "" }],
    ["a model id nobody knows", { modelLock: "gone:high" }],
    ["an old lock that means another model", { modelLock: "composer" }],
    ["another model picked in it later", { modelChoices: { [YAN]: { model: "opus", effort: "high" } } }],
  ];
  for (const [what, extra] of cases) {
    it(`starts a new thread when its own thread has ${what}`, async () => {
      const { id, session } = await routerOf("agent", { threads: ["odd-thread"] });
      threadOf("odd-thread", "agent", id, extra);
      route = handTo("odd-thread");
      const got = await mention("@agent again");
      assert.doesNotMatch(routerText(), /- odd-thread: /);
      assert.equal(got.model, "haiku");
      assert.deepEqual(session.threadSessionIds, ["odd-thread", answer]);
      chats.add(answer);
    });
  }

  for (const [command, lock] of [["agent", "haiku:low"], ["agent+", "sonnet"], ["agent!", "grok"], ["agent!", "opus:medium"]]) {
    it(`knows ${lock} as the model of @${command}`, async () => {
      const { id } = await routerOf(command, { threads: ["alias-thread"] });
      threadOf("alias-thread", lock, id);
      route = handTo("alias-thread");
      assert.equal((await mention(`@${command} again`)).sid, "alias-thread");
    });
  }

  it("runs an app message on its pick, in a new thread that stays on that pick", async () => {
    const { id, session } = await routerOf("agent", { threads: ["small-thread"] });
    threadOf("small-thread", "agent", id);
    route = handTo("small-thread");
    sent = [];
    await messageAgent(id, YAN, "shorter please", [], { client: "ios" }, false, { app: true, modelChoice: { model: "opus", effort: "medium" } });
    assert.equal((await until(() => toThreads()[0], "a thread")).model, "opus");
    assert.deepEqual(session.threadSessionIds, ["small-thread", answer]);
    chats.add(answer);
    // The next plain mention does not join it.
    route = handTo(answer);
    assert.equal((await mention("@agent and now")).model, "haiku");
    chats.add(answer);
  });
});

describe("the ways around the router's own pick", () => {
  it("a router that ends without a route starts a thread on the model of the mention", async () => {
    await routerOf("agent", { threads: ["small-thread"] });
    threadOf("small-thread", "agent", "router-agent");
    await routerOf("agent!");
    route = async () => "";
    const got = await mention("@agent! try this again");
    assert.equal(got.model, "opus");
    assert.match(got.text, /- small-thread: [^\n]*in this chat/);
  });

  it("a thread id that does not exist, and a second call, still leave one message in one thread", async () => {
    await routerOf("agent!", { threads: ["big-thread"] });
    threadOf("big-thread", "agent!", "router-agent33");
    route = async (tools) => {
      const first = await tools.message_agent.execute({ sessionId: "nobody-here" });
      await tools.start_thread.execute({});
      return [first, await tools.message_agent.execute({ sessionId: "big-thread" })].join(" / ");
    };
    assert.equal((await mention("@agent! hi")).model, "opus");
    assert.equal(answer, "target session not found / already routed");
  });

  it("a mention that interrupts its router leaves the first one on its model too", async () => {
    const { session } = await routerOf("agent!");
    await routerOf("agent", { threads: ["small-thread"] });
    threadOf("small-thread", "agent", "router-agent");
    sent = [];
    session.status = "running";
    Object.assign(session, { pendingMention: "@agent! one", pendingForward: "@agent! one", mentionRouted: false, activeRun: { cancel: async () => {} } });
    await STARTERS.teams({ ...originOf(), text: "@agent! two", fromMe: true });
    await until(() => toThreads().length === 2, "both mentions");
    assert.deepEqual(toThreads().map((row) => row.model), ["opus", "opus"]);
    assert.deepEqual(toThreads().map((row) => /@agent! (\w+)$/.exec(row.text)?.[1]).sort(), ["one", "two"]);
  });

  it("a busy thread of the same model is stopped for the message, and one of another model is not", async () => {
    await routerOf("agent!", { threads: ["big-thread"] });
    const big = threadOf("big-thread", "agent!", "router-agent33", { running: true });
    await routerOf("agent", { threads: ["small-thread"] });
    const small = threadOf("small-thread", "agent", "router-agent", { running: true });
    route = handTo("big-thread");
    assert.equal((await mention("@agent! only the first")).sid, "big-thread");
    assert.deepEqual([big.stopped, small.stopped], [1, 0]);
  });

  it("work from another chat moves here only on the same model", async () => {
    const elsewhere = { teamsOrigin: { chat: "Chess", chatId: "chat-2", to: "chat-2" } };
    await routerOf("agent!");
    threadOf("big-thread", "agent!", "far-router", elsewhere);
    threadOf("small-thread", "agent", "far-router", elsewhere);
    route = handTo("small-thread");
    const got = await mention("@agent! send it here");
    chats.add(answer);
    assert.match(routerText(), /- big-thread: [^\n]*from the Teams chat "Chess"/);
    assert.doesNotMatch(routerText(), /- small-thread: /);
    assert.equal(got.model, "opus");
    assert.match(got.text, /- small-thread: [^\n]*from the Teams chat "Chess"/);
    route = handTo("big-thread");
    assert.equal((await mention("@agent! send it here")).sid, "big-thread");
  });
});

describe("a thread and one on another model", () => {
  /** A Haiku thread gets the mention while an Opus one works. */
  async function steer({ caller = null, starter = caller, text = "@agent stop it", to = "" } = {}) {
    const small = to ? ["small-thread"] : [];
    await routerOf("agent", { threads: small });
    if (to) threadOf("small-thread", "agent", "router-agent", { starter: caller });
    await routerOf("agent!", { threads: ["big-thread"] });
    const big = threadOf("big-thread", "agent!", "router-agent33", { starter, running: true });
    if (to) route = handTo(to);
    const got = await mention(text, { caller });
    if (!to) chats.add(answer);
    assert.equal(got.model, "haiku");
    assert.equal(big.stopped, 0, "the router leaves it alone");
    return { got, big };
  }

  for (const to of ["", "small-thread"]) {
    it(`sees the running one and can stop it, from ${to ? "a thread that was there" : "a new thread"}`, async () => {
      const { got, big } = await steer({ to });
      assert.match(got.text, /- big-thread: [^\n]*\(running, in this chat\)[^]*message_agent, its id, and now true/);
      sent = [];
      assert.equal(await got.tools.message_agent.execute({ sessionId: "big-thread", text: "Stop. Yan does not need it.", now: true }), "mailed");
      const turn = await until(() => sent.find((row) => row.sid === "big-thread"), "the mail");
      assert.equal(big.stopped, 1);
      assert.equal(turn.model, "opus");
      assert.match(turn.text, /Stop\. Yan does not need it\./);
      // The reply it still owed the chat is this turn's now.
      assert.match(turn.text, /final reply still goes to that Teams chat unless this message says not to/);
      assert.equal(big.channelReplyOwed, "teams");
      assert.match(turn.text, /school-teams\.js send --chat "chat-1" --reply/);
    });
  }

  it("still sends plain mail, which waits", async () => {
    const { got, big } = await steer();
    assert.equal(await got.tools.message_agent.execute({ sessionId: "big-thread", text: "what did you find?" }), MAIL_WAITS);
    assert.deepEqual([big.stopped, big.turnQueue.length], [0, 1]);
  });

  it("does not stop someone else's work, or work on a command that has a cap for them", async () => {
    for (const [caller, starter] of [[alex, null], [alex, alex], [null, alex]]) {
      const { got, big } = await steer({ caller, starter });
      assert.equal(await got.tools.message_agent.execute({ sessionId: "big-thread", text: "stop", now: true }), MAIL_WAITS);
      assert.equal(big.stopped, 0);
      for (const id of chats) discardAgentSessionForTests(id);
    }
  });
});
