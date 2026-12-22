/**
 * OneDrive File Provider returns EDEADLK (errno -11) when CloudStorage
 * reads overlap. Keep those reads in one queue per process.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { sep } from "node:path";

const ioContext = new AsyncLocalStorage();

/** @type {Promise<void>} */
let chain = Promise.resolve();

export function isCloudStoragePath(path) {
  return String(path || "").includes(`${sep}Library${sep}CloudStorage${sep}`);
}

/**
 * File Provider already waited and gave up. Another retry waits again.
 * Callers should read the hourly local backup instead.
 */
export function isCloudTimeout(err) {
  if (!err || err instanceof SyntaxError) return false;
  if (err.errno === -60 || err.errno === 60) return true;
  return String(err.code || "") === "ETIMEDOUT";
}

/** OneDrive File Provider sometimes returns EDEADLK (errno 11 / -11) or ETIMEDOUT. */
export function isTransientCloudError(err) {
  if (!err || err instanceof SyntaxError) return false;
  if (isCloudTimeout(err)) return true;
  if (err.errno === -11 || err.errno === 11) return true;
  const code = String(err.code || "");
  return (
    code === "EAGAIN" ||
    code === "EBUSY" ||
    code === "EDEADLK" ||
    code === "Unknown system error -11"
  );
}

const BACKUP_PREFER_MS = 30_000;
let backupPreferredUntil = 0;
let failures = 0;

/** Goes up each time a CloudStorage call gives up. A cache built meanwhile may have holes. */
export function cloudFailureCount() {
  return failures;
}

/** After a CloudStorage read fails, serve the local backup for a short stretch. */
export function preferCloudBackup() {
  failures += 1;
  backupPreferredUntil = Date.now() + BACKUP_PREFER_MS;
}

export function cloudBackupPreferred() {
  return Date.now() < backupPreferredUntil;
}

export function noteCloudReadOk() {
  backupPreferredUntil = 0;
}

/**
 * Run `fn` only after earlier CloudStorage work finishes.
 * Nested calls in the same async turn run inline so a tree walk can
 * hold the queue without deadlocking on itself.
 * @template T
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export function runCloudStorageIo(fn) {
  if (ioContext.getStore()?.inCloudIo) return Promise.resolve().then(fn);
  const task = chain.then(() => ioContext.run({ inCloudIo: true }, fn));
  chain = task.then(
    () => {},
    () => {}
  );
  return task;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry a File Provider deadlock, and queue the attempts when `path`
 * is under CloudStorage. Local paths run immediately.
 * @template T
 * @param {string} path
 * @param {() => Promise<T>} fn
 * @param {{ attempts?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withCloudRetry(path, fn, { attempts = 4 } = {}) {
  const run = async () => {
    const n = Math.max(1, attempts);
    let last;
    for (let i = 0; i < n; i++) {
      try {
        return await fn();
      } catch (err) {
        last = err;
        if (err && typeof err === "object" && !err.path) err.path = path;
        // A timeout already waited inside the kernel. Do not wait three more times.
        if (!isTransientCloudError(err)) throw err;
        if (isCloudTimeout(err) || i === n - 1) {
          failures += 1;
          throw err;
        }
        // OneDrive often stays deadlocked past one immediate retry.
        await delay(Math.min(2000, 50 * 2 ** i));
      }
    }
    throw last;
  };
  // Once reads are failing, do not wait behind the other CloudStorage work.
  if (isCloudStoragePath(path) && !cloudBackupPreferred()) return runCloudStorageIo(run);
  return run();
}
