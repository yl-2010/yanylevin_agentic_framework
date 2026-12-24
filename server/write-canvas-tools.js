/**
 * Write canvas tools. Loaded only for a session whose origin is "write".
 * Each call is one HTTP request to the API, which is the only writer.
 * Words go on the page as text. Strokes are for drawings.
 * Changing someone else's ink is select, then dry run, then expectRev.
 * A refused large edit is reviewed here and re-sent with confirm "large".
 * Nothing in that path asks Yan.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shownText } from "../write/text-links.mjs";
import { ulid } from "./notebooks/paths.js";
import { writeLoopbackToken } from "./write-loopback.js";
import { obstacleBoxes, occupiedRegions, textBlock } from "./write-place.js";

const INKS = ["pen", "pencil", "marker", "monoline", "fountainPen", "watercolor", "crayon"];

function apiBase(opts) {
  return String(
    opts.baseUrl || process.env.WRITE_API_URL || `http://127.0.0.1:${process.env.PORT || 3004}`
  ).replace(/\/+$/, "");
}

function round(n) {
  return Math.round(Number(n) * 100) / 100;
}

function pageIdOf(input, session) {
  const id = String(input?.pageId || session?.writePage || "").trim();
  return id;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function objectsFromPage(snap) {
  const out = [];
  for (const tile of Object.values(snap?.tiles || {})) {
    for (const obj of tile?.objects || []) {
      if (obj && !obj.deleted && !obj.anchor && obj.faded !== true) out.push(obj);
    }
  }
  return out;
}

function summarize(body) {
  if (!body || typeof body !== "object") return body;
  const copy = { ...body };
  delete copy.png;
  delete copy.pngBefore;
  delete copy.pngAfter;
  return copy;
}

async function spill(session, body, lead) {
  const images = [body?.png, body?.pngBefore, body?.pngAfter].filter(Boolean);
  const rest = summarize(body);
  if (lead) rest.message = lead;
  let imagePaths = [];
  const dir = session?.uploadDirRel;
  if (dir && images.length) {
    await mkdir(dir, { recursive: true });
    for (const data of images) {
      session._writeViews = (session._writeViews || 0) + 1;
      const abs = join(dir, `view-${session._writeViews}.png`);
      await writeFile(abs, Buffer.from(data, "base64"));
      imagePaths.push(abs);
    }
    rest.imagePaths = imagePaths;
  }
  const text = JSON.stringify(rest);
  if (!images.length) return text;
  return {
    content: [
      { type: "text", text },
      ...images.map((data) => ({ type: "image", data, mimeType: "image/png" })),
    ],
  };
}

function toolError(res) {
  return JSON.stringify(res?.body || { ok: false, error: `HTTP ${res?.status || 0}` });
}

function shiftGeometry(obj, dx, dy) {
  if (!dx && !dy) return;
  if (Array.isArray(obj.pts)) {
    obj.pts = obj.pts.map((p) => [round(p[0] + dx), round(p[1] + dy), p[2]]);
  }
  if (Array.isArray(obj.points)) {
    obj.points = obj.points.map((p) => [round(p[0] + dx), round(p[1] + dy), ...p.slice(2)]);
  }
  if (Number.isFinite(obj.x)) obj.x = round(obj.x + dx);
  if (Number.isFinite(obj.y)) obj.y = round(obj.y + dy);
  if (Array.isArray(obj.bbox)) {
    obj.bbox = [
      round(obj.bbox[0] + dx),
      round(obj.bbox[1] + dy),
      round(obj.bbox[2] + dx),
      round(obj.bbox[3] + dy),
    ];
  }
}

function scaleGeometry(obj, sx, sy) {
  if (sx === 1 && sy === 1) return;
  const box = obj.bbox || [obj.x || 0, obj.y || 0, (obj.x || 0) + (obj.w || 0), (obj.y || 0) + (obj.h || 0)];
  const ox = box[0];
  const oy = box[1];
  const mapX = (x) => round(ox + (x - ox) * sx);
  const mapY = (y) => round(oy + (y - oy) * sy);
  if (Array.isArray(obj.pts)) obj.pts = obj.pts.map((p) => [mapX(p[0]), mapY(p[1]), p[2]]);
  if (Array.isArray(obj.points)) obj.points = obj.points.map((p) => [mapX(p[0]), mapY(p[1]), ...p.slice(2)]);
  if (Number.isFinite(obj.x)) obj.x = mapX(obj.x);
  if (Number.isFinite(obj.y)) obj.y = mapY(obj.y);
  if (Number.isFinite(obj.w)) obj.w = round(obj.w * sx);
  if (Number.isFinite(obj.h)) obj.h = round(obj.h * sy);
  if (Array.isArray(obj.bbox)) {
    obj.bbox = [mapX(box[0]), mapY(box[1]), mapX(box[2]), mapY(box[3])];
  }
}

function patchObject(obj, input) {
  const next = structuredClone(obj);
  delete next.rev;
  delete next.by;
  delete next.updated;
  const dx = num(input.dx) || 0;
  const dy = num(input.dy) || 0;
  if (input.x != null && Number.isFinite(next.x)) {
    shiftGeometry(next, Number(input.x) - next.x, 0);
  } else if (input.x != null && Array.isArray(next.bbox)) {
    shiftGeometry(next, Number(input.x) - next.bbox[0], 0);
  }
  if (input.y != null && Number.isFinite(next.y)) {
    shiftGeometry(next, 0, Number(input.y) - next.y);
  } else if (input.y != null && Array.isArray(next.bbox)) {
    shiftGeometry(next, 0, Number(input.y) - next.bbox[1]);
  }
  shiftGeometry(next, dx, dy);
  const boxW = next.bbox ? next.bbox[2] - next.bbox[0] : next.w;
  const boxH = next.bbox ? next.bbox[3] - next.bbox[1] : next.h;
  const sx = input.w != null && boxW ? Number(input.w) / boxW : 1;
  const sy = input.h != null && boxH ? Number(input.h) / boxH : 1;
  if (input.w != null || input.h != null) scaleGeometry(next, sx || 1, sy || 1);
  if (input.color != null) next.color = input.color;
  if (input.stroke != null) next.stroke = input.stroke;
  if (input.fill != null) next.fill = input.fill;
  if (input.width != null) next.width = input.width;
  if (input.ink != null) next.ink = input.ink;
  if (input.text != null) next.text = String(input.text);
  if (input.size != null) next.size = input.size;
  if (input.font != null) next.font = input.font;
  if (input.align != null) next.align = input.align;
  if (input.unlock === true) next.locked = false;
  return next;
}

function expectRevFor(input, id, fallback) {
  const map = input?.expectRev;
  if (map && typeof map === "object" && !Array.isArray(map) && map[id] != null) return map[id];
  if (map === true || input?.useRev === true) return fallback;
  return undefined;
}

function moved(before, after) {
  return JSON.stringify({
    x: before.x,
    y: before.y,
    w: before.w,
    h: before.h,
    pts: before.pts,
    points: before.points,
  }) !== JSON.stringify({
    x: after.x,
    y: after.y,
    w: after.w,
    h: after.h,
    pts: after.pts,
    points: after.points,
  });
}

function textHeight(text, width, size) {
  const chars = Math.max(1, Math.floor(width / (size * 0.5)));
  const lines = shownText(text)
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil(line.length / chars) || 1), 0);
  return round(Math.max(size * 1.4, lines * size * 1.35));
}

function strokeObject(raw) {
  const pts = (raw.pts || raw.points || []).map((p) => {
    if (p.length >= 3) return [round(p[0]), round(p[1]), p[2]];
    return [round(p[0]), round(p[1]), 0.5];
  });
  return {
    id: raw.id || ulid(),
    type: "stroke",
    ink: raw.ink || "pen",
    color: raw.color || "#1C1C1C",
    width: raw.width ?? 2,
    seed: raw.seed ?? Math.floor(Math.random() * 0x7fffffff),
    pts,
  };
}

function findSpace(objects, near, w, h, pad = 16) {
  const boxes = obstacleBoxes(objects);
  const hit = (x, y) =>
    boxes.some((b) => x < b[2] + pad && x + w + pad > b[0] && y < b[3] + pad && y + h + pad > b[1]);
  const x0 = near?.[0] ?? 0;
  const y0 = near?.[1] ?? 0;
  if (!hit(x0, y0)) return { x: round(x0), y: round(y0), w, h };
  const step = Math.max(24, Math.min(w, h));
  for (let ring = 1; ring <= 30; ring++) {
    for (let i = -ring; i <= ring; i++) {
      const spots = [
        [x0 + i * step, y0 + ring * step],
        [x0 + i * step, y0 - ring * step],
        [x0 + ring * step, y0 + i * step],
        [x0 - ring * step, y0 + i * step],
      ];
      for (const [x, y] of spots) {
        if (!hit(x, y)) return { x: round(x), y: round(y), w, h };
      }
    }
  }
  return { x: round(x0), y: round(y0 + h + pad), w, h };
}

function bboxOf(obj) {
  if (Array.isArray(obj?.bbox)) return obj.bbox;
  if ([obj?.x, obj?.y, obj?.w, obj?.h].every(Number.isFinite)) {
    return [obj.x, obj.y, obj.x + obj.w, obj.y + obj.h];
  }
  return null;
}

/**
 * @param {string} sid session id
 * @param {object} session
 * @param {{ baseUrl?: string, token?: string, fetch?: typeof fetch }} [opts]
 */
