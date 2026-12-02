/**
 * Write tab HTTP API, mounted at /api/home/write.
 *
 * Page reads and ops match the store and the iPad client:
 *   GET  /pages/:id            { page, tiles } tiles keyed by "tx_ty"
 *   GET  /pages/:id/tiles      { tiles: { "tx_ty": tile|null } }
 *   GET  /pages/:id/ops        { rev, ops } or { rev, reload, tiles, background }
 *   POST /pages/:id/ops        { baseRev, clientId, call?, dryRun?, ops }
 *   POST /pages/:id/undo       { call } or { by, last: true }
 *   GET  /pages/:id/history    calls use `at`. `since` is an ISO time or a rev.
 * `by` is taken from the caller, never from the JSON body.
 *
 * SSE: a committed write emits event name `write` on GET /api/home/events.
 * The data line is { type: "write", pageId, rev, by, at }. It is not a
 * `change` event, so the home dashboard does not refetch on every stroke.
 * MacSSEClient currently forwards only `change`. G4 has to pass `write`
 * payloads into WriteLiveEvents.ingest.
 *
 * Agent tools call these routes on 127.0.0.1 with the loopback token and
 * X-Write-By: agent:<sessionId>. An update, delete, or undo that would
 * touch more than 50 objects, or more than 20 of Yan's (by ipad), is
 * refused until the same call comes back with confirm "large". That
 * confirm is the agent checking its own diff. Nothing asks Yan.
 *
 * TODO(remove-after-notebooks): guest branch in requireWriteUser.
 */

import express from "express";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { requireAuth } from "../auth.js";
import { notifyHomeClients } from "../home-events.js";
import { isHomeUser } from "../home-data.js";
import { canonicalizeEmail } from "../identity.js";
import { homeDataDir, PROJECT_ROOTS, YAN_EMAIL } from "../onedrive-projects.js";
import {
  bearerToken,
  ensureLoopbackTokenFile,
  isLoopbackAddress,
  tokensEqual,
} from "../write-loopback.js";
import { ingestImage } from "./images.js";
import { isSafeId } from "./paths.js";
import { importPdf, placePdfPages, readPdfText, pdfRunsToWorld } from "./pdf.js";
import { pdfRasterPath, renderRegion, renderThumbnail, NotebookFileError } from "./render.js";
import { renderSelection, selectResult } from "./select.js";
import { getNotebookStore, NotebookError } from "./store.js";
import { linkWritePage } from "./page-link-home.js";
import {
  guestNotebookStore,
  seedGuestNotebooks,
  writeGuestTestEnabled,
} from "./guest-test.js";

export const UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
export const LARGE_OBJECT_LIMIT = 50;
export const LARGE_YAN_LIMIT = 20;
const UPLOAD_PARSER_LIMIT = "70mb";
const AGENT_BY = /^agent:[A-Za-z0-9_-]{1,80}$/;

const ASSET_MIME = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
};

const sseBound = new WeakSet();

export function isLargeChange(diff) {
  const touches = (diff || []).filter(
    (row) => row && row.id && (row.change === "edit" || row.change === "delete")
  );
  if (touches.length > LARGE_OBJECT_LIMIT) return true;
  const yan = touches.filter((row) => row.by === "ipad").length;
  return yan > LARGE_YAN_LIMIT;
}

function largeMessage(preview) {
  const touches = (preview?.diff || []).filter(
    (row) => row && row.id && (row.change === "edit" || row.change === "delete")
  );
  const yan = touches.filter((row) => row.by === "ipad").length;
  return (
    `Refused. This would change ${touches.length} objects, ${yan} of them Yan's. ` +
    "Review the diff and the before and after images. If they match what you meant, " +
    'send the same call again with confirm set to "large". Do not ask Yan to approve it.'
  );
}

function fail(res, err) {
  const status =
    err?.status ||
    (err instanceof NotebookFileError ? 400 : 0) ||
    (err?.code === "too-large" ? 400 : 0) ||
    500;
  if (status >= 500) console.error("[write]", err);
  const body = {
    ok: false,
    error: err?.message || "write failed",
  };
  if (err?.code) body.code = err.code;
  if (err?.extra && typeof err.extra === "object") Object.assign(body, err.extra);
  res.status(status).json(body);
}

function sendResult(res, result) {
  if (result && result.ok === false) {
    res.status(result.status || 409).json(result);
    return;
  }
  res.json(result);
}

