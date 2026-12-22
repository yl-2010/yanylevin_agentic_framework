import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadTikTokSession, requireTikTokSession } from "./tiktok-session.js";

describe("tiktok session", () => {
  it("stays closed until session id, uid, and device id are all set", () => {
    const empty = loadTikTokSession({});
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, "Missing TIKTOK_SESSIONID, TIKTOK_UID, TIKTOK_DEVICE_ID");
    assert.equal(empty.cookie, "");
    assert.equal(empty.base, "https://im-api.tiktok.com");

    const partial = loadTikTokSession({
      TIKTOK_SESSIONID: "  sid  ",
      TIKTOK_UID: "",
      TIKTOK_DEVICE_ID: "dev",
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.reason, "Missing TIKTOK_UID");
    assert.equal(partial.sessionId, "sid");
    assert.equal(partial.cookie, "sessionid=sid");
  });

  it("builds the cookie from the pieces that exist", () => {
    const session = loadTikTokSession({
      TIKTOK_SESSIONID: "sid",
      TIKTOK_UID: "111",
      TIKTOK_DEVICE_ID: "222",
      TIKTOK_MS_TOKEN: "ms",
      TIKTOK_VERIFY_FP: "fp",
      TIKTOK_IM_BASE: "https://im-api.tiktok.com/",
    });
    assert.equal(session.ok, true);
    assert.equal(session.reason, "");
    assert.equal(session.uid, "111");
    assert.equal(session.deviceId, "222");
    assert.equal(session.msToken, "ms");
    assert.equal(session.verifyFp, "fp");
    assert.equal(session.cookie, "sessionid=sid; msToken=ms; s_v_web_id=fp");
    assert.equal(session.base, "https://im-api.tiktok.com");
    assert.equal(requireTikTokSession(session), session);
  });

  it("keeps a full cookie and a custom host when those are set", () => {
    const session = loadTikTokSession({
      TIKTOK_SESSIONID: "sid",
      TIKTOK_UID: "111",
      TIKTOK_DEVICE_ID: "222",
      TIKTOK_COOKIE: "sessionid=other; extra=1",
      TIKTOK_IM_BASE: "https://im.example/",
    });
    assert.equal(session.ok, true);
    assert.equal(session.cookie, "sessionid=other; extra=1");
    assert.equal(session.base, "https://im.example");
    assert.equal(session.msToken, "");
    assert.equal(session.verifyFp, "");
  });

  it("lets the session file replace a cookie that env would cut off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tiktok-session-"));
    const path = join(dir, "session.json");
    await writeFile(
      path,
      JSON.stringify({
        sessionId: "sid",
        uid: "111",
        deviceId: "222",
        cookie: 'sessionid=sid; g_state={"x":1}',
      })
    );
    const session = loadTikTokSession({
      TIKTOK_SESSION_FILE: path,
      TIKTOK_COOKIE: "odin_tt=1",
    });
    assert.equal(session.ok, true);
    assert.equal(session.cookie, 'sessionid=sid; g_state={"x":1}');
    assert.equal(session.uid, "111");
  });

  it("adds msToken without verifyFp", () => {
    const session = loadTikTokSession({
      TIKTOK_SESSIONID: "sid",
      TIKTOK_UID: "1",
      TIKTOK_DEVICE_ID: "2",
      TIKTOK_MS_TOKEN: "ms",
    });
    assert.equal(session.cookie, "sessionid=sid; msToken=ms");
  });
});
