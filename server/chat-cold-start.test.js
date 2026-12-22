import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setLocalSdkFactoryForTests } from "./cursor-sdk-auth.js";
import { chatHistoryDirRel, persistChatHistory } from "./home-chat-history.js";
import { onHomeNotify } from "./home-events.js";
import { FULL_ACCESS_EMAILS, JYPE_ACCESS_EMAILS } from "./identity.js";
import {
  discardAgentSessionForTests,
  getActiveAgent,
  getAgentState,
  installAgentSessionForTests,
  messageAgent,
  promoteQueuedTurn,
  resumeAgent,
  stampMessage,
  stopAgent,
  warmAgent,
} from "./personal-agent.js";

const [OWNER, OTHER] = [...FULL_ACCESS_EMAILS];
const MEMBER = [...JYPE_ACCESS_EMAILS].find((email) => !FULL_ACCESS_EMAILS.has(email));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20_000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(10);
  }
}

/** Agents whose start and turns wait until the test lets them go. */
function fakeAgents() {
  const state = { made: 0, sends: [], disposed: 0, resumed: [], open: [] };
  setLocalSdkFactoryForTests(async (opts) => {
    if (opts.agentId) state.resumed.push(opts.agentId);
    state.made += 1;
    const n = state.made;
    if (state.hold) await new Promise((r) => state.open.push(r));
    return {
      agentId: `fake-agent-${n}`,
      async send(payload) {
        state.sends.push(typeof payload === "string" ? payload : payload.text);
        let finish;
        const done = new Promise((r) => (finish = r));
        return { cancel: async () => finish({ status: "cancelled" }), wait: () => done };
      },
      close() {
        state.disposed += 1;
      },
      async [Symbol.asyncDispose]() {
        state.disposed += 1;
      },
    };
  });
  return state;
}

let root;
let keyBefore;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-cold-"));
  keyBefore = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY ||= "test-key";
});
after(async () => {
  setLocalSdkFactoryForTests(null);
  if (keyBefore == null) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = keyBefore;
  await rm(root, { recursive: true, force: true });
});

let made = 0;
async function savedChat() {
  const sid = `cold-start-${process.pid}-${(made += 1)}`;
  await persistChatHistory({
    root,
    email: OWNER,
    sessionId: sid,
    title: "Saved chat",
    cursorAgent: "",
    messages: [
      { role: "user", content: "first question", at: "2026-12-01T10:00:00.000Z" },
      { role: "assistant", content: "first answer", at: "2026-12-01T10:00:05.000Z" },
    ],
  });
  return sid;
}

describe("opening a cold chat", () => {
  it("returns the messages without starting an agent", async () => {
    const agents = fakeAgents();
    const sid = await savedChat();
    const old = await resumeAgent(sid, OWNER, { root });
    assert.equal(agents.made, 0);
    assert.deepEqual(Object.keys(old), ["ok", "sessionId", "status", "messages", "queueLength"]);
    assert.deepEqual(old.messages.map((m) => m.content), ["first question", "first answer"]);
    await stopAgent(sid, OWNER);
  });

  it("runs a message sent during the open once, on one agent", async () => {
    const agents = fakeAgents();
    agents.hold = true;
    const sid = await savedChat();
    const [a, b] = await Promise.all([
      resumeAgent(sid, OWNER, { root, sync: { rev: "" } }),
      resumeAgent(sid, OWNER, { root, sync: { rev: "" } }),
    ]);
    assert.equal(a.rev, b.rev);
    const sent = await messageAgent(sid, OWNER, "second question", null, null, false, {
      sync: { rev: a.rev },
      clientId: "client-send-1",
    });
    assert.equal(sent.status, "running");
    assert.equal(sent.keep, 2);
    assert.deepEqual(sent.messages.map((m) => m.content), ["second question"]);
    await until(() => agents.open.length === 1);
    // The same tap again, a second message, and another open, all while the agent starts.
    const again = await messageAgent(sid, OWNER, "second question", null, null, false, {
      sync: { rev: a.rev },
      clientId: "client-send-1",
    });
    assert.equal(again.duplicate, true);
    const queued = await messageAgent(sid, OWNER, "third question", null, null, false, {});
    assert.equal(queued.queued, true);
    await resumeAgent(sid, OWNER, { root });
    agents.open.shift()();
    await until(() => agents.sends.length === 1);
    await wait(50);
    assert.equal(agents.made, 1);
    assert.equal(agents.sends.length, 1);
    const state = await getAgentState(sid, OWNER);
    assert.deepEqual(state.messages.map((m) => m.content), [
      "first question",
      "first answer",
      "second question",
      "third question",
    ]);
    // An opened chat has always replayed its thread to a new agent.
    assert.match(agents.sends[0], /first answer/);
    await stopAgent(sid, OWNER);
    await wait(20);
  });

  it("does not run a turn that was stopped while its agent started", async () => {
    const agents = fakeAgents();
    agents.hold = true;
    const sid = await savedChat();
    await resumeAgent(sid, OWNER, { root });
    await messageAgent(sid, OWNER, "never mind", null, null, false, {});
    await until(() => agents.open.length === 1);
    await stopAgent(sid, OWNER);
    agents.open.shift()();
    await until(() => agents.disposed > 0);
    await wait(30);
    assert.equal(agents.sends.length, 0);
    const text = await readFile(join(root, chatHistoryDirRel(OWNER), `${sid}.md`), "utf8");
    assert.match(text, /never mind/);
  });

  it("lets a send that failed be tried again with the same id", async () => {
    const id = "missing-chat-000";
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        messageAgent(id, OWNER, "hello", null, null, false, { clientId: "client-send-2" }),
        (err) => err.status === 404
      );
    }
  });
});

