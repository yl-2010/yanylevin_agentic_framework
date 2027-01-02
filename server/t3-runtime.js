/**
 * T3 Code driver for the Personal Agent worker.
 * Talks to the agent-home server at 127.0.0.1:4773 (T3CODE_HOME ~/.t3-agent).
 * Never the desktop home ~/.t3 on port 3773.
 * Calls are async HTTP. The worker keeps serving custom tools while a turn runs.
 *
 * Every turn and scheduled job runs on the T3 Claude provider. There is no
 * other runtime to fall back to. A router turn that starts a shell
 * (command_execution) is stopped with t3_thread_interrupt.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { routerToolAllowed } from "./agent-mail.js";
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
import { isModelRejection, isModelUnavailable, isProviderErrorLine, isSafeguardStop } from "./model-rejection.js";
import { personFromEmail } from "./usage-log.js";
import { noteTurn } from "./usage-people.js";
import { askersText } from "./message-sender.js";
import { saveVaultAccess } from "./vault-access.js";
import { IN_TEST } from "./in-test.js";

export const T3_AGENT_HOME = process.env.T3_AGENT_HOME || "/Users/you/.t3-agent";
export const T3_AGENT_ORIGIN = process.env.T3_AGENT_ORIGIN || "http://127.0.0.1:4773";
export const T3_PROVIDER_ID = "claudeAgent";

const OPTION_TO_T3 = {
  reasoning_effort: "effort",
  effort: "effort",
};

/** Stored params the Claude provider does not accept, and fast mode, which is never requested. */
const DROPPED_PARAMS = new Set(["cyber", "context", "contextWindow", "fast", "fastMode"]);

/** T3 cuts each item at 500 chars unless the read asks for more. Max is 20000. */
const T3_READ_CHARS = 20000;

/** @type {import("./t3-runtime.js").T3Client|null} */
let testClient = null;
/** @type {((threadId: string) => { text: string, at: string }[])|null} */
let sendEventsForTests = null;
/** @type {((threadId: string) => string[])|null} */
let atWorkForTests = null;
/** @type {((threadId: string) => any[])|null} */
let awaitedForTests = null;
/** How long to wait before asking again whether delegated tasks are still running. */
let delegatePollMs = 2000;
/** T3 out of reach for this long while only subagents are left. They run inside T3. */
const T3_LOST_MS = 5 * 60 * 1000;
let t3LostMs = T3_LOST_MS;
/** How long a new message may wait for the main agent to read it. See steerOrInterrupt. */
const STEER_READ_MS = 10_000;
let steerReadMs = STEER_READ_MS;
/** @type {((threadId: string) => void)|null} */
let delegateHoldHook = null;
/** @type {Promise<string>|null} */
let projectPromise = null;
let projectCwd = "";
let toolsRegisteredFor = "";

/**
 * @typedef {{
 *   registerTools?: boolean,
 *   call: (name: string, args: Record<string, unknown>) => Promise<any>,
 * }} T3Client
 */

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

/** @param {number|null|undefined} ms */
export function setT3LostForTests(ms) {
  t3LostMs = ms == null ? T3_LOST_MS : ms;
}

/** @param {((threadId: string) => string[])|null} fn */
export function setT3AtWorkForTests(fn) {
  atWorkForTests = fn;
}

/** @param {((threadId: string) => any[])|null} fn */
export function setT3AwaitedForTests(fn) {
  awaitedForTests = fn;
}

/** @param {number|null|undefined} ms */
export function setT3SteerReadForTests(ms) {
  steerReadMs = ms == null ? STEER_READ_MS : ms;
}

/**
 * Fired when a turn is still holding because a subagent or an awaited command
 * has not finished, and when needsPerson() of such a turn changes. The worker
 * uses it to remember the session across a restart, and to tell its clients.
 * @param {((threadId: string) => void)|null} fn
 */
export function setT3DelegateHoldHook(fn) {
  delegateHoldHook = fn;
}

/**
 * ModelSelection for the T3 Claude provider. Option ids are the names
 * that provider accepts. Model ids are unchanged.
 * @param {{ id: string, params?: { id: string, value: string }[] }} model
 */
