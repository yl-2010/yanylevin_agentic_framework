/**
 * Asks Claude Code for the plan's limits. `/usage` sent as a prompt is answered
 * by Claude Code itself: no model runs and nothing is spent. The answer carries
 * `usage_report`, whose `limits` are Anthropic's own rows:
 * https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport
 * Claude Code signs the request. No token is read here.
 * The report has whole percents. Claude Code keeps the same answer in its own
 * config, where each limit also has `percent_precise`, to a tenth. That field
 * is not documented, so without it the whole number stands.
 */

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CLAUDE_BIN = process.env.CLAUDE_BIN || join(homedir(), ".local/bin/claude");
const CLAUDE_CONFIG = join(homedir(), ".claude.json");
const TIMEOUT_MS = 60_000;

const ARGS = [
  "-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
  // Leave out hooks, MCP servers and tools. This only asks a question.
  "--setting-sources", "", "--strict-mcp-config", "--tools", "",
];

const scopeOf = (limit) => String(limit.scope?.model?.display_name || limit.scope?.surface?.display_name || "");

/**
 * @param {string} output the stream-json lines
 * @returns {{ limits: object[], note: string }}
 */
export function parseUsageReport(output) {
  for (const line of String(output || "").split("\n")) {
    if (!line.includes('"usage_report"')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const limits = row.usage_report?.rate_limits?.limits;
    if (!Array.isArray(limits)) break;
    const text = (row.message?.content || []).map((part) => part?.text || "").join("\n");
    return {
      limits: limits.filter((limit) => limit?.kind && Number.isFinite(Number(limit.percent))).map((limit) => ({
        kind: String(limit.kind),
        group: String(limit.group || ""),
        scope: scopeOf(limit),
        percent: Number(limit.percent),
        resetsAt: Number.isFinite(Date.parse(limit.resets_at || "")) ? new Date(limit.resets_at).toISOString() : "",
      })),
      note: text.match(/^.*(?:last-known usage|couldn't refresh|rate limited until).*$/im)?.[0].trim() || "",
    };
  }
  throw new Error("Claude Code gave no plan limits");
}

/**
 * Swaps in the percent to a tenth where Claude Code kept one, and marks it `tenths`. One that
 * is not the same number before rounding is from another reading, so it is left alone.
 * @param {object[]} limits from parseUsageReport
 * @param {object[]} cached Claude Code's own rows
 */
export function withTenths(limits, cached) {
  const rows = Array.isArray(cached) ? cached : [];
  return limits.map((limit) => {
    const row = rows.find((each) => each?.kind === limit.kind && scopeOf(each) === limit.scope);
    const precise = row?.percent_precise;
    return Number.isFinite(precise) && Math.abs(precise - limit.percent) < 1 ? { ...limit, percent: precise, tenths: true } : limit;
  });
}

/**
 * Only what a login shell has. An inherited API key would answer for something else than the
 * signed-in plan, and the rest of server/.env is none of its business.
 */
export function planEnv() {
  const env = {};
  for (const key of ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG"]) if (process.env[key]) env[key] = process.env[key];
  return env;
}

/** @returns {Promise<string>} */
function runUsage() {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, ARGS, { cwd: homedir(), env: planEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS });
    let out = "";
    let err = "";
    child.stdout.on("data", (part) => (out += part));
    child.stderr.on("data", (part) => (err += part));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`claude exited ${code}: ${err.trim().slice(0, 200)}`));
    });
  });
}

/**
 * The plan's name and start, the account id used to match sessions, and the
 * limits Claude Code last fetched and when. It answers from memory for a little while.
 */
export async function readClaudeAccount(path = CLAUDE_CONFIG) {
  const config = JSON.parse(await readFile(path, "utf8"));
  const account = config.oauthAccount || {};
  return {
    id: String(account.accountUuid || ""),
    plan: String(account.planDisplayName || ""),
    startedAt: String(account.subscriptionCreatedAt || ""),
    fetchedAt: Number(config.cachedUsageUtilization?.fetchedAtMs) || 0,
    cachedLimits: config.cachedUsageUtilization?.utilization?.limits,
  };
}

/** One reading, stamped with the moment Anthropic was asked, not the moment this ran. */
export async function readClaudeLimits() {
  const { limits, note } = parseUsageReport(await runUsage());
  const { plan, startedAt, fetchedAt, cachedLimits } = await readClaudeAccount();
  const now = Date.now();
  if (note && !fetchedAt) throw new Error(note);
  const at = fetchedAt && fetchedAt <= now ? fetchedAt : now;
  return { at: new Date(at).toISOString(), plan, startedAt, limits: withTenths(limits, cachedLimits) };
}