describe("starting an agent while someone types", () => {
  it("starts one, once, and the first message takes it", async () => {
    const agents = fakeAgents();
    agents.hold = true;
    const sid = await savedChat();
    const opened = await resumeAgent(sid, OWNER, { root, sync: { rev: "" } });
    assert.equal(opened.cold, true);
    assert.equal(agents.made, 0);
    assert.deepEqual(await warmAgent(sid, OWNER), { ok: true, warming: true });
    assert.deepEqual(await warmAgent(sid, OWNER), { ok: true, warming: true });
    await until(() => agents.open.length === 1);
    const same = await getAgentState(sid, OWNER, { root, sync: { rev: opened.rev } });
    assert.equal(same.unchanged, true);
    await messageAgent(sid, OWNER, "second question", null, null, false, {});
    agents.open.shift()();
    await until(() => agents.sends.length === 1);
    assert.equal(agents.made, 1);
    assert.match(agents.sends[0], /first answer/);
    const again = await resumeAgent(sid, OWNER, { root, sync: { rev: "" } });
    assert.equal(again.cold, undefined);
    assert.deepEqual(await warmAgent(sid, OWNER), { ok: true, warming: false });
    assert.equal(agents.made, 1);
    await stopAgent(sid, OWNER);
  });

  it("falls back to a start with the message when the early one failed", async () => {
    let tries = 0;
    const sends = [];
    setLocalSdkFactoryForTests(async () => {
      tries += 1;
      if (tries === 1) throw new Error("no agent yet");
      return {
        agentId: "fake-agent-late",
        async send(payload) {
          sends.push(payload);
          return { cancel: async () => {}, wait: async () => ({ status: "finished", result: "done" }) };
        },
        close() {},
        async [Symbol.asyncDispose]() {},
      };
    });
    const sid = await savedChat();
    await resumeAgent(sid, OWNER, { root });
    await warmAgent(sid, OWNER);
    await messageAgent(sid, OWNER, "still there?", null, null, false, {});
    await until(() => sends.length === 1);
    await stopAgent(sid, OWNER);
  });

  it("refuses someone else's chat, and does nothing for one that is not open", async () => {
    const agents = fakeAgents();
    const sid = await savedChat();
    assert.deepEqual(await warmAgent(sid, OWNER), { ok: true, warming: false });
    await resumeAgent(sid, OWNER, { root });
    await assert.rejects(warmAgent(sid, "stranger@example.com"), (err) => err.status === 403);
    assert.equal(agents.made, 0);
    discardAgentSessionForTests(sid);
  });
});