export function writeCanvasTools(sid, session, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const base = apiBase(opts);
  const by = `agent:${sid}`;

  async function token() {
    return opts.token || (await writeLoopbackToken());
  }

  async function request(method, path, { json, query } = {}) {
    const url = new URL(`${base}/api/home/write${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    const headers = {
      Authorization: `Bearer ${await token()}`,
      "X-Write-By": by,
    };
    /** @type {RequestInit} */
    const init = { method, headers };
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    }
    const res = await fetchImpl(url, init);
    const type = res.headers.get("content-type") || "";
    if (type.includes("image/png") || type.includes("application/pdf") || type.includes("image/")) {
      const buf = Buffer.from(await res.arrayBuffer());
      return { ok: res.ok, status: res.status, png: buf.toString("base64"), bytes: buf };
    }
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: text };
    }
    return { ok: res.ok, status: res.status, body };
  }

  async function done(res, lead) {
    if (!res.ok && res.body?.error === "large") {
      return spill(session, res.body, res.body.message || lead);
    }
    if (!res.ok) return toolError(res);
    return spill(session, res.body, lead);
  }

  async function loadPage(pageId) {
    const res = await request("GET", `/pages/${pageId}`);
    if (!res.ok) return res;
    return { ok: true, snap: res.body, objects: objectsFromPage(res.body) };
  }

  function needPage(input) {
    const pageId = pageIdOf(input, session);
    if (!pageId) return { error: "pageId required" };
    return { pageId };
  }

  return {
    write_list_notebooks: {
      description:
        "Tree of notebooks, sections, and pages for this Write account. A notebook with hidden true is not in the iPad's notebook picker.",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return done(await request("GET", "/notebooks", { query: { hidden: 1 } }));
      },
    },
    write_page_info: {
      description: "Bounds, tiles, object counts, agentic batches, and placed assets for a page.",
      inputSchema: {
        type: "object",
        properties: { pageId: { type: "string" } },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const loaded = await loadPage(page.pageId);
        if (!loaded.ok) return toolError(loaded);
        const counts = {};
        for (const obj of loaded.objects) counts[obj.type] = (counts[obj.type] || 0) + 1;
        const manifest = loaded.snap.page;
        const liveIds = new Set(loaded.objects.map((obj) => obj.id));
        const agentic = (manifest.agentic || [])
          .map((batch) => ({
            ...batch,
            strokes: (batch.strokes || []).filter((id) => liveIds.has(id)),
          }))
          .filter((batch) => batch.strokes.length);
        return JSON.stringify({
          id: manifest.id,
          title: manifest.title,
          rev: manifest.rev,
          bounds: manifest.bounds,
          background: manifest.background,
          home: manifest.home,
          tiles: manifest.tiles,
          counts,
          agentic,
          assets: manifest.assets || {},
        });
      },
    },
    write_view: {
      description:
        "PNG of a rect plus a compact object list (id, type, bbox, color, text). This is how you look at the page. Open imagePaths with Read if the image is not inline.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          rect: { type: "array", items: { type: "number" }, description: "[x, y, w, h]" },
          scale: { type: "number" },
        },
        required: ["rect"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const [x, y, w, h] = input.rect || [];
        const png = await request("GET", `/pages/${page.pageId}/render`, {
          query: { x, y, w, h, scale: input.scale ?? 1 },
        });
        if (!png.ok) return toolError(png);
        const listed = await request("POST", `/pages/${page.pageId}/select`, {
          json: { rect: input.rect, contains: "touch" },
        });
        if (!listed.ok) return toolError(listed);
        return spill(session, {
          ...listed.body,
          rect: input.rect,
          scale: input.scale ?? 1,
          png: png.png,
        });
      },
    },
    write_read_objects: {
      description: "Full JSON for object ids or everything touching a rect, stroke points included.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          ids: { type: "array", items: { type: "string" } },
          rect: { type: "array", items: { type: "number" }, description: "[x, y, w, h]" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const loaded = await loadPage(page.pageId);
        if (!loaded.ok) return toolError(loaded);
        let objects = loaded.objects;
        if (Array.isArray(input.ids) && input.ids.length) {
          const want = new Set(input.ids);
          objects = objects.filter((obj) => want.has(obj.id));
        } else if (Array.isArray(input.rect) && input.rect.length === 4) {
          const [x, y, w, h] = input.rect.map(Number);
          objects = objects.filter((obj) => {
            const b = bboxOf(obj);
            return b && b[0] <= x + w && b[2] >= x && b[1] <= y + h && b[3] >= y;
          });
        }
        return JSON.stringify({ rev: loaded.snap.page.rev, objects });
      },
    },
    write_find_space: {
      description:
        "Occupied regions near a point, and one open rect of the size you asked for. Text is listed at the height it draws. The page PDF and a full-page image are paper and are not listed. You choose the spot. write_add_text will not move a box that lands on one of these regions.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          near: { type: "array", items: { type: "number" }, description: "[x, y]" },
          w: { type: "number" },
          h: { type: "number" },
          pad: { type: "number" },
        },
        required: ["w", "h"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const loaded = await loadPage(page.pageId);
        if (!loaded.ok) return toolError(loaded);
        const w = Number(input.w);
        const h = Number(input.h);
        if (!(w > 0) || !(h > 0)) return "w and h must be greater than 0";
        const near = { x: Number(input.near?.[0]) || 0, y: Number(input.near?.[1]) || 0, w, h };
        const occupied = occupiedRegions(loaded.objects, near);
        return JSON.stringify({
          rev: loaded.snap.page.rev,
          ...findSpace(loaded.objects, input.near, w, h, input.pad ?? 16),
          occupied: occupied.slice(0, 60),
          ...(occupied.length > 60 ? { occupiedMore: true } : {}),
        });
      },
    },
    write_select: {
      description:
        "Ids at a point, in a rect or polygon, or matching filters. Returns a short row per object and a PNG with the chosen objects outlined. Use this before update or delete. Filters: type, by (ipad, agent, me, or a session id), agentic batch, color, createdAfter, contains full or touch.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          at: { type: "array", items: { type: "number" } },
          radius: { type: "number", description: "Hit slop in points. Default 6." },
          rect: { type: "array", items: { type: "number" } },
          polygon: { type: "array" },
          type: { type: "string" },
          by: { type: "string" },
          agentic: { type: "string" },
          color: { type: "string" },
          createdAfter: { type: "string" },
          contains: { type: "string", description: "full or touch" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("POST", `/pages/${page.pageId}/select`, {
          json: { ...input, pageId: undefined, image: true },
        });
        return done(res);
      },
    },
    write_add_text: {
      description:
        "Text box for words that belong on the page, at the x and y you choose. Use it when Yan asked you to write there, or for an AP study revision. A chat answer, a status, and a time stay in the chat. Do not draw those words as strokes. Put a link on words with [label](https://example.com): the page shows only the label, and a tap opens the address. If the box would cover text, ink, or another object, nothing is written. The result lists those regions and the box stays at the point you asked for. Pick a nearby gap and call again. The page PDF is paper and may be written on.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          text: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          w: { type: "number" },
          h: { type: "number" },
          size: { type: "number" },
          color: { type: "string" },
          font: { type: "string" },
          align: { type: "string" },
        },
        required: ["text", "x", "y"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const loaded = await loadPage(page.pageId);
        if (!loaded.ok) return toolError(loaded);
        const size = input.size ?? 18;
        const w = input.w ?? 280;
        const id = ulid();
        const block = textBlock(
          {
            id,
            text: String(input.text),
            size,
            x: round(input.x),
            y: round(input.y),
            w: round(w),
            h: round(input.h ?? textHeight(input.text, w, size)),
          },
          loaded.objects
        );
        if (block.blocked) {
          return JSON.stringify({
            ok: false,
            blocked: true,
            message:
              "That spot covers something already on the page. The box was not moved. box is the size that would be written, which can be taller than the h you passed. Pick a gap near what you are marking. occupied lists the text, ink, and other objects around that spot.",
            box: { x: block.x, y: block.y, w: block.w, h: block.h },
            conflicts: block.conflicts,
            occupied: block.occupied,
            ...(block.occupiedMore ? { occupiedMore: true } : {}),
          });
        }
        const object = {
          id,
          type: "text",
          x: block.x,
          y: block.y,
          w: block.w,
          h: block.h,
          text: String(input.text),
          font: input.font || "SF Pro",
          size,
          color: input.color || "#1C1C1C",
          align: input.align || "left",
        };
        const res = await request("POST", `/pages/${page.pageId}/ops`, {
          json: { call: `agent:${ulid()}`, ops: [{ op: "put", object }] },
        });
        return done(res);
      },
    },
    write_add_strokes: {
      description:
        "Draw raw strokes. Use this only for a diagram, a curved arrow, or circling something on his work. Not for words, and not for the chat answer. Each stroke is pts as [x, y, force], plus ink, color, and width.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          strokes: { type: "array" },
        },
        required: ["strokes"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const strokes = Array.isArray(input.strokes) ? input.strokes : [];
        if (!strokes.length) return "strokes required";
        for (const stroke of strokes) {
          if (stroke.ink && !INKS.includes(stroke.ink)) return `ink must be one of ${INKS.join(", ")}`;
        }
        const ops = strokes.map((stroke) => ({ op: "put", object: strokeObject(stroke) }));
        const res = await request("POST", `/pages/${page.pageId}/ops`, {
          json: { call: `agent:${ulid()}`, ops },
        });
        return done(res);
      },
    },
    write_add_shape: {
      description:
        "Add a rect, ellipse, line, arrow, or polyline when that shape shows something the chat cannot. Not the chat answer. Rect and ellipse use x, y, w, h. Line, arrow, and polyline use points.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          kind: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          w: { type: "number" },
          h: { type: "number" },
          points: { type: "array" },
          stroke: { type: "string" },
          fill: { type: "string" },
          width: { type: "number" },
        },
        required: ["kind"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const kind = String(input.kind || "");
        if (!["rect", "ellipse", "line", "arrow", "polyline"].includes(kind)) {
          return "kind must be rect, ellipse, line, arrow, or polyline";
        }
        const object = {
          id: ulid(),
          type: "shape",
          kind,
          stroke: input.stroke || "#1C1C1C",
          fill: input.fill ?? "none",
          width: input.width ?? 2,
        };
        if (kind === "rect" || kind === "ellipse") {
          object.x = round(input.x ?? 0);
          object.y = round(input.y ?? 0);
          object.w = round(input.w ?? 80);
          object.h = round(input.h ?? 48);
        } else {
          object.points = (input.points || []).map((p) => [round(p[0]), round(p[1])]);
        }
        const res = await request("POST", `/pages/${page.pageId}/ops`, {
          json: { call: `agent:${ulid()}`, ops: [{ op: "put", object }] },
        });
        return done(res);
      },
    },
    write_highlight: {
      description:
        "Marker over a rect [x, y, w, h] or over the bboxes of ids, to point at a step on his work. Not the chat answer. Default color is a yellow marker.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          rect: { type: "array", items: { type: "number" } },
          ids: { type: "array", items: { type: "string" } },
          color: { type: "string" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const boxes = [];
        if (Array.isArray(input.rect) && input.rect.length === 4) {
          const [x, y, w, h] = input.rect.map(Number);
          boxes.push([x, y, x + w, y + h]);
        }
        if (Array.isArray(input.ids) && input.ids.length) {
          const loaded = await loadPage(page.pageId);
          if (!loaded.ok) return toolError(loaded);
          const want = new Set(input.ids);
          for (const obj of loaded.objects) {
            if (want.has(obj.id) && bboxOf(obj)) boxes.push(bboxOf(obj));
          }
        }
        if (!boxes.length) return "highlight needs a rect or ids";
        const color = input.color || "#FFE08A59";
        const ops = boxes.map((box) => {
          const height = Math.max(4, box[3] - box[1]);
          const mid = (box[1] + box[3]) / 2;
          return {
            op: "put",
            object: strokeObject({
              ink: "marker",
              color,
              width: height,
              pts: [
                [box[0], mid],
                [box[2], mid],
              ],
            }),
          };
        });
        const res = await request("POST", `/pages/${page.pageId}/ops`, {
          json: { call: `agent:${ulid()}`, ops },
        });
        return done(res);
      },
    },
    write_place_pdf: {
      description:
        "Print PDF pages at x, y from a file path, a chat attachment, a Projects path, or a URL. Pages are locked so the pen draws over them. Web links in the PDF open with a tap. Pass unlock later if you need to move one.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          source: { type: "object", description: '{ kind: "file"|"projects"|"attachment"|"url", path?, url?, sessionId?, name? }' },
          assetId: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          pages: { type: "array", items: { type: "number" } },
          width: { type: "number" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("POST", `/pages/${page.pageId}/print`, {
          json: {
            source: input.source,
            assetId: input.assetId,
            name: input.name,
            x: input.x ?? 0,
            y: input.y ?? 0,
            pages: input.pages,
            width: input.width,
            gap: input.gap,
            call: `agent:${ulid()}`,
          },
        });
        return done(res);
      },
    },
    write_place_image: {
      description:
        "Put an image on the page at x, y. Optional w and h. Source is a file path, a chat attachment, a Projects path, or a URL. The file is stored in the page assets folder. Omit w and h to get a 400 pt width at the same aspect.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          source: { type: "object" },
          x: { type: "number" },
          y: { type: "number" },
          w: { type: "number" },
          h: { type: "number" },
        },
        required: ["source", "x", "y"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("POST", `/pages/${page.pageId}/images`, {
          json: {
            source: input.source,
            x: input.x,
            y: input.y,
            w: input.w,
            h: input.h,
            call: `agent:${ulid()}`,
          },
        });
        return done(res);
      },
    },
    write_update: {
      description:
        "Move, resize, recolor, restyle, or edit text for ids from write_select. Any author. Ids only, never a rect. Before changing something you did not create in this call, run dryRun true, read the diff, then apply with expectRev copied from the selection. Locked objects need unlock true. More than 50 objects, or more than 20 of Yan's, is refused until you pass confirm \"large\" after reviewing the diff and PNG. Do not ask Yan.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          ids: { type: "array", items: { type: "string" } },
          expectRev: { type: "object", description: "Map of id to rev. Pass true to use the rev just read." },
          dryRun: { type: "boolean" },
          confirm: { type: "string" },
          unlock: { type: "boolean" },
          dx: { type: "number" },
          dy: { type: "number" },
          x: { type: "number" },
          y: { type: "number" },
          w: { type: "number" },
          h: { type: "number" },
          color: { type: "string" },
          stroke: { type: "string" },
          fill: { type: "string" },
          width: { type: "number" },
          ink: { type: "string" },
          text: { type: "string" },
          size: { type: "number" },
          font: { type: "string" },
          align: { type: "string" },
        },
        required: ["ids"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const ids = Array.isArray(input.ids) ? input.ids : [];
        if (!ids.length) return "ids required";
        const loaded = await loadPage(page.pageId);
        if (!loaded.ok) return toolError(loaded);
        const byId = new Map(loaded.objects.map((obj) => [obj.id, obj]));
        const ops = [];
        for (const id of ids) {
          const cur = byId.get(id);
          if (!cur) return `no object ${id}`;
          const next = patchObject(cur, input);
          if (cur.locked && input.unlock !== true && moved(cur, next)) {
            return `Object ${id} is locked. Pass unlock true to move it.`;
          }
          const expectRev = expectRevFor(input, id, cur.rev);
          const op = { op: "put", object: next };
          if (expectRev != null) op.expectRev = expectRev;
          if (input.unlock === true) op.unlock = true;
          ops.push(op);
        }
        const res = await request("POST", `/pages/${page.pageId}/ops`, {
          json: {
            call: `agent:${ulid()}`,
            dryRun: input.dryRun === true,
            confirm: input.confirm,
            image: true,
            baseRev: loaded.snap.page.rev,
            ops,
          },
        });
        return done(res);
      },
    },
    write_delete: {
      description:
        "Delete ids from write_select. Any author. Never a rect. Dry-run first when the objects are not yours, then delete with expectRev. More than 50 objects, or more than 20 of Yan's, is refused until confirm is \"large\" after you review the diff and PNG. Do not ask Yan.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          ids: { type: "array", items: { type: "string" } },
          expectRev: { type: "object" },
          dryRun: { type: "boolean" },
          confirm: { type: "string" },
        },
        required: ["ids"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const ids = Array.isArray(input.ids) ? input.ids : [];
        if (!ids.length) return "ids required";
        const loaded = await loadPage(page.pageId);
        if (!loaded.ok) return toolError(loaded);
        const byId = new Map(loaded.objects.map((obj) => [obj.id, obj]));
        const ops = ids.map((id) => {
          const op = { op: "del", id };
          const rev = expectRevFor(input, id, byId.get(id)?.rev);
          if (rev != null) op.expectRev = rev;
          return op;
        });
        const res = await request("POST", `/pages/${page.pageId}/ops`, {
          json: {
            call: `agent:${ulid()}`,
            dryRun: input.dryRun === true,
            confirm: input.confirm,
            image: true,
            baseRev: loaded.snap.page.rev,
            ops,
          },
        });
        return done(res);
      },
    },
    write_undo: {
      description:
        "Undo or redo any call from the last 7 days, Yan's or an agent's, by call id. Redo is an undo of the undo call. Takes dryRun. A large undo is refused until confirm is \"large\". Do not ask Yan. Find older calls with write_history.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          call: { type: "string" },
          by: { type: "string" },
          last: { type: "boolean" },
          dryRun: { type: "boolean" },
          confirm: { type: "string" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("POST", `/pages/${page.pageId}/undo`, {
          json: {
            call: input.call,
            by: input.by || (!input.call && input.last === true ? by : undefined),
            last: input.last === true,
            dryRun: input.dryRun === true,
            confirm: input.confirm,
            image: true,
          },
        });
        return done(res);
      },
    },
    write_history: {
      description:
        "Calls on the page from the last 7 days, newest first, with author, time, counts, and whether the call is undone. Use it to see what changed and to find a call to undo.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          by: { type: "string", description: "ipad, agent:, or a full author" },
          since: { type: "string", description: "ISO time or a rev" },
          limit: { type: "number" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("GET", `/pages/${page.pageId}/history`, {
          query: { by: input.by, since: input.since, limit: input.limit },
        });
        return done(res);
      },
    },
    write_read_pdf_text: {
      description:
        "Text runs and web links for a placed PDF object, in page coordinates. Pass the PDF object's id.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          id: { type: "string", description: "Placed PDF object id" },
          assetId: { type: "string" },
          page: { type: "number", description: "Zero-based PDF page index" },
        },
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("POST", `/pages/${page.pageId}/pdf-text`, {
          json: { id: input.id, assetId: input.assetId, page: input.page },
        });
        return done(res);
      },
    },
    write_link_page: {
      description:
        "Attach this Write page as a file link on a home todo, date, project, or class. The chip title comes from page.json. Pass detach true to remove that link. kind is todo, date, project, or class. id is that object's folder id. classId or projectId when the object lives under one.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          kind: { type: "string", description: "todo, date, project, or class" },
          id: { type: "string", description: "Home object id" },
          classId: { type: "string" },
          projectId: { type: "string" },
          detach: { type: "boolean" },
        },
        required: ["kind", "id"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const kind = String(input.kind || "").trim();
        const id = String(input.id || "").trim();
        if (!kind || !id) return JSON.stringify({ ok: false, error: "kind and id are required" });
        const res = await request("POST", "/links", {
          json: {
            pageId: page.pageId,
            kind,
            id,
            classId: input.classId,
            projectId: input.projectId,
            detach: input.detach === true,
          },
        });
        return done(res);
      },
    },
    write_set_background: {
      description: 'Set the page background to a #RRGGBB color. Journaled and undoable.',
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string" },
          color: { type: "string", description: "#RRGGBB" },
        },
        required: ["color"],
      },
      async execute(input = {}) {
        const page = needPage(input);
        if (page.error) return page.error;
        const res = await request("PATCH", `/pages/${page.pageId}`, {
          json: { background: input.color, call: `agent:${ulid()}` },
        });
        return done(res);
      },
    },
    write_create_notebook: {
      description:
        "Create a notebook. title is its name. color is an optional #RRGGBB. Turn a color name into a hex yourself. The iPad shows it within seconds.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" }, color: { type: "string", description: "#RRGGBB" } },
        required: ["title"],
      },
      async execute(input = {}) {
        return done(await request("POST", "/notebooks", { json: { title: input.title, color: input.color } }));
      },
    },
    write_rename_notebook: {
      description: "Rename a notebook. Its folder is renamed with it.",
      inputSchema: {
        type: "object",
        properties: { notebookId: { type: "string" }, title: { type: "string" } },
        required: ["notebookId", "title"],
      },
      async execute(input = {}) {
        if (!input.notebookId) return "notebookId required";
        return done(
          await request("PATCH", `/notebooks/${input.notebookId}`, { json: { title: input.title } })
        );
      },
    },
    write_set_notebook_color: {
      description:
        "Set a notebook's color to #RRGGBB, or pass an empty string to clear it. Turn a color name into a hex yourself. The color is stored on the notebook and the open iPad updates within seconds, with no relaunch.",
      inputSchema: {
        type: "object",
        properties: { notebookId: { type: "string" }, color: { type: "string", description: "#RRGGBB, or empty to clear" } },
        required: ["notebookId", "color"],
      },
      async execute(input = {}) {
        if (!input.notebookId) return "notebookId required";
        return done(
          await request("PATCH", `/notebooks/${input.notebookId}`, { json: { color: input.color ?? "" } })
        );
      },
    },
    write_hide_notebook: {
      description:
        "Hide a notebook from the iPad's notebook picker, or show it there again with hidden false. Its pages stay as they are. Use it when Yan asks to hide, unhide, or bring back a notebook. The iPad updates within seconds.",
      inputSchema: {
        type: "object",
        properties: {
          notebookId: { type: "string" },
          hidden: { type: "boolean", description: "true hides it, false shows it again" },
        },
        required: ["notebookId", "hidden"],
      },
      async execute(input = {}) {
        if (!input.notebookId) return "notebookId required";
        if (typeof input.hidden !== "boolean") return "hidden must be true or false";
        return done(
          await request("PATCH", `/notebooks/${input.notebookId}`, { json: { hidden: input.hidden } })
        );
      },
    },
    write_delete_notebook: {
      description: "Delete a notebook and everything in it. It moves to the trash. Only when Yan asked.",
      inputSchema: {
        type: "object",
        properties: { notebookId: { type: "string" } },
        required: ["notebookId"],
      },
      async execute(input = {}) {
        if (!input.notebookId) return "notebookId required";
        return done(await request("DELETE", `/notebooks/${input.notebookId}`));
      },
    },
    write_create_section: {
      description:
        "Create a section at the end of a notebook. color is an optional #RRGGBB. Turn a color name into a hex yourself.",
      inputSchema: {
        type: "object",
        properties: {
          notebookId: { type: "string" },
          title: { type: "string" },
          color: { type: "string", description: "#RRGGBB" },
        },
        required: ["notebookId", "title"],
      },
      async execute(input = {}) {
        if (!input.notebookId) return "notebookId required";
        return done(
          await request("POST", "/sections", {
            json: { notebookId: input.notebookId, title: input.title, color: input.color },
          })
        );
      },
    },
    write_rename_section: {
      description: "Rename a section. Its folder is renamed with it.",
      inputSchema: {
        type: "object",
        properties: { sectionId: { type: "string" }, title: { type: "string" } },
        required: ["sectionId", "title"],
      },
      async execute(input = {}) {
        if (!input.sectionId) return "sectionId required";
        return done(await request("PATCH", `/sections/${input.sectionId}`, { json: { title: input.title } }));
      },
    },
    write_set_section_color: {
      description:
        "Set a section's color to #RRGGBB, or pass an empty string to clear it. Turn a color name into a hex yourself. The color is stored on the section and the open iPad updates within seconds, with no relaunch.",
      inputSchema: {
        type: "object",
        properties: { sectionId: { type: "string" }, color: { type: "string", description: "#RRGGBB, or empty to clear" } },
        required: ["sectionId", "color"],
      },
      async execute(input = {}) {
        if (!input.sectionId) return "sectionId required";
        return done(
          await request("PATCH", `/sections/${input.sectionId}`, { json: { color: input.color ?? "" } })
        );
      },
    },
    write_delete_section: {
      description: "Delete a section and its pages. It moves to the trash. Only when Yan asked.",
      inputSchema: {
        type: "object",
        properties: { sectionId: { type: "string" } },
        required: ["sectionId"],
      },
      async execute(input = {}) {
        if (!input.sectionId) return "sectionId required";
        return done(await request("DELETE", `/sections/${input.sectionId}`));
      },
    },
  };
}

export const WRITE_TOOL_NAMES = [
  "write_list_notebooks",
  "write_page_info",
  "write_view",
  "write_read_objects",
  "write_find_space",
  "write_select",
  "write_add_text",
  "write_add_strokes",
  "write_add_shape",
  "write_highlight",
  "write_place_pdf",
  "write_place_image",
  "write_update",
  "write_delete",
  "write_undo",
  "write_history",
  "write_read_pdf_text",
  "write_link_page",
  "write_set_background",
  "write_create_notebook",
  "write_rename_notebook",
  "write_set_notebook_color",
  "write_hide_notebook",
  "write_delete_notebook",
  "write_create_section",
  "write_rename_section",
  "write_set_section_color",
  "write_delete_section",
];
