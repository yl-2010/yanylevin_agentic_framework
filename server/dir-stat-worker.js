/**
 * Thread body for dir-stat-sweep.js. Stats run back to back here, so a folder
 * of thousands of files costs the main thread one message.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";

parentPort?.on("message", (/** @type {{ id: number, dir: string, names: string[] }} */ job) => {
  const out = new Float64Array(job.names.length * 2);
  for (let i = 0; i < job.names.length; i++) {
    try {
      const info = statSync(join(job.dir, job.names[i]));
      out[i * 2] = info.mtimeMs;
      out[i * 2 + 1] = info.size;
    } catch {
      // NaN sends the caller back to its own stat, which knows how to retry.
      out[i * 2] = NaN;
    }
  }
  parentPort?.postMessage({ id: job.id, out }, [out.buffer]);
});
