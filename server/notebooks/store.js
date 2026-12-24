/**
 * Write tab notebook store. The Mac Express API is the only writer.
 *
 * Public API (all ids are ULIDs; every method is async unless noted):
 *
 *   getNotebookStore()            shared store on NOTEBOOKS_DIR (sync)
 *   new NotebookStore({ root, now, journalDays, tombstoneDays })
 *                                 `now()` returns a Date; tests pass a fake clock
 *
 * Tree (one queue for all folder changes):
 *   listTree()                    [{ id, title, color, hidden, created, sections: [{ id, title, color,
 *                                   pages: [{ id, title, created, updated, rev }] }] }]
 *   createNotebook({ title, color })                  -> notebook.json
 *   updateNotebook(id, { title, color, hidden, sectionOrder }) -> notebook.json (title renames the folder)
 *   deleteNotebook(id)                                -> { ok, trashed } (moved to .trash/)
 *   createSection({ notebookId, title, color })
 *   updateSection(id, { title, color, pageOrder, notebookId })   notebookId moves it
 *   deleteSection(id)
 *   createPage({ sectionId, title, background, home }) -> page.json
 *   updatePage(id, { title, home, background, sectionId }, { by, call, clientId })
 *                                 sectionId moves it. `background` is "#RRGGBB" (default "#FFFFFF");
 *                                 a change is journaled as { op: "page", set: { background } },
 *                                 bumps rev, and is undoable. Returns page.json plus `call`.
 *   deletePage(id)
 *
 * Page reads (queued behind writes, return copies):
 *   getPage(id)                   { page, tiles: { "0_0": tile } }
 *   getTiles(id, keys)            { key: tile | null }
 *   readRegion(id, [minX, minY, maxX, maxY], { includeDeleted, includeFaded })  objects, each once
 *   getObjects(id, ids)           { id: object | null }
 *   listObjects(id, { includeDeleted, includeFaded })
 *                                 faded agentic ink is omitted unless includeFaded
 *   opsSince(id, since)           { rev, ops: [{ rev, call, by, op }] }
 *                                 or { rev, reload: true, tiles: { key: tileRev }, background }
 *                                 `background` is the current page hex. A reload has no journal,
 *                                 so the client cannot recover a background change from ops.
 *   history(id, { by, since, limit })  calls newest first, see `history` below
 *   pageDir(id) / assetPath(id, assetId)   absolute paths, inside the root
 *
 * Page writes (one promise queue per page):
 *   applyOps(id, { ops, by, call, clientId, baseRev, dryRun })
 *     ops: [{ op: "put", object, expectRev? } | { op: "del", id, expectRev? }]
 *     by: "ipad" | "agent:<sessionId>" (set by the caller from auth, never from the body)
 *     ok:     { ok: true, rev, call, diff, counts, byAuthor, conflicts: [{ id, rev, by, file }],
 *               noop: [id], skipped: [{ id, reason }] }
 *     dryRun: same shape plus dryRun: true, wouldBeRev; nothing is written
 *     stale:  { ok: false, error: "stale", status: 409, rev, rejected: [{ index, id, expectRev, current }] }
 *             A stale expectRev rejects the whole call so an agent never half-applies an edit.
 *   undo(id, { call } | { by, last: true }, { by, clientId })
 *     Applies the inverse as call "undo:<call>". Objects changed since are skipped
 *     and listed in `skipped`. Redo is undo of the returned `call`.
 *     Throws NotebookError call_not_found (410) past the 7-day journal.
 *   addAsset(id, { id?, kind, name, ext, data | srcPath, pages?, meta? })  -> { id, file, path }
 *   tagAgenticBatch(id, batch, { session })
 *   maintain(id?)                 prune journal days past retention, compact old tombstones
 *
 * Events: the store is an EventEmitter. Every committed write emits
 *   "write" { type: "write", pageId, rev, by }
 * Every committed tree change (notebook, section, or page created, edited,
 * moved, or deleted) bumps `treeRev` and emits
 *   "tree" { type: "tree", rev, version }
 *
 * Errors are NotebookError { code, status, message, extra }.
 */

import { EventEmitter } from "node:events";
import {
  appendFile,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, basename } from "node:path";
import { randomBytes } from "node:crypto";
import { withCloudRetry } from "../cloud-storage-io.js";
import {
  NOTEBOOKS_DIR,
  NotebookIndex,
  TILE_SIZE,
  assertInside,
  conflictCopyOf,
  homeTileKey,
  isIgnoredName,
  isSafeId,
  isTileFile,
  pageFolderName,
  parseTileKey,
  safeName,
  tileKeysForBbox,
  ulid,
} from "./paths.js";

const DAY_MS = 86_400_000;
const OBJECT_TYPES = new Set(["stroke", "text", "shape", "image", "pdf"]);
/** Point arrays on a stroke. Dropped once agentic ink has faded, so the page file cannot be redrawn. */
const STROKE_INK_FIELDS = ["pts", "dt", "az", "alt", "sz", "op", "ss"];
const SERVER_FIELDS = ["rev", "by", "updated"];
const MAX_OPS = 5000;
const Z_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";
const JOURNAL_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
export const DEFAULT_BACKGROUND = "#FFFFFF";

function cleanBackground(value) {
  if (typeof value !== "string" || !HEX_RE.test(value)) {
    throw new NotebookError("bad_request", "background must be a #RRGGBB hex color");
  }
  return value.toUpperCase();
}

/** A notebook or section color is `#RRGGBB`, or null for the default. */
function cleanColor(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !HEX_RE.test(value)) {
    throw new NotebookError("bad_request", "color must be a #RRGGBB hex color, or null to clear it");
  }
  return value.toUpperCase();
}

export class NotebookError extends Error {
  constructor(code, message, status = 400, extra = undefined) {
    super(message);
    this.code = code;
    this.status = status;
    if (extra !== undefined) this.extra = extra;
  }
}

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** A stroke the agentic pen already sent. The iPad fades it. Readers should not draw it. */
function dissolvedInk(obj) {
  return obj?.faded === true;
}

function keepForRead(obj, { includeDeleted = false, includeFaded = false } = {}) {
  if (!obj) return false;
  if (obj.deleted && !includeDeleted) return false;
  if (dissolvedInk(obj) && !includeFaded) return false;
  return true;
}

/** Remove the drawable ink from a faded stroke. Leaves the marker so undo can restore the previous object. */
function stripDissolvedInk(obj) {
  if (!dissolvedInk(obj)) return false;
  let stripped = false;
  for (const key of STROKE_INK_FIELDS) {
    if (obj[key] != null) {
      delete obj[key];
      stripped = true;
    }
  }
  return stripped;
}

/** Batch id of a stroke that is still ink on the page. */
function liveAgenticBatch(obj) {
  if (!obj || obj.deleted || dissolvedInk(obj) || obj.type !== "stroke") return null;
  return obj.agentic || null;
}

/** Object content without the fields the server stamps. */
function contentKey(obj) {
  const copy = { ...obj };
  for (const f of SERVER_FIELDS) delete copy[f];
  return stableStringify(copy);
}

const clone = (v) => (v == null ? v : structuredClone(v));

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validBbox(b) {
  return (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    b[0] <= b[2] &&
    b[1] <= b[3]
  );
}

function pointsBbox(points, pad) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (!Array.isArray(p)) return null;
    const [x, y] = p;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (minX === Infinity) return null;
  return [minX - pad, minY - pad, maxX + pad, maxY + pad];
}

/** bbox from geometry when the client left it out. */
export function computeBbox(obj) {
  const half = Number.isFinite(obj.width) ? obj.width / 2 : 0.5;
  if (obj.type === "stroke" && Array.isArray(obj.pts)) return pointsBbox(obj.pts, half);
  if (Array.isArray(obj.points)) return pointsBbox(obj.points, half);
  const { x, y, w, h } = obj;
  if ([x, y, w, h].every(Number.isFinite)) {
    return [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)];
  }
  return null;
}

