import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";

// Before any import: the usage rows and chats of this file stay in a folder of
// their own.
const ROOT = await mkdtemp(join(tmpdir(), "chat-repeat-"));
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");
process.env.AGENT_RUNTIME = "sdk";
process.env.CURSOR_API_KEY ||= "test-key";

const { setLocalSdkFactoryForTests } = await import("./cursor-sdk-auth.js");
const { loadChatHistory } = await import("./home-chat-history.js");
const { onHomeNotify } = await import("./home-events.js");
const { FULL_ACCESS_EMAILS, JYPE_ACCESS_EMAILS } = await import("./identity.js");
const {
  applySendEventTimes,
  discardAgentSessionForTests,
  getAgentState,
  installAgentSessionForTests,
  messageAgent,
  persistSessionHistoryForTests,
  placeWebsiteAssistantBubble,
  projectedTailToAppend,
  stampMessage,
} = await import("./personal-agent.js");
const { setT3ChatSendEventsForTests } = await import("./t3-runtime.js");
const { UPDATES_CHOSEN_SINCE } = await import("./reply-style.js");

after(() => rm(ROOT, { recursive: true, force: true }));

// Not an owner: a finished turn of theirs starts a memory pass on a real model.
const MEMBER = [...JYPE_ACCESS_EMAILS].find((email) => !FULL_ACCESS_EMAILS.has(email));
const WHERE = { workspace: "jype", root: ROOT };
const LONG =
  "Milk, eggs, bread, butter, apples, pears, rice, beans, tomatoes, onions, garlic, and a bag of oranges";
const at = (clock) => `2026-12-20T10:${clock}.000Z`;
const user = (text, clock) => stampMessage("user", text, null, { at: at(clock) });
const said = (text, clock) => stampMessage("assistant", text, null, { at: at(clock) });
const lines = (rows) => rows.map((row) => `${row.role[0]}:${row.content}`);

describe("the same words in a later turn", () => {
  it("keeps the reply, and one copy when the stream and the end of the turn both bring it", () => {
    const rows = [user("done?", "00:00"), said("Done", "00:05"), user("and now?", "01:00")];
    assert.equal(placeWebsiteAssistantBubble(rows, "Done", { at: at("01:05") }), "append");
    assert.equal(placeWebsiteAssistantBubble(rows, "Done", { endOfTurn: true }), "skip");
    assert.equal(placeWebsiteAssistantBubble(rows, "Done", { at: at("01:05") }), "skip");
    assert.deepEqual(lines(rows), ["u:done?", "a:Done", "u:and now?", "a:Done"]);
  });

  it("does not store an earlier turn's line again when it is read again", () => {
    const rows = [user("done?", "00:00"), said("Done", "00:05"), user("and now?", "01:00")];
    assert.equal(placeWebsiteAssistantBubble(rows, "Done", { at: at("00:05") }), "skip");
    assert.equal(rows.length, 3);
  });

  it("leaves an earlier long reply alone when the next one starts or ends the same way", () => {
    const longer = `${LONG}, and salt`;
    const more = [user("list", "00:00"), said(LONG, "00:05"), user("add salt", "01:00")];
    assert.equal(placeWebsiteAssistantBubble(more, longer), "append");
    assert.deepEqual(lines(more), ["u:list", `a:${LONG}`, "u:add salt", `a:${longer}`]);
    const less = [user("list", "00:00"), said(longer, "00:05"), user("no salt", "01:00")];
    assert.equal(placeWebsiteAssistantBubble(less, LONG), "append");
    assert.equal(less.length, 4);
  });

  it("finds a late repeat in T3, once, and in its own turn", () => {
    const events = [
      { text: "Done", at: at("00:05") },
      { text: "Done", at: at("01:05") },
    ];
    const rows = [user("done?", "00:00"), said("Done", "00:06"), user("and now?", "01:00")];
    assert.deepEqual(projectedTailToAppend(rows, events), [events[1]]);
    rows.push(said("Done", "01:06"));
    assert.deepEqual(projectedTailToAppend(rows, events), []);
    rows.push(user("third", "02:00"));
    assert.deepEqual(projectedTailToAppend(rows, events), []);
  });

  it("gives each repeat a time from its own turn", () => {
    const rows = [user("done?", "00:00"), said("Done", "00:09"), user("and now?", "01:00"), said("Done", "01:09")];
    applySendEventTimes(rows, [
      { text: "Done", at: at("00:05") },
      { text: "Done", at: at("00:06") },
      { text: "Done", at: at("01:05") },
    ]);
    assert.deepEqual([rows[1].at, rows[3].at], [at("00:05"), at("01:05")]);
  });
});

