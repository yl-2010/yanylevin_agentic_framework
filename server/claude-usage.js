/**
 * Usage of the Claude plan, for /usage. claude-usage-collect.js posts what it
 * reads and this keeps it, because Claude Code deletes its logs after a month:
 *   rows/<day>.jsonl  one row per API message, prompt and chat title, whose
 *                     thread it was in, see usage-people.js, and who sent what
 *                     to which agent, see usage-attribution.js
 *   parts/<day>.jsonl who wrote each prompt and what, by the day it was sent, see
 *                     prompt-parts.js. Only read when a chat is opened
 *   limits.jsonl      the plan's limits, a line when a number moves
 *   status.json       the newest reading and when each Mac last checked in
 * The files are next to the other busy usage files, so the hourly copy to
 * OneDrive covers them. Only Claude plan rows are ever stored here.
 */

import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import usagePace from "../usage/pace.js";
import { claudeCost, claudeModelName } from "./claude-rates.js";
import { listChatHistoryFiles } from "./home-chat-history.js";
import { canonicalizeEmail } from "./identity.js";
import { createJsonlTail } from "./jsonl-tail.js";
import { beats, promptParts, withSenderName } from "./prompt-parts.js";
import { CODING, GENERIC_TITLES, JOB_LABELS, JOB_NOTES, jobLabel, kindFromFirstLine, OTHER_JOB, VAGUE_KINDS } from "./usage-jobs.js";
import { askOf, createAttribution } from "./usage-attribution.js";
import { personFromEmail, USAGE_LIVE_DIR } from "./usage-log.js";
import { claudeUsageDir, createPeople, peopleInOrder } from "./usage-people.js";
import { rangeFromWords, UnreadableRange } from "./usage-range.js";

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
const MAX_BACK = 400 * 24 * HOUR;
/** Resets land on ten-minute marks, so a slot never spans two windows. */
const SLOT = 10 * 60 * 1000;
/** A quiet limit still gets a line this often, so a flat stretch is not a gap. */
const LIMIT_BEAT = 30 * 60 * 1000;
const PROMPTS_MAX = 200;
/** How much of a prompt its own row has, see PROMPT_MAX in claude-logs.js. */
const ROW_TEXT = 2000;
const DAY = 24 * HOUR;
/** The day file of a time, or "" for anything that is not a time. */
const dayOf = (at) => (Number.isFinite(new Date(at).getTime()) ? new Date(at).toISOString().slice(0, 10) : "");

/**
 * Agents that no row names the job of, so their prompt does. `kind` is the
 * agent's line in usage-jobs.js, and its use goes to the Mac's owner. `text` is
 * part of the agent's prompt, and `model` keeps out a chat
 * that only quotes it.
 * @type {{ kind: string, model: RegExp, text: string }[]}
 */
const JOBS = [
];
/** T3 Code puts a line in brackets before a prompt that a tool sent. */
const T3_NOTE = /^\[T3 Code: [^\]]*\]\s*/;
/** Prompts are stored cut to 2000 characters, that line included, so compare a little less. */
const SAME_CHARS = 1800;
const promptKey = (text) => String(text || "").replace(T3_NOTE, "").trim().slice(0, SAME_CHARS);

/** Agents that work on this code, from the owner's own T3 Code. */
const HOME_PROJECT = basename(join(import.meta.dirname, ".."));
/** Agents this server starts through its own T3 Code, whatever folder they are in. */
const AGENTS_PROJECT = `${HOME_PROJECT}-agents`;
/**
 * What a row says for a folder in no repo. Until December 24, 2026 it said the
 * name of a scratch folder: T3 Code's start with the day, and the short names
 * are from tests on that day.
 */
const NO_REPO = /^(|Other|temp|Home folder|\d{4}-\d\d-\d\d.*|[A-F]|(agentsmd|claudemd|control)-\d)$/;

/** The same limit in every reading. Model limits also carry the model's name. */
export const limitKey = (limit) => (limit.scope ? `${limit.kind}:${limit.scope}` : limit.kind);
const signature = (row) => JSON.stringify(Object.entries({ ...row, machine: undefined }).filter(([, value]) => value !== undefined).sort());
const ROW_KINDS = ["call", "prompt", "session", "thread", "turn", "first", "start", "from", "ask", "sent", "router"];

/**
 * @param {string} [dir]
 * @param {string} [turnLogDir] the agents' own log of finished turns, one file per day
 */
