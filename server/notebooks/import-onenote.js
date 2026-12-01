/**
 * Copy a OneNote notebook into Write.
 *
 * Read-only on the OneNote side. Every Graph call goes through `readOnlyGraph`,
 * which refuses anything except GET. Writes go through NotebookStore, with
 * `by` set to `agent:import`. Re-running matches pages by the stable OneNote
 * page id and skips a page whose modified time has not changed.
 *
 * From the repo root:
 *
 *   node --env-file=server/.env server/notebooks/import-onenote.js
 *   node --env-file=server/.env server/notebooks/import-onenote.js --notebook "AP Study 2026-27"
 *
 * pdfjs-dist 6 needs Node >= 22.13. Page background stays the store default, #FFFFFF.
 * `ingestImage` / `importPdf` already write the asset bytes. `addAsset` is called
 * with those bytes and the same id so page.json records the file. Do not pass
 * `srcPath` pointing at the file just written. copyFile onto itself throws.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { withCloudRetry } from "../cloud-storage-io.js";
import { AP_NOTEBOOK_NAME, stablePageId } from "../ap-study-onenote.js";
import { splitInkMultipart } from "../onenote-ink.js";
import {
  GRAPH_BASE,
  buildNotebookExpandUrl,
  graphRequest,
  normalizePage,
  onenoteToken,
} from "../school-onenote.js";
import { ingestImage } from "./images.js";
import { importPdf, placePdfPages } from "./pdf.js";
import { NOTEBOOKS_DIR } from "./paths.js";
import { canonicalColor, newUlid, roundPt } from "./render.js";
import { getNotebookStore } from "./store.js";

export const IMPORT_BY = "agent:import";
export const MAP_NAME = ".onenote-import.json";

const HIMETRIC_TO_PT = 72 / 2540;
const PX_TO_PT = 72 / 96;
const FORCE_FULL = 16384;
const MIN_WIDTH_PT = roundPt(1.5 * PX_TO_PT);
const OPS_CHUNK = 400;
const INLINE = new Set(["span", "a", "b", "i", "strong", "em", "u", "font"]);
const BLOCK = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"]);
const VOID = new Set(["img", "br", "meta", "object", "hr", "input", "link", "source"]);

export function pxToPt(px) {
  return roundPt(Number(px) * PX_TO_PT);
}

function himetricToPt(hm) {
  return roundPt(Number(hm) * HIMETRIC_TO_PT);
}

/** Graph wrapper that refuses POST, PATCH, and DELETE. */
export function readOnlyGraph(graph) {
  return async function graphGet(method, url, token, opts) {
    const verb = String(method || "GET").toUpperCase();
    if (verb !== "GET") throw new Error(`OneNote import refused ${verb} ${url}`);
    return graph(verb, url, token, opts);
  };
}

function zAt(index) {
  return `a${index.toString(36).padStart(4, "0")}`;
}

function attr(raw, name) {
  const m = String(raw || "").match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return m ? m[1] ?? m[2] ?? "" : "";
}

function stylePx(style, key) {
  const m = String(style || "").match(new RegExp(`(?:^|;)\\s*${key}\\s*:\\s*(-?[\\d.]+)px`, "i"));
  return m ? Number(m[1]) : NaN;
}

function absFromStyle(style) {
  if (!style || !/position:\s*absolute/i.test(style)) return null;
  const left = stylePx(style, "left");
  const top = stylePx(style, "top");
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  const width = stylePx(style, "width");
  const height = stylePx(style, "height");
  return {
    x: pxToPt(left),
    y: pxToPt(top),
    w: Number.isFinite(width) ? pxToPt(width) : 0,
    h: Number.isFinite(height) ? pxToPt(height) : 0,
  };
}

