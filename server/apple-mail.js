/**
 * Mail.app local store dump (Envelope Index + .emlx MIME).
 * Never uses AppleScript `content of message` (often blank for HTML-only).
 *
 *   node apple-mail.js dump --out /tmp/yanylevin-apple-mail-export
 */

import { execFile } from "node:child_process";
import { access, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultMailEnvelopeDb } from "./mail-people-read.js";
import { stripHtml } from "./school-mail.js";

const execFileAsync = promisify(execFile);

export const DUMP_BODY_MAX = 20_000;
/** Jev input budget is 32k tokens. Leave room for questions; keep almost the whole body. */
export const FILE_BODY_MAX = 100_000;
/** Inbox/junk listing cap for a full backfill. Poller still passes a small limit. */
export const FILE_LIST_MAX = 100_000;
export const EMPTY_BODY_MAX_RATE = 0.05;
export const IMAGE_OMITTED = "[image omitted]";

const SKIP_FOLDER_RE =
  /\bjunk\b|\btrash\b|deleted messages|\bdrafts\b|\boutbox\b|junk e-mail|\bspam\b|sendlater|local:\/\//i;

const ACCOUNT_UUID_RE =
  /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/;

const APPLE_EPOCH = 978_307_200;
const RECIPIENT_LOOKUP_MAX = 2000;
/** The query runs in this process, so a locked database must not hold it for long. */
const LIVE_DB_BUSY_MS = 250;

export function defaultMailRoot() {
  return (
    String(process.env.MAIL_ROOT || "").trim() || join(homedir(), "Library/Mail/V10")
  );
}

export function defaultDumpDir() {
  return "/tmp/yanylevin-apple-mail-export";
}

export function wrapEmlx(rfc822) {
  const body = String(rfc822);
  return `${Buffer.byteLength(body)}\n${body}`;
}

export function appleTimeToIso(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n === 0) return "";
  if (n > 1e12) return new Date(n).toISOString();
  if (n > 1e9) return new Date(n * 1000).toISOString();
  return new Date((n + APPLE_EPOCH) * 1000).toISOString();
}

export function isoToAppleTime(iso) {
  const ms = Date.parse(String(iso || "").trim());
  if (!Number.isFinite(ms)) return 0;
  return ms / 1000 - APPLE_EPOCH;
}

/**
 * Mail stores `date_received` as Unix seconds on current accounts, as
 * milliseconds in a few rows, and as seconds since 2001-01-01 in older
 * dumps. AppleScript `whose date received` does not use this column. On
 * Exchange that filter round-trips the inbox and stalls.
 */
export function dateReceivedSinceClause(column, sinceIso) {
  const ms = Date.parse(String(sinceIso || "").trim());
  if (!Number.isFinite(ms)) return "";
  const unix = ms / 1000;
  const apple = unix - APPLE_EPOCH;
  const col = column;
  return (
    `((${col} > 1000000000000 AND ${col} > ${ms}) OR ` +
    `(${col} > 1000000000 AND ${col} <= 1000000000000 AND ${col} > ${unix}) OR ` +
    `(${col} > 0 AND ${col} <= 1000000000 AND ${col} > ${apple}))`
  );
}

export function monthKeyFromIso(iso) {
  const key = String(iso || "").slice(0, 7);
  return /^\d{4}-\d{2}$/.test(key) ? key : "unknown";
}

export function shouldSkipMailbox(url, name) {
  return SKIP_FOLDER_RE.test(`${url || ""} ${name || ""}`);
}

export function folderKey(url, name) {
  return folderFromMailbox(url, name).trim().toLowerCase();
}

/** Inbox plus junk/spam. The Jev filer watches these. Dump still skips junk. */
export function isWatchMailbox(url, name) {
  const folder = folderKey(url, name);
  return (
    folder === "inbox" ||
    folder === "junk" ||
    folder === "junk email" ||
    folder === "spam"
  );
}

export function isFiledMailbox(url, name) {
  const folder = folderKey(url, name);
  return folder === "colleges" || folder === "college" || folder === "security";
}

function watchLabelRank(box) {
  return folderKey(box?.url, box?.name) === "inbox" ? 0 : 1;
}

/**
 * Gmail keeps the message in All Mail and hangs INBOX on it as a label.
 * The row's mailbox is All Mail, so a mailbox-only check skips the inbox.
 * A watch label (inbox, junk, spam) becomes the mailbox the filer moves from.
 * Mail already in Colleges or Security stays there.
 * @param {{ mailboxUrl?: string, mailboxName?: string }} row
 * @param {{ url?: string, name?: string }[]} [labels]
 */
