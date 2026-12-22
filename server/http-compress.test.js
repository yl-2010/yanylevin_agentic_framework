import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import express from "express";
import { compressResponses, packJson, sendPackedJson, weakEtag } from "./http-compress.js";

const big = { rows: Array.from({ length: 400 }, (_, i) => ({ id: i, title: `Row ${i} é` })) };
const text = JSON.stringify(big);
const packed = packJson(text, weakEtag([text]));

let server;
let port;
/** Ends the open stream. */
let finishStream = () => {};

/** @returns {Promise<{ status: number, headers: Record<string, string>, body: Buffer }>} */
function get(path, headers = {}, method = "GET") {
  return new Promise((ok, no) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on("error", no);
    req.end();
  });
}

describe("compressed responses", () => {
  before(async () => {
    const app = express();
    app.use(compressResponses);
    app.get("/json", (_req, res) => res.json(big));
    app.get("/created", (_req, res) => res.status(201).json(big));
    app.get("/small", (_req, res) => res.json({ ok: true }));
    app.get("/bytes", (_req, res) => res.type("application/octet-stream").send(Buffer.alloc(9000, 1)));
    app.get("/packed", (req, res) => sendPackedJson(req, res, packed));
    app.get("/late-error", (_req, res) => {
      try {
        res.json(big);
        throw new Error("after the answer");
      } catch {
        if (!res.headersSent) res.status(500).json({ ok: false });
      }
    });
    app.get("/double", (_req, res) => {
      res.json(big);
      res.status(500);
      res.end("again");
    });
    app.get("/stream", (_req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      res.flushHeaders();
      res.write(`data: ${"a".repeat(3000)}\n\n`);
      finishStream = () => res.end();
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    port = server.address().port;
  });
  after(() => server.close());

  it("sends the same JSON as Brotli, gzip, or plain", async () => {
    const plain = await get("/json");
    const br = await get("/json", { "accept-encoding": "gzip, br" });
    const gz = await get("/json", { "accept-encoding": "gzip" });
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.body.toString(), text);
    assert.equal(br.headers["content-encoding"], "br");
    assert.equal(brotliDecompressSync(br.body).toString(), text);
    assert.equal(Number(br.headers["content-length"]), br.body.length);
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(gz.body).toString(), text);
    for (const res of [plain, br, gz]) assert.match(res.headers.vary, /Accept-Encoding/);
  });

  it("keeps the status, honours q=0, and leaves small and binary bodies alone", async () => {
    assert.equal((await get("/created", { "accept-encoding": "br" })).status, 201);
    assert.equal((await get("/json", { "accept-encoding": "br;q=0" })).headers["content-encoding"], undefined);
    assert.equal((await get("/small", { "accept-encoding": "br" })).headers["content-encoding"], undefined);
    const bytes = await get("/bytes", { "accept-encoding": "br" });
    assert.equal(bytes.headers["content-encoding"], undefined);
    assert.equal(bytes.body.length, 9000);
  });

  it("answers 304 and HEAD with no body", async () => {
    for (const path of ["/json", "/packed"]) {
      const first = await get(path, { "accept-encoding": "br" });
      const again = await get(path, { "accept-encoding": "br", "if-none-match": first.headers.etag });
      assert.equal(again.status, 304);
      assert.equal(again.body.length, 0);
      const head = await get(path, { "accept-encoding": "br" }, "HEAD");
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);
    }
  });

  it("serves a kept body in each encoding", async () => {
    const br = await get("/packed", { "accept-encoding": "br" });
    assert.equal(brotliDecompressSync(br.body).toString(), text);
    assert.equal(gunzipSync((await get("/packed", { "accept-encoding": "gzip" })).body).toString(), text);
    assert.equal((await get("/packed")).body.toString(), text);
  });

  it("does not let a late error replace an answer that is being compressed", async () => {
    for (const path of ["/late-error", "/double"]) {
      const res = await get(path, { "accept-encoding": "br" });
      assert.equal(res.status, 200);
      assert.equal(brotliDecompressSync(res.body).toString(), text);
    }
  });

  it("passes an event stream straight through", async () => {
    await new Promise((ok, no) => {
      http
        .get({ host: "127.0.0.1", port, path: "/stream", headers: { "accept-encoding": "br" } }, (res) => {
          assert.equal(res.headers["content-encoding"], undefined);
          // The first event arrives while the response is still open.
          res.once("data", (d) => {
            assert.match(String(d), /^data: a/);
            finishStream();
          });
          res.on("end", ok);
        })
        .on("error", no);
    });
  });
});
