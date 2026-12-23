/**
 * Draw a notebook region to PNG.
 * Callers pass the page manifest, the objects to draw, and the page folder.
 * The fill is page.background when that value is a hex string. Otherwise it is #FFFFFF.
 * Nothing here reads or writes the notebook index.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { getStroke } from "perfect-freehand";
import palette from "../../brand/palette.mjs";
import { drawnLines, linkPieces, parseTextLinks } from "../../write/text-links.mjs";
import { withCloudRetry } from "../cloud-storage-io.js";

export const TILE_SIZE = 2048;
export const FALLBACK_FONT_FAMILY = "WriteSans";

const FALLBACK_FONT = join(
  dirname(fileURLToPath(import.meta.url)),
  "fonts",
  "LiberationSans-Regular.ttf"
);

const SF_PRO_CANDIDATES = [
  "/System/Library/Fonts/SFNS.ttf",
  "/System/Library/Fonts/SFNSText.ttf",
  "/System/Library/Fonts/Supplemental/SF-Pro-Text-Regular.otf",
  "/Library/Fonts/SF-Pro-Text-Regular.otf",
  "/System/Library/Fonts/SF-Pro-Text-Regular.otf",
];

const INK = {
  pen: { thinning: 0.55, smoothing: 0.5, streamline: 0.5 },
  pencil: { thinning: 0.45, smoothing: 0.55, streamline: 0.45 },
  marker: { thinning: 0.1, smoothing: 0.4, streamline: 0.35 },
  monoline: { thinning: 0, smoothing: 0.35, streamline: 0.35 },
  fountainPen: { thinning: 0.65, smoothing: 0.5, streamline: 0.5 },
  watercolor: { thinning: 0.35, smoothing: 0.65, streamline: 0.55 },
  crayon: { thinning: 0.25, smoothing: 0.3, streamline: 0.25 },
};

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const writeTails = new Map();

export class NotebookFileError extends Error {
  /**
   * @param {string} message
   * @param {string} code too-large, type, heic, path, fetch, pdf, rect, tile, font
   */
  constructor(message, code) {
    super(message);
    this.name = "NotebookFileError";
    this.code = code;
  }
}

/** 26-character ULID. Time is millisecond precision, the rest is random. */
export function newUlid(now = Date.now()) {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(10);
  let rand = "";
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      rand += CROCKFORD[(acc >> bits) & 31];
    }
  }
  return time + rand;
}

export function roundPt(n) {
  return Math.round(Number(n) * 100) / 100;
}

/**
 * Temp file off the destination volume, fsync, then copy into place.
 * OneDrive notices the copy. Local folders just get the file.
 * @param {string} dest
 * @param {Buffer | Uint8Array | string} bytes
 */
export function writePageFile(dest, bytes) {
  const prev = writeTails.get(dest) || Promise.resolve();
  const run = prev.then(
    () => writePageFileNow(dest, bytes),
    () => writePageFileNow(dest, bytes)
  );
  writeTails.set(
    dest,
    run.then(
      () => {},
      () => {}
    )
  );
  return run;
}

