/**
 * Read-only Write page. /write/?page=<id>
 * Pan, zoom, and the tiles in view. No pens, selection, or editing.
 */
import { computeBbox, drawObjects, paperColor, paperIsLight } from "./draw.js";

const TILE = 2048;
const API = "/api/home/write";
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const POLL_MS = 4000;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 8;

const stages = {
  loading: document.getElementById("stage-loading"),
  login: document.getElementById("stage-login"),
  denied: document.getElementById("stage-denied"),
  full: document.getElementById("stage-full"),
};
const viewEl = document.getElementById("write-view");
const worldEl = document.getElementById("write-world");
const titleEl = document.getElementById("write-title");
const statusEl = document.getElementById("write-status");
const loginEl = document.getElementById("write-login");

/** @type {object | null} */
let page = null;
let pageId = "";
let pageRev = 0;
/** @type {Map<string, { rev: number, objects: Map<string, object>, stubs: Map<string, object> }>} */
const tiles = new Map();
/** @type {Map<string, object>} */
const objects = new Map();
/** @type {Map<string, HTMLCanvasElement>} */
const canvases = new Map();
/** @type {Map<string, string>} */
const painted = new Map();
/** @type {Map<string, ImageBitmap>} */
const assets = new Map();
/** @type {Set<string>} */
const assetLoads = new Set();
/** @type {Set<string>} */
const tileLoads = new Set();

const view = { x: 0, y: 0, zoom: 1 };
let fitted = false;
let userMoved = false;
let liveTimer = 0;
let pulling = false;
let pullAgain = false;
/** @type {{ close: () => void } | null} */
let events = null;

function show(name) {
  for (const [key, el] of Object.entries(stages)) {
    if (!el || key === "loading") continue;
    el.hidden = key !== name;
  }
  const loading = stages.loading;
  if (name === "loading") {
    if (loading) {
      loading.classList.remove("is-leaving");
      loading.hidden = false;
      loading.setAttribute("aria-busy", "true");
    }
    return;
  }
  if (loading && !loading.hidden && typeof window.ylHideLoader === "function") {
    window.ylHideLoader();
  } else if (loading) {
    loading.hidden = true;
  }
}

function loopbackPort() {
  const host = location.hostname;
  if (host !== "localhost" && host !== "127.0.0.1") return 0;
  const raw = new URLSearchParams(location.search).get("apiPort");
  if (!raw || !/^\d{2,5}$/.test(raw)) return 0;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : 0;
}

function readPageId() {
  const fromQuery = new URLSearchParams(location.search).get("page") || "";
  if (ID_RE.test(fromQuery)) return fromQuery;
  let restore = false;
  try {
    restore = sessionStorage.getItem("yl-write-return") === "1";
  } catch {
    restore = false;
  }
  if (!restore) return "";
  let saved = "";
  try {
    saved = sessionStorage.getItem("yl-write-page") || "";
    sessionStorage.removeItem("yl-write-return");
  } catch {
    saved = "";
  }
  if (!ID_RE.test(saved)) return "";
  const url = new URL(location.href);
  url.searchParams.set("page", saved);
  history.replaceState(null, "", url);
  return saved;
}

function rememberPage() {
  if (!pageId) return;
  try {
    sessionStorage.setItem("yl-write-page", pageId);
    sessionStorage.setItem("yl-write-return", "1");
  } catch {
    /* ignore */
  }
}

function isYan(email) {
  const value = String(email || "").trim().toLowerCase();
  return value === "you@example.com" || value === "you@icloud.com";
}

/**
 * @param {string} path
 * @param {{ accept?: string, timeoutMs?: number }} [opts]
 */
async function api(path, opts = {}) {
  const port = loopbackPort();
  if (port) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Accept: opts.accept || "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs || 30_000),
    });
    return res;
  }
  const mac = window.YanMacApi;
  if (!mac?.macFetch) throw new Error("YanMacApi missing");
  return mac.macFetch(path, {
    timeoutMs: opts.timeoutMs || 30_000,
    headers: { Accept: opts.accept || "application/json" },
  });
}

