/**
 * Whose use of the Claude plan each call was, for /usage.
 *
 * Claude Code's logs say which session a call is in, not who asked for it. Two
 * more kinds of row, kept with the usage rows, answer that:
 *   thread  the T3 thread a session belongs to, and the thread that started it
 *   turn    who a thread was working for, and which job it ran, from a moment on
 * One chat can serve several people, so a call goes to the turn it was made in.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { personFromEmail, USAGE_LIVE_DIR } from "./usage-log.js";

/** Use nothing on file can put a name to. It is never guessed. */
export const UNATTRIBUTED = "Unattributed";
/** Someone who signed in or wrote in, but has no name of their own here. */
const OTHER = "Other";
/** The agents for other people run only here. Any other Mac is its owner's. */
const AGENT_MACHINE = "studio";
/** Apps someone has to sit at the Mac to use. A script can be anyone's. */
const OWN_APPS = new Set(["cli", "claude-vscode", "claude-desktop"]);
const MAX_DEPTH = 12;

export const claudeUsageDir = () => process.env.CLAUDE_USAGE_DIR || join(USAGE_LIVE_DIR, "claude");
const owner = () => personFromEmail("");

/**
 * Say who a thread is about to work for. Call it before the prompt goes out, so
 * a turn that is still running, or dies, already has its person and its job.
 * @param {{ thread: string, person?: string, job?: string, at?: number }} turn job is a kind from usage-log.js
 */
export async function noteTurn({ thread, person, job, at = Date.now() }) {
  const name = String(person || "").trim().slice(0, 80);
  if (!thread || !name) return;
  const time = new Date(at).toISOString();
  const row = { t: "turn", id: `${thread}|${time}`, at: time, thread, person: name, ...(job ? { job: String(job).slice(0, 80) } : {}) };
  const dir = join(claudeUsageDir(), "rows");
  try {
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify(row)}\n`, "utf8");
  } catch (err) {
    console.error("[usage] turn note", err);
  }
}

/** The T3 homes on a Mac. "agents" works for many people, "own" for the Mac's owner. */
const HOMES = [
  { home: "agents", dir: process.env.T3_AGENT_HOME || join(homedir(), ".t3-agent") },
  { home: "own", dir: join(homedir(), ".t3") },
];

/**
 * The T3 thread behind every Claude session on this Mac. Read only.
 * @param {{ home: string, dir: string }[]} [homes]
 */
export function readT3Threads(homes = HOMES) {
  /** @type {object[]} */
  const rows = [];
  for (const { home, dir } of homes) {
    const file = join(dir, "userdata", "statev2.sqlite");
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const found = db
        .prepare(
          `SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS id, p.thread_id AS thread, t.created_at AS at,
                  json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
                  json_extract(t.payload_json, '$.lineage.rootThreadId') AS root
           FROM orchestration_v2_projection_provider_threads p
           LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
           WHERE p.provider_instance_id = 'claudeAgent'`
        )
        .all();
      for (const row of found) {
        if (!row.id || !row.thread) continue;
        rows.push({
          t: "thread", id: row.id, home, thread: row.thread, at: row.at || "",
          ...(row.parent ? { parent: row.parent, root: row.root || row.parent } : {}),
        });
      }
    } finally {
      db.close();
    }
  }
  return rows;
}

/** Holds the thread and turn rows, and names the person behind a call. */
export function createPeople() {
  /** @type {Map<string, object>} by session */
  const sessions = new Map();
  /** @type {Map<string, object>} by thread */
  const threads = new Map();
  /** @type {Map<string, { at: number, person: string }[]>} by thread, oldest first */
  const turns = new Map();

  function addThread(row) {
    sessions.set(row.id, row);
    threads.set(row.thread, row);
  }

  function addTurn(thread, at, person) {
    const time = Date.parse(at || "");
    if (!thread || !person || !Number.isFinite(time)) return;
    const list = turns.get(thread) || [];
    let i = list.length;
    while (i && list[i - 1].at > time) i -= 1;
    if (list[i - 1]?.at === time) list[i - 1].person = person;
    else list.splice(i, 0, { at: time, person });
    turns.set(thread, list);
  }

  const turnAt = (thread, time) => turns.get(thread)?.findLast((turn) => turn.at <= time)?.person || "";

  /**
   * @param {{ session: string, machine?: string, app?: string }} row
   * @param {number} time when the prompt behind the call was sent
   */
  function personOf(row, time) {
    let at = sessions.get(row.session);
    if (!at) return (row.machine && row.machine !== AGENT_MACHINE) || OWN_APPS.has(row.app) ? owner() : UNATTRIBUTED;
    if (at.home === "own") return owner();
    // A thread another one started is for whoever that one was working for then.
    let when = time;
    for (let depth = 0; at && depth < MAX_DEPTH; depth++) {
      const person = turnAt(at.thread, when);
      if (person) return person;
      if (!at.parent) break;
      when = Date.parse(at.at) || when;
      at = threads.get(at.parent) || { thread: at.parent, at: at.at, parent: at.root === at.parent ? "" : at.root };
    }
    return UNATTRIBUTED;
  }

  return {
    addThread,
    addTurn,
    personOf,
    owner,
    hasThread: (row) => JSON.stringify({ ...sessions.get(row.id), machine: undefined }) === JSON.stringify({ ...row, machine: undefined }),
    hasTurn: (row) => !!turns.get(row.thread)?.some((turn) => turn.at === Date.parse(row.at) && turn.person === row.person),
  };
}

/**
 * The order the page lists and colors people in, the same for every range: the
 * owner, then by first use, with the two that are not one person last.
 * @param {Map<string, number>} firstUse
 */
export function peopleInOrder(firstUse) {
  const rank = (name) => (name === owner() ? 0 : name === OTHER ? 2 : name === UNATTRIBUTED ? 3 : 1);
  return [...firstUse.keys()].sort((a, b) => rank(a) - rank(b) || firstUse.get(a) - firstUse.get(b) || a.localeCompare(b));
}
