/**
 * Whose use of the Claude plan each call was, and which job it was, for /usage.
 *
 * Claude Code's logs say which session a call is in, not who asked for it. Five
 * more kinds of row, kept with the usage rows, answer that:
 *   thread  the T3 thread a session belongs to, and the thread that started it
 *   turn    who a thread was working for, and which job it ran, from a moment on
 *   start   the session whose shell started this one, as claude -p does
 *   from    the prompt that started a T3 thread or a T3 scheduled task
 *   cause   a prompt that only reports on work, and the prompt that work is for
 * One chat can serve several people, so a call goes to the turn it was made in.
 * Work that a turn started, such as a subagent, stays with that turn however
 * long it runs and whoever writes next.
 * Use that none of these put a name to counts as the owner's. To see it and why,
 * run: node server/usage-defaulted.js
 */

import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CODING } from "./usage-jobs.js";
import { personFromEmail, USAGE_LIVE_DIR, VISITORS } from "./usage-log.js";

/** The agents for other people run only here. Any other Mac is its owner's. */
const AGENT_MACHINE = "studio";
/** Apps someone has to sit at the Mac to use. A script can be anyone's. */
const OWN_APPS = new Set(["cli", "claude-vscode", "claude-desktop"]);
/** T3 Code opens a prompt with where it came from. Nobody can write above that line. */
const SENT_BY = /^\[T3 Code: the agent in T3 thread "([^"]+)" sent/;
/** T3 Code does not say who scheduled a task. A "from" row does, or the line subagent-limits.js adds. */
const TASK = /^\[T3 Code: scheduled task "([^"]+)"/;
const SCHEDULED_BY = /^\[T3 Code: scheduled task [^\]]*\]\s*\[For T3 thread "([^"]+)" at ([^\]\s]+)\]/;
/** What a delegated task's report to the thread that started it opens with. */
const REPORT = /^Delegated task \S+ \(.*\) in child thread (\S+) \[/;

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

/** How a turn from a chat app opens, see formatGuestUserBubble in guest-agent.js. */
const BUBBLE = /^From ([^\n]{1,80}?) on [A-Za-z]+:\n/;

/** Who a chat app message says wrote it, or "" when it names nobody. @param {unknown} text */
export function senderInBubble(text) {
  const name = String(text || "").match(BUBBLE)?.[1] || "";
  return name === "someone" ? "" : name;
}

/** A thread at work has a note from the last few days. */
const NOTE_FILES = 7;

/**
 * Who a T3 thread is working for now, or "" when nothing on file says. For
 * when the chat that knew is gone, as after a restart, or cannot be asked.
 * @param {string} thread
 * @param {{ home: string, dir: string }[]} [homes]
 */
export async function personOfThread(thread, homes) {
  if (!thread) return "";
  const people = createPeople();
  const dir = join(claudeUsageDir(), "rows");
  const names = await readdir(dir).catch(() => []);
  for (const name of names.filter((file) => file.endsWith(".jsonl")).sort().slice(-NOTE_FILES)) {
    for (const line of (await readFile(join(dir, name), "utf8")).split("\n")) {
      if (!line.startsWith('{"t":"turn"')) continue;
      try {
        const row = JSON.parse(line);
        people.addTurn(row.thread, row.at, row.person);
      } catch {
        // torn line
      }
    }
  }
  for (const row of readT3Threads(homes)) people.addThread(row);
  return people.personOf(thread, Date.now());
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

/**
 * Holds every kind of row but the usage, and names the person behind a call.
 * @param {(prompt: string) => number|undefined} sentAt when a prompt was sent
 */
export function createPeople(sentAt = () => undefined) {
  /** @type {Map<string, object>} by session */
  const sessions = new Map();
  /** @type {Map<string, object>} by thread */
  const threads = new Map();
  /** @type {Map<string, { at: number, person: string }[]>} by thread, oldest first */
  const turns = new Map();
  /** Which job a thread ran. @type {Map<string, { at: number, job: string }[]>} by thread, oldest first */
  const jobs = new Map();
  /** Which thread or scheduled task sent a session its prompts, "" for one that says nothing. @type {Map<string, { at: number, thread: string, task: string, when: number }[]>} */
  const senders = new Map();
  /** @type {Map<string, { by: string, prompt?: string }>} by session, the session that started it */
  const starts = new Map();
  /** @type {Map<string, { at: number, id: string, session: string, prompt: string }[]>} by the thread or task that was started, oldest first */
  const links = new Map();
  /** @type {Map<string, string>} by prompt, the one it goes back to */
  const causes = new Map();
  /** Prompts that report on a child thread. @type {Map<string, { session: string, child: string, at: number }>} */
  const reports = new Map();
  /** Turns the agents' log has under the owner, though the prompt names who sent it. @type {{ thread: string, job: string, at: number, end: number, person: string }[]} */
  const fixes = [];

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

  /**
   * A finished turn from the agents' log. Runs that did not say who sent them
   * were logged under the owner, and the prompt itself can still name someone.
   * @param {{ thread: string, job: string, at: string, end: string, person: string, sender: string }} turn sender is "" when the prompt names nobody
   */
  function addLogged({ thread, job, at, end, person, sender }) {
    addTurn(thread, at, person);
    addJob(thread, at, job);
    if (person === owner() && (thread ? sender : job)) {
      fixes.push({ thread, job, at: Date.parse(at), end: Date.parse(end), person: sender || person });
    }
  }

  function addPrompt(row) {
    const time = Date.parse(row.at || "");
    if (!Number.isFinite(time)) return;
    const text = String(row.text || "");
    const child = text.match(REPORT)?.[1];
    if (child) reports.set(row.id, { session: row.session, child, at: time });
    const found = text.match(SENT_BY) || text.match(SCHEDULED_BY);
    const task = text.match(TASK)?.[1] || "";
    if (found || task || senders.has(row.session)) {
      insert(senders, row.session, { at: time, thread: found?.[1] || "", task, when: Date.parse(found?.[2] || "") || time });
    }
  }

  function addLink(row) {
    const time = Date.parse(row.at || "");
    if (!Number.isFinite(time) || hasLink(row)) return;
    insert(links, row.started, { at: time, id: row.id, session: row.session, prompt: row.prompt });
  }

  const hasLink = (row) => !!links.get(row.started)?.some((link) => link.id === row.id);

  /** The prompt that work under this one goes back to. A report on work is part of that work. */
  function origin(prompt) {
    const seen = new Set();
    let id = prompt;
    while (id && !seen.has(id)) {
      seen.add(id);
      const report = reports.get(id);
      const link = report && latest(links, report.child, report.at);
      const same = link && sessions.get(link.session)?.thread === sessions.get(report.session)?.thread;
      const next = causes.get(id) || (same ? link.prompt : "");
      if (!next) break;
      id = next;
    }
    return id;
  }

  /** When the prompt behind some work was sent. */
  const originTime = (prompt) => sentAt(origin(prompt)) ?? sentAt(prompt);

  const latest = (map, key, time) => map.get(key)?.findLast((item) => item.at <= time);

  /** The two things to ask of a thread, each with what a thread on the owner's own T3 home answers. */
  const PERSON = { notes: turns, key: "person", own: owner };
  const JOB = { notes: jobs, key: "job", own: () => CODING };

  /** The person a note names. The log can know better, see addLogged. */
  function noted(what, id, note) {
    if (what === JOB || note.person !== owner()) return note[what.key];
    const job = latest(jobs, id, note.at)?.job;
    const said = new Set();
    for (const fix of fixes) {
      if (fix.at <= note.at && note.at <= fix.end && (fix.thread ? fix.thread === id : fix.job === job)) said.add(fix.person);
    }
    return said.size === 1 ? [...said][0] : note.person;
  }

  /** What started a thread or a scheduled task, as its own call says. */
  function ofLink(what, id, time, seen) {
    const link = latest(links, id, time);
    return link ? ofSession(what, link.session, originTime(link.prompt) ?? link.at, seen) : "";
  }

  /** Whether this was asked before. It stops threads that point at each other. The same one at another time is a new question. */
  function asked(seen, id, time) {
    const step = `${id}|${time}`;
    return seen.has(step) || !seen.add(step);
  }

  function ofThread(what, id, time, seen, row = threads.get(id)) {
    if (!id || asked(seen, id, time)) return "";
    if (row?.home === "own") return what.own();
    const note = latest(what.notes, id, time);
    const sent = row && latest(senders, row.id, time);
    const bySender = () => (sent?.task && ofLink(what, sent.task, sent.at, seen)) || (sent?.thread && (ofLink(what, id, sent.at, seen) || ofThread(what, sent.thread, sent.when, seen))) || "";
    // Another agent or a scheduled task wrote here after the last person did, so this is not that person's.
    // The job stays, because a chat keeps to one channel.
    if (note) return (what === PERSON && sent && sent.at > note.at && bySender()) || noted(what, id, note);
    if (!row) return "";
    // A thread another one started is for whoever that one was working for then, and part of its job.
    const started = Date.parse(row.at) || time;
    const above = ofLink(what, id, time, seen) || ofThread(what, row.parent, started, seen) || ofThread(what, row.root, started, seen);
    if (above) return above;
    const from = bySender();
    // A chat stays on one channel, so a turn from before jobs were noted was the job its next turn says.
    // Not so for the person, because one chat can serve several.
    return from || (what === JOB && what.notes.get(id)?.[0]?.job) || "";
  }

  function ofSession(what, id, time, seen = new Set()) {
    const row = sessions.get(id);
    if (row) return ofThread(what, row.thread, time, seen, row);
    const start = starts.get(id);
    if (!start || asked(seen, id, time)) return "";
    return ofSession(what, start.by, originTime(start.prompt) ?? time, seen);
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
    addLink,
    addLogged,
    addCause: (row) => void causes.set(row.id, row.by),
    addStart: (row) => void starts.set(row.id, { by: row.by, prompt: row.prompt }),
    originTime,
    personOf: (thread, time) => ofThread(PERSON, thread, time, new Set()),
    whose,
    jobOf,
    owner,
    /** The thread of a session on the agents' own T3 home, or "". */
    agentThread: (session) => (sessions.get(session)?.home === "agents" ? sessions.get(session).thread : ""),
    threadOf: (session) => sessions.get(session)?.thread || "",
    hasThread: (row) => JSON.stringify({ ...sessions.get(row.id), machine: undefined }) === JSON.stringify({ ...row, machine: undefined }),
    hasTurn: (row) => !!turns.get(row.thread)?.some((turn) => turn.at === Date.parse(row.at) && turn.person === row.person),
    hasStart: (row) => starts.get(row.id)?.by === row.by && starts.get(row.id).prompt === row.prompt,
    hasLink,
    hasCause: (row) => causes.get(row.id) === row.by,
  };
}

/**
 * The order the page lists and colors people in, the same for every range: the
 * owner, then by first use, with the one that is not one person last.
 * @param {Map<string, number>} firstUse
 */
export function peopleInOrder(firstUse) {
  const rank = (name) => (name === owner() ? 0 : name === VISITORS ? 2 : 1);
  return [...firstUse.keys()].sort((a, b) => rank(a) - rank(b) || firstUse.get(a) - firstUse.get(b) || a.localeCompare(b));
}
