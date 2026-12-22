/**
 * T3 Code driver for the Personal Agent worker.
 * Talks to the agent-home server at 127.0.0.1:4773 (T3CODE_HOME ~/.t3-agent).
 * Never the desktop home ~/.t3 on port 3773.
 * Calls are async HTTP. The worker keeps serving custom tools while a turn runs.
 *
 * Live product turns run on the T3 Claude provider. Cursor is not a
 * fallback runner. Mention routers stay on T3 while activity items name a
 * shell (command_execution) and t3_thread_interrupt can kill that turn.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { orchestratorToolAllowed } from "./agent-mail.js";
import { ensureReplyStyle } from "./reply-style.js";
import {
  agentToolsAuthToken,
  closeToolTurn,
  openToolTurn,
  agentToolsHostedElsewhere,
  startAgentToolsServer,
  toolNamesForTicket,
} from "./t3-agent-tools.js";
import { saveSubagentLimits } from "./subagent-limits.js";
import { HAIKU_MEDIUM_SPEC, normalizeClaudeModelSpec } from "./claude-models.js";
import { isModelRejection, isModelUnavailable, isProviderErrorLine } from "./model-rejection.js";
import { noteTurn } from "./usage-people.js";

export const T3_AGENT_HOME = process.env.T3_AGENT_HOME || "/Users/you/.t3-agent";
export const T3_AGENT_ORIGIN = process.env.T3_AGENT_ORIGIN || "http://127.0.0.1:4773";
export const T3_PROVIDER_ID = "claudeAgent";

const OPTION_TO_T3 = {
  reasoning_effort: "effort",
  effort: "effort",
  fast: "fastMode",
};

/** Cursor/SDK params the Claude provider does not accept. */
const SDK_ONLY_PARAMS = new Set(["cyber", "context", "contextWindow"]);

/** T3 cuts each item at 500 chars unless the read asks for more. Max is 20000. */
const T3_READ_CHARS = 20000;

/** @type {import("./t3-runtime.js").T3Client|null} */
let testClient = null;
/** @type {((threadId: string) => { text: string, at: string }[])|null} */
let sendEventsForTests = null;
/** How long to wait before asking again whether delegated tasks are still running. */
let delegatePollMs = 2000;
/** @type {((threadId: string) => void)|null} */
let delegateHoldHook = null;
/** @type {((modelId: string, contextValue: string) => Promise<boolean>)|null} */
let catalogLookup = null;
/** @type {Promise<string>|null} */
let projectPromise = null;
let projectCwd = "";
let toolsRegisteredFor = "";

/**
 * @typedef {{
 *   seesToolCalls?: boolean,
 *   registerTools?: boolean,
 *   call: (name: string, args: Record<string, unknown>) => Promise<any>,
 * }} T3Client
 */

export function agentRuntime() {
  return String(process.env.AGENT_RUNTIME || "sdk").trim().toLowerCase() === "t3"
    ? "t3"
    : "sdk";
}

/**
 * @param {T3Client|null} client
 */
export function setT3ClientForTests(client) {
  testClient = client;
  projectPromise = null;
  projectCwd = "";
  toolsRegisteredFor = "";
}

/**
 * @param {((threadId: string) => { text: string, at: string }[])|null} fn
 */
export function setT3ChatSendEventsForTests(fn) {
  sendEventsForTests = fn;
}

/**
 * @param {number|null|undefined} ms
 */
export function setT3DelegatePollForTests(ms) {
  delegatePollMs = ms == null ? 2000 : ms;
}

/**
 * Fired when a turn is still holding because a delegate has not finished.
 * The worker uses it to remember the session across a restart.
 * @param {((threadId: string) => void)|null} fn
 */
export function setT3DelegateHoldHook(fn) {
  delegateHoldHook = fn;
}

/**
 * @param {((modelId: string, contextValue: string) => Promise<boolean>)|null} fn
 */
export function setT3CatalogLookupForTests(fn) {
  catalogLookup = fn;
}

/**
 * Live activity includes command_execution. A test client can say it cannot
 * see tool calls. Live product turns still stay on T3 Claude.
 */
export function t3OrchestratorShellGate() {
  if (testClient && testClient.seesToolCalls === false) return false;
  return true;
}

/**
 * @param {{
 *   runtime?: string,
 *   forceSdk?: boolean,
 *   role?: string,
 *   shellGate?: boolean,
 * }} [opts]
 */
export function selectAgentRuntime(opts = {}) {
  if (opts.runtime === "sdk" || opts.forceSdk) return "sdk";
  if (agentRuntime() !== "t3") return "sdk";
  return "t3";
}

/**
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} model
 */
export function modelAsksForOpus300k(model) {
  if (String(model?.id || "") !== "claude-opus-5-6") return false;
  return (model?.params || []).some((p) => p.id === "context" && p.value === "300k");
}

/**
 * Claude on T3 does not take a context-window option. A test lookup can
 * still answer. Live turns stay on T3 Claude either way.
 * @param {string} modelId
 * @param {string} contextValue
 */
export async function agentHomeCatalogHasContext(modelId, contextValue) {
  if (catalogLookup) return catalogLookup(modelId, contextValue);
  return true;
}

/**
 * ModelSelection for the T3 Claude provider. Option ids are the names
 * that provider accepts. Model ids are unchanged.
 * @param {{ id: string, params?: { id: string, value: string }[] }} model
 */
export function t3ModelSelection(model) {
  const spec = normalizeClaudeModelSpec(model) || model;
  /** @type {Record<string, string|boolean>} */
  const options = {};
  for (const param of spec?.params || []) {
    if (SDK_ONLY_PARAMS.has(param.id)) continue;
    const id = OPTION_TO_T3[param.id] || param.id;
    if (id === "fastMode") options[id] = param.value === true || param.value === "true";
    else options[id] = param.value;
  }
  return {
    instanceId: T3_PROVIDER_ID,
    model: String(spec?.id || model?.id || "claude-haiku-5-5"),
    options,
  };
}

export class ThreadNeedsInputError extends Error {
  /**
   * @param {string} threadId
   */
  constructor(threadId) {
    super(`Thread ${threadId} is waiting for an answer`);
    this.name = "ThreadNeedsInput";
    this.t3Status = "needs_input";
  }
}

function t3DesktopBinary() {
  const launcherPath = process.env.T3CODE_CLI_PATH || join(homedir(), ".t3", "bin", "t3");
  const text = readFileSync(launcherPath, "utf8");
  const found = text.match(/^app='([^']+)'/m);
  if (!found) throw new Error("t3 launcher does not name the desktop app");
  return found[1];
}

