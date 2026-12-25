/**
 * Feeds /usage with the Claude plan. LaunchAgent com.yanylevin.claude-usage.
 * Every minute it posts what is new in this Mac's Claude Code logs. Every few
 * minutes the Studio also asks Claude Code for the plan's limits, which cover
 * the whole account. Another Mac only sends its logs.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { readClaudeAccount, readClaudeLimits } from "./claude-limits.js";
import { readNewUsage } from "./claude-logs.js";
import { readT3Threads } from "./usage-people.js";

const STATE_DIR = process.env.CLAUDE_USAGE_STATE_DIR || join(homedir(), "Library/Application Support/yanylevin");
const STATE_PATH = join(STATE_DIR, "claude-usage-marks.json");
const LOG_EVERY_MS = 60 * 1000;
const LIMITS_EVERY_MS = 3 * 60 * 1000;
/** Anthropic limits how often the usage page may be asked. Wait longer after each failure. */
const LIMITS_SLOWEST_MS = 30 * 60 * 1000;
const POST_ROWS = 2000;
/** launchd restarts a tick that hangs. process.exit waits for file reads, so it can hang on the same stuck one. */
const TICK_LIMIT_MS = 10 * 60 * 1000;

const studio = /mac-?studio/i.test(hostname());
const machine = process.env.USAGE_MACHINE || (studio ? "studio" : "macbook");
const api = (process.env.USAGE_INGEST_URL || (studio ? "http://127.0.0.1:3004" : "https://api.yanylevin.com")).replace(/\/$/, "");

const reason = (err) => (err instanceof Error ? err.message : String(err));

async function post(body) {
  const res = await fetch(`${api}/api/usage/claude/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.USAGE_INGEST_TOKEN || ""}` },
    body: JSON.stringify({ machine, ...body }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`ingest answered ${res.status}`);
}

async function sendRows(rows) {
  for (let i = 0; i < rows.length; i += POST_ROWS) await post({ rows: rows.slice(i, i + POST_ROWS) });
}

/** @type {Record<string, import("./claude-logs.js").FileMark>|null} */
let marks = null;

async function sendLogs() {
  if (!marks) {
    marks = await readFile(STATE_PATH, "utf8").then(JSON.parse).catch(() => ({}));
  }
  const save = async () => {
    await mkdir(STATE_DIR, { recursive: true });
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(marks), "utf8");
    await rename(tmp, STATE_PATH);
  };
  const { id } = await readClaudeAccount();
  const { skipped } = await readNewUsage({ marks, account: id, send: sendRows, save });
  if (skipped) console.log(`[claude-usage] left out ${skipped} lines that did not run on the plan`);
}

/** Thread rows the server has. It keeps them, so a restart only sends them once more. */
const threadsSent = new Set();

async function sendThreads() {
  const fresh = readT3Threads().filter((row) => !threadsSent.has(JSON.stringify(row)));
  if (!fresh.length) return;
  await sendRows(fresh);
  for (const row of fresh) threadsSent.add(JSON.stringify(row));
}

let limitsWait = LIMITS_EVERY_MS;
let limitsNext = 0;

async function sendLimits() {
  if (Date.now() < limitsNext) return;
  try {
    const reading = await readClaudeLimits();
    await post({ reading });
    limitsWait = LIMITS_EVERY_MS;
  } catch (err) {
    console.error("[claude-usage] limits", reason(err));
    limitsWait = Math.min(LIMITS_SLOWEST_MS, limitsWait * 2);
    await post({ limitError: reason(err).slice(0, 200) }).catch(() => {});
  }
  limitsNext = Date.now() + limitsWait;
}

console.log(`[claude-usage] ${machine} -> ${api}`);
for (;;) {
  const watchdog = setTimeout(() => {
    console.error("[claude-usage] tick hung, exiting so launchd restarts");
    process.kill(process.pid, "SIGKILL");
  }, TICK_LIMIT_MS);
  if (studio) await sendLimits();
  await sendThreads().catch((err) => console.error("[claude-usage] threads", reason(err)));
  await sendLogs().catch((err) => console.error("[claude-usage] logs", reason(err)));
  await post({}).catch((err) => console.error("[claude-usage]", reason(err)));
  clearTimeout(watchdog);
  await new Promise((resolve) => setTimeout(resolve, LOG_EVERY_MS));
}
