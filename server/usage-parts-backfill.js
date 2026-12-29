/**
 * Reads this Mac's Claude Code logs once more and stores who wrote each old
 * prompt and what, see prompt-parts.js, and who sent what to which agent, see
 * usage-attribution.js. A call is only sent to add the message it was for, so no
 * cost, count, title or date can change. What is already stored is skipped, so it
 * can run again, and it goes through the API, so it can run beside the collector.
 *   nice -n 19 node --env-file=server/.env server/usage-parts-backfill.js
 * With --dir <folder> it writes to that copy of usage/claude and not to the API.
 */

import { createClaudeUsage } from "./claude-usage.js";
import { readNewUsage } from "./claude-logs.js";

const POST_ROWS = 500;
const KINDS = new Set(["parts", "ask", "sent", "router"]);
const at = process.argv.indexOf("--dir");
const copy = at < 0 ? null : createClaudeUsage(process.argv[at + 1]);
const api = (process.env.USAGE_INGEST_URL || "http://127.0.0.1:3004").replace(/\/$/, "");

async function post(rows) {
  if (copy) return copy.ingest({ rows });
  const res = await fetch(`${api}/api/usage/claude/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.USAGE_INGEST_TOKEN || ""}` },
    body: JSON.stringify({ rows }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`ingest answered ${res.status}`);
  return res.json();
}

const total = { found: 0, stored: 0 };
/** @type {object[]} */
let waiting = [];
async function flush() {
  if (!waiting.length) return;
  total.found += waiting.length;
  total.stored += (await post(waiting)).stored;
  waiting = [];
}

const { files } = await readNewUsage({
  marks: {},
  send: async (rows) => {
    for (const row of rows) if (KINDS.has(row.t) || (row.t === "call" && row.ask)) waiting.push(row);
    if (waiting.length >= POST_ROWS) await flush();
  },
});
await flush();
console.log(`[usage-parts] ${files} logs, ${total.found} rows, ${total.stored} stored`);
