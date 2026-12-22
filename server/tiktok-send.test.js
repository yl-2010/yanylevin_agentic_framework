import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { channelHadSend } from "./channel-send-log.js";
import { applyAgentSentFooter } from "./imessage-mention.js";
import { logTikTokIfAlreadyInThread, sendTikTok, TIKTOK_NO_FILES } from "./tiktok-send.js";
import {
  decodeProtobuf,
  encodeBytes,
  encodeString,
  encodeVarintField,
  fieldBytesList,
  fieldScalar,
} from "./tiktok-wire.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  uid: "111",
  deviceId: "222",
  msToken: "ms",
  verifyFp: "fp",
  cookie: "sessionid=sid; msToken=ms; s_v_web_id=fp",
  base: "https://im-api.tiktok.com",
};

function pb(buf) {
  const bytes = Uint8Array.from(buf);
  return {
    ok: true,
    status: 200,
    async arrayBuffer() {
      return bytes.buffer;
    },
  };
}

function sendId(id, slot) {
  return encodeBytes(slot, encodeBytes(100, encodeVarintField(1, id)));
}

function postedText(body) {
  const top = decodeProtobuf(body);
  const inner = decodeProtobuf(fieldBytesList(decodeProtobuf(fieldBytesList(top, 8)[0]), 100)[0]);
  return JSON.parse(fieldScalar(inner, 4)).text;
}