function setStatus(text) {
  if (!text) {
    statusEl.hidden = true;
    statusEl.textContent = "";
    return;
  }
  statusEl.hidden = false;
  statusEl.textContent = text;
}

function applyPaper() {
  const color = paperColor(page);
  viewEl.style.setProperty("--paper", color);
  viewEl.classList.add("has-paper");
  document.documentElement.dataset.writePaper = paperIsLight(page) ? "light" : "dark";
}

function setTitle(text) {
  const title = String(text || "").trim();
  document.title = title || "Write";
  if (!title) {
    titleEl.hidden = true;
    titleEl.textContent = "";
    viewEl.setAttribute("aria-label", "Notebook page");
    return;
  }
  titleEl.hidden = false;
  titleEl.textContent = title;
  viewEl.setAttribute("aria-label", title);
}

function rebuildObjects() {
  objects.clear();
  for (const tile of tiles.values()) {
    for (const obj of tile.objects.values()) {
      if (!obj?.id || obj.deleted || !obj.type) continue;
      objects.set(obj.id, obj);
    }
  }
}

function ingestTile(key, tile) {
  if (!tile || !Array.isArray(tile.objects)) {
    tiles.delete(key);
    painted.delete(key);
    return;
  }
  const objectsMap = new Map();
  for (const obj of tile.objects) {
    if (!obj?.id || obj.anchor || !obj.type) continue;
    objectsMap.set(obj.id, obj);
  }
  const stubsMap = new Map();
  for (const stub of tile.stubs || []) {
    if (stub?.id) stubsMap.set(stub.id, stub);
  }
  tiles.set(key, { rev: Number(tile.rev) || 0, objects: objectsMap, stubs: stubsMap });
  painted.delete(key);
}

function ensureTile(key) {
  let tile = tiles.get(key);
  if (!tile) {
    tile = { rev: pageRev, objects: new Map(), stubs: new Map() };
    tiles.set(key, tile);
  }
  return tile;
}

function rememberKey(key) {
  if (!Array.isArray(page.tiles)) page.tiles = [];
  if (!page.tiles.includes(key)) page.tiles.push(key);
}

function homeKey(bbox) {
  const cx = (bbox[0] + bbox[2]) / 2;
  const cy = (bbox[1] + bbox[3]) / 2;
  return `${Math.floor(cx / TILE)}_${Math.floor(cy / TILE)}`;
}

function keysForBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length < 4) return [];
  const x0 = Math.floor(bbox[0] / TILE);
  const x1 = Math.floor(bbox[2] / TILE);
  const y0 = Math.floor(bbox[1] / TILE);
  const y1 = Math.floor(bbox[3] / TILE);
  if (x1 - x0 > 8 || y1 - y0 > 8) return [homeKey(bbox)];
  const keys = [];
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) keys.push(`${tx}_${ty}`);
  }
  return keys;
}

function removeObject(id) {
  for (const tile of tiles.values()) {
    tile.objects.delete(id);
    tile.stubs.delete(id);
  }
  objects.delete(id);
}

function applyOp(entry) {
  const op = entry?.op;
  if (!op || typeof op !== "object") return;
  if (op.op === "page") {
    if (typeof op.set?.background === "string") page.background = op.set.background;
    applyPaper();
    painted.clear();
    return;
  }
  if (op.op === "del") {
    removeObject(op.id);
    painted.clear();
    return;
  }
  if (op.op !== "put" || !op.object?.id) return;
  const obj = op.object;
  if (!Array.isArray(obj.bbox) || obj.bbox.length < 4) obj.bbox = computeBbox(obj);
  removeObject(obj.id);
  if (obj.deleted || !obj.bbox) return;
  const home = homeKey(obj.bbox);
  ensureTile(home).objects.set(obj.id, obj);
  rememberKey(home);
  for (const key of keysForBbox(obj.bbox)) {
    if (key === home) continue;
    ensureTile(key).stubs.set(obj.id, { id: obj.id, anchor: home, bbox: obj.bbox });
    rememberKey(key);
  }
  objects.set(obj.id, obj);
  painted.clear();
}

