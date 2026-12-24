/**
 * Local password vault. Secrets stay in the login keychain. The index and
 * the access log in ~/.yanylevin/passwords have no secrets. Nothing here
 * prints a site password.
 */

import { createHash, createHmac, randomInt } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, rmdir, stat, unlink, writeFile, appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatPacificTime } from "./chat-log.js";
import { defaultSheet } from "./settings-sheet.js";
import { vaultCallerProblem } from "./vault-access.js";

const PASSWORD_SERVICE = "yanylevin.passwords";
const OTP_SERVICE = "yanylevin.passwords.otp";
const NOTES_SERVICE = "yanylevin.passwords.notes";
const MAC_SERVICE = "yanylevin.passwords.mac";
const MAC_ACCOUNT = "login";

const MAC_APPS = new Set([
  "passwords",
  "securityagent",
  "authenticationservicesagent",
  "coreauthui",
]);

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function passwordsDir() {
  return join(homedir(), ".yanylevin", "passwords");
}

function resolveVault(opts = {}) {
  const env = opts.env || process.env;
  const dir = resolve(opts.dir || env.PASSWORDS_DIR || passwordsDir());
  let backend = opts.backend || (env.PASSWORDS_BACKEND === "file" ? "file" : "keychain");
  if (backend !== "file" && backend !== "keychain") backend = "keychain";
  if (backend === "file" && dir === resolve(passwordsDir())) {
    throw new Error("file backend cannot use the real password directory");
  }
  return { dir, backend };
}

/** @type {string|null} */
let callerProblem = null;

/**
 * Only the owner's agents. A chat someone else started gets nothing, whatever
 * its prompt says. Tests may point the check at a folder of their own, and the
 * real vault never takes that from the environment.
 */
function requireOwner(vault, env = process.env) {
  const dir = vault.backend === "file" ? env.VAULT_ACCESS_DIR : undefined;
  callerProblem ??= vaultCallerProblem({ dir });
  if (callerProblem) throw new Error(callerProblem);
}

function chomp(text) {
  const s = String(text ?? "");
  if (s.endsWith("\r\n")) return s.slice(0, -2);
  if (s.endsWith("\n")) return s.slice(0, -1);
  return s;
}

function redact(text, secret) {
  const raw = String(text ?? "");
  const hidden = String(secret ?? "");
  if (!hidden) return raw;
  // The Ardia script holds the secret as a JSON string, so hide that form too.
  const escaped = JSON.stringify(hidden).slice(1, -1);
  return raw.split(hidden).join("[redacted]").split(escaped).join("[redacted]");
}

function run(cmd, args, stdin) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(cmd, args, {
      stdio: [stdin == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      if (code === 0) {
        resolveRun({ stdout, stderr });
        return;
      }
      const error = new Error((stderr || stdout || `${cmd} exited ${code}`).trim());
      error.code = code;
      reject(error);
    });
    if (stdin != null) child.stdin.end(stdin);
  });
}

function secretFile(dir, service, account) {
  const safe = (value) => String(value).replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(dir, "secrets", safe(service), safe(account));
}

async function setSecret(vault, service, account, secret, label) {
  const value = String(secret ?? "");
  if (vault.backend === "file") {
    const file = secretFile(vault.dir, service, account);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, value, { mode: 0o600 });
    await chmod(file, 0o600);
    return;
  }
  requireOwner(vault);
  const args = [
    "add-generic-password",
    "-U",
    "-s",
    service,
    "-a",
    account,
    "-l",
    String(label || service).replace(/\s+/g, " ").slice(0, 200),
    "-X",
    Buffer.from(value, "utf8").toString("hex"),
  ];
  // Arguments show in the process list, so the command goes in on stdin.
  // `security -i` cuts a line at 4096 bytes, which only a long note reaches.
  const line = `${args.map((arg) => `"${arg.replace(/["\\]/g, "\\$&")}"`).join(" ")}\n`;
  if (Buffer.byteLength(line) < 4000) await run("/usr/bin/security", ["-i"], line);
  else await run("/usr/bin/security", args);
}

async function getSecret(vault, service, account) {
  if (vault.backend === "file") {
    try {
      return await readFile(secretFile(vault.dir, service, account), "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return "";
      throw err;
    }
  }
  requireOwner(vault);
  try {
    const { stdout } = await run("/usr/bin/security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      account,
      "-w",
    ]);
    return chomp(stdout);
  } catch (err) {
    if (err.code === 44 || /could not be found/i.test(err.message || "")) return "";
    throw err;
  }
}

