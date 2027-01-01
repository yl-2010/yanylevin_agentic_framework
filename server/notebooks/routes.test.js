import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { SignJWT } from "jose";
import { YAN_EMAIL } from "../onedrive-projects.js";
import { ulid } from "./paths.js";
import { NotebookStore } from "./store.js";
import { isLargeChange, attachWriteRoutes } from "./routes.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const LOOPBACK = "test-loopback-token";

if (!process.env.AUTH_SECRET) {
  process.env.AUTH_SECRET = "write-route-test-secret-32chars!!";
}

function stroke(id, x, y, extra = {}) {
  return {
    id,
    type: "stroke",
    ink: "pen",
    color: "#1C1C1C",
    width: 2.5,
    pts: [
      [x, y, 0.4],
      [x + 30, y + 8, 0.5],
      [x + 48, y - 4, 0.3],
    ],
    ...extra,
  };
}

async function tokenFor(email) {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("yanylevin-next")
    .setAudience("yanylevin-mac-api")
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(process.env.AUTH_SECRET));
}

async function listen(app) {
  const server = createServer(app);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function testApp(store, extra = {}) {
  const events = [];
  const treeEvents = [];
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  attachWriteRoutes(app, {
    store,
    watch: false,
    loopbackToken: LOOPBACK,
    notify: (_email, event, data) => {
      if (data?.type === "tree") treeEvents.push(data);
      else events.push({ event, data });
    },
    startAgent: extra.startAgent,
    messageAgent: extra.messageAgent,
  });
  return { app, events, treeEvents };
}

async function call(base, method, path, { token, body, raw, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (raw) {
    init.body = raw;
    init.headers["content-type"] = init.headers["content-type"] || "application/octet-stream";
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await fetch(`${base}${path}`, init);
  const type = res.headers.get("content-type") || "";
  if (type.includes("image/")) {
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bytes };
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { error: text };
  }
  return { status: res.status, json };
}

function idsOf(snap) {
  const ids = [];
  for (const tile of Object.values(snap.tiles || {})) {
    for (const obj of tile.objects || []) {
      if (!obj.deleted) ids.push(obj.id);
    }
  }
  return ids;
}

describe("write routes", { concurrency: 1 }, () => {
  it("counts edits and deletes toward the large-change brake", () => {
    const rows = (n, change, by) =>
      Array.from({ length: n }, (_, i) => ({ id: `id${i}`, change, by }));
    assert.equal(isLargeChange(rows(50, "delete", "agent:s")), false);
    assert.equal(isLargeChange(rows(51, "delete", "agent:s")), true);
    assert.equal(isLargeChange(rows(20, "edit", "ipad")), false);
    assert.equal(isLargeChange(rows(21, "edit", "ipad")), true);
    assert.equal(isLargeChange(rows(60, "add", "agent:s")), false);
  });

  it("serves Yan and blocks other accounts", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-routes-"));
    const store = new NotebookStore({ root });
    let starts = 0;
    let startedOpts = null;
    let startedMessage = "";
    const { app, events } = testApp(store, {
      startAgent: async (_email, opts) => {
        starts += 1;
        startedOpts = opts;
        return { sessionId: "session-abc-1234" };
      },
      messageAgent: async (_sessionId, _email, text) => {
        startedMessage = text;
        return { ok: true };
      },
    });
    const server = await listen(app);
    const prevFlag = process.env.WRITE_GUEST_TEST;
    try {
      const yan = await tokenFor(YAN_EMAIL);
      const other = await tokenFor("you@example.com");
      const open = await call(server.base, "GET", "/api/home/write/notebooks");
      assert.equal(open.status, 401);
      const denied = await call(server.base, "GET", "/api/home/write/notebooks", { token: other });
      assert.equal(denied.status, 403);

      const notebook = await call(server.base, "POST", "/api/home/write/notebooks", {
        token: yan,
        body: { title: "Physics", color: "#3D5A80" },
      });
      assert.equal(notebook.status, 200);
      const section = await call(server.base, "POST", "/api/home/write/sections", {
        token: yan,
        body: { notebookId: notebook.json.id, title: "Mechanics" },
      });
      const page = await call(server.base, "POST", "/api/home/write/pages", {
        token: yan,
        body: { sectionId: section.json.id, title: "Torque", background: "#FDFCF8" },
      });
      const pageId = page.json.id;
      assert.equal(page.json.background, "#FDFCF8");
      const before = events.length;
      const scribble = stroke(ulid(), 20, 20);
      const otherStroke = stroke(ulid(), 500, 500);
      const label = { id: ulid(), type: "text", x: 200, y: 400, w: 180, h: 28, text: "Leave this" };
      const wrote = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: yan,
        body: { ops: [{ op: "put", object: scribble }, { op: "put", object: otherStroke }, { op: "put", object: label }] },
      });
      assert.equal(wrote.json.ok, true);
      assert.equal(wrote.json.by, undefined);
      assert.equal(events.length, before + 1);
      assert.equal(events.at(-1).event, "write");
      assert.equal(events.at(-1).data.type, "write");
      assert.equal(events.at(-1).data.pageId, pageId);
      assert.equal(events.at(-1).data.by, "ipad");
      assert.equal(events.at(-1).data.rev, wrote.json.rev);

      const snap = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      const manifest = await call(server.base, "GET", `/api/home/write/pages/${pageId}?manifest=1`, {
        token: yan,
      });
      assert.equal(manifest.json.page.id, pageId);
      assert.equal(manifest.json.tiles, undefined);
      const missingRaster = await call(
        server.base,
        "GET",
        `/api/home/write/pages/${pageId}/rasters/no-such-asset/0`,
        { token: yan }
      );
      assert.equal(missingRaster.status, 404);
      const tileKey = Object.keys(snap.json.tiles)[0];
      assert.ok(tileKey);
      assert.ok(Array.isArray(snap.json.tiles[tileKey].objects));
      const tiles = await call(server.base, "GET", `/api/home/write/pages/${pageId}/tiles?keys=${tileKey}`, {
        token: yan,
      });
      assert.ok(tiles.json.tiles[tileKey]);
      const ops = await call(server.base, "GET", `/api/home/write/pages/${pageId}/ops?since=0`, { token: yan });
      assert.equal(ops.json.ops[0].by, "ipad");
      assert.equal(ops.json.ops[0].op.op, "put");
      assert.equal(typeof ops.json.ops[0].call, "string");
      const history = await call(server.base, "GET", `/api/home/write/pages/${pageId}/history`, { token: yan });
      assert.equal(typeof history.json.calls[0].at, "string");
      assert.equal(history.json.calls[0].by, "ipad");

      const stale = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: yan,
        body: { ops: [{ op: "del", id: scribble.id, expectRev: 0 }] },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error, "stale");
      assert.equal(stale.json.rejected[0].id, scribble.id);
      const still = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      assert.ok(idsOf(still.json).includes(scribble.id));

      const undone = await call(server.base, "POST", `/api/home/write/pages/${pageId}/undo`, {
        token: yan,
        body: { call: history.json.calls[0].call },
      });
      assert.equal(undone.json.ok, true);
      assert.equal(typeof undone.json.call, "string");
      const afterUndo = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      assert.equal(idsOf(afterUndo.json).includes(scribble.id), false);

      const uploaded = await call(server.base, "POST", `/api/home/write/pages/${pageId}/assets`, {
        token: yan,
        raw: PNG,
        headers: { "content-type": "image/png", "x-file-name": "dot.png" },
      });
      assert.equal(uploaded.status, 200);
      assert.ok(uploaded.json.assetId);
      const huge = Buffer.alloc(64 * 1024 * 1024 + 1);
      const rejected = await call(server.base, "POST", `/api/home/write/pages/${pageId}/assets`, {
        token: yan,
        raw: huge,
        headers: { "content-type": "application/octet-stream", "x-file-name": "big.bin" },
      });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.json.error, "file exceeds 64MB");

      const batch = ulid();
      const agentPage = await call(server.base, "POST", "/api/home/write/pages", {
        token: yan,
        body: { sectionId: section.json.id, title: "Ask" },
      });
      const agentic = await call(server.base, "POST", `/api/home/write/pages/${agentPage.json.id}/ops`, {
        token: yan,
        body: { ops: [{ op: "put", object: stroke(ulid(), 40, 40, { agentic: batch }) }] },
      });
      assert.equal(agentic.json.ok, true);
      const started = await call(server.base, "POST", "/api/home/write/agent/start", {
        token: yan,
        body: { pageId: agentPage.json.id, batchId: batch, viewport: [0, 0, 240, 240], note: "torque" },
      });
      assert.equal(started.status, 200);
      assert.equal(started.json.sessionId, "session-abc-1234");
      assert.equal(starts, 1);
      assert.equal(startedOpts.model, "write");
      assert.equal(startedOpts.origin, "write");
      assert.match(startedMessage, /Ask/);
      assert.match(startedMessage, /torque/);
      assert.match(startedMessage, /Answer that in the chat/);
      assert.match(startedMessage, /By default, teach him back and forth/);
      assert.match(startedMessage, /show that he wants the direct answer, give it/);
      assert.match(startedMessage, /Do not type that answer on the canvas/);
      assert.match(startedMessage, /only circle a math expression with an equals sign, and he added no request, just calculate it/);
      assert.match(startedMessage, /circling or highlighting the step that is wrong/);
      assert.doesNotMatch(startedMessage, /Type on the canvas when the answer belongs there/);
      const tagged = await call(server.base, "GET", `/api/home/write/pages/${agentPage.json.id}`, { token: yan });
      assert.equal(tagged.json.page.agentic[0].session, "session-abc-1234");

      const signedOut = await call(server.base, "GET", "/api/home/write/notebooks");
      assert.equal(signedOut.status, 401);
      const badToken = await call(server.base, "GET", "/api/home/write/notebooks", { token: "not-a-jwt" });
      assert.equal(badToken.status, 401);
      process.env.WRITE_GUEST_TEST = "1";
      const flagged = await call(server.base, "GET", "/api/home/write/notebooks");
      assert.equal(flagged.status, 401);
      const flaggedAgent = await call(server.base, "POST", "/api/home/write/agent/start", {
        body: { pageId, batchId: batch, viewport: [0, 0, 10, 10] },
      });
      assert.equal(flaggedAgent.status, 401);
      assert.equal(starts, 1);
    } finally {
      if (prevFlag === undefined) delete process.env.WRITE_GUEST_TEST;
      else process.env.WRITE_GUEST_TEST = prevFlag;
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stores notebook and section colors, rejects a bad one, and bumps the tree version", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-routes-color-"));
    const store = new NotebookStore({ root });
    const { app, treeEvents } = testApp(store);
    const server = await listen(app);
    const base = "/api/home/write";
    try {
      const yan = await tokenFor(YAN_EMAIL);
      const v0 = await call(server.base, "GET", `${base}/tree-version`, { token: yan });
      assert.equal(v0.status, 200);
      assert.match(v0.json.version, /^[0-9a-f]{8}\.0$/);
      assert.equal((await call(server.base, "GET", `${base}/tree-version`)).status, 401);

      const nb = await call(server.base, "POST", `${base}/notebooks`, {
        token: yan,
        body: { title: "Color test", color: "#3d5a80" },
      });
      assert.equal(nb.json.color, "#3D5A80");
      const sec = await call(server.base, "POST", `${base}/sections`, {
        token: yan,
        body: { notebookId: nb.json.id, title: "Mechanics" },
      });
      assert.equal(sec.json.color, null);
      const readBefore = await call(server.base, "GET", `${base}/notebooks`, { token: yan });
      const seenVersion = readBefore.json.version;
      const countBefore = treeEvents.length;

      const bad = await call(server.base, "PATCH", `${base}/sections/${sec.json.id}`, {
        token: yan,
        body: { color: "red" },
      });
      assert.equal(bad.status, 400);
      assert.equal(treeEvents.length, countBefore);

      const painted = await call(server.base, "PATCH", `${base}/sections/${sec.json.id}`, {
        token: yan,
        body: { color: "#d65a7a" },
      });
      assert.equal(painted.status, 200);
      assert.equal(painted.json.color, "#D65A7A");
      const repainted = await call(server.base, "PATCH", `${base}/notebooks/${nb.json.id}`, {
        token: yan,
        body: { color: "#2BA8A0" },
      });
      assert.equal(repainted.json.color, "#2BA8A0");
      assert.equal(treeEvents.length, countBefore + 2);
      assert.equal(treeEvents.at(-1).type, "tree");
      assert.equal(treeEvents.at(-1).version, store.treeVersion);

      const v1 = await call(server.base, "GET", `${base}/tree-version`, { token: yan });
      assert.notEqual(v1.json.version, seenVersion);
      const tree = await call(server.base, "GET", `${base}/notebooks`, { token: yan });
      assert.equal(tree.json.version, v1.json.version);
      assert.equal(tree.json.notebooks[0].color, "#2BA8A0");
      assert.equal(tree.json.notebooks[0].sections[0].color, "#D65A7A");

      const cleared = await call(server.base, "PATCH", `${base}/sections/${sec.json.id}`, {
        token: yan,
        body: { color: null },
      });
      assert.equal(cleared.json.color, null);
      const renamed = await call(server.base, "PATCH", `${base}/sections/${sec.json.id}`, {
        token: yan,
        body: { title: "Forces" },
      });
      assert.equal(renamed.json.color, null);
      const after = await call(server.base, "GET", `${base}/tree-version`, { token: yan });
      assert.notEqual(after.json.version, v1.json.version);
      const quiet = await call(server.base, "GET", `${base}/tree-version`, { token: yan });
      assert.equal(quiet.json.version, after.json.version);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("hides a notebook from the list, keeps its pages working, and shows it again", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-routes-hidden-"));
    const store = new NotebookStore({ root });
    const { app, treeEvents } = testApp(store);
    const server = await listen(app);
    const base = "/api/home/write";
    try {
      const yan = await tokenFor(YAN_EMAIL);
      const send = (method, path, body) => call(server.base, method, `${base}${path}`, { token: yan, body });
      const nb = (await send("POST", "/notebooks", { title: "Hide test" })).json;
      const kept = (await send("POST", "/notebooks", { title: "Kept" })).json;
      const sec = (await send("POST", "/sections", { notebookId: nb.id, title: "One" })).json;
      const page = (await send("POST", "/pages", { sectionId: sec.id, title: "Page" })).json;
      const shown = async (query = "") => (await send("GET", `/notebooks${query}`)).json.notebooks.map((n) => [n.id, n.hidden]);
      assert.deepEqual(await shown(), [[nb.id, false], [kept.id, false]]);

      assert.equal((await send("PATCH", `/notebooks/${nb.id}`, { hidden: "yes" })).status, 400);
      const before = treeEvents.length;
      const hid = await send("PATCH", `/notebooks/${nb.id}`, { hidden: true });
      assert.equal(hid.json.hidden, true);
      assert.equal(treeEvents.length, before + 1);
      assert.deepEqual(await shown(), [[kept.id, false]]);
      assert.deepEqual(await shown("?hidden=1"), [[nb.id, true], [kept.id, false]]);

      const saved = await send("POST", `/pages/${page.id}/ops`, {
        baseRev: 0,
        clientId: "test",
        ops: [{ op: "put", object: stroke("01HIDDENNOTEBOOKSTROKE0001", 10, 10) }],
      });
      assert.equal(saved.status, 200);
      assert.equal((await send("GET", `/pages/${page.id}`)).json.page.rev, saved.json.rev);

      // A rename keeps it hidden, and so does a store that starts fresh from disk.
      await send("PATCH", `/notebooks/${nb.id}`, { title: "Renamed" });
      const fresh = await new NotebookStore({ root }).listTree();
      assert.deepEqual(fresh.map((n) => [n.title, n.hidden]), [["Renamed", true], ["Kept", false]]);

      await send("PATCH", `/notebooks/${kept.id}`, { hidden: true });
      assert.deepEqual(await shown(), []);
      await send("PATCH", `/notebooks/${nb.id}`, { hidden: false });
      assert.deepEqual(await shown(), [[nb.id, false]]);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("messages the open write chat and starts a new one when no session is named", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-routes-ask-"));
    const store = new NotebookStore({ root });
    let starts = 0;
    /** @type {string[]} */
    const messaged = [];
    const { app } = testApp(store, {
      startAgent: async () => {
        starts += 1;
        return { sessionId: "session-new-chat" };
      },
      messageAgent: async (sessionId) => {
        messaged.push(sessionId);
        return { ok: true };
      },
    });
    const server = await listen(app);
    try {
      const yan = await tokenFor(YAN_EMAIL);
      const notebook = await call(server.base, "POST", "/api/home/write/notebooks", {
        token: yan,
        body: { title: "Physics" },
      });
      const section = await call(server.base, "POST", "/api/home/write/sections", {
        token: yan,
        body: { notebookId: notebook.json.id, title: "Mechanics" },
      });
      const page = await call(server.base, "POST", "/api/home/write/pages", {
        token: yan,
        body: { sectionId: section.json.id, title: "Ask" },
      });
      const batch = ulid();
      const agentic = await call(server.base, "POST", `/api/home/write/pages/${page.json.id}/ops`, {
        token: yan,
        body: { ops: [{ op: "put", object: stroke(ulid(), 40, 40, { agentic: batch }) }] },
      });
      assert.equal(agentic.json.ok, true);
      const body = { pageId: page.json.id, batchId: batch, viewport: [0, 0, 240, 240] };

      const continued = await call(server.base, "POST", "/api/home/write/agent/start", {
        token: yan,
        body: { ...body, sessionId: "session-open-chat" },
      });
      assert.equal(continued.status, 200);
      assert.equal(continued.json.sessionId, "session-open-chat");
      assert.equal(starts, 0);
      assert.deepEqual(messaged, ["session-open-chat"]);
      const tagged = await call(server.base, "GET", `/api/home/write/pages/${page.json.id}`, { token: yan });
      assert.equal(tagged.json.page.agentic[0].session, "session-open-chat");

      const fresh = await call(server.base, "POST", "/api/home/write/agent/start", {
        token: yan,
        body,
      });
      assert.equal(fresh.status, 200);
      assert.equal(fresh.json.sessionId, "session-new-chat");
      assert.equal(starts, 1);
      assert.deepEqual(messaged, ["session-open-chat", "session-new-chat"]);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