export function t3ModelSelection(model) {
  const spec = normalizeClaudeModelSpec(model) || model;
  /** @type {Record<string, string>} */
  const options = {};
  for (const param of spec?.params || []) {
    if (DROPPED_PARAMS.has(param.id)) continue;
    options[OPTION_TO_T3[param.id] || param.id] = param.value;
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
   * @param {boolean} [refused] the question came from a safeguard stop
   */
  constructor(threadId, refused = false) {
    super(`Thread ${threadId} is waiting for an answer`);
    this.name = "ThreadNeedsInput";
    this.t3Status = refused ? "refused" : "needs_input";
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

/** What T3 says to a session from before it restarted. It has not run the call. */
const SESSION_GONE_RE = /unknown or expired mcp-session-id/i;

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

  async function openSession() {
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

  return {
    registerTools: true,
    /**
     * @param {string} name
     * @param {Record<string, unknown>} args
     */
    async call(name, args) {
      if (!auth?.session) await openSession();
      const send = () =>
        post({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
      const body = await send().catch(async (err) => {
        if (!SESSION_GONE_RE.test(String(err?.message))) throw err;
        if (auth) auth.session = "";
        await openSession();
        return send();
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
  if (IN_TEST) {
    throw Object.assign(new Error("a test has no T3. Use setT3ClientForTests or setLocalAgentFactoryForTests"), {
      isRetryable: false,
    });
  }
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
    // Stopped from T3 itself, or cut off when T3 restarted.
    status === "interrupted" ||
    status === "rolled_back" ||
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
    // The list comes in pages, and creating a folder T3 already has is an error.
    for (let cursor; cursor !== null; ) {
      const listed = await t3.call("t3_project_list", cursor ? { cursor } : {});
      const existing = projectIdFromList(listed, cwd);
      if (existing) return existing;
      cursor = listed?.nextCursor || null;
    }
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
 * Ids in chats saved before T3, when agents ran on the Cursor SDK. T3 thread ids
 * look like mcp:launch:…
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
 * Claude Code asks this when a safeguard stopped the request: whether to go on
 * with another model.
 */
const SAFEGUARD_QUESTION = '"source":"refusal_fallback_preference"';

/** @param {any} item */
function isQuestionTool(item) {
  return item?.type === "dynamic_tool" && item.toolName === "AskUserQuestion";
}

/**
 * T3 holds a question, and no chat shows it, so the run would wait forever.
 * Stop the run, which also takes the question back.
 * @param {string} threadId
 * @param {T3Client} t3
 * @param {any} read the read that has the question
 * @returns {Promise<{ status: string, refused: boolean }>} refused: a safeguard stopped the request
 */
async function stopAtQuestion(threadId, t3, read) {
  const refused = (read?.items || []).some(
    (item) => isQuestionTool(item) && item.status === "running" && String(item.text || "").includes(SAFEGUARD_QUESTION)
  );
  console.warn(`[t3] stopped at ${refused ? "a safeguard" : "a question nobody can see"}`, threadId);
  await interruptAndWait(threadId, t3).catch((err) => {
    console.warn("[t3] stop at a question", err instanceof Error ? err.message : err);
  });
  return { status: "needs_input", refused };
}

/**
 * @param {any} read
 */
function runIsLive(read) {
  const runs = read?.recentRuns || read?.runs || [];
  return runs.some((run) => LIVE_RUN.has(String(run?.status || "").toLowerCase()));
}

/** A run T3 starts by itself when a subagent reports is "starting" for a moment. */
const LIVE_RUN = new Set(["queued", "preparing", "starting", "running", "in_progress"]);

/**
 * What T3 still has at work on this thread whose end wakes the main agent. That
 * is each subagent: T3's delegates, Claude's own background ones, and the ones
 * those started. It is also each command the agent waits for. T3 marks those as
 * awaited when the agent calls t3_background_wait, and takes the mark off with
 * waiting=false. Any other command does not count, because a dev server never
 * ends.
 * @param {any} read
 * @returns {any[]}
 */
function awaitedWork(read) {
  const tasks = read?.thread?.pendingBackgroundTasks || read?.pendingBackgroundTasks || [];
  return tasks.filter((task) => task?.kind === "subagent" || task?.awaited === true);
}

/** @param {any} read */
function workLeft(read) {
  return awaitedWork(read).length > 0;
}

/**
 * The commands this thread's agent waits for, from T3's own table. A read
 * leaves out needsUserAction, and has no commands at all during a run.
 * @param {string} threadId
 * @returns {{ taskId: string, description?: string, needsUserAction?: boolean }[]}
 */
function awaitedCommands(threadId) {
  if (awaitedForTests) return awaitedForTests(threadId);
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(join(T3_AGENT_HOME, "userdata", "statev2.sqlite"), { readOnly: true });
    return db
      .prepare(
        `SELECT json_extract(payload_json, '$.pendingBackgroundTasks') AS tasks
         FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?`
      )
      .all(threadId)
      .flatMap((row) => JSON.parse(String(row.tasks || "[]")))
      .filter((task) => task?.awaited === true && task.kind !== "subagent");
  } catch (err) {
    console.warn("[t3] awaited commands", err instanceof Error ? err.message : err);
    return [];
  } finally {
    db?.close();
  }
}

/** @param {any} run @param {number} since */
function runSentSince(run, since) {
  return Date.parse(run?.requestedAt || run?.startedAt || "") >= since;
}

/**
 * The first message this thread got since then, as T3's item id. A message for
 * an agent that is at work starts no run of its own.
 * @param {string} threadId
 * @param {number} since
 */
function steeredMessage(threadId, since) {
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(join(T3_AGENT_HOME, "userdata", "statev2.sqlite"), { readOnly: true });
    const rows = db
      .prepare(
        `SELECT payload_json FROM orchestration_v2_projection_turn_items
         WHERE thread_id = ? AND type = 'user_message' ORDER BY ordinal ASC`
      )
      .all(threadId)
      .map((row) => JSON.parse(String(row.payload_json)));
    return String(rows.find((item) => Date.parse(item.startedAt || "") >= since)?.id || "");
  } catch (err) {
    console.warn("[t3] steered message", err instanceof Error ? err.message : err);
    return "";
  } finally {
    db?.close();
  }
}

/**
 * Subagents at work while the main agent is too. T3 leaves
 * pendingBackgroundTasks empty then, and a read is a window that an early
 * subagent falls out of, so this asks T3's own table.
 * @param {string} threadId
 * @returns {string[]} what each one was asked to do
 */
function subagentsAtWork(threadId) {
  if (atWorkForTests) return atWorkForTests(threadId);
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(join(T3_AGENT_HOME, "userdata", "statev2.sqlite"), { readOnly: true });
    return db
      .prepare(
        `SELECT json_extract(payload_json, '$.title') AS title
         FROM orchestration_v2_projection_subagents
         WHERE thread_id = ? AND status IN ('pending', 'running', 'waiting')
         ORDER BY started_at ASC`
      )
      .all(threadId)
      .map((row) => String(row.title || "").trim() || "a subagent");
  } catch (err) {
    console.warn("[t3] subagents at work", err instanceof Error ? err.message : err);
    return [];
  } finally {
    db?.close();
  }
}

/** What an interrupt of the live run would end with it. @param {string} threadId */
function workAlongside(threadId) {
  const commands = awaitedCommands(threadId).map((task) => String(task.description || "").trim() || "a background command");
  return [...subagentsAtWork(threadId), ...commands];
}

/**
 * The live run is T3 handing the result of a subagent or a command to the main
 * agent. Nobody sent a message for it.
 * @param {any} read
 */
function liveRunIsWake(read) {
  const runs = read?.recentRuns || read?.runs || [];
  const live = runs.find((run) => LIVE_RUN.has(String(run?.status || "").toLowerCase()));
  const own = (read?.items || []).filter((item) => live?.runId && item?.runId === live.runId);
  return (
    own.some((item) => item.type === "notification") &&
    !own.some((item) => activityRole(item) === "user")
  );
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
  if (waitResult?.refused) kind = "refused";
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
  if (result.t3Status === "refused") {
    return { ...result, error: "Claude's safeguard stopped the request" };
  }
  if (result.t3Status === "needs_input") {
    return { ...result, error: "It stopped to ask a question that nobody can see" };
  }
  if (result.t3Status === "failed") {
    const run = (items || []).at(-1)?.runId;
    const stop = (items || []).findLast(
      (item) =>
        item?.runId === run &&
        isSafeguardStop(item.text) &&
        (item.type === "error" || (item.type === "assistant_message" && isProviderErrorLine(item.text)))
    );
    if (stop) return { ...result, t3Status: "refused", result: "", error: String(stop.text) };
  }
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

/** Tools that change nothing. A record of finished steps leaves them out. */
const LOOK_ONLY_TOOLS = /^(Read|Glob|Grep|LS|ToolSearch|WebSearch|WebFetch|webSearch|tool|getMcpTools|.*orchestrator_capabilities)$/;

/** @param {unknown} value @param {number} max */
function clip(value, max) {
  const text = (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value)).trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * What T3 saved about the work done for a message. Read from its file, so it
 * is there when T3 is down and when the agent's session cannot be opened.
 *
 * steps: tool calls that can have changed something, oldest first. done is
 *   false for one that was cut off, so it may or may not have happened.
 * notes: every line the agent wrote, also the ones the chat does not show.
 * subagents: lost is one that stopped after the main agent last ran, and that
 *   nobody stopped. The main agent never heard from it.
 * stopped: somebody stopped the last run on purpose.
 * @param {string} threadId
 * @param {number} [since] ms. Earlier work belongs to earlier messages
 * @returns {{
 *   steps: { what: string, said: string, done: boolean }[],
 *   notes: string[],
 *   subagents: { title: string, status: string, result: string, progress: string, thread: string, lost: boolean, steps: { what: string, said: string, done: boolean }[] }[],
 *   stopped: boolean,
 * }}
 */
export function readT3Work(threadId, since = 0) {
  const none = { steps: [], notes: [], subagents: [], stopped: false };
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(join(T3_AGENT_HOME, "userdata", "statev2.sqlite"), { readOnly: true });
    const itemsOf = db.prepare(
      `SELECT run_id, type, status, payload_json
       FROM orchestration_v2_projection_turn_items
       WHERE thread_id = ? AND type IN
         ('command_execution', 'file_change', 'dynamic_tool', 'subagent', 'run_interrupt_request')
       ORDER BY ordinal ASC`
    );
    /** @param {string} id */
    const items = (id) =>
      itemsOf
        .all(id)
        .map((row) => ({ ...JSON.parse(String(row.payload_json)), type: row.type, status: row.status, runId: row.run_id }));
    const runs = db
      .prepare(
        `SELECT run_id, completed_at FROM orchestration_v2_projection_runs
         WHERE thread_id = ? ORDER BY ordinal ASC`
      )
      .all(threadId)
      // A message can go into a run that was at work already.
      .filter((run) => !(Date.parse(String(run.completed_at || "")) < since));
    const all = items(threadId);
    const own = all.filter((item) => !(Date.parse(item.startedAt || "") < since));
    const lastRun = runs.at(-1);
    const lastEnd = Date.parse(String(lastRun?.completed_at || ""));
    return {
      steps: workSteps(own),
      notes: loadT3ChatSendEvents(threadId)
        .filter((row) => !(Date.parse(row.at) < since) && !isProviderErrorLine(row.text))
        .map((row) => row.text),
      // One from an earlier message can still be at work in this one.
      subagents: all
        .filter((item) => item.type === "subagent" && !(Date.parse(item.updatedAt || item.startedAt || "") < since))
        .map((item) => {
          const inside = item.childThreadId ? items(item.childThreadId) : [];
          const ended = item.status === "interrupted" || item.status === "failed";
          const unheard = ended ? Date.parse(item.updatedAt || "") > lastEnd : item.status === "running";
          return {
            title: clip(item.title, 200) || clip(item.prompt, 120) || "untitled",
            status: String(item.status),
            result: String(item.result || "").trim(),
            progress: clip(item.progress, 300),
            thread: String(item.childThreadId || ""),
            lost: unheard && !inside.some((row) => row.type === "run_interrupt_request"),
            steps: workSteps(inside),
          };
        }),
      stopped: own.some((item) => item.type === "run_interrupt_request" && item.runId === lastRun?.run_id),
    };
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== "ERR_SQLITE_ERROR") console.warn("[t3] work record", err);
    return none;
  } finally {
    db?.close();
  }
}

/** @param {any[]} items */
function workSteps(items) {
  const out = [];
  for (const item of items) {
    const done = item.status === "completed" || item.status === "failed";
    const failed = item.status === "failed" ? "failed. " : "";
    if (item.type === "file_change") {
      out.push({ what: `Changed ${item.fileName}`, said: failed.trim(), done });
    } else if (item.type === "command_execution" && item.title !== "Workspace ready") {
      out.push({ what: `Ran ${clip(item.input, 400)}`, said: failed + clip(item.output, 200), done });
    } else if (item.type === "dynamic_tool" && !LOOK_ONLY_TOOLS.test(item.toolName || "")) {
      const name = String(item.toolName || "a tool").replace(/^mcp__.+?__/, "");
      out.push({ what: `Used ${name} ${clip(item.input, 400)}`, said: failed + clip(item.output, 200), done });
    }
  }
  return out;
}

/**
 * Runs that ended on their own. The line such a run closed with is its reply.
 * @param {DatabaseSync} db
 * @param {string} threadId
 * @returns {Set<string>}
 */
function completedRuns(db, threadId) {
  try {
    const rows = db
      .prepare(
        "SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = ? AND status = 'completed'"
      )
      .all(threadId);
    return new Set(rows.map((row) => String(row.run_id)));
  } catch {
    return new Set();
  }
}

/**
 * Assistant lines and send_chat_message calls, oldest first.
 * Each row is the moment that text was sent, not when the transcript stored it.
 * An update that went only to the chat the thread came from is left out.
 * chosen: the agent meant the person to see it. That is an update it sent, or
 * the line a finished run closed with. Any other line was written on the way.
 * @param {string} threadId
 * @param {string} [dbPath]
 * @returns {{ text: string, at: string, chosen?: boolean }[]}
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
    /** @type {{ text: string, at: string, chosen?: boolean }[]} */
    const events = [];
    /** The last line of each run so far. @type {Map<string, { chosen?: boolean }>} */
    const closing = new Map();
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
        if (text && payload?.streaming !== true) {
          const event = { text, at };
          events.push(event);
          if (payload?.runId) closing.set(String(payload.runId), event);
        }
      } else if (String(payload?.toolName || "").includes("send_chat_message")) {
        const text = String(payload?.input?.text || "").trim();
        if (text && payload?.input?.to !== "origin") events.push({ text, at, chosen: true });
      }
    }
    if (closing.size) {
      const done = completedRuns(db, id);
      for (const [runId, event] of closing) if (done.has(runId)) event.chosen = true;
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
  // The run stops at the question itself, see stopAtQuestion.
  if (isQuestionTool(item)) return null;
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
 * Stop the run and every subagent under the thread, and wait until T3 says
 * they are gone.
 * @param {string} threadId
 * @param {T3Client} t3
 */
async function interruptAndWait(threadId, t3) {
  await t3.call("t3_thread_interrupt", {
    threadId,
    stop: true,
    reason: "worker queue",
  });
  let read;
  for (let i = 0; i < 30; i++) {
    read = await threadRead(t3, {
      threadId,
      view: "activity",
      limit: 5,
      runLimit: 1,
    });
    if (!runIsLive(read)) {
      if (!workLeft(read)) return 1;
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    const waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 1000 });
    if (!waited?.timedOut && !runIsLive({ recentRuns: [waited] }) && !workLeft(read)) return 1;
  }
  if (!runIsLive(read)) {
    console.warn("[t3] subagents still running after a stop", threadId);
    return 1;
  }
  throw new Error(`thread ${threadId} still running after interrupt`);
}

/** Said when a message could only get through by ending the subagents, and the commands the agent waits for. */
export function endedSubagentsNote(names) {
  return `You were busy, so this message had to interrupt you, and that also ended the subagents and background commands that were running: ${names.join("; ")}. None of them is running now, even if a line below says so. If the message does not ask to stop one of them and its work is still needed, start it again. Say so only if it matters to the person.`;
}

/**
 * T3 can be out of reach for a moment. Ask it again until it has been away for
 * a while, for a message that must not cut off a step.
 * @template T
 * @param {() => Promise<T>} ask
 * @param {{ stopped?: () => boolean, refusals?: boolean }} [how] refusals: false when an error from T3 itself is the answer
 * @returns {Promise<T>}
 */
async function askAgain(ask, { stopped = () => false, refusals = true } = {}) {
  const from = Date.now();
  while (true) {
    try {
      return await ask();
    } catch (err) {
      if (stopped() || (err?.t3Status && !refusals) || Date.now() - from >= t3LostMs) throw err;
      console.warn("[t3] asking again", err instanceof Error ? err.message : err);
      await new Promise((resolve) => setTimeout(resolve, Math.min(300, steerReadMs)));
    }
  }
}

/**
 * Give a new message to a main agent that is at work, with subagents under it.
 * An interrupt ends them all before the agent has read a word, so the message
 * goes into the live run instead. The agent reads it between two steps, and T3
 * moves subagents it was waiting for to the background. A long command or a
 * long answer can keep it from reading. Then the interrupt is the way in.
 * @param {string} threadId
 * @param {T3Client} t3
 * @param {string} message
 * @param {string[]} names the subagents and awaited commands at work
 * @param {(() => boolean)|null} [stopped] set for a message that only adds to
 *   the work. It waits for the step to end, unless this says to stop waiting
 * @returns {Promise<{ unread: string, before: string[] }>} unread: the text still
 *   to send, "" when it was read. before: rows from before the agent read it.
 */
async function steerOrInterrupt(threadId, t3, message, names, stopped = null) {
  // The same id each time, so T3 takes it once.
  const clientRequestId = randomUUID();
  const send = () => t3.call("t3_thread_send", { threadId, message, mode: "steer", clientRequestId });
  const look = () => threadRead(t3, { threadId, view: "activity", limit: 200, runLimit: 2 });
  try {
    const sent = await (stopped ? askAgain(send, { stopped, refusals: false }) : send());
    const messageId = String(sent?.messageId || "");
    const until = stopped ? Infinity : Date.now() + steerReadMs;
    let waited = false;
    let over = 0;
    while (messageId) {
      const read = await (stopped ? askAgain(look, { stopped }) : look());
      const items = read?.items || [];
      const at = items.findIndex((item) => item?.messageId === messageId);
      const status = String(items[at]?.status || "").toLowerCase();
      // Nobody reads it now. The turn sees the question and says so.
      if (pendingInput(read)) return { unread: "", before: [] };
      if (status === "pending") waited = true;
      if (status === "cancelled" || status === "failed") break;
      // T3 writes the row as completed, then pending, then completed once it is
      // read. So completed counts only after pending, or with a step behind it.
      if (status === "completed" && (waited || at < items.length - 1 || !runIsLive(read))) {
        return { unread: "", before: stopped ? [] : items.slice(0, at).map(activityItemId) };
      }
      if (stopped?.()) return { unread: "", before: [] };
      // The run ended and nobody read it. Without `until`, nothing else ends this.
      if (stopped && !runIsLive(read) && (over += 1) > 3) break;
      if (Date.now() >= until) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(300, steerReadMs)));
    }
  } catch (err) {
    if (stopped?.()) return { unread: "", before: [] };
    console.warn("[t3] steer", err instanceof Error ? err.message : err);
  }
  // T3 drops a message that is still waiting, so it is not read twice.
  await interruptAndWait(threadId, t3);
  return { unread: names.length ? `${endedSubagentsNote(names)}\n\n${message}` : message, before: [] };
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
  // A canceled one was stopped on purpose. It must not start the work again.
  if (!/\[(completed|failed|error)\]/i.test(raw)) return null;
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
  let quiet = true;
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
    if (pendingInput(read)) {
      const stopped = await stopAtQuestion(threadId, t3, read);
      hooks.onWait?.(stopped);
      return (await archive(threadId, t3)) === "ok" ? "ok" : "other";
    }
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
    // Archiving kills Claude's own background subagents and commands without a word.
    const working = workLeft(read);
    if (!working && !quiet) {
      quiet = true;
      await new Promise((resolve) => setTimeout(resolve, delegatePollMs));
      continue;
    }
    if (!working && announced && hooks.onWait) {
      // The run a report started may have ended between two reads.
      const last = await t3
        .call("t3_thread_wait", { threadId, timeoutMs: 1000 })
        .catch(() => null);
      if (last && !turnFinished(last)) continue;
      if (last) hooks.onWait(last);
    }
    const kind = working ? "children" : await archive(threadId, t3);
    if (kind !== "children") return kind === "ok" ? "ok" : "other";
    quiet = false;
    noteDelegateHold(threadId);
    if (!announced) {
      console.warn("[t3] subagents or awaited commands still running", threadId);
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
  /** Custom tool tickets of turns that ended with subagents still at work. */
  const heldTickets = new Set();
  /** A turn that stepped aside for a new message. Its run is still going. */
  const aside = { on: false, always: false };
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
     *   local?: { customTools?: Record<string, object>, jobTools?: boolean },
     *   subagentLimits?: string | (() => string|undefined),
     *   ownerTurn?: boolean | (() => boolean),
     *   person?: string,
     *   job?: string,
     *   releaseWhen?: () => boolean,
     *   keepWaiting?: boolean,
     *   stopped?: () => boolean,
     *   replyStyle?: boolean,
     * }} [sendOpts] jobTools: a job with no tools of its own that needs a web
     *   page or a Mac app. replyStyle: false for a job whose text nobody reads.
     *   stopped: asked while a message waits to be read, see steerOrInterrupt.
     *   releaseWhen: see createRun. keepWaiting: T3 going away for
     *   a while does not end the turn. It is over when T3 says so. strictModel: a person picked this model. A turn that cannot
     *   be put on it fails and is not tried again. person: whose turn it is, and
     *   job: what kind of run, both for the usage page. ownerTurn: whether this
     *   turn may use all of the password vault. Leave it out to go on with the turn before.
     */
    async send(payload, sendOpts = {}) {
      const look = () => threadRead(t3, {
        threadId,
        view: "activity",
        limit: 200,
        runLimit: 3,
      });
      const read = await (aside.always ? askAgain(look, { stopped: sendOpts.stopped }) : look());
      if (threadIsMissing(read)) {
        throw new Error(`resume failed for ${threadId}`);
      }
      if (pendingInput(read)) {
        // This message is not the answer to it. The next one finds the thread free.
        const { refused } = await stopAtQuestion(threadId, t3, read);
        throw new ThreadNeedsInputError(threadId, refused);
      }
      if (t3ThreadNeedsClaudeMigration(read)) {
        throw new Error(
          `resume failed for ${threadId}: provider ${t3ThreadProviderId(read)}`
        );
      }
      // A subagent reported just now, and the main agent is answering it. An
      // interrupt would also stop the subagents that are left, so this message
      // goes in behind it.
      const wake = runIsLive(read) && liveRunIsWake(read);
      const goesOn = aside.on && runIsLive(read) && !wake;
      const names = goesOn ? workAlongside(threadId) : [];
      const patient = goesOn && aside.always;
      aside.on = aside.always = false;
      const steer = names.length > 0 || patient;
      if (runIsLive(read) && !wake && !steer) await interruptAndWait(threadId, t3);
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
      const hasTools = tools && Object.keys(tools).length > 0;
      const ticket = hasTools || sendOpts.local?.jobTools ? openToolTurn({ tools, session: `agent-${threadId.slice(-8)}` }) : "";
      let text = typeof payload === "string" ? payload : String(payload?.text || "");
      if (sendOpts.replyStyle !== false) {
        text = ensureReplyStyle(text, { role: sendOpts.role, known: sendOpts.styleKnown === true });
      }
      if (ticket) {
        text = [
          ticketText(ticket),
          "Ask in the normal chat bubble. Do not raise a T3 question.",
          "",
          text,
        ].join("\n");
      }
      if (payload && typeof payload === "object" && Array.isArray(payload.images) && payload.images.length) {
        text += `\n\n${payload.images.length} image attachment(s) are on disk at the paths above.`;
      }

      // Subagents already at work keep what they were given.
      const asOfNow = (value) => (typeof value === "function" ? value() : value);
      saveSubagentLimits(threadId, asOfNow(sendOpts.subagentLimits));
      const asker = asOfNow(sendOpts.asker);
      saveVaultAccess(threadId, asOfNow(sendOpts.ownerTurn), asker?.asker ? askersText(asker.asker) : "");

      const role = String(sendOpts.role || "");
      const sentAt = Date.now();
      await noteTurn({ thread: threadId, person: sendOpts.person, job: sendOpts.job, at: sentAt, ...asker });
      const { unread, before } = steer
        ? await steerOrInterrupt(threadId, t3, text, names, patient ? sendOpts.stopped || (() => false) : null)
        : { unread: text, before: [] };
      if (unread) {
        if (steer) await unarchive(threadId, t3);
        await t3.call("t3_thread_send", {
          threadId,
          message: unread,
          mode: wake ? "queue" : "auto",
          clientRequestId: randomUUID(),
        });
      }

      // A steered turn goes on in the same run, so its earlier steps are in it.
      // An answer it was still writing is shown once it is whole. A line it
      // began after that, before it read this message, is not.
      const writing = new Set(
        (steer ? read?.items || [] : [])
          .filter((item) => item?.type === "assistant_message" && assistantItemStillOpen(item))
          .map(activityItemId)
      );
      const priorIds = (read?.items || [])
        .filter((item) => steer || item?.type === "assistant_message")
        .map((item) => activityItemId(item))
        .concat(before)
        .filter((id) => id && !writing.has(id));
      return createRun({
        threadId,
        client: t3,
        role,
        ticket,
        priorIds,
        sentAt,
        strictModel: sendOpts.strictModel === true,
        keepWaiting: sendOpts.keepWaiting === true,
        releaseWhen: sendOpts.releaseWhen,
        heldTickets,
        aside,
      });
    },
    /**
     * Attach to a thread that already has subagents. Does not send first,
     * and does not interrupt a run that is already going.
     * @param {{ releaseWhen?: () => boolean, since?: number, strictModel?: boolean }} [watchOpts]
     *   since: follow the message sent then, whose worker died. Its lines come
     *   again, and it ends the way it really did. null when T3 never got it.
     */
    async watch(watchOpts = {}) {
      const since = watchOpts.since || 0;
      // Lines from the runs before the latest one were shown already.
      const lines = (read) =>
        (read?.items || []).filter((item) => item?.type === "assistant_message").map(activityItemId);
      const [all, latest] = await Promise.all(
        [FOLLOW_RUNS, 1].map((runLimit) =>
          threadRead(t3, { threadId, view: "activity", limit: 200, runLimit })
        )
      );
      const items = all?.items || [];
      let mine = latest?.items || [];
      if (since) {
        const sent = new Set((all?.recentRuns || []).filter((run) => runSentSince(run, since)).map((run) => run.runId));
        mine = items.filter((item) => sent.has(item?.runId));
        if (!sent.size) {
          // It can have gone into a run that was at work already.
          const steered = steeredMessage(threadId, since);
          if (!steered) return null;
          const at = items.findIndex((item) => activityItemId(item) === steered);
          mine = at < 0 ? [] : items.slice(at);
        }
      }
      const own = new Set(lines({ items: mine }));
      return createRun({
        threadId,
        client: t3,
        role: "",
        ticket: "",
        watchOnly: true,
        priorIds: lines(all).filter((id) => id && !own.has(id)),
        sentAt: since,
        strictModel: watchOpts.strictModel === true,
        releaseWhen: watchOpts.releaseWhen,
        heldTickets,
        aside,
      });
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

/** Two subagents can report between two reads, and each report is a run. */
const FOLLOW_RUNS = 3;

/**
 * One turn. It is over when the main agent, every subagent under the thread, and
 * every command it waits for are done. When only those are left it is "held":
 * the caller can end it early with release(), or with releaseWhen, to send the
 * next message. They go on, and the next turn on this thread waits for them.
 * @param {{
 *   threadId: string,
 *   client: T3Client,
 *   role: string,
 *   ticket: string,
 *   watchOnly?: boolean,
 *   priorIds?: string[],
 *   sentAt?: number,
 *   strictModel?: boolean,
 *   releaseWhen?: () => boolean,
 *   heldTickets?: Set<string>,
 *   aside?: { on: boolean, always?: boolean },
 * }} opts releaseWhen: asked while held. True when a message is waiting.
 */
function createRun(opts) {
  const { threadId, client: t3, role, ticket } = opts;
  const heldTickets = opts.heldTickets || new Set();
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
  /** T3 stayed out of reach, so how this ended is not known. */
  let gaveUp = false;
  /** An error line in the chat's own voice. Shown only if the run goes on. @type {any} */
  let heldLine = null;
  const seen = new Set(priorIds);
  /** Only subagents, or commands the agent waits for, are left. */
  let held = false;
  /** This turn has waited for one of those. */
  let everHeld = false;
  /** Held, and only for commands that end once the person does something, such as a sign-in. */
  let needsPerson = false;
  /** Nothing was running on the last read either. */
  let quiet = false;
  /** The run was cut off, and T3 had a moment to go on with it by itself. */
  let cutSeen = false;
  let released = false;
  let endPause = () => {};

  /** Wait before asking T3 again. A release or a stop ends it. */
  function pause() {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, delegatePollMs);
      endPause = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
    });
  }

  function release() {
    if (!held || released) return released;
    released = true;
    if (ticket) heldTickets.add(ticket);
    endPause();
    return true;
  }

  function closeTickets() {
    for (const id of [ticket, ...heldTickets]) if (id) closeToolTurn(id);
    heldTickets.clear();
  }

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
        role === "router" &&
        event.type === "tool_call" &&
        event.status === "running" &&
        !routerToolAllowed(event.name)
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

  /** Runs whose reply went on the stream. */
  const replied = new Set();

  /**
   * Say which line each finished run closed with. The stream has every line,
   * and only this one is a reply. Call it on a read made after a run ended.
   * @param {any} read
   */
  function takeReplies(read) {
    for (const run of [...(read?.recentRuns || [])].reverse()) {
      const runId = String(run?.runId || "");
      if (!runId || replied.has(runId) || t3Kind(run.status) !== "completed") continue;
      replied.add(runId);
      const item = (read.items || []).findLast(
        (row) => row?.runId === runId && row.type === "assistant_message" && row.text
      );
      if (!item || priorIds.includes(activityItemId(item)) || isProviderErrorLine(item.text)) continue;
      queue.push({ ...mapActivityItem(item), type: "reply" });
      wake();
    }
  }

  const prompted = new Set();

  async function readActivity() {
    return threadRead(t3, {
      threadId,
      view: "activity",
      limit: 200,
      runLimit: everHeld || cutSeen || (watchOnly && opts.sentAt) ? FOLLOW_RUNS : 1,
    });
  }

  /**
   * The run that has the thread's last word, when T3 started it by itself.
   * @returns {Promise<boolean>} false when a run is still going
   */
  async function takeLatestResult() {
    const waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 1000 });
    if (!turnFinished(waited)) return false;
    finalWait = waited;
    return true;
  }

  /**
   * After the parent run returns, stay until no subagent and no awaited command
   * is still active. T3 starts a run by itself when one ends. An unanswered
   * delegate result starts another model turn on this thread.
   * @returns {Promise<"stop"|"done"|"live"|"prompted"|"children">}
   */
  async function considerDelegates() {
    const read = await readActivity();
    if (await takeActivity(read)) return "stop";
    takeReplies(read);
    if (pendingInput(read)) {
      finalWait = { ...(finalWait || {}), ...(await stopAtQuestion(threadId, t3, read)) };
      return "done";
    }
    if (runIsLive(read)) {
      endHold();
      return "live";
    }
    if (closed) return "done";
    const promptedKind = await promptForDelegate(threadId, t3, read, prompted);
    if (promptedKind === "prompted" || promptedKind === "live") {
      endHold();
      return promptedKind;
    }
    // Archiving kills Claude's own background subagents and commands without a
    // word. T3 only refuses for its delegates.
    if (workLeft(read)) return hold(read);
    // The run that carries a subagent's report starts just after the subagent
    // is gone from the list, so look once more.
    if (held && !quiet) {
      quiet = true;
      return "children";
    }
    const cut = () => Boolean(opts.sentAt) && t3Kind(finalWait?.status) === "cancelled";
    const latest = !(everHeld || !finalWait || cut()) || (await takeLatestResult());
    // Stopped, or a new message took over, since the read.
    if (closed) return "done";
    // Archiving ends a run that began since the read above.
    if (!latest) {
      endHold();
      return "live";
    }
    // T3 goes on with a run that its own restart cut off, a moment after it is
    // back. One that somebody stopped stays stopped.
    if (cut() && !cutSeen && !readT3Work(threadId, opts.sentAt).stopped) {
      cutSeen = true;
      return "children";
    }
    const kind = await archive(threadId, t3);
    if (kind === "children") return hold();
    return "done";
  }

  /** @param {any} [read] none when T3 refused the archive */
  function hold(read) {
    const was = held;
    const asked = needsPerson;
    quiet = false;
    held = true;
    everHeld = true;
    const left = awaitedWork(read);
    const commands = left.length ? awaitedCommands(threadId) : [];
    needsPerson =
      left.length > 0 && left.every((task) => commands.some((row) => row.taskId === task.taskId && row.needsUserAction === true));
    if (!was || asked !== needsPerson) noteDelegateHold(threadId);
    return "children";
  }

  /** The main agent is at work again. */
  function endHold() {
    held = false;
    if (!needsPerson) return;
    needsPerson = false;
    noteDelegateHold(threadId);
  }

  /**
   * T3 can be out of reach for a moment, such as while it restarts. The reply
   * is already in the chat, so that is not a failed turn.
   */
  let lostSince = 0;
  async function considerOrRetry() {
    try {
      const next = await considerDelegates();
      lostSince = 0;
      return next;
    } catch (err) {
      if (!everHeld && !watchOnly && !opts.keepWaiting) throw err;
      if (closed) return "done";
      lostSince ||= Date.now();
      console.warn("[t3] waiting on subagents", err instanceof Error ? err.message : err);
      gaveUp = Date.now() - lostSince >= t3LostMs;
      return gaveUp ? "done" : "children";
    }
  }

  const pump = (async () => {
    try {
      let follow = watchOnly;
      while (!closed) {
        if (follow) {
          const next = await considerOrRetry();
          if (closed || next === "stop") return;
          // A message is waiting. It does not have to wait for subagents.
          if (held && next === "children" && (released || opts.releaseWhen?.())) {
            released = true;
            closed = true;
            wake();
            return;
          }
          if (next === "done") {
            closed = true;
            wake();
            return;
          }
          if (next === "children") {
            await pause();
            continue;
          }
          follow = false;
          continue;
        }
        let waited;
        try {
          const read = await readActivity();
          if (await takeActivity(read)) return;
          if (pendingInput(read)) {
            finalWait = await stopAtQuestion(threadId, t3, read);
            closed = true;
            wake();
            return;
          }
          waited = await t3.call("t3_thread_wait", { threadId, timeoutMs: 2000 });
          lostSince = 0;
        } catch (err) {
          if (!opts.keepWaiting || err?.t3Status) throw err;
          lostSince ||= Date.now();
          if (Date.now() - lostSince >= t3LostMs) throw err;
          console.warn("[t3] waiting for T3", err instanceof Error ? err.message : err);
          await pause();
          continue;
        }
        if (turnFinished(waited)) {
          finalWait = waited;
          if (pendingInput(waited) || String(waited.status || "") === "needs_input") {
            finalWait = { ...(waited || {}), status: "needs_input" };
          }
          // Read again before deciding the turn is over. Otherwise the final
          // line stays in the thread until the next send.
          const tail = await readActivity();
          if (await takeActivity(tail)) return;
          takeReplies(tail);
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
      if (released && !cancelled) {
        // A subagent, or the run that reads its report, may still use it.
        if (ticket) heldTickets.add(ticket);
      } else {
        closeTickets();
      }
      if (!finalWait && !cancelled && (everHeld || watchOnly)) {
        // A message followed across a crash is only over when T3 says so.
        finalWait = { status: gaveUp && opts.sentAt && !everHeld ? "failed" : "completed" };
      }
      if (cancelled || finalWait?.status === "failed" || finalWait?.status === "needs_input") await archiveOrWarn(threadId, t3);
      const result = settleTurnResult(finalWait, lastItems, cancelled, threadId, opts.strictModel, opts.sentAt);
      if (released || cancelled || !opts.sentAt) return result;
      const work = readT3Work(threadId, opts.sentAt);
      // Somebody stopped it, in T3 or through an agent. That is not a crash.
      if (result.t3Status === "cancelled" && work.stopped) return { ...result, stopped: true };
      if (result.status === "finished" && ((gaveUp && everHeld) || work.subagents.some((row) => row.lost))) {
        return { ...result, subagentsLost: true };
      }
      return result;
    },
    /**
     * End this turn for a new message, without stopping subagents. The next
     * send puts that message in the live run. False when there are none at
     * work: a cancel then loses nothing, and the agent reads it sooner.
     * @param {{ always?: boolean }} [how] always: the message only adds to the
     *   work, so nothing is cut off, however long the step takes
     */
    async stepAside({ always = false } = {}) {
      if (closed || role === "router" || !opts.aside) return false;
      const read = await (always ? askAgain(readActivity, { stopped: () => closed }) : readActivity()).catch(() => null);
      if (closed || !runIsLive(read) || !(always || workAlongside(threadId).length)) return false;
      Object.assign(opts.aside, { on: true, always });
      closed = true;
      if (ticket) heldTickets.add(ticket);
      wake();
      endPause();
      return true;
    },
    /** Stops the main agent and its subagents. */
    async cancel() {
      cancelled = true;
      closed = true;
      notify();
      endPause();
      await interruptAndWait(threadId, t3).catch(() => {});
      closeTickets();
      await archiveOrWarn(threadId, t3);
    },
    /** True while only subagents and awaited commands are left, and once such a turn is let go. */
    held: () => held || released,
    /** True while held for commands that only the person can end. */
    needsPerson: () => needsPerson && !released && !closed,
    /** True once a held turn was ended early. Its subagents may still answer. */
    released: () => released,
    /** End a held turn now. Its subagents go on. False when it is not held. */
    release,
  };
}

/**
 * Called by the agent worker at boot. The worker is the long-lived owner of the
 * tools port and its bearer token. Binding lazily on the first chat left the
 * port free after a restart, so another process could take it and register its
 * own token.
 */
export async function hostAgentTools() {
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
 * Follow a message whose worker died while T3 had it. T3 can start after the
 * worker does, so this asks for a while before it gives up.
 * @param {{
 *   threadId: string,
 *   since: number,
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 *   releaseWhen?: () => boolean,
 *   stopped?: () => boolean,
 * }} opts
 * @returns {Promise<{ agent: any, run: any }|null>} null when T3 never got it
 */
export async function followT3Message({ threadId, since, model, cwd, releaseWhen, stopped }) {
  const until = Date.now() + t3LostMs;
  while (!stopped?.()) {
    try {
      const agent = await resumeT3LocalAgent({ agentId: threadId, model, cwd });
      const run = await agent.watch({ since, strictModel: true, releaseWhen });
      return run && { agent, run };
    } catch (err) {
      // An answer from T3 is final. No answer is not.
      const cause = err?.cause || err;
      const refused = cause?.t3Status || /^resume failed/.test(String(cause?.message || ""));
      if (refused || Date.now() >= until) throw err;
      console.warn("[t3] waiting for T3 to follow a message", cause instanceof Error ? cause.message : cause);
      await new Promise((resolve) => setTimeout(resolve, delegatePollMs));
    }
  }
  return null;
}

/** What a turn needs to call its custom tools. */
function ticketText(ticket) {
  return [
    `Custom tool ticket ${ticket}.`,
    `Pass ticket on every custom tool call. This turn may call: ${toolNamesForTicket(ticket).join(", ") || "none"}.`,
  ].join("\n");
}

/** Chats read this in their system prompt. A job has none. */
const JOB_ACCESS =
  "When this job needs a web page or a Mac app, you may use one: Ardia with your own tabs in the For agents profile, or the browser_* tools (personal-browser skill), and the cua_* tools (personal-computer skill). Close what you opened.";

/**
 * One-shot prompt. It gets the Mac app and Chrome tools, whoever it is for. Archive when the turn ends.
 * @param {string} prompt
 * @param {{ model: { id: string, params?: { id: string, value: string }[] }, cwd?: string, person?: string, job?: string, chat?: { id: string }, strictModel?: boolean, onThread?: (threadId: string) => void }} opts
 *   chat: the saved chat it works for, for the usage page
 *   strictModel: name a usage limit or a refused model. Otherwise each is only "failed".
 *   onThread: gets the thread's id before the prompt is sent to it, so a caller
 *   that saves it can find the run after a restart. See t3OneShotResume.
 */
export async function t3OneShotPrompt(prompt, opts) {
  const t3 = client();
  const cwd = opts.cwd || process.cwd();
  const projectId = await ensureProject(t3, cwd);
  const sentAt = Date.now();
  // For the password vault.
  const own = Boolean(opts.person) && opts.person === personFromEmail("");
  // A job of someone's. Last, because usage-jobs.js can tell a job by its first line.
  const ticket = opts.person ? openToolTurn({ session: `job-${randomUUID().slice(0, 8)}` }) : "";
  const text = ticket ? `${String(prompt || "")}\n\n${ticketText(ticket)}\n${JOB_ACCESS}` : String(prompt || "");
  try {
    return await launchOneShot(t3, { projectId, sentAt, text, own }, opts);
  } finally {
    if (ticket) closeToolTurn(ticket);
  }
}

async function launchOneShot(t3, { projectId, sentAt, text, own }, opts) {
  const launched = await t3.call("t3_thread_launch", {
    projectId,
    title: "Scheduled agent",
    ...(opts.onThread ? {} : { message: text }),
    modelSelection: t3ModelSelection(opts.model),
    runtimeMode: "full-access",
    workspaceStrategy: { type: "root" },
    clientRequestId: randomUUID(),
  });
  const threadId = threadIdFromLaunch(launched);
  if (!threadId) throw new Error("t3 launch returned no thread id");
  if (opts.person) saveVaultAccess(threadId, own, `${opts.person}, in a job of the server`);
  await noteTurn({ thread: threadId, person: opts.person, job: opts.job, chat: opts.chat, at: sentAt });
  if (opts.onThread) {
    opts.onThread(threadId);
    await t3.call("t3_thread_send", {
      threadId,
      message: text,
      mode: "auto",
      clientRequestId: randomUUID(),
    });
  }
  return finishOneShot(t3, threadId, opts.strictModel === true);
}

/**
 * The answer of a one-shot whose caller died. T3 keeps a run going without it.
 * @param {string} threadId
 * @param {{ strictModel?: boolean }} [opts]
 * @returns {Promise<any>} null when the thread is gone or never got its prompt
 */
export async function t3OneShotResume(threadId, opts = {}) {
  const t3 = client();
  let read;
  try {
    read = await threadRead(t3, { threadId, view: "activity", limit: 30, runLimit: 1 });
  } catch (err) {
    if (/not found|thread_not_found/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
  if (threadIsMissing(read)) return null;
  if (!read.items?.length && !(read.recentRuns || read.runs || []).length) {
    await archiveOrWarn(threadId, t3);
    return null;
  }
  return finishOneShot(t3, threadId, opts.strictModel === true);
}

/**
 * Wait for a one-shot's run, archive its thread, and read the answer.
 * @param {T3Client} t3
 * @param {string} threadId
 * @param {boolean} strictModel
 */
async function finishOneShot(t3, threadId, strictModel) {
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
      // archiveWhenIdle stops the run.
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
  return settleTurnResult(waited, items, false, threadId, strictModel);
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
 * @param {{ model?: { id: string, params?: { id: string, value: string }[] }, cwd?: string, person?: string, job?: string, chat?: { id: string } }} [opts]
 */
export async function t3ClaudeText(prompt, opts = {}) {
  const model = opts.model || HAIKU_MEDIUM_SPEC;
  const run = oneShotForTests || t3OneShotPrompt;
  const outcome = await run(String(prompt || ""), {
    model,
    cwd: opts.cwd || join(dirname(fileURLToPath(import.meta.url)), ".."),
    ...(opts.person ? { person: opts.person } : {}),
    ...(opts.job ? { job: opts.job } : {}),
    ...(opts.chat ? { chat: opts.chat } : {}),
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
 * @param {{ cwd?: string }} [opts]
 */
export function createMemoryT3Client(opts = {}) {
  const cwd = opts.cwd || "/tmp";
  /** @type {Map<string, any>} */
  const threads = new Map();
  /** @type {{ name: string, args: Record<string, unknown> }[]} */
  const calls = [];
  let n = 0;
  return {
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

/**
 * True while a thread has a run or a subagent at work. False when T3 cannot say.
 * @param {string} threadId
 */
export async function t3ThreadIsWorking(threadId) {
  const id = String(threadId || "").trim();
  if (!id) return false;
  try {
    const read = await threadRead(client(), {
      threadId: id,
      view: "activity",
      limit: 5,
      runLimit: 1,
    });
    return runIsLive(read) || workLeft(read);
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
