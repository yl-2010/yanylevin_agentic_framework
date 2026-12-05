/**
 * AP study packets on Write pages.
 *
 * A day's questions are a PDF placed on a page in the AP Study 2026-27
 * notebook. Yan writes on that PDF with the stylus. Grading reads those
 * strokes. Red comments are typed text beside his work, never drawn on top
 * of the question or his ink, and never sent to OneNote.
 *
 * Older days were imported from OneNote. His OneNote ink stays (strokes from
 * that import, or the marked page picture). Strokes he added later in the
 * Write app were only a test. dropIpadInk removes those once.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AP_NOTEBOOK_NAME, monthSectionName } from "./ap-study-onenote.js";
import { NOTEBOOKS_DIR, ulid } from "./notebooks/paths.js";

function roundPt(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}
import { getNotebookStore } from "./notebooks/store.js";

export const MARK_BY = "ap-study";
export const RED = "#D00000";
/** Letter page in the renderer's CSS pixels (816 x 1056). */
export const PAGE_PX_W = 816;
export const PAGE_PX_H = 1056;
/** Same origin the OneNote import used, so old and new pages line up. */
export const PACKET_X = 36;
export const PACKET_Y = 72;
export const PACKET_GAP = 36;

const HIS_INK = new Set(["ipad", "agent:import"]);

/**
 * @param {number} n
 */
function num(n) {
  const x = Number(n);
  return Number.isFinite(x) ? x : 0;
}

/**
 * Letter-sized pictures and PDF pages on a Write page.
 * @param {any[]} objects
 */
export function letterSurfaces(objects) {
  /** @type {{ type: string, x: number, y: number, w: number, h: number }[]} */
  const out = [];
  for (const o of objects || []) {
    if (!o || o.deleted) continue;
    if (o.type !== "image" && o.type !== "pdf") continue;
    const w = num(o.w);
    const h = num(o.h);
    if (w < 400 || h < 500) continue;
    out.push({ type: o.type, x: num(o.x), y: num(o.y), w, h });
  }
  return out;
}

/**
 * Surfaces of one kind, stacked down the page, split when a new column starts.
 * @param {{ type: string, x: number, y: number, w: number, h: number }[]} surfaces
 */
function stacksOf(surfaces) {
  const sorted = [...surfaces].sort((a, b) => a.y - b.y || a.x - b.x);
  /** @type {{ type: string, x: number, y: number, w: number, h: number }[][]} */
  const groups = [];
  for (const s of sorted) {
    const prev = groups[groups.length - 1];
    const sameCol = prev && prev[0].type === s.type && Math.abs(prev[0].x - s.x) < 40;
    if (sameCol) prev.push(s);
    else groups.push([s]);
  }
  return groups;
}

/**
 * @param {{ x: number, y: number }} pt
 * @param {{ x: number, y: number, w: number, h: number }} s
 * @param {number} [pad]
 */
function inside(pt, s, pad = 12) {
  return pt.x >= s.x - pad && pt.x <= s.x + s.w + pad && pt.y >= s.y - pad && pt.y <= s.y + s.h + pad;
}

/**
 * @param {any} stroke
 */
