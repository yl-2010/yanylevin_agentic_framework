/**
 * mtime and size for every named file in a folder, read off the main thread.
 *
 * One awaited `stat` per file is about 80 ms of main-thread work for 3,700
 * files, and a chat list needs all of them on every request.
 */

import { Worker } from "node:worker_threads";

/** Below this many files, starting a thread costs more than it saves. */
export const SWEEP_THREAD_MIN = 200;

/** @type {Worker|null} */
let thread = null;
let nextId = 1;
/** @type {Map<number, { resolve: (out: Float64Array) => void, reject: (err: unknown) => void }>} */
const pending = new Map();

/** @param {unknown} err */
function dropThread(err) {
  thread = null;
  const waiting = [...pending.values()];
  pending.clear();
  for (const job of waiting) job.reject(err);
}

function sweepThread() {
  if (thread) return thread;
  const next = new Worker(new URL("./dir-stat-worker.js", import.meta.url), {
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  next.on("message", ({ id, out }) => {
    const job = pending.get(id);
    pending.delete(id);
    // An idle thread must not keep a CLI alive.
    if (!pending.size) next.unref();
    job?.resolve(out);
  });
  next.on("error", (err) => {
    if (thread === next) dropThread(err);
  });
  next.on("exit", () => {
    if (thread === next) dropThread(new Error("stat thread exited"));
  });
  next.unref();
  thread = next;
  return next;
}

/**
 * Two numbers per name: mtimeMs, then size. mtimeMs is NaN when that file
 * could not be read. Rejects when the thread fails.
 * @param {string} dir
 * @param {string[]} names
 * @returns {Promise<Float64Array>}
 */
export function sweepStats(dir, names) {
  return new Promise((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    try {
      const worker = sweepThread();
      pending.set(id, { resolve, reject });
      worker.ref();
      worker.postMessage({ id, dir, names });
    } catch (err) {
      pending.delete(id);
      reject(err);
    }
  });
}
