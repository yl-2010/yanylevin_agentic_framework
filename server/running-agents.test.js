// What GET /api/home/agent/running names. The iOS Live Activity shows these
// rows and nothing else: titles, the count, and the Dynamic Island. It ends
// when there are none.
import { afterEach, before, after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = await mkdtemp(join(tmpdir(), "running-agents-"));
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");
process.env.DELEGATE_WATCH_FILE = join(ROOT, "watches.json");
process.env.CURSOR_API_KEY ||= "test-key";

const { FULL_ACCESS_EMAILS } = await import("./identity.js");
const { patchChatHistoryVisibility } = await import("./home-chat-history.js");
const {
  discardAgentSessionForTests,
  getRunningAgents,
  installAgentSessionForTests,
  listAgentChats,
  persistSessionHistoryForTests,
  setChatListVisibility,
} = await import("./personal-agent.js");

const [EMAIL] = FULL_ACCESS_EMAILS;
const OPTS = { root: ROOT };

describe("running agents for the Live Activity", () => {
  /** @type {string[]} */
  const open = [];
  before(() => assert.ok(EMAIL));
  afterEach(() => {
    for (const sid of open.splice(0)) discardAgentSessionForTests(sid);
  });
  after(() => rm(ROOT, { recursive: true, force: true }));

  /** A saved chat that is at work. */
  async function chat(sid, extra = {}) {
    const session = {
      agent: null,
      email: EMAIL,
      workspace: "",
      status: "running",
      workingLabel: "Reading",
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [{ role: "user", content: `ask ${sid}`, at: new Date().toISOString() }],
      turnQueue: [],
      uploads: [],
      historyRoot: ROOT,
      ephemeralPinned: true,
      listTitle: `Title ${sid}`,
      forceListTitle: true,
      ...extra,
    };
    installAgentSessionForTests(sid, session);
    open.push(sid);
    await persistSessionHistoryForTests(sid);
    return session;
  }
  const router = (sid, extra = {}) => chat(sid, { role: "orchestrator", ephemeralPinned: false, ...extra });
  const running = async () => (await getRunningAgents(EMAIL, OPTS)).agents;
  const ids = async () => (await running()).map((row) => row.sessionId).sort();
  const set = (sid, visibility, list = "main") =>
    patchChatHistoryVisibility({ email: EMAIL, sessionId: sid, root: ROOT, visibility, list });

  it("is empty while only hidden threads run, whatever hides them", async () => {
    await router("hidden-router");
    await chat("hidden-spoken", { voiceHistory: "orchestrator" });
    await chat("hidden-transcript", { voiceHistory: "transcript" });
    await chat("hidden-flagged");
    await set("hidden-flagged", "hidden");
    assert.deepEqual(await running(), []);
  });

  it("names the thread a router started, and not the router waiting on it", async () => {
    await router("mention-router", { status: "idle", childSessionIds: ["mention-thread"] });
    const thread = await chat("mention-thread", {
      role: "subagent",
      parentSessionId: "mention-router",
      ephemeralPinned: false,
    });
    const rows = await running();
    assert.deepEqual(rows.map((row) => row.sessionId), ["mention-thread"]);
    assert.match(rows[0].title, /Title mention-thread/);
    assert.equal(rows[0].workingLabel, "Reading");
    thread.status = "idle";
    assert.deepEqual(await running(), []);
  });

  it("drops a thread that becomes hidden while it runs, and names it once it is shown", async () => {
    const session = await chat("switch-thread");
    await chat("other-thread");
    assert.deepEqual(await ids(), ["other-thread", "switch-thread"]);
    assert.equal(await setChatListVisibility(session, "switch-thread", "", "main", "hidden"), "hidden");
    // Saving the next reply does not bring it back.
    await persistSessionHistoryForTests("switch-thread");
    assert.deepEqual(await ids(), ["other-thread"]);
    assert.equal(await setChatListVisibility(session, "switch-thread", "", "main", "showing"), "showing");
    assert.deepEqual(await ids(), ["other-thread", "switch-thread"]);
  });

  it("is empty once the last visible thread is done, though a hidden one runs on", async () => {
    await router("busy-router");
    const first = await chat("visible-one");
    const second = await chat("visible-two");
    assert.deepEqual(await ids(), ["visible-one", "visible-two"]);
    first.status = "idle";
    assert.deepEqual(await ids(), ["visible-two"]);
    second.status = "idle";
    assert.deepEqual(await running(), []);
  });

  it("names a Write chat while Write lists it", async () => {
    await chat("write-thread", { origin: "write", workspace: "write" });
    assert.deepEqual(await ids(), ["write-thread"]);
    await set("write-thread", "hidden", "write");
    assert.deepEqual(await running(), []);
  });

  it("agrees with the chat lists", async () => {
    await router("agree-router");
    await chat("agree-shown");
    await chat("agree-write", { origin: "write", workspace: "write" });
    await chat("agree-hidden");
    await set("agree-hidden", "hidden");
    const main = await listAgentChats(EMAIL, OPTS);
    const write = await listAgentChats(EMAIL, { ...OPTS, origin: "write" });
    const working = [...main.chats, ...write.chats].filter((row) => row.working).map((row) => row.sessionId);
    assert.deepEqual(await ids(), working.sort());
    assert.deepEqual(working, ["agree-shown", "agree-write"]);
  });
});
