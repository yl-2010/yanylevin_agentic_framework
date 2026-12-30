import "./fake-senders.js";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEDULE_EFFORTS, SCHEDULE_MODELS, specForChoice } from "./chat-models.js";
import { parseChatHistoryMeta } from "./home-chat-history.js";
import {
  cancelFutureAgent,
  formatPacificScheduleLabel,
  futureAgentChoice,
  futureAgentsDir,
  cleanModelLock,
  cleanRepeatMinutes,
  formatScheduledSystemBlock,
  formatScheduledUserBubble,
  isQuietScheduledReply,
  futureAgentWait,
  listFutureAgentRecords,
  listUpcomingFutureAgents,
  markFutureAgentStatus,
  parseRunAt,
  publicFutureAgentEntry,
  readFutureAgent,
  resolveScheduleHistory,
  scheduleFutureAgent,
  scheduleKeepHidden,
  scheduleListHidden,
  selectDueFutureAgents,
  updateFutureAgent,
} from "./future-agents.js";
import { guestTurnModelSpec, scheduledAgentModelSpec } from "./personal-agent.js";
import { listChatHistory } from "./home-chat-history.js";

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

  it("keeps a personal schedule hidden after its run starts unless it was asked to be shown", async () => {
    const root = await mkdtemp(join(tmpdir(), "future-agents-list-hidden-"));
    try {
      const shown = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Remind me to mail the form.",
        workspace: "personal",
        email: YAN,
        history: "shown",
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
      const listed = async () =>
        (await listChatHistory({ root, email: YAN, now: new Date(NOW) })).some(
          (row) => row.sessionId === shown.sessionId
        );
      assert.equal(await listed(), false);
      await markFutureAgentStatus(shown.sessionId, "running", { root });
      assert.equal(await listed(), true);

      const hidden = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:05:00-07:00",
        prompt: "Check the kicker and stay off the chat list.",
        workspace: "personal",
        email: YAN,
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
      assert.match(block, /repeats more than once a day, so its threads are never in the web and app chat list/);
      assert.match(formatScheduledSystemBlock({ ...hiddenStored, repeatMinutes: 1440 }, { kickoff: true }), /chat list only during its run and for 10 minutes after/);
      assert.doesNotMatch(block, /history hidden/);
      assert.equal(hiddenMeta.keepHidden, false);
      assert.doesNotMatch(
        formatScheduledSystemBlock(shownStored, { kickoff: true }),
        /chat list/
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
      assert.equal(scheduleKeepHidden({}), false);
      assert.equal(scheduleKeepHidden({ listHidden: true }), false);
      assert.equal(scheduleKeepHidden({ listHidden: true, workspace: "jype" }), true);
      assert.equal(scheduleKeepHidden({ history: "hidden" }), true);
      assert.equal(scheduleKeepHidden({ history: "shown", keepHidden: true }), false);
      assert.equal(scheduleKeepHidden({ keepHidden: true }), true);
      assert.equal(scheduleListHidden({ history: "shown", listHidden: true }), false);
      assert.equal(scheduleListHidden({ listHidden: true }), true);
      assert.equal(scheduleListHidden({}), true);
      assert.equal(scheduleListHidden({ workspace: "personal", listHidden: false }), false);
      assert.equal(scheduleListHidden({ workspace: "jype" }), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("hides a schedule from a personal mention with no 10-minute window, and keeps JYPE listed", async () => {
    const root = await mkdtemp(join(tmpdir(), "future-agents-hide-"));
    try {
      const hidden = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Text me when class ends.",
        workspace: "personal",
        email: YAN,
        origin: { kind: "imessage", to: "+15551212" },
      });
      const shown = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Text me when class ends, and keep it on my list.",
        workspace: "personal",
        email: YAN,
        history: "shown",
        origin: { kind: "imessage", to: "+15551212" },
      });
      const listedIds = async (now) =>
        (await listChatHistory({ root, email: YAN, now, workingIds: [hidden.sessionId] })).map(
          (row) => row.sessionId
        );
      assert.deepEqual(await listedIds(new Date()), []);
      for (const { sessionId } of [hidden, shown]) await markFutureAgentStatus(sessionId, "running", { root });
      assert.deepEqual(await listedIds(new Date()), [shown.sessionId]);
      assert.deepEqual(await listedIds(new Date(Date.now() + 60 * 60 * 1000)), [shown.sessionId]);
      const jype = await scheduleFutureAgent({
        root,
        now: NOW,
        runAt: "2026-10-14T15:00:00-07:00",
        prompt: "Send the link in Teams.",
        workspace: "jype",
        email: YAN,
        origin: { kind: "teams", chatId: "19:abc@thread.v2" },
      });
      const jypeText = await readFile(
        join(root, "home/projects/jype/.chat-history", `${jype.sessionId}.md`),
        "utf8"
      );
      assert.doesNotMatch(jypeText, /^ephemeral:/m);
      const jypeListed = async () =>
        (
          await listChatHistory({ root, email: YAN, workspace: "jype", now: new Date("2026-10-11T09:00:00.000Z") })
        ).some((row) => row.sessionId === jype.sessionId);
      assert.equal(await jypeListed(), false);
      await markFutureAgentStatus(jype.sessionId, "running", { root });
      assert.equal(await jypeListed(), true);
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the model of a scheduled agent", () => {
  /** @type {string} */
  let root;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "future-agents-model-"));
  });
  after(() => rm(root, { recursive: true, force: true }));
  const add = (more) => scheduleFutureAgent({ root, now: NOW, runAt: RUN_AT, prompt: "check", email: YAN, ...more });
  const stored = (sid) => readFutureAgent(sid, { root });
  const effortOf = (spec) => spec.params.find((p) => p.id === "effort").value;

  it("takes every model at every effort, and keeps both in the record and the chat file", async () => {
    assert.deepEqual(SCHEDULE_MODELS, ["haiku", "sonnet", "opus", "fable"]);
    for (const model of SCHEDULE_MODELS) {
      for (const effort of SCHEDULE_EFFORTS) {
        const { sessionId } = await add({ model, effort });
        const record = await stored(sessionId);
        assert.deepEqual(futureAgentChoice(record), { model, effort });
        const spec = scheduledAgentModelSpec(record);
        assert.match(spec.id, new RegExp(`^claude-${model}-`));
        assert.equal(effortOf(spec), effort);
        // A later message in that chat stays on it, also after a restart.
        assert.deepEqual(guestTurnModelSpec({ modelLock: parseChatHistoryMeta(`# x\n\nmodelLock: ${record.modelLock}\n`).modelLock }, false), spec);
      }
    }
  });

  it("stays on Sonnet medium when nobody names one, and reads older records", async () => {
    const plain = await add({});
    assert.equal(plain.record.modelLock, "");
    assert.match(plain.model, /^Sonnet .*, Medium$/);
    const choice = (modelLock) => futureAgentChoice({ modelLock });
    assert.deepEqual(choice(""), { model: "sonnet", effort: "medium" });
    assert.deepEqual(choice("sonnet"), { model: "sonnet", effort: "medium" });
    assert.deepEqual(choice("opus"), { model: "opus", effort: "high" });
    // From before fast mode was removed.
    assert.deepEqual(choice("fable:high:fast"), { model: "fable", effort: "high" });
    assert.equal(parseChatHistoryMeta("# x\n\nmodelLock: fable:high:fast\n").modelLock, "fable:high");
    assert.deepEqual(futureAgentChoice((await add({ effort: "low" })).record), { model: "sonnet", effort: "low" });
    assert.deepEqual(futureAgentChoice((await add({ model: "opus" })).record), { model: "opus", effort: "high" });
    const full = specForChoice({ model: "haiku", effort: "low" }).id;
    assert.equal((await add({ model: full, effort: "low" })).record.modelLock, "haiku:low");
  });

  it("tells the dashboard the model and effort the run will use", () => {
    const label = (modelLock) => publicFutureAgentEntry({ modelLock }).model;
    const nameOf = (modelLock) => {
      const [, family, ...version] = scheduledAgentModelSpec({ modelLock }).id.split("-");
      return `${family[0].toUpperCase()}${family.slice(1)} ${version.join(".")}`;
    };
    assert.equal(label(""), `${nameOf("")}, Medium`);
    assert.equal(label("opus"), `${nameOf("opus")}, High`);
    assert.equal(label("haiku:low"), `${nameOf("haiku:low")}, Low`);
    assert.equal(label("fable:xhigh"), `${nameOf("fable:xhigh")}, Extra High`);
    // The run fails on this one, so no model is made up for it.
    assert.equal(label("gpt:low"), "unknown: gpt:low");
  });

  it("refuses an unknown model or effort by name, and never runs another one for it", async () => {
    await assert.rejects(add({ model: "gpt" }), /Unknown model "gpt"\. Use one of: haiku, sonnet, opus, fable/);
    await assert.rejects(add({ model: "claude-haiku-4-5" }), /Unknown model/);
    await assert.rejects(add({ model: "haiku", effort: "tiny" }), /Unknown effort "tiny"/);
    assert.throws(() => scheduledAgentModelSpec({ modelLock: "gpt:low" }), /Unknown model "gpt:low"/);
  });

  it("changes the model, the effort, or the repeat of one that has not finished", async () => {
    const { sessionId } = await add({ modelLock: "sonnet", context: "keep me", origin: { kind: "teams", chatId: "19:dm@thread.v2" }, repeatMinutes: 30 });
    const before = await stored(sessionId);
    const result = await updateFutureAgent(sessionId, { model: "haiku", effort: "low", repeatMinutes: 5 }, { root });
    assert.match(result.model, /^Haiku .*, Low$/);
    assert.deepEqual(await stored(sessionId), { ...before, modelLock: "haiku:low", repeatMinutes: 5 });
    await updateFutureAgent(sessionId, { effort: "max" }, { root });
    assert.equal((await stored(sessionId)).modelLock, "haiku:max");
    await updateFutureAgent(sessionId, { model: "fable" }, { root });
    assert.equal((await stored(sessionId)).modelLock, "fable:high");
    await updateFutureAgent(sessionId, { repeatMinutes: 0 }, { root });
    assert.equal((await stored(sessionId)).repeatMinutes, 0);

    await assert.rejects(updateFutureAgent(sessionId, { repeatMinutes: 2 }, { root }), /5 to 10080/);
    await assert.rejects(updateFutureAgent(sessionId, {}, { root }), /nothing to change/);
    await assert.rejects(updateFutureAgent("missing", { model: "haiku" }, { root }), /not found/);
    await markFutureAgentStatus(sessionId, "done", { root });
    await assert.rejects(updateFutureAgent(sessionId, { model: "haiku" }, { root }), /cannot change a done agent/);
  });

  it("hands the stored model to the next run of a repeat", async () => {
    const first = await add({ model: "haiku", effort: "low", repeatMinutes: 5 });
    const next = await add({ modelLock: (await stored(first.sessionId)).modelLock, repeatMinutes: 5 });
    assert.equal((await stored(next.sessionId)).modelLock, "haiku:low");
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

describe("a hidden future agent", () => {
  const NEXT = /If you schedule another future agent that carries on this task, hide it too: pass history hidden/;
  /** @param {(root: string, make: (more?: object) => Promise<any>) => Promise<void>} fn */
  const inRoot = async (fn) => {
    const root = await mkdtemp(join(tmpdir(), "future-hidden-"));
    try {
      await fn(root, (more = {}) =>
        scheduleFutureAgent({
          root, runAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(), prompt: "Check the score.", workspace: "personal", email: YAN, ...more,
        })
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it("is told to hide the next one it schedules, and any other is not", () =>
    inRoot(async (root, make) => {
      const text = async (more, opts = { kickoff: true }) =>
        formatScheduledSystemBlock(await readFutureAgent((await make(more)).sessionId, { root }), opts);
      assert.match(await text({ history: "hidden" }), NEXT);
      assert.match(await text({ history: "hidden" }, {}), NEXT);
      assert.match(await text({ history: "hidden", workspace: "jype" }), NEXT);
      assert.doesNotMatch(await text({ history: "hidden" }), /this repeat stay hidden/);
      assert.match(await text({ history: "hidden", repeatMinutes: 5 }), /this repeat stay hidden by themselves/);
      // How often it runs decides nothing here. The agent that schedules it does.
      for (const more of [{}, { repeatMinutes: 5 }, { history: "shown" }, { workspace: "jype" }]) {
        assert.doesNotMatch(await text(more), NEXT);
      }
    }));

  it("can be set, seen and taken back on one that waits", () =>
    inRoot(async (root, make) => {
      const { sessionId, hidden } = await make({ repeatMinutes: 5 });
      assert.equal(hidden, false);
      const file = join(root, "home", YAN, ".chat-history", `${sessionId}.md`);
      const state = async () => {
        const record = await readFutureAgent(sessionId, { root });
        const meta = parseChatHistoryMeta(await readFile(file, "utf8"));
        assert.equal(meta.keepHidden, record.keepHidden);
        assert.equal(publicFutureAgentEntry(record).hidden, record.keepHidden);
        return [record.keepHidden, record.listHidden, meta.visibility, record.repeatMinutes];
      };
      assert.equal((await updateFutureAgent(sessionId, { history: "hidden" }, { root })).hidden, true);
      assert.deepEqual(await state(), [true, true, "hidden", 5]);
      await updateFutureAgent(sessionId, { model: "haiku" }, { root });
      assert.deepEqual(await state(), [true, true, "hidden", 5]);
      await updateFutureAgent(sessionId, { history: "shown" }, { root });
      assert.deepEqual(await state(), [false, false, "showing", 5]);
      await updateFutureAgent(sessionId, { history: "default" }, { root });
      assert.deepEqual(await state(), [false, true, "hidden", 5]);
      await assert.rejects(updateFutureAgent(sessionId, { history: "never" }, { root }), /history must be/);
    }));
});