describe("tiktok send", () => {
  it("refuses a file and tells you to use yanylevin.com", async () => {
    let called = false;
    await assert.rejects(
      () =>
        sendTikTok({
          chatId: "1",
          sourceId: "2",
          text: "hi",
          files: ["note.png"],
          session,
          fetch: () => {
            called = true;
          },
        }),
      (err) => {
        assert.match(err.message, /TikTok cannot attach files/);
        assert.match(err.message, /yanylevin\.com/);
        assert.equal(err.message, TIKTOK_NO_FILES);
        return true;
      }
    );
    assert.equal(called, false);
  });

  it("adds the agent footer once, then reads the server message id", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("live network");
    };
    /** @type {string[]} */
    const urls = [];
    const logDir = await mkdtemp(join(tmpdir(), "tt-send-"));
    const channelLogPath = join(logDir, "sends.jsonl");
    try {
      const sent = await sendTikTok({
        chatId: "0:1:111:222",
        sourceId: "10",
        text: "hi",
        session,
        channelLogPath,
        fetch: async (url, init) => {
          urls.push(String(url));
          assert.equal(init.method, "POST");
          assert.equal(init.headers.Accept, "application/x-protobuf");
          assert.equal(init.headers["Content-Type"], "application/x-protobuf");
          assert.equal(init.headers.Cookie, session.cookie);
          assert.equal(init.headers["tt-ticket-guard-version"], "2");
          assert.equal(init.headers["tt-ticket-guard-web-version"], "1");
          assert.equal(init.headers["tt-ticket-guard-iteration-version"], "0");
          assert.ok(init.headers["tt-ticket-guard-public-key"]);
          const parsed = new URL(url);
          assert.equal(parsed.pathname, "/v1/message/send");
          assert.equal(parsed.searchParams.get("ztca-version"), "1");
          assert.equal(parsed.searchParams.get("aid"), "1988");
          assert.match(parsed.searchParams.get("X-Bogus") || "", /^[A-Za-z0-9\-_]{22,24}$/);
          assert.ok(parsed.searchParams.get("ztca-dpop"));
          const text = postedText(Buffer.from(init.body));
          assert.equal(
            text,
            applyAgentSentFooter("hi", { platform: "tiktok", chat: "0:1:111:222" })
          );
          const top = decodeProtobuf(Buffer.from(init.body));
          assert.equal(fieldScalar(top, 2), "10009");
          assert.equal(fieldScalar(top, 6), "0");
          const meta = Object.fromEntries(
            fieldBytesList(top, 15).map((raw) => {
              const kv = decodeProtobuf(raw);
              return [fieldScalar(kv, 1), fieldScalar(kv, 2)];
            })
          );
          assert.equal(meta.is_page_visible, "false");
          assert.equal(meta.focus_state, "false");
          return pb(sendId(77, 6));
        },
      });
      assert.equal(sent.ok, true);
      assert.equal(sent.id, "77");
      assert.equal(sent.chatId, "0:1:111:222");

      const again = "hi\n\n// Sent by Yan's Personal Agent";
      const stamped = await sendTikTok({
        chatId: "0:1:111:222",
        sourceId: "10",
        text: again,
        session,
        channelLogPath,
        fetch: async (url, init) => {
          urls.push(String(url));
          assert.equal(postedText(Buffer.from(init.body)), again);
          return pb(sendId(78, 8));
        },
      });
      assert.equal(stamped.id, "78");

      const grouped = await sendTikTok({
        chatId: "888",
        sourceId: "12",
        text: "room",
        group: true,
        session,
        channelLogPath,
        fetch: async (url, init) => {
          urls.push(String(url));
          const top = decodeProtobuf(Buffer.from(init.body));
          assert.equal(fieldScalar(top, 2), "10014");
          assert.equal(fieldScalar(top, 6), "1");
          const inner = decodeProtobuf(
            fieldBytesList(decodeProtobuf(fieldBytesList(top, 8)[0]), 100)[0]
          );
          assert.equal(fieldScalar(inner, 2), "2");
          return pb(sendId(79, 6));
        },
      });
      assert.equal(grouped.id, "79");

      await assert.rejects(
        () =>
          sendTikTok({
            chatId: "1",
            sourceId: "2",
            text: "hi",
            session,
            fetch: async () => pb(Buffer.alloc(0)),
          }),
        /message id/
      );

      for (const url of urls) {
        assert.doesNotMatch(url, /mark_read/);
        assert.doesNotMatch(url, /input_status/);
        assert.doesNotMatch(url, /tiktok\.com\/messages(?:[/?#]|$)/);
      }
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("records a send, treats a footer already in the thread as delivered, and still sends a different second message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tt-send-log-"));
    const path = join(dir, "sends.jsonl");
    const sinceMs = Date.parse("2026-12-18T15:47:00.000Z");
    const texts = [];
    const fetch = async (_url, init) => {
      texts.push(postedText(Buffer.from(init.body)));
      return pb(sendId(80 + texts.length, 6));
    };
    const first = await sendTikTok({
      chatId: "chat-1",
      sourceId: "src-1",
      text: "door check, one worry loop",
      session,
      channelLogPath: path,
      fetch,
    });
    assert.equal(first.ok, true);
    assert.equal(
      await channelHadSend({ kind: "tiktok", ids: ["chat-1"], sinceMs: Date.now() - 60_000, path }),
      true
    );
    const second = await sendTikTok({
      chatId: "chat-1",
      sourceId: "src-1",
      text: "second derivatives and present tense",
      session,
      channelLogPath: path,
      fetch,
    });
    assert.equal(second.ok, true);
    assert.notEqual(first.id, second.id);
    assert.equal(texts.length, 2);
    assert.notEqual(texts[0], texts[1]);

    const seen = await logTikTokIfAlreadyInThread(
      { chatId: "chat-1", sourceId: "src-1", ids: ["chat-1"], sinceMs, path: join(dir, "seen.jsonl") },
      {
        threadMessages: async () => [
          {
            fromMe: true,
            at: "2026-12-18T15:47:40.000Z",
            text: "door check\n\n// Sent by Yan's Personal Agent",
          },
        ],
      }
    );
    assert.equal(seen, true);
    assert.equal(
      await channelHadSend({
        kind: "tiktok",
        ids: ["chat-1"],
        sinceMs,
        path: join(dir, "seen.jsonl"),
      }),
      true
    );
    const missed = await logTikTokIfAlreadyInThread(
      { chatId: "chat-1", sourceId: "src-1", sinceMs, path: join(dir, "old.jsonl") },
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
    const script = fileURLToPath(new URL("./tiktok-send.js", import.meta.url));
    const child = spawn(
      process.execPath,
      [script, "--chat", "1", "--source", "2", "--text", "hi"],
      {
        env: {
          ...process.env,
          TIKTOK_SESSION_FILE: join(tmpdir(), "tiktok-session-missing-for-test.json"),
          TIKTOK_SESSIONID: "",
          TIKTOK_UID: "",
          TIKTOK_DEVICE_ID: "",
          TIKTOK_COOKIE: "",
          TIKTOK_MS_TOKEN: "",
          TIKTOK_VERIFY_FP: "",
        },
      }
    );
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
        reject(new Error("tiktok-send cli hung"));
      }, 5000);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    assert.notEqual(code, 0);
    assert.match(stderr, /Missing TIKTOK_SESSIONID, TIKTOK_UID, TIKTOK_DEVICE_ID/);
    assert.doesNotMatch(stderr, /^\s+at /m);
    assert.equal(stdout, "");
  });
});
