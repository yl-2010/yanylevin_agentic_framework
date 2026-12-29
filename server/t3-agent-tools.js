/**
 * MCP the agent worker hosts for Personal Agent custom tools.
 * Registered on the agent-home project only (127.0.0.1:4773, ~/.t3-agent).
 * Each call must carry the per-turn ticket injected into that prompt.
 * A missing ticket, a stale ticket, or a tool outside that turn's allowlist
 * is rejected. A nightly or a one-shot of the owner's opens one for the Mac app
 * tools only.
 */

import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { browserCustomTools, closeAgentBrowser, YAN_EMAIL } from "./agent-browser.js";

export const CUA_TOOL_NAMES = [
  "cua_snapshot",
  "cua_click",
  "cua_type",
  "cua_key",
  "cua_scroll",
];

const CUA_DRIVER_TOOL = {
  cua_click: "click",
  cua_type: "type_text",
  cua_key: "press_key",
  cua_scroll: "scroll",
};

const CUA_TARGET = {
  element_token: { type: "string", description: "Row N of the last snapshot, as <snapshot_id>:N. Carries the window." },
  pid: { type: "integer" },
  window_id: { type: "integer" },
  x: { type: "number", description: "Screenshot pixel, for what has no row. Needs y, pid and window_id." },
  y: { type: "number" },
  delivery_mode: {
    type: "string",
    enum: ["background", "foreground"],
    description: "Background by default. Use foreground, which brings the window to the front for a moment, only when the driver asks for it.",
  },
};

const CUA_SCHEMAS = {
  cua_snapshot: {
    description:
      "Read one Mac app window: its rows and a screenshot. Pass app, which opens the app in the background if needed and picks its front window, or pass pid and window_id. With no arguments it lists the open windows. Take a new one after each action, because old tokens go stale. Yan's turns only.",
    properties: {
      app: { type: "string", description: "App name or bundle id." },
      pid: { type: "integer" },
      window_id: { type: "integer" },
      query: { type: "string", description: "Only rows with this text. a|b matches either." },
      max_elements: { type: "integer", description: "Row limit, 250 by default. Raise it when the tree is truncated." },
      include_screenshot: { type: "boolean", description: "Default true." },
    },
  },
  cua_click: {
    description: "Click in a Mac app: an element_token, or x and y. Yan's turns only.",
    properties: {
      ...CUA_TARGET,
      button: { type: "string", enum: ["left", "right", "middle"] },
      count: { type: "integer", description: "2 for a double-click." },
    },
  },
  cua_type: {
    description:
      "Type text into a Mac app: into an element_token, or into the focused field of pid and window_id. For Return, Tab or a shortcut use cua_key. Yan's turns only.",
    properties: { text: { type: "string" }, ...CUA_TARGET },
    required: ["text"],
  },
  cua_key: {
    description:
      "Press a key or a shortcut in a Mac app. Command-S is key s with modifiers [cmd]. Pass pid and window_id, or an element_token. Yan's turns only.",
    properties: {
      key: { type: "string", description: "return, tab, escape, up, down, left, right, space, delete, home, end, pageup, pagedown, f1 to f12, or one letter or digit. For * use key 8 with shift, or cua_type in a text field." },
      modifiers: { type: "array", items: { type: "string", enum: ["cmd", "shift", "option", "ctrl", "fn"] } },
      ...CUA_TARGET,
    },
    required: ["key"],
  },
  cua_scroll: {
    description: "Scroll a Mac app at an element_token, or at x and y. Yan's turns only.",
    properties: {
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", description: "Wheel notches, 1 to 50. Default 3." },
      ...CUA_TARGET,
    },
    required: ["direction"],
  },
};

/**
 * Old names of custom tools. A Claude session that is still open keeps the tool
 * list it started with. start_subagent was renamed on 2026-12-22, because the
 * thread a router starts is not a subagent.
 */
const OLD_TOOL_NAMES = { start_subagent: "start_thread" };

/** @type {Map<string, { allow: Set<string>, tools: Record<string, { execute?: Function }>, allowCua: boolean, mayUseCua?: () => boolean, session: string }>} */
const turns = new Map();

/** @type {Map<string, { description: string, inputSchema: object }>} */
const schemas = new Map();

