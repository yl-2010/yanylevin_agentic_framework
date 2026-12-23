/**
 * Import a PDF into a page folder.
 * The original file stays in assets/. Each page gets a 144 DPI PNG and a
 * text-run file in derived/pdf/. MuPDF is not used. pdfjs-dist is Apache-2.0.
 *
 * pdfjs-dist 6.5.438 needs Node >= 22.13. Its Node font loader reads a
 * filesystem path, so standardFontDataUrl is a directory path with a
 * trailing slash, not a file:// URL.
 */

import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument, Util } from "pdfjs-dist/legacy/build/pdf.mjs";
import { safeHref } from "../../write/text-links.mjs";
import { readBinarySource } from "./images.js";
import { NotebookFileError, newUlid, roundPt, writePageFile } from "./render.js";

export { NotebookFileError };

const require = createRequire(import.meta.url);
const PDFJS_ROOT = dirname(require.resolve("pdfjs-dist/package.json"));

export const PDF_DPI = 144;
export const PDF_MAX_BYTES = 64 * 1024 * 1024;
export const PDF_MAX_PAGES = 100;
export const PDF_PAGE_GAP = 24;

function factoryDir(name) {
  const dir = join(PDFJS_ROOT, name).replace(/\\/g, "/");
  return dir.endsWith("/") ? dir : `${dir}/`;
}

export function pdfRasterRel(assetId, pageIndex) {
  return posix.join("derived", "pdf", `${assetId}_p${pageIndex}.png`);
}

export function pdfTextRel(assetId, pageIndex) {
  return posix.join("derived", "pdf", `${assetId}_p${pageIndex}.text.json`);
}

function openPdf(bytes) {
  return getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl: factoryDir("standard_fonts"),
    cMapUrl: factoryDir("cmaps"),
    cMapPacked: true,
    wasmUrl: factoryDir("wasm"),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });
}

/**
 * Copy the PDF, rasterize every page, and write text runs in page points
 * with the origin at the top left.
 *
 * @param {object} opts
 * @param {string} opts.pageDir
 * @param {import("./images.js").BinarySource} opts.source
 * @param {string} [opts.projectsRoot]
 * @param {string[]} [opts.projectsRoots]
 * @param {string} [opts.chatUploadsRoot]
 * @param {string} [opts.name]
 * @param {string} [opts.assetId]
 * @param {number} [opts.dpi]
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.timeoutMs]
 */
export async function importPdf(opts) {
  const dpi = opts.dpi || PDF_DPI;
  const maxBytes = opts.maxBytes ?? PDF_MAX_BYTES;
  const { bytes, name: sourceName } = await readBinarySource({
    ...opts,
    maxBytes,
    timeoutMs: opts.timeoutMs ?? 60_000,
  });
  if (bytes.length < 5 || bytes.toString("ascii", 0, 5) !== "%PDF-") {
    throw new NotebookFileError("File is not a PDF", "pdf");
  }
  const assetId = opts.assetId || newUlid();
  const name = opts.name || sourceName || "document.pdf";
  const file = posix.join("assets", `${assetId}.pdf`);
  await writePageFile(join(opts.pageDir, "assets", `${assetId}.pdf`), bytes);

  const task = openPdf(bytes);
  /** @type {{ width: number, height: number }[]} */
  const sizes = [];
  /** @type {string[]} */
  const rasters = [];
  /** @type {string[]} */
  const texts = [];
  try {
    const doc = await task.promise;
    if (doc.numPages < 1) throw new NotebookFileError("PDF has no pages", "pdf");
    if (doc.numPages > PDF_MAX_PAGES) {
      throw new NotebookFileError(`PDF has ${doc.numPages} pages, the cap is ${PDF_MAX_PAGES}`, "pdf");
    }
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const width = roundPt(base.width);
      const height = roundPt(base.height);
      sizes.push({ width, height });
      const runs = textRuns(await page.getTextContent(), base);
      const textRel = pdfTextRel(assetId, i - 1);
      const textDoc = {
        asset: assetId,
        page: i - 1,
        width,
        height,
        dpi,
        hasText: runs.length > 0,
        runs,
        links: linkBoxes(await page.getAnnotations(), base),
      };
      await writePageFile(join(opts.pageDir, textRel), JSON.stringify(textDoc));
      texts.push(textRel);
      const png = await rasterizePage(page, dpi);
      const rasterRel = pdfRasterRel(assetId, i - 1);
      await writePageFile(join(opts.pageDir, rasterRel), png);
      rasters.push(rasterRel);
    }
  } catch (err) {
    if (err instanceof NotebookFileError) throw err;
    if (typeof err?.code === "string" && err.code === err.code.toUpperCase() && /^[A-Z0-9_]+$/.test(err.code)) {
      throw err;
    }
    throw new NotebookFileError(`Could not read that PDF. ${err?.message || ""}`.trim(), "pdf");
  } finally {
    await task.destroy().catch(() => {});
  }

  return {
    assetId,
    file,
    name,
    pages: sizes.length,
    sizes,
    rasters,
    texts,
    entry: { file, kind: "pdf", pages: sizes.length, name },
  };
}

