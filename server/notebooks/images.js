/**
 * Put an agent image into a page's assets folder.
 * Sources are a file the agent made, a chat attachment, a Projects path, or a URL.
 * The page JSON is not touched. The caller stores the returned object.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, posix, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { NotebookFileError, newUlid, roundPt, writePageFile } from "./render.js";

export { NotebookFileError };

const execFileAsync = promisify(execFile);

export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const IMAGE_MAX_EDGE = 4096;
export const IMAGE_DEFAULT_WIDTH = 400;

/**
 * Frame in page points. Missing w and h become a 400 pt width at the pixel aspect.
 * @param {{ pixelWidth: number, pixelHeight: number, x?: number, y?: number, w?: number | null, h?: number | null }} opts
 */
export function imageFrame({ pixelWidth, pixelHeight, x = 0, y = 0, w, h }) {
  if (!(pixelWidth > 0) || !(pixelHeight > 0)) {
    throw new NotebookFileError("Image has no pixels", "type");
  }
  const ratio = pixelHeight / pixelWidth;
  const hasW = w != null && w !== "" && Number.isFinite(Number(w));
  const hasH = h != null && h !== "" && Number.isFinite(Number(h));
  let width;
  let height;
  if (!hasW && !hasH) {
    width = IMAGE_DEFAULT_WIDTH;
    height = IMAGE_DEFAULT_WIDTH * ratio;
  } else if (hasW && !hasH) {
    width = Number(w);
    height = width * ratio;
  } else if (!hasW && hasH) {
    height = Number(h);
    width = height / ratio;
  } else {
    width = Number(w);
    height = Number(h);
  }
  if (!(width > 0) || !(height > 0)) {
    throw new NotebookFileError("Image frame must be wider than 0", "type");
  }
  const rx = roundPt(Number(x) || 0);
  const ry = roundPt(Number(y) || 0);
  const rw = roundPt(width);
  const rh = roundPt(height);
  return {
    x: rx,
    y: ry,
    w: rw,
    h: rh,
    bbox: [rx, ry, roundPt(rx + rw), roundPt(ry + rh)],
  };
}

/**
 * @typedef {object} BinarySource
 * @property {"file" | "projects" | "attachment" | "url" | "bytes"} kind
 * @property {string} [path] file path, or a path inside a Projects root
 * @property {string} [url]
 * @property {string} [sessionId] chat session, for kind "attachment"
 * @property {string} [name] attachment filename, or a display name
 * @property {Buffer | Uint8Array} [bytes]
 */

/**
 * Read bytes for an image or a PDF. Projects paths and chat attachments
 * have to stay inside the roots passed in. `file` may be any path the
 * process can read, which is how a chart the agent just wrote gets in.
 *
 * @param {object} opts
 * @param {BinarySource} opts.source
 * @param {string} [opts.projectsRoot]
 * @param {string[]} [opts.projectsRoots]
 * @param {string} [opts.chatUploadsRoot] directory whose children are session ids.
 *   Live chats use homeDataDir(email)/.chat-uploads, not the Projects root.
 * @param {number} opts.maxBytes
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ bytes: Buffer, name: string }>}
 */
export async function readBinarySource({
  source,
  projectsRoot,
  projectsRoots,
  chatUploadsRoot,
  maxBytes,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
}) {
  if (!source || typeof source !== "object") {
    throw new NotebookFileError("Missing file source", "path");
  }
  if (source.kind === "bytes") {
    const buf = Buffer.from(source.bytes || []);
    if (buf.length > maxBytes) {
      throw new NotebookFileError(`File is over ${maxBytes} bytes`, "too-large");
    }
    return { bytes: buf, name: safeName(source.name) };
  }
  if (source.kind === "url") {
    const bytes = await fetchCapped(source.url, { maxBytes, fetchImpl, timeoutMs });
    return { bytes, name: safeName(source.name || nameFromUrl(source.url)) };
  }
  const path = await resolveSourcePath(source, { projectsRoot, projectsRoots, chatUploadsRoot });
  const info = await stat(path);
  if (!info.isFile()) throw new NotebookFileError("Source is not a file", "path");
  if (info.size > maxBytes) {
    throw new NotebookFileError(`File is over ${maxBytes} bytes`, "too-large");
  }
  const bytes = await readFile(path);
  if (bytes.length > maxBytes) {
    throw new NotebookFileError(`File is over ${maxBytes} bytes`, "too-large");
  }
  return { bytes, name: safeName(source.name || basename(path)) };
}