function ancestorAbs(stack) {
  for (let i = stack.length - 1; i >= 0; i--) if (stack[i].abs) return stack[i].abs;
  return null;
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function cleanup(text) {
  return String(text || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function fontSize(style, fallback) {
  const sized = String(style || "").match(/font-size:\s*([\d.]+)\s*(px|pt)/i);
  const shorthand = String(style || "").match(/(?:^|;)\s*font:\s*(?:bold\s+|italic\s+|normal\s+)*([\d.]+)\s*(px|pt)/i);
  const m = sized || shorthand;
  if (!m) return fallback;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return m[2].toLowerCase() === "px" ? pxToPt(n) : roundPt(n);
}

function fontFamily(style, fallback) {
  const m = String(style || "").match(/font-family:\s*([^;]+)/i);
  if (!m) return fallback;
  const name = m[1].split(",")[0].trim().replace(/^['"]|['"]$/g, "");
  return name || fallback;
}

function textAlign(style) {
  const m = String(style || "").match(/text-align:\s*(left|center|right)/i);
  return m ? m[1].toLowerCase() : "left";
}

function textColor(style, fallback) {
  const m = String(style || "").match(/(?:^|;)\s*color:\s*([^;]+)/i);
  if (!m) return fallback;
  return canonicalColor(m[1].trim()) || fallback;
}

export function textBoxHeight(text, size) {
  const lines = String(text || "").split("\n").length || 1;
  const line = roundPt(size + 11);
  return roundPt(Math.max(line, lines * line));
}

function numberAttr(raw, name) {
  const n = Number(attr(raw, name));
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Absolutely placed text, images, and file attachments in a OneNote page.
 * Positions are page points, x right, y down.
 * @param {string} html
 */
export function parseOnenoteHtml(html) {
  const images = [];
  const pdfs = [];
  const texts = [];
  const skipped = [];
  const stack = [];
  const defaults = { style: "" };
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-z0-9]+)\s*>|<([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(String(html || "")))) {
    if (m[4] != null) {
      const cur = stack[stack.length - 1];
      if (!cur) continue;
      const decoded = decodeEntities(m[4]);
      if ((cur.tag === "div" || cur.tag === "body" || cur.tag === "tr" || cur.tag === "table" || cur.tag === "ul" || cur.tag === "ol") && !cleanup(decoded)) {
        continue;
      }
      cur.text += decoded;
      continue;
    }
    if (m[1]) {
      const tag = m[1].toLowerCase();
      while (stack.length) {
        const el = stack.pop();
        if (el.tag === tag) {
          closeEl(el, stack, defaults, texts);
          break;
        }
      }
      continue;
    }
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    const raw = m[3] || "";
    const self = /\/\s*$/.test(raw) || VOID.has(tag);
    const style = attr(raw, "style");
    const el = { tag, style, text: "", abs: absFromStyle(style), row: null };
    if (tag === "body") defaults.style = style || defaults.style;
    if (tag === "br") {
      const cur = stack[stack.length - 1];
      if (cur) cur.text += "\n";
    } else if (tag === "img") {
      recordImage(raw, el, stack, images, skipped);
    } else if (tag === "object") {
      recordObject(raw, el, stack, defaults, pdfs, skipped);
    }
    if (!self) stack.push(el);
  }
  return { images, pdfs, texts, skipped };
}

function closeEl(el, stack, defaults, texts) {
  const parent = stack[stack.length - 1];
  const chunk = cleanup(el.text);
  if (INLINE.has(el.tag)) {
    if (parent) parent.text += el.text;
    return;
  }
  if (el.tag === "td" || el.tag === "th") {
    if (parent) {
      parent.row = parent.row || [];
      if (chunk) parent.row.push(chunk);
    }
    return;
  }
  if (el.tag === "tr") {
    const line = (el.row || []).filter(Boolean).join(" | ");
    if (parent && line) parent.text += (cleanup(parent.text) ? "\n" : "") + line;
    return;
  }
  if (BLOCK.has(el.tag)) {
    if (parent && chunk) {
      const line = el.tag === "li" ? `- ${chunk}` : chunk;
      parent.text += (cleanup(parent.text) ? "\n" : "") + line;
    }
    return;
  }
  if (el.tag === "div") {
    if (el.abs && chunk) texts.push(makeText(el, chunk, defaults));
    else if (parent && chunk) parent.text += (cleanup(parent.text) ? "\n" : "") + chunk;
    return;
  }
  if (parent && chunk) parent.text += (parent.text ? " " : "") + chunk;
}

function makeText(el, text, defaults) {
  const size = fontSize(el.style, fontSize(defaults.style, 11));
  const font = fontFamily(el.style, fontFamily(defaults.style, "Calibri"));
  const color = textColor(el.style, textColor(defaults.style, "#1c1c1c"));
  const w = el.abs.w > 0 ? el.abs.w : 200;
  const h = textBoxHeight(text, size);
  return {
    text,
    x: el.abs.x,
    y: el.abs.y,
    w,
    h,
    font,
    size,
    color,
    align: textAlign(el.style || defaults.style),
  };
}

function recordImage(raw, el, stack, images, skipped) {
  const abs = el.abs || ancestorAbs(stack);
  const name = attr(raw, "alt") || "image";
  const url = attr(raw, "data-fullres-src") || attr(raw, "src");
  if (!abs) {
    skipped.push({ name, detail: "image has no position" });
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    skipped.push({ name, detail: "image has no download URL" });
    return;
  }
  const wPx = numberAttr(raw, "width");
  const hPx = numberAttr(raw, "height");
  const style = attr(raw, "style");
  const wFallback = Number.isFinite(wPx) ? wPx : stylePx(style, "width");
  const hFallback = Number.isFinite(hPx) ? hPx : stylePx(style, "height");
  images.push({
    url,
    name,
    x: abs.x,
    y: abs.y,
    w: Number.isFinite(wFallback) && wFallback > 0 ? pxToPt(wFallback) : undefined,
    h: Number.isFinite(hFallback) && hFallback > 0 ? pxToPt(hFallback) : undefined,
  });
}

function recordObject(raw, el, stack, defaults, pdfs, skipped) {
  const name = attr(raw, "data-attachment") || "attachment";
  const type = attr(raw, "type");
  const url = attr(raw, "data");
  const pdf = type.toLowerCase() === "application/pdf" || name.toLowerCase().endsWith(".pdf");
  if (!pdf) {
    skipped.push({ name, detail: `attachment type ${type || "unknown"} is not a PDF or an image` });
    return;
  }
  const abs = el.abs || ancestorAbs(stack);
  if (!/^https?:\/\//i.test(url)) {
    skipped.push({ name, detail: "PDF has no download URL" });
    return;
  }
  if (!abs) {
    skipped.push({ name, detail: "PDF has no position" });
    return;
  }
  const parent = stack[stack.length - 1];
  const above = cleanup(parent?.text || "");
  const size = fontSize(parent?.style, fontSize(defaults.style, 11));
  const y = above ? roundPt(abs.y + textBoxHeight(above, size) + 8) : abs.y;
  pdfs.push({
    url,
    name,
    x: abs.x,
    y,
    w: abs.w > 0 ? abs.w : undefined,
  });
}

function brushProp(body, name) {
  const a = body.match(new RegExp(`name="${name}"[^>]*value="([^"]+)"`, "i"));
  if (a) return a[1];
  const b = body.match(new RegExp(`value="([^"]+)"[^>]*name="${name}"`, "i"));
  return b ? b[1] : "";
}

function decodeChannels(body, n = 3) {
  const out = [];
  const mode = Array(n).fill("!");
  const prev = Array(n).fill(0);
  const vel = Array(n).fill(0);
  for (const raw of String(body || "").replace(/\s+/g, " ").split(",")) {
    const tokens = raw.trim().match(/[!'"]?-?\d*\.?\d+(?:[eE][-+]?\d+)?|[!'"]/g);
    if (!tokens) continue;
    const xy = Array(n).fill(0);
    let channel = 0;
    let ok = true;
    for (const tok of tokens) {
      if (channel >= n) break;
      let t = tok;
      if (t[0] === "!" || t[0] === "'" || t[0] === '"') {
        mode[channel] = t[0];
        t = t.slice(1);
      }
      if (!t) continue;
      const num = Number(t);
      if (!Number.isFinite(num)) {
        ok = false;
        break;
      }
      if (mode[channel] === "!") {
        vel[channel] = num - prev[channel];
        xy[channel] = num;
      } else if (mode[channel] === "'") {
        vel[channel] = num;
        xy[channel] = prev[channel] + num;
      } else {
        vel[channel] += num;
        xy[channel] = prev[channel] + vel[channel];
      }
      channel += 1;
    }
    if (!ok || channel < 2) continue;
    for (let i = 0; i < channel; i++) prev[i] = xy[i];
    out.push(xy.slice(0, channel));
  }
  return out;
}

function isWhite(color) {
  return canonicalColor(color) === "#ffffff";
}

/**
 * InkML traces as stroke objects in page points.
 * OneNote's F channel is a 0-32767 device unit. Strokes in the AP notebook
 * sit around 8000-12000, so force is F / 16384, clamped to 0-1.
 * White strokes and mask-pen erasers are dropped. A non-white mask pen is a highlighter.
 * @param {string} inkml
 */
export function inkToStrokes(inkml) {
  const text = String(inkml || "");
  const brushes = new Map();
  for (const m of text.matchAll(/<inkml:brush\b[^>]*xml:id="([^"]+)"[^>]*>([\s\S]*?)<\/inkml:brush>/g)) {
    brushes.set(m[1], {
      color: brushProp(m[2], "color") || "#1c1c1c",
      width: Number(brushProp(m[2], "width")) || 26.25,
      raster: brushProp(m[2], "rasterOp") || "copyPen",
      tip: (brushProp(m[2], "tip") || "").toLowerCase(),
      transparency: Number(brushProp(m[2], "transparency")),
      ignorePressure: /^(true|1)$/i.test(brushProp(m[2], "ignorePressure")),
    });
  }
  const strokes = [];
  for (const m of text.matchAll(/<inkml:trace\b([^>]*)>([\s\S]*?)<\/inkml:trace>/g)) {
    const ref = m[1].match(/brushRef="#?([^"]+)"/);
    const brush = (ref && brushes.get(ref[1])) || {
      color: "#1c1c1c",
      width: 26.25,
      raster: "copyPen",
      tip: "",
      transparency: 0,
      ignorePressure: false,
    };
    if (isWhite(brush.color)) continue;
    let alpha = 1;
    if (Number.isFinite(brush.transparency) && brush.transparency > 0) {
      alpha = brush.transparency > 1 ? 1 - brush.transparency / 255 : 1 - brush.transparency;
    }
    if (alpha <= 0.01) continue;
    const marker = brush.raster === "maskPen" || brush.tip.includes("highlighter") || alpha < 0.95;
    const color = marker && alpha < 0.95 ? hexAlpha(brush.color, alpha) : canonicalColor(brush.color) || "#1c1c1c";
    const decoded = decodeChannels(m[2], 3);
    const pts = [];
    for (const row of decoded) {
      const x = himetricToPt(row[0]);
      const y = himetricToPt(row[1]);
      const force = brush.ignorePressure || row.length < 3 ? 0.5 : clampForce(row[2] / FORCE_FULL);
      const prev = pts[pts.length - 1];
      if (prev && prev[0] === x && prev[1] === y) continue;
      pts.push([x, y, force]);
    }
    if (!pts.length) continue;
    const width = Math.max(MIN_WIDTH_PT, himetricToPt(brush.width));
    strokes.push({
      id: newUlid(),
      type: "stroke",
      ink: marker ? "marker" : "pen",
      color,
      width,
      pts,
    });
  }
  return strokes;
}

function hexAlpha(color, alpha) {
  const base = canonicalColor(color) || "#1c1c1c";
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `${base}${a}`;
}

function clampForce(n) {
  if (!Number.isFinite(n)) return 0.5;
  return roundPt(Math.min(1, Math.max(0, n)));
}

function flattenSections(node, group = "") {
  const out = [];
  for (const s of node?.sections || []) {
    const id = String(s.id || "").trim();
    const name = String(s.displayName || s.name || "").trim();
    if (id && name) out.push({ id, name, group });
  }
  for (const g of node?.sectionGroups || []) {
    const name = String(g.displayName || "").trim();
    const next = group && name ? `${group} / ${name}` : group || name;
    out.push(...flattenSections(g, next));
  }
  return out;
}

function sectionTitle(section) {
  return section.group ? `${section.group} / ${section.name}` : section.name;
}

export function pageKey(page) {
  return stablePageId(page) || page.id;
}

function toPage(raw) {
  const page = normalizePage(raw);
  const order = Number(raw?.order);
  if (Number.isFinite(order)) page.order = order;
  return page;
}

function sortPages(pages) {
  if (pages.length > 1 && pages.every((p) => Number.isFinite(p.order))) {
    return [...pages].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  }
  return pages;
}

async function readMap(dir) {
  try {
    const parsed = JSON.parse(await readFile(join(dir, MAP_NAME), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    parsed.sections ||= {};
    parsed.pages ||= {};
    return parsed;
  } catch {
    return null;
  }
}

async function writeMap(dir, map) {
  const path = join(dir, MAP_NAME);
  const body = `${JSON.stringify(map, null, 2)}\n`;
  await withCloudRetry(path, () => writeFile(path, body));
}

function emptyMap(onenoteNotebookId, notebookName) {
  return {
    schema: 1,
    source: "onenote",
    onenoteNotebookId,
    notebookName,
    notebookId: "",
    sections: {},
    pages: {},
  };
}

function assertPdfRuntime() {
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) {
    throw new Error(`pdfjs-dist 6 needs Node >= 22.13. This process is ${process.versions.node}.`);
  }
}

async function download(graph, token, url) {
  const res = await graph("GET", url, token, { raw: true });
  const buf = Buffer.from(res?.buffer || []);
  if (!buf.length) throw new Error("empty download");
  return buf;
}

async function registerWritten(store, pageId, pageDir, written) {
  const data = await readFile(join(pageDir, written.file));
  const ext = String(written.file.split(".").pop() || "bin");
  await store.addAsset(pageId, {
    id: written.assetId,
    kind: written.entry?.kind || ext,
    name: written.entry?.name || written.name,
    ext,
    data,
    pages: written.entry?.pages,
    meta: {
      width: written.pixelWidth || written.entry?.width,
      height: written.pixelHeight || written.entry?.height,
    },
  });
}

async function putObjects(store, pageId, objects) {
  let rev = 0;
  for (let i = 0; i < objects.length; i += OPS_CHUNK) {
    const ops = objects.slice(i, i + OPS_CHUNK).map((object) => ({ op: "put", object }));
    const res = await store.applyOps(pageId, {
      ops,
      by: IMPORT_BY,
      baseRev: rev,
      call: `import:${pageId}:${i}`,
    });
    if (!res?.ok) {
      const err = new Error(res?.error || "applyOps failed");
      err.result = res;
      throw err;
    }
    rev = res.rev;
  }
}

async function listSectionPages(graph, token, sectionId) {
  let url = `${GRAPH_BASE}/me/onenote/sections/${encodeURIComponent(sectionId)}/pages?$top=100`;
  const pages = [];
  for (let i = 0; i < 50 && url; i++) {
    const data = await graph("GET", url, token);
    for (const raw of data?.value || []) pages.push(toPage(raw));
    url = String(data?.["@odata.nextLink"] || "");
  }
  return sortPages(pages);
}

async function readPageParts(graph, token, pageId) {
  const url = `${GRAPH_BASE}/me/onenote/pages/${encodeURIComponent(pageId)}/content?includeInkML=true`;
  const res = await graph("GET", url, token, { raw: true });
  const text = Buffer.from(res?.buffer || []).toString("utf8");
  return splitInkMultipart(text, res?.contentType || "");
}

/**
 * Copy one OneNote notebook into `store`.
 * @param {object} opts
 * @param {string} opts.token Graph bearer token
 * @param {import("./store.js").NotebookStore} opts.store
 * @param {string} [opts.notebookName]
 * @param {Function} [opts.graph]
 * @param {Function} [opts.log]
 */
export async function importOnenoteNotebook(opts) {
  const notebookName = opts.notebookName || AP_NOTEBOOK_NAME;
  const graph = readOnlyGraph(opts.graph || graphRequest);
  const store = opts.store || getNotebookStore();
  const token = opts.token;
  const log = opts.log || (() => {});
  if (!token) throw new Error("OneNote import needs a Graph token");

  const filter = notebookName.replace(/'/g, "''");
  const listed = await graph(
    "GET",
    `${GRAPH_BASE}/me/onenote/notebooks?$filter=displayName eq '${filter}'&$select=id,displayName`,
    token
  );
  const hit = (listed?.value || []).find((n) => n.displayName === notebookName);
  if (!hit?.id) throw new Error(`OneNote notebook not found: ${notebookName}`);

  const full = await graph("GET", buildNotebookExpandUrl(hit.id), token);
  const sections = flattenSections(full);
  const found = await findNotebook(store, notebookName, hit.id);
  let notebookId = found?.notebook.id;
  let map = found?.map || emptyMap(hit.id, notebookName);
  if (!notebookId) {
    const created = await store.createNotebook({ title: notebookName });
    notebookId = created.id;
    map = emptyMap(hit.id, notebookName);
    log(`created Write notebook ${notebookName}`);
  }
  map.onenoteNotebookId = hit.id;
  map.notebookName = notebookName;
  map.notebookId = notebookId;
  map.sections ||= {};
  map.pages ||= {};

  const live = await liveSections(store, notebookId);
  const warnings = [];
  const pageRows = [];
  const totals = { text: 0, image: 0, pdf: 0, stroke: 0 };
  let created = 0;
  let replaced = 0;
  let skipped = 0;
  let removed = 0;
  const sectionOrder = [];
  const pageOrders = new Map();
  const seenSections = new Set();
  const seenPages = new Set();

  for (const sec of sections) {
    const title = sectionTitle(sec);
    seenSections.add(sec.id);
    const sectionId = await ensureSection(store, live, map, notebookId, sec, title);
    sectionOrder.push(sectionId);
    const pages = await listSectionPages(graph, token, sec.id);
    const order = [];
    for (const page of pages) {
      const key = pageKey(page);
      seenPages.add(key);
      const ensured = await ensurePage(store, live, map, sectionId, page, key);
      order.push(ensured.id);
      if (ensured.action === "skip") {
        skipped += 1;
        if (ensured.renamed) {
          const nextTitle = page.title || "Untitled";
          await store.updatePage(ensured.id, { title: nextTitle }, { by: IMPORT_BY });
          live.get(sectionId)?.pages.set(ensured.id, nextTitle);
          if (map.pages[key]) map.pages[key].title = nextTitle;
        }
        pageRows.push({ section: title, title: page.title, action: "skip" });
        log(`skip ${title} / ${page.title}`);
        continue;
      }
      if (ensured.action === "create") created += 1;
      else replaced += 1;
      map.pages[key] = { id: ensured.id, sectionId, title: page.title, modified: "" };
      await persist(store, notebookId, map);
      log(`${ensured.action} ${title} / ${page.title}`);
      try {
        const counts = await fillPage({
          graph,
          token,
          store,
          pageId: ensured.id,
          onenoteId: page.id,
          title: page.title,
          warnings,
          log,
        });
        for (const k of Object.keys(totals)) totals[k] += counts[k] || 0;
        map.pages[key] = { id: ensured.id, sectionId, title: page.title, modified: page.modified || "" };
        await persist(store, notebookId, map);
        pageRows.push({ section: title, title: page.title, action: ensured.action, ...counts });
        log(`  ${counts.text} text, ${counts.image} images, ${counts.pdf} pdf pages, ${counts.stroke} strokes`);
      } catch (err) {
        warnings.push({ page: page.title, kind: "page", detail: err instanceof Error ? err.message : String(err) });
        pageRows.push({ section: title, title: page.title, action: "failed" });
        log(`failed ${title} / ${page.title}: ${err instanceof Error ? err.message : err}`);
      }
    }
    pageOrders.set(sectionId, order);
  }

  for (const [key, row] of Object.entries(map.pages)) {
    if (seenPages.has(key)) continue;
    if (row?.id && (await store.index.lookup(row.id, "page"))) {
      await store.deletePage(row.id);
      dropPage(live, row.id);
      removed += 1;
    }
    delete map.pages[key];
  }
  for (const [onenoteId, row] of Object.entries(map.sections)) {
    if (seenSections.has(onenoteId)) continue;
    if (row?.id && (await store.index.lookup(row.id, "section"))) {
      await store.deleteSection(row.id);
      live.delete(row.id);
      removed += 1;
    }
    delete map.sections[onenoteId];
    for (const [key, page] of Object.entries(map.pages)) {
      if (page.sectionId === row?.id) delete map.pages[key];
    }
  }

  const nb = (await store.listTree()).find((n) => n.id === notebookId);
  for (const [sectionId, order] of pageOrders) {
    if (!live.has(sectionId)) continue;
    const section = nb?.sections?.find((s) => s.id === sectionId);
    const extra = (section?.pages || []).map((p) => p.id).filter((id) => !order.includes(id));
    await store.updateSection(sectionId, { pageOrder: [...order, ...extra] });
  }
  const extraSections = (nb?.sections || []).map((s) => s.id).filter((id) => !sectionOrder.includes(id) && live.has(id));
  await store.updateNotebook(notebookId, { sectionOrder: [...sectionOrder, ...extraSections] });
  map.updated = new Date().toISOString();
  const dir = await persist(store, notebookId, map);

  return {
    root: store.root,
    dir,
    notebookId,
    title: notebookName,
    onenoteNotebookId: hit.id,
    sections: sectionOrder.length,
    pages: seenPages.size,
    created,
    replaced,
    skipped,
    removed,
    objects: totals,
    pageRows,
    warnings,
  };
}

async function persist(store, notebookId, map) {
  const dir = (await store.index.lookup(notebookId, "notebook"))?.dir;
  if (!dir) throw new Error("Write notebook folder is missing");
  await writeMap(dir, map);
  return dir;
}

async function findNotebook(store, notebookName, onenoteId) {
  const tree = await store.listTree();
  let titleHit = null;
  for (const nb of tree) {
    const dir = (await store.index.lookup(nb.id, "notebook"))?.dir;
    if (!dir) continue;
    const map = await readMap(dir);
    if (map?.onenoteNotebookId === onenoteId) return { notebook: nb, map, dir };
    if (nb.title === notebookName && !(map?.onenoteNotebookId && map.onenoteNotebookId !== onenoteId) && !titleHit) {
      titleHit = { notebook: nb, map, dir };
    }
  }
  return titleHit;
}

async function liveSections(store, notebookId) {
  const nb = (await store.listTree()).find((n) => n.id === notebookId);
  const sections = new Map();
  for (const s of nb?.sections || []) {
    sections.set(s.id, { id: s.id, title: s.title, pages: new Map(s.pages.map((p) => [p.id, p.title])) });
  }
  return sections;
}

async function ensureSection(store, live, map, notebookId, sec, title) {
  const mapped = map.sections[sec.id];
  let sectionId = mapped?.id && live.has(mapped.id) ? mapped.id : "";
  if (!sectionId) {
    const hits = [...live.values()].filter((s) => s.title === title);
    if (hits.length === 1) sectionId = hits[0].id;
  }
  if (!sectionId) {
    const created = await store.createSection({ notebookId, title });
    sectionId = created.id;
    live.set(sectionId, { id: sectionId, title, pages: new Map() });
  } else if (live.get(sectionId).title !== title) {
    await store.updateSection(sectionId, { title });
    live.get(sectionId).title = title;
  }
  map.sections[sec.id] = { id: sectionId, title };
  return sectionId;
}

async function ensurePage(store, live, map, sectionId, page, key) {
  const title = page.title || "Untitled";
  const section = live.get(sectionId);
  const mapped = map.pages[key];
  let existingId = mapped?.id && section.pages.has(mapped.id) ? mapped.id : "";
  if (!existingId) {
    const hits = [...section.pages.entries()].filter(([, name]) => name === title);
    if (hits.length === 1) existingId = hits[0][0];
  }
  if (existingId && mapped?.id === existingId && mapped.modified && mapped.modified === page.modified) {
    return { id: existingId, action: "skip", renamed: section.pages.get(existingId) !== title };
  }
  if (existingId) {
    await store.deletePage(existingId);
    section.pages.delete(existingId);
  }
  const created = await store.createPage({ sectionId, title });
  section.pages.set(created.id, title);
  return { id: created.id, action: existingId ? "replace" : "create", renamed: false };
}

async function fillPage({ graph, token, store, pageId, onenoteId, title, warnings, log = () => {} }) {
  const { html, inkml } = await readPageParts(graph, token, onenoteId);
  const parsed = parseOnenoteHtml(html);
  const counts = { text: 0, image: 0, pdf: 0, stroke: 0 };
  for (const file of parsed.skipped) {
    warnings.push({ page: title, kind: "file", name: file.name, detail: file.detail });
  }
  const pageDir = await store.pageDir(pageId);
  const objects = [];
  let z = 0;
  const nextZ = () => zAt(z++);

  const images = [...parsed.images].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const img of images) {
    try {
      log(`  image ${img.name}`);
      const bytes = await download(graph, token, img.url);
      const ingested = await ingestImage({
        pageDir,
        source: { kind: "bytes", bytes, name: img.name },
        x: img.x,
        y: img.y,
        w: img.w,
        h: img.h,
        by: IMPORT_BY,
        z: nextZ(),
      });
      await registerWritten(store, pageId, pageDir, ingested);
      objects.push(ingested.object);
      counts.image += 1;
    } catch (err) {
      warnings.push({ page: title, kind: "image", name: img.name, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  const pdfs = [...parsed.pdfs].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const pdf of pdfs) {
    try {
      log(`  pdf ${pdf.name}`);
      assertPdfRuntime();
      const bytes = await download(graph, token, pdf.url);
      const imported = await importPdf({
        pageDir,
        source: { kind: "bytes", bytes, name: pdf.name },
        name: pdf.name,
      });
      await registerWritten(store, pageId, pageDir, imported);
      const placed = placePdfPages({
        assetId: imported.assetId,
        sizes: imported.sizes,
        x: pdf.x,
        y: pdf.y,
        width: pdf.w,
        locked: true,
        by: IMPORT_BY,
      });
      for (const obj of placed) {
        obj.z = nextZ();
        objects.push(obj);
      }
      counts.pdf += placed.length;
    } catch (err) {
      warnings.push({ page: title, kind: "pdf", name: pdf.name, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  for (const box of [...parsed.texts].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const object = {
      id: newUlid(),
      type: "text",
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      text: box.text,
      font: box.font,
      size: box.size,
      color: box.color,
      align: box.align,
      z: nextZ(),
    };
    objects.push(object);
    counts.text += 1;
  }

  for (const stroke of inkToStrokes(inkml)) {
    stroke.z = nextZ();
    objects.push(stroke);
    counts.stroke += 1;
  }

  if (objects.length) await putObjects(store, pageId, objects);
  return counts;
}

function dropPage(live, pageId) {
  for (const section of live.values()) section.pages.delete(pageId);
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] || "" : "";
}

async function main() {
  const notebookName = argValue("--notebook") || AP_NOTEBOOK_NAME;
  const store = getNotebookStore();
  console.log(`Write notebooks: ${NOTEBOOKS_DIR}`);
  const token = await onenoteToken();
  const result = await importOnenoteNotebook({
    token,
    store,
    notebookName,
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
