import "./fake-senders.js";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserCustomTools, YAN_EMAIL } from "./agent-browser.js";
import { closeToolTurn, CUA_TOOL_NAMES, dispatchAgentTool, openToolTurn, setCuaCommandForTests, toolNamesForTicket } from "./t3-agent-tools.js";

const run = promisify(execFile);
const here = new URL(".", import.meta.url);

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** In a process of its own, because the server has no off switch. The fake T3 keeps what is registered. */
async function inWorker(port, body) {
  const script = `
    const { createT3LocalAgent, hostAgentTools, setT3ClientForTests } = await import(${JSON.stringify(new URL("t3-runtime.js", here).href)});
    const cwd = ${JSON.stringify(fileURLToPath(new URL("..", here)))};
    const registered = [];
    setT3ClientForTests({
      async call(name, args) {
        if (name === "t3_project_list") return { projects: [{ projectId: "p", workspaceRoot: cwd }] };
        if (name === "t3_mcp_server_update") registered.push(args.server);
        return { threadId: "t" };
      },
    });
    const chat = () => createT3LocalAgent({ model: { id: "claude-sonnet-5-6", params: [] }, cwd });
    const status = async () => {
      const { url, headers } = registered.at(-1);
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      return (await fetch(url, { method: "POST", headers, body })).status;
    };
    ${body}
    process.exit(0);`;
  const env = { ...process.env, AGENT_TOOLS_PORT: String(port) };
  const { stdout } = await run(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { env, timeout: 20_000 });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

describe("the tools server at boot", () => {
  it("registers a token that works when a chat is already waiting", async () => {
    const out = await inWorker(await freePort(), `
      const [hosted] = await Promise.all([hostAgentTools(), chat(), chat()]);
      console.log(JSON.stringify({ external: hosted.external, status: await status() }));`);
    assert.deepEqual(out, { external: false, status: 200 });
  });

  it("asks again whether a turn still has the Mac tools", async () => {
    let may = false;
    const ticket = openToolTurn({ tools: { hello: { execute: async () => "hi" } }, allowCua: true, mayUseCua: () => may });
    assert.match((await dispatchAgentTool("cua_snapshot", { ticket })).error || "", /Yan's turns only/);
    assert.equal((await dispatchAgentTool("hello", { ticket })).result, "hi");
    closeToolTurn(ticket);
  });

  it("leaves the registration to the process that has the port", async () => {
    const owner = createServer();
    await new Promise((resolve) => owner.listen(0, "127.0.0.1", resolve));
    try {
      const out = await inWorker(owner.address().port, `
        const [hosted] = await Promise.all([hostAgentTools(), chat()]);
        console.log(JSON.stringify({ external: hosted.external, registered: registered.length }));`);
      assert.deepEqual(out, { external: true, registered: 0 });
    } finally {
      owner.close();
    }
  });
});

describe("the Mac app tools", () => {
  const win = (app_name, window_id, z_index) => ({ app_name, window_id, z_index, pid: window_id * 10, title: "", layer: 0, is_on_screen: true });

  /** Runs one tool against a fake driver, and returns what the driver was asked. */
  async function drive(name, args, answer) {
    const calls = [];
    setCuaCommandForTests(async (bin, argv) => {
      const words = argv.filter((word) => word !== "--text" && word !== "call");
      const call = argv[0] === "call" ? { tool: words[0], args: JSON.parse(words[1]) } : { tool: bin, args: argv };
      calls.push(call);
      const shot = argv.indexOf("--screenshot-out-file");
      if (shot > 0) writeFileSync(argv[shot + 1], "pixels");
      return { ok: true, out: "", error: "", ...answer?.(call, calls.length) };
    });
    const ticket = openToolTurn({ allowCua: true, session: "agent-test" });
    try {
      return { calls, outcome: await dispatchAgentTool(name, { ticket, ...args }) };
    } finally {
      closeToolTurn(ticket);
      setCuaCommandForTests(null);
    }
  }

  it("finds the window of a named app, front one first, and returns the screenshot", async () => {
    const windows = [win("1Password", 1, 9), win("Microsoft Word", 2, 3), win("Microsoft Word", 3, 5)];
    const { calls, outcome } = await drive("cua_snapshot", { app: "Word" }, ({ tool }) => ({
      out: tool === "list_windows" ? JSON.stringify({ windows }) : "rows",
    }));
    assert.deepEqual(calls.map((call) => call.tool), ["list_windows", "get_window_state"]);
    assert.deepEqual(calls[1].args, { screenshot_format: "jpeg", session: "agent-test", pid: 30, window_id: 3 });
    assert.match(outcome.result, /^rows[\s\S]*window_id=2/);
    assert.deepEqual(outcome.image, { data: Buffer.from("pixels").toString("base64"), mimeType: "image/jpeg" });
  });

  it("opens an app that has no window", async () => {
    const { calls, outcome } = await drive("cua_snapshot", { app: "Calculator" }, ({ tool, args }) => {
      if (tool === "launch_app") return { out: JSON.stringify({ pid: 70 }) };
      if (tool === "list_windows") return { out: JSON.stringify({ windows: args.pid ? [win("Calculator", 7, 1)] : [] }) };
      return { out: "rows" };
    });
    assert.deepEqual(calls.map((call) => call.tool), ["list_windows", "launch_app", "list_windows", "get_window_state"]);
    assert.equal(outcome.ok, true);
  });

  it("sends a shortcut and a plain key as press_key, in the chat's own session", async () => {
    const save = await drive("cua_key", { key: "s", modifiers: ["cmd"], pid: 4 });
    assert.deepEqual(save.calls, [{ tool: "press_key", args: { key: "s", modifiers: ["cmd"], pid: 4, session: "agent-test" } }]);
    const enter = await drive("cua_key", { key: "return", pid: 4 });
    assert.deepEqual(enter.calls, [{ tool: "press_key", args: { key: "return", pid: 4, session: "agent-test" } }]);
  });

  it("can ask for the foreground, which the driver wants for a context menu", async () => {
    const args = { element_token: "s00000001:1", button: "right", delivery_mode: "foreground" };
    const { calls } = await drive("cua_click", args);
    assert.deepEqual(calls, [{ tool: "click", args: { ...args, session: "agent-test" } }]);
  });

  it("starts the driver when it is not running, and tries again", async () => {
    const { calls, outcome } = await drive("cua_scroll", { direction: "down", pid: 4 }, (_call, n) =>
      n === 1 ? { ok: false, error: "Cua Driver daemon is not running" } : {});
    assert.deepEqual(calls.map((call) => call.tool), ["scroll", "/usr/bin/open", "scroll"]);
    assert.equal(outcome.ok, true);
  });

  it("refuses a turn that is not Yan's", async () => {
    const ticket = openToolTurn({ tools: { message_agent: {} } });
    const { error } = await dispatchAgentTool("cua_snapshot", { ticket });
    closeToolTurn(ticket);
    assert.match(error, /not on this turn/);
  });
});

describe("a job of the owner's", () => {
  const names = (ticket) => toolNamesForTicket(ticket).sort();

  it("gets the Mac app tools and the Chrome tools of the owner's chats", () => {
    const ticket = openToolTurn({ allowCua: true });
    const chat = Object.keys(browserCustomTools({ email: YAN_EMAIL }));
    assert.deepEqual(names(ticket), [...CUA_TOOL_NAMES, ...chat].sort());
    closeToolTurn(ticket);
    assert.deepEqual(names(ticket), []);
  });

  it("is served by the process that has the tools port, until the job ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tickets-"));
    const script = `
      const { closeToolTurn, openToolTurn } = await import(${JSON.stringify(new URL("t3-agent-tools.js", here).href)});
      const ticket = openToolTurn({ allowCua: true });
      console.log(ticket);
      process.stdin.once("data", () => { closeToolTurn(ticket); process.exit(0); });`;
    const env = { ...process.env, AGENT_TOOLS_TICKET_DIR: dir };
    const job = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "inherit"] });
    try {
      const ticket = String((await once(job.stdout, "data"))[0]).trim();
      const ask = (name, args = {}) => run(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
        const { dispatchAgentTool } = await import(${JSON.stringify(new URL("t3-agent-tools.js", here).href)});
        console.log(JSON.stringify(await dispatchAgentTool(${JSON.stringify(name)}, ${JSON.stringify({ ...args, ticket })})));`], { env })
        .then(({ stdout }) => JSON.parse(stdout));
      // Not a web address, so no Chrome starts.
      assert.match((await ask("browser_navigate", { url: "file:///x" })).result, /must be http/);
      assert.match((await ask("message_agent")).error, /not on this turn/);
      job.stdin.write("end");
      await once(job, "exit");
      assert.match((await ask("browser_navigate", { url: "file:///x" })).error, /wrong ticket/);
    } finally {
      job.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