export function withWatchLabel(row, labels) {
  const url = String(row?.mailboxUrl || "");
  const name = String(row?.mailboxName || "");
  if (isWatchMailbox(url, name) || isFiledMailbox(url, name)) return row;
  const hit = (Array.isArray(labels) ? labels : [])
    .filter((box) => isWatchMailbox(box?.url, box?.name))
    .sort((a, b) => watchLabelRank(a) - watchLabelRank(b))[0];
  if (!hit) return row;
  return {
    ...row,
    mailboxUrl: String(hit.url || ""),
    mailboxName: String(hit.name || hit.url || ""),
  };
}

export function accountFromMailbox(url) {
  const u = decodeURIComponent(String(url || "")).toLowerCase();
  if (u.startsWith("ews://") || u.includes("ews://")) return "Exchange";
  if (u.includes("[gmail]")) return "Google";
  if (u.includes("gmail.com") || u.includes("googlemail.com") || u.includes("you@example.com")) {
    return "Google";
  }
  if (
    u.includes("icloud.com") ||
    u.includes("me.com") ||
    u.includes("mac.com") ||
    u.includes("you@icloud.com")
  ) {
    return "iCloud";
  }
  if (
    u.includes("outlook") ||
    u.includes("office365") ||
    u.includes("hotmail") ||
    u.includes("live.com") ||
    u.includes("exchange") ||
    u.includes("you@example.com")
  ) {
    return "Exchange";
  }
  return "Unknown";
}

export function folderFromMailbox(url, name) {
  const named = String(name || "").trim();
  const source =
    named && !/^[a-z][a-z0-9+.-]*:/i.test(named) ? named : String(url || named || "");
  const u = source.replace(/\/+$/, "");
  const parts = u.split("/");
  return decodeURIComponent(parts[parts.length - 1] || "Inbox") || "Inbox";
}

/**
 * Mail.app stores accounts as UUID directories. Envelope URLs look like
 * `imap://UUID/INBOX` or `ews://UUID/Inbox`, with no gmail/outlook host.
 */
export async function accountMapFromMailRoot(mailRoot) {
  /** @type {Map<string, string>} */
  const map = new Map();
  let entries = [];
  try {
    entries = await readdir(mailRoot, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === "MailData") continue;
    const names = await readdir(join(mailRoot, ent.name)).catch(() => []);
    const joined = names.join(" ").toLowerCase();
    let account = "Unknown";
    if (names.some((n) => String(n).includes("[Gmail]"))) account = "Google";
    else if (joined.includes("junk email") || names.includes("Inbox.mbox")) account = "Exchange";
    else if (names.includes("INBOX.mbox") || names.includes("Sent Messages.mbox")) {
      account = "iCloud";
    }
    map.set(ent.name.toUpperCase(), account);
    map.set(ent.name, account);
  }
  return map;
}

export function resolveAccount(url, uuidMap) {
  const labeled = accountFromMailbox(url);
  if (labeled !== "Unknown") return labeled;
  const m = String(url || "").match(ACCOUNT_UUID_RE);
  if (!m || !uuidMap) return "Unknown";
  return uuidMap.get(m[0].toUpperCase()) || uuidMap.get(m[0]) || "Unknown";
}

