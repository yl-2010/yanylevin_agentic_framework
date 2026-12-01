/**
 * Write tab notebook paths: the root folder, ULIDs, safe folder names,
 * OneDrive conflict-copy names, tile keys, and the id-to-folder index.
 *
 * Folder names are for people in Finder. Code finds things by id through
 * `NotebookIndex`, which rebuilds itself when a cached folder disappears
 * (a rename in Finder) or an id is missing.
 */

import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { watch } from "node:fs";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import { NOTEBOOKS_DIR } from "../onedrive-projects.js";

export { NOTEBOOKS_DIR };

export const TILE_SIZE = 2048;
/** A bbox wider than this many tiles on one axis is treated as bad data. */
export const MAX_TILE_SPAN = 64;

export const MANIFEST_NAMES = {
  notebook: "notebook.json",
  section: "section.json",
  page: "page.json",
};

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 26-char Crockford ULID. `nowMs` lets tests pin the clock. */
export function ulid(nowMs = Date.now()) {
  let t = Math.max(0, Math.floor(nowMs));
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(16);
  let rand = "";
  for (let i = 0; i < 16; i++) rand += CROCKFORD[bytes[i] % 32];
  return time + rand;
}

const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

/** Object, page, and asset ids end up in file names, so keep them plain. */
export function isSafeId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

/** A Finder-friendly folder name from a display title. Never empty, never hidden. */
export function safeName(title, fallback = "Untitled") {
  let s = String(title ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s || fallback;
}

/** `<title>-<first 8 of ULID>` */
export function pageFolderName(title, id) {
  return `${safeName(title)}-${String(id).slice(0, 8)}`;
}

const TILE_FILE_RE = /^(-?\d+)_(-?\d+)\.json$/;

export function isTileFile(name) {
  return TILE_FILE_RE.test(name);
}

/**
 * OneDrive (and Finder) conflict copies, e.g. `0_0-Mac-Studio.json`,
 * `page-Yans-iPad.json`, `0_0 (1).json`. Returns the original file name,
 * or null when `name` is not a conflict copy.
 */
export function conflictCopyOf(name) {
  const n = String(name);
  let m = n.match(/^(-?\d+_-?\d+)(?:-.+| \(\d+\))\.json$/);
  if (m) return `${m[1]}.json`;
  m = n.match(/^(page|notebook|section)(?:-.+| \(\d+\))\.json$/);
  if (m) return `${m[1]}.json`;
  return null;
}

export function isConflictCopy(name) {
  return conflictCopyOf(name) !== null;
}

/** Temp files, dot files, and conflict copies never count as content. */
export function isIgnoredName(name) {
  return name.startsWith(".") || name.endsWith(".tmp") || isConflictCopy(name);
}

export function tileKey(tx, ty) {
  return `${tx}_${ty}`;
}

export function parseTileKey(key) {
  const m = String(key).match(/^(-?\d+)_(-?\d+)$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Tile that holds the bbox center. */
export function homeTileKey(bbox, size = TILE_SIZE) {
  const cx = (bbox[0] + bbox[2]) / 2;
  const cy = (bbox[1] + bbox[3]) / 2;
  return tileKey(Math.floor(cx / size), Math.floor(cy / size));
}

/** Every tile a bbox touches. Throws on a bbox spanning more than MAX_TILE_SPAN tiles. */
export function tileKeysForBbox(bbox, size = TILE_SIZE) {
  const x0 = Math.floor(bbox[0] / size);
  const x1 = Math.floor(bbox[2] / size);
  const y0 = Math.floor(bbox[1] / size);
  const y1 = Math.floor(bbox[3] / size);
  if (x1 - x0 >= MAX_TILE_SPAN || y1 - y0 >= MAX_TILE_SPAN) {
    throw new Error("bbox spans too many tiles");
  }
  const keys = [];
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) keys.push(tileKey(tx, ty));
  }
  return keys;
}

/** Throws unless `target` is `root` or inside it. Returns the resolved path. */
export function assertInside(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  const rel = relative(r, t);
  if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
    return t;
  }
  throw new Error(`Path escapes notebooks root: ${target}`);
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function listDirs(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isDirectory() && !isIgnoredName(e.name)).map((e) => e.name);
}

