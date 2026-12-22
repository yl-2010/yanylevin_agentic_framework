/**
 * The calendar job's queue on disk, so a restart does not lose a message.
 *
 * The API and the agent worker both run that job, each for its own sources,
 * and share this one SQLite file. A job belongs to the process that queued it.
 * Another process takes it over only once that process is gone.
 *
 * It holds message text, so it stays in the home folder, readable by this user
 * only. The text is removed when the job is over. The message's id is kept for
 * a month, so a poll that sees it again does not run it again.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const CALENDAR_QUEUE_PATH =
  String(process.env.CALENDAR_QUEUE_PATH || "").trim() ||
  join(homedir(), ".yanylevin", "calendar-on-demand", "queue.sqlite");
const KEEP_DONE_MS = 30 * 24 * 60 * 60 * 1000;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    source TEXT NOT NULL,
    thread TEXT NOT NULL,
    state TEXT NOT NULL,
    arrived_at INTEGER NOT NULL,
    limit_tries INTEGER NOT NULL,
    next_at INTEGER NOT NULL,
    give_up_at INTEGER NOT NULL,
    t3_thread TEXT NOT NULL,
    cut_offs INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    key TEXT PRIMARY KEY,
    job TEXT NOT NULL,
    body TEXT NOT NULL,
    done_at INTEGER NOT NULL
  );
`;

/**
 * When a process started, or "" when there is none with that id. Null when
 * that cannot be read.
 * @param {number} pid
 */
function processStart(pid) {
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 5000,
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (err) {
    return err?.status === 1 ? "" : null;
  }
}

let self = "";
/** This process. The start time tells it from a later one with the same pid. */
function selfOwner() {
  if (!self) self = `${process.pid}@${processStart(process.pid) || ""}`;
  return self;
}

/** @param {string} owner */
function ownerAlive(owner) {
  const at = owner.indexOf("@");
  const pid = Number(owner.slice(0, at));
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const now = processStart(pid);
  if (now === null) return true;
  const then = owner.slice(at + 1);
  return Boolean(now) && (!then || then === now);
}

/**
 * @param {{
 *   path?: string,
 *   owner?: string,
 *   isAlive?: (owner: string) => boolean,
 *   onReset?: () => void,
 * }} [opts] onReset runs after a damaged file was set aside.
 */
