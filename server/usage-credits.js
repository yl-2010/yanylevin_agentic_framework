/**
 * Usage credits: extra prompts a person can use after their own limit is used
 * up. One balance per person and command, shared by every place they can call
 * the agent from.
 *
 * A ledger, not a number. A balance is the sum of its rows, so the balance and
 * the log cannot disagree. SQLite takes one writer at a time across processes,
 * so two prompts cannot both take the last credit.
 *
 * Nothing in here decides who may give credits. usage-credit-tools.js does.
 *
 * CLI, read only:
 *   node server/usage-credits.js show [person]
 *   node server/usage-credits.js log [person]
 */

import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { IN_TEST } from "./in-test.js";

/** @typedef {"agent"|"agent+"|"agent!"|"agent$"} CreditBucket */
/** @type {CreditBucket[]} */
export const CREDIT_BUCKETS = ["agent", "agent+", "agent!", "agent$"];

/** The credits of a limits file that is not the live one, right next to it. @param {string} limitsPath */
export const creditsBeside = (limitsPath) => `${limitsPath}.credits.sqlite`;

/**
 * Local disk, outside the repo, so git, Vercel and the public mirror never see
 * it. A second server or a test with its own limits file never gets this one.
 */
export const USAGE_CREDITS_PATH =
  process.env.USAGE_CREDITS_PATH ||
  (process.env.GUEST_LIMITS_PATH
    ? creditsBeside(process.env.GUEST_LIMITS_PATH)
    : IN_TEST
      ? join(tmpdir(), `yanylevin-usage-credits-test-${process.pid}.sqlite`)
      : join(homedir(), "Library/Application Support/yanylevin/usage-credits.sqlite"));

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS credits (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    person TEXT NOT NULL,
    bucket TEXT NOT NULL,
    delta INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('grant', 'spend', 'refund')),
    ref TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    open INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS credits_person ON credits (person, bucket);
  CREATE INDEX IF NOT EXISTS credits_ref ON credits (ref);
