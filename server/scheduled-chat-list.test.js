// A personal scheduled chat starts hidden. Only a message typed in the web or
// iOS app puts it back in the list.
import "./fake-senders.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";

const ROOT = await mkdtemp(join(tmpdir(), "scheduled-chat-list-"));
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");

const { setLocalAgentFactoryForTests } = await import("./agent-turns.js");
const { scheduleFutureAgent } = await import("./future-agents.js");
const { listChatHistory, loadChatHistory } = await import("./home-chat-history.js");
const {
  applyScheduledVisibility,
  discardAgentSessionForTests,
  installAgentSessionForTests,
  messageAgent,
  persistSessionHistoryForTests,
  setChatListVisibility,
} = await import("./personal-agent.js");

const YAN = "you@example.com";
const agent = () => ({
  agentId: "fake",
  async send() {
    return {
      cancel: async () => {},
      async *stream() {},
      wait: async () => {
        throw Object.assign(new Error("agent runtime unavailable"), { isRetryable: false });
      },
    };
  },
  close() {},
  async [Symbol.asyncDispose]() {},
});
setLocalAgentFactoryForTests(async () => agent());

describe("a scheduled chat and the chat list", () => {
  /** @type {string[]} */
  const open = [];
  afterEach(() => {
    for (const sid of open.splice(0)) discardAgentSessionForTests(sid);
  });
  after(async () => {
    setLocalAgentFactoryForTests(null);
    await rm(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function scheduled(workspace, input = {}) {
    const { sessionId, record } = await scheduleFutureAgent({
      root: ROOT,
      email: YAN,
      workspace,
      runAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      prompt: "Check the form.",
      origin: { kind: "imessage", to: "+15551212" },
      ...input,
    });
    const { messages } = await loadChatHistory({ email: YAN, sessionId, workspace: record.workspace, root: ROOT });
    const session = {
      agent: agent(), email: YAN, workspace: record.workspace, status: "idle", createdAt: Date.now(), lastUsedAt: Date.now(),
      imessageOrigin: { to: "+15551212" }, guestCaller: null, messages, turnQueue: [], uploads: [],
      uploadDirRel: join(ROOT, "uploads", sessionId), historyRoot: ROOT, ephemeralPinned: false, scheduled: true,
    };
    applyScheduledVisibility(session, record);
    installAgentSessionForTests(sessionId, session);
    open.push(sessionId);
    return { sid: sessionId, session };
  }
  const listed = async (sid, workspace = "") =>
    (await listChatHistory({ email: YAN, workspace, root: ROOT, workingIds: [sid] })).some((row) => row.sessionId === sid);

  it("stays hidden through its own turns, agent mail, and channel messages", async () => {
    const { sid, session } = await scheduled("personal");
    assert.equal(await listed(sid), false);
    session.messages.push({ role: "assistant", content: "Done.", at: new Date().toISOString() });
    await persistSessionHistoryForTests(sid);
    assert.equal(await listed(sid), false);
    await messageAgent(sid, YAN, "From another thread", [], { client: "web" }, false, { mail: { fromSessionId: "other" } });
    await session.runPromise;
    await messageAgent(sid, YAN, "From a channel", [], { client: "imessage" }, false);
    await session.runPromise;
    assert.equal(await listed(sid), false);
  });

  for (const client of ["web", "ios"]) {
    it(`comes back for a message typed in ${client}, and can be hidden again`, async () => {
      const { sid, session } = await scheduled("personal");
      await messageAgent(sid, YAN, "How did it go?", [], { client }, false);
      assert.equal(await listed(sid), true);
      await session.runPromise;
      await persistSessionHistoryForTests(sid);
      assert.equal(await listed(sid), true);
      assert.equal(await setChatListVisibility(session, sid, "", "main", "hidden"), "hidden");
      await persistSessionHistoryForTests(sid);
      assert.equal(await listed(sid), false);
    });
  }

  it("leaves the JYPE list alone", async () => {
    const plain = await scheduled("jype");
    assert.equal(await listed(plain.sid, "jype"), true);
    const hidden = await scheduled("jype", { history: "hidden" });
    await messageAgent(hidden.sid, YAN, "How did it go?", [], { client: "web", workspace: "jype" }, false);
    await hidden.session.runPromise;
    assert.equal(await listed(hidden.sid, "jype"), false);
  });
});
