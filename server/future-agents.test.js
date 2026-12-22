import "./fake-senders.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChatHistoryMeta } from "./home-chat-history.js";
import {
  cancelFutureAgent,
  formatPacificScheduleLabel,
  futureAgentsDir,
  cleanModelLock,
  cleanRepeatMinutes,
  formatScheduledSystemBlock,
  formatScheduledUserBubble,
  inheritListHidden,
  isQuietScheduledReply,
  futureAgentWait,
  listFutureAgentRecords,
  listUpcomingFutureAgents,
  markFutureAgentStatus,
  parseRunAt,
  readFutureAgent,
  resolveScheduleHistory,
  scheduleFutureAgent,
  scheduleListHidden,
  scheduledThreadShouldInheritHide,
  selectDueFutureAgents,
} from "./future-agents.js";
import { listChatHistory, patchChatHistoryEphemeral } from "./home-chat-history.js";

const YAN = "you@example.com";
const FRIEND = "friend@example.com";
const RUN_AT = "2026-10-13T16:35:00.000Z";
const NOW = Date.parse("2026-10-11T08:00:00.000Z");

describe("isQuietScheduledReply", () => {
  it("accepts the silence lines polls already use", () => {
    assert.equal(isQuietScheduledReply("(no update)"), true);
    assert.equal(isQuietScheduledReply("(no response)"), true);
    assert.equal(isQuietScheduledReply("(no reply)."), true);
    assert.equal(isQuietScheduledReply("  No Update  "), true);
    assert.equal(
      isQuietScheduledReply("(no update)\n\n// Sent by Yan's Personal Agent"),
      true
    );
  });

  it("still sends a real update", () => {
    assert.equal(isQuietScheduledReply("The kicker is off the injury report"), false);
    assert.equal(isQuietScheduledReply("(no update)\nHe practiced today"), false);
    assert.equal(isQuietScheduledReply(""), false);
    assert.equal(isQuietScheduledReply("Done"), false);
  });

  it("drops a comparison that ends on the quiet line", () => {
    assert.equal(
      isQuietScheduledReply(
        "Thursday's report matches the baseline. No change, so that's not worth a Teams ping.\n(no update)"
      ),
      true
    );
    assert.equal(
      isQuietScheduledReply(
        "Thursday's report matches the baseline.\n(no update)\n\n// Sent by Yan's Personal Agent"
      ),
      true
    );
  });
});

describe("parseRunAt", () => {
  it("keeps the Pacific wall time when the offset is the other one", () => {
    assert.equal(
      parseRunAt("2026-10-13T09:35:00-07:00"),
      "2026-10-13T16:35:00.000Z"
    );
    assert.equal(
      parseRunAt("2026-12-01T09:35:00-07:00"),
      "2026-12-01T17:35:00.000Z"
    );
  });
});