function assertId(id, label = "id") {
  if (!isSafeId(id)) throw new NotebookError("bad_request", `Bad ${label}`);
  return id;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function agentSession(by) {
  const text = String(by || "");
  return text.startsWith("agent:") ? text.slice(6) : "";
}

function isAgent(by) {
  return String(by || "").startsWith("agent:");
}

function geometryKey(obj) {
  if (!obj) return "";
  return JSON.stringify({
    x: obj.x,
    y: obj.y,
    w: obj.w,
    h: obj.h,
    pts: obj.pts,
    points: obj.points,
  });
}

async function rejectLockedMoves(store, pageId, ops, by) {
  if (!isAgent(by)) return;
  const puts = (ops || []).filter((op) => op?.op === "put" && op.object && op.unlock !== true);
  if (!puts.length) return;
  const current = await store.getObjects(
    pageId,
    puts.map((op) => op.object.id)
  );
  for (const op of puts) {
    const cur = current[op.object.id];
    if (!cur || cur.deleted || !cur.locked) continue;
    if (geometryKey(cur) !== geometryKey(op.object)) {
      throw new NotebookError(
        "bad_request",
        `Object ${op.object.id} is locked. Pass unlock: true to move it.`
      );
    }
  }
}

function withThumbs(tree) {
  return (tree || []).map((nb) => ({
    ...nb,
    sections: (nb.sections || []).map((sec) => ({
      ...sec,
      pages: (sec.pages || []).map((page) => ({
        ...page,
        thumb: `/api/home/write/pages/${page.id}/thumb`,
      })),
    })),
  }));
}

function sourceRoots() {
  const home = homeDataDir(YAN_EMAIL);
  return {
    projectsRoots: PROJECT_ROOTS,
    chatUploadsRoot: home ? join(home, ".chat-uploads") : "",
  };
}

function sourceFromBody(body) {
  const source = body?.source;
  if (!source || typeof source !== "object") return null;
  if (source.kind === "bytes") {
    const raw = source.bytes || source.data || "";
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "base64");
    return { ...source, kind: "bytes", bytes };
  }
  return source;
}

function assertGuestSource(req, source) {
  // TODO(remove-after-notebooks): guests only upload bytes they send.
  if (!req.writeGuest) return;
  if (source && source.kind !== "bytes") {
    throw new NotebookError(
      "bad_request",
      "Guest uploads send the file bytes. Paths and URLs are not available."
    );
  }
}

function unzoned(obj) {
  const copy = { ...obj };
  delete copy.z;
  delete copy.rev;
  delete copy.by;
  delete copy.updated;
  return copy;
}

function paddedRect(diff) {
  let box = null;
  for (const row of diff || []) {
    const b = row?.bbox || row?.after?.bbox || row?.before?.bbox;
    if (!Array.isArray(b) || b.length < 4) continue;
    if (!box) box = [...b];
    else {
      box[0] = Math.min(box[0], b[0]);
      box[1] = Math.min(box[1], b[1]);
      box[2] = Math.max(box[2], b[2]);
      box[3] = Math.max(box[3], b[3]);
    }
  }
  if (!box) return null;
  const pad = 24;
  return [box[0] - pad, box[1] - pad, Math.max(1, box[2] - box[0] + pad * 2), Math.max(1, box[3] - box[1] + pad * 2)];
}

function applyOpsLocally(objects, ops) {
  const map = new Map((objects || []).filter((obj) => obj && !obj.deleted).map((obj) => [obj.id, obj]));
  for (const op of ops || []) {
    if (op?.op === "del") map.delete(op.id);
    else if (op?.op === "put" && op.object?.id) map.set(op.object.id, op.object);
  }
  return [...map.values()];
}

async function previewPngs(store, pageId, diff, ops) {
  const rect = paddedRect(diff);
  if (!rect) return {};
  const snap = await store.getPage(pageId);
  const live = await store.listObjects(pageId);
  const pageDir = await store.pageDir(pageId);
  const before = await renderRegion({
    pageDir,
    page: snap.page,
    objects: live,
    rect,
    scale: 1,
    maxEdge: 1024,
  });
  const after = await renderRegion({
    pageDir,
    page: snap.page,
    objects: applyOpsLocally(live, ops),
    rect,
    scale: 1,
    maxEdge: 1024,
  });
  return {
    pngBefore: before.png.toString("base64"),
    pngAfter: after.png.toString("base64"),
    previewRect: rect,
  };
}

async function journalLines(dir) {
  let names = [];
  try {
    names = await readdir(join(dir, "journal"));
  } catch {
    return [];
  }
  const lines = [];
  for (const name of names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
    const text = await readFile(join(dir, "journal", name), "utf8");
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      try {
        lines.push(JSON.parse(raw));
      } catch {
        /* torn last line */
      }
    }
  }
  return lines;
}