async function writePageFileNow(dest, bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  await mkdir(dirname(dest), { recursive: true });
  const tmp = join(tmpdir(), `yl-nb-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await writeFile(tmp, data);
    await syncFile(tmp);
    await withCloudRetry(dest, async () => {
      await copyFile(tmp, dest);
      await syncFile(dest);
    });
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
  return dest;
}

async function syncFile(path) {
  const fh = await open(path, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** @type {{ sfPro: boolean, fallback: string } | null} */
let fontStatus = null;

/**
 * Register SF Pro when the Mac has it, and Liberation Sans as WriteSans.
 * On Linux, SF Pro is the same Liberation file so text still draws.
 */
export function registerRenderFonts() {
  if (fontStatus) return fontStatus;
  if (!existsSync(FALLBACK_FONT)) {
    throw new NotebookFileError("Bundled fallback font is missing", "font");
  }
  GlobalFonts.registerFromPath(FALLBACK_FONT, FALLBACK_FONT_FAMILY);
  let sfPro = false;
  for (const candidate of SF_PRO_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    try {
      GlobalFonts.registerFromPath(candidate, "SF Pro");
      sfPro = true;
      break;
    } catch {
      /* try the next face file */
    }
  }
  if (!sfPro) GlobalFonts.registerFromPath(FALLBACK_FONT, "SF Pro");
  fontStatus = { sfPro, fallback: FALLBACK_FONT_FAMILY };
  return fontStatus;
}

/**
 * Rect in page points.
 * An array is [x, y, w, h], the same order as the render query.
 * An object may be {x, y, w, h} or {minX, minY, maxX, maxY}.
 * @param {number[] | { x?: number, y?: number, w?: number, h?: number, minX?: number, minY?: number, maxX?: number, maxY?: number }} rect
 */
export function normalizeRect(rect) {
  if (Array.isArray(rect) && rect.length === 4) {
    const [x, y, w, h] = rect.map(Number);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) return { x, y, w, h };
  } else if (rect && typeof rect === "object") {
    if (rect.minX != null && rect.maxX != null && rect.minY != null && rect.maxY != null) {
      const x = Number(rect.minX);
      const y = Number(rect.minY);
      const w = Number(rect.maxX) - x;
      const h = Number(rect.maxY) - y;
      if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) return { x, y, w, h };
    }
    const x = Number(rect.x);
    const y = Number(rect.y);
    const w = Number(rect.w);
    const h = Number(rect.h);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) return { x, y, w, h };
  }
  throw new NotebookFileError("Rect needs x, y, w, h", "rect");
}

export function parseColor(input) {
  if (typeof input !== "string") return null;
  const s = input.trim();
  const hex = s.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((ch) => ch + ch).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return {
      r: Number.parseInt(h.slice(0, 2), 16),
      g: Number.parseInt(h.slice(2, 4), 16),
      b: Number.parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const rgb = s.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i
  );
  if (!rgb) return null;
  return {
    r: clamp(Number(rgb[1]), 0, 255),
    g: clamp(Number(rgb[2]), 0, 255),
    b: clamp(Number(rgb[3]), 0, 255),
    a: rgb[4] == null ? 1 : clamp(Number(rgb[4]), 0, 1),
  };
}

/** #rrggbb, alpha dropped. Null when the string is not a color. */
export function canonicalColor(input) {
  const c = parseColor(input);
  if (!c) return null;
  const hex = (n) => Math.round(n).toString(16).padStart(2, "0");
  return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
}

function cssColor(c) {
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${c.a})`;
}

function clamp(n, lo, hi) {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Closed outline of a stroke, in page points.
 * `size` is the diameter at force 0.5. Marker, pencil, and the rest share
 * this polygon. The iPad textures are not reproduced.
 * @param {object} object
 * @returns {number[][]}
 */
export function strokeOutline(object) {
  const { points, hasForce } = strokeInput(object);
  if (!points.length) return [];
  const preset = INK[object.ink] || INK.pen;
  try {
    return getStroke(points, {
      size: strokeSize(object),
      thinning: preset.thinning,
      smoothing: preset.smoothing,
      streamline: preset.streamline,
      simulatePressure: !hasForce,
      last: true,
    });
  } catch {
    return [];
  }
}

function strokeInput(object) {
  const raw = Array.isArray(object?.pts) ? object.pts : [];
  const hasForce = raw.some(
    (p) => Array.isArray(p) && p.length >= 3 && Number.isFinite(Number(p[2]))
  );
  const points = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (hasForce) points.push([x, y, clamp(Number(p[2] ?? 0.5), 0, 1)]);
    else points.push([x, y]);
  }
  return { points, hasForce };
}

function strokeSize(object) {
  if (Array.isArray(object.sz) && object.sz.length) {
    const widths = object.sz
      .map((sz) => (Array.isArray(sz) ? Math.max(Number(sz[0]) || 0, Number(sz[1]) || 0) : Number(sz)))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);
    if (widths.length) return widths[Math.floor(widths.length / 2)];
  }
  const width = Number(object.width);
  return Number.isFinite(width) && width > 0 ? width : 2;
}

function inkColor(object) {
  const parsed = parseColor(object.color) || { r: 28, g: 28, b: 28, a: 1 };
  if (object.ink === "marker" && parsed.a >= 0.999) parsed.a = 0.35;
  return cssColor(parsed);
}

function drawable(object) {
  if (!object || object.deleted || object.anchor || object.faded) return false;
  return (
    object.type === "stroke" ||
    object.type === "text" ||
    object.type === "shape" ||
    object.type === "image" ||
    object.type === "pdf"
  );
}

