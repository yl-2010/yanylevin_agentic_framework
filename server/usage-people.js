/**
 * Whose use of the Claude plan each call was, and which job it was, for /usage.
 *
 * A thread's use belongs to whoever sent its first message, for as long as the
 * thread lasts and whoever writes in it later. So does everything the thread
 * starts, at any depth. A router's own use is the owner's, and the thread it
 * starts belongs to whoever sent the mention.
 *
 * Claude Code's logs only say which session a call is in. Five more kinds of
 * row, kept with the usage rows, lead from there to a person:
 *   thread  the T3 thread a session belongs to, and the thread that started it
 *   turn    whose a thread is, and which job it ran from a moment on. A job that
 *           runs without T3 has its session there
 *   first   whose a thread is, found later in the saved chats. It beats a turn,
 *           because until December 22, 2026 a turn had the sender of that turn
 *   start   the session whose shell started this one, as claude -p does
 *   from    the session that started a T3 thread or a T3 scheduled task
 * Use that none of these put a name to counts as the owner's. To see it and why,
 * run: node server/usage-defaulted.js
 */

import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizePhone, YAN_EMAILS, YAN_PHONES } from "./brain-placement-lint.js";
import { CODING } from "./usage-jobs.js";
import { personFromEmail, personFromGuest, USAGE_LIVE_DIR, VISITORS } from "./usage-log.js";

/** The agents for other people run only here. Any other Mac is its owner's. */
const AGENT_MACHINE = "studio";
/** Apps someone has to sit at the Mac to use. A script can be anyone's. */
const OWN_APPS = new Set(["cli", "claude-vscode", "claude-desktop"]);
/** T3 Code opens a prompt with where it came from. Nobody can write above that line. */
const SENT_BY = /^\[T3 Code: the agent in T3 thread "([^"]+)" sent/;
/** T3 Code does not say who scheduled a task. A "from" row does, or the line subagent-limits.js adds. */
const TASK = /^\[T3 Code: scheduled task "([^"]+)"/;
const SCHEDULED_BY = /^\[T3 Code: scheduled task [^\]]*\]\s*\[For T3 thread "([^"]+)" at ([^\]\s]+)\]/;

export const claudeUsageDir = () => process.env.CLAUDE_USAGE_DIR || join(USAGE_LIVE_DIR, "claude");
const owner = () => personFromEmail("");

/**
 * The name to count under. Until December 24, 2026 a text the owner sent to
 * himself was noted as a guest's, with his own number behind the name, see
 * personFromGuest. Only for counting: who may do what never asks this.
 */
function countedName(person) {
  const handle = person.startsWith(`${owner()} (`) ? person.slice(owner().length + 2, -1) : "";
  return YAN_PHONES.has(normalizePhone(handle)) || YAN_EMAILS.has(handle.toLowerCase()) ? owner() : person;
}

/**
 * Say whose a thread is and which job it is about to do. Call it before the
 * prompt goes out, so a turn that is still running, or dies, already has both.
 * @param {{ thread: string, person?: string, job?: string, at?: number, asker?: object|null, chat?: { id?: string, email?: string, workspace?: string } }} turn person is whoever sent the thread's first message. job is a kind from usage-log.js
 *   asker: who directed this turn, see askerOfThread. chat: the saved chat it is in or works for, with its account and workspace
 */