function viewRect() {
  const w = viewEl.clientWidth || window.innerWidth;
  const h = viewEl.clientHeight || window.innerHeight;
  const pad = 64 / Math.max(view.zoom, 0.05);
  return {
    x0: view.x - pad,
    y0: view.y - pad,
    x1: view.x + w / view.zoom + pad,
    y1: view.y + h / view.zoom + pad,
  };
}

function keysInView() {
  const rect = viewRect();
  const known = new Set(Array.isArray(page?.tiles) ? page.tiles : []);
  for (const key of tiles.keys()) known.add(key);
  const tx0 = Math.floor(rect.x0 / TILE);
  const tx1 = Math.floor(rect.x1 / TILE);
  const ty0 = Math.floor(rect.y0 / TILE);
  const ty1 = Math.floor(rect.y1 / TILE);
  const keys = [];
  for (let ty = ty0; ty <= ty1 && keys.length < 64; ty++) {
    for (let tx = tx0; tx <= tx1 && keys.length < 64; tx++) {
      const key = `${tx}_${ty}`;
      if (known.has(key)) keys.push(key);
    }
  }
  return keys;
}

async function fetchTiles(keys) {
  const want = [...new Set(keys)].filter((key) => !tiles.has(key) && !tileLoads.has(key));
  if (!want.length || !pageId) return;
  for (const key of want) tileLoads.add(key);
  try {
    const res = await api(`${API}/pages/${encodeURIComponent(pageId)}/tiles?keys=${want.join(",")}`);
    if (!res.ok) return;
    const data = await res.json();
    for (const [key, tile] of Object.entries(data.tiles || {})) ingestTile(key, tile);
    rebuildObjects();
    requestPaint();
  } finally {
    for (const key of want) tileLoads.delete(key);
  }
}

async function ensureVisible() {
  await fetchTiles(keysInView());
  const anchors = [];
  for (const key of keysInView()) {
    const tile = tiles.get(key);
    if (!tile) continue;
    for (const stub of tile.stubs.values()) {
      if (stub.anchor && !tiles.has(stub.anchor)) anchors.push(stub.anchor);
    }
  }
  if (anchors.length) await fetchTiles(anchors);
}

function objectsOnTile(tx, ty) {
  const x0 = tx * TILE;
  const y0 = ty * TILE;
  const x1 = x0 + TILE;
  const y1 = y0 + TILE;
  const list = [];
  for (const obj of objects.values()) {
    const b = obj.bbox;
    if (!b || b.length < 4) continue;
    if (b[0] < x1 && b[2] > x0 && b[1] < y1 && b[3] > y0) list.push(obj);
  }
  return list;
}

function drawTile(key) {
  const parts = key.split("_");
  const tx = Number(parts[0]);
  const ty = Number(parts[1]);
  if (!Number.isInteger(tx) || !Number.isInteger(ty)) return;
  const vw = viewEl.clientWidth || window.innerWidth;
  const vh = viewEl.clientHeight || window.innerHeight;
  const x0 = Math.max(tx * TILE, view.x);
  const y0 = Math.max(ty * TILE, view.y);
  const x1 = Math.min(tx * TILE + TILE, view.x + vw / view.zoom);
  const y1 = Math.min(ty * TILE + TILE, view.y + vh / view.zoom);
  const pw = x1 - x0;
  const ph = y1 - y0;
  let canvas = canvases.get(key);
  if (!(pw > 0.5) || !(ph > 0.5)) {
    if (canvas) {
      canvas.remove();
      canvases.delete(key);
    }
    return;
  }
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.className = "write-tile";
    worldEl.appendChild(canvas);
    canvases.set(key, canvas);
  }
  const dpr = window.devicePixelRatio || 1;
  const pxW = Math.max(1, Math.min(4096, Math.ceil(pw * view.zoom * dpr)));
  const pxH = Math.max(1, Math.min(4096, Math.ceil(ph * view.zoom * dpr)));
  canvas.style.left = `${x0}px`;
  canvas.style.top = `${y0}px`;
  canvas.style.width = `${pw}px`;
  canvas.style.height = `${ph}px`;
  canvas.width = pxW;
  canvas.height = pxH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scaleX = pxW / pw;
  const scaleY = pxH / ph;
  ctx.setTransform(scaleX, 0, 0, scaleY, -x0 * scaleX, -y0 * scaleY);
  ctx.fillStyle = paperColor(page);
  ctx.fillRect(x0, y0, pw, ph);
  const missing = drawObjects(ctx, objectsOnTile(tx, ty), assets);
  for (const obj of missing) loadAsset(obj);
}

