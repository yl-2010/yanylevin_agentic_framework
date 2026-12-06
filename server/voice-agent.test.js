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
    assert.match(VOICE_TURN_NOTE, /start the hard subagent/);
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
        return { spoken: "Calc is due Friday.", summary: "Calc is due Friday.", orchestratorId: "orch-1" };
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
});