/** The page's web links, as boxes in page points from the top left. */
function linkBoxes(annotations, viewport) {
  const links = [];
  for (const note of annotations || []) {
    const url = note?.subtype === "Link" && note.url ? safeHref(note.url) : null;
    if (!url || !Array.isArray(note.rect)) continue;
    const [x1, y1] = viewport.convertToViewportPoint(note.rect[0], note.rect[1]);
    const [x2, y2] = viewport.convertToViewportPoint(note.rect[2], note.rect[3]);
    links.push({
      url,
      x: roundPt(Math.min(x1, x2)),
      y: roundPt(Math.min(y1, y2)),
      w: roundPt(Math.abs(x2 - x1)),
      h: roundPt(Math.abs(y2 - y1)),
    });
  }
  return links;
}

function textRuns(content, viewport) {
  const runs = [];
  for (const item of content?.items || []) {
    if (!item || typeof item.str !== "string") continue;
    if (!item.str.trim()) continue;
    const box = runBox(item, viewport);
    if (!(box.w > 0) || !(box.h > 0)) continue;
    runs.push({
      str: item.str,
      x: roundPt(box.x),
      y: roundPt(box.y),
      w: roundPt(box.w),
      h: roundPt(box.h),
      fontSize: roundPt(box.fontSize),
    });
  }
  return runs;
}

function runBox(item, viewport) {
  const tx = Util.transform(viewport.transform, item.transform);
  const fontSize = Math.hypot(tx[2], tx[3]) || Number(item.height) || 0;
  const w = Number(item.width) || 0;
  const h = Number(item.height) || fontSize;
  const dirLen = Math.hypot(tx[0], tx[1]) || 1;
  const dirx = tx[0] / dirLen;
  const diry = tx[1] / dirLen;
  const upLen = Math.hypot(tx[2], tx[3]) || 1;
  const upx = tx[2] / upLen;
  const upy = tx[3] / upLen;
  const p0 = [tx[4], tx[5]];
  const p1 = [p0[0] + dirx * w, p0[1] + diry * w];
  const p2 = [p1[0] + upx * h, p1[1] + upy * h];
  const p3 = [p0[0] + upx * h, p0[1] + upy * h];
  const xs = [p0[0], p1[0], p2[0], p3[0]];
  const ys = [p0[1], p1[1], p2[1], p3[1]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, fontSize };
}

async function rasterizePage(page, dpi) {
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  return Buffer.from(await canvas.encode("png"));
}

/** @type {Map<string, Promise<object[]>>} links of PDFs placed before imports saved them */
const olderLinks = new Map();

/**
 * @param {string} pageDir
 * @param {string} assetId
 * @param {number} pageIndex zero-based
 */
export async function readPdfText(pageDir, assetId, pageIndex) {
  const rel = pdfTextRel(assetId, pageIndex);
  let doc;
  try {
    doc = JSON.parse(await readFile(join(pageDir, rel), "utf8"));
  } catch {
    throw new NotebookFileError(`No text for PDF page ${pageIndex}`, "pdf");
  }
  if (!Array.isArray(doc.links)) {
    const key = `${assetId}:${pageIndex}`;
    if (!olderLinks.has(key)) olderLinks.set(key, readLinks(pageDir, assetId, pageIndex));
    doc.links = await olderLinks.get(key).catch(() => {
      olderLinks.delete(key);
      return [];
    });
  }
  return doc;
}