/** The Chrome tools of the owner's chats, for a job of the owner's, in a tab of its own. */
const ownerBrowserTools = (ticket) => browserCustomTools({ email: YAN_EMAIL }, ticket);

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
  for (const [name, tool] of Object.entries({ ...ownerBrowserTools(""), ...tools })) {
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
 * tools port 4784. Tickets of the owner's jobs are also written here, so the
 * process that owns the port can serve the Mac app and Chrome tools for a turn
 * another process opened. A chat's custom tools never leave their process.
 */
const SHARED_TICKET_DIR =
  process.env.AGENT_TOOLS_TICKET_DIR ||
  join(homedir(), "Library", "Application Support", "yanylevin", "agent-tool-tickets");
const SHARED_TICKET_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function sharedTicketPath(ticket) {
  return join(SHARED_TICKET_DIR, ticket + ".json");
}

function writeSharedTicket(ticket, session) {
  try {
    mkdirSync(SHARED_TICKET_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      sharedTicketPath(ticket),
      JSON.stringify({ allowCua: true, session, pid: process.pid, at: Date.now() }),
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

/** What a job of the owner's may call. */
function ownerJobTurn(ticket, session) {
  const tools = ownerBrowserTools(ticket);
  return { allow: new Set([...CUA_TOOL_NAMES, ...Object.keys(tools)]), tools, allowCua: true, session };
}

function readSharedTicket(ticket) {
  if (!/^[0-9a-f-]{36}$/i.test(ticket)) return null;
  const path = sharedTicketPath(ticket);
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (age > SHARED_TICKET_MAX_AGE_MS || !pidAlive(Number(row?.pid))) return null;
    if (row?.allowCua !== true) return null;
    return ownerJobTurn(ticket, String(row.session || ticket));
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   tools?: Record<string, { description?: string, inputSchema?: object, execute?: Function }>,
 *   allowCua?: boolean,
 *   mayUseCua?: () => boolean,
 *   session?: string,
 * }} opts mayUseCua: asked again at each call, for a turn that can lose the right to it. allowCua with no tools is a job of the owner's, and it gets the
 *   Chrome tools too. A chat brings its own. session is the cua-driver session. One per chat keeps its element
 *   tokens apart from another agent's and gives it a cursor of its own.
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
  const session = opts.session || ticket;
  if (opts.allowCua === true && Object.keys(tools).length === 0) {
    turns.set(ticket, ownerJobTurn(ticket, session));
    writeSharedTicket(ticket, session);
  } else {
    turns.set(ticket, { allow, tools, allowCua: opts.allowCua === true, mayUseCua: opts.mayUseCua, session });
  }
  return ticket;
}

/** @param {string} ticket */
export function closeToolTurn(ticket) {
  const id = String(ticket || "");
  turns.delete(id);
  removeSharedTicket(id);
  // The tab of a job that ran here. In another process it closes when idle.
  if (id) closeAgentBrowser(id).catch(() => {});
}

/**
 * @param {string} ticket
 * @returns {string[]}
 */
export function toolNamesForTicket(ticket) {
  const key = String(ticket || "");
  const turn = turns.get(key) || readSharedTicket(key);
  return turn ? [...turn.allow] : [];
}

/**
 * @param {string} asked
 * @param {Record<string, unknown>} args
 */
export async function dispatchAgentTool(asked, args) {
  const name = Object.hasOwn(OLD_TOOL_NAMES, asked) ? OLD_TOOL_NAMES[asked] : asked;
  const ticket = String(args?.ticket || "").trim();
  const turn = turns.get(ticket) || readSharedTicket(ticket);
  if (!turn) return { ok: false, error: "rejected: missing or wrong ticket" };
  if (!turn.allow.has(name)) return { ok: false, error: "rejected: tool not on this turn" };
  if (CUA_TOOL_NAMES.includes(name)) {
    if (!turn.allowCua || turn.mayUseCua?.() === false) return { ok: false, error: "rejected: cua tools are Yan's turns only" };
    const { ticket: _ticket, ...rest } = args || {};
    return runCua(name, { ...rest, session: turn.session });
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

const CUA_APP = "/Applications/CuaDriver.app";
/** The app's own binary, so a PATH without ~/.local/bin does not matter. */
const CUA_APP_BIN = `${CUA_APP}/Contents/MacOS/cua-driver`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} bin
 * @param {string[]} argv
 * @returns {Promise<{ ok: boolean, out: string, error: string }>}
 */
function runCommand(bin, argv) {
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", (error) => {
      const missing = error && error.code === "ENOENT";
      resolve({
        ok: false,
        out: "",
        error: missing
          ? "cua-driver is not installed. Mac app control needs the cua-driver command."
          : error instanceof Error
            ? error.message
            : String(error),
      });
    });
    child.on("close", (code) => {
      const error = code === 0 ? "" : (err.trim() || out.trim() || `${argv.slice(0, 3).join(" ")} exited ${code}`);
      resolve({ ok: code === 0, out: out.trim(), error });
    });
  });
}

let runCuaCommand = runCommand;
/** Tests put a stand-in here, so they touch no app. */
export function setCuaCommandForTests(fn) {
  runCuaCommand = fn || runCommand;
}

