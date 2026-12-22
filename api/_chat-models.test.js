/**
 * The Vercel proxies carry the model choice, the options route and a refusal.
 * Run: node --test api/_chat-models.test.js
 */

const { afterEach, beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

process.env.AUTH_SECRET = "chat-models-test-secret-000000000000";
process.env.MAC_API_BASE = "http://mac.test";

const auth = require("./_auth");
auth.readSession = () => ({ email: "someone@example.com", name: "Someone", access: "full" });

const PROXIES = { home: require("./home-api") };
if (existsSync(join(__dirname, "jype-api.js"))) PROXIES.jype = require("./jype-api");
const modelChoice = { model: "opus", effort: "low", fast: false };

const realFetch = global.fetch;
let calls = [];
let reply = { status: 200, body: { ok: true } };

beforeEach(() => {
  calls = [];
  reply = { status: 200, body: { ok: true } };
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  };
});
afterEach(() => {
  global.fetch = realFetch;
});

async function request(app, route, { method = "POST", body, query = {} } = {}) {
  const res = {
    code: 200,
    body: null,
    setHeader() {},
    status(code) {
      this.code = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    send(value) {
      this.body = typeof value === "string" ? JSON.parse(value) : value;
      return this;
    },
    end() {},
  };
  const req = { method, headers: {}, url: `/api/${app}/${route}`, query: { p: route, ...query }, body };
  await PROXIES[app](req, res);
  return res;
}

for (const app of Object.keys(PROXIES)) {
  describe(`/api/${app}`, () => {
    it("sends the choice on start and on message, and no other start field", async () => {
      await request(app, "agent/start", { body: { modelChoice, email: "other@example.com" } });
      await request(app, "agent/start", { body: {} });
      await request(app, "agent/message", { body: { sessionId: "s1", message: "hi", modelChoice, model: "old" } });
      assert.deepEqual(calls[0].body, { modelChoice });
      assert.deepEqual(calls[1].body, {});
      assert.deepEqual(calls[2].body.modelChoice, modelChoice);
      assert.equal(calls[2].body.model, undefined);
    });

    it("reads the options of one chat or of a new one", async () => {
      await request(app, "agent/model-options", { method: "GET", query: { sessionId: "a b" } });
      await request(app, "agent/model-options", { method: "GET" });
      assert.deepEqual(
        calls.map((c) => [c.method, c.url]),
        [
          ["GET", `http://mac.test/api/${app}/agent/model-options?sessionId=a%20b`],
          ["GET", `http://mac.test/api/${app}/agent/model-options`],
        ]
      );
      assert.equal((await request(app, "agent/model-options", { body: {} })).code, 405);
    });

    it("passes a refusal on whole", async () => {
      reply = {
        status: 429,
        body: { ok: false, error: "limit", code: "model_limit", model: "opus", resetAt: "2026-12-22T08:00:00.000Z" },
      };
      const res = await request(app, "agent/message", { body: { sessionId: "s1", message: "hi", modelChoice } });
      assert.equal(res.code, 429);
      assert.deepEqual(res.body, reply.body);
    });
  });
}