export async function noteTurn({ thread, person, job, asker, chat, at = Date.now() }) {
  const name = String(person || "").trim().slice(0, 80);
  if (!thread) return;
  if (!name) {
    console.warn(`[usage] a turn has no person, so it counts as the owner's: ${thread}`);
    return;
  }
  const time = new Date(at).toISOString();
  const row = { t: "turn", id: `${thread}|${time}`, at: time, thread, person: name, ...(job ? { job: String(job).slice(0, 80) } : {}), ...(asker ? { asker } : {}), ...(chat ? { chat } : {}) };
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

/**
 * Whose a saved chat is. One from before December 22, 2026 does not say, so it
 * is the sender of its first message.
 * @param {{ role?: string, person?: string, email?: string, workspace?: string, starter?: string, channelOrigin?: { kind?: string }|null, messages?: { role: string, content: string }[] }} chat
 */
export function personOfChat(chat) {
  if (chat.role === "router") return owner();
  if (chat.person) return chat.person;
  const first = chat.messages?.find((message) => message.role === "user")?.content;
  const name = String(first || "").match(BUBBLE)?.[1];
  // The owner's own mention can open the same way.
  if (name) return name === owner() ? name : personFromGuest({ displayName: name });
  // A mention with no name on it is the owner's own. `starter` can be a guest there, because it was the router's.
  if (chat.role === "thread" && chat.channelOrigin?.kind) return owner();
  return (chat.workspace === "jype" && chat.starter) || personFromEmail(chat.email);
}

/** A thread at work has a note from the last few days. */
const NOTE_FILES = 7;

/** The notes about turns of the last few days, oldest file first. @returns {Promise<any[]>} */
async function turnRows() {
  const dir = join(claudeUsageDir(), "rows");
  const names = await readdir(dir).catch(() => []);
  const rows = [];
  for (const name of names.filter((file) => file.endsWith(".jsonl")).sort().slice(-NOTE_FILES)) {
    for (const line of (await readFile(join(dir, name), "utf8")).split("\n")) {
      if (!line.startsWith('{"t":"turn"') && !line.startsWith('{"t":"first"')) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        // torn line
      }
    }
  }
  return rows;
}

/**
 * Whose a T3 thread is, or "" when nothing on file says. For what an agent
 * starts from a shell, where only the thread's id is known.
 * @param {string} thread
 * @param {{ home: string, dir: string }[]} [homes]
 */