`;

/** @param {unknown} raw */
function personId(raw) {
  return String(raw || "").trim().toLowerCase().replace(/^people\//, "");
}

/** "@agent!" and "agent!" are one bucket. "" for anything else. @returns {CreditBucket|""} */
export function creditBucket(raw) {
  const name = String(raw || "").trim().toLowerCase().replace(/^@/, "");
  if (name === "agentg") return "agent+";
  return CREDIT_BUCKETS.find((b) => b === name) || "";
}

/** @returns {Record<CreditBucket, number>} */
export function noCredits() {
  return { agent: 0, "agent+": 0, "agent!": 0, "agent$": 0 };
}

/**
 * No file means nobody ever got a credit, and a read must not make one.
 * @template T
 * @param {string} path
 * @param {T} empty
 * @param {(db: DatabaseSync) => T} job
 * @returns {T}
 */
function read(path, empty, job) {
  if (!existsSync(path)) return empty;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    // A process that died while making the file can leave it without a table.
    const made = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'credits'").get();
    return made ? job(db) : empty;
  } finally {
    db.close();
  }
}

/**
 * @template T
 * @param {string} path
 * @param {(db: DatabaseSync) => T} job
 * @returns {T}
 */
function write(path, job) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec(SCHEMA);
    // IMMEDIATE takes the write lock before the balance is read.
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = job(db);
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.close();
  }
}

/** @param {DatabaseSync} db @param {string} where @param {...string} args */
function total(db, where, ...args) {
  return Number(db.prepare(`SELECT COALESCE(SUM(delta), 0) AS n FROM credits WHERE ${where}`).get(...args)?.n) || 0;
}

/**
 * @param {DatabaseSync} db
 * @param {{ person: string, bucket: string, delta: number, kind: string, ref?: string, note?: string, open?: boolean }} row
 */
function append(db, row) {
  db.prepare(
    "INSERT INTO credits (at, person, bucket, delta, kind, ref, note, open) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    new Date().toISOString(),
    row.person,
    row.bucket,
    row.delta,
    row.kind,
    row.ref || "",
    String(row.note || "").slice(0, 300),
    row.open ? 1 : 0
  );
}

/**
 * All four balances of one person, zeros included.
 * @param {string} person
 * @param {string} [path]
 */
export function creditBalances(person, path = USAGE_CREDITS_PATH) {
  return allCreditBalances(path)[personId(person)] || noCredits();
}

/**
 * Everyone who ever had a credit, by person.
 * @param {string} [path]
 * @returns {Record<string, Record<CreditBucket, number>>}
 */
export function allCreditBalances(path = USAGE_CREDITS_PATH) {
  return read(path, {}, (db) => {
    /** @type {Record<string, Record<CreditBucket, number>>} */
    const out = {};
    for (const row of db.prepare("SELECT person, bucket, SUM(delta) AS n FROM credits GROUP BY person, bucket").all()) {
      const bucket = creditBucket(row.bucket);
      if (bucket) (out[String(row.person)] ||= noCredits())[bucket] = Number(row.n) || 0;
    }
    return out;
  });
}

/**
 * Add credits. A negative amount takes back a mistake, never below zero.
 * @param {{ person: string, bucket: string, amount: number, ref?: string, note?: string, path?: string }} opts
 */
export function addCredits({ person, bucket: rawBucket, amount, ref, note, path = USAGE_CREDITS_PATH }) {
  const who = personId(person);
  const bucket = creditBucket(rawBucket);
  if (!who) throw new Error("person required");
  if (!bucket) throw new Error(`bucket must be one of ${CREDIT_BUCKETS.join(", ")}`);
  if (!Number.isInteger(amount) || !amount || Math.abs(amount) > 1000) {
    throw new Error("amount must be a whole number from 1 to 1000, or negative to take credits back");
  }
  write(path, (db) => {
    const have = total(db, "person = ? AND bucket = ?", who, bucket);
    if (have + amount < 0) throw new Error(`only ${have} @${bucket} credits to take back`);
    append(db, { person: who, bucket, delta: amount, kind: "grant", ref, note });
  });
  return creditBalances(who, path);
}

/**
 * Pay for one prompt. False when there is nothing to pay with. The same ref
 * pays once, so a prompt that comes round again is not charged again.
 *
 * The row stays open until settleCredit or refundCredit, and refundLostCredits
 * gives back what a dead process left open.
 * @param {{ person: string, bucket: string, ref: string, path?: string }} opts
 */
export function spendCredit({ person, bucket: rawBucket, ref, path = USAGE_CREDITS_PATH }) {
  const who = personId(person);
  const bucket = creditBucket(rawBucket);
  if (!who || !bucket || !ref) return false;
  const any = read(path, 0, (db) => total(db, "person = ? AND bucket = ?", who, bucket) || -total(db, "ref = ?", ref));
  if (any <= 0) return false;
  return write(path, (db) => {
    if (total(db, "ref = ? AND kind != 'grant'", ref) < 0) return true;
    if (total(db, "person = ? AND bucket = ?", who, bucket) < 1) return false;
    append(db, { person: who, bucket, delta: -1, kind: "spend", ref, open: true });
    return true;
  });
}

/** The prompt went through, so its credit is gone. */
export function settleCredit(ref, path = USAGE_CREDITS_PATH) {
  if (!ref || !existsSync(path)) return;
  write(path, (db) => db.prepare("UPDATE credits SET open = 0 WHERE ref = ?").run(ref));
}

/**
 * The prompt did not go through, so its credit comes back. Once.
 * @returns {boolean} true when a credit came back
 */
export function refundCredit(ref, path = USAGE_CREDITS_PATH) {
  if (!ref || !existsSync(path)) return false;
  return write(path, (db) => {
    if (total(db, "ref = ? AND kind != 'grant'", ref) >= 0) return false;
    const spent = db.prepare("SELECT person, bucket FROM credits WHERE ref = ? AND kind = 'spend' ORDER BY id DESC LIMIT 1").get(ref);
    append(db, { person: String(spent.person), bucket: String(spent.bucket), delta: 1, kind: "refund", ref });
    db.prepare("UPDATE credits SET open = 0 WHERE ref = ?").run(ref);
    return true;
  });
}

/**
 * Call when the process starts, before any new prompt. Whatever is still open
 * belonged to the process before, except the refs somebody still answers for.
 * @param {Set<string>} keep
 * @param {string} [path]
 */
export function refundLostCredits(keep, path = USAGE_CREDITS_PATH) {
  const refs = read(path, [], (db) => db.prepare("SELECT DISTINCT ref FROM credits WHERE open = 1").all().map((row) => String(row.ref)));
  return refs.filter((ref) => !keep.has(ref) && refundCredit(ref, path));
}

/**
 * Newest first.
 * @param {{ person?: string, limit?: number, path?: string }} [opts]
 */
export function creditLog({ person = "", limit = 50, path = USAGE_CREDITS_PATH } = {}) {
  const who = personId(person);
  return read(path, [], (db) =>
    db
      .prepare("SELECT at, person, bucket, delta, kind, ref, note FROM credits WHERE (? = '' OR person = ?) ORDER BY id DESC LIMIT ?")
      .all(who, who, limit)
      .map((row) => ({ ...row }))
  );
}

/** "@agent 0, @agent+ 0, @agent! 5, @agent$ 0" @param {Record<string, number>} balances */
export function sayCredits(balances) {
  return CREDIT_BUCKETS.map((b) => `@${b} ${balances[b] || 0}`).join(", ");
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "show" && cmd !== "log") {
    console.error("usage: node server/usage-credits.js show|log [person]\nRead only. Credits are given with the give_usage_credits tool.");
    process.exitCode = 1;
    return;
  }
  const query = rest.join(" ").trim();
  let slug = "";
  if (query) {
    const { findCreditPerson } = await import("./usage-credit-tools.js");
    const found = findCreditPerson(query);
    if (!found.person) {
      console.error(found.error);
      process.exitCode = 1;
      return;
    }
    slug = found.person.slug;
  }
  if (cmd === "log") {
    for (const r of creditLog({ person: slug })) {
      console.log(`${r.at} ${r.person} @${r.bucket} ${r.delta > 0 ? "+" : ""}${r.delta} ${r.kind} ${r.ref}${r.note ? ` | ${r.note}` : ""}`);
    }
    return;
  }
  const all = allCreditBalances();
  for (const id of slug ? [slug] : Object.keys(all).sort()) console.log(`${id}: ${sayCredits(all[id] || noCredits())}`);
  if (!slug && !Object.keys(all).length) console.log("Nobody has any credits.");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Not awaited: main() imports a module that imports this one.
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