function byZ(a, b) {
  const za = String(a.z ?? "");
  const zb = String(b.z ?? "");
  if (za < zb) return -1;
  if (za > zb) return 1;
  return String(a.id ?? "").localeCompare(String(b.id ?? ""));
}

function backgroundColor(page) {
  const raw = typeof page?.background === "string" ? page.background.trim() : "";
  return parseColor(raw) ? raw : "#FFFFFF";
}

/** The personal accent that reads on this page's background. */
function linkColor(page) {
  const { r, g, b } = parseColor(backgroundColor(page));
  const light = (r * 299 + g * 587 + b * 114) / 1000 > 160;
  return palette.personal.accent[light ? "light" : "dark"];
}

function fontSpec(size, family) {
  const px = Math.max(1, Number(size) || 16);
  return `${px}px "${family}"`;
}

function fontFamily(requested) {
  registerRenderFonts();
  const name = String(requested || "").trim();
  if (name === "SF Pro" || name === FALLBACK_FONT_FAMILY) return name;
  return FALLBACK_FONT_FAMILY;
}

/**
 * @param {string} pageDir
 * @param {object | null | undefined} page
 * @param {object} object
 */
export function assetPath(pageDir, page, object) {
  const entry = page?.assets?.[object.asset];
  const rel = typeof entry?.file === "string" ? entry.file : "";
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel.startsWith("\\")) return null;
  const root = resolve(pageDir);
  const full = resolve(root, rel);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (full !== root && !full.startsWith(prefix)) return null;
  return full;
}

export function pdfRasterPath(pageDir, assetId, pageIndex) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(assetId))) return null;
  const page = Number(pageIndex);
  if (!Number.isInteger(page) || page < 0) return null;
  return join(pageDir, "derived", "pdf", `${assetId}_p${page}.png`);
}

/**
 * Draw `objects` into `rect` and return a PNG.
 * The context passed to `decorate` is in page points, after the objects.
 *
 * @param {object} opts
 * @param {string} [opts.pageDir]
 * @param {object} [opts.page]
 * @param {object[]} [opts.objects]
 * @param {number[] | object} opts.rect [x, y, w, h] in page points
 * @param {number} [opts.scale] pixels per point
 * @param {number | null} [opts.maxEdge] longest pixel edge. Default 2048. Null skips the clamp, still capped at 8192.
 * @param {string[]} [opts.highlightIds] stroke ids that get the agentic-pen halo. Other agentic ink is left alone.
 * @param {(ctx: CanvasRenderingContext2D) => void} [opts.decorate]
 * @returns {Promise<{ png: Buffer, width: number, height: number, scale: number, rect: { x: number, y: number, w: number, h: number } }>}
 */
export async function renderRegion({
  pageDir = "",
  page = null,
  objects = [],
  rect,
  scale = 1,
  maxEdge = 2048,
  highlightIds = null,
  decorate,
} = {}) {
  const frame = normalizeRect(rect);
  let drawn = Number(scale);
  if (!Number.isFinite(drawn) || drawn <= 0) {
    throw new NotebookFileError("Scale must be greater than 0", "rect");
  }
  const edge = maxEdge == null ? 8192 : Math.min(8192, maxEdge);
  const long = Math.max(frame.w, frame.h) * drawn;
  if (edge > 0 && long > edge) drawn = edge / Math.max(frame.w, frame.h);
  const width = Math.max(1, Math.ceil(frame.w * drawn));
  const height = Math.max(1, Math.ceil(frame.h * drawn));
  registerRenderFonts();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = backgroundColor(page);
  ctx.fillRect(0, 0, width, height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.setTransform(drawn, 0, 0, drawn, -frame.x * drawn, -frame.y * drawn);
  const list = (Array.isArray(objects) ? objects : []).filter(drawable).sort(byZ);
  for (const object of list) {
    await drawObject(ctx, object, { pageDir, page });
  }
  if (Array.isArray(highlightIds) && highlightIds.length) {
    const want = new Set(highlightIds);
    for (const object of list) {
      if (object.type === "stroke" && want.has(object.id)) drawAgenticHighlight(ctx, object);
    }
  }
  if (decorate) {
    ctx.save();
    try {
      decorate(ctx);
    } finally {
      ctx.restore();
    }
  }
  ctx.restore();
  const png = await canvas.encode("png");
  return { png: Buffer.from(png), width, height, scale: drawn, rect: frame };
}

async function drawObject(ctx, object, { pageDir, page }) {
  ctx.save();
  try {
    if (object.type === "stroke") drawStroke(ctx, object);
    else if (object.type === "text") drawText(ctx, object, linkColor(page));
    else if (object.type === "shape") drawShape(ctx, object);
    else if (object.type === "image") await drawImageObject(ctx, object, pageDir, page);
    else if (object.type === "pdf") await drawPdfObject(ctx, object, pageDir);
  } finally {
    ctx.restore();
  }
}

/** Wide translucent stroke in the ink color, the same halo the agentic pen draws on the iPad. */
function drawAgenticHighlight(ctx, object) {
  const raw = Array.isArray(object.pts) ? object.pts : [];
  const pts = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    pts.push([x, y]);
  }
  if (!pts.length) return;
  const parsed = parseColor(object.color) || { r: 0x32, g: 0x24, b: 0x5c, a: 1 };
  parsed.a = 0.35;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.1, pts[0][1]);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = strokeSize(object) + 6;
  ctx.strokeStyle = cssColor(parsed);
  ctx.stroke();
}