/** One driver call. Starts the driver and tries again when it is not running. */
async function callCua(argv) {
  const bin = existsSync(CUA_APP_BIN) ? CUA_APP_BIN : "cua-driver";
  let result = await runCuaCommand(bin, ["call", ...argv]);
  if (result.ok || !/daemon is not running/i.test(result.error)) return result;
  // Through LaunchServices, so macOS uses the app's own permissions.
  const opened = await runCuaCommand("/usr/bin/open", ["-n", "-g", CUA_APP, "--args", "serve"]);
  if (!opened.ok) return { ...result, error: `${result.error}\n${opened.error}` };
  for (let i = 0; i < 20 && !result.ok && /daemon is not running/i.test(result.error); i += 1) {
    await pause(500);
    result = await runCuaCommand(bin, ["call", ...argv]);
  }
  return result;
}

async function listCuaWindows(filter) {
  const result = await callCua(["list_windows", JSON.stringify(filter)]);
  if (!result.ok) throw new Error(result.error);
  return (JSON.parse(result.out).windows || [])
    .filter((win) => !win.kind && (win.layer === 0 || win.layer === 8))
    .sort((a, b) => Number(b.is_on_screen) - Number(a.is_on_screen) || (b.z_index ?? -1) - (a.z_index ?? -1));
}

/** The windows of an app, front one first. Opens the app when it has none. */
async function cuaAppWindows(app, session) {
  const found = await listCuaWindows({ app, session });
  // The driver matches part of a name, so "Word" also finds 1Password.
  const asked = app.toLowerCase();
  const name = (win) => String(win.app_name || "").toLowerCase();
  const exact = found.filter((win) => name(win) === asked);
  const windows = exact.length ? exact : found.filter((win) => ` ${name(win)} `.includes(` ${asked} `));
  if (windows.length) return { windows };
  const key = /^[\w-]+(\.[\w-]+){2,}$/.test(app) ? "bundle_id" : "name";
  const opened = await callCua(["launch_app", JSON.stringify({ [key]: app, session })]);
  if (!opened.ok) {
    if (found.length) return { windows: found };
    throw new Error(opened.error);
  }
  const { pid } = JSON.parse(opened.out);
  for (let i = 0; i < 10; i += 1) {
    const own = await listCuaWindows({ pid, session });
    if (own.length) return { windows: own };
    await pause(500);
  }
  return { windows: [], pid };
}

const cuaWindowLine = (win) => `- ${win.app_name} "${win.title || ""}" pid=${win.pid} window_id=${win.window_id}`;

async function cuaSnapshot({ app, ...args }) {
  const { session } = args;
  let others = [];
  if (!args.pid || !args.window_id) {
    let windows;
    if (app && !args.window_id && !args.pid) {
      const result = await cuaAppWindows(String(app), session);
      if (!result.windows.length) {
        return { ok: true, result: `${app} is open with pid=${result.pid} but has no window yet. Snapshot it again.` };
      }
      windows = result.windows;
    } else {
      windows = await listCuaWindows(args.pid ? { pid: args.pid, session } : { session });
      if (!args.pid && !args.window_id) return { ok: true, result: ["Open windows:", ...windows.map(cuaWindowLine)].join("\n") };
      if (args.window_id) windows = windows.filter((win) => win.window_id === args.window_id);
    }
    if (!windows.length) return { ok: false, error: "No such window. Call cua_snapshot with no arguments to list the open windows." };
    args.pid = windows[0].pid;
    args.window_id = windows[0].window_id;
    others = windows.slice(1);
  }
  const dir = mkdtempSync(join(tmpdir(), "cua-snapshot-"));
  const shot = join(dir, "window.jpg");
  try {
    const payload = JSON.stringify({ screenshot_format: "jpeg", ...args });
    const state = await callCua(["--text", "get_window_state", payload, "--screenshot-out-file", shot]);
    if (!state.ok) return { ok: false, error: state.error };
    return {
      ok: true,
      result: others.length ? [state.out, "", "Other windows of this app:", ...others.map(cuaWindowLine)].join("\n") : state.out,
      ...(existsSync(shot) ? { image: { data: readFileSync(shot).toString("base64"), mimeType: "image/jpeg" } } : {}),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function runCua(name, args) {
  try {
    if (name === "cua_snapshot") return await cuaSnapshot(args);
    const result = await callCua(["--text", CUA_DRIVER_TOOL[name], JSON.stringify(args)]);
    return result.ok ? { ok: true, result: result.out || "ok" } : { ok: false, error: result.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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
        content: [{ type: "text", text }, ...(outcome.image ? [{ type: "image", ...outcome.image }] : [])],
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
