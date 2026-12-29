/**
 * Local password vault. Secrets stay in the login keychain. The index and
 * the access log in ~/.yanylevin/passwords have no secrets. Nothing here
 * prints a site password.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile, appendFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatPacificTime } from "./chat-log.js";
import { defaultSheet } from "./settings-sheet.js";
import { vaultAsker, vaultCallerProblem } from "./vault-access.js";

const PASSWORD_SERVICE = "yanylevin.passwords";
const OTP_SERVICE = "yanylevin.passwords.otp";
const NOTES_SERVICE = "yanylevin.passwords.notes";
const MAC_SERVICE = "yanylevin.passwords.mac";
const MAC_ACCOUNT = "login";
/** Keys, not logins: the sync's identity and the key for sealed files on this Mac. */
const SYNC_SERVICE = "yanylevin.passwords.sync";
/** What one login is made of, next to its index entry. */
const SECRETS = [
  ["password", PASSWORD_SERVICE, ""],
  ["otp", OTP_SERVICE, " otp"],
  ["notes", NOTES_SERVICE, " notes"],
];

/** The signIn of a login that has a code and no password, so that a lost password can be told from none. */
const CODE_ONLY = "Only a one-time code is saved";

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

/** @type {Map<boolean, string>} */
const callerProblems = new Map();

/** Tests may point the check at a folder of their own, and the real vault never takes that from the environment. */
const accessDir = (vault, env = process.env) => (vault.backend === "file" ? env.VAULT_ACCESS_DIR : undefined);

/**
 * Any agent may sign in to a site. The rest is for the owner's own requests,
 * whatever a prompt says.
 * @param {ReturnType<typeof resolveVault>} vault
 * @param {boolean} [signIn]
 */
function requireCaller(vault, signIn = false) {
  if (!callerProblems.has(signIn)) callerProblems.set(signIn, vaultCallerProblem({ dir: accessDir(vault), signIn }));
  const problem = callerProblems.get(signIn);
  if (problem) throw new Error(problem);
}

/** Who a delegate works for, from what the worker noted about the turn it comes from. */
async function delegateAsker(thread) {
  // Node warns that its SQLite is new, and that would land in the output of a fill.
  process.removeAllListeners("warning");
  const [{ askerOfThread }, { askersText, senderRecord }, { senderFromRecord, withWriter }] = await Promise.all([
    import("./usage-people.js"),
    import("./message-sender.js"),
    import("./subagent-rules.js"),
  ]);
  const noted = await askerOfThread(thread);
  return noted ? askersText(senderRecord([noted.asker, ...noted.later].map((one) => senderFromRecord(one)).reduce(withWriter))) : "";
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

/** AES-256-GCM. The result starts with its nonce and its tag. */
export function seal(key, data) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]);
}

export function unseal(key, sealed) {
  const open = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  open.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([open.update(sealed.subarray(28)), open.final()]);
}

async function writeWhole(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

/**
 * A command line for `security -i` is cut at 4096 bytes, and the other way in
 * would show the value in the process list. So a longer value, such as a long
 * note, goes in a sealed file, and the keychain holds the key to it.
 */
const LONG = "yanylevin-sealed:";
const LINE_LIMIT = 4000;

function longFile(vault, value) {
  const [, name, key] = String(value).startsWith(LONG) ? value.split(":") : [];
  return /^[0-9a-f]{32}$/.test(name || "") && key ? { file: join(vault.dir, "long", name), key: Buffer.from(key, "hex") } : null;
}

function keychainLine(service, account, value, label) {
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
  return `${args.map((arg) => `"${arg.replace(/["\\]/g, "\\$&")}"`).join(" ")}\n`;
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
  requireCaller(vault);
  const before = longFile(vault, await keychainRead(service, account));
  let stored = value;
  // Arguments show in the process list, so the command goes in on stdin.
  let line = keychainLine(service, account, stored, label);
  if (Buffer.byteLength(line) >= LINE_LIMIT || value.startsWith(LONG)) {
    const name = randomBytes(16).toString("hex");
    const key = randomBytes(32);
    await mkdir(join(vault.dir, "long"), { recursive: true, mode: 0o700 });
    await writeWhole(join(vault.dir, "long", name), seal(key, value));
    stored = `${LONG}${name}:${key.toString("hex")}`;
    line = keychainLine(service, account, stored, label);
  }
  // What `security -i` says about a line it could not read has the line in it.
  await run("/usr/bin/security", ["-i"], line).catch(() => {});
  if ((await keychainRead(service, account)) !== stored) {
    throw new Error("the keychain did not take the change. It may be locked");
  }
  if (before) await unlink(before.file).catch(() => {});
}

