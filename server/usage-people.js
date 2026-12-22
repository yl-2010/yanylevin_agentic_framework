/**
 * Whose use of the Claude plan each call was, and which job it was, for /usage.
 *
 * Claude Code's logs say which session a call is in, not who asked for it. Three
 * more kinds of row, kept with the usage rows, answer that:
 *   thread  the T3 thread a session belongs to, and the thread that started it
 *   turn    who a thread was working for, and which job it ran, from a moment on
 *   start   the session whose shell started this one, as claude -p does
 * One chat can serve several people, so a call goes to the turn it was made in.
 * Use that none of these put a name to counts as the owner's. To see it and why,
 * run: node server/usage-defaulted.js
 */

import { appendFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CODING } from "./usage-jobs.js";
import { personFromEmail, USAGE_LIVE_DIR } from "./usage-log.js";

/** Someone who signed in or wrote in, but has no name of their own here. */
const OTHER = "Other";
/** The agents for other people run only here. Any other Mac is its owner's. */
const AGENT_MACHINE = "studio";
/** Apps someone has to sit at the Mac to use. A script can be anyone's. */
const OWN_APPS = new Set(["cli", "claude-vscode", "claude-desktop"]);
/** T3 Code opens a prompt with where it came from. Nobody can write above that line. */
const SENT_BY = /^\[T3 Code: the agent in T3 thread "([^"]+)" sent/;
/** T3 Code does not say who scheduled a task. subagent-limits.js adds the second line. */
const SCHEDULED_BY = /^\[T3 Code: scheduled task [^\]]*\]\s*\[For T3 thread "([^"]+)" at ([^\]\s]+)\]/;

export const claudeUsageDir = () => process.env.CLAUDE_USAGE_DIR || join(USAGE_LIVE_DIR, "claude");
const owner = () => personFromEmail("");

/**
 * Say who a thread is about to work for. Call it before the prompt goes out, so
 * a turn that is still running, or dies, already has its person and its job.
 * @param {{ thread: string, person?: string, job?: string, at?: number }} turn job is a kind from usage-log.js
 */