const SVG_NS = "http://www.w3.org/2000/svg";

function ensureBloomMask() {
  if (document.getElementById("write-bloom-mask")) return;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.id = "write-bloom-mask";
  svg.setAttribute("aria-hidden", "true");
  svg.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:-2";
  const mask = document.createElementNS(SVG_NS, "mask");
  mask.id = "write-bloom";
  mask.setAttribute("maskUnits", "userSpaceOnUse");
  mask.setAttribute("maskContentUnits", "userSpaceOnUse");
  const base = document.createElementNS(SVG_NS, "rect");
  base.id = "write-bloom-base";
  base.setAttribute("fill", "white");
  const holes = document.createElementNS(SVG_NS, "g");
  holes.id = "write-bloom-holes";
  mask.append(base, holes);
  const defs = document.createElementNS(SVG_NS, "defs");
  defs.append(mask);
  svg.append(defs);
  document.body.append(svg);
  viewEl.style.webkitMask = "url(#write-bloom)";
  viewEl.style.mask = "url(#write-bloom)";
}

function cornerOnPage(el) {
  if (!el || el.hidden || el.closest("[hidden]")) return null;
  const cs = getComputedStyle(el);
  if (cs.display === "none" || cs.visibility === "hidden") return null;
  const rect = el.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return null;
  return { rect, radius: Number.parseFloat(cs.borderTopLeftRadius) || 0 };
}

let bloomQueued = false;
function scheduleBloom() {
  if (bloomQueued) return;
  bloomQueued = true;
  requestAnimationFrame(() => {
    bloomQueued = false;
    bloomHoles();
  });
}

function bloomHoles() {
  if (!viewEl) return;
  ensureBloomMask();
  const base = document.getElementById("write-bloom-base");
  const holes = document.getElementById("write-bloom-holes");
  const width = window.innerWidth;
  const height = window.innerHeight;
  const svg = document.getElementById("write-bloom-mask");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  base.setAttribute("x", "0");
  base.setAttribute("y", "0");
  base.setAttribute("width", String(width));
  base.setAttribute("height", String(height));
  const next = document.createDocumentFragment();
  for (const el of document.querySelectorAll(".corner")) {
    const hit = cornerOnPage(el);
    if (!hit) continue;
    const { rect, radius } = hit;
    const shape = document.createElementNS(SVG_NS, "rect");
    shape.setAttribute("x", String(rect.x));
    shape.setAttribute("y", String(rect.y));
    shape.setAttribute("width", String(rect.width));
    shape.setAttribute("height", String(rect.height));
    shape.setAttribute("rx", String(Math.min(radius, rect.width / 2, rect.height / 2)));
    shape.setAttribute("fill", "black");
    next.append(shape);
  }
  holes.replaceChildren(next);
}

function layout() {
  worldEl.style.transform = `translate(${-view.x * view.zoom}px, ${-view.y * view.zoom}px) scale(${view.zoom})`;
  bloomHoles();
  const visible = new Set(keysInView());
  for (const [key, canvas] of canvases) {
    if (visible.has(key)) continue;
    canvas.remove();
    canvases.delete(key);
    painted.delete(key);
  }
  for (const key of visible) {
    if (tiles.has(key)) drawTile(key);
  }
}

let paintQueued = false;
function requestPaint() {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    layout();
    ensureVisible().catch(() => {});
  });
}