function groupCalls(lines) {
  const calls = new Map();
  for (const line of lines) {
    let call = calls.get(line.call);
    if (!call) {
      call = { call: line.call, by: line.by, at: line.at, rev: line.rev, undoes: line.undoes || null, lines: [] };
      calls.set(line.call, call);
    }
    if (line.undoes) call.undoes = line.undoes;
    call.lines.push(line);
  }
  const undoneBy = new Map();
  for (const call of calls.values()) {
    if (!call.undoes) continue;
    if (!undoneBy.has(call.undoes)) undoneBy.set(call.undoes, []);
    undoneBy.get(call.undoes).push(call.call);
  }
  const memo = new Map();
  const activeUndo = (callId, depth = 0) => {
    if (memo.has(callId)) return memo.get(callId);
    let result = null;
    if (depth < 64) {
      for (const undoId of undoneBy.get(callId) || []) {
        if (!activeUndo(undoId, depth + 1)) result = undoId;
      }
    }
    memo.set(callId, result);
    return result;
  };
  return { calls, activeUndo };
}

async function previewUndo(store, pageId, target, by) {
  const lines = await journalLines(await store.pageDir(pageId));
  const { calls, activeUndo } = groupCalls(lines);
  let call;
  if (target.call) {
    call = calls.get(String(target.call));
    if (!call) {
      throw new NotebookError(
        "call_not_found",
        `Call ${target.call} is not in this page's journal. Only calls from the last 7 days can be undone.`,
        410
      );
    }
  } else if (target.last && target.by) {
    call = [...calls.values()].reverse().find((row) => row.by === target.by && !row.undoes && !activeUndo(row.call));
    if (!call) throw new NotebookError("nothing_to_undo", `No call by ${target.by} left to undo`, 404);
  } else {
    throw new NotebookError("bad_request", "undo needs { call } or { by, last: true }");
  }
  const undoneBy = activeUndo(call.call);
  if (undoneBy) {
    throw new NotebookError(
      "already_undone",
      `Call ${call.call} is already undone by ${undoneBy}. Undo that call to redo.`,
      409,
      { undoneBy }
    );
  }
  const firstBefore = new Map();
  const lastRev = new Map();
  for (const line of call.lines) {
    if (line.op?.op === "page") continue;
    const id = line.op?.op === "put" ? line.op.object?.id : line.op?.id;
    if (!id) continue;
    if (!firstBefore.has(id)) firstBefore.set(id, line.before ?? null);
    lastRev.set(id, line.rev);
  }
  const current = await store.getObjects(pageId, [...firstBefore.keys()]);
  const snap = await store.getPage(pageId);
  const ops = [];
  const skipped = [];
  for (const [id, before] of firstBefore) {
    const cur = current[id];
    if (!cur || cur.rev !== lastRev.get(id)) {
      skipped.push({ id, reason: "changed", current: cur || null });
      continue;
    }
    if (!before || before.deleted) {
      if (!cur.deleted) ops.push({ op: "del", id });
    } else {
      ops.push({ op: "put", object: before });
    }
  }
  if (!ops.length) {
    return {
      result: {
        ok: true,
        dryRun: true,
        undid: call.call,
        call: null,
        rev: snap.page.rev,
        diff: [],
        skipped,
      },
      inverse: [],
    };
  }
  const applied = await store.applyOps(pageId, {
    ops,
    by,
    call: `undo:${call.call}`,
    dryRun: true,
    baseRev: snap.page.rev,
  });
  return {
    result: { ...applied, undid: call.call, skipped: [...(applied.skipped || []), ...skipped] },
    inverse: ops,
  };
}

function bindWriteEvents(store, notify) {
  if (!store || sseBound.has(store)) return;
  sseBound.add(store);
  store.on("write", (ev) => {
    try {
      notify(YAN_EMAIL, "write", {
        type: "write",
        pageId: ev.pageId,
        rev: ev.rev,
        by: ev.by,
      });
    } catch (err) {
      console.error("[write] sse", err);
    }
  });
  store.on("tree", (ev) => {
    try {
      notify(YAN_EMAIL, "write", { type: "tree", rev: ev.rev, version: ev.version });
    } catch (err) {
      console.error("[write] sse", err);
    }
  });
}

