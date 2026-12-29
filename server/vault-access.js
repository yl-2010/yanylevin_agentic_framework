/**
 * Who may use the password vault (passwords.js), and who asked for it.
 *
 * Every agent may sign in to a site: find a login, and have the password or the
 * one-time code typed into the page. Which site, and for whom, is the agent's
 * own judgment (passwords skill). The rest is for the owner's own requests: what
 * prints or exports a secret, changes a saved login, syncs or sets up the vault,
 * or uses this Mac's own password.
 *
 * That part is checked in code, by things a shell command does not choose:
 *   - the processes above it, up to the app or server that started the agent
 *   - whose turn it is, which the agent worker saves here before it sends one
 *
 * This file is also a PreToolUse hook in .claude/settings.json, for a command
 * that goes around passwords.js to the keychain or the vault's folder. A copy
 * of this repo with no .claude/settings.json has to add it, as a command hook
 * that gets the tool call on stdin:
 *   node "$CLAUDE_PROJECT_DIR"/server/vault-access.js
 *
 * Every agent runs as the same Mac user, so this stops a request, a mistake and
 * a plain bypass. It is not a wall against code written to get past it.
 *
 * Keep the imports light. The hook runs often.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IN_TEST } from "./in-test.js";

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_MS = 24 * 60 * 60 * 1000;
let sweptAt = 0;

const REAL_DIR = join(homedir(), "Library", "Application Support", "yanylevin", "vault-access");
/** The T3 server whose agents work for many people. */
const AGENT_HOME = `${join(homedir(), ".t3-agent")}/`;
/** What an agent of the owner's hangs from: an app they opened, or their own SSH login. */
const OWN_ROOT = /\.app\/Contents\/|(?:^|\/)sshd/;

function saveDir() {
  if (process.env.VAULT_ACCESS_DIR) return process.env.VAULT_ACCESS_DIR;
  // A fake thread must not write to the real folder.
  return IN_TEST ? join(tmpdir(), "vault-access-test") : REAL_DIR;
}

const fileFor = (dir, thread) => join(dir, createHash("sha256").update(thread).digest("hex"));

/**
 * Save whose turn a thread is about to get. The next turn replaces it, because
 * a group chat can have a different person each time.
 * @param {string} thread
 * @param {boolean|undefined} owner whether it is the owner's alone. undefined: this send goes on with the turn before it
 * @param {string} [who] who asked, for the vault's log
 */
