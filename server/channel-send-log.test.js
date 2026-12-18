import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelHadSend, channelSendLogHas, recordChannelSend } from "./channel-send-log.js";

describe("channel send log", () => {
  it("matches a send to the same chat after the turn started", () => {
    const raw = [
      JSON.stringify({
        at: "2026-12-09T06:20:00.000Z",
        kind: "teams",
        ids: ["19:old"],
      }),
      JSON.stringify({
        at: "2026-12-09T06:26:00.000Z",
        kind: "teams",
        ids: ["19:prasham", "Alex Rivera"],
      }),
      JSON.stringify({
        at: "2026-12-09T06:26:30.000Z",
        kind: "imessage",
        ids: ["+14255550100"],
      }),
    ].join("\n");
    const since = Date.parse("2026-12-09T06:25:00.000Z");
    assert.equal(
      channelSendLogHas(raw, since, "teams", new Set(["19:prasham"])),
      true
    );
    assert.equal(
      channelSendLogHas(raw, since, "teams", new Set(["19:old"])),
      false
    );
    assert.equal(
      channelSendLogHas(raw, since, "teams", new Set(["+14255550100"])),
      false
    );
    assert.equal(channelSendLogHas(raw, 0, "teams", new Set(["19:prasham"])), false);
  });

  it("writes a line the next check can see", async () => {
    const dir = await mkdtemp(join(tmpdir(), "channel-send-"));
    const path = join(dir, "sends.jsonl");
    const since = Date.now();
    assert.equal(await recordChannelSend({ kind: "", ids: ["19:x"], path }), false);
    assert.equal(await recordChannelSend({ kind: "teams", ids: ["x"], path }), false);
    assert.equal(
      await recordChannelSend({ kind: "teams", ids: ["19:prasham"], path }),
      true
    );
    assert.equal(
      await channelHadSend({
        kind: "teams",
        ids: ["19:prasham"],
        sinceMs: since,
        path,
      }),
      true
    );
    assert.equal(
      await channelHadSend({
        kind: "imessage",
        ids: ["19:prasham"],
        sinceMs: since,
        path,
      }),
      false
    );
    assert.equal(
      await recordChannelSend({ kind: "instagram", ids: ["th-ada-1"], path }),
      true
    );
    assert.equal(
      await channelHadSend({
        kind: "instagram",
        ids: ["th-ada-1"],
        sinceMs: since,
        path,
      }),
      true
    );
    assert.equal(
      await channelHadSend({
        kind: "teams",
        ids: ["th-ada-1"],
        sinceMs: since,
        path,
      }),
      false
    );
  });
});