describe("chat state by revision", () => {
  it("answers in a few bytes, then only with what is new", async () => {
    fakeAgents();
    const sid = await savedChat();
    const full = await getAgentState(sid, OWNER, { root, sync: { rev: "" } });
    assert.equal(full.keep, 0);
    assert.equal(full.messages.length, 2);
    const same = await getAgentState(sid, OWNER, { root, sync: { rev: full.rev } });
    assert.deepEqual(same, { ok: true, sessionId: sid, unchanged: true, rev: full.rev });
    assert.ok(JSON.stringify(same).length < 200);

    // A restart loses the session. The saved copy is still good.
    discardAgentSessionForTests(sid);
    const after = await getAgentState(sid, OWNER, { root, sync: { rev: full.rev } });
    assert.notEqual(after.rev, full.rev);
    assert.deepEqual([after.keep, after.messages], [2, []]);
    discardAgentSessionForTests(sid);
  });

  it("keeps the older reply for a client that sends no revision", async () => {
    const sid = await savedChat();
    const old = await getAgentState(sid, OWNER, { root });
    assert.deepEqual(Object.keys(old), ["ok", "sessionId", "status", "workingLabel", "messages", "queueLength"]);
    assert.equal(old.messages.length, 2);
    const next = await getAgentState(sid, OWNER, { sync: { rev: "" } });
    assert.deepEqual(next.messages, old.messages);
    assert.deepEqual(await getAgentState(sid, OWNER, { root }), old);
    discardAgentSessionForTests(sid);
  });

  it("checks who is asking before it answers, even with a good revision", async () => {
    const sid = "sync-permission-1";
    installAgentSessionForTests(sid, {
      email: OWNER,
      status: "idle",
      messages: [stampMessage("user", "private")],
      turnQueue: [],
    });
    const { rev } = await getAgentState(sid, OWNER, { sync: { rev: "" } });
    for (const email of [OTHER, MEMBER, "stranger@example.com"]) {
      const forbidden = (err) => err.status === 403;
      await assert.rejects(getAgentState(sid, email, { sync: { rev } }), forbidden);
      await assert.rejects(resumeAgent(sid, email, { sync: { rev } }), forbidden);
      await assert.rejects(promoteQueuedTurn(sid, email, "q", { sync: { rev } }), forbidden);
      await assert.rejects(messageAgent(sid, email, "hi", null, null, false, { sync: { rev } }), forbidden);
    }
    assert.throws(() => getActiveAgent("stranger@example.com", { sync: { rev } }), (err) => err.status === 403);
    discardAgentSessionForTests(sid);
  });

  it("does not hand one person's accepted send to another", async () => {
    const agents = fakeAgents();
    const sid = await savedChat();
    await resumeAgent(sid, OWNER, { root });
    await messageAgent(sid, OWNER, "mine", null, null, false, { clientId: "client-send-3" });
    await assert.rejects(
      messageAgent(sid, OTHER, "mine", null, null, false, { clientId: "client-send-3" }),
      (err) => err.status === 403
    );
    await until(() => agents.sends.length === 1);
    await stopAgent(sid, OWNER);
  });

  it("sends a chat event with the workspace, so a shared chat stays in it", async () => {
    const got = [];
    const off = onHomeNotify((email, event, data) => event === "chat" && got.push({ email, ...data }));
    const personal = "sync-event-home-1";
    const shared = "sync-event-jype-1";
    for (const [sid, workspace] of [[personal, ""], [shared, "jype"]]) {
      installAgentSessionForTests(sid, {
        email: OWNER,
        workspace,
        status: "idle",
        historyRoot: root,
        messages: [stampMessage("user", "hello")],
        turnQueue: [],
      });
      await resumeAgent(sid, OWNER, { workspace, root });
    }
    await until(() => got.length === 2);
    off();
    assert.equal(got.find((e) => e.sessionId === personal).workspace, undefined);
    assert.equal(got.find((e) => e.sessionId === shared).workspace, "jype");
    assert.ok(got.every((e) => e.owner === OWNER));
    discardAgentSessionForTests(personal);
    discardAgentSessionForTests(shared);
  });
});

describe("saving a chat", () => {
  it("swaps the file whole and leaves nothing beside it", async () => {
    const sid = await savedChat();
    const dir = join(root, chatHistoryDirRel(OWNER));
    const file = join(dir, `${sid}.md`);
    let stop = false;
    const torn = [];
    const reader = (async () => {
      while (!stop) {
        const text = await readFile(file, "utf8");
        if (!text.includes("END OF MESSAGE") && !text.includes("first answer")) torn.push(text.length);
      }
    })();
    for (let i = 0; i < 40; i++) {
      await persistChatHistory({
        root,
        email: OWNER,
        sessionId: sid,
        messages: [{ role: "user", content: `${"x".repeat(200_000)} END OF MESSAGE`, at: "2026-12-01T10:00:00.000Z" }],
      });
    }
    stop = true;
    await reader;
    assert.deepEqual(torn, []);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
  });
});
