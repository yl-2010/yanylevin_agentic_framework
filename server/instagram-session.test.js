import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadInstagramSession, requireInstagramSession } from "./instagram-session.js";

describe("instagram session", () => {
  it("stays closed until session id, user id, and csrf token are all set", () => {
    const empty = loadInstagramSession({});
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, "Missing INSTAGRAM_SESSIONID, INSTAGRAM_USER_ID, INSTAGRAM_CSRF_TOKEN");
    assert.equal(empty.sessionId, "");
    assert.equal(empty.userId, "");
    assert.equal(empty.csrfToken, "");
    assert.equal(empty.cookie, "");

    const partial = loadInstagramSession({
      INSTAGRAM_SESSIONID: "  sid  ",
      INSTAGRAM_USER_ID: "111",
      INSTAGRAM_CSRF_TOKEN: "",
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.reason, "Missing INSTAGRAM_CSRF_TOKEN");
    assert.equal(partial.sessionId, "sid");
    assert.equal(partial.userId, "111");
    assert.equal(partial.cookie, "sessionid=sid; ds_user_id=111");
    assert.throws(() => requireInstagramSession(empty), /Missing INSTAGRAM_SESSIONID/);
  });

  it("builds the cookie from the pieces that exist", () => {
    const session = loadInstagramSession({
      INSTAGRAM_SESSIONID: "sid",
      INSTAGRAM_USER_ID: "111",
      INSTAGRAM_CSRF_TOKEN: "csrf",
    });
    assert.equal(session.ok, true);
    assert.equal(session.reason, "");
    assert.equal(session.userId, "111");
    assert.equal(session.csrfToken, "csrf");
    assert.equal(session.cookie, "sessionid=sid; ds_user_id=111; csrftoken=csrf");
    assert.equal(requireInstagramSession(session), session);
  });

  it("keeps a full cookie when that is set", () => {
    const session = loadInstagramSession({
      INSTAGRAM_SESSIONID: "sid",
      INSTAGRAM_USER_ID: "111",
      INSTAGRAM_CSRF_TOKEN: "csrf",
      INSTAGRAM_COOKIE: "sessionid=other; extra=1",
    });
    assert.equal(session.ok, true);
    assert.equal(session.cookie, "sessionid=other; extra=1");
  });

  it("does not read the default file when the caller passes an env object", () => {
    const session = loadInstagramSession({});
    assert.equal(session.ok, false);
    assert.equal(session.sessionId, "");
    assert.equal(session.cookie, "");
  });

  it("lets the session file replace a cookie that env would cut off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "instagram-session-"));
    const path = join(dir, "session.json");
    await writeFile(
      path,
      JSON.stringify({
        sessionId: "file-sid",
        userId: "111",
        csrfToken: "file-csrf",
        cookie: 'sessionid=file-sid; csrftoken="quoted"',
      })
    );
    const session = loadInstagramSession({
      INSTAGRAM_SESSION_FILE: path,
      INSTAGRAM_SESSIONID: "env-sid",
      INSTAGRAM_USER_ID: "999",
      INSTAGRAM_CSRF_TOKEN: "env-csrf",
      INSTAGRAM_COOKIE: "odin_tt=1",
    });
    assert.equal(session.ok, true);
    assert.equal(session.sessionId, "file-sid");
    assert.equal(session.userId, "111");
    assert.equal(session.csrfToken, "file-csrf");
    assert.equal(session.cookie, 'sessionid=file-sid; csrftoken="quoted"');
  });

  it("builds a cookie from the file when the file has no cookie of its own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "instagram-session-"));
    const path = join(dir, "session.json");
    await writeFile(
      path,
      JSON.stringify({
        sessionId: "sid",
        userId: "111",
        csrfToken: "csrf",
      })
    );
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{");
    const fromFile = loadInstagramSession({ INSTAGRAM_SESSION_FILE: path });
    assert.equal(fromFile.ok, true);
    assert.equal(fromFile.cookie, "sessionid=sid; ds_user_id=111; csrftoken=csrf");

    const fromEnv = loadInstagramSession({
      INSTAGRAM_SESSION_FILE: broken,
      INSTAGRAM_SESSIONID: "sid",
      INSTAGRAM_USER_ID: "111",
      INSTAGRAM_CSRF_TOKEN: "csrf",
    });
    assert.equal(fromEnv.ok, true);
    assert.equal(fromEnv.sessionId, "sid");
  });
});