describe("future agent schedule", () => {
  it("formats the user bubble in Pacific time", () => {
    const bubble = formatScheduledUserBubble(
      RUN_AT,
      "Send the biology MA link in this Teams chat."
    );
    assert.equal(
      formatPacificScheduleLabel(RUN_AT),
      "Tue, Oct 13, 2026, 9:35 AM PT"
    );
    assert.equal(
      bubble,
      "Agent scheduled for Tue, Oct 13, 2026, 9:35 AM PT:\n\nSend the biology MA link in this Teams chat."
    );
  });

  it("puts a JYPE schedule in JYPE history and a personal one in that inbox", async () => {
    const root = await mkdtemp(join(tmpdir(), "future-agents-"));
    try {
      const jype = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-13T09:35:00-07:00",
        prompt: "Send the biology MA link in this Teams chat.",
        context: "Site is https://yanylevin.com/biology-ma/. Asked in JYPE Teams.",
        workspace: "jype",
        email: YAN,
        origin: { kind: "teams", chatId: "19:abc@thread.v2" },
      });
      const personalPath = join(
        root,
        "home",
        YAN,
        ".chat-history",
        `${jype.sessionId}.md`
      );
      const jypePath = join(
        root,
        "home/projects/jype/.chat-history",
        `${jype.sessionId}.md`
      );
      await assert.rejects(readFile(personalPath, "utf8"));
      const jypeText = await readFile(jypePath, "utf8");
      const meta = parseChatHistoryMeta(jypeText);
      assert.equal(meta.scheduled, true);
      assert.equal(meta.scheduledStatus, "pending");
      assert.equal(meta.workspace, "jype");
      assert.match(meta.title, /^Scheduled: /);
      assert.match(jypeText, /Send the biology MA link/);
      assert.equal(jype.history, "jype");
      assert.equal(jype.runAtLocal, "Tue, Oct 13, 2026, 9:35 AM PT");

      const personal = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Remind me to mail the form.",
        workspace: "personal",
        email: YAN,
      });
      assert.equal(personal.history, "personal");
      const own = await readFile(
        join(root, "home", YAN, ".chat-history", `${personal.sessionId}.md`),
        "utf8"
      );
      assert.match(own, /Remind me to mail the form/);
      assert.doesNotMatch(own, /^ephemeral:/m);
      await assert.rejects(
        readFile(
          join(
            root,
            "home/projects/jype/.chat-history",
            `${personal.sessionId}.md`
          ),
          "utf8"
        )
      );

      await assert.rejects(
        scheduleFutureAgent({
          root,
          now: NOW,
          runAt: "2026-10-14T15:00:00-07:00",
          prompt: "Nope.",
          workspace: "personal",
          email: FRIEND,
        })
      );

      const upcoming = await listUpcomingFutureAgents({ root });
      assert.deepEqual(
        upcoming.map((row) => row.sessionId),
        [jype.sessionId, personal.sessionId]
      );

      const block = formatScheduledSystemBlock(jype.record, { kickoff: true });
      assert.match(block, /19:abc@thread\.v2/);
      assert.match(block, /https:\/\/yanylevin\.com\/biology-ma\//);
      assert.match(block, /That time is now\. Do the task below/);

      const repeated = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T16:00:00-07:00",
        prompt: "Report the fight status in this chat.",
        workspace: "personal",
        email: YAN,
        repeatMinutes: 30,
        askedBy: { name: "Alex", kind: "dm", chat: "Alex" },
        origin: { kind: "teams", chatId: "19:dm@thread.v2", chat: "Alex" },
      });
      const stored = await readFutureAgent(repeated.sessionId, { root });
      assert.equal(stored.repeatMinutes, 30);
      assert.equal(stored.modelLock, "");
      assert.equal(cleanModelLock("composer"), "sonnet");
      assert.equal(cleanModelLock("grok-fast"), "opus");
      assert.equal(cleanModelLock("opus"), "opus");
      assert.equal(cleanModelLock("grok"), "opus");
      const pinned = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T16:05:00-07:00",
        prompt: "Check the kicker and stay on Composer.",
        workspace: "personal",
        email: YAN,
        repeatMinutes: 5,
        modelLock: "composer",
        askedBy: { name: "Alex", kind: "dm", chat: "Alex" },
        origin: { kind: "teams", chatId: "19:dm@thread.v2", chat: "Alex" },
      });
      const pinnedStored = await readFutureAgent(pinned.sessionId, { root });
      assert.equal(pinnedStored.modelLock, "sonnet");
      assert.equal(stored.askedBy.name, "Alex");
      assert.equal(stored.askedBy.kind, "dm");
      assert.equal(cleanRepeatMinutes(1), 0);
      const wake = formatScheduledSystemBlock(stored, { kickoff: true });
      assert.match(wake, /Alex asked in a private Teams DM/);
      assert.match(wake, /repeats every 30 minutes/);
      assert.match(wake, /cancel_future_agent/);
      assert.match(wake, /exactly \(no update\) or \(no response\)/);
      assert.match(wake, /does not post those lines/);
      assert.doesNotMatch(
        formatScheduledSystemBlock(stored, { kickoff: false }),
        /does not post those lines/
      );

      const canceled = await cancelFutureAgent(jype.sessionId, { root });
      assert.equal(canceled.status, "canceled");
      const hidden = parseChatHistoryMeta(await readFile(jypePath, "utf8"));
      assert.equal(hidden.visibility, "hidden");
      assert.equal(hidden.scheduledStatus, "canceled");
      const left = await listUpcomingFutureAgents({ root });
      assert.deepEqual(
        left.map((row) => row.sessionId),
        [personal.sessionId, repeated.sessionId, pinned.sessionId]
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a shown schedule listed and drops a hidden one immediately", async () => {
    const root = await mkdtemp(join(tmpdir(), "future-agents-list-hidden-"));
    try {
      const shown = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Remind me to mail the form.",
        workspace: "personal",
        email: YAN,
      });
      const shownMeta = parseChatHistoryMeta(
        await readFile(
          join(root, "home", YAN, ".chat-history", `${shown.sessionId}.md`),
          "utf8"
        )
      );
      assert.equal(shownMeta.visibility, "showing");
      assert.equal(shown.record.listHidden, false);
      const shownStored = await readFutureAgent(shown.sessionId, { root });
      assert.equal(shownStored.listHidden, false);
      const listed = await listChatHistory({
        root,
        email: YAN,
        now: new Date(NOW),
      });
      assert.equal(
        listed.some((row) => row.sessionId === shown.sessionId),
        true
      );

      const hidden = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:05:00-07:00",
        prompt: "Check the kicker and stay off the chat list.",
        workspace: "personal",
        email: YAN,
        history: "hidden",
        repeatMinutes: 5,
      });
      const hiddenMeta = parseChatHistoryMeta(
        await readFile(
          join(root, "home", YAN, ".chat-history", `${hidden.sessionId}.md`),
          "utf8"
        )
      );
      assert.equal(hiddenMeta.visibility, "hidden");
      assert.equal(hidden.record.listHidden, true);
      await markFutureAgentStatus(hidden.sessionId, "running", { root });
      const hiddenStored = await readFutureAgent(hidden.sessionId, { root });
      assert.equal(hiddenStored.listHidden, true);
      assert.equal(hiddenStored.status, "running");
      const after = await listChatHistory({
        root,
        email: YAN,
        now: new Date(NOW),
      });
      assert.equal(
        after.some((row) => row.sessionId === hidden.sessionId),
        false
      );
      const block = formatScheduledSystemBlock(hiddenStored, { kickoff: true });
      assert.match(block, /pass history hidden/);
      assert.match(block, /Do not call set_chat_list/);
      assert.doesNotMatch(
        formatScheduledSystemBlock(shownStored, { kickoff: true }),
        /pass history hidden/
      );

      const jypeHidden = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:10:00-07:00",
        prompt: "Stay off the JYPE list too.",
        workspace: "jype",
        email: YAN,
        listHidden: true,
      });
      const jypeListed = await listChatHistory({
        root,
        email: YAN,
        workspace: "jype",
        now: new Date(NOW),
      });
      assert.equal(
        jypeListed.some((row) => row.sessionId === jypeHidden.sessionId),
        false
      );

      assert.equal(resolveScheduleHistory(undefined, false), "shown");
      assert.equal(resolveScheduleHistory("", true), "hidden");
      assert.equal(resolveScheduleHistory("shown", true), "shown");
      assert.equal(resolveScheduleHistory("hidden", false), "hidden");
      assert.equal(inheritListHidden({ listHidden: false }, { listHidden: true }), true);
      assert.equal(inheritListHidden({ listHidden: true }, null), true);
      assert.equal(inheritListHidden({}, {}), false);
      assert.equal(scheduleListHidden({ history: "shown", listHidden: true }), false);
      assert.equal(scheduleListHidden({ listHidden: true }), true);
      assert.equal(scheduleListHidden({}), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("inherits the parent chat hide and keeps JYPE listed", async () => {
    const root = await mkdtemp(join(tmpdir(), "future-agents-hide-"));
    const finished = "2026-10-11T08:00:00.000Z";
    try {
      const hidden = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Text me when class ends.",
        workspace: "personal",
        email: YAN,
        ephemeral: true,
        origin: { kind: "imessage", to: "+15551212" },
      });
      const hiddenPath = join(
        root,
        "home",
        YAN,
        ".chat-history",
        `${hidden.sessionId}.md`
      );
      const hiddenText = await readFile(hiddenPath, "utf8");
      assert.match(hiddenText, /^ephemeral: true$/m);
      const hiddenRecord = await readFutureAgent(hidden.sessionId, { root });
      assert.equal(hiddenRecord?.ephemeral, true);
      await writeFile(
        hiddenPath,
        hiddenText.replace(/^updated: .+$/m, `updated: ${finished}`),
        "utf8"
      );
      const stillFresh = await listChatHistory({
        root,
        email: YAN,
        now: new Date("2026-10-11T08:09:00.000Z"),
      });
      assert.ok(stillFresh.some((row) => row.sessionId === hidden.sessionId));
      const expired = await listChatHistory({
        root,
        email: YAN,
        now: new Date("2026-10-11T08:11:00.000Z"),
      });
      assert.equal(
        expired.some((row) => row.sessionId === hidden.sessionId),
        false
      );

      const jype = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Send the link in Teams.",
        workspace: "jype",
        email: YAN,
        ephemeral: true,
        origin: { kind: "teams", chatId: "19:abc@thread.v2" },
      });
      const jypeText = await readFile(
        join(root, "home/projects/jype/.chat-history", `${jype.sessionId}.md`),
        "utf8"
      );
      assert.doesNotMatch(jypeText, /^ephemeral:/m);
      const jypeRecord = await readFutureAgent(jype.sessionId, { root });
      assert.equal(jypeRecord?.ephemeral, false);
      const jypeListed = await listChatHistory({
        root,
        email: YAN,
        workspace: "jype",
        now: new Date("2026-10-11T09:00:00.000Z"),
      });
      assert.ok(jypeListed.some((row) => row.sessionId === jype.sessionId));

      const kept = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Leave this one listed.",
        workspace: "personal",
        email: YAN,
      });
      const keptPath = join(
        root,
        "home",
        YAN,
        ".chat-history",
        `${kept.sessionId}.md`
      );
      const before = await readFile(keptPath, "utf8");
      const updated = before.match(/^updated: (\S+)/m)?.[1] || "";
      assert.equal(
        scheduledThreadShouldInheritHide(
          { workspace: "", origin: { kind: "teams" }, status: "done" },
          { visibility: "showing", messages: [{ role: "user" }] }
        ),
        true
      );
      assert.equal(
        scheduledThreadShouldInheritHide(
          { workspace: "jype", origin: { kind: "teams" }, status: "done" },
          { visibility: "showing", messages: [{ role: "user" }] }
        ),
        false
      );
      assert.equal(
        scheduledThreadShouldInheritHide(
          { workspace: "", origin: { kind: "teams" }, status: "done" },
          {
            visibility: "showing",
            messages: [{ role: "user" }, { role: "user" }],
          }
        ),
        false
      );
      assert.equal(await patchChatHistoryEphemeral({
        root,
        email: YAN,
        sessionId: kept.sessionId,
      }), true);
      const after = await readFile(keptPath, "utf8");
      assert.match(after, /^ephemeral: true$/m);
      assert.match(after, new RegExp(`^updated: ${updated}$`, "m"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("selects overdue pending jobs and crashed running jobs", () => {
    const now = Date.parse("2026-10-13T17:00:00.000Z");
    const due = selectDueFutureAgents(
      [
        { status: "pending", runAt: "2026-10-13T16:35:00.000Z", sessionId: "a" },
        { status: "pending", runAt: "2026-10-14T16:35:00.000Z", sessionId: "b" },
        { status: "running", runAt: "2026-10-13T16:35:00.000Z", sessionId: "c" },
        { status: "done", runAt: "2026-10-13T16:00:00.000Z", sessionId: "d" },
        { status: "canceled", runAt: "2026-10-12T16:00:00.000Z", sessionId: "e" },
      ],
      now
    );
    assert.deepEqual(
      due.map((row) => row.sessionId),
      ["a", "c"]
    );
    assert.deepEqual(futureAgentWait({ status: "running", runAt: "2099-01-01T00:00:00.000Z" }, now), {
      wait: 0,
      rearm: false,
    });
    const later = futureAgentWait(
      { status: "pending", runAt: "2026-10-13T18:00:00.000Z" },
      now
    );
    assert.equal(later.wait, 60 * 60 * 1000);
    assert.equal(later.rearm, false);
  });
});

