import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(join(tmpdir(), "vault-access-"));
process.env.VAULT_ACCESS_DIR = DIR;
process.env.SUBAGENT_LIMITS_DIR = mkdtempSync(join(tmpdir(), "vault-limits-"));
const { processChain, readVaultAccess, saveVaultAccess, touchesVault, vaultCallerProblem } = await import("./vault-access.js");
const { createMemoryT3Client, createT3LocalAgent, setT3ClientForTests } = await import("./t3-runtime.js");

after(() => [DIR, process.env.SUBAGENT_LIMITS_DIR].forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const VAULT = fileURLToPath(new URL("./passwords.js", import.meta.url));
const SPEC = { id: "claude-haiku-5-5", params: [{ id: "effort", value: "medium" }] };
const APP = { command: "/Applications/T3 Code.app/Contents/MacOS/T3 Code", threads: [] };
const AGENTS = { command: "/agents/runtime/t3", threads: [] };
const node = (...threads) => ({ command: "node", threads });
const problem = (...chain) => vaultCallerProblem({ dir: DIR, chain, agentHome: "/agents/" });

describe("who may use the password vault", () => {
  saveVaultAccess("t-owner", true);
  saveVaultAccess("t-guest", false);

  it("lets in the owner's turn, coding threads, and terminals", () => {
    assert.equal(problem(node("t-owner"), AGENTS), "");
    assert.equal(problem(node("t-coding"), APP), "");
    assert.equal(problem(node(), { command: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal", threads: [] }), "");
    assert.equal(problem(node(), { command: "/usr/libexec/sshd-session", threads: [] }), "");
  });

  it("refuses a guest's turn, even with the thread id hidden or replaced in the shell", () => {
    assert.match(problem(node("t-guest"), AGENTS), /not from the password vault's owner/);
    const claude = { command: "claude", threads: ["t-guest"] };
    assert.match(problem(node(), claude, AGENTS), /not from the password vault's owner/);
    assert.match(problem(node("t-owner"), claude, AGENTS), /not from the password vault's owner/);
  });

  it("refuses what it cannot tell", () => {
    assert.match(problem(node("t-delegate"), AGENTS), /Nothing says/);
    assert.match(problem(node(), AGENTS), /Nothing says/);
    assert.match(problem(node("t-owner"), node("t-delegate"), AGENTS), /Nothing says/);
    assert.match(problem(node()), /detached/);
    assert.match(problem(node(), { command: "/opt/homebrew/bin/tmux", threads: [] }), /detached/);
  });

  it("follows the newest turn, and a send with no word on it changes nothing", () => {
    saveVaultAccess("t-group", true);
    saveVaultAccess("t-group", undefined);
    assert.equal(readVaultAccess("t-group", DIR), "owner");
    saveVaultAccess("t-group", false);
    assert.equal(readVaultAccess("t-group", DIR), "other");
    assert.equal(readVaultAccess("t-none", DIR), "");
  });

  it("sees the thread id a parent process started with", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      env: { ...process.env, T3CODE_THREAD_ID: "t-parent" },
    });
    try {
      await new Promise((done) => child.once("spawn", done));
      assert.deepEqual(processChain(child.pid)[0].threads, ["t-parent"]);
    } finally {
      child.kill();
    }
  });

  it("is saved for the thread before the turn is sent", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      const agent = await createT3LocalAgent({ model: SPEC, cwd: "/tmp" });
      const saved = [];
      const call = fake.call;
      fake.call = async (name, args) => {
        if (name === "t3_thread_send") saved.push(readVaultAccess(String(args.threadId), DIR));
        return call.call(fake, name, args);
      };
      for (const ownerTurn of [true, false]) await (await agent.send("hi", { model: SPEC, ownerTurn })).wait();
      assert.deepEqual(saved, ["owner", "other"]);
    } finally {
      setT3ClientForTests(null);
    }
  });

  it("is saved as it is when the turn goes out, not when it was made ready", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      let owner = true;
      let limits = "OLD";
      const call = fake.call;
      const agent = await createT3LocalAgent({ model: SPEC, cwd: "/tmp" });
      let saved = "";
      fake.call = async (name, args) => {
        // Someone writes while T3 is told which model to use.
        if (name === "t3_thread_configure") [owner, limits] = [false, "NEW"];
        if (name === "t3_thread_send") saved = `${readVaultAccess(String(args.threadId), DIR)} ${readFileSync(join(process.env.SUBAGENT_LIMITS_DIR, readdirSync(process.env.SUBAGENT_LIMITS_DIR)[0]), "utf8").includes("NEW")}`;
        return call.call(fake, name, args);
      };
      await (await agent.send("hi", { model: SPEC, ownerTurn: () => owner, subagentLimits: () => limits })).wait();
      assert.equal(saved, "other true");
    } finally {
      setT3ClientForTests(null);
    }
  });

  it("stops every vault command on a guest's turn before anything is read", () => {
    const vault = mkdtempSync(join(tmpdir(), "vault-guest-"));
    const env = { ...process.env, T3CODE_THREAD_ID: "t-guest", PASSWORDS_DIR: vault, PASSWORDS_BACKEND: "file", VAULT_ACCESS_DIR: DIR };
    for (const args of [["list"], ["edit"], ["remove"], ["history"], ["restore"], ["backup"], ["fill"], ["otp"], ["unlock-dialog"], ["sudo", "--reason", "x", "--", "/usr/bin/true"], ["set-mac"]]) {
      const out = spawnSync(process.execPath, [VAULT, ...args], { env, encoding: "utf8", input: "" });
      assert.equal(out.status, 1, args[0]);
      assert.match(out.stderr, /not from the password vault's owner/);
      assert.equal(out.stdout, "");
    }
    rmSync(vault, { recursive: true, force: true });
  });
});

describe("the hook", () => {
  it("knows a command or a file that reaches the vault", () => {
    for (const command of [
      "node server/passwords.js list",
      "security find-generic-password -s x -w",
      "/usr/bin/security -i < x",
      "security dump-keychain -d",
      "cat ~/.yanylevin/passwords/index.json",
    ]) {
      assert.equal(touchesVault({ tool_input: { command } }), true, command);
    }
    assert.equal(touchesVault({ tool_input: { file_path: "/Users/x/.yanylevin/passwords/access.jsonl" } }), true);
    for (const name of ["vault-access", "settings-sheet"]) {
      assert.equal(touchesVault({ tool_input: { file_path: `/r/server/${name}.js` } }), true);
    }
    for (const command of ["git log", "grep password notes.md", "echo security is important"]) {
      assert.equal(touchesVault({ tool_input: { command } }), false, command);
    }
    assert.equal(touchesVault({ tool_input: { file_path: "/r/a.md", content: "run passwords.js" } }), false);
    assert.equal(touchesVault({}), false);
  });

  // The public copy of this repo has no hooks in .claude/settings.json.
  let settings = null;
  try {
    settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  it("is set for every tool that can reach it, and says nothing about other calls", { skip: !settings?.hooks }, () => {
    const row = settings.hooks.PreToolUse.find((one) => /vault-access\.js/.test(one.hooks[0].command));
    for (const tool of ["Bash", "Read", "Edit", "Write"]) assert.match(tool, new RegExp(`^(?:${row.matcher})$`));
    const env = { ...process.env, CLAUDE_PROJECT_DIR: fileURLToPath(new URL("..", import.meta.url)) };
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "grep password notes.md" } });
    const out = spawnSync("/bin/sh", ["-c", row.hooks[0].command], { input, env, encoding: "utf8" });
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, "", ""]);
    for (const word of ["password", "vault-access", "settings-sheet"]) assert.ok(row.hooks[0].command.includes(`*${word}*`), word);
  });
});