export async function noteTurn({ thread, person, job, at = Date.now() }) {
  const name = String(person || "").trim().slice(0, 80);
  if (!thread) return;
  if (!name) {
    console.warn(`[usage] a turn has no person, so it counts as the owner's: ${thread}`);
    return;
  }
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

/** Put `item` in a list kept oldest first. A later one at the same time wins. */
function insert(map, key, item) {
  const list = map.get(key) || [];
  let i = list.length;
  while (i && list[i - 1].at > item.at) i -= 1;
  if (list[i - 1]?.at === item.at) list[i - 1] = item;
  else list.splice(i, 0, item);
  map.set(key, list);
}

/** Holds the thread, turn and start rows, and names the person behind a call. */
export function createPeople() {
  /** @type {Map<string, object>} by session */
  const sessions = new Map();
  /** @type {Map<string, object>} by thread */
  const threads = new Map();
  /** @type {Map<string, { at: number, person: string }[]>} by thread, oldest first */
  const turns = new Map();
  /** Which job a thread ran. @type {Map<string, { at: number, job: string }[]>} by thread, oldest first */
  const jobs = new Map();
  /** Which thread sent a session its prompts, "" for one that says nothing. @type {Map<string, { at: number, thread: string, when: number }[]>} */
  const senders = new Map();
  /** @type {Map<string, string>} by session, the session that started it */
  const starts = new Map();

  function addThread(row) {
    sessions.set(row.id, row);
    threads.set(row.thread, row);
  }

  function addTurn(thread, at, person) {
    const time = Date.parse(at || "");
    if (thread && person && Number.isFinite(time)) insert(turns, thread, { at: time, person });
  }

  /** `job` is a kind from usage-log.js. */
  function addJob(thread, at, job) {
    const time = Date.parse(at || "");
    if (thread && job && Number.isFinite(time)) insert(jobs, thread, { at: time, job });
  }

  function addPrompt(row) {
    const time = Date.parse(row.at || "");
    if (!Number.isFinite(time)) return;
    const text = String(row.text || "");
    const found = text.match(SENT_BY) || text.match(SCHEDULED_BY);
    if (found || senders.has(row.session)) {
      insert(senders, row.session, { at: time, thread: found?.[1] || "", when: Date.parse(found?.[2] || "") || time });
    }
  }

  const latest = (map, key, time) => map.get(key)?.findLast((item) => item.at <= time);

  /** The two things to ask of a thread, each with what a thread on the owner's own T3 home answers. */
  const PERSON = { notes: turns, key: "person", own: owner };
  const JOB = { notes: jobs, key: "job", own: () => CODING };

  /** `seen` stops two threads that point at each other. */
  function ofThread(what, id, time, seen, row = threads.get(id)) {
    if (!id || seen.has(id)) return "";
    seen.add(id);
    if (row?.home === "own") return what.own();
    const note = latest(what.notes, id, time);
    if (note) return note[what.key];
    if (!row) return "";
    // A thread another one started is for whoever that one was working for then, and part of its job.
    const started = Date.parse(row.at) || time;
    const above = ofThread(what, row.parent, started, seen) || ofThread(what, row.root, started, seen);
    if (above) return above;
    const sent = latest(senders, row.id, time);
    const from = sent ? ofThread(what, sent.thread, sent.when, seen) : "";
    // A chat stays on one channel, so a turn from before jobs were noted was the job its next turn says.
    // Not so for the person, because one chat can serve several.
    return from || (what === JOB && what.notes.get(id)?.[0]?.job) || "";
  }

  function ofSession(what, id, time, seen = new Set()) {
    const row = sessions.get(id);
    if (row) return ofThread(what, row.thread, time, seen, row);
    if (!starts.has(id) || seen.has(id)) return "";
    seen.add(id);
    return ofSession(what, starts.get(id), time, seen);
  }

  /** A session with no T3 thread that only the owner can have run. */
  const byHand = (row) => (row.machine && row.machine !== AGENT_MACHINE) || OWN_APPS.has(row.app);

  /** The kind of job behind a call, or "" when nothing on file says. Same arguments as `whose`. */
  function jobOf(row, time) {
    return ofSession(JOB, row.session, time) || (!sessions.has(row.session) && byHand(row) ? CODING : "");
  }

  /**
   * Whose call it was. `why` is set when nothing on file says, and the call
   * counts as the owner's.
   * @param {{ session: string, machine?: string, app?: string }} row
   * @param {number} time when the prompt behind the call was sent
   * @returns {{ person: string, why: string }}
   */
  function whose(row, time) {
    const person = ofSession(PERSON, row.session, time);
    if (person) return { person, why: "" };
    if (sessions.has(row.session)) return { person: owner(), why: "no turn is noted for its T3 thread or for what started it" };
    return { person: owner(), why: byHand(row) ? "" : "it has no T3 thread, and no session on file started it" };
  }

  return {
    addThread,
    addTurn,
    addJob,
    addPrompt,
    addStart: (row) => void starts.set(row.id, row.by),
    whose,
    jobOf,
    owner,
    /** The thread of a session on the agents' own T3 home, or "". */
    agentThread: (session) => (sessions.get(session)?.home === "agents" ? sessions.get(session).thread : ""),
    threadOf: (session) => sessions.get(session)?.thread || "",
    hasThread: (row) => JSON.stringify({ ...sessions.get(row.id), machine: undefined }) === JSON.stringify({ ...row, machine: undefined }),
    hasTurn: (row) => !!turns.get(row.thread)?.some((turn) => turn.at === Date.parse(row.at) && turn.person === row.person),
    hasStart: (row) => starts.get(row.id) === row.by,
  };
}

/**
 * The order the page lists and colors people in, the same for every range: the
 * owner, then by first use, with the one that is not one person last.
 * @param {Map<string, number>} firstUse
 */
export function peopleInOrder(firstUse) {
  const rank = (name) => (name === owner() ? 0 : name === OTHER ? 2 : 1);
  return [...firstUse.keys()].sort((a, b) => rank(a) - rank(b) || firstUse.get(a) - firstUse.get(b) || a.localeCompare(b));
}
