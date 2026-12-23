/**
 * Draw Write objects in page points. Strokes match the server PNG renderer.
 */
import { getStroke } from "./freehand.mjs";
import { drawnLines, linkPieces, parseTextLinks } from "./text-links.mjs";

const INK = {
  pen: { thinning: 0.55, smoothing: 0.5, streamline: 0.5 },
  pencil: { thinning: 0.45, smoothing: 0.55, streamline: 0.45 },
  marker: { thinning: 0.1, smoothing: 0.4, streamline: 0.35 },
  monoline: { thinning: 0, smoothing: 0.35, streamline: 0.35 },
  fountainPen: { thinning: 0.65, smoothing: 0.5, streamline: 0.5 },
  watercolor: { thinning: 0.35, smoothing: 0.65, streamline: 0.55 },
  crayon: { thinning: 0.25, smoothing: 0.3, streamline: 0.25 },
};

const FONT =
  '"SF Pro Text", "SF Pro", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';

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

export function paperColor(page) {
  const raw = typeof page?.background === "string" ? page.background.trim() : "";
  return parseColor(raw) ? raw : "#FFFFFF";
}

export function paperIsLight(page) {
  const c = parseColor(paperColor(page)) || { r: 255, g: 255, b: 255 };
  return (c.r * 299 + c.g * 587 + c.b * 114) / 1000 > 160;
}

