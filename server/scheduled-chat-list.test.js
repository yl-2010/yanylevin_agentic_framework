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

  let forms = 0;
  async function scheduled(workspace, input = {}) {
    const { sessionId, record } = await scheduleFutureAgent({
      root: ROOT,
      email: YAN,
      workspace,
      runAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      // Each its own task. The same one again and again is a check that repeats.
      prompt: `Check form ${++forms}.`,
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

  describe("a check that repeats more than once a day", () => {
    const MIN = 60_000;
    let task = 0;
    /**
     * Records of one task, with their finished chats.
     * @param {string} workspace
     * @param {{ at: number, made: number, repeat?: number, prompt?: string }[]} runs minutes from now
     */
    async function ran(workspace, runs, input = {}) {
      const prompt = `Check the shop ${++task}.`;
      const ids = [];
      for (const { at, made, repeat = 0, prompt: own } of runs) {
        const { sessionId } = await scheduleFutureAgent({
          root: ROOT, email: YAN, workspace, prompt: own || prompt, origin: { kind: "teams", chatId: "19:example@thread.v2" },
          runAt: new Date(Date.now() + 60 * MIN).toISOString(), history: "shown", ...(repeat ? { repeatMinutes: repeat } : {}), ...input,
        });
        const file = join(futureAgentsDir(ROOT), `${sessionId}.json`);
        const record = JSON.parse(await readFile(file, "utf8"));
        const iso = (minutes) => new Date(Date.now() + minutes * MIN).toISOString();
        await writeFile(file, JSON.stringify({ ...record, runAt: iso(at), createdAt: iso(made), repeatFrom: repeat ? iso(at) : "" }));
        await markFutureAgentStatus(sessionId, "done", { root: ROOT });
        ids.push(sessionId);
      }
      return ids;
    }
    const shown = async (ids, workspace) => {
      const rows = new Set();
      for (const row of (await listAgentChats(YAN, { workspace, root: ROOT })).chats) rows.add(row.sessionId);
      return ids.map((id) => rows.has(id));
    };

    for (const workspace of ["", "jype"]) {
      const name = workspace || "personal";

      it(`${name}: is never listed, whatever its header says`, async () => {
        for (const repeat of [5, 60, 720]) {
          const ids = await ran(workspace, [{ at: -2 * repeat, made: -3 * repeat, repeat }, { at: -repeat, made: -2 * repeat + 1, repeat }]);
          assert.deepEqual(await shown(ids, workspace), [false, false], `${repeat}`);
          for (const list of ["main", "write"]) await patchChatHistoryVisibility({ email: YAN, sessionId: ids[0], workspace, root: ROOT, list, visibility: "showing" });
          assert.deepEqual(await shown(ids, workspace), [false, false], `${repeat}`);
          // Its chat still opens.
          assert.equal((await loadChatHistory({ email: YAN, sessionId: ids[0], workspace, root: ROOT }))?.sessionId, ids[0]);
        }
      });

      it(`${name}: is recognized as a chain of one-time runs`, async () => {
        const chain = [{ at: -40, made: -50 }, { at: -30, made: -38 }, { at: -20, made: -28 }, { at: -10, made: -18 }];
        assert.deepEqual(await shown(await ran(workspace, chain), workspace), [false, false, false, false]);
        // Two can be one task that was put off.
        assert.deepEqual(await shown(await ran(workspace, chain.slice(0, 2)), workspace), [true, true]);
        // One that got its repeat later.
        assert.deepEqual(await shown(await ran(workspace, [{ at: -40, made: -50 }, { at: -30, made: -38, repeat: 5 }]), workspace), [false, false]);
      });

      it(`${name}: a daily job and one-time reminders stay listed`, async () => {
        const day = 24 * 60;
        assert.deepEqual(await shown(await ran(workspace, [{ at: -2 * day, made: -3 * day, repeat: day }, { at: -day, made: -2 * day + 2, repeat: day }]), workspace), [true, true]);
        // A daily chain, also over the hour the clocks change.
        assert.deepEqual(await shown(await ran(workspace, [-3, -2, -1].map((n) => ({ at: n * (day - 60), made: (n - 1) * (day - 60) + 3 }))), workspace), [true, true, true]);
        assert.deepEqual(await shown(await ran(workspace, [{ at: -5, made: -60 }]), workspace), [true]);
        // Reminders with the same words that one message asked for up front.
        assert.deepEqual(await shown(await ran(workspace, [-30, -20, -10].map((at) => ({ at, made: -60 }))), workspace), [true, true, true]);
        // A run that schedules other tasks.
        assert.deepEqual(await shown(await ran(workspace, [-30, -20, -10].map((at) => ({ at, made: at - 8, prompt: `Set ${at}` }))), workspace), [true, true, true]);
      });

      it(`${name}: comes back once a person types in it, and stays out for a mail`, async () => {
        const [id, other] = await ran(workspace, [{ at: -20, made: -30, repeat: 10 }, { at: -10, made: -19, repeat: 10 }]);
        const open2 = async (sid) => {
          const { messages } = await loadChatHistory({ email: YAN, sessionId: sid, workspace, root: ROOT });
          const session = {
            agent: agent(), email: YAN, workspace, status: "idle", createdAt: Date.now(), lastUsedAt: Date.now(), guestCaller: null, messages,
            turnQueue: [], uploads: [], uploadDirRel: join(ROOT, "uploads", sid), historyRoot: ROOT, ephemeralPinned: true, scheduled: true, scheduledStatus: "done",
          };
          installAgentSessionForTests(sid, session);
          open.push(sid);
          return session;
        };
        const typed = await open2(id);
        const mailed = await open2(other);
        await messageAgent(id, YAN, "why so late", [], { client: "web", ...(workspace ? { workspace } : {}) }, false);
        await messageAgent(other, YAN, "note", [], { client: "web", ...(workspace ? { workspace } : {}) }, false, { mail: { fromSessionId: id } });
        await Promise.all([typed.runPromise, mailed.runPromise]);
        for (const sid of open.splice(0)) discardAgentSessionForTests(sid);
        assert.deepEqual(await shown([id, other], workspace), [true, false]);
      });

      it(`${name}: a person's thread that set one up stays listed, and so does everything older than 500 checks`, async () => {
        const sid = `a-person-asked-${name}`;
        await persistChatHistory({
          root: ROOT, email: YAN, workspace, sessionId: sid, title: "Watch the shop",
          messages: [{ role: "user", content: "check the shop every 5 minutes" }, { role: "assistant", content: "On it." }],
        });
        const checks = Array.from({ length: 510 }, (_, i) => `check-run-${name}-${String(i).padStart(4, "0")}`);
        const dir = futureAgentsDir(ROOT);
        const base = JSON.parse(await readFile(join(dir, `${(await ran(workspace, [{ at: -5, made: -10, repeat: 5 }]))[0]}.json`), "utf8"));
        await Promise.all(checks.map(async (id) => {
          await persistChatHistory({
            root: ROOT, email: YAN, workspace, sessionId: id, title: "Shop", scheduled: true, scheduledStatus: "done", visibility: "showing",
            messages: [{ role: "user", content: "Agent scheduled for now:\n\nCheck the shop." }],
          });
          await writeFile(join(dir, `${id}.json`), JSON.stringify({ ...base, sessionId: id }));
        }));
        const { chats } = await listAgentChats(YAN, { workspace, root: ROOT });
        assert.ok(chats.some((row) => row.sessionId === sid));
        assert.equal(chats.some((row) => checks.includes(row.sessionId)), false);
        // Without the filter they are the whole list.
        assert.equal((await listChatHistory({ email: YAN, workspace, root: ROOT })).some((row) => row.sessionId === sid), false);
        await Promise.all(checks.map((id) => rm(join(dir, `${id}.json`))));
      });
    }

    it("is not in the Live Activity while it runs", async () => {
      const chat = await scheduled("jype", { history: "shown", repeatMinutes: 5 });
      await begin(chat);
      Object.assign(chat.session, { status: "running", scheduledKickoff: true });
      await persistSessionHistoryForTests(chat.sid);
      const { agents } = await getRunningAgents(YAN, { workspace: "jype", root: ROOT });
      assert.equal(agents.some((row) => row.sessionId === chat.sid), false);
    });
  });
});