/**
 * Full-access local session, same mint as `t3 thread`. An approval-capped
 * bearer from `t3 auth session issue` cannot launch or interrupt those threads.
 * @returns {Promise<{ token: string, exp: number }>}
 */
function issueMcpToken() {
  const script = join(dirname(fileURLToPath(import.meta.url)), "t3-mint-full-access.mjs");
  const app = t3DesktopBinary();
  return new Promise((resolve, reject) => {
    const child = spawn(app, [script], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        T3_AGENT_HOME: T3_AGENT_HOME,
        T3CODE_HOME: T3_AGENT_HOME,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("t3 full-access mint timed out"));
    }, 45000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = err.trim().split("\n").slice(-4).join(" ");
        reject(new Error(detail || `t3 full-access mint exited ${code}`));
        return;
      }
      const line = out
        .trim()
        .split("\n")
        .findLast((row) => row.startsWith("{") && row.includes('"token"'));
      if (!line) {
        reject(new Error("t3 full-access mint returned no token"));
        return;
      }
      try {
        const parsed = JSON.parse(line);
        if (!parsed?.token || typeof parsed.exp !== "number") {
          reject(new Error("t3 full-access mint returned no token"));
          return;
        }
        resolve({ token: String(parsed.token), exp: parsed.exp });
      } catch {
        reject(new Error("t3 full-access mint returned no token"));
      }
    });
  });
}

/**
 * @param {string} text
 */
function parseMcpBody(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  if (raw.startsWith("{")) return JSON.parse(raw);
  const chunks = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("data:")) chunks.push(line.slice(5).trim());
  }
  const joined = chunks.join("\n").trim();
  return joined ? JSON.parse(joined) : null;
}

