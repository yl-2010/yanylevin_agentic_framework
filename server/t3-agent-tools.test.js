import "./fake-senders.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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