export function decodeQuotedPrintable(raw) {
  const src = String(raw || "").replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "=" && /[0-9A-Fa-f]{2}/.test(src.slice(i + 1, i + 3))) {
      bytes.push(parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(src.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeBase64(raw) {
  try {
    return Buffer.from(String(raw || "").replace(/\s+/g, ""), "base64").toString("utf8");
  } catch {
    return "";
  }
}

export function decodeMimeWord(raw) {
  return String(raw || "").replace(
    /=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g,
    (_m, _cs, enc, data) => {
      if (String(enc).toUpperCase() === "B") return decodeBase64(data);
      return decodeQuotedPrintable(data.replace(/_/g, " "));
    }
  );
}

function unfoldHeaders(headerText) {
  return String(headerText || "").replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, " ");
}

export function parseHeaderBlock(headerText) {
  /** @type {Record<string, string>} */
  const headers = {};
  for (const line of unfoldHeaders(headerText).split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = decodeMimeWord(line.slice(i + 1).trim());
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return headers;
}

function parseContentType(raw) {
  const parts = String(raw || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const type = (parts.shift() || "text/plain").toLowerCase();
  /** @type {Record<string, string>} */
  const params = {};
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    params[k] = v;
  }
  return { type, params };
}

function decodeBody(body, encoding) {
  const enc = String(encoding || "7bit").toLowerCase();
  if (enc.includes("quoted-printable")) return decodeQuotedPrintable(body);
  if (enc.includes("base64")) return decodeBase64(body);
  return String(body || "");
}

function splitMultipart(body, boundary) {
  if (!boundary) return [];
  const token = `--${boundary}`;
  const chunks = String(body || "").split(token);
  /** @type {string[]} */
  const parts = [];
  for (const chunk of chunks) {
    const trimmed = chunk.replace(/^\r?\n/, "");
    if (!trimmed || trimmed.startsWith("--")) continue;
    parts.push(trimmed.replace(/\r?\n--\s*$/, ""));
  }
  return parts;
}

/**
 * @param {string} rfc822
 * @returns {{ text: string, imageOnly: boolean }}
 */
export function extractPlaintext(rfc822, max = DUMP_BODY_MAX) {
  const cap = Number(max) > 0 ? Number(max) : DUMP_BODY_MAX;
  return extractPart(String(rfc822 || "").replace(/\r\n/g, "\n"), cap);
}

function extractPart(raw, max) {
  const text = String(raw || "");
  const split = text.search(/\n\n/);
  const headerText = split < 0 ? text : text.slice(0, split);
  const body = split < 0 ? "" : text.slice(split + 2);
  const headers = parseHeaderBlock(headerText);
  const { type, params } = parseContentType(headers["content-type"] || "text/plain");
  const decoded = decodeBody(body, headers["content-transfer-encoding"]);

  if (type.startsWith("multipart/")) {
    const parts = splitMultipart(decoded || body, params.boundary);
    /** @type {string[]} */
    const plains = [];
    /** @type {string[]} */
    const htmls = [];
    let sawImage = false;
    for (const part of parts) {
      const got = extractPart(part, max);
      if (got.imageOnly) sawImage = true;
      else if (got.text) {
        if (/content-type:\s*text\/html/i.test(part.slice(0, 500))) htmls.push(got.text);
        else plains.push(got.text);
      }
    }
    if (plains.length) return { text: plains.join("\n").slice(0, max), imageOnly: false };
    if (htmls.length) return { text: htmls.join("\n").slice(0, max), imageOnly: false };
    if (sawImage) return { text: IMAGE_OMITTED, imageOnly: true };
    return { text: "", imageOnly: false };
  }

  if (type.startsWith("image/")) return { text: IMAGE_OMITTED, imageOnly: true };
  if (type === "text/html" || type.endsWith("/html")) {
    return { text: stripHtml(decoded, max), imageOnly: false };
  }
  if (type.startsWith("text/")) {
    return { text: decoded.trim().slice(0, max), imageOnly: false };
  }
  return { text: "", imageOnly: false };
}

export function parseEmlx(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
  const nl = text.indexOf("\n");
  const rest = nl === -1 ? text : text.slice(nl + 1);
  const plist = rest.lastIndexOf("<?xml");
  return plist > 0 ? rest.slice(0, plist) : rest;
}

export function addressFromHeader(raw) {
  const s = decodeMimeWord(String(raw || ""));
  const m = s.match(/<([^>]+)>/);
  if (m) return m[1].trim();
  const bare = s.match(/[^\s<>,;]+@[^\s<>,;]+/);
  return bare ? bare[0] : s.trim();
}

export function formatDumpMessage(msg) {
  const body = String(msg.body || "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, DUMP_BODY_MAX);
  return [
    `${msg.received} | account=${msg.account} | folder=${msg.folder} | from=${msg.from} | to=${msg.to || ""} | ${msg.subject}`,
    body,
    "",
  ].join("\n");
}

export function emptyBodyRate(stats) {
  const denom = Number(stats?.withEmlx) || 0;
  if (!denom) return 1;
  return (Number(stats.emptyBody) || 0) / denom;
}

export function assertDumpQuality(stats) {
  const withEmlx = Number(stats?.withEmlx) || 0;
  if (!withEmlx) {
    throw new Error("apple-mail dump: no .emlx bodies found");
  }
  const rate = emptyBodyRate(stats);
  if (rate > EMPTY_BODY_MAX_RATE) {
    const sample = (stats.emptySamples || []).slice(0, 8).join(", ");
    throw new Error(
      `apple-mail dump: empty-body rate ${(rate * 100).toFixed(1)}% exceeds 5%` +
        (sample ? ` (ids ${sample})` : "")
    );
  }
  return rate;
}

/**
 * @param {string|DatabaseSync} db a database file, or an open connection
 * @param {string} sql
 */
async function sqliteJson(db, sql) {
  if (typeof db !== "string") return db.prepare(sql).all();
  try {
    const { stdout } = await execFileAsync("sqlite3", ["-readonly", "-json", db, sql], {
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const text = String(stdout || "").trim();
    if (!text) return [];
    const rows = JSON.parse(text);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    const { stdout } = await execFileAsync("sqlite3", ["-json", db, sql], {
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const text = String(stdout || "").trim();
    if (!text) return [];
    const rows = JSON.parse(text);
    return Array.isArray(rows) ? rows : [];
  }
}

async function tableNames(db) {
  const rows = await sqliteJson(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
  );
  return rows.map((r) => String(r.name || ""));
}

async function columnNames(db, table) {
  const rows = await sqliteJson(db, `PRAGMA table_info(${table});`);
  return rows.map((r) => String(r.name || ""));
}

/**
 * Rewrite All Mail rows that still carry an INBOX, Junk, or Spam label.
 * @param {string} db
 * @param {object[]} rows
 */
export async function annotateWatchLabels(db, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const tables = await tableNames(db);
  if (!tables.includes("labels") || !tables.includes("mailboxes")) return list;
  const need = list.filter((row) => {
    const url = String(row?.mailboxUrl || "");
    const name = String(row?.mailboxName || "");
    return !isWatchMailbox(url, name) && !isFiledMailbox(url, name);
  });
  const ids = [...new Set(need.map((row) => Number(row.id)).filter((id) => id > 0))];
  if (!ids.length) return list;
  const mailboxCols = await columnNames(db, "mailboxes");
  const nameExpr = mailboxCols.includes("name") ? "COALESCE(mb.name, mb.url)" : "mb.url";
  /** @type {Map<number, {url: string, name: string}[]>} */
  const byId = new Map();
  const chunk = 400;
  for (let i = 0; i < ids.length; i += chunk) {
    const slice = ids.slice(i, i + chunk);
    const found = await sqliteJson(
      db,
      `SELECT l.message_id as id, mb.url as url, ${nameExpr} as name
       FROM labels l
       JOIN mailboxes mb ON mb.ROWID = l.mailbox_id
       WHERE l.message_id IN (${slice.join(",")})`
    );
    for (const lab of found) {
      const id = Number(lab.id);
      const url = String(lab.url || "");
      const name = String(lab.name || "");
      if (!isWatchMailbox(url, name)) continue;
      const arr = byId.get(id) || [];
      arr.push({ url, name });
      byId.set(id, arr);
    }
  }
  return list.map((row) => withWatchLabel(row, byId.get(Number(row.id)) || []));
}

export async function listEnvelopeMessages(db, opts = {}) {
  const tables = await tableNames(db);
  if (!tables.includes("messages")) {
    throw new Error("Envelope Index has no messages table");
  }
  const msgCols = await columnNames(db, "messages");
  const mailboxCols = tables.includes("mailboxes") ? await columnNames(db, "mailboxes") : [];
  const hasSubjects = tables.includes("subjects");
  const hasAddresses = tables.includes("addresses");
  const sinceIso = String(opts.sinceIso || "").trim();
  const includeRecipients = opts.includeRecipients !== false;

  const senderJoin =
    hasAddresses && msgCols.includes("sender")
      ? "LEFT JOIN addresses a ON a.ROWID = m.sender"
      : "";
  const subjectJoin =
    hasSubjects && msgCols.includes("subject")
      ? "LEFT JOIN subjects s ON s.ROWID = m.subject"
      : "";
  const mailboxJoin =
    mailboxCols.length && msgCols.includes("mailbox")
      ? "LEFT JOIN mailboxes mb ON mb.ROWID = m.mailbox"
      : "";

  const senderExpr = senderJoin ? "a.address" : "''";
  const subjectExpr = subjectJoin
    ? "s.subject"
    : msgCols.includes("subject")
      ? "m.subject"
      : "''";
  const mailboxUrlExpr = mailboxCols.includes("url") ? "mb.url" : "''";
  const mailboxNameExpr = mailboxCols.includes("name")
    ? "mb.name"
    : mailboxCols.includes("url")
      ? "mb.url"
      : "''";
  const dateExpr = msgCols.includes("date_received")
    ? "m.date_received"
    : msgCols.includes("date_sent")
      ? "m.date_sent"
      : "0";
  const where = [];
  if (msgCols.includes("deleted")) where.push("COALESCE(m.deleted, 0) = 0");
  if (sinceIso) {
    const sinceClause = dateReceivedSinceClause(dateExpr, sinceIso);
    if (sinceClause) where.push(sinceClause);
  }
  const deletedWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const sql = `
    SELECT
      m.ROWID as id,
      ${dateExpr} as date_received,
      ${subjectExpr} as subject,
      ${senderExpr} as sender,
      ${mailboxUrlExpr} as mailbox_url,
      ${mailboxNameExpr} as mailbox_name
    FROM messages m
    ${subjectJoin}
    ${senderJoin}
    ${mailboxJoin}
    ${deletedWhere};
  `;
  const rows = await sqliteJson(db, sql);

  /** @type {Map<number, string[]>} */
  const toById = new Map();
  if (includeRecipients && tables.includes("recipients") && hasAddresses) {
    const recCols = await columnNames(db, "recipients");
    const msgCol = recCols.includes("message")
      ? "message"
      : recCols.includes("message_id")
        ? "message_id"
        : "";
    const addrCol = recCols.includes("address")
      ? "address"
      : recCols.includes("address_id")
        ? "address_id"
        : "";
    const typeFilter = recCols.includes("type") ? "WHERE COALESCE(r.type, 0) = 0" : "";
    if (msgCol && addrCol) {
      const select = `SELECT r.${msgCol} as id, a.address as address
         FROM recipients r
         JOIN addresses a ON a.ROWID = r.${addrCol}
         ${typeFilter}`;
      /** @type {object[]} */
      const recs = [];
      if (rows.length <= RECIPIENT_LOOKUP_MAX) {
        // A short listing looks up its own rows. The table holds every message ever received.
        const ids = rows.map((row) => Number(row.id)).filter((id) => id > 0);
        for (let i = 0; i < ids.length; i += 400) {
          const slice = ids.slice(i, i + 400).join(",");
          recs.push(
            ...(await sqliteJson(
              db,
              `${select} ${typeFilter ? "AND" : "WHERE"} r.${msgCol} IN (${slice}) ORDER BY r.ROWID;`
            ))
          );
        }
      } else {
        for (const rec of await sqliteJson(db, `${select};`)) recs.push(rec);
      }
      for (const rec of recs) {
        const id = Number(rec.id);
        const addr = String(rec.address || "").trim();
        if (!id || !addr) continue;
        const list = toById.get(id) || [];
        list.push(addr);
        toById.set(id, list);
      }
    }
  }

  return rows.map((row) => {
    const id = Number(row.id);
    return {
      id,
      received: appleTimeToIso(row.date_received),
      subject: decodeMimeWord(row.subject || "(no subject)"),
      from: String(row.sender || "").trim(),
      to: (toById.get(id) || []).join(", "),
      mailboxUrl: String(row.mailbox_url || ""),
      mailboxName: String(row.mailbox_name || ""),
    };
  });
}

export async function indexEmlxFiles(mailRoot) {
  /** @type {Map<number, string>} */
  const map = new Map();
  async function walk(dir) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "Attachments" || ent.name === "MailData") continue;
        await walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      if (ent.name.endsWith(".partial.emlx")) continue;
      if (extname(ent.name) !== ".emlx") continue;
      const id = Number(basename(ent.name, ".emlx"));
      if (!Number.isFinite(id) || id <= 0) continue;
      if (!map.has(id)) map.set(id, full);
    }
  }
  await walk(mailRoot);
  return map;
}

async function snapshotEnvelopeDb(src) {
  const dest = join(tmpdir(), `yanylevin-envelope-${process.pid}-${Date.now()}.db`);
  await rm(dest, { force: true });
  const escaped = dest.replace(/'/g, "''");
  try {
    await execFileAsync("sqlite3", [src, `VACUUM INTO '${escaped}'`], { timeout: 60_000 });
    await access(dest);
    return dest;
  } catch {
    /* live Mail DB is often busy; try .backup then a raw copy */
  }
  try {
    await execFileAsync("sqlite3", [src, `.backup ${dest}`], { timeout: 60_000 });
    await access(dest);
    return dest;
  } catch {
    /* fall through to copy */
  }
  await copyFile(src, dest);
  for (const suffix of ["-wal", "-shm"]) {
    try {
      await copyFile(`${src}${suffix}`, `${dest}${suffix}`);
    } catch {
      /* no sidecar */
    }
  }
  await access(dest);
  return dest;
}

/**
 * Read the live Envelope Index in one read transaction. Mail keeps it in WAL
 * mode, so a reader does not block Mail. A snapshot writes the whole database
 * to disk (about 70 MB), and the filer polls every 10 seconds, so that is only
 * the fallback.
 * @template T
 * @param {string} src
 * @param {(db: string|DatabaseSync) => Promise<T>} read
 * @returns {Promise<T>}
 */
async function readEnvelopeDb(src, read) {
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(src, { readOnly: true, timeout: LIVE_DB_BUSY_MS });
    db.exec("BEGIN");
    return await read(db);
  } catch {
    /* locked or unreadable in place; read a snapshot */
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
  const snapshot = await snapshotEnvelopeDb(src);
  try {
    return await read(snapshot);
  } finally {
    await rm(snapshot, { force: true }).catch(() => {});
    await rm(`${snapshot}-wal`, { force: true }).catch(() => {});
    await rm(`${snapshot}-shm`, { force: true }).catch(() => {});
  }
}

/** Changes whenever Mail commits to the Envelope Index. "" when it cannot be read. */
async function envelopeStamp(src) {
  try {
    const main = await stat(src);
    const wal = await stat(`${src}-wal`).catch((err) => {
      if (err && err.code === "ENOENT") return { mtimeMs: 0, size: 0, ino: 0 };
      throw err;
    });
    return [main.ino, main.mtimeMs, main.size, wal.ino, wal.mtimeMs, wal.size].join(":");
  } catch {
    return "";
  }
}

/** Message key the filer stores in seenIds. Prefer the RFC message-id. */
export function mailMessageKey(row) {
  const mid = String(row?.messageId || "").trim();
  if (mid) return `mid:${mid}`;
  const id = String(row?.id || "").trim();
  const account = String(row?.account || "").trim();
  if (id) return `id:${account}:${id}`;
  return "";
}

/**
 * Drop rows the caller already handled, then keep the newest `limit`.
 * `pinOldest` appends that many oldest rows that did not fit, so one old
 * row cannot push newer mail out of the window. `newest` is newest-first
 * and does not pin.
 * @param {object[]} rows
 * @param {{ limit?: number, skipKeys?: string[], pinOldest?: number, newest?: boolean }} [opts]
 */
export function orderUnseenMail(rows, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), FILE_LIST_MAX);
  const pinOldest = Math.max(0, Number(opts.pinOldest) || 0);
  const newest = opts.newest === true;
  const skip = new Set(
    (Array.isArray(opts.skipKeys) ? opts.skipKeys : [])
      .map((key) => String(key || "").trim())
      .filter(Boolean)
  );
  /** @type {object[]} */
  const unseen = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = mailMessageKey(row);
    if (key && skip.has(key)) continue;
    unseen.push(row);
  }
  unseen.sort((a, b) => String(a.received || "").localeCompare(String(b.received || "")));
  if (newest) return unseen.slice(-limit).reverse();
  const head = unseen.slice(-limit);
  if (!pinOldest) return head.slice().reverse();
  /** @type {object[]} */
  const pinned = [];
  for (const row of unseen) {
    if (pinned.length >= pinOldest) break;
    if (head.includes(row)) continue;
    pinned.push(row);
  }
  return head.slice().reverse().concat(pinned);
}

/** row id -> message key, so a later poll can skip seen mail before reading the body. */
const messageKeyById = new Map();

/**
 * The last listing that came back with nothing new. The same database with the
 * same skip list and a later `since` has nothing new either.
 * @type {{ key: string, since: string }|null}
 */
let emptyListing = null;

/**
 * Recent inbox/junk messages with plaintext bodies for the Jev filer.
 * `skipKeys` are dropped before the limit, so already-handled mail does not
 * use up the window. `pinOldest` keeps a few oldest unseen rows on the end.
 * @param {{ mailRoot?: string, envelopeDb?: string, since?: string, newest?: boolean, bodyMax?: number, limit?: number, skipKeys?: string[], pinOldest?: number }} [opts]
 */
export async function listRecentAppleMail(opts = {}) {
  const mailRoot = String(opts.mailRoot || "").trim() || defaultMailRoot();
  const envelopeDb =
    String(opts.envelopeDb || "").trim() || defaultMailEnvelopeDb();
  const sinceIso = String(opts.since || "").trim();
  const newest = opts.newest === true;
  const bodyMax = Number(opts.bodyMax) > 0 ? Number(opts.bodyMax) : FILE_BODY_MAX;
  const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), FILE_LIST_MAX);
  if (!sinceIso && !newest) return [];

  // Taken before the read, so a commit during it counts as a change next time.
  const stamp = newest ? "" : await envelopeStamp(envelopeDb);
  const listingKey = stamp
    ? JSON.stringify([envelopeDb, mailRoot, stamp, opts.skipKeys || []])
    : "";
  if (listingKey && emptyListing?.key === listingKey && sinceIso >= emptyListing.since) return [];

  const rows = await readEnvelopeDb(envelopeDb, async (db) =>
    annotateWatchLabels(db, await listEnvelopeMessages(db, { sinceIso }))
  );

  /** @type {object[]} */
  const metas = [];
  for (const row of rows) {
    if (!isWatchMailbox(row.mailboxUrl, row.mailboxName)) continue;
    if (isFiledMailbox(row.mailboxUrl, row.mailboxName)) continue;
    if (sinceIso && row.received && row.received < sinceIso) continue;
    metas.push(row);
  }
  const live = new Set(metas.map((row) => row.id));
  for (const id of messageKeyById.keys()) {
    if (!live.has(id)) messageKeyById.delete(id);
  }

  const skip = new Set(
    (Array.isArray(opts.skipKeys) ? opts.skipKeys : [])
      .map((key) => String(key || "").trim())
      .filter(Boolean)
  );
  const pinOldest = newest ? 0 : Math.max(0, Number(opts.pinOldest) || 0);
  /** @type {Promise<[Map<number, string>, Map<string, string>]>|null} */
  let mailFiles = null;
  // Walks the whole Mail folder, so wait until a row needs its body.
  const loadMailFiles = () => {
    if (!mailFiles) {
      mailFiles = Promise.all([indexEmlxFiles(mailRoot), accountMapFromMailRoot(mailRoot)]);
    }
    return mailFiles;
  };
  const taken = new Set();

  /**
   * @param {object[]} ordered
   * @param {number} cap
   */
  async function take(ordered, cap) {
    /** @type {object[]} */
    const picked = [];
    for (const row of ordered) {
      if (picked.length >= cap) break;
      if (taken.has(row.id)) continue;
      const cached = messageKeyById.get(row.id);
      if (cached && skip.has(cached)) continue;
      const [emlxMap, uuidMap] = await loadMailFiles();
      const built = await buildListedMessage(row, emlxMap, uuidMap, bodyMax);
      const key = mailMessageKey(built);
      if (key) messageKeyById.set(row.id, key);
      if (key && skip.has(key)) continue;
      taken.add(row.id);
      picked.push(built);
    }
    return picked;
  }

  const newestFirst = [...metas].sort((a, b) =>
    String(b.received || "").localeCompare(String(a.received || ""))
  );
  const head = await take(newestFirst, limit);
  const pinned = newest || !pinOldest ? [] : await take([...newestFirst].reverse(), pinOldest);
  const listed = head.concat(pinned);
  emptyListing = listingKey && !listed.length ? { key: listingKey, since: sinceIso } : null;
  return listed;
}

/**
 * @param {object} row
 * @param {Map<number, string>} emlxMap
 * @param {Map<string, string>} uuidMap
 * @param {number} bodyMax
 */
async function buildListedMessage(row, emlxMap, uuidMap, bodyMax) {
  const account = resolveAccount(row.mailboxUrl, uuidMap);
  const folder = folderFromMailbox(row.mailboxUrl, row.mailboxName);
  const emlxPath = emlxMap.get(row.id);
  let body = "";
  let messageId = "";
  if (emlxPath) {
    try {
      const raw = await readFile(emlxPath);
      const rfc822 = parseEmlx(raw);
      const headers = parseHeaderBlock(rfc822.slice(0, 8000));
      messageId = String(headers["message-id"] || "").trim();
      body = extractPlaintext(rfc822, bodyMax).text;
    } catch {
      body = "";
    }
  }
  return {
    id: row.id,
    received: row.received,
    account,
    folder,
    from: row.from,
    to: row.to,
    subject: row.subject,
    messageId,
    body,
  };
}

/**
 * Inbox and junk headers since an ISO timestamp. Envelope Index only.
 * No AppleScript, no message bodies.
 * @param {{ mailRoot?: string, envelopeDb?: string, since?: string, subject?: string, from?: string, limit?: number }} [opts]
 */
export async function listMailSince(opts = {}) {
  const sinceIso = String(opts.since || "").trim();
  if (!Number.isFinite(Date.parse(sinceIso))) {
    throw new Error("since must be an ISO timestamp");
  }
  const mailRoot = String(opts.mailRoot || "").trim() || defaultMailRoot();
  const envelopeDb =
    String(opts.envelopeDb || "").trim() || defaultMailEnvelopeDb();
  const subjectNeedle = String(opts.subject || "").trim().toLowerCase();
  const fromNeedle = String(opts.from || "").trim().toLowerCase();
  const limit = Math.min(Math.max(Number(opts.limit) || 500, 1), FILE_LIST_MAX);

  const rows = await readEnvelopeDb(envelopeDb, async (db) =>
    annotateWatchLabels(db, await listEnvelopeMessages(db, { sinceIso, includeRecipients: false }))
  );

  const uuidMap = await accountMapFromMailRoot(mailRoot);
  /** @type {object[]} */
  const messages = [];
  for (const row of rows) {
    if (!isWatchMailbox(row.mailboxUrl, row.mailboxName)) continue;
    if (isFiledMailbox(row.mailboxUrl, row.mailboxName)) continue;
    const subject = String(row.subject || "");
    const from = String(row.from || "");
    if (subjectNeedle && !subject.toLowerCase().includes(subjectNeedle)) continue;
    if (fromNeedle && !from.toLowerCase().includes(fromNeedle)) continue;
    messages.push({
      account: resolveAccount(row.mailboxUrl, uuidMap),
      folder: folderFromMailbox(row.mailboxUrl, row.mailboxName),
      received: row.received,
      from,
      subject,
    });
  }
  messages.sort((a, b) => String(b.received).localeCompare(String(a.received)));
  const truncated = messages.length > limit;
  const picked = messages.slice(0, limit);
  return {
    ok: true,
    since: new Date(sinceIso).toISOString(),
    count: picked.length,
    truncated,
    messages: picked,
  };
}

/**
 * @param {{ mailRoot?: string, envelopeDb?: string, outDir?: string, since?: string }} [opts]
 */
export async function dumpAppleMail(opts = {}) {
  const mailRoot = String(opts.mailRoot || opts.mailRoot || "").trim() || defaultMailRoot();
  const envelopeDb =
    String(opts.envelopeDb || opts.envelopeDb || "").trim() || defaultMailEnvelopeDb();
  const outDir = String(opts.outDir || "").trim() || defaultDumpDir();
  const since = String(opts.since || "").trim();

  const snapshot = await snapshotEnvelopeDb(envelopeDb);
  let messages;
  try {
    messages = await listEnvelopeMessages(snapshot);
  } finally {
    await rm(snapshot, { force: true }).catch(() => {});
    await rm(`${snapshot}-wal`, { force: true }).catch(() => {});
    await rm(`${snapshot}-shm`, { force: true }).catch(() => {});
  }

  const emlxMap = await indexEmlxFiles(mailRoot);
  const uuidMap = await accountMapFromMailRoot(mailRoot);
  /** @type {Map<string, object[]>} */
  const byMonth = new Map();
  const stats = {
    messages: 0,
    skippedFolder: 0,
    withEmlx: 0,
    missingEmlx: 0,
    withBody: 0,
    emptyBody: 0,
    imageOnly: 0,
    emptySamples: /** @type {number[]} */ ([]),
    byAccount: /** @type {Record<string, number>} */ ({}),
    minDate: "",
    maxDate: "",
  };

  for (const row of messages) {
    if (shouldSkipMailbox(row.mailboxUrl, row.mailboxName)) {
      stats.skippedFolder += 1;
      continue;
    }
    if (since && row.received && row.received < since) continue;
    const account = resolveAccount(row.mailboxUrl, uuidMap);
    const folder = folderFromMailbox(row.mailboxUrl, row.mailboxName);
    const emlxPath = emlxMap.get(row.id);
    let body = "";
    let imageOnly = false;
    if (emlxPath) {
      stats.withEmlx += 1;
      try {
        const raw = await readFile(emlxPath);
        const extracted = extractPlaintext(parseEmlx(raw));
        body = extracted.text;
        imageOnly = extracted.imageOnly;
      } catch {
        body = "";
      }
    } else {
      stats.missingEmlx += 1;
    }

    if (imageOnly) stats.imageOnly += 1;
    else if (body.trim()) stats.withBody += 1;
    else if (emlxPath) {
      stats.emptyBody += 1;
      if (stats.emptySamples.length < 12) stats.emptySamples.push(row.id);
    }

    const received = row.received || new Date().toISOString();
    if (!stats.minDate || received < stats.minDate) stats.minDate = received;
    if (!stats.maxDate || received > stats.maxDate) stats.maxDate = received;
    stats.byAccount[account] = (stats.byAccount[account] || 0) + 1;
    stats.messages += 1;

    const month = monthKeyFromIso(received);
    const list = byMonth.get(month) || [];
    list.push({
      received,
      account,
      folder,
      from: row.from,
      to: row.to,
      subject: row.subject || "(no subject)",
      body: imageOnly ? IMAGE_OMITTED : body,
    });
    byMonth.set(month, list);
  }

  assertDumpQuality(stats);

  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  /** @type {{ month: string, file: string, count: number, bytes: number }[]} */
  const files = [];
  for (const [month, rows] of months) {
    const file = `${month}.txt`;
    const text = rows.map((m) => formatDumpMessage(m)).join("\n");
    await writeFile(join(outDir, file), text, { mode: 0o600 });
    files.push({ month, file, count: rows.length, bytes: Buffer.byteLength(text) });
  }

  const manifest = {
    ok: true,
    at: new Date().toISOString(),
    messages: stats.messages,
    withBody: stats.withBody,
    emptyBody: stats.emptyBody,
    imageOnly: stats.imageOnly,
    missingEmlx: stats.missingEmlx,
    withEmlx: stats.withEmlx,
    skippedFolder: stats.skippedFolder,
    byAccount: stats.byAccount,
    minDate: stats.minDate,
    maxDate: stats.maxDate,
    files,
  };
  await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return { ...manifest, outDir };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "dump";
  function flag(name, fallback = "") {
    const i = argv.indexOf(name);
    return i !== -1 ? String(argv[i + 1] || "").trim() : fallback;
  }
  if (cmd === "since") {
    listMailSince({
      since: flag("--since"),
      subject: flag("--subject"),
      from: flag("--from"),
      limit: flag("--limit"),
      mailRoot: flag("--mail-root"),
      envelopeDb: flag("--db"),
    })
      .then((result) => {
        console.log(JSON.stringify(result));
      })
      .catch((err) => {
        console.error("[apple-mail] since failed", err);
        process.exitCode = 1;
      });
  } else if (cmd !== "dump") {
    console.error(
      "usage: node apple-mail.js dump [--out dir] [--since ISO] [--mail-root path] [--db path]\n" +
        "       node apple-mail.js since --since ISO [--subject text] [--from text] [--limit n]"
    );
    process.exitCode = 1;
  } else {
    dumpAppleMail({
      outDir: flag("--out"),
      since: flag("--since"),
      mailRoot: flag("--mail-root"),
      envelopeDb: flag("--db"),
    })
      .then((manifest) => {
        console.log(
          `[apple-mail] ${manifest.messages} msgs, ${manifest.files.length} months, empty=${manifest.emptyBody} ${manifest.outDir}`
        );
      })
      .catch((err) => {
        console.error("[apple-mail] dump failed", err);
        process.exitCode = 1;
      });
  }
}