function cssColor(c) {
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${c.a})`;
}

function clamp(n, lo, hi) {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function drawable(object) {
  if (!object || object.deleted || object.anchor || object.faded || !object.type) return false;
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

function inkColor(object) {
  const parsed = parseColor(object.color) || { r: 28, g: 28, b: 28, a: 1 };
  if (object.ink === "marker" && parsed.a >= 0.999) parsed.a = 0.35;
  return cssColor(parsed);
}

/**
 * Draw objects whose boxes meet this tile. `assets` maps image ids and
 * `pdf:id:page` keys to ImageBitmaps. Missing ones are returned so the
 * caller can fetch them.
 * @param {CanvasRenderingContext2D} ctx already in page points
 * @param {object[]} objects
 * @param {Map<string, ImageBitmap>} assets
 * @param {string} [linkColor] links use the color of their text box without it
 */
export function drawObjects(ctx, objects, assets, linkColor) {
  const missing = [];
  const list = (Array.isArray(objects) ? objects : []).filter(drawable).sort(byZ);
  for (const object of list) {
    ctx.save();
    try {
      if (object.type === "stroke") drawStroke(ctx, object);
      else if (object.type === "text") drawText(ctx, object, linkColor);
      else if (object.type === "shape") drawShape(ctx, object);
      else if (object.type === "image" || object.type === "pdf") {
        const key = object.type === "pdf" ? pdfKey(object) : object.asset;
        const img = key ? assets.get(key) : null;
        if (img) drawBitmap(ctx, object, img);
        else if (key) missing.push(object);
      }
    } finally {
      ctx.restore();
    }
  }
  return missing;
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

function wrapText(line, maxWidth, measure) {
  if (!(maxWidth > 0) || measure(line) <= maxWidth) return [line];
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
    if (cur && measure(next) > maxWidth) {
      push();
      cur = part.trimStart();
    } else cur = next;
  }
  push();
  return out.length ? out : [line];
}

function textFont(object) {
  const size = Math.max(1, Number(object.size) || 16);
  const family = object.font === "SF Pro" || !object.font ? FONT : `"${object.font}", ${FONT}`;
  return { size, css: `${size}px ${family}` };
}

function textAlignOf(object) {
  return object.align === "center" || object.align === "right" ? object.align : "left";
}

function laidLines(object, measure) {
  const { text, links } = parseTextLinks(object.text);
  const { size } = textFont(object);
  const x = Number(object.x) || 0;
  const y = Number(object.y) || 0;
  const w = Number(object.w);
  const align = textAlignOf(object);
  let tx = x;
  if (align === "center" && w > 0) tx = x + w / 2;
  if (align === "right" && w > 0) tx = x + w;
  const lineHeight = size * 1.25;
  const lines = drawnLines(text, (raw) => wrapText(raw, w > 0 ? w : 0, measure));
  return lines.map((line, i) => ({
    ...line,
    links,
    tx,
    y: y + i * lineHeight,
    lineHeight,
    align,
    width: measure(line.text),
  }));
}

function linkSegments(line, measure) {
  const pieces = linkPieces(line.text, line.start, line.links);
  if (!pieces.some((piece) => piece.href)) return [];
  let x = line.tx;
  if (line.align === "center") x = line.tx - line.width / 2;
  if (line.align === "right") x = line.tx - line.width;
  return pieces.map((piece) => {
    const w = measure(piece.text);
    const segment = { ...piece, x, w };
    x += w;
    return segment;
  });
}

function drawText(ctx, object, linkColor) {
  if (!object.text) return;
  const { size, css } = textFont(object);
  const color = parseColor(object.color) || { r: 28, g: 28, b: 28, a: 1 };
  const align = textAlignOf(object);
  ctx.font = css;
  ctx.fillStyle = cssColor(color);
  ctx.textBaseline = "top";
  ctx.textAlign = align;
  const measure = (s) => ctx.measureText(s).width;
  const ink = cssColor(color);
  for (const line of laidLines(object, measure)) {
    const segments = linkSegments(line, measure);
    if (!segments.length) {
      ctx.fillStyle = ink;
      ctx.textAlign = align;
      ctx.fillText(line.text, line.tx, line.y);
      continue;
    }
    ctx.textAlign = "left";
    for (const seg of segments) {
      ctx.fillStyle = seg.href ? linkColor || ink : ink;
      ctx.fillText(seg.text, seg.x, line.y);
      if (!seg.href || !(seg.w > 0)) continue;
      ctx.strokeStyle = linkColor || ink;
      ctx.lineWidth = Math.max(1, size / 14);
      const uy = line.y + size * 0.92;
      ctx.beginPath();
      ctx.moveTo(seg.x, uy);
      ctx.lineTo(seg.x + seg.w, uy);
      ctx.stroke();
    }
  }
  ctx.textAlign = align;
}

/** Key of a placed PDF page in the asset and link maps. */
export function pdfKey(object) {
  return `pdf:${object.asset}:${object.page ?? 0}`;
}

function textLinkIn(object, x, y, ctx) {
  if (!parseTextLinks(object.text).links.length) return null;
  ctx.font = textFont(object).css;
  const measure = (s) => ctx.measureText(s).width;
  for (const line of laidLines(object, measure)) {
    if (y < line.y || y >= line.y + line.lineHeight) continue;
    for (const seg of linkSegments(line, measure)) {
      if (seg.href && seg.w > 0 && x >= seg.x && x <= seg.x + seg.w) return seg.href;
    }
  }
  return null;
}

function pdfLinkIn(object, x, y, doc) {
  if (!doc?.links?.length || !(object.w > 0) || !(object.h > 0)) return null;
  const px = ((x - object.x) * doc.width) / object.w;
  const py = ((y - object.y) * doc.height) / object.h;
  return doc.links.find((l) => px >= l.x && px <= l.x + l.w && py >= l.y && py <= l.y + l.h)?.url || null;
}

/**
 * Address under a page point, from the topmost text box or PDF page. An image
 * or a PDF page hides the links under it. `ctx` is only used to measure the
 * same font the drawer uses. A point on the other words is null.
 * @param {object[] | Iterable<object>} objects
 * @param {number} x page points
 * @param {number} y page points
 * @param {CanvasRenderingContext2D} ctx
 * @param {Map<string, { width: number, height: number, links: object[] }>} [pdfLinks] by `pdfKey`
 */
export function linkAt(objects, x, y, ctx, pdfLinks) {
  if (!ctx) return null;
  const list = [...objects].filter((object) => drawable(object) && object.type !== "stroke").sort(byZ);
  for (let i = list.length - 1; i >= 0; i--) {
    const object = list[i];
    if (object.type === "text") {
      const href = textLinkIn(object, x, y, ctx);
      if (href) return href;
    } else if (object.type === "pdf" || object.type === "image") {
      const box = computeBbox(object);
      if (!box || x < box[0] || x > box[2] || y < box[1] || y > box[3]) continue;
      return object.type === "pdf" ? pdfLinkIn(object, x, y, pdfLinks?.get(pdfKey(object))) : null;
    }
  }
  return null;
}

function drawShape(ctx, object) {
  const width = Number(object.width) > 0 ? Number(object.width) : 1.5;
  const stroke = parseColor(object.stroke) || { r: 28, g: 28, b: 28, a: 1 };
  const fill = object.fill && object.fill !== "none" ? parseColor(object.fill) : null;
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

function drawBitmap(ctx, object, img) {
  const x = Number(object.x) || 0;
  const y = Number(object.y) || 0;
  const w = Number(object.w) || 0;
  const h = Number(object.h) || 0;
  if (!(w > 0) || !(h > 0)) return;
  ctx.drawImage(img, x, y, w, h);
}

export function computeBbox(obj) {
  const half = Number.isFinite(obj.width) ? obj.width / 2 : 0.5;
  const pts = obj.type === "stroke" ? obj.pts : obj.points;
  if (Array.isArray(pts)) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (!Array.isArray(p)) continue;
      const x = Number(p[0]);
      const y = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (minX === Infinity) return null;
    return [minX - half, minY - half, maxX + half, maxY + half];
  }
  const x = Number(obj.x);
  const y = Number(obj.y);
  const w = Number(obj.w);
  const h = Number(obj.h);
  if ([x, y, w, h].every(Number.isFinite)) {
    return [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)];
  }
  return null;
}
