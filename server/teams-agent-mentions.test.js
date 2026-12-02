import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadMentionState,
  parseMentionState,
  pollTeamsAgentMentions,
  saveMentionState,
  teamsMessageCreatedMs,
} from "./teams-agent-mentions.js";

describe("teams-agent-mentions poller", () => {
  it("parses empty state as no watermark", () => {
    const state = parseMentionState({});
    assert.equal(state.lastAt, "");
    assert.deepEqual(state.seenIds, []);
  });

  it("first poll only writes a watermark", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    let fetched = false;
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:00.000Z"),
      fetchRecent: async () => {
        fetched = true;
        return [
          {
            fromMe: true,
            text: "@agent old",
            id: "old",
            chatId: "c1",
            at: "2026-09-09T17:30:00Z",
          },
        ];
      },
      startFromMessage: async () => {
        throw new Error("should not start on watermark");
      },
    });
    assert.equal(result.skipped, "watermark");
    assert.equal(fetched, false);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.lastAt, "2026-09-09T17:36:00.000Z");
  });

  it("starts a session for a new fromMe @agent and ignores repeats", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-09T17:30:00.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    const hit = {
      id: "G9",
      fromMe: true,
      text: "@Agent what's next",
      at: "2026-09-09T17:36:10Z",
      chat: "Alex",
      chatId: "19:abc",
      messageType: "message",
    };
    const first = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:12.000Z"),
      fetchRecent: async (opts) => {
        assert.ok(opts.since);
        return [
          hit,
          { ...hit, fromMe: false, id: "other", text: "@agent ignore me" },
          { ...hit, id: "plain", text: "no mention" },
        ];
      },
      evaluateGuestMention: async () => ({ action: "ignore" }),
      startFromMessage: async (message) => {
        started.push(message);
        return { sessionId: "sid" };
      },
    });
    assert.equal(first.started, 1);
    assert.equal(started.length, 1);
    assert.equal(started[0].id, "G9");

    const second = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:20.000Z"),
      fetchRecent: async () => [hit],
      evaluateGuestMention: async () => ({ action: "ignore" }),
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(second.started, 0);
    assert.equal(started.length, 1);
  });

  it("starts fromMe for Chat with yourself even if fromMe was missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-14T22:20:00.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-14T22:21:30.000Z"),
      fetchRecent: async () => [
        {
          id: "notes1",
          fromMe: false,
          text: "@agent hi",
          at: "2026-09-14T22:21:24Z",
          chat: "Me",
          chatId: "48:notes",
          chatType: "oneOnOne",
          messageType: "message",
        },
      ],
      evaluateGuestMention: async () => {
        throw new Error("self-chat should not be a guest");
      },
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(result.started, 1);
    assert.equal(started[0].fromMe, true);
    assert.equal(started[0].chatId, "48:notes");
  });

  it("stays quiet when Teams is not signed in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-09T17:30:00.000Z", seenIds: [] },
      statePath
    );
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:20.000Z"),
      fetchRecent: async () => {
        throw new Error("no saved school Teams session");
      },
      startFromMessage: async () => {
        throw new Error("should not start");
      },
    });
    assert.equal(result.skipped, "not-signed-in");
    assert.equal(result.started, 0);
  });

  it("stays quiet on Teams 401", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-09T17:30:00.000Z", seenIds: [] },
      statePath
    );
    const err = new Error("Teams API 401: User is not authorized.");
    err.status = 401;
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:20.000Z"),
      fetchRecent: async () => {
        throw err;
      },
      startFromMessage: async () => {
        throw new Error("should not start");
      },
    });
    assert.equal(result.skipped, "not-signed-in");
    assert.equal(result.started, 0);
  });

  it("starts a guest Teams 1:1 and an allowlisted Class of 2028 caller", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-09T17:30:00.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    const hit = {
      id: "g1",
      fromMe: false,
      text: "@agent hi",
      at: "2026-09-09T17:36:10Z",
      chat: "Sam",
      chatId: "19:sam",
      chatType: "oneOnOne",
      messageType: "message",
      from: "Sam Classmate",
      fromEmail: "sam@school.example",
    };
    const first = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:12.000Z"),
      fetchRecent: async () => [hit],
      evaluateGuestMention: async () => ({
        action: "start",
        caller: {
          displayName: "Sam",
          slug: "",
          platform: "teams",
          model: { id: "composer-2.5", params: [{ id: "fast", value: "false" }] },
        },
      }),
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(first.started, 1);
    assert.equal(started[0].guestCaller.displayName, "Sam");

    await saveMentionState(
      { lastAt: "2026-09-09T17:40:00.000Z", seenIds: [] },
      statePath
    );
    const group = {
      ...hit,
      id: "g2",
      chatType: "group",
      chat: "Class of 2028",
      from: "Alex Rivera",
      fromEmail: "friend@school.example",
      at: "2026-09-09T17:40:10Z",
    };
    const second = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:40:12.000Z"),
      fetchRecent: async () => [group],
      evaluateGuestMention: async () => ({
        action: "start",
        caller: {
          displayName: "Alex",
          slug: "alex-rivera",
          platform: "teams",
          audience: {
            kind: "group",
            threadLabel: "Class of 2028",
            gradeWide: true,
          },
          model: { id: "composer-2.5", params: [{ id: "fast", value: "false" }] },
        },
      }),
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(second.started, 1);
    assert.equal(started.length, 2);
    assert.equal(started[1].guestCaller.displayName, "Alex");
    assert.equal(started[1].guestCaller.audience.gradeWide, true);
  });

  it("stays silent when Class of 2028 @agent is not allowlisted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-09T17:30:00.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    /** @type {object[]} */
    const limited = [];
    const group = {
      id: "blocked",
      fromMe: false,
      text: "@agent hi",
      at: "2026-09-09T17:36:10Z",
      chat: "Class of 2028",
      chatId: "19:class",
      chatType: "group",
      messageType: "message",
      from: "Sam Classmate",
      fromEmail: "sam@school.example",
    };
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-09-09T17:36:12.000Z"),
      fetchRecent: async () => [group],
      evaluateGuestMention: async () => ({ action: "ignore" }),
      deliverGuestRateLimit: async (opts) => {
        limited.push(opts);
      },
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(result.started, 0);
    assert.equal(started.length, 0);
    assert.equal(limited.length, 0);
  });

  // Alex Xu, 2026-11-12: one new @agent in a 1:1 that was quiet since
  // Nov 3 started seven sessions, one per @agent in the last 15 messages.
  // Teams returns the chat's recent messages, and the /tmp seen list had
  // been wiped by a reboot, so every old mention looked new.
  const alexChat = "19:alex_yan@unq.gbl.spaces";
  const alexOld = [
    ["1793732847329", "2026-11-03T19:07:27.329Z", "@agent tae park weber"],
    ["1793732904866", "2026-11-03T19:08:24.866Z", "@agent ayo song"],
    ["1793733019050", "2026-11-03T19:10:19.050Z", "@agent stone fridge car"],
    ["1793741079228", "2026-11-03T21:24:39.228Z", "@agent what is the sibling question?"],
    ["1793741194167", "2026-11-03T21:26:34.167Z", "@agent, slime"],
    ["1793742361873", "2026-11-03T21:46:01.873Z", "@agent other songs"],
  ].map(([id, at, text]) => ({
    id,
    at,
    text,
    fromMe: false,
    chat: "Alex Xu",
    chatId: alexChat,
    chatType: "oneOnOne",
    messageType: "message",
    from: "Alex Xu",
  }));
  const alexNew = {
    ...alexOld[0],
    id: "1794507411835",
    at: "2026-11-12T18:16:51.835Z",
    text: "@agent does Samarth Patankar have a sister?",
  };
  const guestStart = async () => ({
    action: "start",
    caller: { displayName: "Alex", slug: "", platform: "teams" },
  });

  it("old backlog in a quiet chat plus one new mention starts exactly one session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    // Fresh state after a reboot: watermark only, no seen keys.
    await saveMentionState(
      { lastAt: "2026-11-12T18:16:45.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-11-12T18:16:53.000Z"),
      fetchRecent: async () => [alexNew, ...alexOld].reverse(),
      evaluateGuestMention: guestStart,
      startFromMessage: async (message) => {
        started.push(message);
      },
      log: () => {},
    });
    assert.equal(result.started, 1);
    assert.deepEqual(started.map((m) => m.id), [alexNew.id]);
    assert.equal(result.skippedOld["before-watermark"], 6);

    // Next poll, same rows: nothing new.
    const again = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-11-12T18:17:01.000Z"),
      fetchRecent: async () => [alexNew, ...alexOld],
      evaluateGuestMention: guestStart,
      startFromMessage: async (message) => {
        started.push(message);
      },
      log: () => {},
    });
    assert.equal(again.started, 0);
    assert.equal(started.length, 1);
  });

  it("does not replay after long downtime (stale watermark)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    // Worker was down since Nov 1; old mentions are past the max age.
    await saveMentionState(
      { lastAt: "2026-11-01T00:00:00.000Z", seenIds: [] },
      statePath
    );
    const started = [];
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-11-12T18:16:53.000Z"),
      fetchRecent: async () => [...alexOld, alexNew],
      evaluateGuestMention: guestStart,
      startFromMessage: async (message) => {
        started.push(message);
      },
      log: () => {},
    });
    assert.equal(result.started, 1);
    assert.equal(started[0].id, alexNew.id);
  });

  it("ignores an edited old mention whose row time moved forward", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-11-12T18:16:45.000Z", seenIds: [] },
      statePath
    );
    const edited = { ...alexOld[3], at: "2026-11-12T18:16:50.000Z" };
    assert.equal(
      teamsMessageCreatedMs(edited),
      Date.parse("2026-11-03T21:24:39.228Z")
    );
    const started = [];
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-11-12T18:16:53.000Z"),
      fetchRecent: async () => [edited],
      evaluateGuestMention: guestStart,
      startFromMessage: async (message) => {
        started.push(message);
      },
      log: () => {},
    });
    assert.equal(result.started, 0);
    assert.equal(started.length, 0);
  });

  it("never starts a mention older than the last handled one in that chat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      {
        lastAt: "2026-11-12T18:16:45.000Z",
        seenIds: [],
        chats: { [alexChat]: "2026-11-12T18:16:44.000Z" },
      },
      statePath
    );
    const late = { ...alexNew, id: "x-late", at: "2026-11-12T18:16:40.000Z" };
    const started = [];
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-11-12T18:16:53.000Z"),
      fetchRecent: async () => [late, alexNew],
      evaluateGuestMention: guestStart,
      startFromMessage: async (message) => {
        started.push(message);
      },
      log: () => {},
    });
    assert.deepEqual(started.map((m) => m.id), [alexNew.id]);
    assert.equal(result.started, 1);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.chats[alexChat], alexNew.at);
    assert.ok(saved.seenIds.includes(`teams:${alexChat}:${alexNew.id}`));
  });

  it("keeps handled state across a restart (new process, same file)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "nested", "state.json");
    await saveMentionState(
      { lastAt: "2026-11-12T18:16:45.000Z", seenIds: [] },
      statePath
    );
    const started = [];
    const poll = (now) =>
      pollTeamsAgentMentions({
        statePath,
        now: () => new Date(now),
        fetchRecent: async () => [alexNew],
        evaluateGuestMention: guestStart,
        startFromMessage: async (message) => {
          started.push(message);
        },
        log: () => {},
      });
    await poll("2026-11-12T18:16:53.000Z");
    // Restart: worker is down ~30 s, comes back with the same file.
    await poll("2026-11-12T18:17:30.000Z");
    assert.equal(started.length, 1);
  });

  it("unsees and rewinds chat watermark when start throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    const chatId = "19:jype@thread.v2";
    await saveMentionState(
      {
        lastAt: "2026-12-01T20:00:00.000Z",
        seenIds: [],
        chats: { [chatId]: "2026-12-01T19:00:00.000Z" },
      },
      statePath
    );
    const hit = {
      id: "1796180321827",
      fromMe: false,
      text: "@agent clarify lit",
      at: "2026-12-02T02:58:41.827Z",
      chat: "JYPE",
      chatId,
      messageType: "message",
    };
    await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-12-02T03:00:00.000Z"),
      fetchRecent: async () => [hit],
      evaluateGuestMention: async () => ({
        action: "start",
        caller: { displayName: "Example Neighbor", slug: "everette" },
      }),
      startFromMessage: async () => {
        throw new Error("ETIMEDOUT");
      },
      log: () => {},
    });
    const saved = await loadMentionState(statePath);
    assert.equal(
      saved.seenIds.includes(`teams:${chatId}:${hit.id}`),
      false
    );
    assert.equal(saved.chats[chatId], "2026-12-01T19:00:00.000Z");
    assert.equal(saved.lastAt, "2026-12-02T02:59:41.827Z");

    const second = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-12-02T03:10:00.000Z"),
      fetchRecent: async () => [hit],
      evaluateGuestMention: async () => ({
        action: "start",
        caller: { displayName: "Example Neighbor", slug: "everette" },
      }),
      startFromMessage: async () => ({ ok: true }),
      log: () => {},
    });
    assert.equal(second.started, 1);
  });

  it("keeps an earlier failed start ahead of a later success in that chat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    const chatId = "19:prasham@thread.v2";
    await saveMentionState(
      {
        lastAt: "2026-12-02T03:30:00.000Z",
        seenIds: [],
        chats: { [chatId]: "2026-12-02T03:00:00.000Z" },
      },
      statePath
    );
    const first = {
      id: "1796182593673",
      fromMe: true,
      text: "@agent first",
      at: "2026-12-02T03:36:33.673Z",
      chat: "Alex",
      chatId,
      messageType: "message",
    };
    const second = {
      id: "1796182687196",
      fromMe: true,
      text: "@agent second",
      at: "2026-12-02T03:38:07.196Z",
      chat: "Alex",
      chatId,
      messageType: "message",
    };
    const started = [];
    await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-12-02T03:40:00.000Z"),
      fetchRecent: async () => [second, first],
      startFromMessage: async (message) => {
        started.push(message.id);
        if (message.id === first.id) throw new Error("ETIMEDOUT");
      },
      log: () => {},
    });
    const saved = await loadMentionState(statePath);
    assert.deepEqual(started, [first.id, second.id]);
    assert.equal(saved.seenIds.includes(`teams:${chatId}:${first.id}`), false);
    assert.equal(saved.seenIds.includes(`teams:${chatId}:${second.id}`), true);
    assert.equal(saved.chats[chatId], "2026-12-02T03:00:00.000Z");
    assert.equal(saved.lastAt, "2026-12-02T03:37:33.673Z");
  });

  it("parses a corrupt state file as empty and re-watermarks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teams-agent-"));
    const statePath = join(dir, "state.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(statePath, "{not json", "utf8");
    const result = await pollTeamsAgentMentions({
      statePath,
      now: () => new Date("2026-11-12T18:16:53.000Z"),
      fetchRecent: async () => [alexNew, ...alexOld],
      startFromMessage: async () => {
        throw new Error("should not start");
      },
    });
    assert.equal(result.skipped, "watermark");
  });
});
