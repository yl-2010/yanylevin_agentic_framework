import "./fake-senders.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  LOOKBACK_MS,
  loadMentionState,
  pollInstagramAgentMentions,
  saveMentionState,
} from "./instagram-agent-mentions.js";

const NOW = () => new Date("2026-12-17T20:02:00.000Z");
const WATERMARK = "2026-12-17T20:00:00.000Z";

async function tempState() {
  const dir = await mkdtemp(join(tmpdir(), "instagram-agent-"));
  return join(dir, "state.json");
}

describe("instagram-agent-mentions poller", () => {
  it("first poll only writes a watermark", async () => {
    const statePath = await tempState();
    const result = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => {
        throw new Error("session should not load on the first poll");
      },
      recentMessages: async () => {
        throw new Error("should not read on the first poll");
      },
      startFromMessage: async () => {
        throw new Error("should not start on watermark");
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.skipped, "watermark");
    assert.equal(result.started, 0);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.lastAt, "2026-12-17T20:02:00.000Z");
    assert.deepEqual(saved.seenIds, []);
    const names = await readdir(dirname(statePath));
    assert.equal(names.some((name) => name.endsWith(".tmp")), false);
  });

  it("returns no-session without throwing or reading when login is missing", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    const missing = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: false, reason: "logged-out" }),
      recentMessages: async () => {
        throw new Error("should not read");
      },
    });
    assert.equal(missing.ok, true);
    assert.equal(missing.skipped, "no-session");
    assert.equal(missing.started, 0);
    const thrown = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => {
        throw new Error("session file missing");
      },
      recentMessages: async () => {
        throw new Error("should not read");
      },
    });
    assert.equal(thrown.skipped, "no-session");
    const saved = await loadMentionState(statePath);
    assert.equal(saved.lastAt, WATERMARK);
  });

  it("ignores an unknown guest and does not start", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    let started = 0;
    const result = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      people: [],
      limitsPath: join(statePath, "..", "limits.json"),
      recentMessages: async () => [
        {
          id: "unk",
          at: "2026-12-17T20:01:00.000Z",
          text: "@agent hello",
          fromMe: false,
          handle: "stranger",
          chatId: "dm-unk",
          threadId: "th-unk",
          group: false,
        },
      ],
      evaluateGuestMention: async () => ({ action: "ignore" }),
      startFromMessage: async () => {
        started += 1;
      },
    });
    assert.equal(result.started, 0);
    assert.equal(started, 0);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.seenIds.includes("id:unk"), true);
  });

  it("does not keep an unidentified guest seen, then starts once the sender is known", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    const hit = {
      id: "blank",
      at: "2026-12-17T20:01:05.000Z",
      text: "@agent hello",
      fromMe: false,
      handle: "",
      senderId: "",
      chatId: "dm-1",
      threadId: "th-1",
      group: false,
    };
    let starts = 0;
    const first = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [hit],
      evaluateGuestMention: async () => ({ action: "ignore" }),
      startFromMessage: async () => {
        starts += 1;
      },
    });
    assert.equal(first.started, 0);
    assert.equal(starts, 0);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.seenIds.includes("id:blank"), false);

    const second = await pollInstagramAgentMentions({
      statePath,
      now: () => new Date("2026-12-17T20:04:00.000Z"),
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [{ ...hit, handle: "ada", senderId: "222" }],
      evaluateGuestMention: async (opts) => {
        assert.equal(opts.message.handle, "ada");
        return { action: "start", caller: { displayName: "Ada", slug: "ada" } };
      },
      startFromMessage: async () => {
        starts += 1;
      },
    });
    assert.equal(second.started, 1);
    assert.equal(starts, 1);
    const after = await loadMentionState(statePath);
    assert.equal(after.seenIds.includes("id:blank"), true);
  });

  it("rate-limits a guest without starting", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    /** @type {object[]} */
    const limited = [];
    let started = 0;
    const result = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [
        {
          id: "cap",
          at: "2026-12-17T20:01:10.000Z",
          text: "@agent again",
          fromMe: false,
          handle: "ada",
          chatId: "dm-1",
          threadId: "th-1",
          group: false,
        },
      ],
      evaluateGuestMention: async () => ({
        action: "rate-limit",
        text: "Your hourly rate limit has been reached. Try again at 6:00 PM.",
      }),
      deliverGuestRateLimit: async (opts) => {
        limited.push(opts);
        return { ok: true };
      },
      startFromMessage: async () => {
        started += 1;
      },
    });
    assert.equal(result.started, 0);
    assert.equal(started, 0);
    assert.equal(limited.length, 1);
    assert.equal(limited[0].platform, "instagram");
    assert.match(limited[0].text, /hourly rate limit/);
    assert.equal(limited[0].message.id, "cap");
  });

  it("starts a group mention with guestCaller", async () => {
    const statePath = await tempState();
    const limitsPath = join(statePath, "..", "limits.json");
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    /** @type {object[]} */
    const started = [];
    const people = [{ slug: "ada" }];
    const caller = { displayName: "Ada", slug: "ada", platform: "instagram" };
    const result = await pollInstagramAgentMentions({
      statePath,
      limitsPath,
      people,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async (opts) => {
        assert.equal(opts.limit, 40);
        assert.ok(opts.since);
        return [
          {
            id: "g1",
            at: "2026-12-17T20:01:20.000Z",
            text: "@agent what time",
            fromMe: false,
            handle: "ada",
            senderId: "s1",
            chatId: "chat-9",
            chat: "Notes",
            group: true,
            threadId: "th-9",
          },
        ];
      },
      evaluateGuestMention: async (opts) => {
        assert.equal(opts.platform, "instagram");
        assert.equal(opts.statePath, limitsPath);
        assert.equal(opts.people, people);
        assert.equal(opts.message.chatId, "chat-9");
        assert.equal(opts.message.threadId, "th-9");
        assert.ok(opts.now instanceof Date);
        return { action: "start", caller };
      },
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(result.started, 1);
    assert.equal(started.length, 1);
    assert.equal(started[0].group, true);
    assert.equal(started[0].guestCaller, caller);
    assert.equal(started[0].chatId, "chat-9");
    assert.equal(started[0].threadId, "th-9");
  });

  it("starts fromMe without asking the guest gate", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    /** @type {object[]} */
    const started = [];
    const result = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [
        {
          id: "me",
          at: "2026-12-17T20:01:30.000Z",
          text: "@Agent what's next",
          fromMe: true,
          handle: "yan",
          chatId: "dm-yan",
          threadId: "th-me",
          group: false,
        },
      ],
      evaluateGuestMention: async () => {
        throw new Error("fromMe should not reach the guest gate");
      },
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(result.started, 1);
    assert.equal(started.length, 1);
    assert.equal(started[0].fromMe, true);
    assert.equal(started[0].guestCaller, undefined);
    assert.equal(started[0].id, "me");
  });

  it("does not start the agent's own footer", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    let started = 0;
    const result = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [
        {
          id: "foot",
          at: "2026-12-17T20:01:40.000Z",
          text: "On it\n\n// Sent by Yan's Personal Agent",
          fromMe: true,
          chatId: "dm-yan",
          threadId: "th-foot",
        },
      ],
      startFromMessage: async () => {
        started += 1;
      },
    });
    assert.equal(result.started, 0);
    assert.equal(started, 0);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.seenIds.includes("id:foot"), false);
  });

  it("drops a failed start from seen and does not move the watermark past it", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
    let seenDuringStart = [];
    let attempts = 0;
    const hit = {
      id: "retry",
      at: "2026-12-17T20:01:00.000Z",
      text: "@agent status",
      fromMe: true,
      chatId: "dm-yan",
      threadId: "th-retry",
      group: false,
    };
    const first = await pollInstagramAgentMentions({
      statePath,
      now: NOW,
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [hit],
      startFromMessage: async () => {
        attempts += 1;
        const mid = await loadMentionState(statePath);
        seenDuringStart = mid.seenIds;
        throw new Error("crash during start");
      },
    });
    assert.equal(first.started, 0);
    assert.equal(seenDuringStart.includes("id:retry"), true);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.seenIds.includes("id:retry"), false);
    assert.equal(saved.lastAt, "2026-12-17T20:01:05.000Z");

    const second = await pollInstagramAgentMentions({
      statePath,
      now: () => new Date("2026-12-17T20:10:00.000Z"),
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async (opts) => {
        const since = Date.parse(opts.since);
        const at = Date.parse(hit.at);
        return Number.isFinite(since) && at >= since ? [hit] : [];
      },
      startFromMessage: async () => {
        attempts += 1;
      },
    });
    assert.equal(second.started, 1);
    assert.equal(attempts, 2);
    const after = await loadMentionState(statePath);
    assert.equal(after.seenIds.includes("id:retry"), true);
  });

  it("starts a recent unanswered mention the watermark already passed", async () => {
    const statePath = await tempState();
    const watermark = "2026-12-17T20:00:00.000Z";
    await saveMentionState({ lastAt: watermark, seenIds: [] }, statePath);
    let since = "";
    /** @type {string[]} */
    const started = [];
    const result = await pollInstagramAgentMentions({
      statePath,
      now: () => new Date("2026-12-17T20:20:00.000Z"),
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async (opts) => {
        since = String(opts.since || "");
        return [
          {
            id: "late",
            at: "2026-12-17T19:50:00.000Z",
            text: "@agent still there",
            fromMe: true,
            threadId: "th",
            chatId: "th",
            group: true,
          },
        ];
      },
      evaluateGuestMention: async () => {
        throw new Error("fromMe should not reach the guest gate");
      },
      startFromMessage: async (message) => {
        started.push(message.id);
      },
    });
    assert.equal(result.started, 1);
    assert.deepEqual(started, ["late"]);
    assert.ok(Date.parse(since) <= Date.parse(watermark) - LOOKBACK_MS);
  });

  it("does not replay a mention older than the lookback", async () => {
    const statePath = await tempState();
    await saveMentionState({ lastAt: "2026-12-17T20:00:00.000Z", seenIds: [] }, statePath);
    let started = 0;
    const result = await pollInstagramAgentMentions({
      statePath,
      now: () => new Date("2026-12-17T20:20:00.000Z"),
      loadInstagramSession: async () => ({ ok: true }),
      recentMessages: async () => [
        {
          id: "old",
          at: "2026-12-17T17:00:00.000Z",
          text: "@agent ancient",
          fromMe: true,
          threadId: "th",
          chatId: "th",
        },
      ],
      startFromMessage: async () => {
        started += 1;
      },
    });
    assert.equal(result.started, 0);
    assert.equal(started, 0);
  });
});