export function createLiveT3Client() {
  /** @type {{ token: string, session: string, exp: number }|null} */
  let auth = null;
  let nextId = 1;

  async function token() {
    if (auth && auth.exp > Date.now()) return auth;
    const issued = await issueMcpToken();
    auth = {
      token: issued.token,
      session: "",
      exp: Math.min(issued.exp - 60 * 60 * 1000, Date.now() + 29 * 24 * 60 * 60 * 1000),
    };
    return auth;
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {boolean} [retry]
   */
  async function post(payload, retry = true) {
    const cred = await token();
    const headers = {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (cred.session) headers["mcp-session-id"] = cred.session;
    const res = await fetch(`${T3_AGENT_ORIGIN}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (res.status === 401 && retry) {
      auth = null;
      return post(payload, false);
    }
    const session = res.headers.get("mcp-session-id");
    if (session) cred.session = session;
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(text || `t3 mcp ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return parseMcpBody(text);
  }

  return {
    seesToolCalls: true,
    registerTools: true,
    /**
     * @param {string} name
     * @param {Record<string, unknown>} args
     */
    async call(name, args) {
      if (!auth?.session) {
        await post({
          jsonrpc: "2.0",
          id: nextId++,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "yanylevin-agent-worker", version: "1" },
          },
        });
        await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      }
      const body = await post({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      });
      if (body?.error) {
        const err = new Error(body.error.message || "t3 tool failed");
        err.t3Status = "failed";
        throw err;
      }
      const result = body?.result;
      const text = result?.content?.find((part) => part?.type === "text")?.text;
      if (result?.isError) {
        const err = new Error(text || "t3 tool error");
        err.t3Status = "failed";
        throw err;
      }
      if (!text) return result ?? {};
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    },
  };
}

let liveClient = null;
function client() {
  if (testClient) return testClient;
  if (!liveClient) liveClient = createLiveT3Client();
  return liveClient;
}

/**
 * t3_thread_wait returns immediately when the thread is idle. A terminal
 * status is the only signal that the turn we just sent is over.
 * @param {any} waited
 */
function turnFinished(waited) {
  if (!waited || waited.timedOut === true) return false;
  const status = String(waited.status || "").toLowerCase();
  return (
    status === "completed" ||
    status === "finished" ||
    status === "failed" ||
    status === "error" ||
    status === "cancelled" ||
    status === "canceled" ||
    status === "needs_input"
  );
}

/**
 * @param {any} listed
 * @param {string} cwd
 */
function projectIdFromList(listed, cwd) {
  const projects = listed?.projects || listed?.items || [];
  const want = cwd.replace(/\/$/, "");
  for (const project of projects) {
    const root = String(project.workspaceRoot || project.workspace_root || "").replace(/\/$/, "");
    if (root && root === want) return String(project.projectId || project.id || "");
  }
  return "";
}

/**
 * @param {any} created
 */
function projectIdFromCreate(created) {
  return String(
    created?.projectId ||
      created?.id ||
      created?.project?.projectId ||
      created?.project?.id ||
      ""
  );
}

/**
 * @param {T3Client} t3
 * @param {string} cwd
 */
async function ensureProject(t3, cwd) {
  if (projectPromise && projectCwd === cwd) return projectPromise;
  projectCwd = cwd;
  projectPromise = (async () => {
    const listed = await t3.call("t3_project_list", {});
    const existing = projectIdFromList(listed, cwd);
    if (existing) return existing;
    const created = await t3.call("t3_project_create", {
      title: "yanylevin",
      workspaceRoot: cwd,
    });
    const id = projectIdFromCreate(created);
    if (!id) throw new Error("t3 project create returned no id");
    return id;
  })().catch((err) => {
    projectPromise = null;
    throw err;
  });
  return projectPromise;
}

/**
 * @param {T3Client} t3
 * @param {string} projectId
 */
async function ensureToolsRegistered(t3, projectId) {
  if (t3.registerTools === false) return;
  if (toolsRegisteredFor === projectId) return;
  const started = await startAgentToolsServer();
  // The port owner registered the same URL with its own bearer token.
  // Re-registering with this process's token would lock the owner out.
  if (started.external || agentToolsHostedElsewhere()) {
    toolsRegisteredFor = projectId;
    return;
  }
  await t3.call("t3_mcp_server_update", {
    projectId,
    name: "yanylevin-agent-tools",
    server: {
      enabled: true,
      url: started.url,
      headers: { Authorization: `Bearer ${agentToolsAuthToken()}` },
    },
  });
  toolsRegisteredFor = projectId;
}

/**
 * @param {any} launched
 */
function threadIdFromLaunch(launched) {
  return String(
    launched?.threadId || launched?.id || launched?.thread?.threadId || launched?.thread?.id || ""
  );
}

/**
 * @param {any} read
 */
function threadIsMissing(read) {
  if (!read || read.missing === true) return true;
  if (read.thread == null && !read.threadId && !read.id) return true;
  return false;
}

/**
 * Cursor SDK ids saved before T3. T3 thread ids look like mcp:launch:…
 * @param {string} agentId
 */
export function isLegacyCursorAgentId(agentId) {
  const id = String(agentId || "").trim();
  return id.startsWith("agent-") || id.startsWith("bc-");
}

/**
 * @param {any} read
 */
export function t3ThreadProviderId(read) {
  return String(
    read?.thread?.providerInstanceId ||
      read?.providerInstanceId ||
      read?.thread?.defaultProvider ||
      read?.defaultProvider ||
      ""
  ).trim();
}

/**
 * A saved T3 thread still bound to Cursor cannot take another turn.
 * Cursor is disabled in the agent-home project.
 * @param {any} read
 */
export function t3ThreadNeedsClaudeMigration(read) {
  const provider = t3ThreadProviderId(read);
  return Boolean(provider) && provider !== T3_PROVIDER_ID;
}

/**
 * @param {unknown} err
 */
export function isDisabledCursorProviderError(err) {
  const text = [
    err instanceof Error ? err.message : "",
    err && typeof err === "object" ? String(/** @type {{ result?: unknown }} */ (err).result || "") : "",
    typeof err === "string" ? err : "",
  ].join("\n");
  return /provider instance ["']?cursor["']? is disabled/i.test(text);
}

/**
 * @param {any} read
 */
function pendingInput(read) {
  const count = Number(read?.thread?.pendingRequestCount ?? read?.pendingRequestCount ?? 0);
  return count > 0;
}

/**
 * @param {any} read
 */
function runIsLive(read) {
  const runs = read?.recentRuns || read?.runs || [];
  return runs.some((run) => {
    const status = String(run?.status || "").toLowerCase();
    return status === "running" || status === "in_progress";
  });
}

/**
 * @param {string} status
 */
function t3Kind(status) {
  const value = String(status || "").toLowerCase();
  if (value === "completed" || value === "finished" || value === "success") return "completed";
  if (value === "cancelled" || value === "canceled" || value === "interrupted") return "cancelled";
  if (value === "needs_input" || value === "needs-input") return "needs_input";
  return "failed";
}

/**
 * @param {any} waitResult
 * @param {any[]} items
 * @param {boolean} cancelled
 */
export function resultFromT3(waitResult, items, cancelled) {
  if (cancelled) {
    return { status: "error", t3Status: "cancelled", result: "" };
  }
  const code = String(
    waitResult?.error?.code || waitResult?.code || waitResult?.failure?.code || ""
  ).toLowerCase();
  let kind = t3Kind(waitResult?.status);
  if (pendingInput({ thread: { pendingRequestCount: waitResult?.pendingRequestCount } })) {
    kind = "needs_input";
  }
  if (/resource_exhausted|rate_limited|usage_limit/.test(code) || waitResult?.status === 429) {
    kind = "capacity";
  } else if (/unauth|invalid_api_key/.test(code) || code === "401") {
    kind = "auth";
  }
  // The wait payload is the turn's real final text. Activity items are a
  // window of the thread, oldest first, and the last assistant line in that
  // window is often an earlier status. Do not let that replace the final.
  let text = "";
  if (typeof waitResult?.output === "string" && waitResult.output.trim()) {
    text = waitResult.output;
  } else if (typeof waitResult?.result === "string" && waitResult.result.trim()) {
    text = waitResult.result;
  }
  if (!text) text = latestAssistantText(items);
  if (kind === "completed") {
    return { status: "finished", t3Status: "completed", result: text };
  }
  return { status: "error", t3Status: kind, result: text };
}

/**
 * The activity window often closes on an earlier status. The projection's
 * last send is the final line when it comes after that status. A wait
 * payload that is not one of those sends stays, since that text is the
 * turn's own final.
 * @param {string} current
 * @param {{ text?: string }[]} events
 */
export function finalTextAfterProjection(current, events) {
  const have = String(current || "").trim();
  /** @type {string[]} */
  const rows = [];
  for (const event of events || []) {
    const text = String(event?.text || "").trim();
    if (text) rows.push(text);
  }
  if (!rows.length) return have;
  const last = rows[rows.length - 1];
  if (!have || have === last) return have || last;
  if (have.length >= 80 && last.startsWith(have)) return last;
  const idx = rows.lastIndexOf(have);
  if (idx >= 0 && idx < rows.length - 1) return last;
  return have;
}

/** Rows a run writes before the model has said or done anything. */
const IDLE_ITEMS = new Set([
  "user_message",
  "error",
  "checkpoint",
  "reasoning",
  "notification",
  "system_notice",
  "handoff",
  "compaction",
]);

/**
 * True once the run answered or used a tool. An unknown row counts, so a turn
 * that may have acted is never offered again as if it had not. For a failed
 * run only: Claude Code's own error line is not an answer.
 * @param {any[]} items the rows of one run
 */
export function runDidWork(items) {
  return (items || []).some((item) => {
    if (!item?.type || IDLE_ITEMS.has(item.type)) return false;
    if (item.type !== "assistant_message") return true;
    return Boolean(String(item.text || "").trim()) && !isProviderErrorLine(item.text);
  });
}

/**
 * @param {any} waitResult
 * @param {any[]} items
 * @param {boolean} cancelled
 * @param {string} threadId
 * @param {boolean} [strictModel]
 * @param {number} [sentAt] when this run was sent. An earlier run's lines are
 *   not its answer, even when they say the same words.
 */
function settleTurnResult(waitResult, items, cancelled, threadId, strictModel = false, sentAt = 0) {
  const result = resultFromT3(waitResult, items, cancelled);
  if (strictModel && result.status === "error") {
    if (runDidWork(items)) result.started = true;
    if (isProviderErrorLine(result.result)) result.result = "";
    if (result.t3Status === "failed") {
      // T3 takes any setting when it is configured. A bad one fails the run.
      // The wait only says "failed", so the reason is read from the thread.
      const errors = (items || []).filter((item) => item?.type === "error");
      const last = errors.findLast((item) => item.status === "failed") || errors.at(-1);
      const said = String(last?.text || "");
      // T3 can cut the reason down to "the model returned an error". Claude
      // Code's own line, saved as an assistant row, still has it.
      const line = (items || []).findLast(
        (item) => item?.type === "assistant_message" && isProviderErrorLine(item.text)
      );
      const reasons = [said, String(line?.text || "")];
      const rejection = reasons.find(isModelRejection);
      if (rejection) {
        return { ...result, t3Status: "model_rejected", result: "", error: rejection };
      }
      // T3 puts this title on a usage or rate limit it recognized.
      if (last?.title === "Usage limit reached" || reasons.some(isModelUnavailable)) {
        return { ...result, t3Status: "capacity", error: said || reasons[1] };
      }
    }
  }
  if (cancelled || result.status !== "finished") return result;
  const events = loadT3ChatSendEvents(threadId).filter((row) => !(Date.parse(row.at) < sentAt));
  const text = finalTextAfterProjection(result.result, events);
  if (text === result.result) return result;
  return { ...result, result: text };
}

/**
 * Final text when the wait payload had none. A timed line beats an earlier
 * one that happens to sit last in a newest-first or partial window.
 * @param {any[]} items
 */
/**
 * Read a thread and fill in any item T3 cut at the default 500 chars.
 * @param {T3Client} t3
 * @param {Record<string, unknown>} args
 */
async function threadRead(t3, args) {
  const read = await t3.call("t3_thread_read", {
    maxCharsPerItem: T3_READ_CHARS,
    ...args,
  });
  const threadId = String(args.threadId || "");
  const items = Array.isArray(read?.items) ? read.items : [];
  for (const item of items) {
    if (!item || item.textTruncated !== true) continue;
    const itemId = String(item.id || item.itemId || "");
    if (!itemId || !threadId) continue;
    let text = String(item.text || "");
    let offset = item.nextTextOffset;
    for (let n = 0; n < 20 && item.textTruncated === true && offset != null; n++) {
      const more = await t3.call("t3_thread_read", {
        threadId,
        itemId,
        textOffset: offset,
        maxCharsPerItem: T3_READ_CHARS,
        runLimit: 1,
      });
      const piece =
        (more?.items || []).find(
          (row) => String(row?.id || row?.itemId || "") === itemId
        ) || more?.items?.[0];
      if (!piece) break;
      text += String(piece.text || "");
      if (piece.textTruncated !== true) {
        item.textTruncated = false;
        break;
      }
      offset = piece.nextTextOffset;
    }
    item.text = text;
  }
  return read;
}

/**
 * @param {any[]} items
 */
function latestAssistantText(items) {
  let best = "";
  let bestAt = -Infinity;
  let sawTime = false;
  for (const item of items || []) {
    if (item?.type !== "assistant_message" || assistantItemStillOpen(item) || !item.text) continue;
    const at = Date.parse(item.startedAt || item.at || "");
    if (Number.isFinite(at)) {
      sawTime = true;
      if (at >= bestAt) {
        bestAt = at;
        best = String(item.text);
      }
    } else if (!sawTime) {
      best = String(item.text);
    }
  }
  return best;
}

/**
 * Assistant lines and send_chat_message calls, oldest first.
 * Each row is the moment that text was sent, not when the transcript stored it.
 * @param {string} threadId
 * @param {string} [dbPath]
 * @returns {{ text: string, at: string }[]}
 */
export function loadT3ChatSendEvents(threadId, dbPath) {
  const id = String(threadId || "").trim();
  if (!id) return [];
  if (!dbPath && sendEventsForTests) return sendEventsForTests(id);
  const file = dbPath || join(T3_AGENT_HOME, "userdata", "statev2.sqlite");
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT type, payload_json
         FROM orchestration_v2_projection_turn_items
         WHERE thread_id = ? AND type IN ('assistant_message', 'dynamic_tool')
         ORDER BY ordinal ASC`
      )
      .all(id);
    /** @type {{ text: string, at: string }[]} */
    const events = [];
    for (const row of rows) {
      let payload;
      try {
        payload = JSON.parse(String(row.payload_json || ""));
      } catch {
        continue;
      }
      const at = String(payload?.startedAt || payload?.updatedAt || "");
      if (row.type === "assistant_message") {
        const text = String(payload?.text || "").trim();
        if (text && payload?.streaming !== true) events.push({ text, at });
      } else if (String(payload?.toolName || "").includes("send_chat_message")) {
        const text = String(payload?.input?.text || "").trim();
        if (text) events.push({ text, at });
      }
    }
    return events;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * @param {any} item
 */
function activityItemId(item) {
  return String(item?.id || item?.itemId || "");
}

/**
 * T3 activity rows use itemId, and a live reply often has no streaming
 * flag. status running is the same unfinished line.
 * @param {any} item
 */
function assistantItemStillOpen(item) {
  if (item?.streaming === true) return true;
  const status = String(item?.status || "").toLowerCase();
  return status === "running" || status === "in_progress";
}

/**
 * @param {any} item
 */
function mapActivityItem(item) {
  if (!item || typeof item !== "object") return null;
  if (item.type === "assistant_message" && item.text && !assistantItemStillOpen(item)) {
    const startedAt = item.startedAt || item.at || "";
    return {
      type: "assistant",
      startedAt: startedAt ? String(startedAt) : "",
      message: { content: [{ type: "text", text: String(item.text) }] },
    };
  }
  if (item.type === "command_execution") {
    const status = String(item.status || "").toLowerCase() === "completed" ? "completed" : "running";
    return { type: "tool_call", name: "Shell", status };
  }
  if (item.type === "dynamic_tool") {
    const status = String(item.status || "").toLowerCase() === "completed" ? "completed" : "running";
    return {
      type: "tool_call",
      name: String(item.toolName || item.name || "tool"),
      status,
    };
  }
  return null;
}

/**
 * @param {string} threadId
 * @param {T3Client} t3
 */
async function interruptAndWait(threadId, t3) {
  await t3.call("t3_thread_interrupt", {
    threadId,
    stop: true,
    reason: "worker queue",
  });
  for (let i = 0; i < 30; i++) {
    const read = await threadRead(t3, {
      threadId,
      view: "activity",
      limit: 5,
      runLimit: 1,
    });
    if (!runIsLive(read)) return 1;
    const waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 1000 });
    if (!waited?.timedOut && !runIsLive({ recentRuns: [waited] })) return 1;
  }
  throw new Error(`thread ${threadId} still running after interrupt`);
}

/**
 * @param {string} threadId
 * @param {T3Client} t3
 */
async function unarchive(threadId, t3) {
  try {
    await t3.call("t3_thread_organize", { threadId, action: "unarchive" });
  } catch {
    /* already active */
  }
}

/**
 * ok: archived, or already archived.
 * children: a delegate is still running. That is not a finished turn.
 * other: archive failed for a different reason.
 * @param {string} threadId
 * @param {T3Client} t3
 * @returns {Promise<"ok"|"children"|"other">}
 */
async function archive(threadId, t3) {
  try {
    await t3.call("t3_thread_organize", { threadId, action: "archive" });
    return "ok";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/already archived/i.test(message)) return "ok";
    if (/running delegated tasks/i.test(message)) return "children";
    console.warn("[t3] archive", message);
    return "other";
  }
}

/**
 * @param {string} threadId
 * @param {T3Client} t3
 */
async function archiveOrWarn(threadId, t3) {
  const kind = await archive(threadId, t3);
  if (kind === "children") {
    console.warn("[t3] archive refused, delegated tasks still running", threadId);
  }
  return kind;
}

/**
 * @param {any} item
 */
function activityRole(item) {
  const type = String(item?.type || "").toLowerCase();
  const role = String(item?.role || "").toLowerCase();
  if (role === "user" || type === "user" || type === "user_message") return "user";
  if (role === "assistant" || type === "assistant_message" || type === "assistant") return "assistant";
  return "";
}

/**
 * @param {any} item
 */
function activityText(item) {
  if (typeof item?.text === "string") return item.text;
  if (typeof item?.message === "string") return item.message;
  if (typeof item?.content === "string") return item.content;
  if (Array.isArray(item?.content)) {
    return item.content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
  }
  return "";
}

/**
 * @param {string} text
 * @returns {{ key: string, text: string }|null}
 */
function delegateCompletionFromText(text) {
  const raw = String(text || "").trim();
  if (!/^Delegated task\b/i.test(raw)) return null;
  if (!/\[(completed|failed|canceled|cancelled|error)\]/i.test(raw)) return null;
  const id = raw.match(/child thread\s+(\S+)/i);
  return { key: id ? id[1] : raw.slice(0, 160), text: raw.slice(0, 8000) };
}

/**
 * The newest delegate result the parent has not answered yet.
 * @param {any[]|undefined|null} items
 * @param {Set<string>|undefined|null} prompted
 * @returns {{ key: string, text: string }|null}
 */
export function unansweredDelegateCompletion(items, prompted) {
  const rows = (items || []).map((item, index) => ({
    item,
    index,
    at: Date.parse(item?.startedAt || item?.createdAt || item?.at || item?.updatedAt || ""),
  }));
  const ordered = rows.some((row) => Number.isFinite(row.at))
    ? [...rows].sort((a, b) => a.at - b.at || a.index - b.index)
    : rows;
  let lastAssistant = -1;
  /** @type {{ key: string, text: string }|null} */
  let lastCompletion = null;
  let completionAt = -1;
  for (let order = 0; order < ordered.length; order++) {
    const role = activityRole(ordered[order].item);
    if (role === "assistant") lastAssistant = order;
    if (role !== "user") continue;
    const found = delegateCompletionFromText(activityText(ordered[order].item));
    if (!found) continue;
    lastCompletion = found;
    completionAt = order;
  }
  if (!lastCompletion || completionAt < lastAssistant) return null;
  if (prompted && prompted.has(lastCompletion.key)) return null;
  return lastCompletion;
}

/**
 * The latest assistant line already says this result, so a follow-up must
 * not ask for another bubble.
 * @param {string} latest
 * @param {string} text
 */
export function transcriptAlreadyHasLine(latest, text) {
  const have = String(latest || "").trim();
  const next = String(text || "").trim();
  if (!have || !next) return false;
  if (have === next) return true;
  if (have.includes(next)) return true;
  if (next.includes(have) && have.length >= 40) return true;
  return false;
}

/**
 * Follow-up the worker sends on the same thread. The model sends any chat
 * reply itself. This text is not a Teams post. A result already written as
 * the latest assistant line is already in the web and app transcript.
 * @param {string} resultText
 * @param {string} [latestAssistant]
 */
export function delegateContinuationPrompt(resultText, latestAssistant = "") {
  const result = String(resultText || "").trim();
  const latest = String(latestAssistant || "").trim();
  if (transcriptAlreadyHasLine(latest, result)) {
    return [
      "A delegated task finished. Keep going in this same thread only if the asked-for work is not done.",
      "The result is already the latest assistant line in this transcript. Web and the app are one thread. That line is already delivered. Do not send it again.",
      "",
      "Result:",
      result,
    ].join("\n");
  }
  return [
    "A delegated task finished. Keep going in this same thread until the asked-for work is done.",
    "The result is below. If a reply still belongs in the chat and the latest assistant line does not already say it, send it yourself.",
    "A status already in this transcript is already delivered. Do not send another bubble that repeats it.",
    "",
    "Result:",
    result,
  ].join("\n");
}

/**
 * @param {string} threadId
 * @param {T3Client} t3
 * @param {any} read
 * @param {Set<string>} prompted
 * @returns {Promise<"prompted"|"live"|"none">}
 */
async function promptForDelegate(threadId, t3, read, prompted) {
  if (runIsLive(read) || pendingInput(read)) return "none";
  if (!unansweredDelegateCompletion(read?.items, prompted)) return "none";
  const again = await threadRead(t3, {
    threadId,
    view: "activity",
    limit: 200,
    runLimit: 1,
  });
  if (runIsLive(again) || pendingInput(again)) return "live";
  const still = unansweredDelegateCompletion(again?.items, prompted);
  if (!still) return "none";
  await t3.call("t3_thread_send", {
    threadId,
    message: delegateContinuationPrompt(still.text, latestAssistantText(again?.items)),
    mode: "auto",
    clientRequestId: randomUUID(),
  });
  prompted.add(still.key);
  delegateHoldHook?.(threadId);
  return "prompted";
}

function noteDelegateHold(threadId) {
  delegateHoldHook?.(threadId);
}

/**
 * Stay here until archive succeeds. A refusal because delegates are still
 * running is not the end of the turn. A later parent run can still finish
 * the reply, and that text replaces the earlier one. When a delegate result
 * is sitting and the parent is idle, prompt that same thread to continue.
 * @param {string} threadId
 * @param {T3Client} t3
 * @param {{
 *   stopped?: () => boolean,
 *   onRead?: (read: any) => void,
 *   onWait?: (waited: any) => void,
 * }} [hooks]
 * @returns {Promise<"ok"|"other"|"stopped">}
 */
async function archiveWhenIdle(threadId, t3, hooks = {}) {
  let announced = false;
  const prompted = new Set();
  while (!hooks.stopped?.()) {
    let read;
    try {
      read = await threadRead(t3, {
        threadId,
        view: "activity",
        limit: 200,
        runLimit: 1,
      });
    } catch (err) {
      console.warn("[t3] archive", err instanceof Error ? err.message : err);
      return "other";
    }
    hooks.onRead?.(read);
    if (runIsLive(read)) {
      let waited;
      try {
        waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 2000 });
      } catch (err) {
        console.warn("[t3] archive", err instanceof Error ? err.message : err);
        return "other";
      }
      hooks.onWait?.(waited);
      if (turnFinished(waited)) {
        try {
          const tail = await threadRead(t3, {
            threadId,
            view: "activity",
            limit: 200,
            runLimit: 1,
          });
          hooks.onRead?.(tail);
        } catch (err) {
          console.warn("[t3] archive", err instanceof Error ? err.message : err);
          return "other";
        }
      }
      continue;
    }
    const promptedKind = await promptForDelegate(threadId, t3, read, prompted);
    if (promptedKind === "prompted" || promptedKind === "live") continue;
    const kind = await archive(threadId, t3);
    if (kind !== "children") return kind === "ok" ? "ok" : "other";
    noteDelegateHold(threadId);
    if (!announced) {
      console.warn("[t3] archive refused, delegated tasks still running", threadId);
      announced = true;
    }
    await new Promise((resolve) => setTimeout(resolve, delegatePollMs));
  }
  return "stopped";
}

/**
 * @param {{
 *   threadId: string,
 *   client: T3Client,
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 * }} opts
 */
function createHandle(opts) {
  const { threadId, client: t3, cwd } = opts;
  const handle = {
    agentId: threadId,
    runtime: "t3",
    cwd,
    /**
     * @param {unknown} payload
     * @param {{
     *   model?: { id: string, params?: { id: string, value: string }[] },
     *   role?: string,
     *   strictModel?: boolean,
     *   local?: { customTools?: Record<string, object>, allowCua?: boolean },
     *   subagentLimits?: string,
     *   person?: string,
     * }} [sendOpts] strictModel: a person picked this model. A turn that cannot
     *   be put on it fails and is not tried again. person: whose turn it is, for
     *   the usage page.
     */
    async send(payload, sendOpts = {}) {
      const read = await threadRead(t3, {
        threadId,
        view: "activity",
        limit: 200,
        runLimit: 3,
      });
      if (threadIsMissing(read)) {
        throw new Error(`resume failed for ${threadId}`);
      }
      if (pendingInput(read)) throw new ThreadNeedsInputError(threadId);
      if (t3ThreadNeedsClaudeMigration(read)) {
        throw new Error(
          `resume failed for ${threadId}: provider ${t3ThreadProviderId(read)}`
        );
      }
      if (runIsLive(read)) await interruptAndWait(threadId, t3);
      await unarchive(threadId, t3);
      if (sendOpts.model?.id) {
        try {
          await t3.call("t3_thread_configure", {
            threadId,
            modelSelection: t3ModelSelection(sendOpts.model),
          });
        } catch (err) {
          console.warn("[t3] configure", err instanceof Error ? err.message : err);
          if (sendOpts.strictModel) {
            // A tool error is a no. Anything else is T3 out of reach.
            if (err?.t3Status === "failed") err.t3Status = "model_rejected";
            throw err;
          }
        }
      }

      const tools = sendOpts.local?.customTools;
      const allowCua = sendOpts.local?.allowCua === true;
      const hasTools = tools && Object.keys(tools).length > 0;
      const ticket = hasTools || allowCua ? openToolTurn({ tools, allowCua }) : "";
      let text = ensureReplyStyle(
        typeof payload === "string" ? payload : String(payload?.text || "")
      );
      if (ticket) {
        const names = toolNamesForTicket(ticket);
        text = [
          `Custom tool ticket ${ticket}.`,
          `Pass ticket on every custom tool call. This turn may call: ${names.join(", ") || "none"}.`,
          "Ask in the normal chat bubble. Do not raise a T3 question.",
          "",
          text,
        ].join("\n");
      }
      if (payload && typeof payload === "object" && Array.isArray(payload.images) && payload.images.length) {
        text += `\n\n${payload.images.length} image attachment(s) are on disk at the paths above.`;
      }

      // The run before this one has stopped, so its subagents keep what they had.
      saveSubagentLimits(threadId, sendOpts.subagentLimits);

      const role = String(sendOpts.role || "");
      const sentAt = Date.now();
      await noteTurn({ thread: threadId, person: sendOpts.person, at: sentAt });
      await t3.call("t3_thread_send", {
        threadId,
        message: text,
        mode: "auto",
        clientRequestId: randomUUID(),
      });

      const priorIds = (read?.items || [])
        .filter((item) => item?.type === "assistant_message")
        .map((item) => activityItemId(item))
        .filter(Boolean);
      return createRun({
        threadId,
        client: t3,
        role,
        ticket,
        priorIds,
        sentAt,
        strictModel: sendOpts.strictModel === true,
      });
    },
    /**
     * Attach to a thread that already has delegates. Does not send first,
     * and does not interrupt a run that is already going.
     */
    async watch() {
      return createRun({ threadId, client: t3, role: "", ticket: "", watchOnly: true });
    },
    async close() {
      await archiveOrWarn(threadId, t3);
    },
    async [Symbol.asyncDispose]() {
      await handle.close();
    },
  };
  return handle;
}

/**
 * @param {{ threadId: string, client: T3Client, role: string, ticket: string, watchOnly?: boolean, priorIds?: string[], sentAt?: number, strictModel?: boolean }} opts
 */
function createRun(opts) {
  const { threadId, client: t3, role, ticket } = opts;
  const watchOnly = opts.watchOnly === true;
  const priorIds = Array.isArray(opts.priorIds) ? opts.priorIds : [];
  /** @type {any[]} */
  const queue = [];
  let notify = () => {};
  let closed = false;
  let cancelled = false;
  /** @type {any} */
  let finalWait = null;
  /** @type {any[]} */
  let lastItems = [];
  /** An error line in the chat's own voice. Shown only if the run goes on. @type {any} */
  let heldLine = null;
  const seen = new Set(priorIds);

  function wake() {
    const fn = notify;
    notify = () => {};
    fn();
  }

  /**
   * Queue new activity rows. The final assistant line is written as the
   * run completes, so a read that started earlier does not have it.
   * @param {any} read
   * @returns {Promise<boolean>} true when this run must stop
   */
  async function takeActivity(read) {
    lastItems = read?.items || lastItems;
    for (const item of lastItems) {
      // A streaming row is replaced by the finished line under the same id.
      if (item?.type === "assistant_message" && assistantItemStillOpen(item)) continue;
      const id = activityItemId(item);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const event = mapActivityItem(item);
      if (!event) continue;
      if (heldLine) queue.push(heldLine);
      heldLine = null;
      if (opts.strictModel && event.type === "assistant" && isProviderErrorLine(item.text)) {
        heldLine = event;
        continue;
      }
      queue.push(event);
      wake();
      if (
        role === "orchestrator" &&
        event.type === "tool_call" &&
        event.status === "running" &&
        !orchestratorToolAllowed(event.name)
      ) {
        cancelled = true;
        await interruptAndWait(threadId, t3);
        closed = true;
        wake();
        return true;
      }
    }
    return false;
  }

  const prompted = new Set();

  async function readActivity() {
    return threadRead(t3, {
      threadId,
      view: "activity",
      limit: 200,
      runLimit: 1,
    });
  }

  /**
   * After the parent run returns, stay until no delegate is still active.
   * An unanswered delegate result starts another model turn on this thread.
   * @returns {Promise<"stop"|"done"|"live"|"prompted"|"children">}
   */
  async function considerDelegates() {
    const read = await readActivity();
    if (await takeActivity(read)) return "stop";
    if (pendingInput(read)) {
      finalWait = { ...(finalWait || {}), status: "needs_input" };
      return "done";
    }
    if (runIsLive(read)) return "live";
    const promptedKind = await promptForDelegate(threadId, t3, read, prompted);
    if (promptedKind === "prompted") return "prompted";
    if (promptedKind === "live") return "live";
    const kind = await archive(threadId, t3);
    if (kind === "children") {
      noteDelegateHold(threadId);
      return "children";
    }
    return "done";
  }

  const pump = (async () => {
    try {
      let follow = watchOnly;
      while (!closed) {
        if (follow) {
          const next = await considerDelegates();
          if (next === "stop") return;
          if (next === "done") {
            closed = true;
            wake();
            return;
          }
          if (next === "children") {
            await new Promise((resolve) => setTimeout(resolve, delegatePollMs));
            continue;
          }
          follow = false;
          continue;
        }
        const read = await readActivity();
        if (await takeActivity(read)) return;
        const waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 2000 });
        if (turnFinished(waited)) {
          finalWait = waited;
          if (pendingInput(waited) || String(waited.status || "") === "needs_input") {
            finalWait = { ...(waited || {}), status: "needs_input" };
          }
          // Read again before deciding the turn is over. Otherwise the final
          // line stays in the thread until the next send.
          const tail = await readActivity();
          if (await takeActivity(tail)) return;
          if (heldLine && t3Kind(finalWait.status) === "completed") queue.push(heldLine);
          heldLine = null;
          follow = true;
          continue;
        }
        if (!waited?.timedOut) await new Promise((resolve) => setTimeout(resolve, 200));
      }
    } catch (err) {
      finalWait = {
        status: "failed",
        error: { code: err?.t3Status === "auth" ? "unauthenticated" : "" },
        message: err instanceof Error ? err.message : String(err),
      };
      closed = true;
      wake();
    }
  })();

  return {
    id: threadId,
    async *stream() {
      while (true) {
        while (queue.length) yield queue.shift();
        if (closed) return;
        await new Promise((resolve) => {
          notify = resolve;
          if (closed || queue.length) wake();
        });
      }
    },
    async wait() {
      await pump;
      if (ticket) closeToolTurn(ticket);
      if (cancelled || finalWait?.status === "failed") await archiveOrWarn(threadId, t3);
      return settleTurnResult(finalWait, lastItems, cancelled, threadId, opts.strictModel, opts.sentAt);
    },
    async cancel() {
      cancelled = true;
      closed = true;
      notify();
      await interruptAndWait(threadId, t3).catch(() => {});
      if (ticket) closeToolTurn(ticket);
      await archiveOrWarn(threadId, t3);
    },
  };
}

/**
 * Called by the agent worker at boot. The worker is the long-lived owner of the
 * tools port and its bearer token. Binding lazily on the first chat left the
 * port free after a restart, so another process could take it and register its
 * own token.
 */
export async function hostAgentTools() {
  if (agentRuntime() !== "t3") return null;
  const t3 = client();
  const projectId = await ensureProject(t3, join(dirname(fileURLToPath(import.meta.url)), ".."));
  await ensureToolsRegistered(t3, projectId);
  return { projectId, external: agentToolsHostedElsewhere() };
}

/**
 * @param {{
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 *   role?: string,
 * }} opts
 */
export async function createT3LocalAgent({ model, cwd }) {
  const t3 = client();
  const projectId = await ensureProject(t3, cwd);
  await ensureToolsRegistered(t3, projectId);
  const launched = await t3.call("t3_thread_launch", {
    projectId,
    title: "Personal Agent",
    modelSelection: t3ModelSelection(model),
    runtimeMode: "full-access",
    workspaceStrategy: { type: "root" },
    clientRequestId: randomUUID(),
  });
  const threadId = threadIdFromLaunch(launched);
  if (!threadId) throw new Error("t3 launch returned no thread id");
  return createHandle({ threadId, client: t3, model, cwd });
}

/**
 * @param {{
 *   agentId: string,
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 * }} opts
 */
export async function resumeT3LocalAgent({ agentId, model, cwd }) {
  const id = String(agentId || "").trim();
  if (!id) throw new Error("agentId is required");
  const t3 = client();
  let read;
  try {
    read = await threadRead(t3, {
      threadId: id,
      view: "messages",
      limit: 1,
      runLimit: 1,
    });
  } catch (err) {
    const error = new Error(`resume failed for ${id}`);
    error.cause = err;
    throw error;
  }
  if (threadIsMissing(read)) {
    throw new Error(`resume failed for ${id}`);
  }
  if (t3ThreadNeedsClaudeMigration(read)) {
    throw new Error(`resume failed for ${id}: provider ${t3ThreadProviderId(read)}`);
  }
  const projectId = await ensureProject(t3, cwd);
  await ensureToolsRegistered(t3, projectId);
  return createHandle({ threadId: id, client: t3, model, cwd });
}

/**
 * One-shot prompt. No custom tools. Archive when the turn ends.
 * @param {string} prompt
 * @param {{ model: { id: string, params?: { id: string, value: string }[] }, cwd?: string, person?: string }} opts
 */
export async function t3OneShotPrompt(prompt, opts) {
  const t3 = client();
  const cwd = opts.cwd || process.cwd();
  const projectId = await ensureProject(t3, cwd);
  const sentAt = Date.now();
  const launched = await t3.call("t3_thread_launch", {
    projectId,
    title: "Scheduled agent",
    message: String(prompt || ""),
    modelSelection: t3ModelSelection(opts.model),
    runtimeMode: "full-access",
    workspaceStrategy: { type: "root" },
    clientRequestId: randomUUID(),
  });
  const threadId = threadIdFromLaunch(launched);
  if (!threadId) throw new Error("t3 launch returned no thread id");
  await noteTurn({ thread: threadId, person: opts.person, at: sentAt });
  /** @type {any[]} */
  let items = [];
  /** @type {any} */
  let waited = null;
  for (let i = 0; i < 2000; i++) {
    const read = await threadRead(t3, {
      threadId,
      view: "activity",
      limit: 30,
      runLimit: 1,
    });
    items = read?.items || items;
    if (pendingInput(read)) {
      waited = { status: "needs_input" };
      break;
    }
    waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 20000 });
    if (!turnFinished(waited)) continue;
    const tail = await threadRead(t3, {
      threadId,
      view: "activity",
      limit: 200,
      runLimit: 1,
    });
    items = tail?.items || items;
    if (pendingInput(waited)) waited = { ...waited, status: "needs_input" };
    break;
  }
  await archiveWhenIdle(threadId, t3, {
    onRead(read) {
      if (Array.isArray(read?.items) && read.items.length) items = read.items;
    },
    onWait(next) {
      if (!turnFinished(next)) return;
      waited = next;
      if (pendingInput(next) || String(next.status || "") === "needs_input") {
        waited = { ...next, status: "needs_input" };
      }
    },
  });
  return settleTurnResult(waited, items, false, threadId);
}

/** @type {((prompt: string, opts: { model: { id: string, params?: { id: string, value: string }[] }, cwd?: string }) => Promise<{ status: string, result: string }>)|null} */
let oneShotForTests = null;

/**
 * @param {typeof oneShotForTests} fn
 */
export function setT3OneShotForTests(fn) {
  oneShotForTests = fn;
}

/**
 * Short product jobs: Haiku 5.5 medium on the T3 Claude provider.
 * @param {string} prompt
 * @param {{ model?: { id: string, params?: { id: string, value: string }[] }, cwd?: string, person?: string }} [opts]
 */
export async function t3ClaudeText(prompt, opts = {}) {
  const model = opts.model || HAIKU_MEDIUM_SPEC;
  const run = oneShotForTests || t3OneShotPrompt;
  const outcome = await run(String(prompt || ""), {
    model,
    cwd: opts.cwd || join(dirname(fileURLToPath(import.meta.url)), ".."),
    ...(opts.person ? { person: opts.person } : {}),
  });
  if (String(outcome?.status || "") !== "finished") {
    throw new Error(outcome?.result || "T3 Claude turn failed");
  }
  return String(outcome?.result || "");
}

/**
 * @param {string} threadId
 */
/**
 * In-memory T3 server for tests. No port 4773.
 * @param {{ cwd?: string, seesToolCalls?: boolean }} [opts]
 */
export function createMemoryT3Client(opts = {}) {
  const cwd = opts.cwd || "/tmp";
  /** @type {Map<string, any>} */
  const threads = new Map();
  /** @type {{ name: string, args: Record<string, unknown> }[]} */
  const calls = [];
  let n = 0;
  return {
    seesToolCalls: opts.seesToolCalls !== false,
    registerTools: false,
    threads,
    calls,
    /**
     * @param {string} name
     * @param {Record<string, unknown>} args
     */
    async call(name, args) {
      calls.push({ name, args });
      if (name === "t3_project_list") {
        return { projects: [{ projectId: "proj", workspaceRoot: cwd }] };
      }
      if (name === "t3_project_create") return { projectId: "proj" };
      if (name === "t3_mcp_server_update") return { ok: true };
      if (name === "t3_thread_configure") return { ok: true };
      if (name === "t3_thread_launch") {
        const id = `thread-${++n}`;
        threads.set(id, {
          pending: 0,
          running: false,
          items: [],
          status: "completed",
          result: "hello",
          providerInstanceId: String(args?.modelSelection?.instanceId || "claudeAgent"),
        });
        return { threadId: id };
      }
      if (name === "t3_thread_read") {
        const thread = threads.get(String(args.threadId || ""));
        if (!thread) return { missing: true };
        return {
          thread: {
            id: args.threadId,
            pendingRequestCount: thread.pending,
            providerInstanceId: thread.providerInstanceId || "claudeAgent",
          },
          recentRuns: thread.running ? [{ status: "running", runId: "run-1" }] : [],
          items: thread.items,
        };
      }
      if (name === "t3_thread_send") {
        const thread = threads.get(String(args.threadId || ""));
        if (thread?.providerInstanceId === "cursor") {
          const err = new Error(
            'Provider instance "cursor" is disabled for project test.'
          );
          err.t3Status = "failed";
          throw err;
        }
        if (thread) thread.lastMessage = args.message;
        return { ok: true };
      }
      if (name === "t3_thread_wait") {
        const thread = threads.get(String(args.threadId || ""));
        if (!thread || thread.running) return { timedOut: true, status: "running" };
        return {
          timedOut: false,
          status: thread.status,
          output: thread.result,
        };
      }
      if (name === "t3_thread_interrupt") {
        const thread = threads.get(String(args.threadId || ""));
        if (thread) thread.running = false;
        return { ok: true };
      }
      if (name === "t3_thread_organize") return { ok: true };
      throw new Error(`unexpected t3 call ${name}`);
    },
  };
}

/**
 * True when the parent thread has a model run in progress.
 * @param {string} threadId
 */
export async function t3ThreadHasLiveRun(threadId) {
  const id = String(threadId || "").trim();
  if (!id) return false;
  try {
    const read = await threadRead(client(), {
      threadId: id,
      view: "activity",
      limit: 5,
      runLimit: 1,
    });
    return runIsLive(read);
  } catch {
    return false;
  }
}

export async function interruptT3Thread(threadId) {
  const id = String(threadId || "").trim();
  if (!id) return 0;
  try {
    return await interruptAndWait(id, client());
  } catch (err) {
    console.warn("[t3] interrupt", err instanceof Error ? err.message : err);
    return 0;
  }
}
