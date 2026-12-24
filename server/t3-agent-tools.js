/**
 * MCP the agent worker hosts for Personal Agent custom tools.
 * Registered on the agent-home project only (127.0.0.1:4773, ~/.t3-agent).
 * Each call must carry the per-turn ticket injected into that prompt.
 * A missing ticket, a stale ticket, or a tool outside that turn's allowlist
 * is rejected. Nightlies and one-shots never open a ticket, so they get nothing.
 */

import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CUA_TOOL_NAMES = [
  "cua_snapshot",
  "cua_click",
  "cua_type",
  "cua_key",
  "cua_scroll",
];

const CUA_DRIVER_TOOL = {
  cua_snapshot: "get_window_state",
  cua_click: "click",
  cua_type: "type_text",
  cua_key: "press_key",
  cua_scroll: "scroll",
};

const CUA_SCHEMAS = {
  cua_snapshot: {
    description:
      "Snapshot one Mac app window with cua-driver. Pass pid or app. Yan's turns only.",
    properties: {
      pid: { type: "number" },
      app: { type: "string" },
      query: { type: "string" },
    },
  },
  cua_click: {
    description: "Click a cua-driver element_token in a Mac app. Yan's turns only.",
    properties: {
      pid: { type: "number" },
      element_token: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
    },
  },
  cua_type: {
    description: "Type into a Mac app through cua-driver. Yan's turns only.",
    properties: {
      text: { type: "string" },
      element_token: { type: "string" },
      pid: { type: "number" },
    },
    required: ["text"],
  },
  cua_key: {
    description: "Press one key in a Mac app through cua-driver. Yan's turns only.",
    properties: {
      key: { type: "string" },
      pid: { type: "number" },
    },
    required: ["key"],
  },
  cua_scroll: {
    description: "Scroll a Mac app through cua-driver. Yan's turns only.",
    properties: {
      pid: { type: "number" },
      delta: { type: "number" },
      element_token: { type: "string" },
    },
  },
};

/**
 * Old names of custom tools. A Claude session that is still open keeps the tool
 * list it started with. start_subagent was renamed on 2026-12-22, because the
 * thread a router starts is not a subagent.
 */
const OLD_TOOL_NAMES = { start_subagent: "start_thread" };

/** @type {Map<string, { allow: Set<string>, tools: Record<string, { execute?: Function }>, allowCua: boolean }>} */
const turns = new Map();

/** @type {Map<string, { description: string, inputSchema: object }>} */
const schemas = new Map();

let authToken = "";
/** @type {import("node:http").Server|null} */
let server = null;
let listenPromise = null;
let externalHost = false;

export function agentToolsAuthToken() {
  if (!authToken) authToken = randomBytes(24).toString("hex");
  return authToken;
}

/**
 * @param {object|undefined} schema
 * @param {string[]} [extraRequired]
 */
function withTicket(schema, extraRequired = []) {
  const base = schema && typeof schema === "object" ? schema : { type: "object", properties: {} };
  const properties = {
    ...(base.properties || {}),
    ticket: { type: "string", description: "Per-turn ticket from the prompt." },
  };
  const required = Array.from(new Set([...(base.required || []), ...extraRequired, "ticket"]));
  return { type: "object", properties, required };
}

/**
 * @param {Record<string, { description?: string, inputSchema?: object }>|undefined} tools
 */
export function rememberToolSchemas(tools) {
  for (const [name, tool] of Object.entries(tools || {})) {
    schemas.set(name, {
      description: String(tool?.description || name),
      inputSchema: withTicket(tool?.inputSchema),
    });
  }
  for (const name of CUA_TOOL_NAMES) {
    const spec = CUA_SCHEMAS[name];
    schemas.set(name, {
      description: spec.description,
      inputSchema: withTicket(
        { type: "object", properties: spec.properties },
        spec.required || []
      ),
    });
  }
}

/**
 * The AP video runs inside the API, but the agent worker already holds the
 * tools port 4784. Tickets for cua-only turns are also written here, so the
 * process that owns the port can serve a cua call for a turn another process
 * opened. Custom tools carry execute functions and never leave their process.
 */
const SHARED_TICKET_DIR =
  process.env.AGENT_TOOLS_TICKET_DIR ||
  join(homedir(), "Library", "Application Support", "yanylevin", "agent-tool-tickets");
