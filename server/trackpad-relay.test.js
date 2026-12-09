import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, after } from "node:test";
import express from "express";
import {
  attachTrackpadRelay,
  bearerOk,
  claimNext,
  enqueueJob,
  ensureToken,
  finishJob,
  macbookOnline,
  recordHeartbeat,
} from "./trackpad-relay.js";

const dir = await mkdtemp(path.join(tmpdir(), "trackpad-relay-"));
process.env.TRACKPAD_RELAY_DIR = dir;

describe("trackpad relay", { concurrency: 1 }, () => {
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects a token of the wrong length and accepts an exact match", () => {
    assert.equal(bearerOk("Bearer abc", "abcd"), false);
    assert.equal(bearerOk("Bearer secret-token-value", "secret-token-value"), true);
    assert.equal(bearerOk("", "secret-token-value"), false);
  });

  it("treats a fresh heartbeat as the MacBook being on", async () => {
    assert.equal(await macbookOnline(), false);
    await recordHeartbeat(Date.now());
    assert.equal(await macbookOnline(), true);
    await recordHeartbeat(Date.now() - 60_000);
    assert.equal(await macbookOnline(), false);
  });

  it("requires the token, then hands a wav to one claim", async () => {
    const app = express();
    app.use(express.json());
    attachTrackpadRelay(app);
    const server = await new Promise((resolve) => {
      const handle = app.listen(0, "127.0.0.1", () => resolve(handle));
    });
    const port = server.address().port;
    const token = await ensureToken();
    const base = `http://127.0.0.1:${port}`;
    try {
      const denied = await fetch(`${base}/api/trackpad-relay/heartbeat`, { method: "POST" });
      assert.equal(denied.status, 401);
      const beat = await fetch(`${base}/api/trackpad-relay/heartbeat`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(beat.status, 200);
      assert.equal(await macbookOnline(), true);

      const wav = path.join(dir, "in.wav");
      await writeFile(wav, Buffer.from("RIFFtiny"));
      const job = await enqueueJob({ wavPath: wav, maxSec: 1.5, who: "alex", tone: null });
      const next = await fetch(`${base}/api/trackpad-relay/next`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(next.status, 200);
      assert.equal(next.headers.get("x-trackpad-job"), job.id);
      assert.equal(next.headers.get("content-type"), "audio/wav");
      assert.equal(Buffer.from(await next.arrayBuffer()).toString(), "RIFFtiny");
      const empty = await claimNext();
      assert.equal(empty, null);

      const ack = await fetch(`${base}/api/trackpad-relay/ack`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ id: job.id, ok: true, result: '{"ok":true,"device":"builtin"}' }),
      });
      assert.equal(ack.status, 200);
      const done = await finishJob(job.id, true);
      assert.equal(done.state, "done");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
