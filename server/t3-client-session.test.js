/** A T3 server that restarted knows no session from before. Its clients must open a new one. */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = await mkdtemp(join(tmpdir(), "t3-session-"));
const sessions = new Set();
const ran = [];
let opened = 0;
const server = http.createServer(async (req, res) => {
  let text = "";
  for await (const part of req) text += part;
  const { id, method, params } = JSON.parse(text);
  const session = req.headers["mcp-session-id"];
  const answer = (status, body, headers = {}) => res.writeHead(status, headers).end(body ? JSON.stringify({ jsonrpc: "2.0", id, ...body }) : "");
  if (method === "initialize" && !session) {
    sessions.add(`s${(opened += 1)}`);
    return answer(200, { result: {} }, { "mcp-session-id": `s${opened}` });
  }
  if (!sessions.has(session)) {
    return answer(404, { error: { code: -32600, message: "Unknown or expired MCP-Session-Id; send initialize without an MCP-Session-Id header to start a new session" } });
  }
  if (method !== "tools/call") return answer(202);
  ran.push(params.name);
  answer(200, { result: { content: [{ type: "text", text: '{"ok":true}' }] } });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

// A desktop app that only hands out a token.
await writeFile(join(dir, "app"), `#!/bin/sh\necho '{"token":"t","exp":${Date.now() + 1e10}}'\n`, { mode: 0o755 });
await writeFile(join(dir, "t3"), `app='${join(dir, "app")}'\n`);
process.env.T3CODE_CLI_PATH = join(dir, "t3");
process.env.T3_AGENT_ORIGIN = `http://127.0.0.1:${server.address().port}`;
const { createLiveT3Client } = await import("./t3-runtime.js");

test("a call after T3 restarted opens a new session and runs one time", async () => {
  const t3 = createLiveT3Client();
  assert.deepEqual(await t3.call("first", {}), { ok: true });
  sessions.clear();
  assert.deepEqual(await t3.call("second", {}), { ok: true });
  assert.deepEqual(ran, ["first", "second"]);
  assert.equal(opened, 2);
});
