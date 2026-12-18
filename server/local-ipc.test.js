import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createLocalIpcHandler } from "./local-ipc.js";

function mockReq(method, url, body) {
  const req = { method, url };
  if (body !== undefined) req.body = body;
  return req;
}

function mockRes() {
  /** @type {{ status: number, body: any }} */
  const out = { status: 0, body: null };
  return {
    out,
    writeHead(status) {
      out.status = status;
    },
    end(payload) {
      out.body = JSON.parse(String(payload));
    },
  };
}

describe("local ipc", () => {
  it("serves recent iMessage via injected reader", async () => {
    const handler = createLocalIpcHandler({
      recentMessages: async ({ since }) => [{ text: "hi", since }],
    });
    const res = mockRes();
    await handler(mockReq("GET", "/imessage/recent?since=2026-08-16"), res);
    assert.equal(res.out.status, 200);
    assert.equal(res.out.body[0].text, "hi");
    assert.equal(res.out.body[0].since, "2026-08-16");
  });

  it("sends iMessage via injected sender", async () => {
    let got = null;
    const handler = createLocalIpcHandler({
      sendIMessage: async (opts) => {
        got = opts;
        return { ok: true, to: "+14253260143" };
      },
    });
    const res = mockRes();
    await handler(
      mockReq("POST", "/imessage/send", { to: "Example Friend", text: "hi" }),
      res
    );
    assert.equal(res.out.status, 200);
    assert.equal(res.out.body.ok, true);
    assert.equal(got.to, "Example Friend");
    assert.match(got.text, /^hi\n\n\/\/ Sent by Yan's Personal Agent$/);
    assert.equal(got.files, undefined);
  });

  it("refuses iMessage file attachments", async () => {
    let sent = false;
    const handler = createLocalIpcHandler({
      sendIMessage: async () => {
        sent = true;
        return { ok: true };
      },
    });
    const queued = mockRes();
    await handler(
      mockReq("POST", "/imessage/send", {
        to: "Alex",
        files: ["/tmp/a.jpg"],
        attachToReply: true,
      }),
      queued
    );
    assert.equal(queued.out.status, 400);
    assert.match(queued.out.body.error, /cannot attach files/);
    assert.match(queued.out.body.error, /yanylevin.com/);
    const attached = mockRes();
    await handler(
      mockReq("POST", "/imessage/send", {
        to: "Alex",
        text: "look",
        files: ["/tmp/a.jpg"],
      }),
      attached
    );
    assert.equal(attached.out.status, 400);
    assert.match(attached.out.body.error, /Email the file only when they asked/);
    assert.equal(sent, false);
  });

  it("reads and sends TikTok text through the local socket", async () => {
    let sent = null;
    const handler = createLocalIpcHandler({
      recentTikTok: async ({ since }) => [{ text: "hey", since }],
      tiktokThread: async ({ conversationId, sourceId }) => [
        { conversationId, sourceId, text: "line" },
      ],
      sendTikTok: async (opts) => {
        sent = opts;
        return { ok: true };
      },
    });
    const recent = mockRes();
    await handler(mockReq("GET", "/tiktok/recent?since=2026-12-01"), recent);
    assert.equal(recent.out.status, 200);
    assert.equal(recent.out.body[0].text, "hey");
    const thread = mockRes();
    await handler(
      mockReq("GET", "/tiktok/thread?conversationId=conv-1&sourceId=src-1"),
      thread
    );
    assert.equal(thread.out.body[0].conversationId, "conv-1");
    assert.equal(thread.out.body[0].sourceId, "src-1");
    const send = mockRes();
    await handler(
      mockReq("POST", "/tiktok/send", {
        chat: "conv-1",
        source: "src-1",
        text: "hi",
        group: "1",
      }),
      send
    );
    assert.equal(send.out.status, 200);
    assert.equal(sent.chatId, "conv-1");
    assert.equal(sent.sourceId, "src-1");
    assert.equal(sent.text, "hi");
    assert.equal(sent.group, true);
    const files = mockRes();
    await handler(
      mockReq("POST", "/tiktok/send", {
        chat: "conv-1",
        source: "src-1",
        text: "look",
        files: ["/tmp/a.jpg"],
      }),
      files
    );
    assert.equal(files.out.status, 400);
    assert.match(files.out.body.error, /cannot attach files/);
  });

  it("reads and sends Instagram text through the local socket", async () => {
    let sent = null;
    const handler = createLocalIpcHandler({
      recentInstagram: async ({ since }) => [{ text: "hey", since }],
      instagramThread: async ({ threadId }) => [{ threadId, text: "line" }],
      sendInstagram: async (opts) => {
        sent = opts;
        return { ok: true };
      },
    });
    const recent = mockRes();
    await handler(mockReq("GET", "/instagram/recent?since=2026-12-01"), recent);
    assert.equal(recent.out.status, 200);
    assert.equal(recent.out.body[0].text, "hey");
    const thread = mockRes();
    await handler(mockReq("GET", "/instagram/thread?thread=thread-1"), thread);
    assert.equal(thread.out.body[0].threadId, "thread-1");
    const send = mockRes();
    await handler(
      mockReq("POST", "/instagram/send", {
        thread: "thread-1",
        text: "hi",
      }),
      send
    );
    assert.equal(send.out.status, 200);
    assert.equal(sent.threadId, "thread-1");
    assert.equal(sent.text, "hi");
    const files = mockRes();
    await handler(
      mockReq("POST", "/instagram/send", {
        thread: "thread-1",
        text: "look",
        files: ["/tmp/a.jpg"],
      }),
      files
    );
    assert.equal(files.out.status, 400);
    assert.match(files.out.body.error, /cannot attach files/);
  });

  it("starts context synthesis in the background", async () => {
    let called = false;
    const handler = createLocalIpcHandler({
      runContextSynthesis: async ({ force }) => {
        called = force === true;
        return { ok: true };
      },
    });
    const res = mockRes();
    await handler(mockReq("POST", "/jobs/context-synthesis"), res);
    assert.equal(res.out.status, 202);
    assert.equal(res.out.body.started, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(called, true);
  });

  it("serves Screen Time summary via injected reader", async () => {
    const handler = createLocalIpcHandler({
      screenTimeSummary: async ({ days }) => ({ ok: true, days }),
    });
    const res = mockRes();
    await handler(mockReq("GET", "/screentime/summary?days=7"), res);
    assert.equal(res.out.status, 200);
    assert.equal(res.out.body.ok, true);
    assert.equal(res.out.body.days, "7");
  });

  it("exports iMessage via injected writer and returns stats only", async () => {
    let got = null;
    const handler = createLocalIpcHandler({
      exportPersonThread: async (opts) => {
        got = opts;
        return {
          ok: true,
          slug: opts.slug,
          messages: 12,
          files: [{ month: "2024-09", file: "2024-09.txt", lines: 12, bytes: 400 }],
        };
      },
    });
    const res = mockRes();
    await handler(
      mockReq("POST", "/imessage/export", {
        slug: "alex-rivera",
        handles: ["+15555550100"],
        since: "2024-08-21T00:00:00Z",
      }),
      res
    );
    assert.equal(res.out.status, 200);
    assert.equal(res.out.body.ok, true);
    assert.equal(res.out.body.messages, 12);
    assert.equal(got.slug, "alex-rivera");
    assert.deepEqual(got.handles, ["+15555550100"]);
    assert.equal(JSON.stringify(res.out.body).includes("hello prasham"), false);
  });
});
