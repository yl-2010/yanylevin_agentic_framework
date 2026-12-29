/**
 * Sessions whose T3 turn is still waiting on a delegate.
 * The file outlives the worker process, so a restart can attach again.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IN_TEST } from "./in-test.js";

const FILE =
  process.env.DELEGATE_WATCH_FILE ||
  (IN_TEST
    ? join(tmpdir(), `delegate-watches-test-${process.pid}.json`)
    : join(homedir(), "Library/Application Support/yanylevin/delegate-watches.json"));

/**
 * @returns {{ sessionId: string, email: string, prompt: string }[]}
 */
export function listDelegateWatches() {
  try {
    const parsed = JSON.parse(readFileSync(FILE, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((row) => ({
        sessionId: String(row?.sessionId || "").trim(),
        email: String(row?.email || "").trim(),
        prompt: String(row?.prompt || ""),
      }))
      .filter((row) => row.sessionId && row.email);
  } catch {
    return [];
  }
}

/**
 * @param {{ sessionId?: string, email?: string, prompt?: string }} row
 */
export function rememberDelegateWatch(row) {
  const sessionId = String(row?.sessionId || "").trim();
  const email = String(row?.email || "").trim();
  if (!sessionId || !email) return;
  const previous = listDelegateWatches().find((item) => item.sessionId === sessionId);
  const prompt = row.prompt == null ? previous?.prompt || "" : String(row.prompt);
  const rows = listDelegateWatches().filter((item) => item.sessionId !== sessionId);
  rows.push({ sessionId, email, prompt });
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(rows));
}

/**
 * @param {string} sessionId
 */
export function forgetDelegateWatch(sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) return;
  const rows = listDelegateWatches().filter((item) => item.sessionId !== id);
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, JSON.stringify(rows));
  } catch {
    /* the next boot just finds the old row */
  }
}