function drawStroke(ctx, object) {
  const outline = strokeOutline(object);
  if (outline.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) ctx.lineTo(outline[i][0], outline[i][1]);
  ctx.closePath();
  ctx.fillStyle = inkColor(object);
  ctx.fill();
}

function wrapText(ctx, line, maxWidth) {
  if (!(maxWidth > 0) || ctx.measureText(line).width <= maxWidth) return [line];
  const parts = line.split(/(\s+)/);
  const out = [];
  let cur = "";
  const push = () => {
    const trimmed = cur.replace(/\s+$/, "");
    if (trimmed) out.push(trimmed);
    cur = "";
  };
  for (const part of parts) {
    if (!part) continue;
    const next = cur + part;
    if (cur && ctx.measureText(next).width > maxWidth) {
      push();
      cur = part.trimStart();
    } else cur = next;
  }
  push();
  return out.length ? out : [line];
}

function drawText(ctx, object, linkFill) {
  const { text, links } = parseTextLinks(object.text);
  if (!text) return;
  const size = Math.max(1, Number(object.size) || 16);
  const color = parseColor(object.color) || { r: 28, g: 28, b: 28, a: 1 };
  const x = Number(object.x) || 0;
  const y = Number(object.y) || 0;
  const w = Number(object.w);
  ctx.font = fontSpec(size, fontFamily(object.font));
  ctx.fillStyle = cssColor(color);
  ctx.textBaseline = "top";
  const align = object.align === "center" || object.align === "right" ? object.align : "left";
  ctx.textAlign = align;
  let tx = x;
  if (align === "center" && w > 0) tx = x + w / 2;
  if (align === "right" && w > 0) tx = x + w;
  const lineHeight = size * 1.25;
  drawnLines(text, (raw) => wrapText(ctx, raw, w > 0 ? w : 0)).forEach((line, i) => {
    const top = y + i * lineHeight;
    const pieces = linkPieces(line.text, line.start, links);
    if (!pieces.some((piece) => piece.href)) {
      ctx.fillText(line.text, tx, top);
      return;
    }
    const width = ctx.measureText(line.text).width;
    let left = align === "center" ? tx - width / 2 : align === "right" ? tx - width : tx;
    ctx.save();
    ctx.textAlign = "left";
    for (const piece of pieces) {
      const run = ctx.measureText(piece.text).width;
      ctx.fillStyle = piece.href ? linkFill : cssColor(color);
      ctx.fillText(piece.text, left, top);
      if (piece.href) ctx.fillRect(left, top + size * 0.92, run, Math.max(1, size / 14));
      left += run;
    }
    ctx.restore();
  });
}