function strokePts(stroke) {
  const raw = Array.isArray(stroke?.pts) ? stroke.pts : Array.isArray(stroke?.points) ? stroke.points : [];
  return raw
    .map((p) => ({ x: num(p?.[0]), y: num(p?.[1]) }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
}

/**
 * His writing. Imported OneNote ink and new iPad ink. Not red teacher marks.
 * @param {any} obj
 */
export function isHisInk(obj) {
  return Boolean(obj && !obj.deleted && obj.type === "stroke" && HIS_INK.has(String(obj.by || "")));
}

/**
 * Pick the stack he actually wrote on. A clean packet is the PDF.
 * An imported day keeps the question pictures, which hold his OneNote ink.
 * @param {any[]} objects
 */
export function writingStack(objects) {
  const groups = stacksOf(letterSurfaces(objects));
  if (!groups.length) return { stack: "", surfaces: [] };
  const strokes = (objects || []).filter(isHisInk);
  let best = null;
  let bestN = -1;
  for (const group of groups) {
    let n = 0;
    for (const stroke of strokes) {
      for (const pt of strokePts(stroke)) {
        if (group.some((s) => inside(pt, s))) n += 1;
      }
    }
    if (n > bestN) {
      best = group;
      bestN = n;
    }
  }
  if (bestN <= 0) {
    best = groups.find((g) => g[0].type === "pdf") || groups[0];
  }
  return { stack: best[0]?.type || "", surfaces: best };
}

/**
 * Strokes in the 816 x 1056 pixel space of each question page.
 * @param {any[]} objects
 */
export function mapWriteStrokes(objects) {
  const { stack, surfaces } = writingStack(objects);
  /** @type {{ strokes: { color: string, widthPx: number, points: [number, number][] }[] }[]} */
  const pages = surfaces.map(() => ({ strokes: [] }));
  let traces = 0;
  for (const stroke of (objects || []).filter(isHisInk)) {
    const pts = strokePts(stroke);
    if (!pts.length || !surfaces.length) continue;
    let home = 0;
    let hits = -1;
    surfaces.forEach((s, i) => {
      const n = pts.filter((p) => inside(p, s)).length;
      if (n > hits) {
        hits = n;
        home = i;
      }
    });
    if (hits <= 0) continue;
    const s = surfaces[home];
    const sx = PAGE_PX_W / s.w;
    const sy = PAGE_PX_H / s.h;
    const points = pts.map((p) => /** @type {[number, number]} */ ([
      (p.x - s.x) * sx,
      (p.y - s.y) * sy,
    ]));
    const width = num(stroke.width) || 1.5;
    pages[home].strokes.push({
      color: String(stroke.color || "#1C1C1C"),
      widthPx: width * sx,
      points,
    });
    traces += 1;
  }
  return { stack, surfaces, pages, traces };
}

/**
 * @param {string} pageId
 * @param {{ store?: import("./notebooks/store.js").NotebookStore }} [opts]
 */
export async function harvestWriteInk(pageId, opts = {}) {
  const store = opts.store || getNotebookStore();
  const objects = await store.listObjects(pageId);
  const mapped = mapWriteStrokes(objects);
  return { ...mapped, pageId };
}

const MARK_SIZE = 13;
/** Wider than SF Pro at MARK_SIZE, so the saved box is never a line short. */
const MARK_CHAR = 9;
const MARK_LINE = 20;

/**
 * Box for red type at 13pt. The placer's pixel box is scaled onto the PDF
 * and comes out shorter than the glyphs, which is what made the iPad paint "...".
 * @param {string} text
 * @param {number} width
 */
export function fittedMarkBox(text, width) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const longest = words.reduce((m, word) => Math.max(m, word.length), 0) * MARK_CHAR + 8;
  const w = Math.max(36, Number(width) || 0, longest);
  const limit = Math.max(8, w - 4);
  let lines = 1;
  let col = 0;
  for (const word of words) {
    const wordW = word.length * MARK_CHAR;
    const gap = col > 0 ? MARK_CHAR * 0.35 : 0;
    if (col > 0 && col + gap + wordW > limit) {
      lines += 1;
      col = wordW;
    } else col += gap + wordW;
  }
  return { w, h: Math.max(MARK_LINE, lines * MARK_LINE) };
}

/**
 * Red type, in page points, sitting on the question surface.
 * @param {{ x: number, y: number, w: number, h: number }} surface
 * @param {{ left: number, top: number, width: number, height?: number, text: string }} mark
 */
export function markToText(surface, mark) {
  const sx = surface.w / PAGE_PX_W;
  const sy = surface.h / PAGE_PX_H;
  const x = roundPt(surface.x + num(mark.left) * sx);
  const y = roundPt(surface.y + num(mark.top) * sy);
  const placedW = Math.max(36, num(mark.width) * sx);
  const fit = fittedMarkBox(mark.text, placedW);
  const w = roundPt(Math.max(placedW, fit.w));
  const h = roundPt(Math.max(fit.h, num(mark.height || 0) * sy));
  return {
    id: ulid(),
    type: "text",
    x,
    y,
    w,
    h,
    text: String(mark.text || ""),
    font: "SF Pro",
    size: MARK_SIZE,
    color: RED,
    align: "left",
  };
}

/**
 * Replace this job's red notes on the page. His strokes stay.
 * @param {string} pageId
 * @param {{ x: number, y: number, w: number, h: number }[]} surfaces
 * @param {{ page: number, left: number, top: number, width: number, height?: number, text: string }[]} marks
 * @param {{ store?: import("./notebooks/store.js").NotebookStore }} [opts]
 */
export async function placeRedMarks(pageId, surfaces, marks, opts = {}) {
  const store = opts.store || getNotebookStore();
  const objects = await store.listObjects(pageId);
  const ops = objects
    .filter((o) => o && !o.deleted && o.by === MARK_BY && o.type === "text")
    .map((o) => ({ op: "del", id: o.id }));
  for (const mark of marks || []) {
    const surface = surfaces[mark.page];
    if (!surface || !String(mark.text || "").trim()) continue;
    ops.push({ op: "put", object: markToText(surface, mark) });
  }
  if (!ops.length) return { ok: true, marks: 0 };
  const res = await store.applyOps(pageId, {
    by: MARK_BY,
    call: `ap-study-marks:${pageId}`,
    ops,
  });
  if (!res?.ok) return { ok: false, error: res?.error || "could not place marks" };
  return { ok: true, marks: ops.filter((op) => op.op === "put").length };
}

/**
 * Delete stylus ink he added in the Write app. OneNote import strokes stay.
 * @param {{ store?: import("./notebooks/store.js").NotebookStore }} [opts]
 */
export async function dropIpadInk(opts = {}) {
  const store = opts.store || getNotebookStore();
  const tree = await store.listTree();
  const nb = (tree || []).find((n) => n.title === AP_NOTEBOOK_NAME);
  if (!nb) return { ok: false, reason: "notebook missing", dropped: 0, pages: [] };
  /** @type {{ id: string, title: string, dropped: number }[]} */
  const pages = [];
  let dropped = 0;
  for (const sec of nb.sections || []) {
    for (const page of sec.pages || []) {
      const objects = await store.listObjects(page.id);
      const ids = objects.filter((o) => o && !o.deleted && o.by === "ipad").map((o) => o.id);
      if (!ids.length) continue;
      for (let i = 0; i < ids.length; i += 400) {
        const slice = ids.slice(i, i + 400);
        const res = await store.applyOps(page.id, {
          by: MARK_BY,
          call: `adopt-drop:${page.id}:${i}`,
          ops: slice.map((id) => ({ op: "del", id })),
        });
        if (!res?.ok) {
          const err = new Error(res?.error || `could not drop app ink on ${page.title}`);
          throw err;
        }
      }
      dropped += ids.length;
      pages.push({ id: page.id, title: page.title, dropped: ids.length });
    }
  }
  return { ok: true, notebookId: nb.id, dropped, pages };
}

/**
 * @param {{ store?: import("./notebooks/store.js").NotebookStore }} [opts]
 */
export async function studyNotebook(opts = {}) {
  const store = opts.store || getNotebookStore();
  const tree = await store.listTree();
  let notebook = (tree || []).find((n) => n.title === AP_NOTEBOOK_NAME);
  if (!notebook) notebook = await store.createNotebook({ title: AP_NOTEBOOK_NAME });
  return { store, notebook };
}

/**
 * @param {string} date
 * @param {string} title
 * @param {{ store?: import("./notebooks/store.js").NotebookStore, notebook?: any }} ctx
 */
/**
 * The month section on ctx.notebook. Reads notebook.sections.
 * A context shaped { nb } throws, which is the Dec 1 crash.
 * @param {{ notebook?: { id?: string, sections?: { id?: string, title?: string }[] } }} ctx
 * @param {string} date
 */
export function packetSection(ctx, date) {
  const names = new Set([writeMonthSectionName(date), monthSectionName(date)]);
  return (ctx.notebook.sections || []).find((s) => names.has(s.title)) || null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * Write sections are plain month names. The notebook is one school year, so
 * the year is not needed. packetSection still finds the old "Dec 2026" names.
 * @param {string} dateKey YYYY-MM-DD
 */
export function writeMonthSectionName(dateKey) {
  return MONTHS[Number(dateKey.split("-")[1]) - 1];
}

async function ensureSection(date, ctx) {
  const found = packetSection(ctx, date);
  if (found) return found;
  const fresh = await ctx.store.listTree?.();
  const live = (fresh || []).find((n) => n.id === ctx.notebook.id);
  if (live) {
    const again = packetSection({ notebook: live }, date);
    if (again) return again;
  }
  const made = await ctx.store.createSection({ notebookId: ctx.notebook.id, title: writeMonthSectionName(date) });
  if (Array.isArray(ctx.notebook.sections)) ctx.notebook.sections.push(made);
  return made;
}

/**
 * Print work.pdf onto a new Write page. Returns the publish fields.
 * @param {{ date: string, title: string, pdfPath: string }} opts
 */
export async function publishPdfPage(opts) {
  const ctx = await studyNotebook();
  const section = await ensureSection(opts.date, ctx);
  const page = await ctx.store.createPage({ sectionId: section.id, title: opts.title });
  const pageDir = await ctx.store.pageDir(page.id);
  const { importPdf, placePdfPages } = await import("./notebooks/pdf.js");
  const imported = await importPdf({
    pageDir,
    source: { kind: "file", path: opts.pdfPath },
    name: "work.pdf",
  });
  const bytes = await readFile(join(pageDir, imported.file));
  await ctx.store.addAsset(page.id, {
    id: imported.assetId,
    kind: "pdf",
    name: imported.name || "work.pdf",
    ext: "pdf",
    data: bytes,
    pages: imported.pages,
    meta: { width: imported.sizes[0]?.width, height: imported.sizes[0]?.height },
  });
  const placed = placePdfPages({
    assetId: imported.assetId,
    sizes: imported.sizes,
    x: PACKET_X,
    y: PACKET_Y,
    gap: PACKET_GAP,
    width: imported.sizes[0]?.width || 612,
    locked: true,
    by: MARK_BY,
  });
  const res = await ctx.store.applyOps(page.id, {
    by: MARK_BY,
    call: `ap-study-pdf:${page.id}`,
    ops: placed.map((object) => ({ op: "put", object })),
  });
  if (!res?.ok) throw new Error(res?.error || "could not place the packet PDF");
  const { writePageHref } = await import("./notebooks/page-links.js");
  const writeUrl = writePageHref(page.id);
  return {
    id: page.id,
    writePageId: page.id,
    writeUrl,
    webUrl: writeUrl,
    writeNotebookId: ctx.notebook.id,
    writeSectionId: section.id,
    notebookId: ctx.notebook.id,
    sectionId: section.id,
    title: opts.title,
    pages: placed.length,
  };
}

/**
 * A plain text page in the study notebook. Used for the Sunday pace check.
 * @param {{ date: string, title: string, text: string }} opts
 */
export async function publishNotePage(opts) {
  const ctx = await studyNotebook();
  const section = await ensureSection(opts.date, ctx);
  const page = await ctx.store.createPage({ sectionId: section.id, title: opts.title });
  const lines = String(opts.text || "").split("\n");
  const object = {
    id: ulid(),
    type: "text",
    x: 48,
    y: 48,
    w: 520,
    h: Math.min(1600, Math.max(40, 24 + lines.length * 22)),
    text: String(opts.text || ""),
    font: "SF Pro",
    size: 16,
    color: "#1C1C1C",
    align: "left",
  };
  const res = await ctx.store.applyOps(page.id, {
    by: MARK_BY,
    call: `ap-study-note:${page.id}`,
    ops: [{ op: "put", object }],
  });
  if (!res?.ok) throw new Error(res?.error || "could not write the note");
  const { writePageHref } = await import("./notebooks/page-links.js");
  const writeUrl = writePageHref(page.id);
  return { id: page.id, writePageId: page.id, writeUrl, webUrl: writeUrl, title: opts.title };
}

/**
 * True when the Write page already has his strokes.
 * @param {string} pageId
 */
export async function pageHasHisInk(pageId) {
  const store = getNotebookStore();
  const objects = await store.listObjects(pageId);
  return objects.some(isHisInk);
}

export function importMapPath() {
  return join(NOTEBOOKS_DIR, AP_NOTEBOOK_NAME, ".onenote-import.json");
}