export function createClaudeUsage(dir = claudeUsageDir(), turnLogDir = join(dir, "turn-log")) {
  const statusPath = join(dir, "status.json");
  const limitsPath = join(dir, "limits.jsonl");
  /** @type {Map<string, object>} */
  let calls = new Map();
  /** @type {Map<string, object>} */
  let prompts = new Map();
  /** @type {Map<string, string>} */
  let titles = new Map();
  /** @type {object[]} */
  let readings = [];
  /** When each prompt was sent, as far as its rows say. @type {Map<string, number>} */
  let sentAt = new Map();
  const people = createPeople();
  const attribution = createAttribution(people);
  /**
   * The job of runs from before a run said its job when it started, by prompt.
   * The agents' log has the job and the whole prompt, but not the thread. Null
   * when two jobs sent the same prompt.
   * @type {Map<string, string|null>}
   */
  const jobByPrompt = new Map();
  /** The saved chat a T3 thread was in or worked for. @type {Map<string, string>} */
  const savedChats = new Map();
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();

  const dayFiles = (folder) => async () => {
    const names = await readdir(folder).catch((err) => {
      if (err?.code === "ENOENT") return [];
      throw err;
    });
    return names.filter((name) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name)).sort().map((name) => join(folder, name));
  };
  const rowsTail = createJsonlTail(dayFiles(join(dir, "rows")));
  const turnsTail = createJsonlTail(dayFiles(turnLogDir));
  const limitsTail = createJsonlTail(() => [limitsPath]);

  function parse(line) {
    try {
      return JSON.parse(line);
    } catch {
      return null; // torn line
    }
  }

  function keep(row) {
    if (["thread", "turn", "first", "start", "from"].includes(row?.t)) attribution.changed(row);
    if (row?.t === "ask") attribution.addAsk(row);
    else if (row?.t === "sent") attribution.addSent(row);
    else if (row?.t === "router") attribution.addRouter(row);
    else if (row?.t === "session") titles.set(row.id, row.title);
    else if (row?.t === "thread") people.addThread(row);
    else if (row?.t === "turn") {
      people.addTurnRow(row);
      if (row.chat?.id) savedChats.set(row.thread, row.chat.id);
    }
    else if (row?.t === "first") people.addFirst(row);
    else if (row?.t === "start") people.addStart(row);
    else if (row?.t === "from") people.addLink(row);
    else if (row?.t === "prompt") {
      prompts.set(row.id, prompts.get(row.id) || row);
      sent(row.id, row.at);
      people.addPrompt(row);
    } else if (row?.t === "call") {
      // A resumed chat copies old messages into a new log. They belong to the first one.
      const first = calls.get(row.id);
      calls.set(row.id, first ? merged(first, row) : row);
      attribution.addCall(row);
      if (!first && row.prompt) sent(row.prompt, row.at);
    }
  }

  /** The first log a message was in says where and for whom it was made. */
  const merged = (first, row) => {
    const same = row.session === first.session;
    return {
      ...row, session: first.session, prompt: first.prompt, at: first.at, project: first.project,
      by: same ? row.by : first.by,
      // A collector from before December 29, 2026 does not send these.
      ask: (same && row.ask) || first.ask, agent: (same && row.agent) || first.agent,
    };
  };

  function sent(prompt, at) {
    const time = Date.parse(at);
    if (!(sentAt.get(prompt) <= time)) sentAt.set(prompt, time);
  }

  async function load() {
    await rowsTail.read({
      // Reading a thread or a turn twice changes nothing, so `people` stays.
      onReset: () => {
        calls = new Map();
        prompts = new Map();
        titles = new Map();
        sentAt = new Map();
        attribution.reset();
      },
      onLine: (line) => keep(parse(line)),
    });
    // A finished turn says when it began, whose its thread is and which job it was.
    await turnsTail.read({
      onLine: (line) => {
        const row = line.includes('"source":"sdk"') ? parse(line) : null;
        if (row?.source !== "sdk") return;
        people.addTurn(row.conversationId, row.startedAt, row.person);
        people.addJob(row.conversationId, row.startedAt, row.kind);
        attribution.addChat(row.conversationId, row.threadId);
        if (row.conversationId && row.threadId) savedChats.set(row.conversationId, row.threadId);
        const key = row.conversationId || !row.kind ? "" : promptKey(row.prompt);
        if (key) jobByPrompt.set(key, jobByPrompt.has(key) && jobByPrompt.get(key) !== row.kind ? null : row.kind);
      },
    });
    for (const row of prompts.values()) {
      if (attribution.knows(row.id)) continue;
      const parts = promptParts(row.text, { app: attribution.appOf(row.session), whole: row.text.length < ROW_TEXT });
      attribution.addGuess({ t: "ask", id: row.id, at: row.at, session: row.session, ...askOf(row.text, parts) });
    }
    await limitsTail.read({
      onReset: () => (readings = []),
      onLine: (line) => {
        const row = parse(line);
        if (row?.at && readings.at(-1)?.at !== row.at) readings.push(row);
      },
    });
  }

  /** When the turn behind a call began. A subagent's is the one that started it. */
  const promptTime = (row) => sentAt.get(row.by) ?? sentAt.get(row.prompt) ?? Date.parse(row.at);

  /** Give the threads of older runs the job their prompt was logged under, or the one it asks for. Nothing on disk changes. */
  function nameOldRuns() {
    for (const row of prompts.values()) {
      const thread = T3_NOTE.test(row.text) && people.agentThread(row.session);
      const said = thread && people.jobOf(row, Date.parse(row.at));
      if (!thread || (said && !VAGUE_KINDS.has(said))) continue;
      const key = promptKey(row.text);
      const logged = said || jobByPrompt.get(key);
      const kind = logged && !VAGUE_KINDS.has(logged) ? logged : kindFromFirstLine(key) || logged;
      if (kind !== said) people.addJob(thread, row.at, kind);
    }
  }

  /** What a call counts under. A subagent's job is that of the agent that started it, and its person sent the prompt behind it. */
  function countsUnder(row) {
    const project = people.homeOf(row.session) === "agents" ? AGENTS_PROJECT : NO_REPO.test(row.project || "") ? HOME_PROJECT : row.project;
    const job = jobLabel(people.jobOf(row, promptTime(row)));
    const cause = attribution.causeOf(row);
    const person = cause.person || people.whose(row).person;
    const text = prompts.get(row.prompt)?.text || "";
    // A chat that quotes the prompt can have a subagent on that model.
    const named = !row.sub && JOBS.find((job) => job.model.test(row.model) && text.includes(job.text));
    return { cause, project, ...(named ? { person: people.owner(), job: jobLabel(named.kind) } : { person, job }) };
  }

  async function readStatus() {
    try {
      return JSON.parse(await readFile(statusPath, "utf8"));
    } catch {
      return { machines: {}, reading: null, limitError: "" };
    }
  }

  function known(row) {
    if (row.t === "session") return titles.get(row.id) === row.title;
    if (row.t === "prompt") return prompts.has(row.id);
    if (row.t === "thread") return people.hasThread(row);
    if (row.t === "turn") return people.hasTurn(row);
    if (row.t === "first") return people.hasFirst(row);
    if (row.t === "start") return people.hasStart(row);
    if (row.t === "from") return people.hasLink(row);
    if (row.t === "ask") return attribution.hasAsk(row);
    if (row.t === "sent") return attribution.hasSent(row);
    if (row.t === "router") return attribution.hasRouter(row);
    const have = calls.get(row.id);
    return !!have && signature(merged(have, row)) === signature(have);
  }

  /**
   * The parts of these prompts, from the files of these days.
   * @param {Iterable<string>} days
   * @param {Set<string>} ids
   */
  async function readParts(days, ids) {
    /** @type {Map<string, object>} */
    const found = new Map();
    for (const day of new Set(days)) {
      if (!day) continue;
      const text = await readFile(join(dir, "parts", `${day}.jsonl`), "utf8").catch((err) => {
        if (err?.code === "ENOENT") return "";
        throw err;
      });
      for (const line of text.split("\n")) {
        // The id comes first, so most lines need no parsing.
        if (!ids.has(line.slice(7, line.indexOf('"', 7)))) continue;
        const row = parse(line);
        if (row && beats(row, found.get(row.id))) found.set(row.id, withSenderName(row));
      }
    }
    return found;
  }

  /** @param {object[]} rows of kind "parts" */
  async function storeParts(rows) {
    const byDay = new Map();
    for (const { t, id, at, ...parts } of rows) {
      const day = dayOf(at);
      if (!day) continue;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push({ id: String(id), at, ...parts });
    }
    let stored = 0;
    for (const [day, list] of byDay) {
      const have = await readParts([day], new Set(list.map((row) => row.id)));
      const fresh = list.filter((row) => beats(row, have.get(row.id)) && have.set(row.id, row));
      if (!fresh.length) continue;
      await mkdir(join(dir, "parts"), { recursive: true });
      await appendFile(join(dir, "parts", `${day}.jsonl`), fresh.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
      stored += fresh.length;
    }
    return stored;
  }

  /** @param {{ machine?: string, rows?: object[], reading?: object, limitError?: string }} body */
  async function store(body) {
    await load();
    const now = new Date();
    const parts = (Array.isArray(body.rows) ? body.rows : []).filter((row) => row?.t === "parts" && row.id);
    const storedParts = parts.length ? await storeParts(parts) : 0;
    const fresh = (Array.isArray(body.rows) ? body.rows : []).filter(
      (row) => row && row.id && ROW_KINDS.includes(row.t) && !known(row)
    );
    if (fresh.length) {
      await mkdir(join(dir, "rows"), { recursive: true });
      const machine = String(body.machine || "");
      const text = fresh.map((row) => JSON.stringify({ ...row, machine })).join("\n");
      await appendFile(join(dir, "rows", `${now.toISOString().slice(0, 10)}.jsonl`), `${text}\n`, "utf8");
    }
    const status = await readStatus();
    if (body.machine) status.machines = { ...status.machines, [body.machine]: now.toISOString() };
    if (typeof body.limitError === "string") status.limitError = body.limitError;
    const reading = body.reading;
    if (reading?.at && Array.isArray(reading.limits) && !(Date.parse(status.reading?.at || "") > Date.parse(reading.at))) {
      const last = readings.at(-1);
      const moved = JSON.stringify(last?.limits) !== JSON.stringify(reading.limits);
      if (moved || Date.parse(reading.at) - Date.parse(last?.at || "") >= LIMIT_BEAT) {
        await mkdir(dir, { recursive: true });
        await appendFile(limitsPath, `${JSON.stringify({ at: reading.at, limits: reading.limits })}\n`, "utf8");
      }
      status.reading = reading;
      status.limitError = "";
    }
    await mkdir(dir, { recursive: true });
    const tmp = `${statusPath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(status), "utf8");
    await rename(tmp, statusPath);
    return { ok: true, stored: fresh.length + storedParts };
  }

  /** One at a time, so two posts cannot both store a row. */
  function ingest(body) {
    const run = chain.then(() => store(body || {}));
    chain = run.catch(() => {});
    return run;
  }

  /** Start of the week before the one in progress. The page can show both. */
  function defaultFrom(reading, now) {
    const weekly = reading?.limits?.find((limit) => limit.kind === "weekly_all");
    let reset = Date.parse(weekly?.resetsAt || "");
    if (!Number.isFinite(reset)) return now - 2 * WEEK;
    while (reset <= now) reset += WEEK;
    return reset - 2 * WEEK;
  }

  const use = (row) => ({ input: row.in, output: row.out, read: row.read, w5: row.w5, w1: row.w1, fast: row.fast });

  /**
   * Everything the page draws, with names in tables and calls summed per ten minutes.
   * @param {{ from?: string, now?: number, chatTitles?: Map<string, string> }} [opts]
   *   chatTitles: the title of each saved chat the reader may open, by its id
   */
  async function index({ from, now = Date.now(), chatTitles = new Map() } = {}) {
    await load();
    nameOldRuns();
    const status = await readStatus();
    const wanted = Date.parse(from || "");
    const usual = defaultFrom(status.reading, now);
    const start = Number.isFinite(wanted) ? Math.max(now - MAX_BACK, Math.min(wanted, usual)) : usual;
    const jobs = [...JOB_LABELS];
    const names = { session: [], model: [], project: [], job: jobs, effort: [] };
    const places = { session: new Map(), model: new Map(), project: new Map(), effort: new Map(), job: new Map(jobs.map((name, i) => [name, i])) };
    const place = (key, name) => {
      if (!places[key].has(name)) {
        places[key].set(name, names[key].length);
        names[key].push(name);
      }
      return places[key].get(name);
    };
    const slots = new Map();
    /** What each agent used in a chat. @type {Map<string, Map<string, number>>} */
    const agentsIn = new Map();
    let firstAt = Infinity;
    /** Everyone with any use, not only in this window, so someone without any here can still be picked. */
    const firstUse = new Map();
    for (const row of calls.values()) {
      const at = Date.parse(row.at);
      if (!Number.isFinite(at)) continue;
      if (at < firstAt) firstAt = at;
      const { cause, project, person, job } = countsUnder(row);
      if (!(firstUse.get(person) <= at)) firstUse.set(person, at);
      if (at < start || at > now + HOUR) continue;
      const who = [
        place("session", cause.chat),
        place("model", claudeModelName(row.model)),
        place("project", project),
        person,
        place("job", job),
      ];
      const effort = place("effort", row.effort || "");
      const key = `${Math.floor(at / SLOT)}|${who.join("|")}|${effort}`;
      const slot = slots.get(key) || [at, ...who, 0, 0, 0, 0, 0, 0, 0, effort];
      const cost = claudeCost(row.model, use(row));
      if (job !== OTHER_JOB && job !== CODING) {
        const agents = agentsIn.get(row.session) || new Map();
        agentsIn.set(row.session, agents.set(job, (agents.get(job) || 0) + (cost.dollars || 0)));
      }
      slot[0] = Math.max(slot[0], at);
      slot[6] += row.in;
      slot[7] += row.out;
      slot[8] += row.read;
      slot[9] += row.w5 + row.w1;
      slot[10] += cost.dollars || 0;
      slot[11] = slot[11] || (cost.estimated ? 1 : 0);
      slot[12] += 1;
      slots.set(key, slot);
    }
    const everyone = peopleInOrder(firstUse);
    for (const slot of slots.values()) slot[4] = everyone.indexOf(slot[4]);
    const shown = new Set(names.session);
    /** @type {Record<string, string>} */
    const labels = {};
    /** The agent of each chat that shows its saved title. @type {Record<string, string>} */
    const agents = {};
    const topAgent = (id) => [...(agentsIn.get(id) || [])].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    for (const [id, title] of titles) {
      if (shown.has(id)) labels[id] = (GENERIC_TITLES.has(title) && topAgent(id)) || title;
    }
    for (const row of prompts.values()) {
      if (shown.has(row.session) && !labels[row.session]) labels[row.session] = row.text.replace(/\s+/g, " ").slice(0, 80);
    }
    for (const id of Object.keys(labels)) {
      const title = chatTitles.get(savedChats.get(people.threadOf(id)));
      if (!title) continue;
      labels[id] = title;
      agents[id] = topAgent(id);
    }
    return {
      ok: true,
      plan: { name: status.reading?.plan || "", startedAt: status.reading?.startedAt || "" },
      reading: status.reading ? { at: status.reading.at, limits: status.reading.limits } : null,
      limitError: status.limitError || "",
      history: readings
        .filter((row) => Date.parse(row.at) >= start)
        .flatMap((row) => row.limits.map((limit) => [Date.parse(row.at), limitKey(limit), limit.percent, Date.parse(limit.resetsAt) || 0, limit.tenths ? 1 : 0])),
      machines: status.machines || {},
      loadedFrom: new Date(start).toISOString(),
      firstAt: Number.isFinite(firstAt) ? new Date(firstAt).toISOString() : "",
      names: { ...names, person: everyone },
      jobNotes: JOB_NOTES,
      titles: labels,
      agents,
      events: [...slots.values()].map((slot) => ((slot[10] = Math.round(slot[10] * 1e6) / 1e6), slot)).sort((a, b) => a[0] - b[0]),
    };
  }

  /**
   * Who wrote each prompt and what, as `message`. A prompt whose log was gone
   * before its parts were kept only has the start of its text. `incomplete`
   * says so. Null when there is no text at all.
   */
  async function addMessages(groups) {
    // A notice has no prompt row, so its time here is its first answer's.
    const days = groups.flatMap(({ id, at }) => (attribution.knows(id) || prompts.has(id) ? [dayOf(at)] : [dayOf(at), dayOf(Date.parse(at) - DAY)]));
    const found = await readParts(days, new Set(groups.map((group) => group.id)));
    return groups.map(({ app, ...group }) => {
      const { id, at, ...kept } = found.get(group.id) || {};
      // A message that came in during a run has no prompt row, so its text is only here.
      if (id) return { ...group, text: group.text || (kept.said || kept.before || "").slice(0, ROW_TEXT), message: kept };
      const whole = group.text.length < ROW_TEXT;
      return { ...group, message: group.text ? { ...promptParts(group.text, { app, whole }), ...(whole ? {} : { incomplete: true }) } : null };
    });
  }

  /**
   * Adds calls up, a part for each way they differ. A percent is a part of one week's
   * limit, so each of the plan's weeks has its own part, and `at` is its latest call.
   * @param {{ from: number }|null} week any of the plan's weeks
   */
  function partsSum(week) {
    /** @type {Map<string, object>} */
    const parts = new Map();
    return {
      add(row, { project, person, job }) {
        const model = claudeModelName(row.model);
        const weekFrom = week ? usagePace.weekAt(week, Date.parse(row.at)).from : 0;
        const key = [model, row.effort, project, person, job, weekFrom].join("|");
        const part = parts.get(key) || {
          model, effort: row.effort || "", project, person, job, at: row.at,
          calls: 0, cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
        if (Date.parse(row.at) > Date.parse(part.at)) part.at = row.at;
        part.calls += 1;
        part.cost += claudeCost(row.model, use(row)).dollars || 0;
        part.tokens.input += row.in;
        part.tokens.output += row.out;
        part.tokens.cacheRead += row.read;
        part.tokens.cacheWrite += row.w5 + row.w1;
        parts.set(key, part);
      },
      list: () => [...parts.values()],
    };
  }

  /**
   * One chat's messages in a window, newest first. `parts` is what the agent used
   * on each. `attributed` is all that a person's prompt caused, by the rule in
   * usage-attribution.js, and null for any other message. With `unattributed`,
   * which no person's prompt caused, it adds up to the chat's total in `index`.
   * A person's message to an agent the chat started is here too, with `thread`.
   */
  async function sessionPrompts({ session: asked, from, to }) {
    await load();
    nameOldRuns();
    const session = attribution.chatOf(asked);
    const start = Number.isFinite(Date.parse(from || "")) ? Date.parse(from) : -Infinity;
    const end = Number.isFinite(Date.parse(to || "")) ? Date.parse(to) : Infinity;
    const groups = new Map();
    const week = usagePace.weekOf((await readStatus()).reading?.limits, Date.now());
    const unattributed = partsSum(week);
    const group = (id, row) => {
      if (!groups.has(id)) {
        const { at = row.at, text = "" } = prompts.get(id) || {};
        const thread = row.session === session ? {} : { thread: { id: row.session, title: titles.get(row.session) || "" } };
        groups.set(id, { id, at, text, app: attribution.appOf(row.session), ...thread, parts: partsSum(week), attributed: null });
      }
      return groups.get(id);
    };
    for (const ask of attribution.asksIn(session)) {
      const at = Date.parse(ask.at);
      if (!(at >= start && at <= end)) continue;
      const person = attribution.isPerson(ask);
      if (person || ask.mid) group(ask.id, ask).attributed = person ? partsSum(week) : null;
    }
    for (const row of calls.values()) {
      const at = Date.parse(row.at);
      if (!(at >= start && at <= end)) continue;
      const counts = countsUnder(row);
      const { ask, chat } = counts.cause;
      if (chat === session) {
        const caused = ask ? group(ask.id, ask) : null;
        if (caused) caused.attributed ||= partsSum(week);
        (caused ? caused.attributed : unattributed).add(row, counts);
      }
      // A subagent's calls are under the chat's prompt then, as Claude Code logs them.
      const id = (!row.agent && row.ask) || row.prompt;
      if (row.session === session || groups.get(id)?.thread?.id === row.session) group(id, { ...row, ...attribution.askFor(id) }).parts.add(row, counts);
    }
    const list = [...groups.values()]
      .map((one) => ({ ...one, parts: one.parts.list(), attributed: one.attributed && one.attributed.list() }))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    // Every prompt with use attached is sent, or the chat would not add up.
    const latest = new Set(list.slice(0, PROMPTS_MAX));
    const shown = await addMessages(list.filter((one) => latest.has(one) || one.attributed?.length));
    return { ok: true, total: list.length, prompts: shown, unattributed: unattributed.list() };
  }

  /** What a typed range is read against: the plan's week in progress and the oldest use on file. */
  async function calendar(now = Date.now()) {
    await load();
    const { reading } = await readStatus();
    let firstAt = null;
    for (const row of calls.values()) {
      const at = Date.parse(row.at);
      if (Number.isFinite(at) && (firstAt === null || at < firstAt)) firstAt = at;
    }
    return { now, week: usagePace.weekOf(reading?.limits, now), firstAt };
  }

  /** Chats with use that counts as the owner's only because nothing says whose it was. For usage-defaulted.js, never the page. */
  async function defaulted() {
    await load();
    const chats = new Map();
    for (const row of calls.values()) {
      const { why } = people.whose(row);
      if (!why) continue;
      const chat = chats.get(row.session) || {
        session: row.session, thread: people.threadOf(row.session), why, at: row.at, calls: 0, tokens: 0,
        app: row.app || "", project: row.project || "", title: titles.get(row.session) || "", prompt: prompts.get(row.prompt)?.text || "",
      };
      if (row.at < chat.at) chat.at = row.at;
      chat.calls += 1;
      chat.tokens += row.in + row.out + row.read + row.w5 + row.w1;
      chats.set(row.session, chat);
    }
    return [...chats.values()].sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Use whose cause was not fully on file, by what was missing. For usage-defaulted.js, never the page. */
  async function guessed() {
    await load();
    const sums = new Map();
    for (const row of calls.values()) {
      const { why, chat } = attribution.causeOf(row);
      if (!why) continue;
      const sum = sums.get(why) || { why, calls: 0, dollars: 0, chats: new Set() };
      sum.calls += 1;
      sum.dollars += claudeCost(row.model, use(row)).dollars || 0;
      sum.chats.add(chat);
      sums.set(why, sum);
    }
    return [...sums.values()].map((sum) => ({ ...sum, chats: sum.chats.size }));
  }

  return { ingest, index, sessionPrompts, calendar, defaulted, guessed };
}

/**
 * The titles of the saved chats an account can open: its own and the shared
 * workspace's. Without them the page still has every number.
 * @param {string} email
 * @returns {Promise<Map<string, string>>}
 */
async function titlesFor(email) {
  const account = canonicalizeEmail(email);
  const titles = new Map();
  for (const workspace of account ? ["", "jype"] : []) {
    const rows = await listChatHistoryFiles({ email: account, workspace }).catch((err) => {
      console.error("[usage] chat titles", err);
      return [];
    });
    for (const row of rows) if (row.title) titles.set(row.sessionId, row.title);
  }
  return titles;
}

/**
 * @param {import("express").Express} app
 * @param {{ reader: import("express").RequestHandler, tokenOk: (header: string) => boolean, readWords?: typeof rangeFromWords }} gate
 */
export function mountClaudeUsage(app, { reader, tokenOk, readWords = rangeFromWords }) {
  const usage = createClaudeUsage(claudeUsageDir(), join(USAGE_LIVE_DIR, "rows"));
  const answer = (work) => async (req, res) => {
    try {
      const body = await work(req);
      res.setHeader("Cache-Control", "no-store");
      res.json(body);
    } catch (err) {
      console.error(`[${req.path}]`, err);
      res.status(500).json({ ok: false, error: "Claude usage failed" });
    }
  };
  app.post(
    "/api/usage/claude/ingest",
    (req, res, next) => {
      if (tokenOk(req.get("authorization") || "")) next();
      else res.status(401).json({ ok: false, error: "unauthorized" });
    },
    answer((req) => usage.ingest(req.body))
  );
  app.get("/api/usage/claude", reader, answer(async (req) => usage.index({ from: String(req.query?.from || ""), chatTitles: await titlesFor(req.user?.email) })));
  app.get(
    "/api/usage/claude/prompts",
    reader,
    answer((req) => usage.sessionPrompts({ session: String(req.query?.session || ""), from: String(req.query?.from || ""), to: String(req.query?.to || "") }))
  );
  app.post("/api/usage/claude/range", reader, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const range = await readWords({ ...(await usage.calendar()), text: String(req.body?.text || ""), person: personFromEmail(req.user?.email) });
      res.json({ ok: true, ...range });
    } catch (err) {
      const unreadable = err instanceof UnreadableRange;
      if (!unreadable) console.error(`[${req.path}]`, err);
      res.status(unreadable ? 422 : 502).json({ ok: false, error: unreadable ? err.message : "Haiku didn't answer" });
    }
  });
}
