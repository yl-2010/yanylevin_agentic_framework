import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VOICE_KEEP_MS,
  VOICE_TURN_NOTE,
  createVoiceDesk,
  recordingPayload,
  setVoiceThreadsProbe,
  speakableText,
  voiceSummaryLine,
  wavFromPcm,
} from "./voice-agent.js";

const YAN = "you@example.com";

function pcmWav() {
  return wavFromPcm(Buffer.alloc(3200, 1), 16000);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("speakableText", () => {
  const cases = [
    ["plain words stay as they are", "It's 9:15, C# costs $12.50. See you at 5.", "It's 9:15, C# costs $12.50. See you at 5."],
    ["list items and headings end like sentences", "## Today\n\n- **Milk**\n- Eggs!\n1. Pack\n2) Go", "Today. Milk. Eggs! Pack. Go."],
    ["a link is its label or its site", "Read [the page](https://a.com/x?y=1) or https://www.yanylevin.com/trip/day-2?x=1. Then (http://b.org) go", "Read the page or yanylevin.com. Then (b.org) go"],
    ["code is pointed to", "Run this:\n```js\nconst a = 1;\n```\nThen reload.", "Run this: The code is in the chat. Then reload."],
    ["an open code block too", "Here:\n```\nls", "Here: The code is in the chat."],
    ["a table is read by row", "| Day | Class |\n|---|:-:|\n| Mon | Calc |", "Day, Class. Mon, Calc."],
    ["a line that starts with a year keeps it", "2027. That is the year.", "2027. That is the year."],
    ["signs before a number", "It is <20%, >$5, or ~3 days.", "It is less than 20%, more than $5, or about 3 days."],
    ["nothing to say", " \n---\n", ""],
  ];
  for (const [name, raw, said] of cases) {
    it(name, () => {
      assert.equal(speakableText(raw), said);
      assert.equal(speakableText(said), said);
    });
  }

  it("takes the card's line from the first item", () => {
    assert.equal(voiceSummaryLine("- Milk\n- Eggs"), "Milk.");
  });
});

describe("voice recording desk", () => {
  let root;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "yl-voice-desk-"));
    process.env.VOICE_RECORDINGS_DIR = root;
  });

  after(async () => {
    delete process.env.VOICE_RECORDINGS_DIR;
    await rm(root, { recursive: true, force: true });
  });

  it("keeps the old voice note string for leftover hooks", () => {
    assert.match(VOICE_TURN_NOTE, /start a subagent on Opus, effort high/);
  });

  it("reads the audio file and ignores a device field", () => {
    const audio = Buffer.from("RIFFxxxxWAVE");
    const boundary = "ylvoicetest";
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`
      ),
      audio,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="device"\r\n\r\nphone\r\n--${boundary}--\r\n`
      ),
    ]);
    const payload = recordingPayload(body, `multipart/form-data; boundary=${boundary}`);
    assert.equal(payload.mime, "audio/wav");
    assert.equal(payload.bytes.toString("latin1"), audio.toString("latin1"));
    assert.equal(payload.bytes.includes(Buffer.from("phone")), false);
  });

  it("rejects an empty body and a bad type", () => {
    assert.throws(() => recordingPayload(Buffer.alloc(0), "audio/wav"), (err) => err.status === 400);
    assert.throws(
      () => recordingPayload(Buffer.from("nope"), "text/plain"),
      (err) => err.status === 415
    );
  });

  it("returns busy, then an idle card, and refuses play while busy", async () => {
    const gate = deferred();
    let routed = null;
    const desk = createVoiceDesk({
      now: () => Date.now(),
      async transcribe() {
        await gate.promise;
        return "what is due tomorrow";
      },
      async route(info) {
        routed = info;
        return { spoken: "Calc is due Friday.", summary: "Calc is due Friday.", routerId: "router-1" };
      },
      async speak() {
        return { pcm: Buffer.alloc(320, 2), sampleRate: 24000 };
      },
    });
    const posted = await desk.recording({
      email: YAN,
      bytes: pcmWav(),
      mime: "audio/wav",
    });
    assert.equal(posted.status, "busy");
    assert.ok(posted.id);
    const blocked = await desk.audio({ email: YAN, id: "missing" }).then(
      () => null,
      (err) => err
    );
    assert.equal(blocked.status, 409);
    const dismissed = await desk.dismiss({ email: YAN, id: "missing" }).then(
      () => null,
      (err) => err
    );
    assert.equal(dismissed.status, 404);
    gate.resolve();
    let state = null;
    for (let i = 0; i < 40; i += 1) {
      state = await desk.state({ email: YAN });
      if (state.status === "idle" && state.replies.length) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(state.status, "idle");
    assert.equal(state.replies.length, 1);
    assert.equal(state.replies[0].summary, "Calc is due Friday.");
    assert.equal(state.replies[0].played, false);
    assert.match(state.replies[0].audioUrl, /^api\/home\/agent\/voice\/audio\//);
    assert.equal(routed.transcript, "what is due tomorrow");
    assert.match(routed.audioPath, /\.wav$/);
    assert.equal(routed.email, YAN);
    const audio = await desk.audio({ email: YAN, id: state.replies[0].id });
    assert.equal(audio.mime, "audio/wav");
    assert.ok(audio.bytes.length > 44);
    const played = await desk.played({ email: YAN, id: state.replies[0].id });
    assert.equal(played.played, true);
    const gone = await desk.dismiss({ email: YAN, id: state.replies[0].id });
    assert.equal(gone.dismissed, true);
    const after = await desk.state({ email: YAN });
    assert.equal(after.replies.length, 0);
  });

  it("loads the narrator when a recording arrives", async () => {
    let warmed = 0;
    const desk = createVoiceDesk({
      warm: () => (warmed += 1),
      transcribe: async () => "",
      route: async () => ({}),
    });
    await desk.recording({ email: "warm-voice@example.com", bytes: pcmWav(), mime: "audio/wav" });
    assert.equal(warmed, 1);
  });

  it("adds a spoken card while the thread is still busy, then a second when it finishes", async () => {
    const email = "progress-voice@example.com";
    const gate = deferred();
    const desk = createVoiceDesk({
      now: () => Date.now(),
      async transcribe() {
        return "build the page";
      },
      async route() {
        await desk.publish({
          email,
          spoken: "Okay, I'll build the page.",
          summary: "Building the page",
        });
        await desk.publish({
          email,
          spoken: "The layout is in.",
          summary: "Layout is in",
        });
        await gate.promise;
        return {
          spoken: "Okay, the page is up.",
          summary: "Page is up",
          published: ["Okay, I'll build the page.", "The layout is in."],
          routerId: "router-progress",
        };
      },
      async speak(text) {
        return { pcm: Buffer.from(String(text)), sampleRate: 24000 };
      },
    });
    const posted = await desk.recording({
      email,
      bytes: pcmWav(),
      mime: "audio/wav",
    });
    assert.equal(posted.status, "busy");
    let mid = null;
    for (let i = 0; i < 40; i += 1) {
      mid = await desk.state({ email });
      if (mid.replies.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(mid.status, "busy");
    assert.deepEqual(
      mid.replies.map((row) => row.summary),
      ["Building the page", "Layout is in"]
    );
    const early = await desk.audio({ email, id: mid.replies[0].id });
    assert.equal(early.mime, "audio/wav");
    assert.ok(early.bytes.length > 44);
    gate.resolve();
    let state = null;
    for (let i = 0; i < 40; i += 1) {
      state = await desk.state({ email });
      if (state.status === "idle" && state.replies.length >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(state.status, "idle");
    assert.deepEqual(
      state.replies.map((row) => row.summary),
      ["Building the page", "Layout is in", "Page is up"]
    );
  });

  it("does not speak the final line again when voice_card already did", async () => {
    const email = "duplicate-voice@example.com";
    const desk = createVoiceDesk({
      now: () => Date.now(),
      async transcribe() {
        return "build the page";
      },
      async route() {
        await desk.publish({
          email,
          spoken: "Okay, the page is up.",
          summary: "Page is up",
        });
        return {
          spoken: "Okay, the page is up.",
          summary: "Page is up",
          published: ["Okay, the page is up."],
        };
      },
      async speak() {
        return { pcm: Buffer.alloc(320, 3), sampleRate: 24000 };
      },
    });
    await desk.recording({
      email,
      bytes: pcmWav(),
      mime: "audio/wav",
    });
    let state = null;
    for (let i = 0; i < 40; i += 1) {
      state = await desk.state({ email });
      if (state.status === "idle") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(state.status, "idle");
    assert.equal(state.replies.length, 1);
    assert.equal(state.replies[0].summary, "Page is up");
  });

  it("routes the next recording after handoff, before any later thread reply", async () => {
    const email = "steer-voice@example.com";
    let calls = 0;
    let secondAt = 0;
    const desk = createVoiceDesk({
      now: () => Date.now(),
      async transcribe() {
        return calls === 0 ? "write the paper about chip" : "I meant JYPE not Chip";
      },
      async route() {
        calls += 1;
        if (calls === 1) {
          return { spoken: "", summary: "", routerId: "router-steer" };
        }
        secondAt = Date.now();
        return { spoken: "Using JYPE.", summary: "Using JYPE.", routerId: "router-steer" };
      },
      async speak() {
        return { pcm: Buffer.alloc(320, 4), sampleRate: 24000 };
      },
    });
    const started = Date.now();
    await desk.recording({ email, bytes: pcmWav(), mime: "audio/wav" });
    for (let i = 0; i < 40 && calls < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(calls, 1);
    await desk.recording({ email, bytes: pcmWav(), mime: "audio/wav" });
    for (let i = 0; i < 40 && calls < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(calls, 2);
    assert.ok(secondAt >= started);
    let state = null;
    for (let i = 0; i < 40; i += 1) {
      state = await desk.state({ email });
      if (state.status === "idle" && state.replies.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(state.replies.length, 1);
    assert.equal(state.replies[0].summary, "Using JYPE.");
  });

  it("drops a recording older than 24 hours", async () => {
    const email = "old-voice@example.com";
    const dir = join(root, email);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    const stale = join(dir, "stale.wav");
    await writeFile(stale, Buffer.from("old"));
    const old = new Date(Date.now() - VOICE_KEEP_MS - 60_000);
    await utimes(stale, old, old);
    const desk = createVoiceDesk({
      now: () => Date.now(),
      async transcribe() {
        return "";
      },
      async route() {
        return { spoken: "", summary: "" };
      },
      async speak() {
        return { pcm: Buffer.alloc(0) };
      },
    });
    await desk.state({ email });
    await assert.rejects(() => stat(stale));
  });

  it("keeps agents busy while a reply wav is spoken and leaves status idle", async () => {
    const email = "speak-hold@example.com";
    const gate = deferred();
    let started = false;
    const desk = createVoiceDesk({
      now: () => Date.now(),
      threadsBusy: () => false,
      async speak() {
        started = true;
        await gate.promise;
        return { pcm: Buffer.alloc(320, 5), sampleRate: 24000 };
      },
    });
    const pending = desk.publish({
      email,
      spoken: "The page is up.",
      summary: "Page is up",
    });
    let mid = null;
    for (let i = 0; i < 40; i += 1) {
      mid = await desk.state({ email });
      if (started && mid.agents === "busy") break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(started, true);
    assert.equal(mid.status, "idle");
    assert.equal(mid.agents, "busy");
    assert.equal(mid.replies.length, 0);
    gate.resolve();
    await pending;
    const after = await desk.state({ email });
    assert.equal(after.status, "idle");
    assert.equal(after.agents, "idle");
    assert.equal(after.replies.length, 1);
  });

  it("reports agents busy from a thread probe while status stays idle", async () => {
    const email = "probe-voice@example.com";
    setVoiceThreadsProbe(() => true);
    try {
      const desk = createVoiceDesk({ now: () => Date.now() });
      const state = await desk.state({ email });
      assert.equal(state.status, "idle");
      assert.equal(state.agents, "busy");
      const quiet = createVoiceDesk({
        now: () => Date.now(),
        threadsBusy: () => false,
      });
      const overridden = await quiet.state({ email });
      assert.equal(overridden.status, "idle");
      assert.equal(overridden.agents, "idle");
    } finally {
      setVoiceThreadsProbe(() => false);
    }
  });
});