export async function personOfThread(thread, homes) {
  if (!thread) return "";
  const people = createPeople();
  for (const row of await turnRows()) {
    if (row.t === "first") people.addFirst(row);
    else people.addTurn(row.thread, row.at, row.person);
  }
  for (const row of readT3Threads(homes)) people.addThread(row);
  return people.personOf(thread);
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

/**
 * Who directed the turn that a shell or a delegate comes from. For a thread of
 * the worker, that is its newest turn. For a delegate, it is the turn of the
 * nearest thread above it that was at work when the delegate was made, and
 * whoever directed that thread since is in `later`.
 * @param {string} thread
 * @param {{ home: string, dir: string }[]} [homes]
 * @returns {Promise<{ asker: object, later: object[], chat: { email: string, workspace: string } }|null>} null when nothing on file says
 */
export async function askerOfThread(thread, homes = HOMES) {
  if (!thread) return null;
  /** @type {Map<string, { at: number, asker: object, chat: { email: string, workspace: string } }[]>} */
  const notes = new Map();
  for (const row of await turnRows()) if (row.asker) insert(notes, row.thread, { at: Date.parse(row.at), asker: row.asker, chat: row.chat });
  const made = new Map(readT3Threads(homes.filter((row) => row.home === "agents")).map((row) => [row.thread, row]));
  const seen = new Set();
  for (let [id, at] = [thread, Infinity]; id && !seen.has(id); [id, at] = [made.get(id)?.parent, Date.parse(made.get(id)?.at || "") || Infinity]) {
    seen.add(id);
    const note = latest(notes, id, at);
    if (note) return { ...note, later: notes.get(id).filter((one) => one.at > at).map((one) => one.asker) };
  }
  return null;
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

const latest = (map, key, time) => map.get(key)?.findLast((item) => item.at <= time);

/** Holds every kind of row but the usage, and names the person and the job behind a call. */
export function createPeople() {
  /** @type {Map<string, object>} by session */
  const sessions = new Map();
  /** @type {Map<string, object>} by thread */
  const threads = new Map();
  /** Every session a thread had, oldest on file first. @type {Map<string, Set<string>>} */
  const sessionsByThread = new Map();
  /** The oldest turn of each thread. @type {Map<string, { at: number, person: string }>} */
  const turns = new Map();
  /** @type {Map<string, string>} by thread, whose it is */
  const firsts = new Map();
  /** Which job a thread ran. @type {Map<string, { at: number, job: string }[]>} by thread, oldest first */
  const jobs = new Map();
  /** Which thread or scheduled task sent a session each prompt, "" when it does not say. @type {Map<string, { at: number, thread: string, task: string, when: number }[]>} */
  const senders = new Map();
  /** @type {Map<string, string>} by session, the session that started it */
  const starts = new Map();
  /** @type {Map<string, { at: number, id: string, session: string }[]>} by the thread or task that was started, oldest first */
  const links = new Map();
  /** @type {Set<string>} */
  const turnIds = new Set();

  function addThread(row) {
    sessions.set(row.id, row);
    threads.set(row.thread, row);
    sessionsByThread.set(row.thread, (sessionsByThread.get(row.thread) || new Set()).add(row.id));
  }

  function addTurn(thread, at, person) {
    const time = Date.parse(at || "");
    if (thread && person && !(turns.get(thread)?.at <= time) && Number.isFinite(time)) turns.set(thread, { at: time, person });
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
    insert(senders, row.session, { at: time, thread: found?.[1] || "", task: text.match(TASK)?.[1] || "", when: Date.parse(found?.[2] || "") || time });
  }

  const hasLink = (row) => !!links.get(row.started)?.some((link) => link.id === row.id);

  function addLink(row) {
    const time = Date.parse(row.at || "");
    if (Number.isFinite(time) && !hasLink(row)) insert(links, row.started, { at: time, id: row.id, session: row.session });
  }

  /** Whose a thread is: its first sender, or whoever has what started it. `seen` stops threads that point at each other. */
  function personOf(id, seen = new Set()) {
    if (!id || seen.has(id)) return "";
    seen.add(id);
    const row = threads.get(id);
    if (row?.home === "own") return owner();
    const said = firsts.get(id) || turns.get(id)?.person;
    if (said || !row) return said || "";
    // A later link is a message to a thread that was already there.
    const made = latest(links, id, Date.parse(row.at) || Infinity);
    const first = senders.get(row.id)?.[0];
    const task = first?.task && latest(links, first.task, first.at);
    return personOfSession(made?.session, seen) || personOf(row.parent, seen) || personOf(row.root, seen) || personOfSession(task?.session, seen) || personOf(first?.thread, seen);
  }

  function personOfSession(id, seen = new Set()) {
    const row = sessions.get(id);
    if (row) return personOf(row.thread, seen);
    if (!id || seen.has(id)) return "";
    const said = turns.get(id)?.person;
    if (said) return said;
    seen.add(id);
    return personOfSession(starts.get(id), seen);
  }

  /** The T3 home a session ran in, or the one of the session whose shell started it. */
  function homeOf(id, seen = new Set()) {
    const row = sessions.get(id);
    if (row || !id || seen.has(id)) return row?.home || "";
    seen.add(id);
    return homeOf(starts.get(id), seen);
  }

  /** Whether this was asked before. The same thread at another time is a new question. */
  function asked(seen, id, time) {
    const step = `${id}|${time}`;
    return seen.has(step) || !seen.add(step);
  }

  /** What started a thread or a scheduled task, as its own call says. */
  function jobOfLink(id, time, seen) {
    const link = latest(links, id, time);
    return link ? jobOfSession(link.session, link.at, seen) : "";
  }

  /** The job a thread was at work on then. One chat can have several, such as a scheduled run and then a chat. */
  function jobOfThread(id, time, seen, row = threads.get(id)) {
    if (!id || asked(seen, id, time)) return "";
    if (row?.home === "own") return CODING;
    const note = latest(jobs, id, time);
    if (note) return note.job;
    if (!row) return "";
    // A thread another one started is part of that one's job.
    const started = Date.parse(row.at) || time;
    const above = jobOfLink(id, time, seen) || jobOfThread(row.parent, started, seen) || jobOfThread(row.root, started, seen);
    if (above) return above;
    const sent = latest(senders, row.id, time);
    const from = (sent?.task && jobOfLink(sent.task, sent.at, seen)) || (sent?.thread && (jobOfLink(id, sent.at, seen) || jobOfThread(sent.thread, sent.when, seen)));
    // A chat stays on one channel, so a turn from before jobs were noted was the job its next turn says.
    return from || jobs.get(id)?.[0]?.job || "";
  }

  function jobOfSession(id, time, seen = new Set()) {
    const row = sessions.get(id);
    if (row) return jobOfThread(row.thread, time, seen, row);
    // A job that runs Claude Code without T3 is noted under its session.
    const note = latest(jobs, id, time);
    if (note) return note.job;
    const by = starts.get(id);
    return !by || asked(seen, id, time) ? "" : jobOfSession(by, time, seen);
  }

  /** A session with no T3 thread that only the owner can have run. */
  const byHand = (row) => (row.machine && row.machine !== AGENT_MACHINE) || OWN_APPS.has(row.app);

  /**
   * The kind of job behind a call, or "" when nothing on file says.
   * @param {{ session: string, machine?: string, app?: string }} row
   * @param {number} time when the prompt behind the call was sent
   */
  function jobOf(row, time) {
    return jobOfSession(row.session, time) || (!sessions.has(row.session) && byHand(row) ? CODING : "");
  }

  /**
   * Whose call it was. `why` is set when nothing on file says, and the call
   * counts as the owner's.
   * @param {{ session: string, machine?: string, app?: string }} row
   * @returns {{ person: string, why: string }}
   */
  function whose(row) {
    const person = personOfSession(row.session);
    if (person) return { person: countedName(person), why: "" };
    if (sessions.has(row.session)) return { person: owner(), why: "nothing says who wrote first in its T3 thread or in what started it" };
    return { person: owner(), why: byHand(row) ? "" : "it has no T3 thread, and no session on file started it" };
  }

  return {
    addThread,
    addTurn,
    addJob,
    addPrompt,
    addLink,
    addFirst: (row) => void firsts.set(row.thread, row.person),
    addStart: (row) => void starts.set(row.id, row.by),
    /** A row in the store. The same turn twice is kept once. */
    addTurnRow(row) {
      turnIds.add(row.id);
      addTurn(row.thread, row.at, row.person);
      addJob(row.thread, row.at, row.job);
    },
    personOf: (thread) => personOf(thread),
    whose,
    jobOf,
    owner,
    // For usage-attribution.js.
    parentOf: (session) => sessions.get(session)?.parent || "",
    startedAt: (session) => sessions.get(session)?.at || "",
    sessionsOf: (thread) => [...(sessionsByThread.get(thread) || [])],
    startOf: (session) => starts.get(session) || "",
    /** The calls that started or prompted a thread, oldest first. */
    linksTo: (thread) => (links.get(thread) || []).map((link) => ({ session: link.session, at: link.at, call: link.id.slice(thread.length + 1) })),
    /** Whether the server noted this session's thread as one of its own. */
    isNoted: (session) => turns.has(sessions.get(session)?.thread) || firsts.has(sessions.get(session)?.thread),
    /** Whether a session has no T3 thread and nobody sat at the Mac to run it. */
    isScript: (row) => !sessions.has(row.session) && !byHand(row),
    /**
     * The name a sender counts under. `guest`: only the first name is the owner's.
     * The note of whose the thread is can tell more about them. "" when it does not.
     */
    named(sender, guest, session) {
      if (!guest || sender !== owner()) return countedName(sender);
      const noted = personOfSession(session);
      return noted.startsWith(`${owner()} (`) ? countedName(noted) : "";
    },
    homeOf: (session) => homeOf(session),
    /** The thread of a session on the agents' own T3 home, or "". */
    agentThread: (session) => (sessions.get(session)?.home === "agents" ? sessions.get(session).thread : ""),
    threadOf: (session) => sessions.get(session)?.thread || "",
    hasThread: (row) => JSON.stringify({ ...sessions.get(row.id), machine: undefined }) === JSON.stringify({ ...row, machine: undefined }),
    hasTurn: (row) => turnIds.has(row.id),
    hasFirst: (row) => firsts.get(row.thread) === row.person,
    hasStart: (row) => starts.get(row.id) === row.by,
    hasLink,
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
