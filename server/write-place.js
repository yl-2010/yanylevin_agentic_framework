/**
 * Where a new text box goes.
 *
 * The PDF page and a full-page image are the paper. A note may sit on them
 * and may run past the edge. It starts at the requested point. If that rect
 * hits text, ink, or any other object, it moves down until it misses.
 * Text counts at the height the label draws, which can be taller than the
 * box that was saved. Saved boxes are not moved.
 */

import { computeBbox } from "./notebooks/store.js";

/** 13pt SF Pro, wider than the font so a line is never one short. */
const FIT_SIZE = 13;
const FIT_CHAR = 9;
const FIT_LINE = 20;
/** Letter points over the 816 by 1056 page render. */
const LETTER_SCALE = 612 / 816;
const PAPER_MIN_W = 400;
const PAPER_MIN_H = 500;

function round(n) {
  return Math.round(Number(n) * 100) / 100;
}

/**
 * Box for `size` pt type in `width` points. At 13pt this is the red-note fit.
 * @param {string} text
 * @param {number} width
 * @param {number} [size]
 */
export function fittedTextBox(text, width, size = FIT_SIZE) {
  const char = (FIT_CHAR * size) / FIT_SIZE;
  const line = (FIT_LINE * size) / FIT_SIZE;
  const parts = String(text ?? "").split("\n");
  let w = Math.max(36, Number(width) || 0);
  let lines = 0;
  for (const part of parts) {
    const words = part.split(/\s+/).filter(Boolean);
    const longest = words.reduce((m, word) => Math.max(m, word.length), 0) * char + 8;
    w = Math.max(w, longest || 0);
    const limit = Math.max(8, w - 4);
    let col = 0;
    let partLines = 1;
    for (const word of words) {
      const wordW = word.length * char;
      const gap = col > 0 ? char * 0.35 : 0;
      if (col > 0 && col + gap + wordW > limit) {
        partLines += 1;
        col = wordW;
      } else col += gap + wordW;
    }
    lines += partLines;
  }
  if (!lines) lines = 1;
  return { w, h: Math.max(line, lines * line) };
}

/**
 * Page pixels to reserve so the saved canvas box is not shorter than the glyphs.
 * `widthPx` is the placer's pixel width.
 * @param {string} text
 * @param {number} widthPx
 */
export function canvasNoteHeight(text, widthPx) {
  const placedW = Math.max(36, Number(widthPx) * LETTER_SCALE);
  const fit = fittedTextBox(text, placedW, FIT_SIZE);
  return Math.ceil(fit.h / LETTER_SCALE - 1e-9);
}

/**
 * @param {any} obj
 * @returns {number[]|null}
 */
function storedBox(obj) {
  const b = obj?.bbox;
  if (Array.isArray(b) && b.length >= 4 && b.every((n) => Number.isFinite(Number(n)))) {
    const box = b.slice(0, 4).map(Number);
    if (box[0] <= box[2] && box[1] <= box[3]) return box;
  }
  return computeBbox(obj);
}

/**
 * @param {any} obj
 */
function isPaper(obj) {
  if (obj?.type !== "pdf" && obj?.type !== "image") return false;
  const b = storedBox(obj);
  if (!b) return false;
  return b[2] - b[0] >= PAPER_MIN_W && b[3] - b[1] >= PAPER_MIN_H;
}

/**
 * Obstacle rect. Text uses the height the label draws, not a short saved box.
 * @param {any} obj
 * @returns {number[]|null}
 */
function drawnBox(obj) {
  const geom = storedBox(obj);
  if (!geom) return null;
  if (obj.type !== "text") return geom;
  const size = Number(obj.size) > 0 ? Number(obj.size) : 18;
  const width = Math.max(1, geom[2] - geom[0]);
  const fit = fittedTextBox(String(obj.text ?? ""), width, size);
  const w = Math.max(width, fit.w);
  // The label draws max(saved height, sizeThatFits + 1). Count that. Don't rewrite the saved box.
  const h = Math.max(geom[3] - geom[1], fit.h + 1);
  return [geom[0], geom[1], geom[0] + w, geom[1] + h];
}

/**
 * @param {any[]} objects
 * @param {string} [exceptId]
 * @returns {number[][]}
 */
export function obstacleBoxes(objects, exceptId) {
  /** @type {number[][]} */
  const out = [];
  for (const obj of objects || []) {
    if (!obj || obj.deleted || obj.anchor) continue;
    if (exceptId && obj.id === exceptId) continue;
    if (isPaper(obj)) continue;
    const box = drawnBox(obj);
    if (box) out.push(box);
  }
  return out;
}

/**
 * Move `box` down until it misses `objects`. x stays. w and h grow to the
 * fitted glyphs when the requested box is shorter than the label.
 * @param {{ id?: string, text?: string, size?: number, x: number, y: number, w: number, h: number }} box
 * @param {any[]} objects
 */
export function placeTextClear(box, objects) {
  const size = Number(box?.size) > 0 ? Number(box.size) : 18;
  const requestedW = Number(box?.w) || 0;
  const requestedH = Number(box?.h) || 0;
  const fit = box?.text != null ? fittedTextBox(String(box.text), requestedW, size) : { w: requestedW, h: requestedH };
  const w = Math.max(requestedW, fit.w || 0);
  const h = Math.max(requestedH, fit.h || 0);
  let x = Number(box?.x);
  let y = Number(box?.y);
  if (!Number.isFinite(x)) x = 0;
  if (!Number.isFinite(y)) y = 0;
  const obstacles = obstacleBoxes(objects, box?.id);
  for (let n = 0; n < obstacles.length + 1; n++) {
    let floor = y;
    for (const b of obstacles) {
      if (x < b[2] && x + w > b[0] && y < b[3] && y + h > b[1] && b[3] > floor) floor = b[3];
    }
    if (floor === y) return { x: round(x), y: round(y), w: round(w), h: round(h) };
    y = floor;
  }
  return { x: round(x), y: round(y), w: round(w), h: round(h) };
}
