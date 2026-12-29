import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(join(tmpdir(), "vault-access-"));
process.env.VAULT_ACCESS_DIR = DIR;
process.env.SUBAGENT_LIMITS_DIR = mkdtempSync(join(tmpdir(), "vault-limits-"));
const { processChain, readVaultAccess, saveVaultAccess, touchesVault, vaultAsker, vaultCallerProblem } = await import("./vault-access.js");
const { createMemoryT3Client, createT3LocalAgent, setT3ClientForTests } = await import("./t3-runtime.js");

after(() => [DIR, process.env.SUBAGENT_LIMITS_DIR].forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const VAULT = fileURLToPath(new URL("./passwords.js", import.meta.url));
const SPEC = { id: "claude-haiku-5-5", params: [{ id: "effort", value: "medium" }] };
const APP = { command: "/Applications/T3 Code.app/Contents/MacOS/T3 Code", threads: [] };
const AGENTS = { command: "/agents/runtime/t3", threads: [] };
const node = (...threads) => ({ command: "node", threads });
const problem = (...chain) => vaultCallerProblem({ dir: DIR, chain, agentHome: "/agents/" });

const signIn = (...chain) => vaultCallerProblem({ dir: DIR, chain, agentHome: "/agents/", signIn: true });
const asker = (chain, lookup) => vaultAsker({ dir: DIR, chain, agentHome: "/agents/", asker: lookup });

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

  it("lets every agent sign in to a site, whoever asked", () => {
    for (const chain of [[node("t-owner"), AGENTS], [node("t-guest"), AGENTS], [node("t-delegate"), AGENTS], [node(), AGENTS], [node("t-coding"), APP]]) {
      assert.equal(signIn(...chain), "");
    }
    // Not about who asked: nothing owns this process.
    assert.match(signIn(node()), /detached/);
  });

  it("knows who asked, from what the server saved and never from the command", async () => {
    const bob = 'Bob Person (not Yan), on Teams, in the group "Trip chat" (account confirmed: teams:bob)';
    saveVaultAccess("t-bob", false, bob);
    saveVaultAccess("t-yan", true, "Yan, in the web app (account confirmed)");
    assert.equal(readVaultAccess("t-bob", DIR), "other");
    assert.equal(readVaultAccess("t-yan", DIR), "owner");
    assert.equal(await asker([node("t-bob"), AGENTS]), bob);
    assert.equal(await asker([node(), node("t-yan"), AGENTS]), "Yan, in the web app (account confirmed)");
    assert.equal(await asker([node("t-delegate"), AGENTS], async (id) => (id === "t-delegate" ? bob : "")), bob);
    assert.equal(await asker([node("t-delegate"), AGENTS], async () => Promise.reject(new Error("no file"))), "not known");
    assert.equal(await asker([node("t-guest"), AGENTS]), "not only Yan (no name was saved)");
    assert.equal(await asker([node("t-coding"), APP], async () => ""), "Yan's own app or terminal");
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

  it("lets a guest's turn sign in without showing the secret, and stops every other command before anything is read", () => {
    const vault = mkdtempSync(join(tmpdir(), "vault-guest-"));
    const bin = mkdtempSync(join(tmpdir(), "vault-guest-bin-"));
    const who = "Bob Person (not Yan), on Teams, in a DM (account confirmed: teams:bob)";
    saveVaultAccess("t-guest-cli", false, who);
    saveVaultAccess("t-owner-cli", true, "Yan, in the web app (account confirmed)");
    writeFileSync(join(bin, "ardia"), `#!/bin/sh\ncat > "${bin}/typed.txt"\necho filled\n`);
    chmodSync(join(bin, "ardia"), 0o755);
    // The nearest saved thread counts for nothing here but the log: one that is not the owner's closes it.
    const cli = (thread, args, input = "") =>
      spawnSync(process.execPath, [VAULT, ...args], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, T3CODE_THREAD_ID: thread, PASSWORDS_DIR: vault, PASSWORDS_BACKEND: "file", VAULT_ACCESS_DIR: DIR },
        encoding: "utf8",
        input,
      });
    const made = JSON.parse(cli("t-owner-cli", ["add", "--title", "Recipes", "--url", "https://recipes.example/login", "--username", "yan", "--password-stdin"], "made-up-secret").stdout);
    const page = ["--id", made.id, "--reason", "Read a recipe", "--browser", "ardia", "--session", "recipes-1", "--ref", "e3"];

    const listed = cli("t-guest-cli", ["list", "--query", "recipes"]);
    assert.equal(JSON.parse(listed.stdout)[0].id, made.id);
    const filled = cli("t-guest-cli", ["fill", ...page]);
    assert.deepEqual([filled.status, filled.stdout], [0, "filled\n"]);
    assert.match(readFileSync(join(bin, "typed.txt"), "utf8"), /made-up-secret/);
    assert.doesNotMatch(listed.stdout + listed.stderr + filled.stderr, /made-up-secret/);
    assert.match(cli("t-guest-cli", ["otp", ...page]).stderr, /no one-time code/);

    const log = readFileSync(join(vault, "access.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(log.map((row) => [row.kind, row.askedBy]), [["fill", who]]);

    for (const args of [["otp", "--id", made.id, "--reason", "x"], ["add"], ["edit"], ["remove"], ["history"], ["restore"], ["backup"], ["import", "x"], ["apple-csv"], ["clear-outbox"], ["unlock-dialog"], ["sudo", "--reason", "x", "--", "/usr/bin/true"], ["set-mac"]]) {
      const out = cli("t-guest-cli", args);
      assert.equal(out.status, 1, args[0]);
      assert.match(out.stderr, /not from the password vault's owner/);
      assert.equal(out.stdout, "");
    }
    for (const dir of [vault, bin]) rmSync(dir, { recursive: true, force: true });
  });
});

describe("the hook", () => {
  it("knows a command or a file that reaches the owner's part of the vault", () => {
    for (const command of [
      "node server/passwords.js edit --id x --generate",
      "node server/passwords.js list && node server/passwords.js backup",
      `node -e 'import("./server/passwords.js").then((p) => p.fillAccount({}))'`,
      "node server/passwords.js fill --id x; cat ~/.yanylevin/passwords/access.jsonl",
      "node server/passwords-sync.js push --id x",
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
    for (const command of [
      "node server/passwords.js list --query github",
      "cd ~/github/yanylevin && node ./server/passwords.js fill --id x --reason y --browser ardia --session s --ref e1",
      'node "/Users/x/github/yanylevin/server/passwords.js" otp --id x --browser ardia --ref e1',
      "git log",
      "grep password notes.md", "echo security is important"]) {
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
