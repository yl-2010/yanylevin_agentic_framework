/**
 * Hit testing and selection summaries.
 * A point hits a stroke when it is within the radius of the ink outline,
 * not when it merely sits inside the bbox. Filters narrow that set.
 * The preview PNG outlines the chosen objects in agent orange.
 */

import {
  NotebookFileError,
  canonicalColor,
  normalizeRect,
  renderRegion,
  strokeOutline,
} from "./render.js";

export { NotebookFileError };

export const DEFAULT_HIT_RADIUS = 6;
export const SELECT_LIMIT = 200;
/** Agent accent, light. The outline is drawn on top of the page fill. */
export const AGENT_ORANGE = "#fd5802";

/**
 * @param {object} query
 * @param {object[]} query.objects
 * @param {[number, number]} [query.at] page point
 * @param {number} [query.radius] hit slop in points, default 6
 * @param {number[] | { x: number, y: number, w: number, h: number }} [query.rect] [x, y, w, h]
 * @param {number[][]} [query.polygon]
 * @param {string | string[]} [query.type]
 * @param {string} [query.by] "ipad", "agent", "me", or a session id
 * @param {string} [query.me] session id used when by is "me"
 * @param {string} [query.sessionId] alias of me
 * @param {string} [query.agentic] batch id
 * @param {string} [query.color]
 * @param {string} [query.createdAfter] ISO time. Compared to updated, then t0.
 * @param {"full" | "touch"} [query.contains] whole object inside, or any overlap. Default touch.
 * @param {number} [query.limit] capped at 200
 * @returns {{ id: string, type: string, by: string, rev: number | null, bbox: number[], color: string | null, text: string | null, summary: string }[]}
 */
export function selectObjects(query) {
  return selectResult(query).matches;
}

/**
 * Same query as selectObjects, plus how many matches were cut off at the limit.
 * Rows are front to back: higher z first, then id.
 */
export function selectResult(query = {}) {
  const objects = Array.isArray(query.objects) ? query.objects : [];
  if (query.polygon && (!Array.isArray(query.polygon) || query.polygon.length < 3)) {
    throw new NotebookFileError("Polygon needs at least 3 points", "polygon");
  }
  if (query.at && (!Array.isArray(query.at) || query.at.length < 2)) {
    throw new NotebookFileError("at needs x and y", "rect");
  }
  const me = query.me || query.sessionId || "";
  const mode = query.contains === "full" ? "full" : "touch";
  const radius = query.radius == null ? DEFAULT_HIT_RADIUS : Number(query.radius);
  const rect = query.rect ? normalizeRect(query.rect) : null;
  /** @type {object[]} */
  const hits = [];
  for (const object of objects) {
    if (!selectable(object)) continue;
    if (!typeOk(object, query.type)) continue;
    if (!byOk(object, query.by, me)) continue;
    if (query.agentic && object.agentic !== query.agentic) continue;
    if (query.color && !colorOk(object, query.color)) continue;
    if (query.createdAfter && !afterOk(object, query.createdAfter)) continue;
    if (!spatialOk(object, query, rect, mode, radius)) continue;
    hits.push(object);
  }
  hits.sort(frontFirst);
  const cap = Math.min(
    SELECT_LIMIT,
    query.limit == null ? SELECT_LIMIT : Math.max(0, Number(query.limit) || 0)
  );
  const matches = hits.slice(0, cap).map(rowOf);
  return { matches, truncated: hits.length > matches.length, total: hits.length };
}

/**
 * selectObjects plus a PNG of the same region with the chosen objects outlined.
 *
 * @param {object} opts select query, plus pageDir, page, scale, maxEdge
 * @returns {Promise<{ matches: object[], truncated: boolean, total: number, png: Buffer, width: number, height: number, scale: number, rect: object }>}
 */
export async function renderSelection(opts = {}) {
  const { matches, truncated, total } = selectResult(opts);
  const ids = new Set(matches.map((row) => row.id));
  const chosen = (opts.objects || []).filter((object) => ids.has(object.id));
  const frame = previewRect(opts, chosen);
  const rendered = await renderRegion({
    pageDir: opts.pageDir || "",
    page: opts.page || null,
    objects: opts.objects || [],
    rect: frame,
    scale: opts.scale ?? 2,
    maxEdge: opts.maxEdge ?? 2048,
    decorate(ctx) {
      ctx.strokeStyle = AGENT_ORANGE;
      ctx.lineWidth = 1.75;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const object of chosen) strokeSelection(ctx, object);
    },
  });
  return { matches, truncated, total, ...rendered };
}