describe("a chat that gets the same answer twice", { skip: MEMBER ? false : "needs a second account" }, () => {
  let events;
  let offNotify;
  /** What the next turn says, in order. The last one is also its result. */
  let next;
  const sent = [];

  before(async () => {
    const { Cursor } = await import("@cursor/sdk");
    mock.method(Cursor.models, "list", async () => []);
    offNotify = onHomeNotify((_email, event, data) => {
      if (event === "chat") sent.push(data);
    });
  });
  after(() => {
    offNotify?.();
    setLocalSdkFactoryForTests(null);
    mock.restoreAll();
  });
  beforeEach(() => {
    events = [];
    next = ["Done"];
    setT3ChatSendEventsForTests(() => events);
    setLocalSdkFactoryForTests(async () => ({
      agentId: "repeat-thread",
      async send() {
        const say = next;
        return {
          cancel: async () => {},
          async *stream() {
            for (const text of say) {
              const startedAt = new Date().toISOString();
              events.push({ text, at: startedAt });
              yield { type: "assistant", startedAt, message: { content: [{ type: "text", text }] } };
            }
          },
          wait: async () => ({ status: "finished", result: say.at(-1) }),
        };
      },
      close() {},
      async [Symbol.asyncDispose]() {},
    }));
  });
  afterEach(() => setT3ChatSendEventsForTests(null));

  /** Two earlier messages from the person, so no title is written. */
  function openChat(sid, messages) {
    const session = {
      agent: null,
      email: MEMBER,
      workspace: "jype",
      status: "idle",
      // Before updates were chosen, so each line of a turn is a bubble.
      createdAt: UPDATES_CHOSEN_SINCE - 1,
      lastUsedAt: Date.now(),
      messages: messages || [user("zero", "00:00"), user("first", "00:01"), said("Done", "00:05")],
      turnQueue: [],
      uploads: [],
      uploadDirRel: join(ROOT, "uploads", sid),
      historyRoot: ROOT,
      ephemeralPinned: true,
      cursorAgentId: "repeat-thread",
    };
    installAgentSessionForTests(sid, session);
    return session;
  }
  /** What a restarted worker has: the file, and none of the memory. */
  async function reopen(sid) {
    await persistSessionHistoryForTests(sid);
    discardAgentSessionForTests(sid);
    const saved = await loadChatHistory({ email: MEMBER, sessionId: sid, ...WHERE });
    return openChat(sid, saved.messages);
  }
  async function ask(sid, session, text) {
    await messageAgent(sid, MEMBER, text, [], { client: "web", workspace: "jype" }, false);
    while (session.status === "running") await session.runPromise;
    return lines((await getAgentState(sid, MEMBER, WHERE)).messages).slice(3);
  }

  it("shows both, raises rev, and has both after a restart", async () => {
    const sid = "repeat-both";
    const session = openChat(sid);
    assert.deepEqual(await ask(sid, session, "second"), ["u:second", "a:Done"]);
    const { rev } = await getAgentState(sid, MEMBER, { ...WHERE, sync: { rev: "" } });
    await new Promise((r) => setTimeout(r, 80));
    sent.length = 0;
    await ask(sid, session, "third");
    const step = await getAgentState(sid, MEMBER, { ...WHERE, sync: { rev } });
    assert.notEqual(step.rev, rev);
    assert.equal(step.keep, 5);
    assert.deepEqual(lines(step.messages), ["u:third", "a:Done"]);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.at(-1)?.rev, step.rev);
    assert.equal(lines(sent.flatMap((e) => e.messages || [])).includes("a:Done"), true);

    for (let i = 0; i < 2; i += 1) {
      await reopen(sid);
      const state = await getAgentState(sid, MEMBER, WHERE);
      assert.deepEqual(lines(state.messages).slice(3), ["u:second", "a:Done", "u:third", "a:Done"]);
    }
    discardAgentSessionForTests(sid);
  });

  it("keeps each message of a turn that sends several, once", async () => {
    const sid = "repeat-several";
    const session = openChat(sid);
    next = ["Working on it", "Done"];
    await ask(sid, session, "second");
    assert.deepEqual(await ask(sid, session, "third"), [
      "u:second",
      "a:Working on it",
      "a:Done",
      "u:third",
      "a:Working on it",
      "a:Done",
    ]);
    await persistSessionHistoryForTests(sid);
    discardAgentSessionForTests(sid);
  });

  it("brings back a repeat that finished in T3 after the worker went away", async () => {
    const sid = "repeat-restart";
    const session = openChat(sid);
    await ask(sid, session, "second");
    // The turn that was running when the worker stopped: its message is saved, its reply is not.
    session.messages.push(stampMessage("user", "third"));
    await reopen(sid);
    events.push({ text: "Done", at: new Date(Date.now() + 5).toISOString() });
    for (let i = 0; i < 2; i += 1) {
      const state = await getAgentState(sid, MEMBER, WHERE);
      assert.deepEqual(lines(state.messages).slice(3), ["u:second", "a:Done", "u:third", "a:Done"]);
    }
    await persistSessionHistoryForTests(sid);
    discardAgentSessionForTests(sid);
  });
});