/**
 * id -> { kind, dir, parentId } for every notebook, section, and page
 * under `root`. Lookups re-check that the cached folder still exists and
 * rebuild on a miss, so a rename in Finder or by the API never strands an id.
 */
export class NotebookIndex {
  constructor(root) {
    this.root = resolve(root);
    this.map = new Map();
    this.built = false;
    this.dirty = true;
    this.building = null;
    this.watcher = null;
  }

  async rebuild() {
    if (this.building) return this.building;
    this.building = (async () => {
      const map = new Map();
      for (const nbName of await listDirs(this.root)) {
        const nbDir = join(this.root, nbName);
        const nb = await readJson(join(nbDir, MANIFEST_NAMES.notebook));
        if (!isSafeId(nb?.id)) continue;
        map.set(nb.id, { kind: "notebook", dir: nbDir, parentId: null });
        for (const secName of await listDirs(nbDir)) {
          const secDir = join(nbDir, secName);
          const sec = await readJson(join(secDir, MANIFEST_NAMES.section));
          if (!isSafeId(sec?.id)) continue;
          map.set(sec.id, { kind: "section", dir: secDir, parentId: nb.id });
          for (const pgName of await listDirs(secDir)) {
            const pgDir = join(secDir, pgName);
            const pg = await readJson(join(pgDir, MANIFEST_NAMES.page));
            if (!isSafeId(pg?.id)) continue;
            map.set(pg.id, { kind: "page", dir: pgDir, parentId: sec.id });
          }
        }
      }
      this.map = map;
      this.built = true;
      this.dirty = false;
    })().finally(() => {
      this.building = null;
    });
    return this.building;
  }

  async ensure() {
    if (!this.built || this.dirty) await this.rebuild();
  }

  /** Entry for `id`, or null. `kind` filters to notebook, section, or page. */
  async lookup(id, kind) {
    if (!isSafeId(id)) return null;
    await this.ensure();
    let entry = this.map.get(id);
    if (entry) {
      try {
        await stat(join(entry.dir, MANIFEST_NAMES[entry.kind]));
      } catch {
        entry = null;
      }
    }
    if (!entry) {
      await this.rebuild();
      entry = this.map.get(id) || null;
    }
    if (entry && kind && entry.kind !== kind) return null;
    return entry;
  }

  set(id, entry) {
    this.map.set(id, entry);
  }

  /** Drop `id` and anything whose folder sat under its folder. */
  remove(id) {
    const entry = this.map.get(id);
    this.map.delete(id);
    if (!entry) return;
    const prefix = entry.dir + sep;
    for (const [k, v] of this.map) if (v.dir.startsWith(prefix)) this.map.delete(k);
  }

  /** Re-point `oldDir` and everything under it at `newDir` after a folder move. */
  moveDir(oldDir, newDir) {
    const prefix = oldDir + sep;
    for (const v of this.map.values()) {
      if (v.dir === oldDir) v.dir = newDir;
      else if (v.dir.startsWith(prefix)) v.dir = newDir + v.dir.slice(oldDir.length);
    }
  }

  children(parentId) {
    const out = [];
    for (const [id, v] of this.map) if (v.parentId === parentId) out.push({ id, ...v });
    return out;
  }

  /** Mark the index dirty on any change under root. Safe to call twice. */
  watch() {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.root, { recursive: true }, (event, name) => {
        if (event !== "rename") return;
        const base = String(name || "").split(/[\\/]/).pop();
        if (!base || base.endsWith(".tmp") || isTileFile(base) || base.endsWith(".jsonl")) return;
        if (Object.values(MANIFEST_NAMES).includes(base)) return;
        this.dirty = true;
      });
      this.watcher.on("error", () => {
        this.dirty = true;
      });
      this.watcher.unref?.();
    } catch {
      this.watcher = null;
    }
  }

  close() {
    this.watcher?.close();
    this.watcher = null;
  }
}