/** A fractional-index key that sorts after `z`. */
function zAfter(z) {
  if (!z) return "a0";
  const i = Z_DIGITS.indexOf(z[z.length - 1]);
  if (i >= 0 && i < Z_DIGITS.length - 1) return z.slice(0, -1) + Z_DIGITS[i + 1];
  return `${z}1`;
}

/** Short description of an object for diffs and history. */
export function summarizeObject(o) {
  if (!o) return null;
  const s = { type: o.type, by: o.by, rev: o.rev, bbox: o.bbox };
  if (o.deleted) return { ...s, deleted: true };
  if (o.type === "stroke") {
    Object.assign(s, { ink: o.ink, color: o.color, width: o.width, points: o.pts?.length ?? 0 });
    if (o.agentic) s.agentic = o.agentic;
  } else if (o.type === "text") {
    const t = String(o.text ?? "");
    Object.assign(s, { text: t.length > 120 ? `${t.slice(0, 117)}...` : t, x: o.x, y: o.y, w: o.w, h: o.h });
  } else if (o.type === "shape") {
    Object.assign(s, { kind: o.kind, stroke: o.stroke, fill: o.fill });
  } else {
    Object.assign(s, { asset: o.asset, x: o.x, y: o.y, w: o.w, h: o.h });
    if (o.type === "pdf") s.page = o.page;
  }
  if (o.locked) s.locked = true;
  return s;
}

function changedFields(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out = [];
  for (const k of keys) {
    if (SERVER_FIELDS.includes(k)) continue;
    if (stableStringify(a[k]) !== stableStringify(b[k])) out.push(k);
  }
  return out.sort();
}

