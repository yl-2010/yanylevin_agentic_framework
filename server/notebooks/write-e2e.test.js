/**
 * One pass through the Write HTTP API against a temp notebook root.
 * Covers create, select, expectRev, the large-change brake, undo,
 * opsSince reload with background, PDF text, journal pruning, and
 * the guest agent-start refusal.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import { SignJWT } from "jose";
import { YAN_EMAIL } from "../onedrive-projects.js";
import { ulid } from "./paths.js";
import { NotebookStore } from "./store.js";
import { attachWriteRoutes } from "./routes.js";
import { resetGuestTestState } from "./guest-test.js";

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T12:00:00.000Z");
const LOOPBACK = "write-e2e-loopback-token";
const AGENT = "agent:e2e-session";

if (!process.env.AUTH_SECRET) {
  process.env.AUTH_SECRET = "write-e2e-test-secret-32chars!!";
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function stroke(id, x, y) {
  return {
    id,
    type: "stroke",
    ink: "pen",
    color: "#1C1C1C",
    width: 2.5,
    pts: [
      [x, y, 0.4],
      [x + 28, y + 6, 0.5],
      [x + 46, y - 3, 0.3],
    ],
  };
}

function buildSimplePdf(pages, { width = 200, height = 80 } = {}) {
  const chunks = [];
  let len = 0;
  const offsets = [];
  const push = (s) => {
    const buf = Buffer.from(s, "latin1");
    chunks.push(buf);
    len += buf.length;
  };
  push("%PDF-1.4\n");
  const start = (n) => {
    offsets[n] = len;
  };
  start(1);
  push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  start(3);
  push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  const pageIds = [];
  const contentIds = [];
  let next = 4;
  for (let i = 0; i < pages.length; i++) {
    pageIds.push(next);
    contentIds.push(next + 1);
    next += 2;
  }
  start(2);
  push(
    `2 0 obj\n<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>\nendobj\n`
  );
  pages.forEach((content, i) => {
    const stream = content.endsWith("\n") ? content : `${content}\n`;
    start(pageIds[i]);
    push(
      `${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[i]} 0 R >>\nendobj\n`
    );
    start(contentIds[i]);
    push(
      `${contentIds[i]} 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`
    );
  });
  const xrefAt = len;
  let xref = `xref\n0 ${next}\n0000000000 65535 f \n`;
  for (let i = 1; i < next; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size ${next} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(chunks);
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

async function call(base, method, path, { token, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { error: text };
  }
  return { status: res.status, json };
}

function liveObjects(snap) {
  const out = [];
  for (const tile of Object.values(snap.tiles || {})) {
    for (const obj of tile.objects || []) {
      if (!obj.deleted) out.push(obj);
    }
  }
  return out;
}

async function journalFiles(dir) {
  const journal = join(dir, "journal");
  let names = [];
  try {
    names = (await readdir(journal)).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const out = new Map();
  for (const name of names) {
    const path = join(journal, name);
    out.set(name, { bytes: await readFile(path), mtimeMs: (await stat(path)).mtimeMs });
  }
  return out;
}

describe("write API end to end", () => {
  it("walks create, edit, brake, undo, opsSince, PDF, prune, and guest agent start", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-e2e-"));
    const guestRoot = await mkdtemp(join(tmpdir(), "write-e2e-guest-"));
    const pdfDir = await mkdtemp(join(tmpdir(), "write-e2e-pdf-"));
    const time = { clock: START };
    const store = new NotebookStore({ root, now: () => new Date(time.clock) });
    const events = [];
    let starts = 0;
    const app = express();
    app.use(express.json({ limit: "4mb" }));
    attachWriteRoutes(app, {
      store,
      watch: false,
      loopbackToken: LOOPBACK,
      notify: (_email, event, data) => events.push({ event, data }),
      startAgent: async () => {
        starts += 1;
        return { sessionId: "should-not-start" };
      },
    });
    const server = await listen(app);
    const prevFlag = process.env.WRITE_GUEST_TEST;
    const prevDir = process.env.WRITE_GUEST_TEST_DIR;
    try {
      const yan = await tokenFor(YAN_EMAIL);
      const notebook = await call(server.base, "POST", "/api/home/write/notebooks", {
        token: yan,
        body: { title: "Physics", color: "#3D5A80" },
      });
      assert.equal(notebook.status, 200, "create notebook");
      const section = await call(server.base, "POST", "/api/home/write/sections", {
        token: yan,
        body: { notebookId: notebook.json.id, title: "Mechanics" },
      });
      assert.equal(section.status, 200, "create section");
      const page = await call(server.base, "POST", "/api/home/write/pages", {
        token: yan,
        body: { sectionId: section.json.id, title: "Torque problems", background: "#FDFCF8" },
      });
      assert.equal(page.status, 200, "create page");
      const pageId = page.json.id;
      assert.equal(page.json.background, "#FDFCF8");

      const textId = ulid();
      const strokeId = ulid();
      const beforeWrite = events.length;
      const seeded = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: yan,
        body: {
          call: "ipad:e2e-ink",
          ops: [
            {
              op: "put",
              object: {
                id: textId,
                type: "text",
                x: 48,
                y: 40,
                w: 220,
                h: 36,
                text: "Homework 4",
                size: 18,
                color: "#1C1C1C",
              },
            },
            { op: "put", object: stroke(strokeId, 48, 400) },
          ],
        },
      });
      assert.equal(seeded.json.ok, true, "seed text and stroke");
      assert.equal(events.length, beforeWrite + 1);
      assert.equal(events.at(-1).event, "write");
      assert.equal(events.at(-1).data.type, "write");
      assert.equal(events.at(-1).data.pageId, pageId);
      assert.equal(events.at(-1).data.by, "ipad");
      assert.equal(events.at(-1).data.rev, seeded.json.rev);

      const selected = await call(server.base, "POST", `/api/home/write/pages/${pageId}/select`, {
        token: yan,
        body: { rect: [0, 0, 400, 120], type: "text" },
      });
      assert.equal(selected.status, 200, "select");
      assert.deepEqual(
        selected.json.matches.map((row) => row.id),
        [textId]
      );
      const textRev = selected.json.matches[0].rev;
      assert.equal(typeof textRev, "number");

      const snap = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      const stored = liveObjects(snap.json).find((obj) => obj.id === textId);
      assert.equal(stored.text, "Homework 4");
      const edited = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: yan,
        body: {
          call: "ipad:e2e-edit",
          ops: [{ op: "put", object: { ...stored, text: "Homework 4." }, expectRev: textRev }],
        },
      });
      assert.equal(edited.json.ok, true, "update with expectRev");
      assert.equal(edited.json.call, "ipad:e2e-edit");
      const afterEdit = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      assert.equal(liveObjects(afterEdit.json).find((obj) => obj.id === textId).text, "Homework 4.");

      const stale = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: yan,
        body: {
          ops: [{ op: "put", object: { ...stored, text: "stale" }, expectRev: textRev }],
        },
      });
      assert.equal(stale.status, 409, "stale expectRev");
      assert.equal(stale.json.error, "stale");
      assert.equal(stale.json.rejected[0].id, textId);
      assert.equal(stale.json.rejected[0].current.text, "Homework 4.");
      const still = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      assert.equal(liveObjects(still.json).find((obj) => obj.id === textId).text, "Homework 4.");

      const crowdIds = Array.from({ length: 21 }, () => ulid());
      const crowded = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: yan,
        body: {
          call: "ipad:e2e-crowd",
          ops: crowdIds.map((id, i) => ({ op: "put", object: stroke(id, 20, 520 + i * 8) })),
        },
      });
      assert.equal(crowded.json.ok, true, "seed 21 of Yan's strokes");
      const dels = crowdIds.map((id) => ({ op: "del", id }));
      const beforeRefuse = events.length;
      const refused = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: LOOPBACK,
        headers: { "X-Write-By": AGENT },
        body: { ops: dels },
      });
      assert.equal(refused.status, 409, "large brake");
      assert.equal(refused.json.error, "large");
      assert.equal(refused.json.confirm, "large");
      assert.equal(
        refused.json.diff.filter((row) => row.change === "delete").length,
        21
      );
      for (const key of ["pngBefore", "pngAfter"]) {
        const png = Buffer.from(refused.json[key], "base64");
        assert.equal(png.subarray(0, 4).toString("latin1"), "\x89PNG", key);
      }
      assert.equal(events.length, beforeRefuse, "a refused large edit emits no SSE write");
      const kept = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      for (const id of crowdIds) {
        assert.equal(liveObjects(kept.json).some((obj) => obj.id === id), true, id);
      }

      const cleared = await call(server.base, "POST", `/api/home/write/pages/${pageId}/ops`, {
        token: LOOPBACK,
        headers: { "X-Write-By": AGENT },
        body: { ops: dels, confirm: "large", call: "agent:e2e-clear" },
      });
      assert.equal(cleared.json.ok, true, "confirm large");
      assert.equal(cleared.json.call, "agent:e2e-clear");
      assert.equal(events.at(-1).event, "write");
      assert.equal(events.at(-1).data.by, AGENT);
      const gone = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      for (const id of crowdIds) {
        assert.equal(liveObjects(gone.json).some((obj) => obj.id === id), false, id);
      }

      const undone = await call(server.base, "POST", `/api/home/write/pages/${pageId}/undo`, {
        token: yan,
        body: { call: "ipad:e2e-edit" },
      });
      assert.equal(undone.json.ok, true, "undo by call id");
      assert.match(undone.json.call, /^undo:ipad:e2e-edit/);
      const restored = await call(server.base, "GET", `/api/home/write/pages/${pageId}`, { token: yan });
      assert.equal(liveObjects(restored.json).find((obj) => obj.id === textId).text, "Homework 4");
      assert.equal(liveObjects(restored.json).some((obj) => obj.id === strokeId), true);

      const revBeforeBg = restored.json.page.rev;
      time.clock += DAY;
      const painted = await call(server.base, "PATCH", `/api/home/write/pages/${pageId}`, {
        token: yan,
        body: { background: "#112233", call: "ipad:e2e-bg" },
      });
      assert.equal(painted.json.background, "#112233", "set background");
      assert.equal(painted.json.call, "ipad:e2e-bg");
      const sinceBg = await call(
        server.base,
        "GET",
        `/api/home/write/pages/${pageId}/ops?since=${revBeforeBg}`,
        { token: yan }
      );
      assert.notEqual(sinceBg.json.reload, true, "background is still inside the journal");
      assert.deepEqual(
        sinceBg.json.ops.map((entry) => entry.op),
        [{ op: "page", set: { background: "#112233" } }]
      );

      const earlyName = `${dayKey(START)}.jsonl`;
      const keptName = `${dayKey(START + DAY)}.jsonl`;
      const pageDir = await store.pageDir(pageId);
      const beforePrune = await journalFiles(pageDir);
      assert.ok(beforePrune.has(earlyName), earlyName);
      assert.ok(beforePrune.has(keptName), keptName);

      time.clock += 7 * DAY;
      const reloaded = await call(server.base, "GET", `/api/home/write/pages/${pageId}/ops?since=0`, {
        token: yan,
      });
      assert.equal(reloaded.json.reload, true, "opsSince reload");
      assert.equal(reloaded.json.ops, undefined);
      assert.equal(reloaded.json.background, "#112233");
      assert.equal(typeof reloaded.json.tiles["0_0"], "number");
      const recent = await call(
        server.base,
        "GET",
        `/api/home/write/pages/${pageId}/ops?since=${revBeforeBg}`,
        { token: yan }
      );
      assert.notEqual(recent.json.reload, true);
      assert.equal(recent.json.ops[0].op.op, "page");
      assert.equal(recent.json.ops[0].op.set.background, "#112233");

      const afterPrune = await journalFiles(pageDir);
      assert.equal(afterPrune.has(earlyName), false, "old journal day deleted");
      assert.equal(afterPrune.get(keptName).bytes.equals(beforePrune.get(keptName).bytes), true);
      assert.equal(afterPrune.get(keptName).mtimeMs, beforePrune.get(keptName).mtimeMs);

      const pdfPath = join(pdfDir, "note.pdf");
      await writeFile(pdfPath, buildSimplePdf(["BT /F1 18 Tf 10 40 Td (Torque) Tj ET"]));
      const printed = await call(server.base, "POST", `/api/home/write/pages/${pageId}/print`, {
        token: yan,
        body: {
          source: { kind: "file", path: pdfPath, name: "note.pdf" },
          x: 0,
          y: 80,
          width: 200,
        },
      });
      assert.equal(printed.json.ok, true, "place PDF");
      assert.equal(printed.json.ids.length, 1);
      const runs = await call(server.base, "POST", `/api/home/write/pages/${pageId}/pdf-text`, {
        token: yan,
        body: { id: printed.json.ids[0] },
      });
      assert.equal(runs.status, 200, "read PDF text");
      assert.equal(runs.json.runs.some((run) => String(run.str).includes("Torque")), true);

      const stillKept = await journalFiles(pageDir);
      assert.equal(stillKept.get(keptName).bytes.equals(beforePrune.get(keptName).bytes), true);

      delete process.env.WRITE_GUEST_TEST;
      resetGuestTestState();
      process.env.WRITE_GUEST_TEST = "1";
      process.env.WRITE_GUEST_TEST_DIR = guestRoot;
      resetGuestTestState();
      const guestAgent = await call(server.base, "POST", "/api/home/write/agent/start", {
        body: { pageId, batchId: ulid(), viewport: [0, 0, 10, 10] },
      });
      assert.equal(guestAgent.status, 403, "guest agent start");
      assert.match(guestAgent.json.error, /Guest test mode cannot start a Write agent/);
      assert.equal(starts, 0);
      assert.equal(resolve(guestRoot), resolve(process.env.WRITE_GUEST_TEST_DIR));
    } finally {
      if (prevFlag === undefined) delete process.env.WRITE_GUEST_TEST;
      else process.env.WRITE_GUEST_TEST = prevFlag;
      if (prevDir === undefined) delete process.env.WRITE_GUEST_TEST_DIR;
      else process.env.WRITE_GUEST_TEST_DIR = prevDir;
      resetGuestTestState();
      await server.close();
      await rm(root, { recursive: true, force: true });
      await rm(guestRoot, { recursive: true, force: true });
      await rm(pdfDir, { recursive: true, force: true });
    }
  });
});