async function readLinks(pageDir, assetId, pageIndex) {
  const task = openPdf(await readFile(join(pageDir, "assets", `${assetId}.pdf`)));
  try {
    const page = await (await task.promise).getPage(pageIndex + 1);
    return linkBoxes(await page.getAnnotations(), page.getViewport({ scale: 1 }));
  } finally {
    await task.destroy().catch(() => {});
  }
}

/**
 * Move stored page-point runs into world space for a placed PDF object.
 * @param {{ width: number, height: number, runs: object[] }} doc
 * @param {{ x: number, y: number, w: number, h: number }} placement
 */
export function pdfRunsToWorld(doc, placement) {
  const pageW = Number(doc?.width) || Number(placement.w) || 1;
  const pageH = Number(doc?.height) || Number(placement.h) || 1;
  const sx = Number(placement.w) / pageW;
  const sy = Number(placement.h) / pageH;
  return (doc?.runs || []).map((run) => ({
    str: run.str,
    x: roundPt(placement.x + run.x * sx),
    y: roundPt(placement.y + run.y * sy),
    w: roundPt(run.w * sx),
    h: roundPt(run.h * sy),
    fontSize: roundPt((run.fontSize || 0) * sy),
  }));
}

/** The links from `readPdfText`, moved the same way. */
export function pdfLinksToWorld(doc, placement) {
  const sx = Number(placement.w) / (Number(doc?.width) || Number(placement.w) || 1);
  const sy = Number(placement.h) / (Number(doc?.height) || Number(placement.h) || 1);
  return (doc?.links || []).map((link) => ({
    url: link.url,
    x: roundPt(placement.x + link.x * sx),
    y: roundPt(placement.y + link.y * sy),
    w: roundPt(link.w * sx),
    h: roundPt(link.h * sy),
  }));
}

/**
 * Stack PDF pages down the page with a 24 pt gap.
 * `width`, when set, is the display width and the height keeps the page aspect.
 * Otherwise each page keeps its point size.
 *
 * @param {object} opts
 * @param {string} opts.assetId
 * @param {{ width: number, height: number }[]} opts.sizes
 * @param {number} [opts.x]
 * @param {number} [opts.y]
 * @param {number} [opts.gap]
 * @param {number[]} [opts.pages] zero-based indexes, default every page
 * @param {boolean} [opts.locked]
 * @param {number} [opts.width]
 * @param {string} [opts.by]
 * @param {string} [opts.z]
 * @param {string[]} [opts.ids]
 * @param {number} [opts.rev]
 */
export function placePdfPages({
  assetId,
  sizes,
  x = 0,
  y = 0,
  gap = PDF_PAGE_GAP,
  pages,
  locked = true,
  width,
  by = "agent",
  z = "a0",
  ids,
  rev,
}) {
  if (!Array.isArray(sizes) || !sizes.length) {
    throw new NotebookFileError("PDF has no pages", "pdf");
  }
  const indexes = pages || sizes.map((_, i) => i);
  let cursor = Number(y) || 0;
  const px = roundPt(Number(x) || 0);
  return indexes.map((pageIndex, n) => {
    const size = sizes[pageIndex];
    if (!size || !(size.width > 0) || !(size.height > 0)) {
      throw new NotebookFileError(`PDF has no page ${pageIndex}`, "pdf");
    }
    let w = size.width;
    let h = size.height;
    if (width != null) {
      w = Number(width);
      h = w * (size.height / size.width);
    }
    w = roundPt(w);
    h = roundPt(h);
    const py = roundPt(cursor);
    const object = {
      id: ids?.[n] || newUlid(),
      type: "pdf",
      asset: assetId,
      page: pageIndex,
      x: px,
      y: py,
      w,
      h,
      locked: locked !== false,
      bbox: [px, py, roundPt(px + w), roundPt(py + h)],
      by,
      z,
      updated: new Date().toISOString(),
    };
    if (rev != null) object.rev = rev;
    cursor = py + h + gap;
    return object;
  });
}