async function readJsonFile(path) {
  try {
    const text = await withCloudRetry(path, () => readFile(path, "utf8"));
    return JSON.parse(text);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

async function listNames(dir) {
  try {
    return await withCloudRetry(dir, () => readdir(dir));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function tileToJson(tile) {
  return {
    tile: parseTileKey(tile.key),
    rev: tile.rev,
    objects: [...tile.objects.values()],
    stubs: [...tile.stubs.values()],
  };
}

export class NotebookStore extends EventEmitter {
  constructor({ root = NOTEBOOKS_DIR, now, journalDays = 7, tombstoneDays = 30 } = {}) {
    super();
    this.root = resolve(root);
    this.now = typeof now === "function" ? now : () => new Date();
    this.journalDays = journalDays;
    this.tombstoneDays = tombstoneDays;
    this.index = new NotebookIndex(this.root);
    this.treeQueue = Promise.resolve();
    this.treeRev = 0;
    this.treeBoot = randomBytes(4).toString("hex");
    this.pageQueues = new Map();
    this.moveGate = Promise.resolve();
    this.pageCache = new Map();
  }

  // ---------- clock, paths, file helpers ----------

  _date() {
    const d = this.now();
    return d instanceof Date ? d : new Date(d);
  }

  _iso() {
    return this._date().toISOString();
  }

  _day(date = this._date()) {
    return date.toISOString().slice(0, 10);
  }

  _cutoffDay() {
    return this._day(new Date(this._date().getTime() - this.journalDays * DAY_MS));
  }

  _inside(path) {
    return assertInside(this.root, path);
  }

  async _writeJson(path, data, pretty = false) {
    const target = this._inside(path);
    await withCloudRetry(target, async () => {
      await mkdir(dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data));
      await rename(tmp, target);
    });
  }

  async _unlink(path) {
    const target = this._inside(path);
    try {
      await withCloudRetry(target, () => unlink(target));
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  async _rename(from, to) {
    this._inside(from);
    this._inside(to);
    await withCloudRetry(to, async () => {
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
    });
  }

  async _uniqueDir(parent, stem, suffix = "") {
    for (let n = 1; n < 1000; n++) {
      const name = n === 1 ? `${stem}${suffix}` : `${stem} ${n}${suffix}`;
      const path = this._inside(join(parent, name));
      if (!(await exists(path))) return path;
    }
    throw new NotebookError("name_taken", "Too many folders with that name", 409);
  }

  /** Changes on every tree edit and on every API restart, so a client only compares for inequality. */
  get treeVersion() {
    return `${this.treeBoot}.${this.treeRev}`;
  }

  // ---------- queues ----------

  _enqueueTree(fn, { mutates = true } = {}) {
    const task = this.treeQueue.then(fn).then((result) => {
      if (mutates) {
        this.treeRev += 1;
        this.emit("tree", { type: "tree", rev: this.treeRev, version: this.treeVersion });
      }
      return result;
    });
    this.treeQueue = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  _enqueuePage(pageId, fn) {
    const gate = this.moveGate;
    const prev = this.pageQueues.get(pageId) || Promise.resolve();
    const task = prev.then(() => gate).then(fn);
    const tail = task.then(
      () => {},
      () => {}
    );
    this.pageQueues.set(pageId, tail);
    tail.then(() => {
      if (this.pageQueues.get(pageId) === tail) this.pageQueues.delete(pageId);
    });
    return task;
  }

  /** Folder moves wait for queued page work, and page work queued later waits for the move. */
  async _withFolderMove(fn) {
    let release;
    const gate = new Promise((r) => (release = r));
    const prevGate = this.moveGate;
    this.moveGate = prevGate.then(() => gate);
    try {
      await Promise.all([...this.pageQueues.values()]);
      return await fn();
    } finally {
      release();
    }
  }

  // ---------- tree ----------

  async _entry(id, kind) {
    const entry = await this.index.lookup(id, kind);
    if (!entry) throw new NotebookError("not_found", `No ${kind} ${id}`, 404);
    return entry;
  }

  async _manifest(id, kind) {
    const entry = await this._entry(id, kind);
    const data = await readJsonFile(join(entry.dir, `${kind}.json`));
    if (!data) throw new NotebookError("not_found", `No ${kind} ${id}`, 404);
    return { entry, data };
  }

  async listTree() {
    return this._enqueueTree(async () => {
      await this.index.rebuild();
      const byCreated = (a, b) => String(a.created || "").localeCompare(String(b.created || ""));
      const order = (items, ids) => {
        const pos = new Map((Array.isArray(ids) ? ids : []).map((id, i) => [id, i]));
        return items.sort((a, b) => {
          const pa = pos.has(a.id) ? pos.get(a.id) : Infinity;
          const pb = pos.has(b.id) ? pos.get(b.id) : Infinity;
          return pa === pb ? byCreated(a, b) : pa - pb;
        });
      };
      const notebooks = [];
      for (const nbEntry of this.index.children(null)) {
        const nb = await readJsonFile(join(nbEntry.dir, "notebook.json"));
        if (!nb) continue;
        const sections = [];
        for (const secEntry of this.index.children(nb.id)) {
          const sec = await readJsonFile(join(secEntry.dir, "section.json"));
          if (!sec) continue;
          const pages = [];
          for (const pgEntry of this.index.children(sec.id)) {
            const pg = await readJsonFile(join(pgEntry.dir, "page.json"));
            if (!pg) continue;
            pages.push({ id: pg.id, title: pg.title, created: pg.created, updated: pg.updated, rev: pg.rev });
          }
          sections.push({ id: sec.id, title: sec.title, color: sec.color ?? null, created: sec.created, pages: order(pages, sec.pageOrder) });
        }
        notebooks.push({ id: nb.id, title: nb.title, color: nb.color ?? null, hidden: nb.hidden === true, created: nb.created, sections: order(sections, nb.sectionOrder) });
      }
      return notebooks.sort(byCreated);
    }, { mutates: false });
  }

  async createNotebook({ title, color } = {}) {
    return this._enqueueTree(async () => {
      await mkdir(this.root, { recursive: true });
      const id = ulid(this._date().getTime());
      const dir = await this._uniqueDir(this.root, safeName(title));
      const nb = { id, title: String(title ?? "").trim() || "Untitled", color: cleanColor(color), sectionOrder: [], created: this._iso() };
      await this._writeJson(join(dir, "notebook.json"), nb, true);
      this.index.set(id, { kind: "notebook", dir, parentId: null });
      return nb;
    });
  }

  async updateNotebook(id, patch = {}) {
    return this._enqueueTree(async () => {
      const { entry, data } = await this._manifest(id, "notebook");
      if (patch.color !== undefined) data.color = cleanColor(patch.color);
      if (patch.hidden !== undefined) {
        if (typeof patch.hidden !== "boolean") throw new NotebookError("bad_request", "hidden must be true or false");
        data.hidden = patch.hidden;
      }
      if (patch.sectionOrder !== undefined) data.sectionOrder = this._validOrder(patch.sectionOrder, id);
      if (patch.title !== undefined) {
        data.title = String(patch.title).trim() || "Untitled";
        await this._moveFolder(entry, this.root, safeName(data.title));
      }
      await this._writeJson(join(entry.dir, "notebook.json"), data, true);
      return data;
    });
  }

  async deleteNotebook(id) {
    return this._enqueueTree(async () => {
      const entry = await this._entry(id, "notebook");
      return this._trash(id, entry);
    });
  }

  async createSection({ notebookId, title, color } = {}) {
    return this._enqueueTree(async () => {
      const { entry: nbEntry, data: nb } = await this._manifest(notebookId, "notebook");
      const id = ulid(this._date().getTime());
      const dir = await this._uniqueDir(nbEntry.dir, safeName(title));
      const sec = { id, title: String(title ?? "").trim() || "Untitled", color: cleanColor(color), pageOrder: [], created: this._iso() };
      await this._writeJson(join(dir, "section.json"), sec, true);
      this.index.set(id, { kind: "section", dir, parentId: notebookId });
      nb.sectionOrder = [...(nb.sectionOrder || []).filter((x) => x !== id), id];
      await this._writeJson(join(nbEntry.dir, "notebook.json"), nb, true);
      return sec;
    });
  }

  async updateSection(id, patch = {}) {
    return this._enqueueTree(async () => {
      const { entry, data } = await this._manifest(id, "section");
      if (patch.color !== undefined) data.color = cleanColor(patch.color);
      if (patch.pageOrder !== undefined) data.pageOrder = this._validOrder(patch.pageOrder, id);
      if (patch.title !== undefined) data.title = String(patch.title).trim() || "Untitled";
      const target = patch.notebookId && patch.notebookId !== entry.parentId ? patch.notebookId : null;
      if (target) {
        const { entry: dest } = await this._manifest(target, "notebook");
        const from = entry.parentId;
        await this._moveFolder(entry, dest.dir, safeName(data.title));
        entry.parentId = target;
        await this._editOrder(from, "notebook", "sectionOrder", (ids) => ids.filter((x) => x !== id));
        await this._editOrder(target, "notebook", "sectionOrder", (ids) => [...ids.filter((x) => x !== id), id]);
      } else if (patch.title !== undefined) {
        await this._moveFolder(entry, dirname(entry.dir), safeName(data.title));
      }
      await this._writeJson(join(entry.dir, "section.json"), data, true);
      return data;
    });
  }

  async deleteSection(id) {
    return this._enqueueTree(async () => {
      const entry = await this._entry(id, "section");
      const res = await this._trash(id, entry);
      await this._editOrder(entry.parentId, "notebook", "sectionOrder", (ids) => ids.filter((x) => x !== id));
      return res;
    });
  }

  async createPage({ sectionId, title, background, home } = {}) {
    return this._enqueueTree(async () => {
      const { entry: secEntry, data: sec } = await this._manifest(sectionId, "section");
      const id = ulid(this._date().getTime());
      const cleanTitle = String(title ?? "").trim() || "Untitled";
      const dir = await this._uniqueDir(secEntry.dir, safeName(cleanTitle), `-${id.slice(0, 8)}`);
      const now = this._iso();
      const page = {
        schema: 1,
        id,
        title: cleanTitle,
        created: now,
        updated: now,
        unit: "pt",
        tile: TILE_SIZE,
        rev: 0,
        bounds: [0, 0, 0, 0],
        home: Array.isArray(home) ? home : [0, 0, 1],
        background: background === undefined ? DEFAULT_BACKGROUND : cleanBackground(background),
        tiles: [],
        assets: {},
        agentic: [],
      };
      await mkdir(this._inside(join(dir, "tiles")), { recursive: true });
      await this._writeJson(join(dir, "page.json"), page, true);
      this.index.set(id, { kind: "page", dir, parentId: sectionId });
      sec.pageOrder = [...(sec.pageOrder || []).filter((x) => x !== id), id];
      await this._writeJson(join(secEntry.dir, "section.json"), sec, true);
      return page;
    });
  }

  async updatePage(id, patch = {}, { by = "ipad", call, clientId } = {}) {
    const background = patch.background === undefined ? undefined : cleanBackground(patch.background);
    return this._enqueueTree(async () => {
      const entry = await this._entry(id, "page");
      const target = patch.sectionId && patch.sectionId !== entry.parentId ? patch.sectionId : null;
      const titleChange = patch.title !== undefined;
      if (target || titleChange) {
        const dest = target ? (await this._manifest(target, "section")).entry : null;
        const page = await readJsonFile(join(entry.dir, "page.json"));
        if (!page) throw new NotebookError("not_found", `No page ${id}`, 404);
        const title = titleChange ? String(patch.title).trim() || "Untitled" : page.title;
        const parent = dest ? dest.dir : dirname(entry.dir);
        await this._withFolderMove(async () => {
          const suffix = `-${id.slice(0, 8)}`;
          if (parent === dirname(entry.dir) && basename(entry.dir) === `${safeName(title)}${suffix}`) return;
          const newDir = await this._uniqueDir(parent, safeName(title), suffix);
          if (newDir !== entry.dir) {
            await this._rename(entry.dir, newDir);
            this.index.moveDir(entry.dir, newDir);
          }
        });
        if (target) {
          const from = entry.parentId;
          entry.parentId = target;
          await this._editOrder(from, "section", "pageOrder", (ids) => ids.filter((x) => x !== id));
          await this._editOrder(target, "section", "pageOrder", (ids) => [...ids.filter((x) => x !== id), id]);
        }
      }
      return this._enqueuePage(id, async () => {
        const state = await this._loadPage(id);
        const m = state.manifest;
        if (titleChange) m.title = String(patch.title).trim() || "Untitled";
        if (patch.home !== undefined) m.home = patch.home;
        m.updated = this._iso();
        if (background !== undefined && background !== m.background) {
          const res = await this._applyLocked(state, {
            ops: [{ op: "page", set: { background }, _internal: true }],
            by,
            call,
            clientId,
            baseRev: m.rev,
          });
          return { ...clone(m), call: res.call };
        }
        await this._writeManifest(state);
        return clone(m);
      });
    });
  }

  async deletePage(id) {
    return this._enqueueTree(async () => {
      const entry = await this._entry(id, "page");
      const res = await this._trash(id, entry);
      this.pageCache.delete(id);
      await this._editOrder(entry.parentId, "section", "pageOrder", (ids) => ids.filter((x) => x !== id));
      return res;
    });
  }

  _validOrder(ids, parentId) {
    if (!Array.isArray(ids) || !ids.every(isSafeId)) {
      throw new NotebookError("bad_request", "Order must be an array of ids");
    }
    const children = new Set(this.index.children(parentId).map((c) => c.id));
    return [...new Set(ids)].filter((x) => children.has(x));
  }

  async _editOrder(id, kind, field, fn) {
    const entry = await this.index.lookup(id, kind);
    if (!entry) return;
    const path = join(entry.dir, `${kind}.json`);
    const data = await readJsonFile(path);
    if (!data) return;
    data[field] = fn(Array.isArray(data[field]) ? data[field] : []);
    await this._writeJson(path, data, true);
  }

  async _moveFolder(entry, parent, stem) {
    await this._withFolderMove(async () => {
      const current = basename(entry.dir);
      if (dirname(entry.dir) === parent && (current === stem || current.startsWith(`${stem} `))) return;
      const newDir = await this._uniqueDir(parent, stem);
      await this._rename(entry.dir, newDir);
      this.index.moveDir(entry.dir, newDir);
    });
  }

  async _trash(id, entry) {
    return this._withFolderMove(async () => {
      const stamp = this._iso().replace(/[:.]/g, "-");
      const dest = this._inside(join(this.root, ".trash", `${basename(entry.dir)}-${stamp}`));
      await this._rename(entry.dir, dest);
      this.index.remove(id);
      for (const [pid] of this.pageCache) if (!this.index.map.has(pid)) this.pageCache.delete(pid);
      return { ok: true, id, trashed: dest };
    });
  }

  // ---------- page state ----------

  async _loadPage(pageId) {
    const entry = await this._entry(pageId, "page");
    const pj = join(entry.dir, "page.json");
    let st;
    try {
      st = await stat(pj);
    } catch {
      throw new NotebookError("not_found", `No page ${pageId}`, 404);
    }
    const cached = this.pageCache.get(pageId);
    if (cached && cached.dir === entry.dir && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      await this._maybeMaintain(cached);
      return cached;
    }
    const manifest = await readJsonFile(pj);
    if (!manifest) throw new NotebookError("not_found", `No page ${pageId}`, 404);
    manifest.tiles ??= [];
    manifest.assets ??= {};
    manifest.agentic ??= [];
    manifest.rev ??= 0;
    // OneDrive can change page.json's mtime after a write and still hand back
    // the previous tile file. Reloading that file is the old tile: the stroke
    // paints, disappears, then paints again once the new file shows up.
    // A disk rev that is not newer than memory is that stale read.
    if (cached && cached.dir === entry.dir && manifest.rev <= (cached.manifest.rev ?? 0)) {
      cached.mtimeMs = st.mtimeMs;
      cached.size = st.size;
      const tilesDir = join(entry.dir, "tiles");
      const copies = [];
      for (const name of await listNames(tilesDir)) {
        if (conflictCopyOf(name)) copies.push(join(tilesDir, name));
      }
      const pageCopies = (await listNames(entry.dir))
        .filter((n) => conflictCopyOf(n) === "page.json")
        .map((n) => join(entry.dir, n));
      if (copies.length || pageCopies.length) await this._sweepLocked(cached, copies, pageCopies);
      await this._maybeMaintain(cached);
      return cached;
    }
    if (typeof manifest.background !== "string" || !HEX_RE.test(manifest.background)) {
      manifest.background = DEFAULT_BACKGROUND;
    }
    const state = {
      id: pageId,
      dir: entry.dir,
      manifest,
      tiles: new Map(),
      objIndex: new Map(),
      maxZ: "",
      mtimeMs: st.mtimeMs,
      size: st.size,
      maintainedDay: null,
      journalCache: new Map(),
    };
    const tilesDir = join(entry.dir, "tiles");
    const copies = [];
    for (const name of await listNames(tilesDir)) {
      if (isTileFile(name)) {
        const raw = await readJsonFile(join(tilesDir, name));
        if (!raw) continue;
        const key = name.slice(0, -5);
        const tile = { key, rev: raw.rev ?? 0, objects: new Map(), stubs: new Map() };
        for (const o of raw.objects || []) {
          if (!isSafeId(o?.id)) continue;
          tile.objects.set(o.id, o);
          state.objIndex.set(o.id, key);
          if (o.z && o.z > state.maxZ) state.maxZ = o.z;
        }
        for (const s of raw.stubs || []) if (isSafeId(s?.id)) tile.stubs.set(s.id, s);
        state.tiles.set(key, tile);
      } else if (conflictCopyOf(name)) {
        copies.push(join(tilesDir, name));
      }
    }
    const pageCopies = (await listNames(entry.dir))
      .filter((n) => conflictCopyOf(n) === "page.json")
      .map((n) => join(entry.dir, n));
    if (cached && cached.dir === entry.dir) this._keepNewerTiles(cached, state);
    this.pageCache.set(pageId, state);
    if (copies.length || pageCopies.length) await this._sweepLocked(state, copies, pageCopies);
    await this._maybeMaintain(state);
    return state;
  }

  /** A tile still in memory wins when the file we just read is older. */
  _keepNewerTiles(cached, state) {
    for (const [key, mem] of cached.tiles) {
      const disk = state.tiles.get(key);
      if (disk && !this._memoryTileWins(mem, disk)) continue;
      if (disk) {
        for (const id of disk.objects.keys()) {
          if (state.objIndex.get(id) === key) state.objIndex.delete(id);
        }
      }
      state.tiles.set(key, mem);
      for (const [id, o] of mem.objects) {
        state.objIndex.set(id, key);
        if (o.z && o.z > state.maxZ) state.maxZ = o.z;
      }
    }
    for (const [day, hit] of cached.journalCache) {
      if (hit?.partial) state.journalCache.set(day, hit);
    }
  }

  _memoryTileWins(mem, disk) {
    if ((mem.rev ?? 0) !== (disk.rev ?? 0)) return (mem.rev ?? 0) > (disk.rev ?? 0);
    for (const [id, o] of mem.objects) {
      const other = disk.objects.get(id);
      if (!other) return true;
      if (String(o.updated || "") > String(other.updated || "")) return true;
    }
    return false;
  }

  async _writeManifest(state) {
    const m = state.manifest;
    m.tiles = [...state.tiles.keys()].sort();
    const path = join(state.dir, "page.json");
    await this._writeJson(path, m, true);
    const st = await stat(path);
    state.mtimeMs = st.mtimeMs;
    state.size = st.size;
  }

  _stored(state, id) {
    const key = state.objIndex.get(id);
    return key ? state.tiles.get(key)?.objects.get(id) ?? null : null;
  }

  _tile(state, key) {
    let tile = state.tiles.get(key);
    if (!tile) {
      tile = { key, rev: 0, objects: new Map(), stubs: new Map() };
      state.tiles.set(key, tile);
    }
    return tile;
  }

  /** Move `after` into its home tile and refresh its stubs. */
  _place(state, id, before, after, touched) {
    const oldKey = state.objIndex.get(id);
    if (before && !before.deleted && validBbox(before.bbox) && oldKey) {
      for (const k of tileKeysForBbox(before.bbox)) {
        if (k === oldKey) continue;
        const t = state.tiles.get(k);
        if (t?.stubs.delete(id)) touched.add(k);
      }
    }
    const newKey = homeTileKey(after.bbox);
    if (oldKey && oldKey !== newKey) {
      state.tiles.get(oldKey)?.objects.delete(id);
      touched.add(oldKey);
    }
    this._tile(state, newKey).objects.set(id, after);
    touched.add(newKey);
    state.objIndex.set(id, newKey);
    if (!after.deleted) {
      for (const k of tileKeysForBbox(after.bbox)) {
        if (k === newKey) continue;
        this._tile(state, k).stubs.set(id, { id, anchor: newKey, bbox: after.bbox });
        touched.add(k);
      }
    }
  }

  _normalize(raw, cur) {
    if (!isPlainObject(raw)) throw new NotebookError("bad_request", "put needs an object");
    if (!isSafeId(raw.id)) throw new NotebookError("bad_request", `Bad object id ${raw.id}`);
    if (!OBJECT_TYPES.has(raw.type)) throw new NotebookError("bad_request", `Bad object type ${raw.type} on ${raw.id}`);
    if (raw.deleted) throw new NotebookError("bad_request", `Use del to delete ${raw.id}`);
    const obj = clone(raw);
    for (const f of SERVER_FIELDS) delete obj[f];
    if (obj.z == null && cur?.z) obj.z = cur.z;
    if (!validBbox(obj.bbox)) obj.bbox = computeBbox(obj);
    stripDissolvedInk(obj);
    if (!validBbox(obj.bbox)) throw new NotebookError("bad_request", `Object ${raw.id} has no usable bbox`);
    try {
      tileKeysForBbox(obj.bbox);
    } catch {
      throw new NotebookError("bad_request", `Object ${raw.id} bbox is too large`);
    }
    return obj;
  }

  // ---------- ops pipeline ----------

  async applyOps(pageId, req = {}) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      if (!Array.isArray(req.ops)) throw new NotebookError("bad_request", "ops must be an array");
      const ops = req.ops.map((op) => {
        if (!isPlainObject(op)) throw new NotebookError("bad_request", "Each op must be an object");
        const { _resurrect, _keepBy, _forceConflict, _internal, ...clean } = op;
        return clean;
      });
      const { by, call, clientId, baseRev, dryRun } = req;
      return this._applyLocked(state, { ops, by, call, clientId, baseRev, dryRun: !!dryRun });
    });
  }

  /**
   * Runs inside the page queue. Internal callers (undo, sweep) may set
   * op flags `_resurrect` (put over a tombstone), `_keepBy` (keep object.by),
   * and `_forceConflict` (save the stored version to conflicts/).
   */
  async _applyLocked(state, req) {
    const ops = req.ops;
    if (!Array.isArray(ops) || (ops.length === 0 && !req.extraConflicts?.length)) {
      throw new NotebookError("bad_request", "ops must be a non-empty array");
    }
    if (ops.length > MAX_OPS) throw new NotebookError("bad_request", `At most ${MAX_OPS} ops per call`);
    const by = String(req.by || "ipad");
    const call = req.call ? String(req.call) : `${by.startsWith("agent:") ? "agent" : by}:${ulid(this._date().getTime())}`;
    const rev = state.manifest.rev;
    const baseRev = Number.isFinite(req.baseRev) ? req.baseRev : rev;
    const newRev = rev + 1;
    const nowIso = this._iso();
    let maxZ = state.maxZ;

    const work = new Map();
    const lines = [];
    const rejected = [];
    const noop = [];
    const skipped = [];
    const conflicts = [];
    const current = (id) => (work.has(id) ? work.get(id).after : this._stored(state, id));
    const record = (id, before, after, op) => {
      if (work.has(id)) work.get(id).after = after;
      else work.set(id, { before: clone(before), after });
      lines.push({ op, before: clone(before) });
    };

    const pageWork = new Map();
    ops.forEach((op, index) => {
      const kind = op.op;
      if (kind === "page" && op._internal) {
        for (const [field, raw] of Object.entries(op.set || {})) {
          if (field !== "background") throw new NotebookError("bad_request", `Page field ${field} is not journaled`);
          const value = cleanBackground(raw);
          const cur = pageWork.has(field) ? pageWork.get(field).after : state.manifest[field];
          if (cur === value) continue;
          if (pageWork.has(field)) pageWork.get(field).after = value;
          else pageWork.set(field, { before: cur, after: value });
          lines.push({ op: { op: "page", set: { [field]: value } }, before: { [field]: cur } });
        }
        return;
      }
      if (kind !== "put" && kind !== "del") throw new NotebookError("bad_request", `Op ${index} must be put or del`);
      const id = kind === "put" ? op.object?.id : op.id;
      if (!isSafeId(id)) throw new NotebookError("bad_request", `Op ${index} has a bad id`);
      const cur = current(id);
      if (op.expectRev != null && (!cur || cur.rev !== op.expectRev)) {
        rejected.push({ index, id, expectRev: op.expectRev, current: clone(cur) });
        return;
      }
      if (kind === "del") {
        if (!cur || cur.deleted) {
          noop.push(id);
          return;
        }
        const tomb = { id, type: cur.type, rev: newRev, by, updated: nowIso, z: cur.z, bbox: cur.bbox, deleted: true };
        record(id, cur, tomb, { op: "del", id });
        return;
      }
      if (cur?.deleted && !op._resurrect) {
        skipped.push({ id, reason: "deleted" });
        return;
      }
      const obj = this._normalize(op.object, cur);
      if (cur && !cur.deleted && contentKey(obj) === contentKey(cur)) {
        noop.push(id);
        return;
      }
      if (!obj.z) {
        obj.z = zAfter(maxZ);
      }
      if (obj.z > maxZ) maxZ = obj.z;
      if (cur && !cur.deleted && !work.has(id)) {
        const lww = cur.rev > baseRev && cur.by !== by;
        if (lww || op._forceConflict) conflicts.push(clone(cur));
      }
      const { id: _id, type, ...rest } = obj;
      const author = op._keepBy && typeof op.object.by === "string" ? op.object.by : by;
      const final = { id, type, rev: newRev, by: author, updated: nowIso, ...rest };
      record(id, cur, final, { op: "put", object: final });
    });

    if (rejected.length) {
      return { ok: false, error: "stale", status: 409, rev, rejected };
    }

    const diff = [];
    const counts = { add: 0, edit: 0, delete: 0 };
    const byAuthor = {};
    for (const [id, { before, after }] of work) {
      const wasLive = before && !before.deleted;
      let change;
      if (!wasLive && !after.deleted) change = "add";
      else if (wasLive && after.deleted) change = "delete";
      else if (wasLive) change = contentKey(before) === contentKey(after) ? null : "edit";
      if (!change) continue;
      counts[change]++;
      const author = wasLive ? before.by : after.by;
      byAuthor[author] = (byAuthor[author] || 0) + 1;
      const entry = {
        id,
        change,
        type: after.type,
        by: author,
        bbox: after.deleted ? before.bbox : after.bbox,
        before: wasLive ? summarizeObject(before) : null,
        after: after.deleted ? null : summarizeObject(after),
      };
      if (change === "edit") entry.fields = changedFields(before, after);
      diff.push(entry);
    }
    const conflictList = conflicts.map((c) => ({ id: c.id, rev: c.rev, by: c.by, file: `conflicts/${c.id}-${c.rev}.json` }));
    for (const [field, { before, after }] of pageWork) {
      if (before !== after) diff.push({ id: null, change: "page", field, by, before, after });
    }
    const changed = work.size + pageWork.size;

    if (req.dryRun) {
      return { ok: true, dryRun: true, rev, wouldBeRev: changed ? newRev : rev, call, diff, counts, byAuthor, conflicts: conflictList, noop, skipped };
    }
    if (changed === 0 && !(req.extraConflicts || []).length) {
      return { ok: true, rev, call, diff, counts, byAuthor, conflicts: [], noop, skipped };
    }

    for (const c of [...conflicts, ...(req.extraConflicts || [])]) {
      await this._writeJson(join(state.dir, "conflicts", `${c.id}-${c.rev}.json`), c, true);
    }
    if (req.extraConflicts?.length) {
      for (const c of req.extraConflicts) conflictList.push({ id: c.id, rev: c.rev, by: c.by, file: `conflicts/${c.id}-${c.rev}.json` });
    }
    if (changed === 0) return { ok: true, rev, call, diff, counts, byAuthor, conflicts: conflictList, noop, skipped };

    const touched = new Set();
    for (const [id, { after }] of work) {
      this._place(state, id, this._stored(state, id), after, touched);
    }
    state.maxZ = maxZ;
    for (const key of touched) {
      const tile = state.tiles.get(key);
      const path = join(state.dir, "tiles", `${key}.json`);
      if (!tile || (tile.objects.size === 0 && tile.stubs.size === 0)) {
        state.tiles.delete(key);
        await this._unlink(path);
      } else {
        tile.rev = newRev;
        await this._writeJson(path, tileToJson(tile));
      }
    }

    const at = nowIso;
    const day = this._day();
    const appended = lines.map((l) => {
      const line = { at, rev: newRev, call, by, op: l.op, before: l.before };
      if (req.clientId) line.clientId = String(req.clientId);
      if (req.undoes) line.undoes = req.undoes;
      return line;
    });
    const journalText = appended.map((line) => JSON.stringify(line)).join("\n");
    const journalPath = this._inside(join(state.dir, "journal", `${day}.jsonl`));
    await withCloudRetry(journalPath, async () => {
      await mkdir(dirname(journalPath), { recursive: true });
      await appendFile(journalPath, `${journalText}\n`);
    });
    // OneDrive can report the old size after this append. opsSince would then
    // return the new rev and none of these lines, and the open page would skip them.
    this._rememberJournal(state, day, appended);

    const m = state.manifest;
    m.rev = newRev;
    m.updated = nowIso;
    for (const [field, { after }] of pageWork) m[field] = after;
    m.bounds = this._bounds(state);
    this._updateAgentic(state, work, nowIso);
    await this._writeManifest(state);

    this.emit("write", { type: "write", pageId: state.id, rev: newRev, by });
    return { ok: true, rev: newRev, call, diff, counts, byAuthor, conflicts: conflictList, noop, skipped };
  }

  _bounds(state) {
    let b = null;
    for (const tile of state.tiles.values()) {
      for (const o of tile.objects.values()) {
        if (o.deleted || !validBbox(o.bbox)) continue;
        if (!b) b = [...o.bbox];
        else {
          b[0] = Math.min(b[0], o.bbox[0]);
          b[1] = Math.min(b[1], o.bbox[1]);
          b[2] = Math.max(b[2], o.bbox[2]);
          b[3] = Math.max(b[3], o.bbox[3]);
        }
      }
    }
    return b || [0, 0, 0, 0];
  }

  _updateAgentic(state, work, nowIso) {
    const batches = state.manifest.agentic;
    const touched = new Set();
    for (const [id, { before, after }] of work) {
      const oldBatch = liveAgenticBatch(before);
      const newBatch = liveAgenticBatch(after);
      if (oldBatch && oldBatch !== newBatch) {
        const b = batches.find((x) => x.batch === oldBatch);
        if (b) {
          b.strokes = b.strokes.filter((s) => s !== id);
          touched.add(oldBatch);
        }
      }
      if (newBatch) {
        let b = batches.find((x) => x.batch === newBatch);
        if (!b) {
          b = { batch: newBatch, strokes: [], bbox: null, created: nowIso };
          batches.push(b);
        }
        if (!b.strokes.includes(id)) b.strokes.push(id);
        touched.add(newBatch);
      }
    }
    for (const batchId of touched) {
      const b = batches.find((x) => x.batch === batchId);
      if (!b) continue;
      let box = null;
      for (const sid of b.strokes) {
        const o = this._stored(state, sid);
        if (!liveAgenticBatch(o) || !validBbox(o.bbox)) continue;
        box = box
          ? [Math.min(box[0], o.bbox[0]), Math.min(box[1], o.bbox[1]), Math.max(box[2], o.bbox[2]), Math.max(box[3], o.bbox[3])]
          : [...o.bbox];
      }
      b.bbox = box;
    }
    state.manifest.agentic = batches.filter((b) => b.strokes.length > 0);
  }

  async tagAgenticBatch(pageId, batch, { session } = {}) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const b = state.manifest.agentic.find((x) => x.batch === batch);
      if (!b) throw new NotebookError("not_found", `No agentic batch ${batch}`, 404);
      if (session !== undefined) b.session = session;
      await this._writeManifest(state);
      return clone(b);
    });
  }

  // ---------- journal, undo, history ----------

  _rememberJournal(state, day, appended) {
    const hit = state.journalCache.get(day);
    if (hit && !hit.partial) {
      hit.lines.push(...appended);
      hit.fresh = true;
      return;
    }
    const lines = hit ? hit.lines.concat(appended) : appended;
    state.journalCache.set(day, { size: -1, mtimeMs: -1, lines, fresh: false, partial: true });
  }

  async _journalLines(state) {
    const dir = join(state.dir, "journal");
    const cutoff = this._cutoffDay();
    const days = (await listNames(dir))
      .map((n) => n.match(JOURNAL_RE)?.[1])
      .filter((d) => d && d >= cutoff)
      .sort();
    const out = [];
    const seen = new Set(days);
    for (const day of state.journalCache.keys()) {
      if (!seen.has(day) && day >= cutoff) days.push(day);
    }
    days.sort();
    for (const day of days) {
      const hit = state.journalCache.get(day);
      if (hit?.fresh && !hit.partial) {
        out.push(...hit.lines);
        continue;
      }
      const path = join(dir, `${day}.jsonl`);
      let st;
      try {
        st = await stat(path);
      } catch {
        if (hit?.partial) out.push(...hit.lines);
        continue;
      }
      if (hit && !hit.partial && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
        out.push(...hit.lines);
        continue;
      }
      const text = await withCloudRetry(path, () => readFile(path, "utf8"));
      const lines = [];
      for (const raw of text.split("\n")) {
        if (!raw.trim()) continue;
        try {
          lines.push(JSON.parse(raw));
        } catch {
          // A torn last line from a crash; skip it.
        }
      }
      if (hit?.partial) {
        const have = new Set(lines.map((l) => `${l.rev}\0${l.call}\0${l.at}`));
        for (const extra of hit.lines) {
          const key = `${extra.rev}\0${extra.call}\0${extra.at}`;
          if (!have.has(key)) lines.push(extra);
        }
      }
      state.journalCache.set(day, { size: st.size, mtimeMs: st.mtimeMs, lines, fresh: false, partial: false });
      out.push(...lines);
    }
    return out;
  }

  _groupCalls(lines) {
    const calls = new Map();
    for (const l of lines) {
      let c = calls.get(l.call);
      if (!c) {
        c = { call: l.call, by: l.by, at: l.at, rev: l.rev, undoes: l.undoes || null, lines: [] };
        calls.set(l.call, c);
      }
      c.lines.push(l);
    }
    const undoneBy = new Map();
    for (const c of calls.values()) {
      if (c.undoes) {
        if (!undoneBy.has(c.undoes)) undoneBy.set(c.undoes, []);
        undoneBy.get(c.undoes).push(c.call);
      }
    }
    const memo = new Map();
    const activeUndo = (callId, depth = 0) => {
      if (memo.has(callId)) return memo.get(callId);
      let result = null;
      if (depth < 64) {
        for (const u of undoneBy.get(callId) || []) {
          if (!activeUndo(u, depth + 1)) result = u;
        }
      }
      memo.set(callId, result);
      return result;
    };
    return { calls, activeUndo };
  }

  async undo(pageId, target = {}, { by = "ipad", clientId } = {}) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const { calls, activeUndo } = this._groupCalls(await this._journalLines(state));
      let c;
      if (target.call) {
        c = calls.get(String(target.call));
        if (!c) {
          throw new NotebookError(
            "call_not_found",
            `Call ${target.call} is not in this page's journal. Only calls from the last ${this.journalDays} days can be undone.`,
            410
          );
        }
      } else if (target.last && target.by) {
        c = [...calls.values()].reverse().find((x) => x.by === target.by && !x.undoes && !activeUndo(x.call));
        if (!c) throw new NotebookError("nothing_to_undo", `No call by ${target.by} left to undo`, 404);
      } else {
        throw new NotebookError("bad_request", "undo needs { call } or { by, last: true }");
      }
      const undoneBy = activeUndo(c.call);
      if (undoneBy) {
        throw new NotebookError("already_undone", `Call ${c.call} is already undone by ${undoneBy}. Undo that call to redo.`, 409, { undoneBy });
      }

      const firstBefore = new Map();
      const lastRev = new Map();
      const pageBefore = new Map();
      const pageAfter = new Map();
      for (const l of c.lines) {
        if (l.op.op === "page") {
          for (const [field, value] of Object.entries(l.op.set || {})) {
            if (!pageBefore.has(field)) pageBefore.set(field, l.before?.[field]);
            pageAfter.set(field, value);
          }
          continue;
        }
        const id = l.op.op === "put" ? l.op.object.id : l.op.id;
        if (!firstBefore.has(id)) firstBefore.set(id, l.before ?? null);
        lastRev.set(id, l.rev);
      }
      const ops = [];
      const skipped = [];
      for (const [id, before] of firstBefore) {
        const cur = this._stored(state, id);
        if (!cur || cur.rev !== lastRev.get(id)) {
          skipped.push({ id, reason: "changed", current: clone(cur) });
          continue;
        }
        if (!before || before.deleted) {
          if (!cur.deleted) ops.push({ op: "del", id });
        } else {
          ops.push({ op: "put", object: before, _resurrect: true, _keepBy: true });
        }
      }
      for (const [field, before] of pageBefore) {
        if (state.manifest[field] !== pageAfter.get(field)) {
          skipped.push({ id: null, field, reason: "changed", current: state.manifest[field] });
        } else if (typeof before === "string" && HEX_RE.test(before)) {
          ops.push({ op: "page", set: { [field]: before }, _internal: true });
        }
      }
      if (ops.length === 0) {
        return { ok: true, undid: c.call, call: null, rev: state.manifest.rev, diff: [], counts: { add: 0, edit: 0, delete: 0 }, conflicts: [], noop: [], skipped };
      }
      let newCall = `undo:${c.call}`;
      for (let n = 2; calls.has(newCall); n++) newCall = `undo:${c.call}~${n}`;
      const res = await this._applyLocked(state, { ops, by, call: newCall, clientId, undoes: c.call, baseRev: state.manifest.rev });
      return { ...res, undid: c.call, skipped: [...res.skipped, ...skipped] };
    });
  }

  /**
   * Calls from the retained journal, newest first:
   * { call, by, at, rev, undoes, undone, undoneBy, counts: { add, edit, delete }, ids }
   * `by` ending in ":" matches as a prefix ("agent:"). `since` is a rev (number) or an ISO time.
   */
  async history(pageId, { by, since, limit = 50 } = {}) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const { calls, activeUndo } = this._groupCalls(await this._journalLines(state));
      const sinceRev = since !== undefined && since !== "" && Number.isFinite(Number(since)) ? Number(since) : null;
      const sinceTime = sinceRev === null && since ? String(since) : null;
      const out = [];
      for (const c of [...calls.values()].reverse()) {
        if (by && !(by.endsWith(":") ? c.by.startsWith(by) : c.by === by)) continue;
        if (sinceRev !== null && c.rev <= sinceRev) continue;
        if (sinceTime && c.at < sinceTime) continue;
        const counts = { add: 0, edit: 0, delete: 0, page: 0 };
        const ids = [];
        for (const l of c.lines) {
          if (l.op.op === "page") {
            counts.page++;
            continue;
          }
          const id = l.op.op === "put" ? l.op.object.id : l.op.id;
          ids.push(id);
          if (l.op.op === "del") counts.delete++;
          else if (!l.before || l.before.deleted) counts.add++;
          else counts.edit++;
        }
        const undoneBy = activeUndo(c.call);
        out.push({ call: c.call, by: c.by, at: c.at, rev: c.rev, undoes: c.undoes, undone: !!undoneBy, undoneBy, counts, ids: [...new Set(ids)] });
        if (out.length >= Math.max(1, Math.min(500, Number(limit) || 50))) break;
      }
      return { rev: state.manifest.rev, retentionDays: this.journalDays, calls: out };
    });
  }

  async opsSince(pageId, since) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const rev = state.manifest.rev;
      const n = Number(since);
      if (!Number.isFinite(n) || n < 0) throw new NotebookError("bad_request", "since must be a rev number");
      if (n >= rev) return { rev, ops: [] };
      const lines = await this._journalLines(state);
      const minRev = lines.reduce((m, l) => (l.rev < m ? l.rev : m), Infinity);
      if (n < minRev - 1) {
        const tiles = {};
        for (const [key, tile] of state.tiles) tiles[key] = tile.rev;
        return { rev, reload: true, tiles, background: state.manifest.background };
      }
      return { rev, ops: lines.filter((l) => l.rev > n).map((l) => ({ rev: l.rev, call: l.call, by: l.by, op: l.op })) };
    });
  }

  // ---------- maintenance ----------

  async _maybeMaintain(state) {
    const today = this._day();
    if (state.maintainedDay === today) return;
    state.maintainedDay = today;
    await this._pruneLocked(state);
    await this._compactLocked(state);
  }

  /** Deletes whole journal day files past retention. Never rewrites a file. */
  async _pruneLocked(state) {
    const dir = join(state.dir, "journal");
    const cutoff = this._cutoffDay();
    const removed = [];
    for (const name of await listNames(dir)) {
      const day = name.match(JOURNAL_RE)?.[1];
      if (!day || day >= cutoff) continue;
      await this._unlink(join(dir, name));
      state.journalCache.delete(day);
      removed.push(name);
    }
    return removed;
  }

  /** Drops tombstones older than tombstoneDays. Tile revs stay put; clients never need a tombstone back. */
  async _compactLocked(state) {
    const cutoff = new Date(this._date().getTime() - this.tombstoneDays * DAY_MS).toISOString();
    let dropped = 0;
    for (const [key, tile] of [...state.tiles]) {
      let changed = false;
      for (const [id, o] of tile.objects) {
        if (o.deleted && String(o.updated || "") < cutoff) {
          tile.objects.delete(id);
          state.objIndex.delete(id);
          changed = true;
          dropped++;
        }
      }
      if (!changed) continue;
      const path = join(state.dir, "tiles", `${key}.json`);
      if (tile.objects.size === 0 && tile.stubs.size === 0) {
        state.tiles.delete(key);
        await this._unlink(path);
      } else {
        await this._writeJson(path, tileToJson(tile));
      }
    }
    if (dropped) await this._writeManifest(state);
    return dropped;
  }

  /** Prune and compact one page, or every page when `pageId` is omitted. */
  async maintain(pageId) {
    const ids = pageId
      ? [pageId]
      : (await this.index.rebuild(), [...this.index.map].filter(([, v]) => v.kind === "page").map(([id]) => id));
    const out = {};
    for (const id of ids) {
      out[id] = await this._enqueuePage(id, async () => {
        const state = await this._loadPage(id);
        state.maintainedDay = this._day();
        return { pruned: await this._pruneLocked(state), tombstones: await this._compactLocked(state) };
      });
    }
    return out;
  }

  /**
   * Merge OneDrive conflict copies (`0_0-Mac-Studio.json`, `page-iPad.json`)
   * by object id: deletes win, otherwise the higher rev (then later `updated`)
   * wins and the loser goes to conflicts/. Copies are deleted afterwards.
   */
  async _sweepLocked(state, tileCopies, pageCopies) {
    const ops = [];
    const extraConflicts = [];
    const seen = new Set();
    for (const path of tileCopies) {
      const raw = await readJsonFile(path);
      for (const c of raw?.objects || []) {
        if (!isSafeId(c?.id) || !OBJECT_TYPES.has(c.type) || seen.has(c.id)) continue;
        seen.add(c.id);
        const s = this._stored(state, c.id);
        if (!s) {
          if (!c.deleted) ops.push({ op: "put", object: c, _keepBy: true });
        } else if (s.deleted) {
          continue;
        } else if (c.deleted) {
          ops.push({ op: "del", id: c.id });
        } else if (contentKey(c) !== contentKey(s)) {
          const copyWins = (c.rev ?? 0) > (s.rev ?? 0) || ((c.rev ?? 0) === (s.rev ?? 0) && String(c.updated || "") > String(s.updated || ""));
          if (copyWins) ops.push({ op: "put", object: c, _keepBy: true, _forceConflict: true });
          else extraConflicts.push(clone(c));
        }
      }
    }
    let manifestChanged = false;
    for (const path of pageCopies) {
      const raw = await readJsonFile(path);
      for (const [aid, a] of Object.entries(raw?.assets || {})) {
        if (isSafeId(aid) && !state.manifest.assets[aid]) {
          state.manifest.assets[aid] = a;
          manifestChanged = true;
        }
      }
    }
    if (ops.length || extraConflicts.length) {
      const call = `sweep:${ulid(this._date().getTime())}`;
      await this._applyLocked(state, { ops, by: "sweep", call, baseRev: state.manifest.rev, extraConflicts });
    }
    if (manifestChanged) await this._writeManifest(state);
    for (const path of [...tileCopies, ...pageCopies]) await this._unlink(path);
  }

  // ---------- reads ----------

  _tileJson(state, key) {
    const tile = state.tiles.get(key);
    return tile ? clone(tileToJson(tile)) : null;
  }

  /**
   * Title and parent ids from page.json. Does not load tiles.
   * @param {string} pageId
   * @returns {Promise<{ pageId: string, title: string, notebookId: string|null, sectionId: string|null }|null>}
   */
  async pageLinkMeta(pageId) {
    if (!isSafeId(pageId)) return null;
    const entry = await this.index.lookup(pageId, "page");
    if (!entry) return null;
    const page = await readJsonFile(join(entry.dir, "page.json"));
    if (!page) return null;
    const sectionId = entry.parentId || null;
    let notebookId = null;
    if (sectionId) {
      const section = await this.index.lookup(sectionId, "section");
      notebookId = section?.parentId || null;
    }
    return {
      pageId: page.id || pageId,
      title: String(page.title || "").trim() || "Untitled",
      notebookId,
      sectionId,
    };
  }

  async getPage(pageId) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const tiles = {};
      for (const key of [...state.tiles.keys()].sort()) tiles[key] = this._tileJson(state, key);
      return { page: clone(state.manifest), tiles };
    });
  }

  async getTiles(pageId, keys = []) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const out = {};
      for (const key of keys) if (parseTileKey(key)) out[key] = this._tileJson(state, key);
      return out;
    });
  }

  async readRegion(pageId, rect, { includeDeleted = false, includeFaded = false } = {}) {
    if (!validBbox(rect)) throw new NotebookError("bad_request", "Region must be [minX, minY, maxX, maxY]");
    let keys;
    try {
      keys = tileKeysForBbox(rect);
    } catch {
      throw new NotebookError("bad_request", "Region is too large");
    }
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const found = new Map();
      const hits = (b) => validBbox(b) && b[0] <= rect[2] && b[2] >= rect[0] && b[1] <= rect[3] && b[3] >= rect[1];
      for (const key of keys) {
        const tile = state.tiles.get(key);
        if (!tile) continue;
        for (const o of tile.objects.values()) {
          if (found.has(o.id) || !keepForRead(o, { includeDeleted, includeFaded })) continue;
          if (hits(o.bbox)) found.set(o.id, o);
        }
        for (const s of tile.stubs.values()) {
          if (found.has(s.id) || !hits(s.bbox)) continue;
          const o = state.tiles.get(s.anchor)?.objects.get(s.id);
          if (o && keepForRead(o, { includeDeleted, includeFaded })) found.set(o.id, o);
        }
      }
      return [...found.values()]
        .sort((a, b) => (a.z === b.z ? (a.id < b.id ? -1 : 1) : a.z < b.z ? -1 : 1))
        .map(clone);
    });
  }

  async getObjects(pageId, ids = []) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const out = {};
      for (const id of ids) out[id] = clone(this._stored(state, id));
      return out;
    });
  }

  async listObjects(pageId, { includeDeleted = false, includeFaded = false } = {}) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const out = [];
      for (const tile of state.tiles.values()) {
        for (const o of tile.objects.values()) {
          if (keepForRead(o, { includeDeleted, includeFaded })) out.push(clone(o));
        }
      }
      return out;
    });
  }

  /**
   * Drop point data from faded agentic strokes already on disk, and take those
   * ids off the page's agentic batches. Does not bump rev. Undo of the fade
   * still restores the earlier object from the journal.
   */
  async clearDissolvedInk() {
    const tree = await this.listTree();
    const pages = [];
    let strokes = 0;
    for (const nb of tree) {
      for (const sec of nb.sections || []) {
        for (const page of sec.pages || []) {
          const cleared = await this._clearDissolvedInk(page.id);
          if (!cleared) continue;
          strokes += cleared;
          pages.push({ id: page.id, title: page.title, cleared });
        }
      }
    }
    return { strokes, pages };
  }

  async _clearDissolvedInk(pageId) {
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const fadedIds = new Set();
      const dirtyTiles = new Set();
      for (const [key, tile] of state.tiles) {
        for (const obj of tile.objects.values()) {
          if (!dissolvedInk(obj) || obj.deleted) continue;
          fadedIds.add(obj.id);
          if (stripDissolvedInk(obj)) dirtyTiles.add(key);
        }
      }
      let batchesChanged = false;
      const batches = state.manifest.agentic || [];
      for (const batch of batches) {
        const next = (batch.strokes || []).filter((id) => !fadedIds.has(id));
        if (next.length !== (batch.strokes || []).length) {
          batch.strokes = next;
          batchesChanged = true;
        }
      }
      if (batchesChanged) {
        for (const batch of batches) {
          if (!batch.strokes.length) continue;
          let box = null;
          for (const sid of batch.strokes) {
            const obj = this._stored(state, sid);
            if (!liveAgenticBatch(obj) || !validBbox(obj.bbox)) continue;
            box = box
              ? [
                  Math.min(box[0], obj.bbox[0]),
                  Math.min(box[1], obj.bbox[1]),
                  Math.max(box[2], obj.bbox[2]),
                  Math.max(box[3], obj.bbox[3]),
                ]
              : [...obj.bbox];
          }
          if (JSON.stringify(batch.bbox) !== JSON.stringify(box)) {
            batch.bbox = box;
            batchesChanged = true;
          }
        }
        state.manifest.agentic = batches.filter((batch) => batch.strokes.length > 0);
      }
      if (!dirtyTiles.size && !batchesChanged) return 0;
      for (const key of dirtyTiles) {
        const tile = state.tiles.get(key);
        await this._writeJson(join(state.dir, "tiles", `${key}.json`), tileToJson(tile));
      }
      if (batchesChanged) await this._writeManifest(state);
      return fadedIds.size;
    });
  }

  async pageDir(pageId) {
    return (await this._entry(pageId, "page")).dir;
  }

  async assetPath(pageId, assetId) {
    if (!isSafeId(assetId)) throw new NotebookError("bad_request", "Bad asset id");
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const a = state.manifest.assets[assetId];
      if (!a?.file) throw new NotebookError("not_found", `No asset ${assetId}`, 404);
      return this._inside(join(state.dir, a.file));
    });
  }

  /**
   * Store an asset in assets/ and list it in page.json. Bytes go to a temp
   * file off the CloudStorage volume, fsync, then copyFile into place.
   */
  async addAsset(pageId, { id, kind, name, ext, data, srcPath, pages, meta } = {}) {
    const assetId = id ?? ulid(this._date().getTime());
    if (!isSafeId(assetId)) throw new NotebookError("bad_request", "Bad asset id");
    const cleanExt = String(ext || "bin").toLowerCase().replace(/^\./, "");
    if (!/^[a-z0-9]{1,8}$/.test(cleanExt)) throw new NotebookError("bad_request", "Bad asset extension");
    if (!data && !srcPath) throw new NotebookError("bad_request", "addAsset needs data or srcPath");
    return this._enqueuePage(pageId, async () => {
      const state = await this._loadPage(pageId);
      const file = `assets/${assetId}.${cleanExt}`;
      const dest = this._inside(join(state.dir, file));
      let src = srcPath;
      let tmp = null;
      if (data) {
        tmp = join(tmpdir(), `yl-asset-${process.pid}-${randomBytes(6).toString("hex")}.${cleanExt}`);
        const fh = await open(tmp, "w");
        try {
          await fh.writeFile(data);
          await fh.sync();
        } finally {
          await fh.close();
        }
        src = tmp;
      }
      try {
        await withCloudRetry(dest, async () => {
          await mkdir(dirname(dest), { recursive: true });
          await copyFile(src, dest);
        });
      } finally {
        if (tmp) await unlink(tmp).catch(() => {});
      }
      const entry = { file, kind: kind || cleanExt, name: name || `${assetId}.${cleanExt}`, ...(meta || {}) };
      if (pages !== undefined) entry.pages = pages;
      state.manifest.assets[assetId] = entry;
      await this._writeManifest(state);
      return { id: assetId, file, path: dest, asset: clone(entry) };
    });
  }
}

let defaultStore = null;

/** The shared store on NOTEBOOKS_DIR. */
export function getNotebookStore() {
  defaultStore ??= new NotebookStore();
  return defaultStore;
}