function contentBox() {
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
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const obj of objects.values()) {
    const b = obj.bbox;
    if (!b) continue;
    minX = Math.min(minX, b[0]);
    minY = Math.min(minY, b[1]);
    maxX = Math.max(maxX, b[2]);
    maxY = Math.max(maxY, b[3]);
  }
  if (minX === Infinity) return { x: 0, y: 0, w: 612, h: 792 };
  return { x: minX, y: minY, w: Math.max(32, maxX - minX), h: Math.max(32, maxY - minY) };
}

function fit() {
  const box = contentBox();
  const vw = viewEl.clientWidth || window.innerWidth;
  const vh = viewEl.clientHeight || window.innerHeight;
  const pad = Math.min(vw, vh) * 0.08 + 28;
  const availW = Math.max(32, vw - pad * 2);
  const availH = Math.max(32, vh - pad * 2);
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(availW / box.w, availH / box.h, 4)));
  view.zoom = zoom;
  view.x = box.x + box.w / 2 - vw / (2 * zoom);
  view.y = box.y + box.h / 2 - vh / (2 * zoom);
  fitted = true;
}

function zoomAt(sx, sy, factor) {
  const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom * factor));
  const pageX = view.x + sx / view.zoom;
  const pageY = view.y + sy / view.zoom;
  view.zoom = next;
  view.x = pageX - sx / next;
  view.y = pageY - sy / next;
  userMoved = true;
  requestPaint();
}

function panBy(dx, dy) {
  view.x -= dx / view.zoom;
  view.y -= dy / view.zoom;
  userMoved = true;
  requestPaint();
}

function bindPointer() {
  /** @type {Map<number, { x: number, y: number }>} */
  const pointers = new Map();

  viewEl.addEventListener("pointerdown", (event) => {
    if (event.button != null && event.button !== 0) return;
    viewEl.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    viewEl.classList.add("is-panning");
  });

  viewEl.addEventListener("pointermove", (event) => {
    const prev = pointers.get(event.pointerId);
    if (!prev) return;
    const next = { x: event.clientX, y: event.clientY };
    if (pointers.size === 1) {
      panBy(next.x - prev.x, next.y - prev.y);
    } else if (pointers.size >= 2) {
      const ids = [...pointers.keys()];
      const a0 = pointers.get(ids[0]);
      const b0 = pointers.get(ids[1]);
      pointers.set(event.pointerId, next);
      const a1 = pointers.get(ids[0]);
      const b1 = pointers.get(ids[1]);
      if (a0 && b0 && a1 && b1) pinch(a0, b0, a1, b1);
      return;
    }
    pointers.set(event.pointerId, next);
  });

  const end = (event) => {
    pointers.delete(event.pointerId);
    if (!pointers.size) viewEl.classList.remove("is-panning");
  };
  viewEl.addEventListener("pointerup", end);
  viewEl.addEventListener("pointercancel", end);

  viewEl.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const pinch = event.ctrlKey || event.metaKey;
      const mouse =
        event.deltaMode !== 0 || (event.deltaX === 0 && Math.abs(event.deltaY) >= 50);
      if (!event.shiftKey && (pinch || mouse)) {
        const factor = Math.exp(-event.deltaY * (pinch ? 0.01 : 0.0016));
        zoomAt(event.clientX, event.clientY, factor);
      } else {
        panBy(-event.deltaX, -event.deltaY);
      }
    },
    { passive: false }
  );

  window.addEventListener(
    "gesturestart",
    (event) => {
      event.preventDefault();
    },
    { passive: false }
  );
  window.addEventListener(
    "gesturechange",
    (event) => {
      event.preventDefault();
    },
    { passive: false }
  );
}

function pinch(a0, b0, a1, b1) {
  const dist0 = Math.hypot(b0.x - a0.x, b0.y - a0.y);
  const dist1 = Math.hypot(b1.x - a1.x, b1.y - a1.y);
  if (dist0 < 1 || dist1 < 1) return;
  const mid0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
  const mid1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
  const pageX = view.x + mid0.x / view.zoom;
  const pageY = view.y + mid0.y / view.zoom;
  const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom * (dist1 / dist0)));
  view.zoom = next;
  view.x = pageX - mid1.x / next;
  view.y = pageY - mid1.y / next;
  userMoved = true;
  requestPaint();
}