const SHARED_TICKET_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function sharedTicketPath(ticket) {
  return join(SHARED_TICKET_DIR, ticket + ".json");
}

function writeSharedCuaTicket(ticket) {
  try {
    mkdirSync(SHARED_TICKET_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      sharedTicketPath(ticket),
      JSON.stringify({ allow: CUA_TOOL_NAMES, allowCua: true, pid: process.pid, at: Date.now() }),
      { mode: 0o600 }
    );
  } catch (err) {
    console.warn("[agent-tools] shared ticket write", err instanceof Error ? err.message : err);
  }
}

function removeSharedTicket(ticket) {
  try {
    rmSync(sharedTicketPath(ticket), { force: true });
  } catch {
    /* already gone */
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readSharedCuaTicket(ticket) {
  if (!/^[0-9a-f-]{36}$/i.test(ticket)) return null;
  const path = sharedTicketPath(ticket);
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (age > SHARED_TICKET_MAX_AGE_MS || !pidAlive(Number(row?.pid))) return null;
    if (row?.allowCua !== true) return null;
    return { allow: new Set(CUA_TOOL_NAMES), tools: {}, allowCua: true };
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   tools?: Record<string, { description?: string, inputSchema?: object, execute?: Function }>,
 *   allowCua?: boolean,
 * }} opts
 * @returns {string} ticket
 */
export function openToolTurn(opts = {}) {
  const tools = opts.tools || {};
  rememberToolSchemas(tools);
  const allow = new Set(Object.keys(tools));
  if (opts.allowCua) {
    for (const name of CUA_TOOL_NAMES) allow.add(name);
  }
  const ticket = randomUUID();
  turns.set(ticket, { allow, tools, allowCua: opts.allowCua === true });
  if (opts.allowCua === true && Object.keys(tools).length === 0) writeSharedCuaTicket(ticket);
  return ticket;
}

/** @param {string} ticket */
export function closeToolTurn(ticket) {
  turns.delete(String(ticket || ""));
  removeSharedTicket(String(ticket || ""));
}

/**
 * @param {string} ticket
 * @returns {string[]}
 */
export function toolNamesForTicket(ticket) {
  const key = String(ticket || "");
  const turn = turns.get(key) || readSharedCuaTicket(key);
  return turn ? [...turn.allow] : [];
}

/**
 * @param {string} asked
 * @param {Record<string, unknown>} args
 */
export async function dispatchAgentTool(asked, args) {
  const name = Object.hasOwn(OLD_TOOL_NAMES, asked) ? OLD_TOOL_NAMES[asked] : asked;
  const ticket = String(args?.ticket || "").trim();
  const turn = turns.get(ticket) || readSharedCuaTicket(ticket);
  if (!turn) return { ok: false, error: "rejected: missing or wrong ticket" };
  if (!turn.allow.has(name)) return { ok: false, error: "rejected: tool not on this turn" };
  if (CUA_TOOL_NAMES.includes(name)) {
    if (!turn.allowCua) return { ok: false, error: "rejected: cua tools are Yan's turns only" };
    const { ticket: _ticket, ...rest } = args || {};
    return runCua(name, rest);
  }
  const tool = turn.tools[name];
  if (!tool || typeof tool.execute !== "function") {
    return { ok: false, error: `rejected: ${name} is not available` };
  }
  const { ticket: _ticket, ...rest } = args || {};
  try {
    const result = await tool.execute(rest);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
/**
 * ~/.local/bin/cua-driver is an ardia wrapper, and it refuses to run while the
 * installed CuaDriver.app version differs from the one ardia pins. The app's
 * own binary still works, so use it when the wrapper is missing or refusing.
 */
function cuaDriverBin() {
  const appBin = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";
  const wrapper = join(homedir(), ".local", "bin", "cua-driver");
  for (const candidate of ["cua-driver", wrapper]) {
    try {
      const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 10000 });
      const text = String(probe.stdout || "") + String(probe.stderr || "");
      if (!probe.error && probe.status === 0 && !/ardia computer:/.test(text)) return candidate;
    } catch {
      /* try the next one */
    }
  }
  return existsSync(appBin) ? appBin : "cua-driver";
}

function runCua(name, args) {
  const driverTool = CUA_DRIVER_TOOL[name];
  const payload = JSON.stringify(args || {});
  return new Promise((resolve) => {
    const child = spawn(cuaDriverBin(), ["call", driverTool, payload], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", (error) => {
      const missing = error && error.code === "ENOENT";
      resolve({
        ok: false,
        error: missing
          ? "cua-driver is not installed. Mac app control needs the cua-driver command."
          : error instanceof Error
            ? error.message
            : String(error),
      });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        resolve({
          ok: false,
          error: (err || out || `cua-driver ${driverTool} exited ${code}`).trim(),
        });
        return;
      }
      resolve({ ok: true, result: out.trim() || "ok" });
    });
  });
}