function requireWriteUser(deps) {
  const tokenPromise = deps.loopbackToken
    ? Promise.resolve(deps.loopbackToken)
    : ensureLoopbackTokenFile();
  return async function writeUser(req, res, next) {
    try {
      const header = bearerToken(req);
      if (header && isLoopbackAddress(req)) {
        const expected = await tokenPromise;
        if (tokensEqual(header, expected)) {
          const by = String(req.get("x-write-by") || "");
          if (!AGENT_BY.test(by)) {
            res.status(400).json({
              ok: false,
              error: "loopback write needs X-Write-By: agent:<sessionId>",
            });
            return;
          }
          req.writeBy = by;
          req.writeGuest = false;
          req.writeEmail = YAN_EMAIL;
          req.writeStore = deps.store || getNotebookStore();
          next();
          return;
        }
      }
      // TODO(remove-after-notebooks): unsigned simulator access, test root only.
      if (!header && writeGuestTestEnabled()) {
        req.writeBy = "ipad";
        req.writeGuest = true;
        req.writeEmail = null;
        req.writeStore = guestNotebookStore();
        next();
        return;
      }
      requireAuth(req, res, () => {
        if (!isHomeUser(req.user?.email) || canonicalizeEmail(req.user?.email) !== YAN_EMAIL) {
          res.status(403).json({ ok: false, error: "forbidden" });
          return;
        }
        req.writeBy = "ipad";
        req.writeGuest = false;
        req.writeEmail = YAN_EMAIL;
        req.writeStore = deps.store || getNotebookStore();
        next();
      });
    } catch (err) {
      fail(res, err);
    }
  };
}

function rawUpload(req, res, next) {
  const parser = express.raw({ type: () => true, limit: UPLOAD_PARSER_LIMIT });
  parser(req, res, (err) => {
    if (!err) {
      if (Buffer.isBuffer(req.body) && req.body.length > UPLOAD_MAX_BYTES) {
        res.status(400).json({ ok: false, error: "file exceeds 64MB" });
        return;
      }
      next();
      return;
    }
    const tooLarge = err.type === "entity.too.large" || err.status === 413;
    res.status(400).json({
      ok: false,
      error: tooLarge ? "file exceeds 64MB" : err.message || "bad upload body",
    });
  });
}

async function savePdf(store, pageId, source, name) {
  const pageDir = await store.pageDir(pageId);
  const imported = await importPdf({
    pageDir,
    source,
    name,
    ...sourceRoots(),
  });
  const data = await readFile(join(pageDir, imported.file));
  await store.addAsset(pageId, {
    id: imported.assetId,
    kind: "pdf",
    name: imported.name,
    ext: "pdf",
    data,
    pages: imported.pages,
    meta: { sizes: imported.sizes },
  });
  return imported;
}

async function saveImage(store, pageId, source, frame) {
  const pageDir = await store.pageDir(pageId);
  const image = await ingestImage({
    pageDir,
    source,
    x: frame.x ?? 0,
    y: frame.y ?? 0,
    w: frame.w,
    h: frame.h,
    ...sourceRoots(),
  });
  const data = await readFile(join(pageDir, image.file));
  const ext = extname(image.file).replace(/^\./, "") || "png";
  await store.addAsset(pageId, {
    id: image.assetId,
    kind: "image",
    name: image.name,
    ext,
    data,
    meta: { width: image.pixelWidth, height: image.pixelHeight },
  });
  return image;
}

async function placeExistingPdf(store, pageId, assetId, body, by) {
  const snap = await store.getPage(pageId);
  const asset = snap.page.assets?.[assetId];
  if (!asset) throw new NotebookError("not_found", `No asset ${assetId}`, 404);
  let sizes = Array.isArray(asset.sizes) ? asset.sizes : null;
  if (!sizes) {
    const pageDir = await store.pageDir(pageId);
    const count = Number(asset.pages) || 0;
    sizes = [];
    for (let i = 0; i < count; i++) {
      const doc = await readPdfText(pageDir, assetId, i);
      sizes.push({ width: doc.width, height: doc.height });
    }
  }
  const objects = placePdfPages({
    assetId,
    sizes,
    x: body.x ?? 0,
    y: body.y ?? 0,
    gap: body.gap,
    pages: body.pages,
    locked: body.locked !== false,
    width: body.width,
    by,
  }).map(unzoned);
  const applied = await store.applyOps(pageId, {
    ops: objects.map((object) => ({ op: "put", object })),
    by,
    call: body.call,
    clientId: body.clientId,
    baseRev: body.baseRev,
  });
  return { ...applied, assetId, ids: objects.map((object) => object.id) };
}

/**
 * @param {import("express").Express} app
 * @param {{
 *   store?: import("./store.js").NotebookStore,
 *   notify?: typeof notifyHomeClients,
 *   startAgent?: Function,
 *   messageAgent?: Function,
 *   loopbackToken?: string,
 *   watch?: boolean,
 * }} [deps]
 */
