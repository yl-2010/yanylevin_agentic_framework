import "./fake-senders.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { pollIMessageAgentMentions, saveMentionState } from "./imessage-agent-mentions.js";
import { mentionTick } from "./mention-tick.js";

it("starts each waiting mention once when the first poll after a restart is slow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mention-tick-"));
  const statePath = join(dir, "state.json");
  await saveMentionState({ lastAt: "2026-12-17T20:00:00.000Z", seenIds: [] }, statePath);
  const rows = ["m1", "m2"].map((id, i) => ({
    guid: id, at: `2026-12-17T20:01:${i}0.000Z`, text: `@agent hi ${id}`, fromMe: true, chat: "Example", chatId: "chat1", chatGuid: "iMessage;+;chat1", service: "iMessage",
  }));
  const starts = [];
  let open;
  const slow = new Promise((resolve) => (open = resolve));
  const tick = mentionTick(
    () =>
      pollIMessageAgentMentions({
        statePath,
        now: () => new Date("2026-12-17T20:02:00.000Z"),
        recentMessages: async () => rows,
        startFromMessage: async (message) => {
          starts.push(message.guid);
          if (message.guid === "m1") await slow;
        },
      }),
    "test"
  );
  const first = tick();
  while (!starts.length) await new Promise((resolve) => setTimeout(resolve, 5));
  // The next tick, 8 seconds later, while the first mention still starts.
  const second = tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  open();
  await Promise.all([first, second]);
  await tick();
  assert.deepEqual(starts, ["m1", "m2"]);
  await rm(dir, { recursive: true, force: true });
});

it("goes on after a poll that failed", async (t) => {
  t.mock.method(console, "error", () => {});
  let polls = 0;
  const tick = mentionTick(async () => {
    polls += 1;
    throw new Error("offline");
  }, "test");
  await tick();
  await tick();
  assert.equal(polls, 2);
});