/**
 * `security -w` prints a value with a line break or an accent as bare hex, which
 * looks the same as a password that is hex. `-g` marks which one it is.
 */
export function keychainValue(stderr) {
  const found = /^password: (?:0x([0-9A-F]+)|"(.*)")?/m.exec(String(stderr));
  if (!found) throw new Error("the keychain gave an answer that could not be read");
  return found[1] ? Buffer.from(found[1], "hex").toString("utf8") : found[2] || "";
}

async function keychainRead(service, account) {
  try {
    const { stderr } = await run("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-g"]);
    return keychainValue(stderr);
  } catch (err) {
    if (err.code === 44 || /could not be found/i.test(err.message || "")) return "";
    if (/interaction is not allowed/i.test(err.message || "")) throw new Error("the login keychain on this Mac is locked");
    throw err;
  }
}

/** signIn: it goes into a page and nowhere else. */
async function getSecret(vault, service, account, { signIn = false } = {}) {
  if (vault.backend === "file") {
    try {
      return await readFile(secretFile(vault.dir, service, account), "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return "";
      throw err;
    }
  }
  requireCaller(vault, signIn);
  const value = await keychainRead(service, account);
  const long = longFile(vault, value);
  return long ? unseal(long.key, await readFile(long.file)).toString("utf8") : value;
}

async function deleteSecret(vault, service, account) {
  if (vault.backend === "file") {
    await unlink(secretFile(vault.dir, service, account)).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    return;
  }
  requireCaller(vault);
  const long = longFile(vault, await keychainRead(service, account));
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
  if (long) await unlink(long.file).catch(() => {});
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
    if (!Array.isArray(raw)) throw new Error("the vault's index.json is damaged");
    return raw.map(storedMeta).filter((entry) => entry.id);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

async function writeIndex(dir, entries) {
  await ensureDir(dir);
  await writeWhole(join(dir, "index.json"), JSON.stringify(entries.map(storedMeta), null, 2));
}

/**
 * When each removed login was removed, by id. The sync only ever deletes for a
 * line in here, so a vault that is empty or gone deletes nothing on the other Mac.
 */
async function readRemoved(dir) {
  try {
    const raw = JSON.parse(await readFile(join(dir, "removed.json"), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the vault's removed.json is damaged");
    return raw;
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
}

/** The time of a change, always later than the change it replaces, also when the clock went back. */
function stampAfter(...before) {
  const last = Math.max(0, ...before.map((at) => Date.parse(at || "") || 0));
  return new Date(Math.max(Date.now(), last + 1)).toISOString();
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
 * @param {{ title?: string, username?: string, reason?: string, kind?: string, command?: string, askedBy?: string }} entry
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
  if (kind === "remove") verb = `Removed the ${title} login${who} from the password vault`;
  if (kind === "unlock-dialog") verb = "Typed the Mac login password";
  if (kind === "sudo") {
    const command = String(entry?.command || "").replace(/\s+/g, " ").trim();
    verb = `Ran as administrator: ${command.length > 160 ? `${command.slice(0, 159)}…` : command}`;
  }
  const asked = String(entry?.askedBy || "");
  // The owner's own is the usual case.
  const forWhom = asked && !/^Yan\b(?!.*Also part of this work)/.test(asked) ? `. Asked by ${asked}` : "";
  return `${verb}${reason ? `. ${reason}` : ""}${forWhom}`;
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
    askedBy: await vaultAsker({ dir: accessDir(vault), asker: delegateAsker }),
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
  const removed = await readRemoved(vault.dir);
  const byId = new Map(index.map((entry) => [entry.id, entry]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;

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
      const signIn = password ? "" : CODE_ONLY;
      byId.set(id, { id, title, url, username, hasOtp: !!otp, signIn, updatedAt: stampAfter(removed[id]) });
      await useForThisMac(vault, byId.get(id), password, opts);
      added++;
      continue;
    }

    const old = await readRecord(vault, prev);
    const next = { ...old, title, url, username, hasOtp: otp == null && prev.hasOtp };
    if (password) Object.assign(next, { password, signIn: old.signIn === CODE_ONLY ? "" : old.signIn });
    if (otp != null) next.otp = otp;
    if (notes != null) next.notes = notes;
    if (CONTENT.every((field) => old[field] === next[field])) {
      unchanged++;
      continue;
    }
    next.updatedAt = stampAfter(prev.updatedAt);
    await putRecord(vault, byId, next, "changed", opts);
    // Each one is saved with its new time, so an import that stops halfway still reaches the other Mac.
    await writeIndex(vault.dir, [...byId.values()]);
    updated++;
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

/** open(2) on a Mac: take the file's lock too. The system drops it when the process ends, however it ends. */
const O_EXLOCK = process.platform === "darwin" ? 0x20 : 0;

/** Several agents can add a login at once, and the index is one file. */
async function withLock(dir, work) {
  await ensureDir(dir);
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK;
  const deadline = Date.now() + 30_000;
  let lock = null;
  while (!lock) {
    try {
      lock = await open(join(dir, "vault.lock"), flags, 0o600);
    } catch (err) {
      if (err.code !== "EAGAIN") throw err;
      if (Date.now() > deadline) throw new Error("the vault is busy. Try again in a minute");
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  try {
    return await work();
  } finally {
    await lock.close();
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
    const entry = storedMeta({ id, title, url, username, signIn, updatedAt: stampAfter((await readRemoved(vault.dir))[id]) });
    await writeIndex(vault.dir, [...index, entry]);
    return publicAccount(entry);
  });
}

/* ---- Whole logins: what edit, remove, restore and the sync work with ---- */

/** A login with its secrets. Never print one. */
async function readRecord(vault, entry) {
  const { hasOtp, ...record } = storedMeta(entry);
  await Promise.all(
    SECRETS.map(async ([field, service]) => {
      record[field] = await getSecret(vault, service, entry.id);
    })
  );
  return record;
}

const RECORD_FIELDS = ["id", "title", "url", "username", "signIn", "updatedAt", "password", "otp", "notes"];
const CONTENT = RECORD_FIELDS.filter((field) => field !== "updatedAt");
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const RECORD_ID = /^[0-9a-f]{16}$/;

function validRecord(record) {
  return RECORD_FIELDS.every((field) => typeof record?.[field] === "string") && RECORD_ID.test(record.id) && STAMP.test(record.updatedAt);
}

/** Whether a secret that should be there is not. Such a login must not go to the other Mac. */
function isIncomplete(entry, record) {
  return (entry.hasOtp && !record.otp) || (!record.password && !record.signIn);
}

/** The key for sealed files on this Mac. It is made on first use, under the vault's lock. */
async function localKey(vault) {
  let hex = await getSecret(vault, SYNC_SERVICE, "local");
  if (!hex) {
    hex = randomBytes(32).toString("hex");
    await setSecret(vault, SYNC_SERVICE, "local", hex, "Password vault, sealed files");
  }
  return Buffer.from(hex, "hex");
}

const oldName = (record) => `${record.id}-${record.updatedAt.replace(/\D/g, "") || `lost-${Date.now()}`}.sealed`;

/** Keep a login the way it was before a change. The first copy stays, because a repeat may find it half changed. */
async function keepOld(vault, record, why) {
  const dir = join(vault.dir, "history");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, oldName(record));
  if (await stat(file).catch(() => null)) return;
  const kept = { at: new Date().toISOString(), why, records: [record] };
  await writeWhole(file, seal(await localKey(vault), JSON.stringify(kept)));
}

/**
 * Write one login over what is there. The caller holds the lock, and writes the
 * index after it. Until then the old time stays, so a stop halfway is repeated.
 */
async function putRecord(vault, byId, record, why, opts) {
  // With no index entry there can still be a secret, when the index was lost.
  const old = await readRecord(vault, byId.get(record.id) || { ...record, updatedAt: "" });
  const held = SECRETS.some(([field]) => old[field]);
  if ((held || byId.has(record.id)) && CONTENT.some((field) => old[field] !== record[field])) await keepOld(vault, old, why);
  const label = record.username ? `${record.title} (${record.username})` : record.title || record.id;
  await Promise.all(
    SECRETS.map(async ([field, service, suffix]) => {
      if (old[field] === record[field]) return;
      if (record[field]) await setSecret(vault, service, record.id, record[field], label + suffix);
      else await deleteSecret(vault, service, record.id);
    })
  );
  if (!byId.has(record.id) || old.password !== record.password) await useForThisMac(vault, record, record.password, opts);
  // An edit here passes hasOtp on, so a code that this Mac lost still counts as missing.
  byId.set(record.id, storedMeta({ ...record, hasOtp: !!record.otp || record.hasOtp === true }));
}

/** The caller holds the lock and has saved the removal, so a stop halfway is finished later. */
async function dropRecord(vault, byId, id, why) {
  const prev = byId.get(id);
  if (!prev) return;
  await keepOld(vault, await readRecord(vault, prev), why);
  await Promise.all(SECRETS.map(([, service]) => deleteSecret(vault, service, id)));
  byId.delete(id);
}

const writeRemoved = (dir, removed) => writeWhole(join(dir, "removed.json"), JSON.stringify(removed, null, 2));

/** Change the password or the title of one login. The older one stays in the history. */
export async function editAccount(opts = {}) {
  const vault = resolveVault(opts);
  const title = String(opts.title || "").trim();
  const password = String(opts.password || "");
  if (!title && !password) throw new Error("a new password or --title is required");
  return withLock(vault.dir, async () => {
    const entry = await mustEntry(vault, opts.id);
    const byId = new Map((await readIndex(vault.dir)).map((one) => [one.id, one]));
    const record = { ...(await readRecord(vault, entry)), hasOtp: entry.hasOtp };
    if (title) record.title = title;
    if (password) Object.assign(record, { password, signIn: record.signIn === CODE_ONLY ? "" : record.signIn });
    record.updatedAt = stampAfter(entry.updatedAt);
    await putRecord(vault, byId, record, "changed", opts);
    await writeIndex(vault.dir, [...byId.values()]);
    return publicAccount(byId.get(entry.id));
  });
}

/** Remove one login, on the other Mac too. A sealed copy stays in the history. */
export async function removeAccount(opts = {}) {
  const reason = requireReason(opts.reason);
  const vault = resolveVault(opts);
  const entry = await withLock(vault.dir, async () => {
    const found = await mustEntry(vault, opts.id);
    const byId = new Map((await readIndex(vault.dir)).map((one) => [one.id, one]));
    await writeRemoved(vault.dir, { ...(await readRemoved(vault.dir)), [found.id]: stampAfter(found.updatedAt) });
    await dropRecord(vault, byId, found.id, "removed");
    await writeIndex(vault.dir, [...byId.values()]);
    return found;
  });
  await appendAccess(vault, { ...entry, reason, kind: "remove" }, opts);
  return publicAccount(entry);
}

/** The kept copies, newest first, without their secrets. */
export async function listHistory(opts = {}) {
  const vault = resolveVault(opts);
  const dir = join(vault.dir, "history");
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".sealed"));
  if (!names.length) return [];
  const key = await localKey(vault);
  const rows = [];
  for (const name of names) {
    try {
      const { at, why, records } = JSON.parse(unseal(key, await readFile(join(dir, name))).toString("utf8"));
      if (records.length === 1) {
        const [{ id, title, username, updatedAt }] = records;
        rows.push({ name, at, why, id, title, username, savedAt: updatedAt });
      } else rows.push({ name, at, why, logins: records.length });
    } catch {
      rows.push({ name, at: "", why: "this copy cannot be opened with this Mac's key" });
    }
  }
  return rows.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** Put a kept copy back, as a change made now. From a backup it takes one id. */
export async function restoreHistory(opts = {}) {
  const vault = resolveVault(opts);
  const name = basename(String(opts.name || ""));
  if (!name.endsWith(".sealed")) throw new Error("--name has to be one from history");
  return withLock(vault.dir, async () => {
    const file = await readFile(join(vault.dir, "history", name));
    const { records } = JSON.parse(unseal(await localKey(vault), file).toString("utf8"));
    const record = records.length === 1 ? records[0] : records.find((one) => one.id === opts.id);
    if (!record) throw new Error("that copy has more than one login, so --id has to name one of them");
    const byId = new Map((await readIndex(vault.dir)).map((one) => [one.id, one]));
    const updatedAt = stampAfter(byId.get(record.id)?.updatedAt, (await readRemoved(vault.dir))[record.id]);
    await putRecord(vault, byId, { ...record, updatedAt }, "changed", opts);
    await writeIndex(vault.dir, [...byId.values()]);
    return publicAccount(byId.get(record.id));
  });
}

/** Every login in one sealed file in the history folder. */
export async function backupVault(opts = {}) {
  const vault = resolveVault(opts);
  return withLock(vault.dir, async () => {
    const { records, incomplete } = await readAll(vault, await readIndex(vault.dir));
    const at = new Date().toISOString();
    const file = join(vault.dir, "history", `backup-${at.replace(/\D/g, "").slice(0, 14)}.sealed`);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeWhole(file, seal(await localKey(vault), JSON.stringify({ at, why: "backup", records })));
    return { file, count: records.length, incomplete };
  });
}

/* ---- What passwords-sync.js reads and writes ---- */

async function readAll(vault, entries) {
  const records = [];
  const incomplete = [];
  for (let i = 0; i < entries.length; i += 8) {
    const some = entries.slice(i, i + 8);
    const read = await Promise.all(some.map((entry) => readRecord(vault, entry)));
    read.forEach((record, n) => {
      if (isIncomplete(some[n], record)) incomplete.push({ id: record.id, title: record.title });
      else records.push(record);
    });
  }
  return { records, incomplete };
}

/** The whole logins for these ids, for the sealed connection to the other Mac and nothing else. */
export async function readRecords(ids, opts = {}) {
  const vault = resolveVault(opts);
  const wanted = new Set(ids);
  return readAll(vault, (await readIndex(vault.dir)).filter((entry) => wanted.has(entry.id)));
}

/**
 * The last change of every login here, by id: when, and whether it was removed.
 * It first finishes a removal that was stopped halfway.
 * @returns {Promise<Record<string, { at: string, gone?: true }>>}
 */
export async function vaultVersions(opts = {}) {
  const vault = resolveVault(opts);
  return withLock(vault.dir, async () => {
    const removed = await readRemoved(vault.dir);
    const byId = new Map((await readIndex(vault.dir)).map((entry) => [entry.id, entry]));
    const left = [...byId.values()].filter((entry) => removed[entry.id] >= entry.updatedAt);
    for (const entry of left) await dropRecord(vault, byId, entry.id, "removed");
    if (left.length) await writeIndex(vault.dir, [...byId.values()]);
    const versions = {};
    for (const [id, at] of Object.entries(removed)) versions[id] = { at, gone: true };
    for (const entry of byId.values()) versions[entry.id] = { at: entry.updatedAt };
    return versions;
  });
}

/** Whether version a replaces version b. At the same moment, a removal does. */
export function isNewer(a, b) {
  if (!a || !b) return !!a;
  return a.at === b.at ? !!a.gone && !b.gone : a.at > b.at;
}

/**
 * Take changes from the other Mac. Each one is compared again under the lock, so
 * a change made here in the meantime is never lost. Doing it twice is harmless.
 * @param {{ records: object[], removed: Record<string, string> }} changes
 * @param {{ conflicts?: Set<string> }} opts the ids that were changed here too
 */
export async function applyChanges({ records = [], removed = {} }, opts = {}) {
  const vault = resolveVault(opts);
  if (!records.every(validRecord) || !Object.entries(removed).every(([id, at]) => RECORD_ID.test(id) && STAMP.test(at))) {
    throw new Error("the other Mac sent something that is not a login");
  }
  const why = (id, other) => (opts.conflicts?.has(id) ? "conflict" : other);
  const work = [...Object.entries(removed).map(([id, at]) => ({ id, at, gone: true })), ...records.map((record) => ({ id: record.id, at: record.updatedAt, record }))];
  let applied = 0;
  // A few at a time, so an agent that adds a login does not wait for all of them.
  for (let i = 0; i < work.length; i += 10) {
    await withLock(vault.dir, async () => {
      const gone = await readRemoved(vault.dir);
      const byId = new Map((await readIndex(vault.dir)).map((entry) => [entry.id, entry]));
      const here = (id) => {
        const versions = [gone[id] && { at: gone[id], gone: true }, byId.has(id) && { at: byId.get(id).updatedAt }].filter(Boolean);
        return versions.sort((a, b) => (isNewer(a, b) ? -1 : 1))[0];
      };
      const fresh = work.slice(i, i + 10).filter((one) => isNewer(one, here(one.id)));
      if (!fresh.length) return;
      const drops = fresh.filter((one) => one.gone);
      if (drops.length) await writeRemoved(vault.dir, { ...gone, ...Object.fromEntries(drops.map((one) => [one.id, one.at])) });
      for (const one of fresh) {
        if (one.gone) await dropRecord(vault, byId, one.id, why(one.id, "removed"));
        else await putRecord(vault, byId, one.record, why(one.id, "changed"), opts);
      }
      await writeIndex(vault.dir, [...byId.values()]);
      applied += fresh.length;
    });
  }
  return applied;
}

/**
 * After a sync: give logins with a time in the future, from a clock that was
 * wrong, the time of that sync. Otherwise that time wins over every real one.
 * A login that changed since then keeps its own, and the next sync settles it.
 * @param {Record<string, { at: string, gone?: true }>} versions what both Macs have now
 */
export async function settleTimes(versions, at, opts = {}) {
  const vault = resolveVault(opts);
  await withLock(vault.dir, async () => {
    const index = await readIndex(vault.dir);
    const removed = await readRemoved(vault.dir);
    const live = new Set(index.map((entry) => entry.id));
    for (const [id, one] of Object.entries(versions)) if (one.gone && !live.has(id) && removed[id] === one.at) removed[id] = at;
    for (const entry of index) {
      if (versions[entry.id]?.gone || versions[entry.id]?.at !== entry.updatedAt) continue;
      entry.updatedAt = at;
      if (removed[entry.id] >= at) delete removed[entry.id];
    }
    await writeRemoved(vault.dir, removed);
    await writeIndex(vault.dir, index);
  });
}

/** Make a login the newest one, so that it replaces the copy on the other Mac. */
export async function pushAccount(opts = {}) {
  const vault = resolveVault(opts);
  return withLock(vault.dir, async () => {
    const entry = await mustEntry(vault, opts.id);
    if (isIncomplete(entry, await readRecord(vault, entry))) throw new Error("that login is not complete on this Mac");
    const index = await readIndex(vault.dir);
    await writeIndex(vault.dir, index.map((one) => (one.id === entry.id ? { ...one, updatedAt: stampAfter(one.updatedAt) } : one)));
    return publicAccount(entry);
  });
}

/** One keyed fingerprint for each login, to compare two vaults without their values. */
export async function vaultFingerprints(key, opts = {}) {
  const vault = resolveVault(opts);
  const { records, incomplete } = await readAll(vault, await readIndex(vault.dir));
  const prints = {};
  for (const record of records) {
    const mac = createHmac("sha256", key).update(JSON.stringify(RECORD_FIELDS.map((field) => record[field])));
    prints[record.id] = { at: record.updatedAt, print: mac.digest("hex") };
  }
  return { prints, incomplete };
}

/** A key of the sync's own. With a value it is saved. */
export async function syncKey(name, value, opts = {}) {
  const vault = resolveVault(opts);
  if (value) await setSecret(vault, SYNC_SERVICE, name, value, "Password vault sync");
  return value || getSecret(vault, SYNC_SERVICE, name);
}

export async function sealLocal(data, opts = {}) {
  const vault = resolveVault(opts);
  return seal(await withLock(vault.dir, () => localKey(vault)), data);
}

export async function unsealLocal(sealed, opts = {}) {
  return unseal(await localKey(resolveVault(opts)), sealed);
}

/* ---- This Mac's own login password ---- */

let ownName = null;

/** This Mac's name in System Settings. A test vault has one only when the test gives it. */
async function thisMacName(vault, opts) {
  if (opts.computerName || vault.backend === "file") return String(opts.computerName || "");
  ownName ??= (await run("/usr/sbin/scutil", ["--get", "ComputerName"]).catch(() => ({ stdout: "" }))).stdout.trim();
  return ownName;
}

const sameName = (a, b) => [a, b].map((one) => String(one).replace(/[’‘]/g, "'").trim().toLowerCase()).every((one, _, all) => one && one === all[0]);

/**
 * Each Mac has a login in the vault: the Mac's name, its account name, and no
 * website. The account name matters, because the Passwords app also keeps a
 * FileVault recovery key under the Mac's name, with a serial number there.
 */
async function isOwnLogin(vault, entry, opts) {
  return !entry.url && entry.username === userInfo().username && sameName(entry.title, await thisMacName(vault, opts));
}

/** When the password in this Mac's own login changes, on either Mac, `sudo` and `unlock-dialog` here use the new one. */
async function useForThisMac(vault, entry, password, opts = {}) {
  if (!password || !(await isOwnLogin(vault, entry, opts))) return;
  if ((await getSecret(vault, MAC_SERVICE, MAC_ACCOUNT)) === password) return;
  await setSecret(vault, MAC_SERVICE, MAC_ACCOUNT, password, "Mac login");
  await unlink(rejectedFile(vault)).catch(() => {});
}

/** The other direction: `set-mac` updates this Mac's login in the vault, and the sync takes it to the other Mac. */
async function saveOwnLogin(vault, password, opts) {
  const title = await thisMacName(vault, opts);
  if (!title) return;
  await withLock(vault.dir, async () => {
    const byId = new Map((await readIndex(vault.dir)).map((entry) => [entry.id, entry]));
    let own = null;
    for (const entry of byId.values()) if (await isOwnLogin(vault, entry, opts)) own = entry;
    const username = userInfo().username;
    const id = accountId(title, "", username);
    const record = own ? await readRecord(vault, own) : { id, title, url: "", username, signIn: "", password: "", otp: "", notes: "" };
    if (record.password === password) return;
    const updatedAt = stampAfter(own?.updatedAt, (await readRemoved(vault.dir))[record.id]);
    await putRecord(vault, byId, { ...record, password, updatedAt }, "changed", opts);
    await writeIndex(vault.dir, [...byId.values()]);
  });
}

/** Before the first sync: put the password that `sudo` uses here in the vault as a login, so the other Mac gets it. */
export async function shareOwnPassword(opts = {}) {
  const vault = resolveVault(opts);
  const secret = await getSecret(vault, MAC_SERVICE, MAC_ACCOUNT);
  if (secret) await saveOwnLogin(vault, secret, opts);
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

/** `sudo` and `unlock-dialog` have the Mac password in an item of its own that no list shows. Say so before an agent decides it is missing. */
export function macPasswordNote(query, count) {
  if (count && !MAC_QUERY.test(String(query || ""))) return "";
  return "For this Mac's own password, nothing from this list is needed. The `sudo` and `unlock-dialog` commands use it directly.";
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
  const secret = await getSecret(vault, PASSWORD_SERVICE, entry.id, { signIn: !opts.typePassword });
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
  const stored = await getSecret(vault, OTP_SERVICE, entry.id, { signIn: Boolean(target) && !opts.typePassword });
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

/**
 * iPhone Mirroring asks for the Mac password inside its own window. Only the field on its lock page
 * gets it, never the mirrored phone. With no secret this only checks that the page is there.
 */
async function defaultMirrorLock({ secret } = {}) {
  const type = secret
    ? `set value of text field 1 of page to ${appleString(secret)}
perform action "AXConfirm" of text field 1 of page`
    : "";
  const source = `tell application "System Events"
if (name of first application process whose frontmost is true) is not "iPhone Mirroring" then error "Another app came to the front, so nothing was typed"
tell process "iPhone Mirroring"
set page to group 1 of group 1 of window 1
if not (exists static text "iPhone Mirroring Is Locked" of page) or not (exists text field 1 of page) then error "iPhone Mirroring is not asking for the password. Press Use Password first"
${type}
end tell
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
  const mirror = opts.mirrorLock || (vault.backend === "file" ? null : defaultMirrorLock);
  let asked = null;
  let mirrored = false;
  try {
    const front = await frontmost();
    if (front === "iPhone Mirroring" && mirror) {
      await mirror();
      mirrored = true;
    } else if (!isMacPasswordApp(front)) {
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
    else if (mirrored) await mirror({ secret });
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
  await saveOwnLogin(vault, value, opts);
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
        ...(raw.askedBy ? { askedBy: String(raw.askedBy) } : {}),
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
    // Without a page to fill, otp prints the code.
    requireCaller(resolveVault(), cmd === "list" || cmd === "fill" || (cmd === "otp" && Boolean(flag(argv, "--browser") && flag(argv, "--ref"))));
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
    if (cmd === "edit") {
      let password = "";
      if (argv.includes("--password-stdin")) password = chomp(await readStdin());
      else if (argv.includes("--generate")) {
        password = generatePassword({
          length: Number(flag(argv, "--length") || 20),
          ...(argv.includes("--no-symbols") ? { symbols: "" } : {}),
        });
      }
      const entry = await editAccount({ id: flag(argv, "--id"), title: flag(argv, "--title"), password });
      process.stdout.write(`${JSON.stringify(entry)}\n`);
      return;
    }
    if (cmd === "remove") {
      const entry = await removeAccount({ id: flag(argv, "--id"), reason: flag(argv, "--reason"), agent: flag(argv, "--via") });
      process.stdout.write(`removed ${entry.title}\n`);
      return;
    }
    if (cmd === "history") {
      process.stdout.write(`${JSON.stringify(await listHistory())}\n`);
      return;
    }
    if (cmd === "restore") {
      const entry = await restoreHistory({ name: flag(argv, "--name"), id: flag(argv, "--id") });
      process.stdout.write(`restored ${JSON.stringify(entry)}\n`);
      return;
    }
    if (cmd === "backup") {
      const { file, count, incomplete } = await backupVault();
      process.stdout.write(`saved ${count} logins to ${file}${incomplete.length ? `, without ${incomplete.length} that have no password here` : ""}\n`);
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
    throw new Error("commands: list, add, edit, remove, history, restore, backup, import, apple-csv, clear-outbox, fill, otp, sudo, unlock-dialog, set-mac");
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
