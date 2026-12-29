// No scheduled chat is in a chat list before its first run starts. A personal one
// is in the Chat tab during its run and for 10 minutes after, and then only once
// someone types in it in the web or iOS app.
import "./fake-senders.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";

const ROOT = await mkdtemp(join(tmpdir(), "scheduled-chat-list-"));
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");

const { promptWithAuthRetry, setLocalAgentFactoryForTests } = await import("./agent-turns.js");
const { FULL_ACCESS_EMAILS } = await import("./identity.js");
const { cancelFutureAgent, claimFutureAgent, futureAgentsDir, markFutureAgentStatus, readFutureAgent, scheduleFutureAgent } =
  await import("./future-agents.js");
const { listChatHistory, loadChatHistory, patchChatHistoryScheduledEnd, patchChatHistoryVisibility, persistChatHistory } = await import("./home-chat-history.js");
const {
  applyScheduledVisibility,
  discardAgentSessionForTests,
  getRunningAgents,
  installAgentSessionForTests,
  listAgentChats,
  messageAgent,
  persistSessionHistoryForTests,
  setChatListVisibility,
} = await import("./personal-agent.js");

const YAN = "you@example.com";
/** Someone else with a personal agent, when there is one. */
const OTHER = [...FULL_ACCESS_EMAILS].find((email) => email !== YAN) || "";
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
    session.scheduledStatus = "pending";
    installAgentSessionForTests(sessionId, session);
    open.push(sessionId);
    return { sid: sessionId, session };
  }
  const listed = async (sid, workspace = "") =>
    (await listChatHistory({ email: YAN, workspace, root: ROOT, workingIds: [sid] })).some((row) => row.sessionId === sid);

  /** Its time comes and the run starts. */
  async function begin({ sid, session }) {
    await setRunAt(sid, Date.now() - 1000);
    assert.equal((await claimFutureAgent(sid, { root: ROOT }))?.status, "running");
    session.scheduledStatus = "running";
  }
  async function setRunAt(sid, at) {
    const file = join(futureAgentsDir(ROOT), `${sid}.json`);
    const record = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...record, runAt: new Date(at).toISOString() }));
  }
  const mark = (sid, status) => markFutureAgentStatus(sid, status, { root: ROOT });

  for (const workspace of ["personal", "jype"]) {
    const ws = workspace === "jype" ? "jype" : "";

    it(`${workspace}: shown from the start of the first run, whatever comes of it`, async () => {
      for (const end of ["done", "failed"]) {
        const chat = await scheduled(workspace, { history: "shown" });
        assert.equal(await listed(chat.sid, ws), false);
        await begin(chat);
        assert.equal(await listed(chat.sid, ws), true);
        await mark(chat.sid, end);
        assert.equal(await listed(chat.sid, ws), true);
      }
    });

    it(`${workspace}: hidden while overdue or moved, in every list and for a stored showing`, async () => {
      const { sid } = await scheduled(workspace, { history: "shown" });
      for (const list of ["main", "write"]) {
        await patchChatHistoryVisibility({ email: YAN, sessionId: sid, workspace: ws, root: ROOT, list, visibility: "showing" });
      }
      const lists = async () => {
        const rows = [];
        for (const more of [{}, { origin: "write" }, { anyList: true }]) {
          rows.push(...(await listChatHistory({ email: YAN, workspace: ws, root: ROOT, workingIds: [sid], ...more })));
        }
        rows.push(...(await listAgentChats(YAN, { workspace: ws, root: ROOT })).chats);
        return rows.filter((row) => row.sessionId === sid).length;
      };
      for (const at of [Date.now() - 60 * 60 * 1000, Date.now() + 2 * 60 * 60 * 1000]) {
        await setRunAt(sid, at);
        assert.equal(await lists(), 0);
      }
      // The choice was kept, and counts from the first run on.
      await mark(sid, "running");
      assert.equal(await lists(), 4);
    });

    it(`${workspace}: canceled before a run stays hidden, canceled during one can be shown again`, async () => {
      const show = (sid) => patchChatHistoryVisibility({ email: YAN, sessionId: sid, workspace: ws, root: ROOT, visibility: "showing" });
      const never = await scheduled(workspace, { history: "shown" });
      await cancelFutureAgent(never.sid, { root: ROOT });
      await show(never.sid);
      assert.equal(await listed(never.sid, ws), false);
      const ran = await scheduled(workspace, { history: "shown" });
      await begin(ran);
      await cancelFutureAgent(ran.sid, { root: ROOT });
      assert.equal(await listed(ran.sid, ws), false);
      await show(ran.sid);
      // The turn that was under way still saves its transcript.
      ran.session.scheduledStatus = "canceled";
      await persistSessionHistoryForTests(ran.sid);
      assert.equal(await listed(ran.sid, ws), true);
    });
  }

  it("a repeat lists the run that happened and hides the next one", async () => {
    const first = await scheduled("jype", { repeatMinutes: 30 });
    await begin(first);
    await mark(first.sid, "done");
    const next = await scheduled("jype", { repeatMinutes: 30 });
    assert.equal(await listed(first.sid, "jype"), true);
    assert.equal(await listed(next.sid, "jype"), false);
  });

  it("an ordinary chat that schedules an agent, or quotes one, stays listed", async () => {
    const sessionId = "ordinary-chat-1";
    await persistChatHistory({
      email: YAN, sessionId, root: ROOT,
      messages: [{ role: "user", content: "Agent scheduled for Thu, Jan 15, 2026, 9:35 AM PT:\n\nscheduled: true\nscheduledStatus: pending" }],
    });
    await scheduled("personal");
    assert.equal(await listed(sessionId), true);
  });

  it("a message typed before the first run does not list it until the run", async () => {
    const chat = await scheduled("personal");
    await messageAgent(chat.sid, YAN, "Also check the date.", [], { client: "web" }, false);
    await chat.session.runPromise;
    await persistSessionHistoryForTests(chat.sid);
    assert.equal((await readFutureAgent(chat.sid, { root: ROOT })).status, "pending");
    assert.equal(await listed(chat.sid), false);
    await begin(chat);
    assert.equal(await listed(chat.sid), true);
  });

  it("stays hidden through its own turns, agent mail, and channel messages", async () => {
    const { sid, session } = await scheduled("personal");
    await begin({ sid, session });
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
      await begin({ sid, session });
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

  describe("around its run", () => {
    const rows = async (sid, email = YAN, workspace = "") =>
      (await listAgentChats(email, { workspace, root: ROOT })).chats.filter((row) => row.sessionId === sid);
    /** Under way, as startScheduledTurn leaves it. */
    async function run(chat) {
      await begin(chat);
      Object.assign(chat.session, { status: "running", scheduledKickoff: true });
    }
    /** Over, that many minutes ago. */
    async function end({ sid, session }, minutes, status = "done") {
      await mark(sid, status);
      Object.assign(session, { status: "idle", scheduledKickoff: false, scheduledStatus: status });
      await patchChatHistoryScheduledEnd({
        email: YAN, sessionId: sid, workspace: session.workspace, root: ROOT,
        at: new Date(Date.now() - minutes * 60_000).toISOString(),
      });
    }

    it("is listed once while it runs, and for 10 minutes after", async () => {
      const chat = await scheduled("personal");
      assert.equal((await rows(chat.sid)).length, 0);
      await run(chat);
      assert.deepEqual((await rows(chat.sid)).map((row) => row.working), [true]);
      for (const status of ["done", "failed"]) {
        await end(chat, 9, status);
        assert.deepEqual((await rows(chat.sid)).map((row) => row.working), [false]);
        await persistSessionHistoryForTests(chat.sid);
        assert.equal((await rows(chat.sid)).length, 1);
        await end(chat, 11, status);
        assert.equal((await rows(chat.sid)).length, 0);
      }
    });

    it("counts a run canceled partway as ended when it stops", async () => {
      const chat = await scheduled("personal");
      await run(chat);
      await cancelFutureAgent(chat.sid, { root: ROOT });
      assert.equal((await rows(chat.sid)).length, 1);
      await end(chat, 9, "canceled");
      assert.equal((await rows(chat.sid)).length, 1);
      await end(chat, 11, "canceled");
      assert.equal((await rows(chat.sid)).length, 0);
    });

    it("leaves out a record that only says it is running", async () => {
      const chat = await scheduled("personal");
      await run(chat);
      discardAgentSessionForTests(chat.sid);
      assert.equal((await readFutureAgent(chat.sid, { root: ROOT })).status, "running");
      assert.equal((await rows(chat.sid)).length, 0);
    });

    const inLiveActivity = async (sid) => (await getRunningAgents(YAN, { root: ROOT })).agents.some((row) => row.sessionId === sid);

    it("is in the Live Activity while it runs, as any thread is", async () => {
      const chat = await scheduled("personal");
      assert.equal(await inLiveActivity(chat.sid), false);
      await run(chat);
      assert.equal(await inLiveActivity(chat.sid), true);
      await end(chat, 0);
      assert.equal(await inLiveActivity(chat.sid), false);
    });

    it("one scheduled as hidden is in no list and no Live Activity, during its run or after", async () => {
      const chat = await scheduled("personal", { history: "hidden", repeatMinutes: 5 });
      const seen = async () => [(await rows(chat.sid)).length, await inLiveActivity(chat.sid)];
      await run(chat);
      assert.deepEqual(await seen(), [0, false]);
      await persistSessionHistoryForTests(chat.sid);
      assert.deepEqual(await seen(), [0, false]);
      await end(chat, 1);
      assert.deepEqual(await seen(), [0, false]);
      // The transcript is there to be searched.
      assert.ok(await loadChatHistory({ email: YAN, sessionId: chat.sid, root: ROOT }));
    });

    it("stays out of another person's list and the Write list", async () => {
      const chat = await scheduled("personal");
      await run(chat);
      const away = async () => {
        if (OTHER) assert.equal((await rows(chat.sid, OTHER)).length, 0);
        assert.equal((await rows(chat.sid, YAN, "jype")).length, 0);
        const write = await listAgentChats(YAN, { origin: "write", root: ROOT });
        assert.equal(write.chats.some((row) => row.sessionId === chat.sid), false);
      };
      await away();
      await end(chat, 1);
      await away();
    });

    it("stays hidden once someone hid it, also when its transcript is saved again", async () => {
      const chat = await scheduled("personal");
      await run(chat);
      await setChatListVisibility(chat.session, chat.sid, "", "main", "hidden");
      assert.equal((await rows(chat.sid)).length, 0);
      await persistSessionHistoryForTests(chat.sid);
      await end(chat, 1);
      assert.equal((await rows(chat.sid)).length, 0);
      await setChatListVisibility(chat.session, chat.sid, "", "main", "showing");
      assert.equal((await rows(chat.sid)).length, 1);
    });

    it("leaves out a server job, such as a nightly one, while it runs and after", async () => {
      const ids = async () => [
        ...(await listAgentChats(YAN, { root: ROOT })).chats,
        ...(await getRunningAgents(YAN, { root: ROOT })).agents,
      ].map((row) => row.sessionId);
      const before = await ids();
      let during;
      const { result } = await promptWithAuthRetry({
        prefix: "nightly-triage", prompt: "Write the digest.", usage: false,
        promptFn: async () => {
          during = await ids();
          return { status: "finished", result: "Done." };
        },
      });
      assert.equal(result.result, "Done.");
      assert.deepEqual(during, before);
      assert.deepEqual(await ids(), before);
    });

    it("leaves out a JYPE one that was asked to be hidden", async () => {
      const chat = await scheduled("jype", { history: "hidden" });
      await run(chat);
      assert.equal((await rows(chat.sid, YAN, "jype")).length, 0);
      await end(chat, 1);
      assert.equal((await rows(chat.sid, YAN, "jype")).length, 0);
    });
  });

  it("leaves the JYPE list alone", async () => {
    const plain = await scheduled("jype");
    await begin(plain);
    assert.equal(await listed(plain.sid, "jype"), true);
    const hidden = await scheduled("jype", { history: "hidden" });
    await begin(hidden);
    await messageAgent(hidden.sid, YAN, "How did it go?", [], { client: "web", workspace: "jype" }, false);
    await hidden.session.runPromise;
    assert.equal(await listed(hidden.sid, "jype"), false);
  });
});
