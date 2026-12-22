/**
 * Follow append-only JSONL files without reading them again from the start.
 * A long-lived process keeps one tail. Each read hands over only the lines
 * added since the last one, so a log of hundreds of megabytes costs a stat.
 */

import { open, stat } from "node:fs/promises";

const CHUNK_BYTES = 4 * 1024 * 1024;
/** Bytes kept from just before the read position, to notice a replaced file. */
const GUARD_BYTES = 256;
const NEWLINE = 0x0a;

/**
 * @typedef {{ size: number, mtimeMs: number, offset: number, guard: Buffer }} Mark
 */

/** @param {string} path */
async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * @param {import("node:fs/promises").FileHandle} fh
 * @param {Buffer} buf
 * @param {number} position
 */
async function readFully(fh, buf, position) {
  let done = 0;
  while (done < buf.length) {
    const { bytesRead } = await fh.read(buf, done, buf.length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return buf.subarray(0, done);
}

/**
 * Lines are handed over in file order. A last line with no newline yet is
 * handed over too, and again once it is complete, so `onLine` must accept a
 * repeat and a torn line.
 * @param {() => Promise<string[]>|string[]} listFiles
 */
export function createJsonlTail(listFiles) {
  /** @type {Map<string, Mark>} */
  let marks = new Map();
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();

  /**
   * @param {string} path
   * @param {Mark} mark
   */
  async function guardHolds(path, mark) {
    if (!mark.guard.length) return true;
    const fh = await open(path, "r");
    try {
      const now = await readFully(
        fh,
        Buffer.alloc(mark.guard.length),
        mark.offset - mark.guard.length
      );
      return now.equals(mark.guard);
    } finally {
      await fh.close();
    }
  }

  /**
   * @param {string} path
   * @param {import("node:fs").Stats} info
   * @param {(line: string) => void} onLine
   */
  async function readNew(path, info, onLine) {
    const prior = marks.get(path);
    /** @type {Mark} */
    const mark = {
      size: -1,
      mtimeMs: 0,
      offset: prior?.offset || 0,
      guard: prior?.guard || Buffer.alloc(0),
    };
    marks.set(path, mark);
    const fh = await open(path, "r");
    try {
      /** @type {Buffer} */
      let rest = Buffer.alloc(0);
      for (;;) {
        const chunk = await readFully(fh, Buffer.allocUnsafe(CHUNK_BYTES), mark.offset + rest.length);
        const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        const end = data.lastIndexOf(NEWLINE) + 1;
        if (end) {
          for (const line of data.toString("utf8", 0, end).split("\n")) {
            if (line) onLine(line);
          }
          mark.offset += end;
          mark.guard = Buffer.from(data.subarray(Math.max(0, end - GUARD_BYTES), end));
        }
        rest = Buffer.from(data.subarray(end));
        if (chunk.length < CHUNK_BYTES) break;
      }
      if (rest.length) onLine(rest.toString("utf8"));
      // The stat came first, so bytes added during this read show up next time.
      mark.size = info.size;
      mark.mtimeMs = info.mtimeMs;
    } finally {
      await fh.close();
    }
  }

  /**
   * @param {{ onLine: (line: string) => void, onReset?: () => void }} sink
   */
  async function readOnce({ onLine, onReset }) {
    const files = await listFiles();
    /** @type {{ path: string, info: import("node:fs").Stats }[]} */
    const changed = [];
    const present = new Set();
    let replaced = false;
    let appeared = false;
    for (const path of files) {
      const info = await statOrNull(path);
      if (!info) continue;
      present.add(path);
      const mark = marks.get(path);
      // A file that shows up ahead of one already read holds older lines. Read
      // after the newer ones, they would win.
      if (!mark) appeared = true;
      else if (appeared) replaced = true;
      if (mark && mark.size === info.size && mark.mtimeMs === info.mtimeMs) continue;
      changed.push({ path, info });
      // OneDrive swaps in an equal file with a new inode after each upload, so the
      // inode says nothing. Check the bytes.
      if (mark && (info.size < mark.offset || !(await guardHolds(path, mark)))) replaced = true;
    }
    for (const path of marks.keys()) {
      if (!present.has(path)) replaced = true;
    }
    if (replaced) {
      marks = new Map();
      onReset?.();
      for (const path of files) {
        const info = await statOrNull(path);
        if (info) await readNew(path, info, onLine);
      }
      return;
    }
    for (const { path, info } of changed) await readNew(path, info, onLine);
  }

  return {
    /**
     * `onReset` runs first when a file was replaced, cut, removed, or put back
     * ahead of files already read. Every
     * line then comes again, so drop what was built from the old ones.
     * @param {{ onLine: (line: string) => void, onReset?: () => void }} sink
     */
    read(sink) {
      const run = chain.then(() => readOnce(sink));
      chain = run.catch(() => {});
      return run;
    },
  };
}

/**
 * Hand over the lines of a JSONL file from last to first, until `onLine`
 * returns false. Reads the file in blocks from the end.
 * @param {string} path
 * @param {(line: string) => boolean} onLine
 * @param {number} [blockBytes]
 */
export async function readJsonlFromEnd(path, onLine, blockBytes = 64 * 1024) {
  const fh = await open(path, "r");
  try {
    let position = (await fh.stat()).size;
    /** @type {Buffer} */
    let rest = Buffer.alloc(0);
    while (position > 0) {
      const size = Math.min(blockBytes, position);
      position -= size;
      const data = Buffer.concat([await readFully(fh, Buffer.alloc(size), position), rest]);
      // The first line of a block may start in the block before it.
      const first = position > 0 ? data.indexOf(NEWLINE) + 1 : 0;
      if (position > 0 && !first) {
        rest = data;
        continue;
      }
      rest = Buffer.from(data.subarray(0, first));
      const lines = data.toString("utf8", first).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i] && onLine(lines[i]) === false) return;
      }
    }
  } finally {
    await fh.close();
  }
}