function selectable(object) {
  if (!object || !object.id || object.deleted || object.anchor || object.faded === true) return false;
  return (
    object.type === "stroke" ||
    object.type === "text" ||
    object.type === "shape" ||
    object.type === "image" ||
    object.type === "pdf"
  );
}

function typeOk(object, type) {
  if (type == null || type === "") return true;
  const list = Array.isArray(type) ? type : [type];
  return list.includes(object.type);
}

function byOk(object, by, me) {
  if (!by) return true;
  const author = String(object.by || "");
  if (by === "ipad") return author === "ipad";
  if (by === "agent") return author === "agent" || author.startsWith("agent:");
  if (by === "me") {
    if (!me) return false;
    return author === `agent:${me}` || author === me;
  }
  return author === by || author === `agent:${by}`;
}

function colorOk(object, color) {
  const want = canonicalColor(color);
  if (!want) return false;
  return canonicalColor(colorOf(object)) === want;
}

function afterOk(object, createdAfter) {
  const cut = Date.parse(createdAfter);
  if (!Number.isFinite(cut)) return false;
  const raw = object.updated || object.t0 || object.created;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > cut;
}

function spatialOk(object, query, rect, mode, radius) {
  const hasAt = Array.isArray(query.at);
  const hasRect = Boolean(rect);
  const hasPoly = Array.isArray(query.polygon);
  if (!hasAt && !hasRect && !hasPoly) return true;
  if (hasAt && distToObject(object, Number(query.at[0]), Number(query.at[1])) > radius) return false;
  if (hasRect && !regionHit(object, rect, mode)) return false;
  if (hasPoly && !polygonHit(object, query.polygon, mode)) return false;
  return true;
}

function distToObject(object, x, y) {
  if (object.type === "stroke") {
    const outline = strokeOutline(object);
    if (!outline.length) return Infinity;
    return distToPoly(x, y, outline);
  }
  if (object.type === "shape" && object.kind === "ellipse") {
    return distToEllipse(x, y, object.x, object.y, object.w, object.h);
  }
  if (object.type === "shape" && (object.kind === "line" || object.kind === "arrow" || object.kind === "polyline")) {
    const extra = (Number(object.width) || 0) / 2;
    return Math.max(0, distToPolyline(x, y, object.points || []) - extra);
  }
  if (object.type === "shape" && object.kind === "rect") {
    return distToRect(x, y, object.x, object.y, object.w, object.h);
  }
  const box = rowBBox(object);
  return distToRect(x, y, box[0], box[1], box[2] - box[0], box[3] - box[1]);
}

function regionHit(object, rect, mode) {
  if (object.type === "stroke") {
    const outline = strokeOutline(object);
    if (!outline.length) return false;
    if (mode === "full") return pointsInsideRect(outline, rect);
    return polyHitsRect(outline, rect);
  }
  const box = rowBBox(object);
  if (mode === "full") return bboxInsideRect(box, rect);
  if (object.type === "shape" && isOpenShape(object)) {
    return polylineHitsRect(object.points || [], rect, (Number(object.width) || 0) / 2);
  }
  return bboxHitsRect(box, rect);
}

function polygonHit(object, polygon, mode) {
  if (object.type === "stroke") {
    const outline = strokeOutline(object);
    if (!outline.length) return false;
    if (mode === "full") return pointsInsidePoly(outline, polygon);
    return polysHit(outline, polygon);
  }
  const box = rowBBox(object);
  const corners = bboxCorners(box);
  if (mode === "full") return corners.every((p) => pointInPoly(p[0], p[1], polygon)) && !polyCutsBBox(polygon, box);
  return bboxHitsPoly(box, polygon);
}

function isOpenShape(object) {
  return object.kind === "line" || object.kind === "arrow" || object.kind === "polyline";
}

function previewRect(opts, chosen) {
  if (opts.rect) {
    const rect = normalizeRect(opts.rect);
    return padRect(rect, 8);
  }
  if (Array.isArray(opts.polygon) && opts.polygon.length) {
    return padRect(boundsToRect(boundsOfPoints(opts.polygon)), 8);
  }
  if (chosen.length) return padRect(boundsToRect(boundsOfObjects(chosen)), 24);
  if (Array.isArray(opts.at)) {
    const x = Number(opts.at[0]) || 0;
    const y = Number(opts.at[1]) || 0;
    return { x: x - 80, y: y - 80, w: 160, h: 160 };
  }
  const all = boundsOfObjects(opts.objects || []);
  if (all) return padRect(boundsToRect(all), 16);
  return { x: 0, y: 0, w: 200, h: 200 };
}

