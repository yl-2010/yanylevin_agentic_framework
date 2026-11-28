import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChatHistoryMessages, persistChatHistory } from "./home-chat-history.js";
import {
  VOICE_TURN_NOTE,
  VOICE_COOLDOWN_MS,
  VOICE_HEARTBEAT_MS,
  VOICE_HEARTBEAT_MISSES,
  createVoiceBook,
  parseSummaryBubbles,
} from "./voice-agent.js";

const YAN = "you@example.com";

function bookWith(overrides = {}) {
  let clock = 1_700_000_000_000;
  /** @type {{ fn: Function, at: number, cancelled: boolean }[]} */
  const timers = [];
  const session = overrides.session || { status: "idle", turnQueue: [], workingLabel: null };
  let writes = 0;
  /** @type {any} */
  let saved = null;
  const book = createVoiceBook({
    now: () => clock,
    schedule(fn, ms) {
      const row = { fn, at: clock + ms, cancelled: false };
      timers.push(row);
      return () => {
        row.cancelled = true;
      };
    },
    async startAgent() {
      return { sessionId: "voice-sess1" };
    },
    async messageAgent(_sid, _email, text) {
      overrides.heard = text;
      overrides.sends = (overrides.sends || 0) + 1;
      return { ok: true };
    },
    session: () => session,
    async sendSummary() {
      overrides.summarySends = (overrides.summarySends || 0) + 1;
      return overrides.summaryText || "not json";
    },
    async commitSummary(_call, bubbles) {
      writes += 1;
      saved = bubbles;
    },
    ...overrides.deps,
  });
  return {
    book,
    session,
    timers,
    get writes() {
      return writes;
    },
    get saved() {
      return saved;
    },
    overrides,
    setClock(ms) {
      clock = ms;
    },
    clock: () => clock,
    async flush() {
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async fireDue() {
      const due = timers.filter((row) => !row.cancelled && row.at <= clock);
      for (const row of due) {
        row.cancelled = true;
        await row.fn();
      }
    },
  };
}

describe("voice turn note", () => {
  it("tells Composer it talks and may start the hard subagent", () => {
    assert.match(VOICE_TURN_NOTE, /start the hard subagent/);
    assert.match(VOICE_TURN_NOTE, /short spoken sentences/);
    assert.match(VOICE_TURN_NOTE, /Personal Agent work/);
    assert.equal(/tool channel/i.test(VOICE_TURN_NOTE), false);
    assert.equal(/\btool\b/i.test(VOICE_TURN_NOTE), false);
    assert.equal(/checking/i.test(VOICE_TURN_NOTE), false);
    assert.equal(/one second/i.test(VOICE_TURN_NOTE), false);
  });
});

describe("live voice goes to Composer", () => {
  it("starts Composer on every utterance and does not call a local chat model", async () => {
    let localCalls = 0;
    const harness = bookWith({
      deps: {
        streamVoice() {
          localCalls += 1;
          return (async function* () {})();
        },
        streamSpoken() {
          localCalls += 1;
          return "";
        },
      },
    });
    await harness.book.start({ email: YAN, device: "phone" });
    const hello = await harness.book.utterance({
      email: YAN,
      sessionId: "voice-sess1",
      device: "phone",
      text: "move my calc homework to Friday",
      clientUtteranceId: "u-hello",
    });
    assert.equal(hello.route, "agent");
    assert.equal(hello.lines.length, 0);
    assert.equal(harness.overrides.sends, 1);
    assert.equal(localCalls, 0);
    const thanks = await harness.book.utterance({
      email: YAN,
      sessionId: "voice-sess1",
      device: "phone",
      text: "thanks",
      clientUtteranceId: "u-thanks",
    });
    assert.equal(thanks.route, "agent");
    assert.equal(harness.overrides.sends, 2);
    assert.equal(localCalls, 0);
  });

  it("speaks Composer's own sentences when the turn finishes", async () => {
    const harness = bookWith();
    await harness.book.start({ email: YAN, device: "phone" });
    const result = await harness.book.utterance({
      email: YAN,
      sessionId: "voice-sess1",
      device: "phone",
      text: "what's due tomorrow",
      clientUtteranceId: "u-hold",
    });
    assert.equal(result.route, "agent");
    assert.equal(harness.overrides.sends, 1);
    await harness.book.grokFinished({
      sessionId: "voice-sess1",
      utteranceId: "u-hold",
      content: "Calc is due tomorrow. Bring the notebook. Extra detail stays out.",
    });
    const call = harness.book.bySession.get("voice-sess1");
    const lines = call.lines.filter((row) => row.kind === "voice");
    assert.equal(lines.length, 3);
    assert.equal(lines[0].text, "Calc is due tomorrow.");
    assert.equal(lines[1].text, "Bring the notebook.");
    assert.equal(lines[2].text, "Extra detail stays out.");
    assert.equal(call.lines.some((row) => row.kind === "answer"), false);
    assert.equal(call.turns.at(-1).spoken.includes("Extra detail"), true);
    assert.equal(call.speak.length, 0);
  });
});

describe("one device and the summary wait", () => {
  it("refuses the other device until this one is dormant", async () => {
    const harness = bookWith();
    await harness.book.start({ email: YAN, device: "phone" });
    const padStart = await harness.book.start({ email: YAN, device: "pad" });
    assert.equal(padStart.claimed, false);
    assert.equal(padStart.activeDevice, "phone");
    await assert.rejects(
      harness.book.utterance({
        email: YAN,
        sessionId: "voice-sess1",
        device: "pad",
        text: "what is due",
        clientUtteranceId: "u-pad",
      }),
      (err) => err.status === 409
    );
    const blocked = await harness.book.resume({
      email: YAN,
      sessionId: "voice-sess1",
      device: "pad",
    });
    assert.equal(blocked.onOtherDevice, true);
    await harness.book.dormant({ email: YAN, sessionId: "voice-sess1", device: "phone" });
    const resumed = await harness.book.resume({
      email: YAN,
      sessionId: "voice-sess1",
      device: "pad",
    });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.activeDevice, "pad");
  });

  it("reset dormants the open call and starts a new session", async () => {
    let n = 0;
    let cancelled = "";
    const harness = bookWith({
      deps: {
        async startAgent() {
          n += 1;
          return { sessionId: `sess-${n}` };
        },
        async cancelTurn(sessionId) {
          cancelled = sessionId;
        },
      },
    });
    const first = await harness.book.start({ email: YAN, device: "phone" });
    assert.equal(first.sessionId, "sess-1");
    const second = await harness.book.reset({
      email: YAN,
      sessionId: first.sessionId,
      device: "phone",
    });
    assert.equal(second.claimed, true);
    assert.equal(second.sessionId, "sess-2");
    const old = harness.book.bySession.get("sess-1");
    assert.equal(old.dormant, true);
    assert.equal(old.activeDevice, null);
    assert.equal(cancelled, "sess-1");
    const again = await harness.book.start({ email: YAN, device: "phone" });
    assert.equal(again.sessionId, "sess-2");
  });

  it("reset with no call still starts one", async () => {
    let n = 0;
    const harness = bookWith({
      deps: {
        async startAgent() {
          n += 1;
          return { sessionId: `fresh-${n}` };
        },
      },
    });
    const started = await harness.book.reset({ email: YAN, device: "phone" });
    assert.equal(started.claimed, true);
    assert.equal(started.sessionId, "fresh-1");
  });

  it("marks the session dormant after two missed heartbeats", async () => {
    const harness = bookWith();
    await harness.book.start({ email: YAN, device: "phone" });
    const started = harness.clock();
    harness.setClock(started + VOICE_HEARTBEAT_MS * VOICE_HEARTBEAT_MISSES - 1);
    harness.book.pulse();
    assert.equal(harness.book.bySession.get("voice-sess1").dormant, false);
    harness.setClock(started + VOICE_HEARTBEAT_MS * VOICE_HEARTBEAT_MISSES);
    harness.book.pulse();
    await harness.flush();
    assert.equal(harness.book.bySession.get("voice-sess1").dormant, true);
    assert.equal(harness.book.bySession.get("voice-sess1").activeDevice, null);
  });

  it("starts the minute when the agents go idle, not when he leaves", async () => {
    const harness = bookWith();
    harness.session.status = "running";
    await harness.book.start({ email: YAN, device: "phone" });
    await harness.book.utterance({
      email: YAN,
      sessionId: "voice-sess1",
      device: "phone",
      text: "file the college mail",
      clientUtteranceId: "u-work",
    });
    await harness.book.dormant({ email: YAN, sessionId: "voice-sess1", device: "phone" });
    await harness.flush();
    assert.equal(harness.book.bySession.get("voice-sess1").cooldownDeadline, null);
    harness.session.status = "idle";
    await harness.book.grokFinished({
      sessionId: "voice-sess1",
      utteranceId: "u-work",
      content: "I filed the college mail.",
    });
    const deadline = harness.book.bySession.get("voice-sess1").cooldownDeadline;
    assert.equal(deadline, harness.clock() + VOICE_COOLDOWN_MS);
  });

  it("cancels the summary if he picks the session back up", async () => {
    const harness = bookWith();
    await harness.book.start({ email: YAN, device: "phone" });
    await harness.book.utterance({
      email: YAN,
      sessionId: "voice-sess1",
      device: "phone",
      text: "thanks",
      clientUtteranceId: "u-thanks",
    });
    await harness.book.grokFinished({
      sessionId: "voice-sess1",
      utteranceId: "u-thanks",
      content: "You're welcome.",
    });
    await harness.book.dormant({ email: YAN, sessionId: "voice-sess1", device: "phone" });
    await harness.flush();
    assert.ok(harness.book.bySession.get("voice-sess1").cooldownDeadline);
    await harness.book.resume({ email: YAN, sessionId: "voice-sess1", device: "phone" });
    harness.setClock(harness.clock() + VOICE_COOLDOWN_MS + 1000);
    await harness.fireDue();
    assert.equal(harness.writes, 0);
    assert.equal(harness.book.bySession.get("voice-sess1").summarized, false);
  });

  it("does not write the chat when the summary JSON is bad", async () => {
    const harness = bookWith({ summaryText: "sure thing" });
    await harness.book.start({ email: YAN, device: "phone" });
    await harness.book.utterance({
      email: YAN,
      sessionId: "voice-sess1",
      device: "phone",
      text: "hey",
      clientUtteranceId: "u-hey",
    });
    await harness.book.grokFinished({
      sessionId: "voice-sess1",
      utteranceId: "u-hey",
      content: "Hey.",
    });
    await harness.book.dormant({ email: YAN, sessionId: "voice-sess1", device: "phone" });
    await harness.flush();
    harness.setClock(harness.book.bySession.get("voice-sess1").cooldownDeadline);
    await harness.fireDue();
    assert.equal(harness.overrides.summarySends, 2);
    assert.equal(harness.writes, 0);
    assert.equal(harness.book.bySession.get("voice-sess1").summarized, false);
    assert.equal(harness.book.bySession.get("voice-sess1").summaryHold, true);
  });

  it("writes one summary bubble per turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "voice-summary-"));
    const bubbles = [
      { role: "user", text: "He asked to file the college mail." },
      { role: "assistant", text: "The agent filed the college mail." },
    ];
    const harness = bookWith({
      summaryText: JSON.stringify({ bubbles }),
      deps: {
        async commitSummary(call, rows) {
          await persistChatHistory({
            root,
            email: call.email,
            sessionId: call.sessionId,
            messages: rows.map((row) => ({
              role: row.role,
              content: row.text,
              at: "2026-11-27T20:00:00.000Z",
            })),
          });
        },
      },
    });
    try {
      await harness.book.start({ email: YAN, device: "phone" });
      await harness.book.utterance({
        email: YAN,
        sessionId: "voice-sess1",
        device: "phone",
        text: "thanks",
        clientUtteranceId: "u-sum",
      });
      await harness.book.grokFinished({
        sessionId: "voice-sess1",
        utteranceId: "u-sum",
        content: "Sounds good.",
      });
      await harness.flush();
      await harness.book.dormant({ email: YAN, sessionId: "voice-sess1", device: "phone" });
      await harness.flush();
      harness.setClock(harness.book.bySession.get("voice-sess1").cooldownDeadline);
      await harness.fireDue();
      const markdown = await readFile(
        join(root, "home", YAN, ".chat-history", "voice-sess1.md"),
        "utf8"
      );
      const messages = parseChatHistoryMessages(markdown);
      assert.equal(messages.length, 2);
      assert.equal(messages[0].content, bubbles[0].text);
      assert.equal(messages[1].content, bubbles[1].text);
      assert.equal(messages[1].content.includes("Okay."), false);
      assert.equal(parseSummaryBubbles("nope", [{ role: "user" }]), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