export function openCalendarQueue(opts = {}) {
  const path = opts.path || CALENDAR_QUEUE_PATH;
  const owner = opts.owner || selfOwner();
  const isAlive = opts.isAlive || ownerAlive;

  function prepareFile() {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    return statSync(path).ino;
  }

  /**
   * One short transaction on a fresh handle. A file that was set aside or
   * replaced by the other process is then never written through an old handle.
   * @template T
   * @param {(db: DatabaseSync) => T} fn
   * @returns {T}
   */
  function transact(fn, mayReset = true) {
    const inode = prepareFile();
    /** @type {DatabaseSync|null} */
    let db = null;
    try {
      db = new DatabaseSync(path, { timeout: 5000 });
      db.exec("PRAGMA secure_delete = ON; BEGIN IMMEDIATE;");
      db.exec(SCHEMA);
      const out = fn(db);
      db.exec("COMMIT");
      return out;
    } catch (err) {
      const code = Number(err?.errcode) & 0xff;
      if ((code !== SQLITE_CORRUPT && code !== SQLITE_NOTADB) || !mayReset) throw err;
      try {
        db?.close();
      } catch {
        /* closed below */
      }
      db = null;
      setAside(inode, err);
    } finally {
      // Closing without a commit rolls back.
      try {
        db?.close();
      } catch {
        /* already closed */
      }
    }
    opts.onReset?.();
    return transact(fn, false);
  }

  /** The other process may have replaced the damaged file already. */
  function setAside(inode, err) {
    if (statSync(path).ino !== inode) return;
    const kept = `${path}.damaged-${Date.now()}`;
    renameSync(path, kept);
    try {
      renameSync(`${path}-journal`, `${kept}-journal`);
    } catch {
      /* no journal */
    }
    console.error(
      `[calendar-on-demand] the saved queue was damaged (${err instanceof Error ? err.message : err}); kept as ${kept}, started a new one`
    );
  }

  /** @returns {boolean} false when another process has this job */
  function putJob(db, job) {
    const held = db.prepare("SELECT owner FROM jobs WHERE id = ?").get(job.id);
    if (held && held.owner !== owner) return false;
    db.prepare(
      `INSERT OR REPLACE INTO jobs
       (id, owner, source, thread, state, arrived_at, limit_tries, next_at, give_up_at, t3_thread, cut_offs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      job.id,
      owner,
      job.source,
      job.key,
      job.state || "queued",
      job.arrivedAt.getTime(),
      job.limitTries || 0,
      job.nextAt || 0,
      job.giveUpAt || 0,
      job.t3Thread || "",
      job.cutOffs || 0
    );
    return true;
  }

  function putMessage(db, job, item) {
    return (
      db
        .prepare("INSERT OR IGNORE INTO messages (key, job, body, done_at) VALUES (?, ?, ?, 0)")
        .run(item.key, job.id, JSON.stringify({ message: item.message, calendarOnly: item.calendarOnly }))
        .changes > 0
    );
  }

  return {
    path,
    /** True for a message that is waiting, running, or over. */
    has(key) {
      return transact((db) => Boolean(db.prepare("SELECT 1 FROM messages WHERE key = ?").get(key)));
    },
    /** Add one message to a job. False when it is already saved, by either process. */
    add(job, item) {
      return transact((db) => putMessage(db, job, item) && putJob(db, job));
    },
    /** Save where a job is. False when another process has it. */
    save(job) {
      return transact((db) => {
        if (!putJob(db, job)) return false;
        for (const item of job.messages) putMessage(db, job, item);
        return true;
      });
    },
    /** The job is over. Its text goes, its message ids stay. */
    finish(job) {
      transact((db) => {
        for (const item of job.messages) putMessage(db, job, item);
        db.prepare("UPDATE messages SET body = '', done_at = ? WHERE job = ?").run(Date.now(), job.id);
        db.prepare("DELETE FROM jobs WHERE id = ? AND owner = ?").run(job.id, owner);
      });
    },
    /** Drop old ids, and read every page once so hidden damage shows at boot. */
    check() {
      transact((db) => {
        const said = db.prepare("PRAGMA quick_check(1)").get();
        if (said?.quick_check !== "ok") {
          throw Object.assign(new Error(String(said?.quick_check)), { errcode: SQLITE_CORRUPT });
        }
        db.prepare("DELETE FROM messages WHERE done_at > 0 AND done_at < ?").run(Date.now() - KEEP_DONE_MS);
      });
    },
    /**
     * Take over the jobs of processes that are gone.
     * @param {string[]} sources
     */
    claim(sources) {
      const mine = (row) => sources.includes(String(row.source));
      const others = transact((db) =>
        db.prepare("SELECT id, owner, source FROM jobs WHERE owner <> ?").all(owner)
      ).filter(mine);
      const gone = new Set([...new Set(others.map((row) => String(row.owner)))].filter((o) => !isAlive(o)));
      if (!gone.size) return [];
      return transact((db) => {
        /** @type {object[]} */
        const jobs = [];
        for (const row of others) {
          if (!gone.has(String(row.owner))) continue;
          // The old owner is in the WHERE, so only one process gets the job.
          const got = db
            .prepare("UPDATE jobs SET owner = ? WHERE id = ? AND owner = ?")
            .run(owner, row.id, row.owner);
          if (!got.changes) continue;
          const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(row.id);
          const messages = [];
          for (const saved of db
            .prepare("SELECT key, body FROM messages WHERE job = ? AND done_at = 0 ORDER BY rowid")
            .all(row.id)) {
            try {
              messages.push({ source: String(job.source), key: String(saved.key), ...JSON.parse(String(saved.body)) });
            } catch (err) {
              console.error("[calendar-on-demand] a saved message was unreadable", saved.key, err);
            }
          }
          jobs.push({
            id: String(job.id),
            key: String(job.thread),
            source: String(job.source),
            state: String(job.state),
            messages,
            arrivedAt: new Date(Number(job.arrived_at)),
            limitTries: Number(job.limit_tries),
            nextAt: Number(job.next_at),
            giveUpAt: Number(job.give_up_at),
            t3Thread: String(job.t3_thread),
            cutOffs: Number(job.cut_offs),
          });
        }
        return jobs.sort((a, b) => a.arrivedAt - b.arrivedAt);
      });
    },
  };
}