function padRect(rect, pad) {
  return { x: rect.x - pad, y: rect.y - pad, w: rect.w + pad * 2, h: rect.h + pad * 2 };
}

function boundsToRect(box) {
  return { x: box[0], y: box[1], w: Math.max(1, box[2] - box[0]), h: Math.max(1, box[3] - box[1]) };
}

function boundsOfObjects(objects) {
  let box = null;
  for (const object of objects) {
    const next = rowBBox(object);
    if (!box) box = next.slice();
    else {
      box[0] = Math.min(box[0], next[0]);
      box[1] = Math.min(box[1], next[1]);
      box[2] = Math.max(box[2], next[2]);
      box[3] = Math.max(box[3], next[3]);
    }
  }
  return box;
}

function strokeSelection(ctx, object) {
  ctx.beginPath();
  if (object.type === "stroke") {
    const outline = strokeOutline(object);
    if (outline.length < 2) return;
    ctx.moveTo(outline[0][0], outline[0][1]);
    for (let i = 1; i < outline.length; i++) ctx.lineTo(outline[i][0], outline[i][1]);
    ctx.closePath();
  } else if (object.type === "shape" && object.kind === "ellipse") {
    const x = Number(object.x) || 0;
    const y = Number(object.y) || 0;
    const w = Number(object.w) || 0;
    const h = Number(object.h) || 0;
    ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w) / 2, Math.abs(h) / 2, 0, 0, Math.PI * 2);
  } else if (object.type === "shape" && isOpenShape(object)) {
    const points = object.points || [];
    if (points.length < 2) return;
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
  } else if (object.type === "shape" && object.kind === "rect") {
    ctx.rect(Number(object.x) || 0, Number(object.y) || 0, Number(object.w) || 0, Number(object.h) || 0);
  } else {
    const box = rowBBox(object);
    ctx.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
  }
  ctx.stroke();
}

function rowOf(object) {
  return {
    id: object.id,
    type: object.type,
    by: object.by || "",
    rev: object.rev ?? null,
    bbox: rowBBox(object),
    color: colorOf(object),
    text: object.type === "text" ? String(object.text ?? "") : null,
    summary: summaryOf(object),
  };
}

function colorOf(object) {
  if (object.type === "shape") return object.stroke || null;
  if (object.type === "stroke" || object.type === "text") return object.color || null;
  return null;
}

function summaryOf(object) {
  if (object.type === "stroke") return `${object.ink || "pen"} stroke`;
  if (object.type === "text") return clipText(object.text, 80);
  if (object.type === "shape") {
    if (object.kind === "rect" || object.kind === "ellipse") {
      return `${object.kind} ${Math.round(object.w)} by ${Math.round(object.h)}`;
    }
    return object.kind || "shape";
  }
  if (object.type === "pdf") return `pdf page ${object.page ?? 0}`;
  if (object.type === "image") return "image";
  return object.type || "object";
}

function clipText(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return s.slice(0, max);
}

function frontFirst(a, b) {
  const z = String(b.z ?? "").localeCompare(String(a.z ?? ""));
  if (z) return z;
  return String(b.id ?? "").localeCompare(String(a.id ?? ""));
}

function rowBBox(object) {
  const stored = object.bbox;
  if (Array.isArray(stored) && stored.length >= 4) {
    const nums = stored.slice(0, 4).map(Number);
    if (nums.every(Number.isFinite)) return nums;
  }
  return computeBBox(object);
}

function computeBBox(object) {
  if (object.type === "stroke") {
    const outline = strokeOutline(object);
    if (outline.length) return boundsOfPoints(outline);
    return boundsOfPoints(object.pts || []);
  }
  if (object.type === "shape" && isOpenShape(object)) return boundsOfPoints(object.points || []);
  if (Number.isFinite(Number(object.x)) && Number.isFinite(Number(object.w))) {
    const x = Number(object.x);
    const y = Number(object.y) || 0;
    const w = Number(object.w) || 0;
    const h = Number(object.h) || 0;
    return [x, y, x + w, y + h];
  }
  return [0, 0, 0, 0];
}