export function saveVaultAccess(thread, owner, who = "") {
  const id = String(thread || "").trim();
  if (!id || typeof owner !== "boolean") return;
  const dir = saveDir();
  const path = fileFor(dir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.new`, `${owner ? "owner" : "other"}\n${who}`, { mode: 0o600 });
  renameSync(`${path}.new`, path);
  const now = Date.now();
  if (now - sweptAt < SWEEP_MS) return;
  sweptAt = now;
  for (const name of readdirSync(dir)) {
    if (now - statSync(join(dir, name)).mtimeMs > KEEP_MS) rmSync(join(dir, name), { force: true });
  }
}

/** "owner", "other", or "" when the worker saved nothing for this thread. */
export function readVaultAccess(thread, dir = REAL_DIR) {
  return readTurn(thread, dir).turn;
}

function readTurn(thread, dir = REAL_DIR) {
  try {
    const [turn, ...who] = readFileSync(fileFor(dir, thread), "utf8").split("\n");
    return { turn: turn === "owner" ? "owner" : "other", who: who.join(" ").trim() };
  } catch (err) {
    return { turn: err?.code === "ENOENT" ? "" : "other", who: "" };
  }
}

/**
 * This process and everything above it, nearest first. `threads` are the T3
 * thread ids in each one's environment, so unsetting it in a shell hides nothing.
 * @returns {{ command: string, threads: string[] }[]}
 */
export function processChain(pid = process.pid) {
  const ps = (args) => execFileSync("/bin/ps", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const rows = new Map();
  for (const line of ps(["-axo", "pid=,ppid=,comm="]).split("\n")) {
    const found = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (found) rows.set(Number(found[1]), { parent: Number(found[2]), command: found[3] });
  }
  const pids = [];
  for (let id = pid; id > 1 && rows.has(id) && !pids.includes(id); id = rows.get(id).parent) pids.push(id);
  const threads = new Map();
  for (const line of ps(["eww", "-o", "pid=,command=", "-p", pids.join(",")]).split("\n")) {
    const id = Number(line.match(/^\s*(\d+)\s/)?.[1]);
    if (id) threads.set(id, [...line.matchAll(/\sT3CODE_THREAD_ID=([\w:.-]+)/g)].map((found) => found[1]));
  }
  return pids.map((id) => ({ command: rows.get(id).command, threads: threads.get(id) || [] }));
}

/** The background job that keeps the vault the same on both Macs. launchd adds an id for each connection. */
const SYNC_JOB = /^com\.yanylevin\.passwords-sync(?:-serve(?:\.[0-9A-F-]{36})?)?$/;
const SYNC_SCRIPT = fileURLToPath(new URL("./passwords-sync.js", import.meta.url));

/**
 * launchd started this very process as the sync's job, and it runs the sync and
 * nothing else: node options could load other code first. A process that only
 * lost its parent is not in launchd's list.
 * @param {string} list what `launchctl list` prints
 */
export function isSyncJob(list, { pid = process.pid, argv = process.argv, options = [...process.execArgv, process.env.NODE_OPTIONS || ""].join("") } = {}) {
  if (options) return false;
  if (argv[1] !== SYNC_SCRIPT || argv.length !== 3 || !["run", "serve"].includes(argv[2])) return false;
  return list.split("\n").some((line) => {
    const [id, , label = ""] = line.split("\t");
    return id === String(pid) && SYNC_JOB.test(label);
  });
}

function startedAsSyncJob() {
  try {
    return isSyncJob(execFileSync("/bin/launchctl", ["list"], { encoding: "utf8" }));
  } catch {
    return false;
  }
}

const ASK =
  "Signing in to a site still works here: list, fill, and otp with --browser, --session and --ref. The rest is only for the owner's own requests, so do not look for another way in. Say in one line that this part needs the owner.";

/**
 * Why this process may not use the vault, or "" when it may. Anything it cannot
 * tell is a no.
 * @param {{ dir?: string, chain?: ReturnType<typeof processChain>, agentHome?: string, signIn?: boolean }} [opts]
 *   signIn: it only signs in to a site, which goes for any agent, whoever asked
 */
export function vaultCallerProblem({ dir, chain, agentHome = AGENT_HOME, signIn = false } = {}) {
  let above;
  try {
    above = chain || processChain();
  } catch {
    return `The password vault could not check who is asking. ${ASK}`;
  }
  if (signIn && above.some((row) => row.command.startsWith(agentHome))) return "";
  const said = signIn ? [] : [...new Set(above.flatMap((row) => row.threads))].map((id) => readVaultAccess(id, dir));
  if (said.includes("other")) return `This chat turn is not from the password vault's owner. ${ASK}`;
  if (above.some((row) => row.command.startsWith(agentHome))) {
    // A delegate or a launched thread has no turn of its own on file.
    if (said.length && said.every((one) => one === "owner")) return "";
    return "Nothing says that the password vault's owner asked for this thread. The thread that got their message has to use the vault itself, or a subagent from the Agent tool.";
  }
  if (OWN_ROOT.test(above.at(-1)?.command || "")) return "";
  if (!chain && above.length === 1 && startedAsSyncJob()) return "";
  return "The password vault only works in an agent or a terminal that is still open, not in a detached process.";
}

/**
 * Who asked for what this process does, for the vault's log. It is what the
 * server saved with the turn, never what the command says.
 * @param {{ dir?: string, chain?: ReturnType<typeof processChain>, agentHome?: string, asker?: (thread: string) => Promise<string> }} [opts]
 *   asker: looks up a thread with no turn of its own on file, such as a delegate
 */
export async function vaultAsker({ dir, chain, agentHome = AGENT_HOME, asker } = {}) {
  let above;
  try {
    above = chain || processChain();
  } catch {
    return "not known";
  }
  for (const id of new Set(above.flatMap((row) => row.threads))) {
    const { turn, who } = readTurn(id, dir);
    if (who) return who;
    if (turn) return turn === "owner" ? "Yan" : "not only Yan (no name was saved)";
    const found = await asker?.(id).catch(() => "");
    if (found) return found;
  }
  return above.some((row) => row.command.startsWith(agentHome)) ? "not known" : "Yan's own app or terminal";
}

/** A sign-in with passwords.js itself, which has its own check. Code that loads the file is not one. */
const SIGN_IN = /(?<![\w.])(?:[\w./~$"{}-]*\/)?passwords\.js["']?\s+(?:list|fill|otp)\b/g;
const VAULT_COMMAND =
  /(?:passwords|passwords-sync|settings-sheet)\.js|\.yanylevin\/passwords|yanylevin\.passwords|\bsecurity['"]?\s+(?:-\S+\s+)*(?:-i\b|[a-z-]*(?:generic-password|internet-password|keychain))/;
const VAULT_FILE = /\.yanylevin\/passwords(?:\/|$)|\/server\/(?:passwords|passwords-sync|settings-sheet|vault-access)\.js$|\/Library\/Keychains(?:\/|$)/;

/** Whether a tool call reaches the part of the vault that is the owner's. @param {{ tool_input?: Record<string, unknown> }} input */
export function touchesVault(input) {
  const { command, file_path: file, path } = input?.tool_input || {};
  return VAULT_COMMAND.test(String(command || "").replace(SIGN_IN, "")) || [file, path].some((one) => VAULT_FILE.test(String(one || "")));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = touchesVault(JSON.parse(readFileSync(0, "utf8"))) && vaultCallerProblem();
  if (problem) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: problem },
      })
    );
  }
}
