import "./fake-senders.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAN_PHONES } from "./brain-placement-lint.js";
import {
  IMESSAGE_AGENT_EMAIL,
  loadMentionState,
  parseMentionState,
  pollIMessageAgentMentions,
  saveMentionState,
} from "./imessage-agent-mentions.js";

describe("imessage-agent-mentions poller", () => {
  it("parses empty state as no watermark", () => {
    const state = parseMentionState({});
    assert.equal(state.lastAt, "");
    assert.deepEqual(state.seenIds, []);
  });

  it("first poll only writes a watermark", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imessage-agent-"));
    const statePath = join(dir, "state.json");
    let fetched = false;
    const result = await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:36:00.000Z"),
      recentMessages: async () => {
        fetched = true;
        return [
          {
            fromMe: true,
            text: "@agent old",
            guid: "old",
            at: "2026-09-08 17:30:00",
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
    assert.equal(saved.lastAt, "2026-09-08T17:36:00.000Z");
  });

  it("starts a session for a new fromMe @agent and ignores repeats", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imessage-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-08T17:30:00.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    const hit = {
      id: 9,
      guid: "G9",
      fromMe: true,
      text: "@Agent what's next",
      at: "2026-09-08 17:36:10",
      chat: "JYPE",
      chatId: "chat123",
      handle: "+14255550100",
    };
    const first = await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:36:12.000Z"),
      recentMessages: async (opts) => {
        assert.ok(opts.since);
        assert.equal(opts.previewStills, 0);
        return [
          hit,
          { ...hit, fromMe: false, guid: "other", text: "@agent ignore me" },
          { ...hit, guid: "plain", text: "no mention" },
        ];
      },
      findChatGuid: async (q) =>
        q === "chat123" ? "iMessage;+;chat123" : "",
      evaluateGuestMention: async () => ({ action: "ignore" }),
      startFromMessage: async (message) => {
        started.push(message);
        return { sessionId: "sid" };
      },
    });
    assert.equal(first.started, 1);
    assert.equal(started.length, 1);
    assert.equal(started[0].guid, "G9");
    assert.equal(started[0].chatGuid, "iMessage;+;chat123");

    const second = await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:36:20.000Z"),
      recentMessages: async () => [hit],
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(second.started, 0);
    assert.equal(started.length, 1);
  });

  it("retries when start throws before a channel reply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imessage-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-08T17:30:00.000Z", seenIds: [] },
      statePath
    );
    let seenDuringStart = [];
    let attempts = 0;
    const hit = {
      fromMe: true,
      text: "@agent status",
      guid: "before-start",
      at: "2026-09-08 17:35:00",
      chatId: "+15555550100",
      handle: "+15555550100",
    };
    await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:36:00.000Z"),
      recentMessages: async () => [hit],
      startFromMessage: async () => {
        attempts += 1;
        const mid = await loadMentionState(statePath);
        seenDuringStart = mid.seenIds;
        throw new Error("crash during start");
      },
    });
    assert.equal(seenDuringStart.includes("guid:before-start"), true);
    const saved = await loadMentionState(statePath);
    assert.equal(saved.seenIds.includes("guid:before-start"), false);
    assert.equal(saved.lastAt, "2026-09-08T17:35:05.000Z");

    const second = await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:40:00.000Z"),
      recentMessages: async (opts) => {
        const since = Date.parse(opts.since);
        const at = Date.parse("2026-09-08T17:35:00.000Z");
        return Number.isFinite(since) && at >= since ? [hit] : [];
      },
      startFromMessage: async () => {
        attempts += 1;
      },
    });
    assert.equal(second.started, 1);
    assert.equal(attempts, 2);
  });

  it("does not advance the cursor past now when a row has a future date", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imessage-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-08T17:30:00.000Z", seenIds: [] },
      statePath
    );
    await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:36:00.000Z"),
      recentMessages: async () => [
        {
          id: 1,
          guid: "future",
          fromMe: false,
          text: "hello",
          at: "2026-09-10 07:16:00",
        },
      ],
      startFromMessage: async () => {},
    });
    const saved = await loadMentionState(statePath);
    assert.equal(saved.lastAt, "2026-09-08T17:36:00.000Z");
  });

  it("starts a guest @agent with guestCaller and rate-limits without starting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imessage-agent-"));
    const statePath = join(dir, "state.json");
    await saveMentionState(
      { lastAt: "2026-09-08T17:30:00.000Z", seenIds: [] },
      statePath
    );
    /** @type {object[]} */
    const started = [];
    /** @type {object[]} */
    const limited = [];
    const guest = {
      id: 10,
      guid: "G10",
      fromMe: false,
      text: "@agent is yan free",
      at: "2026-09-08 17:36:10",
      chat: "Sam",
      chatId: "+15555550999",
      handle: "+15555550999",
    };
    const first = await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:36:12.000Z"),
      recentMessages: async () => [guest],
      findChatGuid: async () => "iMessage;-;+15555550999",
      evaluateGuestMention: async () => ({
        action: "start",
        caller: {
          displayName: "Sam",
          slug: "",
          platform: "imessage",
          model: { id: "claude-haiku-5-5", params: [{ id: "fast", value: "false" }] },
        },
      }),
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(first.started, 1);
    assert.equal(started[0].guestCaller.displayName, "Sam");
    assert.equal(started[0].chatGuid, "iMessage;-;+15555550999");

    await saveMentionState(
      { lastAt: "2026-09-08T17:40:00.000Z", seenIds: [] },
      statePath
    );
    const blocked = {
      ...guest,
      guid: "G11",
      at: "2026-09-08 17:40:10",
    };
    const second = await pollIMessageAgentMentions({
      statePath,
      now: () => new Date("2026-09-08T17:40:12.000Z"),
      recentMessages: async () => [blocked],
      evaluateGuestMention: async () => ({
        action: "rate-limit",
        text: "Your hourly rate limit has been reached. Try again at 6:00 PM.",
      }),
      deliverGuestRateLimit: async (opts) => {
        limited.push(opts);
        return { ok: true };
      },
      startFromMessage: async (message) => {
        started.push(message);
      },
    });
    assert.equal(second.started, 0);
    assert.equal(started.length, 1);
    assert.equal(limited.length, 1);
    assert.match(limited[0].text, /hourly rate limit/);
    assert.equal(limited[0].platform, "imessage");
  });

  describe("a text Yan sends to himself", () => {
    const sent = {
      id: 20,
      guid: "SENT",
      fromMe: true,
      service: "iMessage",
      text: "@agent ping",
      at: "2026-09-08T17:36:10.000Z",
      chat: IMESSAGE_AGENT_EMAIL,
      chatId: IMESSAGE_AGENT_EMAIL,
      handle: IMESSAGE_AGENT_EMAIL,
    };
    const received = { ...sent, id: 21, guid: "RECEIVED", fromMe: false };
    // Another device's copy, saved with its own time.
    const other = { ...received, id: 22, guid: "OTHER", at: "2026-09-08T17:36:08.000Z" };

    /** Runs one poll per list of rows, 3 s apart, with the real guest check. */
    async function run(polls, opts = {}) {
      const dir = await mkdtemp(join(tmpdir(), "imessage-agent-"));
      const statePath = join(dir, "state.json");
      await saveMentionState({ lastAt: "2026-09-08T17:36:00.000Z", seenIds: [] }, statePath);
      /** @type {object[]} */
      const started = [];
      for (const [i, rows] of polls.entries()) {
        await pollIMessageAgentMentions({
          statePath,
          limitsPath: join(dir, "limits.json"),
          now: () => new Date(Date.parse("2026-09-08T17:36:12.000Z") + i * 3000),
          recentMessages: async () => rows,
          findChatGuid: async () => "",
          listContacts: async () => [
            {
              name: "Alex Example",
              first: "Alex",
              emails: IMESSAGE_AGENT_EMAIL,
              phones: [...YAN_PHONES].join(" "),
            },
            { name: "Alex Example", first: "Alex", emails: "", phones: "+14255550143" },
          ],
          // Someone with Yan's name on his contact, and no phone or email.
          people: [{ id: "people/alex-example", name: "Alex Example", fields: {} }],
          startFromMessage: async (message) => {
            started.push(message);
            if (opts.failures > 0) {
              opts.failures -= 1;
              throw new Error("not yet");
            }
          },
        });
      }
      return started;
    }

    function assertOnceAsYan(started) {
      assert.equal(started.length, 1);
      assert.equal(started[0].fromMe, true);
      assert.equal(started[0].guestCaller, undefined);
    }

    it("starts one thread as Yan, in either order and across polls", async () => {
      for (const polls of [
        [[sent, received]],
        [[received, sent]],
        [[other, received, sent]],
        [[sent], [received], [other]],
        [[received], [sent], [other]],
        [[other], [received], [sent]],
      ]) {
        assertOnceAsYan(await run(polls));
      }
    });

    it("knows his phone too", async () => {
      for (const phone of YAN_PHONES) {
        const mine = { handle: `+1${phone}`, chatId: `+1${phone}`, chat: `+1${phone}` };
        assertOnceAsYan(await run([[{ ...sent, ...mine }, { ...received, ...mine }]]));
        assertOnceAsYan(await run([[{ ...received, ...mine }]]));
      }
    });

    it("answers once, as Yan, when there are only received copies", async () => {
      assertOnceAsYan(await run([[received, other]]));
      assertOnceAsYan(await run([[other], [received]]));
    });

    it("counts rows from the same second as copies after an edit", async () => {
      assertOnceAsYan(await run([[sent], [{ ...received, text: "@agent ping, before the edit" }]]));
    });

    it("starts again when he sends the same words again", async () => {
      const again = { ...sent, id: 30, guid: "SENT2", at: "2026-09-08T17:36:14.000Z" };
      const againReceived = { ...again, id: 31, guid: "RECEIVED2", fromMe: false };
      assert.equal((await run([[sent, received], [again, againReceived]])).length, 2);
      assert.equal((await run([[received], [sent], [again, againReceived]])).length, 2);
    });

    it("still answers once after a start that failed", async () => {
      const started = await run([[sent, received], [sent, received]], { failures: 2 });
      assert.equal(started.length, 3);
    });

    it("takes no SMS as Yan's, because its sender can be faked", async () => {
      assert.equal((await run([[{ ...received, service: "SMS" }]])).length, 0);
    });

    it("starts nothing for either copy of the agent's own reply", async () => {
      const text = "I saw your @agent text.\n\n// Sent by Yan's Personal Agent";
      assert.equal((await run([[{ ...sent, text }, { ...received, text }]])).length, 0);
      assert.equal((await run([[{ ...received, text }], [{ ...sent, text }]])).length, 0);
    });

    it("keeps someone else with the same name as that person, in a DM and a group", async () => {
      const theirs = { ...received, guid: "DM", handle: "+14255550143", chatId: "+14255550143", chat: "+14255550143" };
      const group = { ...theirs, guid: "GROUP", chatId: "chat100", chat: "Example Group" };
      // The same words as Yan's, in the same second.
      const started = await run([[sent, received, theirs, group]]);
      assert.equal(started.length, 3);
      const guests = started.filter((m) => m.fromMe !== true);
      assert.deepEqual(guests.map((m) => m.guid), ["DM", "GROUP"]);
      for (const m of guests) assert.equal(m.guestCaller.slug, "alex-example");
    });
  });

});