function boundsOfPoints(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (!p || p.length < 2) continue;
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

function bboxCorners(box) {
  return [
    [box[0], box[1]],
    [box[2], box[1]],
    [box[2], box[3]],
    [box[0], box[3]],
  ];
}

function bboxInsideRect(box, rect) {
  return box[0] >= rect.x && box[1] >= rect.y && box[2] <= rect.x + rect.w && box[3] <= rect.y + rect.h;
}

function bboxHitsRect(box, rect) {
  return box[0] <= rect.x + rect.w && box[2] >= rect.x && box[1] <= rect.y + rect.h && box[3] >= rect.y;
}

function pointsInsideRect(points, rect) {
  const x1 = rect.x + rect.w;
  const y1 = rect.y + rect.h;
  return points.every((p) => p[0] >= rect.x && p[0] <= x1 && p[1] >= rect.y && p[1] <= y1);
}

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToPoly(x, y, poly) {
  if (pointInPoly(x, y, poly)) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    best = Math.min(best, distToSegment(x, y, a[0], a[1], b[0], b[1]));
  }
  return best;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToRect(px, py, x, y, w, h) {
  const x1 = x + w;
  const y1 = y + h;
  const dx = px < x ? x - px : px > x1 ? px - x1 : 0;
  const dy = py < y ? y - py : py > y1 ? py - y1 : 0;
  return Math.hypot(dx, dy);
}

function distToEllipse(px, py, x, y, w, h) {
  const rx = w / 2;
  const ry = h / 2;
  if (!(rx > 0) || !(ry > 0)) return Infinity;
  const nx = (px - (x + rx)) / rx;
  const ny = (py - (y + ry)) / ry;
  const d = Math.hypot(nx, ny);
  if (d <= 1) return 0;
  return (d - 1) * Math.min(rx, ry);
}

function distToPolyline(x, y, points) {
  if (!points.length) return Infinity;
  if (points.length === 1) return Math.hypot(x - points[0][0], y - points[0][1]);
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    best = Math.min(
      best,
      distToSegment(x, y, points[i - 1][0], points[i - 1][1], points[i][0], points[i][1])
    );
  }
  return best;
}

function polyHitsRect(poly, rect) {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = rect.x + rect.w;
  const y1 = rect.y + rect.h;
  if (poly.some((p) => p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1)) return true;
  const corners = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
  if (corners.some((c) => pointInPoly(c[0], c[1], poly))) return true;
  const edges = [
    [corners[0], corners[1]],
    [corners[1], corners[2]],
    [corners[2], corners[3]],
    [corners[3], corners[0]],
  ];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    for (const [c, d] of edges) {
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function polylineHitsRect(points, rect, pad) {
  const grown = { x: rect.x - pad, y: rect.y - pad, w: rect.w + pad * 2, h: rect.h + pad * 2 };
  for (let i = 1; i < points.length; i++) {
    if (polyHitsRect([points[i - 1], points[i]], grown)) return true;
  }
  return false;
}

function pointsInsidePoly(points, poly) {
  return points.every((p) => pointInPoly(p[0], p[1], poly));
}

function polysHit(a, b) {
  if (a.some((p) => pointInPoly(p[0], p[1], b))) return true;
  if (b.some((p) => pointInPoly(p[0], p[1], a))) return true;
  for (let i = 0; i < a.length; i++) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j++) {
      if (segmentsIntersect(a0, a1, b[j], b[(j + 1) % b.length])) return true;
    }
  }
  return false;
}

function bboxHitsPoly(box, poly) {
  if (bboxCorners(box).some((p) => pointInPoly(p[0], p[1], poly))) return true;
  if (poly.some((p) => p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3])) return true;
  return polyCutsBBox(poly, box);
}

function polyCutsBBox(poly, box) {
  const corners = bboxCorners(box);
  const edges = [
    [corners[0], corners[1]],
    [corners[1], corners[2]],
    [corners[2], corners[3]],
    [corners[3], corners[0]],
  ];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    for (const [c, d] of edges) {
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (o1 === 0 && onSeg(a, b, c)) return true;
  if (o2 === 0 && onSeg(a, b, d)) return true;
  if (o3 === 0 && onSeg(c, d, a)) return true;
  if (o4 === 0 && onSeg(c, d, b)) return true;
  return (o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0);
}

function orient(a, b, c) {
  return (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1]);
}

function onSeg(a, b, c) {
  return (
    Math.min(a[0], b[0]) <= c[0] &&
    c[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= c[1] &&
    c[1] <= Math.max(a[1], b[1])
  );
}