describe("tiktok schedule origin", () => {
  it("keeps the chat id and source id and names sendTikTok", async () => {
    const { deliverScheduledTikTok } = await import("./future-agents.js");
    const root = await mkdtemp(join(tmpdir(), "future-tiktok-"));
    try {
      const scheduled = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Check the chat.",
        workspace: "personal",
        email: YAN,
        origin: {
          kind: "tiktok",
          chatId: "0:1:9:8",
          to: "0:1:9:8",
          key: "src-9",
          chat: "Yan",
          group: "0",
        },
      });
      const stored = await readFutureAgent(scheduled.sessionId, { root });
      assert.equal(stored.origin.kind, "tiktok");
      assert.equal(stored.origin.chatId, "0:1:9:8");
      assert.equal(stored.origin.key, "src-9");
      assert.equal(stored.origin.group, "0");
      const block = formatScheduledSystemBlock(stored, { kickoff: true });
      assert.match(block, /0:1:9:8 source src-9/);
      assert.match(block, /The server sends a real update there\. Do not send that text yourself/);
      assert.equal(
        (await deliverScheduledTikTok(stored.origin, "(no update)")).skipped,
        "quiet"
      );
      assert.equal(
        (await deliverScheduledTikTok({ chatId: "0:1:9:8" }, "hi")).skipped,
        "no-target"
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("instagram schedule origin", () => {
  it("keeps the thread id and names sendInstagram", async () => {
    const { deliverScheduledInstagram } = await import("./future-agents.js");
    const root = await mkdtemp(join(tmpdir(), "future-instagram-"));
    try {
      const scheduled = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Check the chat.",
        workspace: "personal",
        email: YAN,
        origin: {
          kind: "instagram",
          threadId: "thread-9",
          chat: "Yan",
          group: "1",
        },
      });
      const stored = await readFutureAgent(scheduled.sessionId, { root });
      assert.equal(stored.origin.kind, "instagram");
      assert.equal(stored.origin.threadId, "thread-9");
      assert.equal(stored.origin.chatId, "thread-9");
      assert.equal(stored.origin.group, "1");
      const block = formatScheduledSystemBlock(stored, { kickoff: true });
      assert.match(block, /thread-9/);
      assert.match(block, /The server sends a real update there\. Do not send that text yourself/);
      assert.equal(
        (await deliverScheduledInstagram(stored.origin, "(no update)")).skipped,
        "quiet"
      );
      assert.equal((await deliverScheduledInstagram({}, "hi")).skipped, "no-target");
      assert.equal(
        scheduledThreadShouldInheritHide(
          { workspace: "", origin: { kind: "instagram" }, status: "done" },
          { visibility: "showing", messages: [{ role: "user" }] }
        ),
        true
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("listFutureAgentRecords", () => {
  it("sees a changed, new, or deleted file, and hands out its own copies", async () => {
    const root = await mkdtemp(join(tmpdir(), "future-agents-list-"));
    try {
      const seed = await scheduleFutureAgent({
        root,
        email: YAN,
        prompt: "seed",
        runAt: RUN_AT,
        title: "Seed",
        now: NOW,
      });
      const dir = futureAgentsDir(root);
      await mkdir(dir, { recursive: true });
      const base = await readFutureAgent(seed.sessionId, { root });
      const put = (id, title) =>
        writeFile(join(dir, `${id}.json`), JSON.stringify({ ...base, sessionId: id, title }));
      const id = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      // Enough files to use the stat sweep.
      await Promise.all(Array.from({ length: 220 }, (_, i) => put(id(i), `t${i}`)));
      const titles = async () =>
        new Map((await listFutureAgentRecords({ root })).map((row) => [row.sessionId, row.title]));

      const first = await listFutureAgentRecords({ root });
      assert.equal(first.length, 221);
      for (const row of first) row.title = "written on by a caller";
      assert.equal((await titles()).get(id(3)), "t3");

      await put(id(3), "changed elsewhere");
      await put(id(500), "new");
      await rm(join(dir, `${id(4)}.json`));
      const next = await titles();
      assert.equal(next.get(id(3)), "changed elsewhere");
      assert.equal(next.get(id(500)), "new");
      assert.equal(next.has(id(4)), false);
      assert.equal(next.size, 221);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