let lastW = 0;
let lastH = 0;
function onResize() {
  const w = viewEl.clientWidth || window.innerWidth;
  const h = viewEl.clientHeight || window.innerHeight;
  if (!fitted) {
    fit();
  } else if (lastW && lastH) {
    const cx = view.x + lastW / (2 * view.zoom);
    const cy = view.y + lastH / (2 * view.zoom);
    view.x = cx - w / (2 * view.zoom);
    view.y = cy - h / (2 * view.zoom);
  }
  lastW = w;
  lastH = h;
  requestPaint();
}

function loadAsset(object) {
  const key = object.type === "pdf" ? `pdf:${object.asset}:${object.page ?? 0}` : String(object.asset || "");
  if (!key || assets.has(key) || assetLoads.has(key)) return;
  assetLoads.add(key);
  const run = object.type === "pdf" ? loadPdf(object) : loadImage(object);
  run
    .then((bitmap) => {
      if (bitmap) {
        assets.set(key, bitmap);
        painted.clear();
        requestPaint();
      }
    })
    .catch(() => {})
    .finally(() => {
      assetLoads.delete(key);
    });
}

async function loadImage(object) {
  const res = await api(`${API}/pages/${encodeURIComponent(pageId)}/assets/${encodeURIComponent(object.asset)}`, {
    accept: "*/*",
  });
  if (!res.ok) return null;
  const blob = await res.blob();
  return createImageBitmap(blob);
}

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc =
        "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
      return lib;
    });
  }
  return pdfjsPromise;
}

async function loadPdf(object) {
  const pageIndex = Number(object.page) || 0;
  const raster = await api(
    `${API}/pages/${encodeURIComponent(pageId)}/rasters/${encodeURIComponent(object.asset)}/${pageIndex}`,
    { accept: "image/png" }
  );
  if (raster.ok) return createImageBitmap(await raster.blob());
  const file = await api(
    `${API}/pages/${encodeURIComponent(pageId)}/assets/${encodeURIComponent(object.asset)}`,
    { accept: "application/pdf,*/*", timeoutMs: 60_000 }
  );
  if (!file.ok) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const lib = await loadPdfjs();
  const doc = await lib.getDocument({ data: bytes }).promise;
  const pdfPage = await doc.getPage(pageIndex + 1);
  const base = pdfPage.getViewport({ scale: 1 });
  const w = Number(object.w) || base.width;
  const scale = Math.min(3, Math.max(0.5, (w / base.width) * (window.devicePixelRatio || 1)));
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const task = pdfPage.render({ canvasContext: canvas.getContext("2d"), viewport });
  await task.promise;
  const bitmap = await createImageBitmap(canvas);
  doc.destroy?.();
  return bitmap;
}

async function pullOps() {
  if (!pageId) return;
  if (pulling) {
    pullAgain = true;
    return;
  }
  pulling = true;
  try {
    const res = await api(`${API}/pages/${encodeURIComponent(pageId)}/ops?since=${pageRev}`);
    if (!res.ok) return;
    const body = await res.json();
    if (body.reload) {
      pageRev = Number(body.rev) || pageRev;
      if (typeof body.background === "string") page.background = body.background;
      const next = body.tiles && typeof body.tiles === "object" ? body.tiles : {};
      page.tiles = Object.keys(next);
      for (const [key, rev] of Object.entries(next)) {
        const have = tiles.get(key);
        if (!have || have.rev !== rev) {
          tiles.delete(key);
          painted.delete(key);
        }
      }
      for (const key of [...tiles.keys()]) {
        if (!(key in next)) {
          tiles.delete(key);
          painted.delete(key);
        }
      }
      rebuildObjects();
      applyPaper();
      await ensureVisible();
      requestPaint();
      return;
    }
    let changed = false;
    for (const entry of body.ops || []) {
      if (!(entry.rev > pageRev)) continue;
      applyOp(entry);
      pageRev = entry.rev;
      changed = true;
    }
    if (typeof body.rev === "number" && body.rev > pageRev) pageRev = body.rev;
    if (changed) requestPaint();
  } catch (err) {
    console.warn("[write ops]", err);
  } finally {
    pulling = false;
    if (pullAgain) {
      pullAgain = false;
      pullOps();
    }
  }
}