function drawShape(ctx, object) {
  const width = Number(object.width) > 0 ? Number(object.width) : 1.5;
  const stroke = parseColor(object.stroke) || { r: 28, g: 28, b: 28, a: 1 };
  const fill =
    object.fill && object.fill !== "none" ? parseColor(object.fill) : null;
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.strokeStyle = cssColor(stroke);
  if (fill) ctx.fillStyle = cssColor(fill);
  const kind = object.kind;
  if (kind === "rect" || kind === "ellipse") {
    const x = Number(object.x) || 0;
    const y = Number(object.y) || 0;
    const w = Number(object.w) || 0;
    const h = Number(object.h) || 0;
    if (!(w > 0) || !(h > 0)) return;
    ctx.beginPath();
    if (kind === "ellipse") ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else ctx.rect(x, y, w, h);
    if (fill) ctx.fill();
    ctx.stroke();
    return;
  }
  const points = Array.isArray(object.points) ? object.points : [];
  if (points.length < 2) return;
  if (kind === "arrow") {
    if (!fill) ctx.fillStyle = cssColor(stroke);
    drawArrow(ctx, points);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
  ctx.stroke();
}

function drawArrow(ctx, points) {
  const a = points[0];
  const b = points[points.length - 1];
  const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const head = Math.max(8, ctx.lineWidth * 3.5);
  const neckX = b[0] - head * Math.cos(angle);
  const neckY = b[1] - head * Math.sin(angle);
  ctx.beginPath();
  ctx.moveTo(a[0], a[1]);
  for (let i = 1; i < points.length - 1; i++) ctx.lineTo(points[i][0], points[i][1]);
  ctx.lineTo(neckX, neckY);
  ctx.stroke();
  const wing = Math.PI / 7;
  ctx.beginPath();
  ctx.moveTo(b[0], b[1]);
  ctx.lineTo(b[0] - head * Math.cos(angle - wing), b[1] - head * Math.sin(angle - wing));
  ctx.lineTo(b[0] - head * Math.cos(angle + wing), b[1] - head * Math.sin(angle + wing));
  ctx.closePath();
  ctx.fill();
}

async function drawImageObject(ctx, object, pageDir, page) {
  const x = Number(object.x) || 0;
  const y = Number(object.y) || 0;
  const w = Number(object.w) || 0;
  const h = Number(object.h) || 0;
  if (!(w > 0) || !(h > 0)) return;
  const path = pageDir ? assetPath(pageDir, page, object) : null;
  if (path && existsSync(path)) {
    try {
      const img = await loadImage(path);
      ctx.drawImage(img, x, y, w, h);
      return;
    } catch {
      /* placeholder below */
    }
  }
  drawPlaceholder(ctx, x, y, w, h, "Image");
}

async function drawPdfObject(ctx, object, pageDir) {
  const x = Number(object.x) || 0;
  const y = Number(object.y) || 0;
  const w = Number(object.w) || 0;
  const h = Number(object.h) || 0;
  if (!(w > 0) || !(h > 0)) return;
  const path = pageDir ? pdfRasterPath(pageDir, object.asset, object.page ?? 0) : null;
  if (path && existsSync(path)) {
    try {
      const img = await loadImage(path);
      ctx.drawImage(img, x, y, w, h);
      return;
    } catch {
      /* placeholder below */
    }
  }
  drawPlaceholder(ctx, x, y, w, h, "PDF");
}

function drawPlaceholder(ctx, x, y, w, h, label) {
  ctx.fillStyle = "#eceae4";
  ctx.strokeStyle = "#c8c4ba";
  ctx.lineWidth = 1;
  ctx.fillRect(x, y, w, h);
  ctx.strokeRect(x, y, w, h);
  ctx.fillStyle = "#6b675f";
  ctx.font = fontSpec(14, FALLBACK_FONT_FAMILY);
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(label, x + 8, y + 8);
}

/**
 * 1x tile preview, cached at previews/tiles/<tx>_<ty>.png when `rev` is set.
 * A matching rev and scale returns the file already on disk.
 *
 * @param {object} opts
 * @param {string} opts.pageDir
 * @param {object} [opts.page]
 * @param {string | number[] | { tile?: number[], rev?: number, objects?: object[] }} opts.tile
 * @param {object[]} [opts.objects]
 * @param {number} [opts.scale]
 * @param {number | null} [opts.maxEdge]
 */
export async function renderTile({ pageDir, page = null, tile, objects, scale = 1, maxEdge = 2048 }) {
  const parsed = parseTileKey(tile);
  const rev = tile && typeof tile === "object" && !Array.isArray(tile) ? tile.rev ?? null : null;
  const list = objects || (tile && tile.objects) || [];
  const rect = {
    x: parsed.tx * TILE_SIZE,
    y: parsed.ty * TILE_SIZE,
    w: TILE_SIZE,
    h: TILE_SIZE,
  };
  const cachePng = join(pageDir, "previews", "tiles", `${parsed.key}.png`);
  const cacheMeta = join(pageDir, "previews", "tiles", `${parsed.key}.json`);
  if (rev != null) {
    try {
      const meta = JSON.parse(await readFile(cacheMeta, "utf8"));
      if (meta.rev === rev && meta.scale === scale && meta.maxEdge === maxEdge) {
        const png = await readFile(cachePng);
        return {
          png,
          width: meta.width,
          height: meta.height,
          scale: meta.drawnScale ?? scale,
          rect,
          cached: true,
        };
      }
    } catch {
      /* draw it */
    }
  }
  const rendered = await renderRegion({ pageDir, page, objects: list, rect, scale, maxEdge });
  if (rev != null) {
    await writePageFile(cachePng, rendered.png);
    await writePageFile(
      cacheMeta,
      JSON.stringify({
        rev,
        scale,
        maxEdge,
        drawnScale: rendered.scale,
        width: rendered.width,
        height: rendered.height,
      })
    );
  }
  return { ...rendered, cached: false };
}

export function parseTileKey(tile) {
  if (Array.isArray(tile) && tile.length >= 2) {
    const tx = Number(tile[0]);
    const ty = Number(tile[1]);
    if (!Number.isInteger(tx) || !Number.isInteger(ty)) {
      throw new NotebookFileError("Bad tile key", "tile");
    }
    return { tx, ty, key: `${tx}_${ty}` };
  }
  if (typeof tile === "string") {
    const match = tile.match(/^(-?\d+)_(-?\d+)$/);
    if (!match) throw new NotebookFileError(`Bad tile key ${tile}`, "tile");
    return { tx: Number(match[1]), ty: Number(match[2]), key: tile };
  }
  if (tile && Array.isArray(tile.tile) && tile.tile.length >= 2) {
    const tx = Number(tile.tile[0]);
    const ty = Number(tile.tile[1]);
    if (!Number.isInteger(tx) || !Number.isInteger(ty)) {
      throw new NotebookFileError("Bad tile key", "tile");
    }
    return { tx, ty, key: `${tx}_${ty}` };
  }
  throw new NotebookFileError("Bad tile key", "tile");
}

/**
 * Content-bounds thumbnail written to previews/thumb.png.
 * Uses page.bounds when it is a real box, otherwise the objects.
 *
 * @param {object} opts
 * @param {string} opts.pageDir
 * @param {object} [opts.page]
 * @param {object[]} [opts.objects]
 * @param {number} [opts.maxEdge]
 */
export async function renderThumbnail({ pageDir, page = null, objects = [], maxEdge = 360 }) {
  const rect = thumbnailRect(page, objects);
  const rendered = await renderRegion({
    pageDir,
    page,
    objects,
    rect,
    scale: 1,
    maxEdge,
  });
  await writePageFile(join(pageDir, "previews", "thumb.png"), rendered.png);
  return rendered;
}

function thumbnailRect(page, objects) {
  const bounds = page?.bounds;
  if (
    Array.isArray(bounds) &&
    bounds.length === 4 &&
    Number(bounds[2]) > Number(bounds[0]) &&
    Number(bounds[3]) > Number(bounds[1])
  ) {
    return {
      x: Number(bounds[0]),
      y: Number(bounds[1]),
      w: Number(bounds[2]) - Number(bounds[0]),
      h: Number(bounds[3]) - Number(bounds[1]),
    };
  }
  const union = unionBBox(objects);
  if (!union) return { x: 0, y: 0, w: 612, h: 792 };
  const pad = 12;
  return {
    x: union[0] - pad,
    y: union[1] - pad,
    w: Math.max(32, union[2] - union[0] + pad * 2),
    h: Math.max(32, union[3] - union[1] + pad * 2),
  };
}

function unionBBox(objects) {
  let box = null;
  for (const object of objects || []) {
    if (!drawable(object) || !Array.isArray(object.bbox) || object.bbox.length < 4) continue;
    const [x0, y0, x1, y1] = object.bbox.map(Number);
    if (![x0, y0, x1, y1].every(Number.isFinite)) continue;
    if (!box) box = [x0, y0, x1, y1];
    else {
      box[0] = Math.min(box[0], x0);
      box[1] = Math.min(box[1], y0);
      box[2] = Math.max(box[2], x1);
      box[3] = Math.max(box[3], y1);
    }
  }
  return box;
}