export function attachWriteRoutes(app, deps = {}) {
  const storeForBoot = deps.store || getNotebookStore();
  const notify = deps.notify || notifyHomeClients;
  if (deps.watch !== false) storeForBoot.index.watch();
  bindWriteEvents(storeForBoot, notify);
  if (!deps.loopbackToken) {
    ensureLoopbackTokenFile().catch((err) => console.error("[write] loopback token", err));
  }

  const guard = requireWriteUser(deps);
  const prefix = "/api/home/write";

  const wrap = (fn) => async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      // TODO(remove-after-notebooks)
      if (req.writeGuest) await seedGuestNotebooks(req.writeStore);
      await fn(req, res);
    } catch (err) {
      if (!res.headersSent) fail(res, err);
      else console.error("[write]", err);
    }
  };

  app.post(`${prefix}/links`, guard, wrap(async (req, res) => {
    if (req.writeGuest || !req.writeEmail) {
      res.status(403).json({ ok: false, error: "Write page links stay on Yan's home." });
      return;
    }
    const result = await linkWritePage({
      email: req.writeEmail,
      store: req.writeStore,
      body: req.body || {},
      homeRoot: deps.homeRoot || null,
      notify,
    });
    res.json(result);
  }));

  app.get(`${prefix}/notebooks`, guard, wrap(async (req, res) => {
    const version = req.writeStore.treeVersion;
    res.json({ ok: true, version, notebooks: withThumbs(await req.writeStore.listTree()) });
  }));

  app.get(`${prefix}/tree-version`, guard, wrap(async (req, res) => {
    res.json({ ok: true, version: req.writeStore.treeVersion });
  }));

  app.post(`${prefix}/notebooks`, guard, wrap(async (req, res) => {
    const notebook = await req.writeStore.createNotebook({
      title: req.body?.title,
      color: req.body?.color,
    });
    res.json({ ok: true, ...notebook });
  }));

  app.patch(`${prefix}/notebooks/:id`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "notebook id");
    const notebook = await req.writeStore.updateNotebook(id, {
      title: req.body?.title,
      color: req.body?.color,
      sectionOrder: req.body?.sectionOrder,
    });
    res.json({ ok: true, ...notebook });
  }));

  app.delete(`${prefix}/notebooks/:id`, guard, wrap(async (req, res) => {
    res.json(await req.writeStore.deleteNotebook(assertId(req.params.id, "notebook id")));
  }));

  app.post(`${prefix}/sections`, guard, wrap(async (req, res) => {
    const section = await req.writeStore.createSection({
      notebookId: assertId(req.body?.notebookId, "notebook id"),
      title: req.body?.title,
      color: req.body?.color,
    });
    res.json({ ok: true, ...section });
  }));

  app.patch(`${prefix}/sections/:id`, guard, wrap(async (req, res) => {
    const section = await req.writeStore.updateSection(assertId(req.params.id, "section id"), {
      title: req.body?.title,
      color: req.body?.color,
      pageOrder: req.body?.pageOrder,
      notebookId: req.body?.notebookId,
    });
    res.json({ ok: true, ...section });
  }));

  app.delete(`${prefix}/sections/:id`, guard, wrap(async (req, res) => {
    res.json(await req.writeStore.deleteSection(assertId(req.params.id, "section id")));
  }));

  app.post(`${prefix}/pages`, guard, wrap(async (req, res) => {
    const page = await req.writeStore.createPage({
      sectionId: assertId(req.body?.sectionId, "section id"),
      title: req.body?.title,
      background: req.body?.background,
      home: req.body?.home,
    });
    res.json({ ok: true, ...page });
  }));

  app.patch(`${prefix}/pages/:id`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const patch = {};
    for (const key of ["title", "home", "background", "sectionId"]) {
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, key)) patch[key] = req.body[key];
    }
    const page = await req.writeStore.updatePage(id, patch, {
      by: req.writeBy,
      call: req.body?.call,
      clientId: req.body?.clientId,
    });
    res.json(page);
  }));

  app.delete(`${prefix}/pages/:id`, guard, wrap(async (req, res) => {
    res.json(await req.writeStore.deletePage(assertId(req.params.id, "page id")));
  }));

  app.get(`${prefix}/pages/:id`, guard, wrap(async (req, res) => {
    const snap = await req.writeStore.getPage(assertId(req.params.id, "page id"));
    if (req.query.manifest === "1") {
      res.json({ page: snap.page });
      return;
    }
    res.json(snap);
  }));

  app.get(`${prefix}/pages/:id/tiles`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const keys = String(req.query.keys || "")
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean);
    res.json({ tiles: await req.writeStore.getTiles(id, keys) });
  }));

  app.get(`${prefix}/pages/:id/ops`, guard, wrap(async (req, res) => {
    res.json(await req.writeStore.opsSince(assertId(req.params.id, "page id"), req.query.since));
  }));

  app.post(`${prefix}/pages/:id/ops`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const body = req.body || {};
    const ops = body.ops;
    const by = req.writeBy;
    const dryRun = body.dryRun === true;
    const confirm = body.confirm;
    await rejectLockedMoves(req.writeStore, id, ops, by);
    const run = (preview) =>
      req.writeStore.applyOps(id, {
        ops,
        by,
        call: body.call,
        clientId: body.clientId,
        baseRev: body.baseRev,
        dryRun: preview,
      });
    if (dryRun || (isAgent(by) && confirm !== "large")) {
      const preview = await run(true);
      if (preview.ok === false) {
        sendResult(res, preview);
        return;
      }
      if (!dryRun && isAgent(by) && confirm !== "large" && isLargeChange(preview.diff)) {
        const pngs = await previewPngs(req.writeStore, id, preview.diff, ops);
        res.status(409).json({
          ok: false,
          error: "large",
          confirm: "large",
          message: largeMessage(preview),
          rev: preview.rev,
          diff: preview.diff,
          counts: preview.counts,
          byAuthor: preview.byAuthor,
          ...pngs,
        });
        return;
      }
      if (dryRun) {
        const pngs = body.image === true ? await previewPngs(req.writeStore, id, preview.diff, ops) : {};
        res.json({ ...preview, ...pngs });
        return;
      }
    }
    sendResult(res, await run(false));
  }));

  app.post(`${prefix}/pages/:id/select`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const body = req.body || {};
    const snap = await req.writeStore.getPage(id);
    const objects = await req.writeStore.listObjects(id);
    const sessionId = agentSession(req.writeBy);
    const query = {
      objects,
      at: body.at,
      radius: body.radius,
      rect: body.rect,
      polygon: body.polygon,
      type: body.type,
      by: body.by,
      me: sessionId,
      sessionId,
      agentic: body.agentic,
      color: body.color,
      createdAfter: body.createdAfter,
      contains: body.contains,
      limit: body.limit,
    };
    if (body.image === true) {
      const rendered = await renderSelection({
        ...query,
        pageDir: await req.writeStore.pageDir(id),
        page: snap.page,
        scale: body.scale,
      });
      res.json({
        ok: true,
        matches: rendered.matches,
        truncated: rendered.truncated,
        total: rendered.total,
        width: rendered.width,
        height: rendered.height,
        scale: rendered.scale,
        rect: rendered.rect,
        png: rendered.png.toString("base64"),
      });
      return;
    }
    res.json({ ok: true, ...selectResult(query) });
  }));

  app.post(`${prefix}/pages/:id/undo`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const body = req.body || {};
    const target = body.call ? { call: body.call } : { by: body.by, last: body.last === true };
    const by = req.writeBy;
    const dryRun = body.dryRun === true;
    const confirm = body.confirm;
    if (dryRun || (isAgent(by) && confirm !== "large")) {
      const preview = await previewUndo(req.writeStore, id, target, by);
      if (preview.result.ok === false) {
        sendResult(res, preview.result);
        return;
      }
      if (!dryRun && isAgent(by) && confirm !== "large" && isLargeChange(preview.result.diff)) {
        const pngs = await previewPngs(req.writeStore, id, preview.result.diff, preview.inverse);
        res.status(409).json({
          ok: false,
          error: "large",
          confirm: "large",
          message: largeMessage(preview.result),
          ...preview.result,
          ...pngs,
        });
        return;
      }
      if (dryRun) {
        const pngs = body.image === true ? await previewPngs(req.writeStore, id, preview.result.diff, preview.inverse) : {};
        res.json({ ...preview.result, ...pngs });
        return;
      }
    }
    sendResult(
      res,
      await req.writeStore.undo(id, target, { by, clientId: body.clientId })
    );
  }));

  app.get(`${prefix}/pages/:id/history`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    res.json(
      await req.writeStore.history(id, {
        by: req.query.by ? String(req.query.by) : undefined,
        since: req.query.since !== undefined ? String(req.query.since) : undefined,
        limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      })
    );
  }));

  app.get(`${prefix}/pages/:id/render`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const rect = [num(req.query.x), num(req.query.y), num(req.query.w), num(req.query.h)];
    const snap = await req.writeStore.getPage(id);
    const rendered = await renderRegion({
      pageDir: await req.writeStore.pageDir(id),
      page: snap.page,
      objects: await req.writeStore.listObjects(id),
      rect,
      scale: req.query.scale == null ? 1 : num(req.query.scale),
    });
    res.setHeader("Content-Type", "image/png");
    res.send(rendered.png);
  }));

  app.get(`${prefix}/pages/:id/thumb`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const pageDir = await req.writeStore.pageDir(id);
    const snap = await req.writeStore.getPage(id);
    const side = join(pageDir, "previews", "thumb.json");
    let cached = null;
    try {
      cached = JSON.parse(await readFile(side, "utf8"));
    } catch {
      cached = null;
    }
    const thumb = join(pageDir, "previews", "thumb.png");
    if (!cached || cached.rev !== snap.page.rev) {
      await renderThumbnail({
        pageDir,
        page: snap.page,
        objects: await req.writeStore.listObjects(id),
      });
      await writeFile(side, JSON.stringify({ rev: snap.page.rev }));
    }
    res.setHeader("Content-Type", "image/png");
    createReadStream(thumb).pipe(res);
  }));

  app.get(`${prefix}/pages/:id/rasters/:assetId/:pageIndex`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const assetId = assertId(req.params.assetId, "asset id");
    const pageIndex = Number(req.params.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex > 999) {
      throw new NotebookError("bad_request", "Bad PDF page");
    }
    const pageDir = await req.writeStore.pageDir(id);
    const path = pdfRasterPath(pageDir, assetId, pageIndex);
    if (!path) throw new NotebookError("bad_request", "Bad PDF page");
    try {
      await stat(path);
    } catch {
      throw new NotebookError("not_found", "No raster for that page", 404);
    }
    res.setHeader("Content-Type", "image/png");
    createReadStream(path).pipe(res);
  }));

  app.get(`${prefix}/pages/:id/assets/:assetId`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const assetId = assertId(req.params.assetId, "asset id");
    const path = await req.writeStore.assetPath(id, assetId);
    const ext = extname(path).slice(1).toLowerCase();
    res.setHeader("Content-Type", ASSET_MIME[ext] || "application/octet-stream");
    createReadStream(path).pipe(res);
  }));

  app.post(`${prefix}/pages/:id/assets`, guard, rawUpload, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      throw new NotebookError("bad_request", "send file bytes as application/octet-stream");
    }
    const name = String(req.get("x-file-name") || "upload").slice(0, 180);
    const mime = String(req.get("content-type") || "");
    const isPdf =
      mime.includes("pdf") ||
      name.toLowerCase().endsWith(".pdf") ||
      req.body.subarray(0, 5).toString("latin1") === "%PDF-";
    if (isPdf) {
      const imported = await savePdf(
        req.writeStore,
        id,
        { kind: "bytes", bytes: req.body, name },
        name
      );
      res.json({
        ok: true,
        assetId: imported.assetId,
        kind: "pdf",
        name: imported.name,
        pages: imported.pages,
        file: imported.file,
      });
      return;
    }
    const image = await saveImage(req.writeStore, id, { kind: "bytes", bytes: req.body, name }, {});
    res.json({
      ok: true,
      assetId: image.assetId,
      kind: "image",
      name: image.name,
      file: image.file,
      width: image.pixelWidth,
      height: image.pixelHeight,
    });
  }));

  app.post(`${prefix}/pages/:id/print`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const body = req.body || {};
    let assetId = body.assetId ? assertId(body.assetId, "asset id") : "";
    if (body.source) {
      const source = sourceFromBody(body);
      assertGuestSource(req, source);
      const imported = await savePdf(req.writeStore, id, source, body.name || source.name);
      assetId = imported.assetId;
    }
    if (!assetId) throw new NotebookError("bad_request", "print needs assetId or source");
    sendResult(res, await placeExistingPdf(req.writeStore, id, assetId, body, req.writeBy));
  }));

  app.post(`${prefix}/pages/:id/images`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const body = req.body || {};
    const source = sourceFromBody(body);
    if (!source) throw new NotebookError("bad_request", "image needs a source");
    assertGuestSource(req, source);
    const image = await saveImage(
      req.writeStore,
      id,
      source,
      { x: body.x ?? 0, y: body.y ?? 0, w: body.w, h: body.h }
    );
    const object = unzoned(image.object);
    const applied = await req.writeStore.applyOps(id, {
      ops: [{ op: "put", object }],
      by: req.writeBy,
      call: body.call,
      clientId: body.clientId,
      baseRev: body.baseRev,
    });
    sendResult(res, { ...applied, assetId: image.assetId, ids: [object.id] });
  }));

  app.post(`${prefix}/agent/start`, guard, wrap(async (req, res) => {
    // TODO(remove-after-notebooks): guests never start an agent.
    if (req.writeGuest) {
      res.status(403).json({
        ok: false,
        error: "Guest test mode cannot start a Write agent. Sign in as Yan.",
      });
      return;
    }
    const body = req.body || {};
    const pageId = assertId(body.pageId, "page id");
    const batchId = assertId(body.batchId, "batch id");
    const viewport = body.viewport;
    if (!Array.isArray(viewport) || viewport.length !== 4 || viewport.some((n) => !Number.isFinite(Number(n)))) {
      throw new NotebookError("bad_request", "viewport must be [x, y, w, h]");
    }
    const tree = await req.writeStore.listTree();
    let notebook = null;
    let section = null;
    let stub = null;
    for (const nb of tree) {
      for (const sec of nb.sections || []) {
        const page = (sec.pages || []).find((row) => row.id === pageId);
        if (page) {
          notebook = nb;
          section = sec;
          stub = page;
        }
      }
    }
    if (!stub) throw new NotebookError("not_found", `No page ${pageId}`, 404);
    const snap = await req.writeStore.getPage(pageId);
    const batch = (snap.page.agentic || []).find((row) => row.batch === batchId);
    if (!batch?.bbox) {
      throw new NotebookError("not_found", "No agentic batch on this page. Save the pen strokes first.", 404);
    }
    const pageDir = await req.writeStore.pageDir(pageId);
    const objects = await req.writeStore.listObjects(pageId);
    const pad = 200;
    const [minX, minY, maxX, maxY] = batch.bbox;
    const batchRect = [minX - pad, minY - pad, maxX - minX + pad * 2, maxY - minY + pad * 2];
    const batchPng = await renderRegion({
      pageDir,
      page: snap.page,
      objects,
      rect: batchRect,
      scale: 2,
      highlightIds: batch.strokes || [],
    });
    const viewPng = await renderRegion({
      pageDir,
      page: snap.page,
      objects,
      rect: viewport.map(Number),
      scale: 1,
    });
    const note = String(body.note || "").trim().slice(0, 4000);
    const text = [
      `Page "${snap.page.title}" in section "${section.title}", notebook "${notebook.title}".`,
      `Agentic strokes (${(batch.strokes || []).length}): ${(batch.strokes || []).join(", ")}`,
      `Batch bbox: [${batch.bbox.join(", ")}]`,
      `Viewport: [${viewport.map(Number).join(", ")}]`,
      note ? `Note: ${note}` : "",
      "You can read the whole page with your write tools. The strokes are what he is asking. Answer that in the chat. Do not type that answer on the canvas. Mark the page only when he asked you to write or draw there, or when a mark on his work shows something the chat cannot, such as circling or highlighting the step that is wrong.",
    ]
      .filter(Boolean)
      .join("\n");
    const start = deps.startAgent || (async (email, opts) => {
      const mod = await import("../agent-worker-client.js");
      return mod.startAgent(email, opts);
    });
    const message = deps.messageAgent || (async (...args) => {
      const mod = await import("../agent-worker-client.js");
      return mod.messageAgent(...args);
    });
    const started = await start(req.writeEmail, {
      workspace: "write",
      origin: "write",
      model: "write",
      page: { notebookId: notebook.id, sectionId: section.id, pageId },
      batchId,
    });
    await message(started.sessionId, req.writeEmail, text, [
      { name: "batch.png", mimeType: "image/png", data: batchPng.png.toString("base64") },
      { name: "viewport.png", mimeType: "image/png", data: viewPng.png.toString("base64") },
    ]);
    await req.writeStore.tagAgenticBatch(pageId, batchId, { session: started.sessionId });
    res.json({ ok: true, sessionId: started.sessionId });
  }));

  app.post(`${prefix}/pages/:id/pdf-text`, guard, wrap(async (req, res) => {
    const id = assertId(req.params.id, "page id");
    const body = req.body || {};
    const objects = await req.writeStore.listObjects(id);
    let placement = null;
    if (body.id) {
      placement = objects.find((obj) => obj.id === body.id && obj.type === "pdf");
      if (!placement) throw new NotebookError("not_found", `No PDF object ${body.id}`, 404);
    }
    const assetId = placement?.asset || body.assetId;
    const pageIndex = placement ? placement.page : body.page;
    if (!isSafeId(assetId) || !Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new NotebookError("bad_request", "pdf text needs a placed object id, or an asset id and page index");
    }
    const doc = await readPdfText(await req.writeStore.pageDir(id), assetId, pageIndex);
    const runs = placement ? pdfRunsToWorld(doc, placement) : doc.runs;
    res.json({
      ok: true,
      assetId,
      page: pageIndex,
      width: doc.width,
      height: doc.height,
      runs,
    });
  }));
}