function toolList() {
  rememberToolSchemas({});
  return [...schemas.entries()].map(([name, spec]) => ({
    name,
    description: spec.description,
    inputSchema: spec.inputSchema,
  }));
}

/**
 * @param {string|undefined} header
 */
function bearerOk(header) {
  const expected = agentToolsAuthToken();
  const raw = String(header || "");
  const token = raw.toLowerCase().startsWith("bearer ") ? raw.slice(7).trim() : "";
  return token === expected;
}

/**
 * @param {import("node:http").IncomingMessage} req
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, body, headers = {}) {
  const payload = body == null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleMcp(req, res) {
  if (!bearerOk(req.headers.authorization)) {
    sendJson(res, 401, { error: "invalid_token" });
    return;
  }
  if (req.method === "GET") {
    sendJson(res, 405, { error: "post only" });
    return;
  }
  const msg = await readBody(req);
  if (!msg || typeof msg !== "object") {
    sendJson(res, 400, { error: "expected json" });
    return;
  }
  const method = String(msg.method || "");
  if (method === "notifications/initialized") {
    res.writeHead(202, { "Cache-Control": "no-store" });
    res.end();
    return;
  }
  if (method === "initialize") {
    const session = randomUUID();
    sendJson(
      res,
      200,
      {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "yanylevin-agent-tools", version: "1" },
        },
      },
      { "mcp-session-id": session }
    );
    return;
  }
  if (method === "tools/list") {
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: toolList() },
    });
    return;
  }
  if (method === "tools/call") {
    const name = String(msg.params?.name || "");
    const args = msg.params?.arguments || {};
    const outcome = await dispatchAgentTool(name, args);
    const text =
      outcome.ok === true
        ? typeof outcome.result === "string"
          ? outcome.result
          : JSON.stringify(outcome.result ?? null)
        : String(outcome.error || "rejected");
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text }],
        isError: outcome.ok !== true,
      },
    });
    return;
  }
  sendJson(res, 200, {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code: -32601, message: `unknown method ${method}` },
  });
}

/**
 * One start per process, also while the first is still under way. At boot the
 * worker and a waiting chat ask at the same time. A second listener finds the
 * port taken by the first, so the worker took itself for another process, never
 * registered its token, and every custom tool answered 401 until it restarted.
 * @param {number} [port]
 */
export function startAgentToolsServer(port = Number(process.env.AGENT_TOOLS_PORT) || 4784) {
  if (listenPromise) return listenPromise;
  listenPromise = new Promise((resolve, reject) => {
    const httpServer = http.createServer((req, res) => {
      const path = String(req.url || "").split("?")[0];
      if (path !== "/mcp") {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      handleMcp(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : "failed" });
        }
      });
    });
    httpServer.on("error", (err) => {
      // The next call tries again.
      if (!server) listenPromise = null;
      if (err && err.code === "EADDRINUSE") {
        // Another yanylevin process (the agent worker) already hosts the tools
        // MCP on this port. Use it instead of failing the turn. It can serve
        // this process's cua-only tickets from the shared ticket directory.
        externalHost = true;
        resolve({ port, url: "http://127.0.0.1:" + port + "/mcp", external: true });
        return;
      }
      reject(err);
    });
    httpServer.listen(port, "127.0.0.1", () => {
      server = httpServer;
      externalHost = false;
      const addr = httpServer.address();
      const bound = typeof addr === "object" && addr ? addr.port : port;
      resolve({ port: bound, url: `http://127.0.0.1:${bound}/mcp` });
    });
  });
  return listenPromise;
}

/** True when another process owns the tools port and this one did not bind it. */
export function agentToolsHostedElsewhere() {
  return externalHost;
}

/** Test helper. Does not touch a live listener started for real. */
export function resetAgentToolsForTests() {
  turns.clear();
  schemas.clear();
}