/**
 * Store an image under pageDir/assets and return the image object.
 * PNG, JPEG, WebP, and GIF (first frame) are accepted.
 * HEIC is converted with sips on macOS and rejected elsewhere.
 * The long side is capped at 4096 px.
 *
 * @param {object} opts
 * @param {string} opts.pageDir
 * @param {BinarySource} opts.source
 * @param {string} [opts.projectsRoot]
 * @param {string[]} [opts.projectsRoots]
 * @param {string} [opts.chatUploadsRoot]
 * @param {number} [opts.x]
 * @param {number} [opts.y]
 * @param {number} [opts.w]
 * @param {number} [opts.h]
 * @param {string} [opts.by]
 * @param {string} [opts.id]
 * @param {string} [opts.assetId]
 * @param {string} [opts.z]
 * @param {number} [opts.rev]
 * @param {string} [opts.updated]
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.maxEdge]
 * @param {number} [opts.timeoutMs]
 */
export async function ingestImage(opts) {
  const maxBytes = opts.maxBytes ?? IMAGE_MAX_BYTES;
  const maxEdge = opts.maxEdge ?? IMAGE_MAX_EDGE;
  const { bytes: raw, name } = await readBinarySource({ ...opts, maxBytes });
  let kind = sniffImage(raw);
  if (!kind) throw new NotebookFileError("File is not a PNG, JPEG, WebP, GIF, or HEIC", "type");
  let bytes = raw;
  if (kind === "heic") {
    bytes = await convertHeic(bytes);
    kind = "jpeg";
  }
  let image;
  try {
    image = await loadImage(bytes);
  } catch {
    throw new NotebookFileError("Could not read that image", "type");
  }
  let pixelWidth = image.width;
  let pixelHeight = image.height;
  if (!(pixelWidth > 0) || !(pixelHeight > 0)) {
    throw new NotebookFileError("Image has no pixels", "type");
  }
  const tooBig = Math.max(pixelWidth, pixelHeight) > maxEdge;
  if (tooBig || kind === "gif") {
    const scale = tooBig ? maxEdge / Math.max(pixelWidth, pixelHeight) : 1;
    pixelWidth = Math.max(1, Math.round(pixelWidth * scale));
    pixelHeight = Math.max(1, Math.round(pixelHeight * scale));
    const canvas = createCanvas(pixelWidth, pixelHeight);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0, pixelWidth, pixelHeight);
    bytes = Buffer.from(await canvas.encode("png"));
    kind = "png";
    if (bytes.length > maxBytes) {
      throw new NotebookFileError(`File is over ${maxBytes} bytes`, "too-large");
    }
  }
  const ext = kind === "jpeg" ? ".jpg" : kind === "webp" ? ".webp" : ".png";
  const assetId = opts.assetId || newUlid();
  const file = posix.join("assets", `${assetId}${ext}`);
  await writePageFile(join(opts.pageDir, "assets", `${assetId}${ext}`), bytes);
  const frame = imageFrame({
    pixelWidth,
    pixelHeight,
    x: opts.x,
    y: opts.y,
    w: opts.w,
    h: opts.h,
  });
  const object = {
    id: opts.id || newUlid(),
    type: "image",
    asset: assetId,
    x: frame.x,
    y: frame.y,
    w: frame.w,
    h: frame.h,
    bbox: frame.bbox,
    by: opts.by || "agent",
    updated: opts.updated || new Date().toISOString(),
    z: opts.z || "a0",
  };
  if (opts.rev != null) object.rev = opts.rev;
  return {
    assetId,
    file,
    name,
    bytes: bytes.length,
    pixelWidth,
    pixelHeight,
    frame,
    object,
    entry: {
      file,
      kind: "image",
      name,
      width: pixelWidth,
      height: pixelHeight,
    },
  };
}

export function sniffImage(buf) {
  if (!buf || buf.length < 12) return "";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  const head6 = buf.toString("ascii", 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.toString("ascii", 4, 8) === "ftyp") {
    const brand = buf.toString("ascii", 8, Math.min(buf.length, 32)).toLowerCase();
    if (/heic|heix|heif|mif1|msf1|heim|hevc/.test(brand)) return "heic";
  }
  return "";
}

/**
 * macOS sips turns HEIC into JPEG. Other hosts reject it.
 * @param {Buffer} bytes
 * @param {typeof execFileAsync} [exec]
 */