async function deleteSecret(vault, service, account) {
  if (vault.backend === "file") {
    await unlink(secretFile(vault.dir, service, account)).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    return;
  }
  try {
    await run("/usr/bin/security", [
      "delete-generic-password",
      "-s",
      service,
      "-a",
      account,
    ]);
  } catch (err) {
    if (err.code === 44 || /could not be found/i.test(err.message || "")) return;
    throw err;
  }
}

async function ensureDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await mkdir(join(dir, "inbox"), { recursive: true, mode: 0o700 });
}

function storedMeta(entry) {
  return {
    id: String(entry?.id || ""),
    title: String(entry?.title || ""),
    url: String(entry?.url || ""),
    username: String(entry?.username || ""),
    hasOtp: !!entry?.hasOtp,
    signIn: String(entry?.signIn || ""),
    updatedAt: String(entry?.updatedAt || ""),
  };
}

function publicAccount(entry) {
  return {
    id: entry.id,
    title: entry.title,
    url: entry.url,
    username: entry.username,
    hasOtp: !!entry.hasOtp,
    ...(entry.signIn ? { signIn: entry.signIn } : {}),
  };
}

async function readIndex(dir) {
  try {
    const raw = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.map(storedMeta).filter((entry) => entry.id);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

async function writeIndex(dir, entries) {
  await ensureDir(dir);
  const file = join(dir, "index.json");
  const tmp = join(dir, "index.json.tmp");
  await writeFile(tmp, JSON.stringify(entries.map(storedMeta), null, 2), { mode: 0o600 });
  await rename(tmp, file);
  await chmod(file, 0o600);
}

export function hostOf(url) {
  const first = String(url || "").split(",")[0].trim();
  if (!first) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(first) ? first : `https://${first}`;
  try {
    return new URL(withScheme).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

export function accountKey(title, url, username) {
  const user = String(username || "").trim().toLowerCase();
  const host = hostOf(url);
  if (host) return `host\n${host}\nuser\n${user}`;
  return `title\n${String(title || "").trim().toLowerCase()}\nuser\n${user}`;
}

function accountId(title, url, username) {
  return createHash("sha256").update(accountKey(title, url, username)).digest("hex").slice(0, 16);
}

export function parseCsv(text) {
  const src = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
          continue;
        }
        quoted = false;
        continue;
      }
      field += c;
      continue;
    }
    if (c === '"') {
      quoted = true;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (c === "\r") continue;
    if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += c;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => String(cell).trim() !== ""));
}

function headerMap(header) {
  const map = {};
  header.forEach((name, index) => {
    map[String(name || "").trim().toLowerCase()] = index;
  });
  for (const key of ["title", "url", "username", "password"]) {
    if (map[key] == null) throw new Error(`CSV is missing a ${key} column`);
  }
  return map;
}

function cell(row, index) {
  if (index == null || index < 0) return "";
  return String(row[index] ?? "");
}

async function wipeFile(file) {
  const st = await stat(file);
  if (st.size > 0) await writeFile(file, Buffer.alloc(st.size));
  await unlink(file);
}

function requireReason(reason) {
  const text = String(reason || "").trim();
  if (!text) {
    const err = new Error("a reason is required");
    err.code = "REASON";
    throw err;
  }
  return text;
}

/**
 * One line for the dashboard Actions rail. No secret.
 * @param {{ title?: string, username?: string, reason?: string, kind?: string, command?: string }} entry
 */
export function passwordActionSummary(entry) {
  const title = String(entry?.title || "").trim() || "account";
  const username = String(entry?.username || "").trim();
  const reason = String(entry?.reason || "").replace(/\s+/g, " ").trim();
  const who = username ? ` for ${username}` : "";
  const kind = String(entry?.kind || "fill");
  let verb = `Filled the ${title} password${who}`;
  if (kind === "otp") verb = `Used a ${title} one-time code${who}`;
  if (kind === "export") verb = `Copied the ${title} login${who} for the Passwords app`;
  if (kind === "unlock-dialog") verb = "Typed the Mac login password";
  if (kind === "sudo") {
    const command = String(entry?.command || "").replace(/\s+/g, " ").trim();
    verb = `Ran as administrator: ${command.length > 160 ? `${command.slice(0, 159)}…` : command}`;
  }
  return reason ? `${verb}. ${reason}` : verb;
}

/**
 * @param {{ at?: string, id?: string, title?: string, kind?: string }} entry
 */
