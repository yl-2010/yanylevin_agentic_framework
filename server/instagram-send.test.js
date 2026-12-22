import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp } from "node:fs/promises";
import { applyAgentSentFooter } from "./imessage-mention.js";
import { channelHadSend } from "./channel-send-log.js";
import { assertSafeInstagramPath, INSTAGRAM_APP_ID, INSTAGRAM_USER_AGENT } from "./instagram-read.js";
import { INSTAGRAM_NO_FILES, logInstagramIfAlreadyInThread, sendInstagram } from "./instagram-send.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  userId: "111",
  csrfToken: "csrf",
  cookie: "sessionid=sid; ds_user_id=111; csrftoken=csrf",
};

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body;
    },
  };
}

describe("instagram send", () => {
  it("refuses a file and tells you to use yanylevin.com", async () => {
    let called = false;
    const fetchImpl = () => {
      called = true;
    };
    for (const files of [{ files: ["note.png"] }, { files: "note.png" }, { file: "note.png" }]) {
      await assert.rejects(
        () =>
          sendInstagram({
            threadId: "42",
            text: "hi",
            ...files,
            session,
            fetch: fetchImpl,
          }),
        (err) => {
          assert.equal(err.message, INSTAGRAM_NO_FILES);
          assert.match(err.message, /yanylevin\.com/);
          return true;
        }
      );
    }
    assert.equal(called, false);
  });

  it("adds the agent footer once and posts the text item", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("live network");
    };
    /** @type {string[]} */
    const urls = [];
    try {
      const sent = await sendInstagram({
        threadId: "42",
        text: "hi",
        session,
        fetch: async (url, init) => {
          urls.push(String(url));
          assertSafeInstagramPath(String(url));
          assert.equal(init.method, "POST");
          assert.equal(init.redirect, "manual");
          assert.equal(init.headers["X-IG-App-ID"], INSTAGRAM_APP_ID);
          assert.equal(init.headers["X-CSRFToken"], session.csrfToken);
          assert.equal(init.headers.Cookie, session.cookie);
          assert.equal(init.headers["User-Agent"], INSTAGRAM_USER_AGENT);
          assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
          const parsed = new URL(url);
          assert.equal(parsed.pathname, "/api/v1/direct_v2/threads/broadcast/text/");
          const body = new URLSearchParams(String(init.body));
          assert.equal(body.get("action"), "send_item");
          assert.deepEqual(JSON.parse(body.get("thread_ids")), ["42"]);
          assert.ok(body.get("client_context"));
          assert.equal(body.get("mutation_token"), body.get("client_context"));
          assert.equal(body.get("_csrftoken"), session.csrfToken);
          assert.equal(
            body.get("text"),
            applyAgentSentFooter("hi", { platform: "instagram", chat: "42" })
          );
          assert.equal(body.get("text").split("Sent by Yan's Personal Agent").length, 2);
          return jsonResponse({
            status: "ok",
            payload: { item_id: "77", thread_id: "42" },
          });
        },
      });
      assert.equal(sent.ok, true);
      assert.equal(sent.id, "77");
      assert.equal(sent.threadId, "42");

      const again = applyAgentSentFooter("hi", { platform: "instagram", chat: "42" });
      const stamped = await sendInstagram({
        threadId: "42",
        text: again,
        session,
        fetch: async (url, init) => {
          urls.push(String(url));
          const body = new URLSearchParams(String(init.body));
          assert.equal(body.get("text"), again);
          assert.equal(body.get("text").split("Sent by Yan's Personal Agent").length, 2);
          return jsonResponse({ status: "ok", payload: { item_id: "78" } });
        },
      });
      assert.equal(stamped.id, "78");

      await assert.rejects(
        () =>
          sendInstagram({
            threadId: "42",
            text: "hi",
            session,
            fetch: async () => jsonResponse({ status: "ok" }),
          }),
        /message id/
      );
      await assert.rejects(
        () => sendInstagram({ threadId: "", text: "hi", session, fetch: async () => jsonResponse({}) }),
        /threadId is required/
      );
      await assert.rejects(
        () => sendInstagram({ threadId: "42", text: "  ", session, fetch: async () => jsonResponse({}) }),
        /text is required/
      );

      for (const url of urls) {
        assert.doesNotThrow(() => assertSafeInstagramPath(url));
        assert.doesNotMatch(url, /\/seen(?:\/|$)/i);
        assert.doesNotMatch(url, /\/direct\/inbox/i);
      }
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("records a send so a later check sees that thread", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ig-send-log-"));
    const path = join(dir, "sends.jsonl");
    const sinceMs = Date.now();
    const sent = await sendInstagram({
      threadId: "th-1",
      text: "hi",
      session,
      channelLogPath: path,
      fetch: async () =>
        jsonResponse({ status: "ok", payload: { item_id: "77", thread_id: "th-1" } }),
    });
    assert.equal(sent.ok, true);
    assert.equal(
      await channelHadSend({ kind: "instagram", ids: ["th-1"], sinceMs, path }),
      true
    );
  });

  it("records a footer already in the thread after the turn started", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ig-send-seen-"));
    const path = join(dir, "sends.jsonl");
    const sinceMs = Date.parse("2026-12-18T15:01:20.000Z");
    const found = await logInstagramIfAlreadyInThread(
      { threadId: "th-1", ids: ["th-1"], sinceMs, path },
      {
        threadMessages: async () => [
          {
            fromMe: true,
            at: "2026-12-18T15:01:46.000Z",
            text: "yup\n\n// Sent by Yan's Personal Agent",
          },
        ],
      }
    );
    assert.equal(found, true);
    assert.equal(
      await channelHadSend({ kind: "instagram", ids: ["th-1"], sinceMs, path }),
      true
    );
    const missed = await logInstagramIfAlreadyInThread(
      { threadId: "th-1", sinceMs, path },
      {
        threadMessages: async () => [
          {
            fromMe: true,
            at: "2026-12-18T15:00:00.000Z",
            text: "earlier\n\n// Sent by Yan's Personal Agent",
          },
        ],
      }
    );
    assert.equal(missed, false);
  });

  it("exits non-zero when the session is missing", async () => {
    const script = fileURLToPath(new URL("./instagram-send.js", import.meta.url));
    const missingFile = join(tmpdir(), `ig-session-${randomBytes(8).toString("hex")}.json`);
    const child = spawn(process.execPath, [script, "--thread", "42", "--text", "hi"], {
      env: {
        ...process.env,
        INSTAGRAM_SESSION_FILE: missingFile,
        INSTAGRAM_SESSIONID: "",
        INSTAGRAM_USER_ID: "",
        INSTAGRAM_CSRF_TOKEN: "",
        INSTAGRAM_COOKIE: "",
      },
    });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("instagram-send cli hung"));
      }, 8000);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    assert.notEqual(code, 0);
    assert.equal(stderr.trim().split(/\r?\n/).length, 1);
    assert.match(stderr, /Missing INSTAGRAM_SESSIONID, INSTAGRAM_USER_ID, INSTAGRAM_CSRF_TOKEN/);
    assert.doesNotMatch(stderr, /^\s+at /m);
    assert.equal(stdout, "");
  });
});