export async function convertHeic(bytes, exec = execFileAsync) {
  if (process.platform !== "darwin") {
    throw new NotebookFileError("HEIC needs macOS sips. This host cannot convert it.", "heic");
  }
  const stamp = randomBytes(4).toString("hex");
  const src = join(tmpdir(), `yl-nb-${process.pid}-${stamp}.heic`);
  const dest = join(tmpdir(), `yl-nb-${process.pid}-${stamp}.jpg`);
  try {
    await writeFile(src, bytes);
    await exec("sips", ["-s", "format", "jpeg", src, "--out", dest], { timeout: 20_000 });
    return await readFile(dest);
  } catch (err) {
    if (err instanceof NotebookFileError) throw err;
    throw new NotebookFileError("sips could not convert that HEIC", "heic");
  } finally {
    await rm(src, { force: true }).catch(() => {});
    await rm(dest, { force: true }).catch(() => {});
  }
}

function safeName(name) {
  const base = basename(String(name || "")).replace(/[^\w.\- ()]+/g, "");
  return base && base !== "." && base !== ".." ? base.slice(0, 180) : "file";
}

function nameFromUrl(url) {
  try {
    return basename(new URL(url).pathname);
  } catch {
    return "file";
  }
}

async function fetchCapped(url, { maxBytes, fetchImpl, timeoutMs }) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    throw new NotebookFileError("Bad URL", "fetch");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NotebookFileError("URL must be http or https", "fetch");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const response = await fetchImpl(parsed.href, { signal: ac.signal, redirect: "follow" });
    if (!response.ok) {
      throw new NotebookFileError(`URL returned ${response.status}`, "fetch");
    }
    const advertised = Number(response.headers.get("content-length"));
    if (Number.isFinite(advertised) && advertised > maxBytes) {
      throw new NotebookFileError(`File is over ${maxBytes} bytes`, "too-large");
    }
    if (!response.body) throw new NotebookFileError("URL returned an empty body", "fetch");
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new NotebookFileError(`File is over ${maxBytes} bytes`, "too-large");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } catch (err) {
    if (err instanceof NotebookFileError) throw err;
    if (err?.name === "AbortError") throw new NotebookFileError("URL timed out", "fetch");
    throw new NotebookFileError(err?.message || "URL failed", "fetch");
  } finally {
    clearTimeout(timer);
  }
}

function projectRoots({ projectsRoot, projectsRoots }) {
  const list = [];
  if (Array.isArray(projectsRoots)) list.push(...projectsRoots.filter(Boolean));
  if (projectsRoot) list.push(projectsRoot);
  return list;
}

async function resolveSourcePath(source, opts) {
  if (source.kind === "file") {
    const path = String(source.path || "");
    if (!path) throw new NotebookFileError("Missing file path", "path");
    const abs = isAbsolute(path) ? path : resolve(path);
    try {
      return await realpath(abs);
    } catch {
      throw new NotebookFileError("File not found", "path");
    }
  }
  if (source.kind === "projects") {
    const roots = projectRoots(opts);
    if (!roots.length) throw new NotebookFileError("Projects root is required", "path");
    let last = new NotebookFileError("File is not in Projects", "path");
    for (const root of roots) {
      try {
        return await inside(root, source.path);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }
  if (source.kind === "attachment") {
    const root =
      opts.chatUploadsRoot ||
      (opts.projectsRoot ? join(opts.projectsRoot, ".chat-uploads") : "");
    if (!root) throw new NotebookFileError("Chat uploads root is required", "path");
    const sessionId = String(source.sessionId || "");
    if (!sessionId || /[\\/]/.test(sessionId) || sessionId.includes("..")) {
      throw new NotebookFileError("Bad chat session id", "path");
    }
    const name = String(source.name || "");
    if (!name || basename(name) !== name || name.startsWith(".")) {
      throw new NotebookFileError("Bad attachment name", "path");
    }
    return inside(join(root, sessionId), name);
  }
  throw new NotebookFileError(`Unknown source kind ${source.kind}`, "path");
}

async function inside(root, candidate) {
  let rootReal;
  try {
    rootReal = await realpath(root);
  } catch {
    throw new NotebookFileError("Folder is not available", "path");
  }
  const full = resolve(rootReal, String(candidate ?? ""));
  let fileReal;
  try {
    fileReal = await realpath(full);
  } catch {
    throw new NotebookFileError("File not found", "path");
  }
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (fileReal !== rootReal && !fileReal.startsWith(prefix)) {
    throw new NotebookFileError("Path is outside the allowed folder", "path");
  }
  return fileReal;
}