export function passwordActionId(entry) {
  const at = String(entry?.at || "");
  const id = String(entry?.id || entry?.title || "account");
  const kind = String(entry?.kind || "fill") || "fill";
  return `password:${id}:${kind}:${at}`;
}

/**
 * @param {ReturnType<typeof resolveVault>} vault
 * @param {{ actionsPath?: string, logAction?: boolean, agent?: string }} opts
 * @param {Record<string, string>} row
 */
async function logPasswordAction(vault, opts, row) {
  if (opts.logAction === false) return null;
  const actionsPath = String(opts.actionsPath || "");
  const realVault = resolve(vault.dir) === resolve(passwordsDir());
  if (!actionsPath && !realVault) return null;
  try {
    const { appendAgentAction } = await import("./agent-actions.js");
    const agent = String(opts.agent || "").trim() || "personal-agent";
    return await appendAgentAction(
      {
        at: row.at,
        agent,
        kind: "password",
        summary: passwordActionSummary(row),
        id: passwordActionId(row),
      },
      actionsPath ? { path: actionsPath } : {}
    );
  } catch (err) {
    console.error("[agent-actions]", err instanceof Error ? err.message : err);
    return null;
  }
}

async function appendAccess(vault, entry, opts = {}) {
  await ensureDir(vault.dir);
  const row = {
    at: new Date().toISOString(),
    id: entry.id,
    title: entry.title || "",
    url: entry.url || "",
    username: entry.username || "",
    reason: entry.reason,
    kind: entry.kind,
    ...(entry.command ? { command: entry.command } : {}),
  };
  const file = join(vault.dir, "access.jsonl");
  await appendFile(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  await chmod(file, 0o600);
  await logPasswordAction(vault, opts, row);
  return row;
}

async function mustEntry(vault, id) {
  const wanted = String(id || "").trim();
  if (!wanted) throw new Error("id is required");
  const index = await readIndex(vault.dir);
  const entry = index.find((row) => row.id === wanted);
  if (!entry) throw new Error("no such account");
  return entry;
}

export function base32Decode(input) {
  const clean = String(input || "").toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function totpCode(material, nowMs = Date.now()) {
  let secret = String(material || "").trim();
  let digits = 6;
  let period = 30;
  let algo = "sha1";
  if (secret.startsWith("otpauth://")) {
    const url = new URL(secret);
    secret = url.searchParams.get("secret") || "";
    digits = Number(url.searchParams.get("digits") || 6);
    period = Number(url.searchParams.get("period") || 30);
    const named = (url.searchParams.get("algorithm") || "SHA1").toLowerCase();
    algo = named === "sha256" || named === "sha512" ? named : "sha1";
  }
  if (!secret || !Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error("one-time code secret is unusable");
  }
  if (!Number.isFinite(period) || period < 1) period = 30;
  const key = base32Decode(secret);
  if (!key.length) throw new Error("one-time code secret is unusable");
  const counter = Math.floor(nowMs / 1000 / period);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(algo, key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(bin % mod).padStart(digits, "0");
}

export async function importCsv(file, opts = {}) {
  const vault = resolveVault(opts);
  const text = await readFile(file, "utf8");
  const rows = parseCsv(text);
  if (!rows.length) throw new Error("CSV is empty");
  const map = headerMap(rows[0]);
  return withLock(vault.dir, () => importRows(rows, map, vault, file, opts));
}

async function importRows(rows, map, vault, file, opts) {
  const index = await readIndex(vault.dir);
  const byId = new Map(index.map((entry) => [entry.id, entry]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  const now = new Date().toISOString();

  for (const row of rows.slice(1)) {
    const title = cell(row, map.title).trim();
    const url = cell(row, map.url).trim();
    const username = cell(row, map.username).trim();
    const password = cell(row, map.password);
    const notes = map.notes == null ? null : cell(row, map.notes);
    const otp = map.otpauth == null ? null : cell(row, map.otpauth).trim();
    if (!title && !url && !username && !password && !otp) continue;
    const id = accountId(title, url, username);
    const prev = byId.get(id);
    const label = username ? `${title} (${username})` : title || id;

    if (!prev) {
      if (!password && !otp) continue;
      if (password) await setSecret(vault, PASSWORD_SERVICE, id, password, label);
      if (otp) await setSecret(vault, OTP_SERVICE, id, otp, `${label} otp`);
      if (notes) await setSecret(vault, NOTES_SERVICE, id, notes, `${label} notes`);
      byId.set(id, { id, title, url, username, hasOtp: !!otp, updatedAt: now });
      added++;
      continue;
    }

    let changed = prev.title !== title || prev.url !== url || prev.username !== username;
    if (password) {
      const current = await getSecret(vault, PASSWORD_SERVICE, id);
      if (current !== password) {
        await setSecret(vault, PASSWORD_SERVICE, id, password, label);
        changed = true;
      }
    }
    if (otp != null) {
      const current = await getSecret(vault, OTP_SERVICE, id);
      if ((otp || "") !== (current || "")) {
        if (otp) await setSecret(vault, OTP_SERVICE, id, otp, `${label} otp`);
        else await deleteSecret(vault, OTP_SERVICE, id);
        changed = true;
      }
    }
    if (notes != null) {
      const current = await getSecret(vault, NOTES_SERVICE, id);
      if ((notes || "") !== (current || "")) {
        if (notes) await setSecret(vault, NOTES_SERVICE, id, notes, `${label} notes`);
        else await deleteSecret(vault, NOTES_SERVICE, id);
        changed = true;
      }
    }
    const hasOtp = otp == null ? prev.hasOtp : !!otp;
    byId.set(id, {
      ...prev,
      id,
      title,
      url,
      username,
      hasOtp,
      updatedAt: changed ? now : prev.updatedAt,
    });
    if (changed) updated++;
    else unchanged++;
  }

  await writeIndex(vault.dir, [...byId.values()]);
  if (opts.deleteFile !== false) await wipeFile(file);
  return { added, updated, unchanged };
}

const PASSWORD_SETS = [
  "abcdefghijkmnpqrstuvwxyz",
  "ABCDEFGHJKLMNPQRSTUVWXYZ",
  "23456789",
];

/** A random password with at least one of each kind of character. */
export function generatePassword({ length = 20, symbols = "!@#$%*-" } = {}) {
  const size = Number(length);
  if (!Number.isInteger(size) || size < 8 || size > 64) throw new Error("length must be 8 to 64");
  const sets = symbols ? [...PASSWORD_SETS, symbols] : PASSWORD_SETS;
  const pick = (set) => set[randomInt(set.length)];
  const chars = sets.map(pick);
  while (chars.length < size) chars.push(pick(sets.slice(0, 3).join("")));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/** Several agents can add a login at once, and the index is one file. */
async function withLock(dir, work) {
  await ensureDir(dir);
  const lock = join(dir, "index.lock");
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() > deadline) throw new Error(`the vault is busy. If nothing is using it, remove ${lock}`);
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  try {
    return await work();
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

/**
 * Add one login. It never replaces one that is already there. An account with
 * no password, such as one that mails a code, takes signIn instead.
 */
export async function addAccount(opts = {}) {
  const vault = resolveVault(opts);
  const title = String(opts.title || "").trim();
  const url = String(opts.url || "").trim();
  const username = String(opts.username || "").trim();
  const signIn = String(opts.signIn || "").trim();
  const password = String(opts.password || "");
  if (!title) throw new Error("title is required");
  if (!hostOf(url)) throw new Error("url is required");
  if (!username) throw new Error("username is required");
  if (!password && !signIn) throw new Error("a password or --sign-in is required");
  const id = accountId(title, url, username);
  return withLock(vault.dir, async () => {
    const index = await readIndex(vault.dir);
    if (index.some((entry) => entry.id === id)) throw new Error(`that login is already in the vault as ${id}`);
    if (password) await setSecret(vault, PASSWORD_SERVICE, id, password, `${title} (${username})`);
    const entry = storedMeta({ id, title, url, username, signIn, updatedAt: new Date().toISOString() });
    await writeIndex(vault.dir, [...index, entry]);
    return publicAccount(entry);
  });
}

function csvCell(value) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

/** Write chosen logins to a CSV that the Passwords app can import. */
export async function appleCsv(opts = {}) {
  const vault = resolveVault(opts);
  const lines = ["Title,URL,Username,Password,Notes,OTPAuth"];
  for (const id of opts.ids || []) {
    const entry = await mustEntry(vault, id);
    const secret = await getSecret(vault, PASSWORD_SERVICE, entry.id);
    if (!secret) throw new Error(`no password stored for ${entry.title}`);
    await appendAccess(vault, { ...entry, reason: requireReason(opts.reason), kind: "export" }, opts);
    lines.push([entry.title, entry.url, entry.username, secret, "", ""].map(csvCell).join(","));
  }
  if (lines.length === 1) throw new Error("ids are required");
  const dir = join(vault.dir, "outbox");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "Passwords.csv");
  await writeFile(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return { file, count: lines.length - 1 };
}

export async function clearOutbox(opts = {}) {
  const vault = resolveVault(opts);
  await wipeFile(join(vault.dir, "outbox", "Passwords.csv")).catch((err) => {
    if (err.code !== "ENOENT") throw err;
  });
}

export async function listAccounts(opts = {}) {
  const vault = resolveVault(opts);
  const query = String(opts.query || "").trim().toLowerCase();
  const rows = (await readIndex(vault.dir))
    .filter((entry) => {
      if (!query) return true;
      return [entry.title, entry.url, entry.username].join("\n").toLowerCase().includes(query);
    })
    .map(publicAccount)
    .sort((a, b) => a.title.localeCompare(b.title) || a.username.localeCompare(b.username) || a.id.localeCompare(b.id));
  return rows;
}

/** Words an agent searches for when it wants the password of this Mac. */
const MAC_QUERY = /\b(?:sudo|root|admin(?:istrator)?|mac(?:os)?|studio|login|unlock|touch ?id|system|settings|password)\b/i;

/** The Mac password is an item of its own that no list shows. Say so before an agent decides it is missing. */
export function macPasswordNote(query, count) {
  if (count && !MAC_QUERY.test(String(query || ""))) return "";
  return "This Mac's own password is never in this list. The vault keeps it apart, and the `sudo` and `unlock-dialog` commands use it directly.";
}

/**
 * Ardia keeps tabs and refs per session, and its default session follows the
 * calling process. This process gets an empty one, so the agent has to name
 * the session that opened the login page.
 */
function requireArdiaSession(session) {
  const name = String(session || "").trim();
  if (!name) {
    throw new Error(
      "an Ardia session is required. Pass --session NAME, the same name used in: ardia browse --session NAME open URL"
    );
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
    throw new Error("the Ardia session name can only use letters, numbers, dots, dashes, and underscores");
  }
  return name;
}

/** Check where the secret would go before anything is read or logged. */
function requireTarget(opts) {
  const browser = String(opts.browser || "").toLowerCase();
  if (browser !== "ardia" && browser !== "chrome") throw new Error("browser must be ardia or chrome");
  if (!String(opts.ref || "").trim()) throw new Error("ref is required");
  const session = browser === "ardia" ? requireArdiaSession(opts.session) : "";
  return { browser, ref: opts.ref, session };
}

async function ardiaFill(ref, secret, session) {
  const sel = String(ref || "").startsWith("@") ? String(ref) : `@${String(ref || "").replace(/^@/, "")}`;
  if (!/^@e\d+$/i.test(sel)) throw new Error("ardia ref must look like e11");
  const source = `await page.fill(${JSON.stringify(sel)}, ${JSON.stringify(String(secret))});\nreturn "filled";\n`;
  await run("ardia", ["browse", "--session", session, "script"], source);
}

async function chromeFill(ref, secret) {
  const n = Number(String(ref || "").replace(/^@/, "").replace(/^e/i, ""));
  if (!Number.isInteger(n) || n < 1) throw new Error("chrome ref must be the snapshot number");
  const { fill } = await import("./agent-browser.js");
  const result = await fill(n, secret);
  if (result && result.ok === false) throw new Error(result.error || "chrome fill failed");
}

async function defaultType({ browser, ref, secret, session }) {
  const which = String(browser || "").toLowerCase();
  if (which === "ardia") return ardiaFill(ref, secret, session);
  if (which === "chrome") return chromeFill(ref, secret);
  throw new Error("browser must be ardia or chrome");
}

export async function fillAccount(opts = {}) {
  const reason = requireReason(opts.reason);
  const target = requireTarget(opts);
  const vault = resolveVault(opts);
  const entry = await mustEntry(vault, opts.id);
  const secret = await getSecret(vault, PASSWORD_SERVICE, entry.id);
  if (!secret) throw new Error("no password stored for that account");
  await appendAccess(vault, { ...entry, reason, kind: "fill" }, opts);
  const typePassword = opts.typePassword || defaultType;
  try {
    await typePassword({ ...target, secret, entry });
  } catch (err) {
    throw new Error(redact(err.message || "fill failed", secret));
  }
  return { ok: true, filled: true };
}

export async function otpAccount(opts = {}) {
  const reason = requireReason(opts.reason);
  const target = opts.browser || opts.ref ? requireTarget(opts) : null;
  const vault = resolveVault(opts);
  const entry = await mustEntry(vault, opts.id);
  const stored = await getSecret(vault, OTP_SERVICE, entry.id);
  if (!stored) throw new Error("no one-time code stored for that account");
  const code = totpCode(stored, opts.now);
  await appendAccess(vault, { ...entry, reason, kind: "otp" }, opts);
  if (target) {
    const typePassword = opts.typePassword || defaultType;
    try {
      await typePassword({ ...target, secret: code, entry });
    } catch (err) {
      throw new Error(redact(err.message || "fill failed", code));
    }
    return { ok: true, filled: true };
  }
  return { ok: true, code };
}

export function isMacPasswordApp(name) {
  return MAC_APPS.has(String(name || "").trim().toLowerCase());
}

async function defaultFrontmost() {
  const { stdout } = await run("osascript", [
    "-e",
    'with timeout of 20 seconds\ntell application "System Events" to get name of first application process whose frontmost is true\nend timeout',
  ]);
  return stdout.trim();
}

function appleString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Looks at the front app again in the same script, because it can change while the password is being read. */
async function typeIntoFrontmost({ secret }) {
  const apps = [...MAC_APPS].map(appleString).join(", ");
  const source = `tell application "System Events"
if {${apps}} does not contain (name of first application process whose frontmost is true) then error "Another app came to the front, so nothing was typed"
keystroke ${appleString(secret)}
end tell
`;
  await run("osascript", ["-"], source);
}

/** The two macOS refusals an agent can clear by itself say how. */
function dialogProblem(err) {
  const said = err.message || "could not type";
  if (/-1712|-1743|did not answer|timed out/i.test(said)) {
    return "System Events did not answer. macOS is probably asking whether your program may control it: see Permission prompts in the personal-computer skill, then run unlock-dialog again";
  }
  if (/-25211|assistive access/i.test(said)) {
    return "macOS does not let your program use Accessibility: see Permission prompts in the personal-computer skill";
  }
  return said;
}

/**
 * Type the Mac password into the Passwords app or a macOS dialog in front, or
 * else into the password sheet inside System Settings, which is also submitted.
 */
export async function unlockDialog(opts = {}) {
  const reason = requireReason(opts.reason);
  const vault = resolveVault(opts);
  const frontmost = opts.frontmostApp || defaultFrontmost;
  const sheet = opts.sheet || (vault.backend === "file" ? null : defaultSheet);
  let asked = null;
  try {
    if (!isMacPasswordApp(await frontmost())) {
      if (!sheet) throw new Error("the Passwords app or a macOS password dialog has to be in front");
      asked = await sheet();
    }
  } catch (err) {
    throw new Error(dialogProblem(err));
  }
  if (asked && (await stat(rejectedFile(vault)).catch(() => null))) throw new Error(REJECTED);
  const secret = await getSecret(vault, MAC_SERVICE, MAC_ACCOUNT);
  if (!secret) throw new Error("no Mac login password stored");
  await appendAccess(
    vault,
    {
      id: "mac-login",
      title: "Mac login",
      url: "",
      username: "",
      reason: asked ? `${reason} (System Settings: ${asked.text})` : reason,
      kind: "unlock-dialog",
    },
    opts
  );
  const typePassword = opts.typePassword || typeIntoFrontmost;
  try {
    if (asked) await sheet({ expected: asked.text, secret });
    else await typePassword({ secret });
  } catch (err) {
    throw new Error(redact(dialogProblem(err), secret));
  }
  return { ok: true, typed: true, ...(asked ? { sheet: asked.text } : {}) };
}

export async function setMacPassword(secret, opts = {}) {
  const value = String(secret ?? "").replace(/[\r\n]+$/, "");
  if (!value) throw new Error("empty");
  const vault = resolveVault(opts);
  await setSecret(vault, MAC_SERVICE, MAC_ACCOUNT, value, "Mac login");
  await unlink(rejectedFile(vault)).catch(() => {});
  return { ok: true };
}

const REJECTED =
  "sudo refused the saved Mac password before, so it was not tried again. It has to be saved again with set-mac";

/** Left behind when sudo refuses the saved password, so no agent tries it again. */
function rejectedFile(vault) {
  return join(vault.dir, "mac-password-rejected");
}

/** Each of these runs some other command, which the log would not show. */
const SUDO_REFUSED = new Set([
  "sudo", "su", "visudo", "login", "env", "xargs", "nohup", "expect", "script", "osascript",
  "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish",
]);
const INTERPRETER = /^(?:python|perl|ruby|node|php|lua|tclsh|awk)[\d.]*$/;

/** The one command to run, checked before the password is read. */
function requireSudoCommand(command) {
  const args = (command || []).map(String);
  const [program = ""] = args;
  if (!program) throw new Error('a command is required after --, such as: sudo --reason "..." -- /usr/bin/true');
  if (!program.startsWith("/")) throw new Error("give the full path of the command, such as /usr/bin/true");
  const name = basename(program);
  if (SUDO_REFUSED.has(name) || INTERPRETER.test(name)) {
    throw new Error(`${name} can run anything, so it is not allowed. Run the one command you need`);
  }
  if (args.some((arg) => /sudoers|pam\.d\b/i.test(arg))) throw new Error("the sudo settings stay as they are");
  return args;
}

/** One argument the way a shell would take it, so the log shows the exact command. */
function shellWord(arg) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Runs with the caller's own input and output. The password is never in either. */
function runVisible(cmd, args, stdio) {
  return new Promise((done, reject) => {
    const child = spawn(cmd, args, { stdio });
    child.on("error", reject);
    child.on("close", (code, signal) => done(code ?? (signal ? 1 : 0)));
  });
}

/**
 * Run one command as root. sudo gets the password on stdin in a step of its
 * own, so the command never has it in its input. That one approval covers only
 * this process, and it is dropped at the end.
 * @returns {Promise<{ code: number }>} the exit code of the command
 */
export async function sudoCommand(opts = {}) {
  const reason = requireReason(opts.reason);
  const command = requireSudoCommand(opts.command);
  const vault = resolveVault(opts);
  const env = opts.env || process.env;
  // Tests use a stand-in. The real password only ever goes to the real sudo.
  const sudo = (vault.backend === "file" && (opts.sudo || env.PASSWORDS_SUDO)) || "/usr/bin/sudo";
  if (vault.backend === "file" && sudo === "/usr/bin/sudo") throw new Error("a test vault needs a stand-in for sudo");
  const refused = await stat(rejectedFile(vault)).catch(() => null);
  if (refused) throw new Error(REJECTED);
  const secret = await getSecret(vault, MAC_SERVICE, MAC_ACCOUNT);
  if (!secret) throw new Error("no Mac login password stored");
  if (command.some((arg) => arg.includes(secret))) throw new Error("the command has the password in it");
  await appendAccess(
    vault,
    {
      id: "mac-login",
      title: "Mac login",
      reason: redact(reason, secret),
      kind: "sudo",
      command: command.map(shellWord).join(" "),
    },
    opts
  );
  const drop = () => run(sudo, ["-k"]).catch(() => {});
  const stop = () => drop().then(() => process.exit(1));
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const name of signals) process.once(name, stop);
  try {
    try {
      // Drop any older approval, so this checks the password that is saved now.
      await drop();
      // One line and then the end of input, so sudo cannot ask a second time.
      await run(sudo, ["-S", "-p", "", "-v"], `${secret}\n`);
    } catch (err) {
      const said = redact(err.message, secret);
      if (/incorrect password|try again/i.test(said)) {
        await writeFile(rejectedFile(vault), `${new Date().toISOString()}\n`, { mode: 0o600 });
        throw new Error("sudo refused the saved Mac password. It was tried once. It has to be saved again with set-mac");
      }
      throw new Error(`sudo did not start: ${said}`);
    }
    return { code: await runVisible(sudo, ["-n", "--", ...command], opts.stdio || "inherit") };
  } finally {
    for (const name of signals) process.removeListener(name, stop);
    await drop();
  }
}

export async function readPasswordAccess(opts = {}) {
  const vault = resolveVault(opts);
  let text = "";
  try {
    text = await readFile(join(vault.dir, "access.jsonl"), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line);
      rows.push({
        at: String(raw.at || ""),
        when: formatPacificTime(raw.at),
        id: String(raw.id || ""),
        title: String(raw.title || ""),
        url: String(raw.url || ""),
        username: String(raw.username || ""),
        reason: String(raw.reason || ""),
        kind: String(raw.kind || ""),
        ...(raw.command ? { command: String(raw.command) } : {}),
      });
    } catch {
      /* skip a broken line */
    }
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  if (opts.limit == null) return rows.slice(0, 200);
  if (opts.limit <= 0) return rows;
  return rows.slice(0, opts.limit);
}

/**
 * Copy access-log rows into the agent action log. A repeated id is skipped.
 * @param {{ path?: string, dir?: string, backend?: string, env?: NodeJS.ProcessEnv }} opts
 */
export async function seedPasswordActions(opts = {}) {
  const path = String(opts.path || "");
  if (!path) return;
  const rows = await readPasswordAccess({
    dir: opts.dir,
    backend: opts.backend,
    env: opts.env,
    limit: 0,
  });
  if (!rows.length) return;
  const { appendAgentAction, readActionIds } = await import("./agent-actions.js");
  const ids = await readActionIds(path);
  for (const row of rows) {
    const id = passwordActionId(row);
    if (ids.has(id)) continue;
    ids.add(id);
    await appendAgentAction(
      {
        at: row.at,
        agent: "personal-agent",
        kind: "password",
        summary: passwordActionSummary(row),
        id,
      },
      { path }
    );
  }
}

function flag(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return "";
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) return "";
  return value;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "";
  try {
    requireOwner(resolveVault());
    if (cmd === "list") {
      const query = flag(argv, "--query");
      const rows = await listAccounts({ query });
      process.stdout.write(`${JSON.stringify(rows)}\n`);
      // On stderr, so the JSON stays JSON.
      const note = macPasswordNote(query, rows.length);
      if (note) process.stderr.write(`${note}\n`);
      return;
    }
    if (cmd === "import") {
      const file = argv[1];
      if (!file || file.startsWith("--")) throw new Error("import needs a CSV path");
      const counts = await importCsv(file);
      process.stdout.write(`added ${counts.added}\nupdated ${counts.updated}\nunchanged ${counts.unchanged}\n`);
      return;
    }
    if (cmd === "fill") {
      await fillAccount({
        id: flag(argv, "--id"),
        reason: flag(argv, "--reason"),
        browser: flag(argv, "--browser"),
        ref: flag(argv, "--ref"),
        session: flag(argv, "--session"),
        agent: flag(argv, "--via"),
      });
      process.stdout.write("filled\n");
      return;
    }
    if (cmd === "otp") {
      const browser = flag(argv, "--browser");
      const ref = flag(argv, "--ref");
      const result = await otpAccount({
        id: flag(argv, "--id"),
        reason: flag(argv, "--reason"),
        browser,
        ref,
        session: flag(argv, "--session"),
        agent: flag(argv, "--via"),
      });
      process.stdout.write(result.filled ? "filled\n" : `${result.code}\n`);
      return;
    }
    if (cmd === "add") {
      const signIn = flag(argv, "--sign-in");
      let password = "";
      if (argv.includes("--password-stdin")) password = chomp(await readStdin());
      else if (argv.includes("--generate")) {
        password = generatePassword({
          length: Number(flag(argv, "--length") || 20),
          ...(argv.includes("--no-symbols") ? { symbols: "" } : {}),
        });
      }
      const entry = await addAccount({
        title: flag(argv, "--title"),
        url: flag(argv, "--url"),
        username: flag(argv, "--username"),
        password,
        signIn,
      });
      process.stdout.write(`${JSON.stringify(entry)}\n`);
      return;
    }
    if (cmd === "apple-csv") {
      const { file, count } = await appleCsv({
        ids: flag(argv, "--ids").split(",").filter(Boolean),
        reason: flag(argv, "--reason"),
        agent: flag(argv, "--via"),
      });
      process.stdout.write(`wrote ${count} to ${file}\n`);
      return;
    }
    if (cmd === "clear-outbox") {
      await clearOutbox();
      process.stdout.write("cleared\n");
      return;
    }
    if (cmd === "unlock-dialog") {
      const { sheet } = await unlockDialog({
        reason: flag(argv, "--reason"),
        agent: flag(argv, "--via"),
      });
      process.stdout.write(sheet ? `entered in System Settings: ${sheet}\n` : "typed\n");
      return;
    }
    if (cmd === "sudo") {
      const split = argv.indexOf("--");
      if (split === -1) throw new Error("put the command after --");
      const own = argv.slice(0, split);
      const { code } = await sudoCommand({
        reason: flag(own, "--reason"),
        agent: flag(own, "--via"),
        command: argv.slice(split + 1),
      });
      process.exitCode = code;
      return;
    }
    if (cmd === "set-mac") {
      await setMacPassword(await readStdin());
      process.stdout.write("saved\n");
      return;
    }
    throw new Error("commands: list, add, import, apple-csv, clear-outbox, fill, otp, sudo, unlock-dialog, set-mac");
  } catch (err) {
    process.stderr.write(`${err.message || "password command failed"}\n`);
    process.exitCode = 1;
  }
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (invokedDirectly()) main();