function bindLive() {
  if (!loopbackPort()) {
    const mac = window.YanMacApi;
    if (mac?.subscribeEvents) {
      events = mac.subscribeEvents("/api/home/events", {
        onEvent: (name, data) => {
          if (name !== "write") return;
          let payload = null;
          try {
            payload = JSON.parse(data || "{}");
          } catch {
            payload = null;
          }
          if (!payload || payload.pageId !== pageId) return;
          if (Number(payload.rev) > pageRev) pullOps();
        },
        onChange: (payload) => {
          if (payload?.source === "reconnect") pullOps();
        },
        onError: (err) => console.warn("[write sse]", err),
      });
    }
  }
  window.clearInterval(liveTimer);
  liveTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden") return;
    pullOps();
  }, POLL_MS);
}

async function openPage() {
  if (!pageId) {
    show("full");
    setStatus("Missing page");
    reveal();
    return;
  }
  const res = await api(`${API}/pages/${encodeURIComponent(pageId)}?manifest=1`);
  if (res.status === 401) {
    show("login");
    return;
  }
  if (res.status === 403) {
    show("denied");
    return;
  }
  if (res.status === 404) {
    show("full");
    setStatus("Missing page");
    reveal();
    return;
  }
  if (!res.ok) throw new Error(`page ${res.status}`);
  const data = await res.json();
  page = data.page;
  if (!page) throw new Error("page missing");
  if (!Array.isArray(page.tiles)) page.tiles = [];
  pageRev = Number(page.rev) || 0;
  tiles.clear();
  if (data.tiles && typeof data.tiles === "object") {
    for (const [key, tile] of Object.entries(data.tiles)) ingestTile(key, tile);
    rebuildObjects();
  }
  setTitle(page.title);
  applyPaper();
  setStatus("");
  show("full");
  await new Promise((resolve) => requestAnimationFrame(resolve));
  lastW = viewEl.clientWidth;
  lastH = viewEl.clientHeight;
  await ensureVisible();
  if (!userMoved) fit();
  layout();
  reveal();
  bindLive();
  pullOps();
}

function reveal() {
  const loading = stages.loading;
  if (loading) {
    loading.classList.remove("is-leaving");
    loading.hidden = true;
    loading.setAttribute("aria-busy", "false");
  }
  document.documentElement.dataset.writeReady = "1";
}

async function boot() {
  pageId = readPageId();
  const next = pageId ? `/write/?page=${encodeURIComponent(pageId)}` : "/write/";
  if (loginEl) {
    loginEl.href = `/api/auth/google?next=${encodeURIComponent(next)}`;
    loginEl.addEventListener("click", rememberPage);
  }
  show("loading");
  bindPointer();
  window.addEventListener("resize", onResize);
  window.addEventListener("pointermove", scheduleBloom, { passive: true });
  new MutationObserver((records) => {
    const own = records.every((record) => {
      const node = record.target;
      return node.id === "write-bloom-mask" || node.closest?.("#write-bloom-mask");
    });
    if (!own) scheduleBloom();
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "class"],
  });

  if (loopbackPort()) {
    try {
      await openPage();
    } catch (err) {
      console.error("[write]", err);
      show("full");
      setStatus("Couldn't open this page");
      reveal();
    }
    return;
  }

  try {
    const res = await fetch("/api/auth/session", {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    const session = await res.json().catch(() => ({}));
    if (!res.ok || !session?.authenticated) {
      show("login");
      return;
    }
    if (session.access !== "full" || !isYan(session.email)) {
      show("denied");
      return;
    }
    await openPage();
  } catch (err) {
    console.error("[write]", err);
    show("login");
  }
}

window.addEventListener("pagehide", () => {
  window.clearInterval(liveTimer);
  try {
    events?.close();
  } catch {
    /* ignore */
  }
});

boot();
