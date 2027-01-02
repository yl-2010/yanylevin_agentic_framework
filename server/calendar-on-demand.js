/**
 * Jev gate on new messages. A yes means a calendar event or a specific
 * task the message assigns to Yan. That starts one Sonnet run for the thread,
 * after a short debounce. Sonnet picks the calendar or a todo.
 */

import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_SENT_FOOTER, messageMentionsAgent } from "./imessage-mention.js";
import { eventStamp, loadCalendarTombstones } from "./calendar-memory.js";
import { openCalendarQueue } from "./calendar-queue.js";
import { addLocalDays, zonedParts } from "./calendar-cli.js";
import { objectDirId, resolveBookkeepingFile } from "./home-onedrive.js";
import { listTopLevelProjects, PERSONAL_PROJECTS, YAN_HOME_DIR } from "./onedrive-projects.js";
import { parseFrontmatter, BRAIN_ROOT } from "./brain-lib.js";
import { skillBody } from "./job-prompt.js";
import { phoneDigits } from "./local-clock.js";
import { choice, noul, systemOne, typesafeConfig } from "./typesafe.js";
import { jobModelSpec, SONNET_MEDIUM_SPEC } from "./claude-models.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const CALENDAR_SIGNAL_THRESHOLD = 0.35;
export const DEBOUNCE_MS = 45_000;
/**
 * Waits before a message that hit a usage limit is tried again. The Claude
 * plan's window is 5 hours, so these add up to 6.
 */
export const LIMIT_RETRY_MS = [10, 20, 30, 60, 60, 60, 60, 60].map((min) => min * 60_000);
/** From the first limit to the last try. A restart does not start it over. */
export const LIMIT_GIVE_UP_MS = LIMIT_RETRY_MS.reduce((sum, ms) => sum + ms, 0);
/** How often a run that was cut off is started over before it is dropped. */
export const CUT_OFF_MAX = 5;
/** How often this process looks for jobs of a process that is gone. */
const CLAIM_MS = 60_000;
export const SCHOOL_MAIL_POLL_MS = 30_000;
export const TEAMS_CHANNEL_POLL_MS = 60_000;
export const SEEN_PATH = "/tmp/yanylevin-calendar-on-demand-seen.json";
export const SCHOOL_MAIL_STATE_PATH = "/tmp/yanylevin-school-mail-calendar.json";
export const TEAMS_CHANNEL_STATE_PATH = "/tmp/yanylevin-teams-channel-calendar.json";
const SEEN_MAX = 800;
/** Mail and channel posts can land in the local index hours after their
 * received time. The poll keeps re-reading this window. Seen ids skip dupes. */
export const SCHOOL_MAIL_LOOKBACK_MS = 24 * 60 * 60 * 1000;
export const TEAMS_CHANNEL_LOOKBACK_MS = 6 * 60 * 60 * 1000;
export const SCHOOL_MAIL_FETCH_MAX = 100;

/**
 * Newest timestamp actually present in this page. An empty page keeps the
 * previous stamp. Never substitute wall-clock now: that hides mail which
 * syncs late with an older received time.
 * @param {string} prev
 * @param {object[]} rows
 * @param {string} [field]
 */
export function nextObservedStamp(prev, rows, field = "received") {
  let newest = Date.parse(prev);
  let found = false;
  for (const row of rows || []) {
    const ms = Date.parse(String(row?.[field] || ""));
    if (!Number.isFinite(ms)) continue;
    found = true;
    if (!Number.isFinite(newest) || ms > newest) newest = ms;
  }
  if (!found || !Number.isFinite(newest)) return prev;
  return new Date(newest).toISOString();
}

export const CALENDAR_ON_DEMAND_MODEL_SPEC = jobModelSpec(
  process.env.CALENDAR_ON_DEMAND_MODEL,
  SONNET_MEDIUM_SPEC
);

/** Yes is a calendar event or a specific assigned task. The agent picks which. */
export const CALENDAR_SIGNAL_QUESTION = noul(
  "Could this include a calendar event Yan might attend, or a specific task the message assigns to him?",
  {
    true: "A plan, meeting, invite, appointment, or a change to when or where something happens. Count maybes, a TBD venue, and a named day with no clock. Or a specific task the message assigns to him. Fill out a form a teacher or the school assigned him, answer a direct question asked of him, send an email or file the message says he has to send, or do another concrete task someone told him to do. The action is named in the text. A suggestion, an FYI, or a maybe is not a task. A call to @agent or @agentg is not a task for him. A calendar plan in that same message still counts. A survey, poll, or form a student emailed to his school inbox is not a task.",
    false: "Nothing for the calendar and no specific task assigned to him. A reaction, thanks, a newsletter, a passcode, homework or Canvas with no meeting, college recruitment, or mail that only informs him. Also a suggestion, a nudge, an optional if-you-want, a question not asked of him, or a task for someone else. Also a call to @agent or @agentg with no plan he is showing up for. Making a site, a page, or any other job handed to the agent is not his task. Also a survey, poll, or form a student sent to his school email, including a stats project, a classmate blast, and the student newsletter.",
  }
);

/** @type {Map<string, { at: number, map: Map<string, string> }>} */
const handleNameCache = new Map();

const USER_TODOS_DIR = join(YAN_HOME_DIR, "todos");
const COLLEGE_PREP_TODOS_DIR = join(PERSONAL_PROJECTS, "College Prep", "todos");

/**
 * One thread's messages and how far their run is.
 * @typedef {{
 *   id: string,
 *   key: string,
 *   source: string,
 *   messages: { source: string, key: string, message: object, calendarOnly?: boolean }[],
 *   state: "queued"|"running"|"waiting",
 *   arrivedAt: Date,
 *   limitTries: number,
 *   nextAt: number,
 *   giveUpAt: number,
 *   t3Thread: string,
 *   cutOffs: number,
 *   resumed?: boolean,
 *   calendarOnly?: boolean,
 *   run?: Function|null,
 *   deps?: object,
 * }} CalendarJob
 */

/** @type {Map<string, { job: CalendarJob, timer: ReturnType<typeof setTimeout>|null }>} */
const slots = new Map();
/** @type {CalendarJob[]} */
const queue = [];
let running = false;
/** Jobs waiting out a usage limit.
 * @type {Set<ReturnType<typeof setTimeout>>} */
const limitTimers = new Set();
/** Every job this process has not finished, by id.
 * @type {Map<string, CalendarJob>} */
const live = new Map();
/** The queue on disk. Null until a scheduler starts, so a test or a one-off
 * script never writes the real one.
 * @type {ReturnType<typeof openCalendarQueue>|null} */
let disk = null;
/** @type {Set<string>} */
const claimSources = new Set();
/** @type {ReturnType<typeof setInterval>|null} */
let claimTimer = null;
/** @type {Map<string, Set<string>>} */
const memorySeen = new Map();
/** @type {Set<string>} */
const inflight = new Set();
let seenLoaded = false;

/** @type {ReturnType<typeof setInterval>|null} */
let schoolTimer = null;
/** @type {ReturnType<typeof setInterval>|null} */
let channelTimer = null;
let schoolTicking = false;
let channelTicking = false;

function modelSelection(spec) {
  return {
    id: String(spec.id),
    params: (spec.params || []).map((p) => ({
      id: String(p.id),
      value: String(p.value),
    })),
  };
}

export function resetCalendarOnDemandForTests() {
  for (const slot of slots.values()) {
    if (slot.timer) clearTimeout(slot.timer);
  }
  slots.clear();
  for (const timer of limitTimers) clearTimeout(timer);
  limitTimers.clear();
  live.clear();
  disk = null;
  claimSources.clear();
  if (claimTimer) clearInterval(claimTimer);
  claimTimer = null;
  queue.length = 0;
  running = false;
  memorySeen.clear();
  inflight.clear();
  seenLoaded = false;
  handleNameCache.clear();
}

/**
 * @param {unknown} answer
 */
export function calendarSignalYes(answer) {
  const raw =
    answer && typeof answer === "object"
      ? answer.noul ?? answer.probability
      : answer;
  const n = Number(raw);
  return Number.isFinite(n) && n >= CALENDAR_SIGNAL_THRESHOLD;
}


/**
 * Phone digits or lowercase email. Short junk stays blank.
 * @param {unknown} raw
 */
export function handleKey(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s.includes("@")) return s;
  const digits = phoneDigits(s);
  return digits.length >= 10 ? digits : "";
}


function handlesFromPersonFields(fields) {
  const emails = Array.isArray(fields?.emails) ? fields.emails : [];
  const phones = Array.isArray(fields?.phones) ? fields.phones : [];
  return [...phones, ...emails];
}


/**
 * @agent, @agent+, @agent!, @agent$, and @agentg already start a
 * personal-agent turn. This watcher must not also file that job as Yan's
 * home todo. Longest command first, so @agent+ is not plain @agent.
 * @param {unknown} text
 */
export function isAgentInstruction(text) {
  return messageMentionsAgent(text);
}

/** @param {object|null|undefined} message */
export function schoolMailFromAddress(message) {
  const direct = String(message?.fromAddress || "").trim();
  if (direct.includes("@")) return direct.toLowerCase();
  const from = String(message?.from || "").trim();
  const angled = from.match(/<([^>]+@[^>]+)>/);
  if (angled) return angled[1].trim().toLowerCase();
  if (from.includes("@")) return from.toLowerCase();
  return "";
}

function schoolMailText(message) {
  const subject = String(message?.subject || "");
  const body = String(message?.body || message?.preview || "");
  return `${subject}\n${body}`.trim();
}

const SCHOOL_MAIL_SYSTEM_FROM =
  /@(?:notifications\.|noreply\.|no-reply\.|canvas\.instructure|instructure\.com|scoir\.com)/i;
const SCHOOL_MAIL_STAFF_FROM =
  /(?:^|[\s<(])(?:dr|mr|ms|mrs)\.?\s|\b(?:admissions|registrar|counseling|college office|dean|principal|head of school)\b/i;
const STUDENT_SURVEY_STRONG =
  /(?:forms\.gle\/|docs\.google\.com\/forms|typeform\.com|forms\.office\.com)|\bgoogle form\b|\bstats (?:class|project|data|hw|homework|assignment)\b|\bstudent news\b.*\b(?:survey|poll|form)\b|\b(?:survey|poll|form)\b.*\bstudent news\b|\bclass(?:mate)? blast\b|\bfor my stats\b/i;
const STUDENT_SURVEY_WEAK =
  /\b(?:survey|poll|questionnaire)\b|(?:please |can you )?(?:fill out|complete|take).{0,48}?(?:survey|poll|questionnaire|google form)/i;

/**
 * Classmate stats forms and the student newsletter polls emailed to owner@school.example.
 * Teacher- or school-assigned forms still pass through.
 * @param {object|null|undefined} message
 */
export function isStudentSurveySchoolMail(message) {
  if (!message || typeof message !== "object") return false;
  const text = schoolMailText(message);
  if (!text) return false;
  const fromDisplay = String(message.from || "");
  const fromAddress = schoolMailFromAddress(message);
  const envelope = `${fromDisplay} ${fromAddress} ${String(message.subject || "")}`;
  if (SCHOOL_MAIL_SYSTEM_FROM.test(fromAddress)) return false;
  if (/\bcanvas\b/i.test(envelope) || /\binstructure\b/i.test(text)) return false;
  if (SCHOOL_MAIL_STAFF_FROM.test(envelope)) return false;
  if (STUDENT_SURVEY_STRONG.test(text)) return true;
  if (STUDENT_SURVEY_WEAK.test(text)) return true;
  return false;
}

/**
 * @param {string} source
 * @param {object|null|undefined} message
 */
export function rowEligible(source, message) {
  if (!message || typeof message !== "object") return false;
  if (source === "imessage") {
    if (message.tapback) return false;
    const associated = Number(message.associatedType) || 0;
    if (associated >= 2000 && associated <= 3007) return false;
    const text = String(message.text || "").trim();
    if (!text) return false;
    if (text.toLowerCase().includes(AGENT_SENT_FOOTER.toLowerCase())) return false;
    if (isAgentInstruction(text)) return false;
    return true;
  }
  if (source === "teams" || source === "teams-channel") {
    const type = String(message.messageType || "message").trim().toLowerCase();
    if (type && type !== "message") return false;
    const text = String(message.text || "").trim();
    if (!text) return false;
    if (text.toLowerCase().includes(AGENT_SENT_FOOTER.toLowerCase())) return false;
    if (isAgentInstruction(text)) return false;
    return true;
  }
  if (source === "school-mail" && isStudentSurveySchoolMail(message)) return false;
  const subject = String(message.subject || "").trim();
  const body = String(message.body || message.preview || "").trim();
  return Boolean(subject || body);
}

/**
 * @param {string} source
 * @param {object|null|undefined} message
 */
export function rowKey(source, message) {
  if (!message || typeof message !== "object") return "";
  if (source === "imessage") {
    const guid = String(message.guid || "").trim();
    if (guid) return `guid:${guid}`;
    if (message.id != null && String(message.id).trim()) return `id:${message.id}`;
    return "";
  }
  if (source === "teams" || source === "teams-channel") {
    const id = String(message.id || "").trim();
    const chatId = String(message.chatId || "").trim();
    if (id && chatId) return `${chatId}:${id}`;
    return id ? `id:${id}` : "";
  }
  const mid = String(message.messageId || message.id || "").trim();
  return mid ? `mid:${mid}` : "";
}

/**
 * @param {string} source
 * @param {object|null|undefined} message
 */
export function threadKey(source, message) {
  if (source === "imessage") {
    return `imessage:${message?.chatId || message?.chat || message?.handle || "unknown"}`;
  }
  if (source === "teams" || source === "teams-channel") {
    return `${source}:${message?.chatId || message?.channel || message?.chat || "unknown"}`;
  }
  const from = String(message?.fromAddress || message?.from || "unknown")
    .toLowerCase()
    .slice(0, 160);
  return `${source}:${from}`;
}

/**
 * @param {string} source
 * @param {object} message
 */
export function buildJevState(source, message) {
  if (source === "imessage") {
    return {
      source: "imessage",
      chat: String(message?.chat || "").slice(0, 160),
      from: message?.fromMe
        ? "Yan"
        : String(message?.handle || message?.sender || "").slice(0, 160),
      text: String(message?.text || "").slice(0, 4000),
    };
  }
  if (source === "teams" || source === "teams-channel") {
    return {
      source,
      chat: String(message?.chat || message?.channel || "").slice(0, 160),
      from: String(message?.from || message?.fromEmail || "").slice(0, 160),
      text: String(message?.text || "").slice(0, 4000),
    };
  }
  return {
    source,
    from: String(message?.from || "").slice(0, 200),
    subject: String(message?.subject || "").slice(0, 300),
    received: String(message?.received || "").slice(0, 40),
    body: String(message?.body || message?.preview || "").slice(0, 4000),
  };
}

/**
 * Phone digits and emails to the person name on that brain card.
 * First slug in alpha order wins a shared handle.
 * @param {string} [peopleDir]
 */
export async function loadHandleNameMap(peopleDir = join(BRAIN_ROOT, "people")) {
  const now = Date.now();
  const cached = handleNameCache.get(peopleDir);
  if (cached && now - cached.at < 60_000) return cached.map;
  const map = new Map();
  let slugs = [];
  try {
    slugs = await readdir(peopleDir);
  } catch {
    handleNameCache.set(peopleDir, { at: now, map });
    return map;
  }
  slugs.sort();
  for (const slug of slugs) {
    if (!slug || slug.startsWith(".")) continue;
    try {
      const raw = await readFile(join(peopleDir, slug, "person.md"), "utf8");
      const { fields } = parseFrontmatter(raw);
      const name = String(fields?.name || "").trim();
      if (!name) continue;
      for (const value of handlesFromPersonFields(fields)) {
        const key = handleKey(value);
        if (key && !map.has(key)) map.set(key, name);
      }
    } catch {
      /* index.md and cards without person.md */
    }
  }
  handleNameCache.set(peopleDir, { at: now, map });
  return map;
}

/**
 * @param {object} row
 * @param {Map<string, string> | undefined} handleNames
 */
function applyHandleNames(row, handleNames) {
  if (!(handleNames instanceof Map)) return row;
  const fromName = nameForHandle(row.from, handleNames);
  const chatName = nameForHandle(row.chat, handleNames);
  if (fromName) row.fromName = fromName;
  if (chatName) row.chatName = chatName;
  return row;
}

/**
 * @param {unknown} raw
 * @param {Map<string, string>} handleNames
 */
function nameForHandle(raw, handleNames) {
  const key = handleKey(raw);
  if (!key) return "";
  return handleNames.get(key) || "";
}

function clipPackMessage(source, message, calendarOnly) {
  const row = {
    source,
    at: String(message?.at || message?.received || "").slice(0, 40),
    from: message?.fromMe
      ? "Yan"
      : String(message?.from || message?.handle || message?.fromEmail || "").slice(0, 160),
    chat: String(message?.chat || message?.channel || message?.subject || "").slice(0, 180),
    text: String(message?.text || message?.body || message?.preview || "").slice(0, 2500),
  };
  if (calendarOnly) row.calendarOnly = true;
  return row;
}

function isSkippedTodo(id, props) {
  if (!props || typeof props !== "object") return true;
  if (props.fixture === true) return true;
  if (String(id || "").startsWith("_example-")) return true;
  if (props.kind === "dailyBriefing") return true;
  if (props.done === true) return true;
  return false;
}

/**
 * Main and hidden projects the todo agent may write into.
 * Backend stays out. A fixture id stays out.
 * @param {{ roots?: string[] }} [opts]
 */
export async function projectTodoTargets(opts = {}) {
  const rows = await listTopLevelProjects({ includeBackend: false, roots: opts.roots });
  return rows
    .filter((row) => row.props?.fixture !== true && !String(row.id || "").startsWith("_example"))
    .map((row) => ({
      id: row.id,
      name: String(row.props?.name || row.folderName || row.id).replace(/^\.+/, ""),
      todosDir: join(row.dir, "todos"),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Open user-level and project todos, plus deleted todo rows.
 * Daily briefings and fixtures stay out. Missing folders are empty.
 * A scoped test passes collegeTodosDir or projectDirs and does not scan live projects.
 * @param {{ userTodosDir?: string, collegeTodosDir?: string, projectDirs?: { id: string, name: string, todosDir: string }[], deletedDir?: string }} [roots]
 */
export async function loadActionTodoIndex(roots = {}) {
  const userTodosDir = roots.userTodosDir || USER_TODOS_DIR;
  const deletedDir = roots.deletedDir || YAN_HOME_DIR;
  const scoped =
    roots.userTodosDir != null || roots.collegeTodosDir != null || roots.projectDirs != null;
  /** @type {{ id: string, name: string, todosDir: string }[]} */
  let projects = [];
  if (Array.isArray(roots.projectDirs)) {
    projects = roots.projectDirs
      .filter((row) => row && row.id && row.todosDir)
      .map((row) => ({
        id: String(row.id),
        name: String(row.name || row.id),
        todosDir: String(row.todosDir),
      }));
  } else if (roots.collegeTodosDir) {
    projects = [
      {
        id: "college-prep",
        name: "College Prep",
        todosDir: roots.collegeTodosDir,
      },
    ];
  } else if (!scoped) {
    projects = await projectTodoTargets();
  }
  const todos = [...(await readOpenTodos(userTodosDir, "user-level"))];
  for (const project of projects) {
    todos.push(...(await readOpenTodos(project.todosDir, `project:${project.id}`)));
  }
  todos.sort((a, b) => {
    const day = String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999"));
    if (day) return day;
    return String(a.name).localeCompare(String(b.name));
  });
  return {
    todos: todos.slice(0, 80),
    deleted: await readDeletedTodoLines(deletedDir),
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      todosDir: project.todosDir,
    })),
  };
}

/**
 * @param {string} parentDir
 * @param {string} parent
 */
async function readOpenTodos(parentDir, parent) {
  /** @type {object[]} */
  const out = [];
  let names = [];
  try {
    const entries = await readdir(parentDir, { withFileTypes: true });
    names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.error(
        "[calendar-on-demand] todos",
        parent,
        err instanceof Error ? err.message : err
      );
    }
    return out;
  }
  for (const dirName of names) {
    const id = objectDirId(dirName);
    if (!id) continue;
    const folder = join(parentDir, dirName);
    let props = null;
    try {
      const jsonPath = await resolveBookkeepingFile(folder, "todo.json");
      if (!jsonPath) continue;
      props = JSON.parse(await readFile(jsonPath, "utf8"));
    } catch {
      continue;
    }
    if (isSkippedTodo(id, props)) continue;
    out.push({
      name: String(props.name || id),
      dueDate: typeof props.dueDate === "string" ? props.dueDate : "",
      dueTime: typeof props.dueTime === "string" ? props.dueTime : "",
      parent,
      folder,
    });
  }
  return out;
}

/**
 * @param {string} deletedDir
 */
async function readDeletedTodoLines(deletedDir) {
  try {
    const path = await resolveBookkeepingFile(deletedDir, "deleted.md");
    if (!path) return "";
    const text = await readFile(path, "utf8");
    return String(text || "")
      .split("\n")
      .filter((line) => line.includes("| todo |"))
      .slice(-60)
      .join("\n");
  } catch (err) {
    if (err?.code === "ENOENT") return "";
    console.error(
      "[calendar-on-demand] deleted todos",
      err instanceof Error ? err.message : err
    );
    return "";
  }
}

/**
 * Pacific dates with weekday names, today first. The model looks these up
 * instead of counting "next Saturday" from an ISO timestamp.
 * @param {Date} [now]
 * @param {number} [days]
 */
export function pacificWeekdayLines(now = new Date(), days = 21) {
  const tz = "America/Los_Angeles";
  const startKey = zonedParts(now, tz).dateKey;
  const lines = [];
  for (let i = 0; i < days; i++) {
    const key = addLocalDays(startKey, i);
    const noon = new Date(`${key}T20:00:00Z`);
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "long",
    }).format(noon);
    lines.push(`${key} ${weekday}`);
  }
  return lines.join("\n");
}

/** One message as JSON on one line, without the empty fields. */
function messageLine(row) {
  const { source: _source, ...rest } = row;
  return JSON.stringify(Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== "")));
}

/** "2026-10-03 16:30", or only the day for an all-day event. */
function localStamp(event, which) {
  return eventStamp(event, which) || String(event?.[which] || "");
}

function eventTimes(event) {
  const start = localStamp(event, "start");
  if (event.allDay) {
    const day = start.slice(0, 10);
    // An all-day event ends at the midnight after its last day.
    const last = event.end ? localStamp({ end: Date.parse(event.end) - 1000, allDay: true }, "end") : "";
    return last > day ? `${day} to ${last} all day` : `${day} all day`;
  }
  const end = localStamp(event, "end");
  if (!end) return start;
  return `${start} to ${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end}`;
}

/** @param {object} event */
function eventPlace(event) {
  const location = String(event.location || "").trim();
  const url = String(event.url || "").trim();
  return [location, url !== location ? url : ""].filter(Boolean).join(" | ");
}

/** @param {object[]} events */
export function eventLines(events) {
  return (events || [])
    .slice(0, 80)
    .map((ev) =>
      [`- ${eventTimes(ev)}`, ev.title, ev.calendar, eventPlace(ev), ev.id ? `id ${ev.id}` : ""]
        .filter(Boolean)
        .join(" | ")
    )
    .join("\n");
}

/**
 * Deleted events that could still come back: the ones from yesterday on. An
 * event is often in both logs, and the jsonl row has the end and the link.
 * @param {object[]} rows jsonl rows first
 * @param {Date} [now]
 */
export function deletedEventLines(rows, now = new Date()) {
  const from = addLocalDays(zonedParts(now, "America/Los_Angeles").dateKey, -1);
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const start = localStamp(row, "start");
    const last = localStamp(row, "end") || start;
    if (last.slice(0, 10) < from) continue;
    const key = `${row.id || row.title}|${start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([`- ${eventTimes(row)}`, row.title, eventPlace(row)].filter(Boolean).join(" | "));
  }
  return out.join("\n");
}

function todoLines(todos) {
  return (todos || [])
    .slice(0, 80)
    .map((row) => {
      const due = [row.dueDate, row.dueTime].filter(Boolean).join(" ");
      return [`- ${row.name}`, due ? `due ${due}` : "", row.folder || row.parent].filter(Boolean).join(" | ");
    })
    .join("\n");
}

/**
 * @param {{
 *   source: string,
 *   messages: object[],
 *   thread?: object[],
 *   events?: object[],
 *   tombstones?: object[],
 *   todos?: object[],
 *   deletedTodos?: string,
 *   projects?: { id: string, name: string, todosDir: string }[],
 *   handleNames?: Map<string, string>,
 *   calendarOnly?: boolean,
 *   now?: Date,
 *   delayed?: boolean,
 *   resumed?: boolean,
 *   cutOff?: boolean,
 * }} pack
 */
export function buildOnDemandPrompt(pack) {
  const source = pack.source;
  const now = pack.now instanceof Date ? pack.now : new Date();
  const flags = (pack.messages || []).map((item) => item.calendarOnly === true);
  const allCalendarOnly = flags.length > 0 && flags.every(Boolean);
  const calendarOnly = pack.calendarOnly === true || allCalendarOnly;
  const mixedCalendarOnly = !calendarOnly && flags.some(Boolean);
  const handleNames = pack.handleNames instanceof Map ? pack.handleNames : undefined;
  const line = (message, only) =>
    messageLine(applyHandleNames(clipPackMessage(source, message, only), handleNames));

  const rules = skillBody("calendar-on-demand");
  /** @type {string[]} */
  const parts = [calendarOnly ? rules.replace(/\n## Todo\n[\s\S]*?(?=\n## |$)/, "").trim() : rules, "# This run"];
  if (calendarOnly) {
    parts.push(
      "Calendar only. Create an event if he is showing up, otherwise nothing. Do not create a todo, update a todo, or write todo.json. A chore, a reply, a form, or a file to send is nothing."
    );
  }
  if (mixedCalendarOnly) {
    parts.push(
      "A trigger with calendarOnly true" +
        " is a calendar event or nothing. Do not create or update a todo because of it."
    );
  }
  if (pack.cutOff === true) {
    parts.push(
      "An earlier run on this message was cut off, so it may already have written the event or the todo. Before you create anything, list the day again and look in the todos folder. If it is there, stop, even when the title is different."
    );
  }
  if (pack.delayed === true || pack.resumed === true) {
    parts.push(
      `This run is late. The time now is ${new Date().toISOString()}. The weekday list starts on the day the message arrived. Read today, tonight, and tomorrow from when the message was sent. If a later message in the thread changed or settled it, the later one wins. If it is already on the calendar or the todo list, stop.`
    );
  }
  parts.push(
    `Weekdays in America/Los_Angeles, today first:\n${pacificWeekdayLines(now)}`,
    `Trigger (${source}), one message per line:\n${(pack.messages || [])
      .map((item) => line(item.message || item, item.calendarOnly === true))
      .join("\n")}`,
    `Thread around it:\n${(pack.thread || []).slice(-55).map((row) => line(row)).join("\n") || "None"}`,
    `On the calendar from yesterday to about three weeks out, in Pacific time:\n${eventLines(pack.events) || "None"}`,
    `Events Yan deleted, in Pacific time. Do not create one again with the same title, time, place, and link. A new time, place, or link is a new event:\n${
      deletedEventLines(pack.tombstones, now) || "None"
    }`
  );
  if (!calendarOnly) {
    const folders = (Array.isArray(pack.projects) ? pack.projects : [])
      .filter((row) => row && row.id && row.todosDir)
      .map((row) => `- ${row.name || row.id} (${row.id}): ${row.todosDir}`);
    if (!folders.some((row) => row.includes(COLLEGE_PREP_TODOS_DIR))) {
      folders.push(`- College Prep: ${COLLEGE_PREP_TODOS_DIR}`);
    }
    parts.push(
      `Todo folders:\n${folders.join("\n")}\n- User-level, when no project matches: ${USER_TODOS_DIR}`,
      `Open todos you may update:\n${todoLines(pack.todos) || "None"}`,
      `Deleted todos. Do not create one that looks like these:\n${String(pack.deletedTodos || "").trim() || "None"}`
    );
  }
  return parts.join("\n\n");
}

/**
 * The run a dead process left behind. T3 kept it going, so it may be writing
 * the event right now, and a second run next to it would write it twice. Wait
 * for it and take its answer.
 * @param {CalendarJob} job
 * @param {object} deps
 * @returns {Promise<{ result: any, capacityFailed: boolean }|null>} null when it did not get to the end
 */
async function earlierRun(job, deps) {
  const { isCapacityFailure } = await import("./agent-turns.js");
  const resume = deps.resumeRun || (await import("./t3-runtime.js")).t3OneShotResume;
  console.log(`[calendar-on-demand] ${job.key} has an earlier run ${job.t3Thread}; waiting for it`);
  const result = await resume(job.t3Thread, { strictModel: true });
  if (!result) return null;
  const capacityFailed = isCapacityFailure(null, result);
  if (result.status === "finished" || capacityFailed || result.t3Status === "needs_input" || result.t3Status === "refused") {
    return { result, capacityFailed };
  }
  job.cutOffs += 1;
  if (job.cutOffs > CUT_OFF_MAX) {
    return { result: { status: "error", error: `cut off ${job.cutOffs} times` }, capacityFailed: false };
  }
  return null;
}

/**
 * @param {CalendarJob} job
 * @param {object} deps
 */
async function defaultRunJob(job, deps) {
  if (job.t3Thread) {
    const earlier = await earlierRun(job, deps);
    if (earlier) return earlier;
    job.t3Thread = "";
    saveJob(job);
  }
  const { promptWithAuthRetry } = await import("./agent-turns.js");
  const run = deps.prompt || promptWithAuthRetry;
  const context = deps.prefetch
    ? await deps.prefetch(job)
    : await prefetchContext(job, deps);
  const prompt = buildOnDemandPrompt({
    source: job.source,
    messages: job.messages,
    thread: context.thread,
    events: context.events,
    tombstones: context.tombstones,
    todos: context.todos,
    deletedTodos: context.deletedTodos,
    projects: context.projects,
    handleNames: context.handleNames,
    calendarOnly: job.calendarOnly === true,
    now: job.arrivedAt,
    delayed: job.limitTries > 0,
    resumed: job.resumed === true,
    cutOff: job.cutOffs > 0,
  });
  console.log(`[calendar-on-demand] run ${job.key} messages=${job.messages.length}`);
  return run({
    prefix: "calendar-on-demand",
    prompt,
    model: modelSelection(CALENDAR_ON_DEMAND_MODEL_SPEC),
    cwd: ROOT,
    // Saved before the prompt goes out, so a restart can find this run again.
    onThread: (threadId) => {
      job.t3Thread = threadId;
      saveJob(job);
    },
    // The wait for a limit is in settleJob. It reads the calendar and the
    // thread again, and other messages do not queue behind it.
    strictModel: true,
    laterDelaysMs: [],
  });
}

async function prefetchContext(job, deps) {
  const messages = (job.messages || []).map((item) => item.message || item);
  const sample = messages[messages.length - 1] || {};
  /** @type {object[]} */
  let thread = [];
  if (job.source === "imessage") {
    const person = String(sample.chat || sample.handle || "").trim();
    if (person.length >= 2) {
      try {
        const recent =
          deps.recentThread ||
          (await import("./imessage-read.js")).recentThread;
        const rows = await recent(person, { limit: 55, previewStills: 0 });
        thread = Array.isArray(rows) ? rows : [];
      } catch (err) {
        console.error(
          "[calendar-on-demand] imessage thread",
          err instanceof Error ? err.message : err
        );
      }
    }
  } else if (job.source === "teams" || job.source === "teams-channel") {
    const chatId = String(sample.chatId || "").trim();
    if (chatId) {
      try {
        const fetchWindow =
          deps.fetchChatWindow ||
          (await import("./school-teams.js")).fetchChatWindow;
        const rows = await fetchWindow(chatId, { limit: 40 });
        thread = Array.isArray(rows) ? rows : [];
      } catch (err) {
        console.error(
          "[calendar-on-demand] teams thread",
          err instanceof Error ? err.message : err
        );
      }
    }
  }
  /** @type {object[]} */
  let events = [];
  try {
    const { runCalendar } = await import("./calendar-cli.js");
    const list = deps.runCalendar || runCalendar;
    const now = deps.now ? deps.now() : new Date();
    const from = new Date(now.getTime() - 2 * 24 * 3600_000).toISOString();
    const to = new Date(now.getTime() + 22 * 24 * 3600_000).toISOString();
    const result = await list(["events", "--from", from, "--to", to]);
    events = Array.isArray(result?.events) ? result.events : [];
  } catch (err) {
    console.error(
      "[calendar-on-demand] calendar",
      err instanceof Error ? err.message : err
    );
  }
  let tombstones = [];
  try {
    tombstones = await loadCalendarTombstones(deps);
  } catch (err) {
    console.error(
      "[calendar-on-demand] tombstones",
      err instanceof Error ? err.message : err
    );
  }
  let todos = [];
  let deletedTodos = "";
  let projects = [];
  if (job.calendarOnly !== true) {
    try {
      const index = deps.loadActionTodoIndex
        ? await deps.loadActionTodoIndex()
        : await loadActionTodoIndex();
      todos = Array.isArray(index?.todos) ? index.todos : [];
      deletedTodos = String(index?.deleted || "");
      projects = Array.isArray(index?.projects) ? index.projects : [];
    } catch (err) {
      console.error(
        "[calendar-on-demand] todos",
        err instanceof Error ? err.message : err
      );
    }
  }
  let handleNames = new Map();
  try {
    handleNames = deps.loadHandleNameMap
      ? await deps.loadHandleNameMap()
      : await loadHandleNameMap();
  } catch (err) {
    console.error(
      "[calendar-on-demand] handle names",
      err instanceof Error ? err.message : err
    );
  }
  return { thread, events, tombstones, todos, deletedTodos, projects, handleNames };
}

const MESSAGE_FIELDS = [
  "id", "guid", "messageId", "chatId", "chat", "channel", "handle", "sender",
  "from", "fromAddress", "fromEmail", "fromMe", "subject", "at", "received",
];

/**
 * Only what the prompt, the thread lookup, and the row key read.
 * @param {object} message
 */
function messageToSave(message) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const field of MESSAGE_FIELDS) {
    const value = message?.[field];
    if (value == null || value === "") continue;
    out[field] = typeof value === "string" ? value.slice(0, 500) : value;
  }
  out.text = String(message?.text || message?.body || message?.preview || "").slice(0, 2500);
  return out;
}

/** The id a message is saved under, or "" when it has none. */
function savedKey(source, message) {
  const key = rowKey(source, message);
  return key ? `${source}|${key}` : "";
}

/**
 * A queue that cannot be read or written must not stop the job. It then runs
 * from memory, as it did before there was a file.
 * @template T
 * @param {(disk: ReturnType<typeof openCalendarQueue>) => T} fn
 * @param {T} fallback
 * @returns {T}
 */
function onDisk(fn, fallback) {
  if (!disk) return fallback;
  try {
    return fn(disk);
  } catch (err) {
    console.error("[calendar-on-demand] saved queue", err instanceof Error ? err.message : err);
    return fallback;
  }
}

function toSave(job) {
  return {
    ...job,
    messages: job.messages.map((item) => ({ ...item, message: messageToSave(item.message) })),
  };
}

/** @param {CalendarJob} job @returns {boolean} false when another process has it */
function saveJob(job) {
  return onDisk((saved) => saved.save(toSave(job)), true);
}

/** @param {CalendarJob} job */
function finishJob(job) {
  live.delete(job.id);
  onDisk((saved) => saved.finish(toSave(job)), undefined);
}

/** @param {CalendarJob} job @param {unknown} reason */
function dropJob(job, reason) {
  const ids = job.messages.map((item) => rowKey(job.source, item.message)).join(", ");
  console.error(`[calendar-on-demand] dropped ${job.key} ${ids}: ${String(reason).slice(0, 200)}`);
  finishJob(job);
}

/** @param {CalendarJob} job */
function queueJob(job) {
  live.set(job.id, job);
  queue.push(job);
  void pump();
}

/** @param {CalendarJob} job */
function waitForLimit(job) {
  live.set(job.id, job);
  const timer = setTimeout(() => {
    limitTimers.delete(timer);
    queueJob(job);
  }, Math.max(0, job.nextAt - Date.now()));
  timer.unref?.();
  limitTimers.add(timer);
}

/**
 * The T3 server did not answer. After a reboot it can come up later than this
 * process does.
 * @param {any} err
 */
function t3Unreachable(err) {
  const code = String(err?.cause?.code || err?.code || "");
  return (
    /^(ECONN|EPIPE|ETIMEDOUT|UND_ERR)/.test(code) ||
    /fetch failed/i.test(String(err?.message || "")) ||
    [502, 503, 504].includes(Number(err?.status))
  );
}

/**
 * The row is already marked seen, so nothing polls it again. A run that hit a
 * usage limit, or could not reach T3, goes back on the queue later. Any other
 * failure is dropped, and the log says so.
 * @param {CalendarJob} job
 * @param {{ result?: any, capacityFailed?: boolean }|undefined} outcome
 * @param {{ keepThread?: boolean }} [opts]
 */
function settleJob(job, outcome, opts = {}) {
  const result = outcome?.result;
  if (String(result?.status || "").toLowerCase() !== "error") {
    finishJob(job);
    return;
  }
  const reason = String(result.error || result.t3Status || "error").slice(0, 200);
  const waits = job.deps?.limitRetryMs || LIMIT_RETRY_MS;
  const now = Date.now();
  if (outcome.capacityFailed) {
    if (!job.giveUpAt) job.giveUpAt = now + (job.deps?.limitGiveUpMs ?? LIMIT_GIVE_UP_MS);
    if (job.limitTries < waits.length && now < job.giveUpAt) {
      job.nextAt = Math.min(now + waits[job.limitTries], job.giveUpAt);
      job.limitTries += 1;
      job.state = "waiting";
      if (!opts.keepThread) job.t3Thread = "";
      saveJob(job);
      console.warn(
        `[calendar-on-demand] ${job.key} ${opts.keepThread ? "could not reach T3" : "hit a limit"} (${reason}); retry ${job.limitTries}/${waits.length} in ${Math.round((job.nextAt - now) / 60_000)} min`
      );
      waitForLimit(job);
      return;
    }
  }
  dropJob(job, reason);
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      job.state = "running";
      job.calendarOnly =
        job.messages.length > 0 && job.messages.every((row) => row.calendarOnly === true);
      if (!saveJob(job)) {
        live.delete(job.id);
        console.warn(`[calendar-on-demand] ${job.key} belongs to another process; not run here`);
        continue;
      }
      const run = job.run || defaultRunJob;
      try {
        settleJob(job, await run(job, job.deps || {}));
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        // The run may still be going in T3, so its thread is kept.
        if (t3Unreachable(err)) {
          settleJob(job, { result: { status: "error", error }, capacityFailed: true }, { keepThread: true });
        } else dropJob(job, error);
      }
    }
  } finally {
    running = false;
    if (queue.length) void pump();
  }
}

/** Take over what a process that is gone left behind. */
function claimJobs(deps) {
  for (const row of onDisk((saved) => saved.claim([...claimSources]), [])) {
    /** @type {CalendarJob} */
    const job = { ...row, resumed: true, run: deps.runJob || null, deps };
    if (!job.messages.length) {
      dropJob(job, "its saved messages were unreadable");
      continue;
    }
    console.log(`[calendar-on-demand] picked up ${job.key} messages=${job.messages.length} after a restart (${job.state})`);
    if (job.state === "waiting") waitForLimit(job);
    else queueJob(job);
  }
}

/**
 * Keep the queue on disk from here on, and pick up the jobs a restart cut off.
 * The scheduler of each source calls this, so a job goes back to the process
 * that polls its source.
 * @param {string[]} sources
 * @param {{ queuePath?: string, queueOwner?: string, isAlive?: (owner: string) => boolean, runJob?: Function }} [deps]
 */
export function resumeCalendarJobs(sources, deps = {}) {
  for (const source of sources) claimSources.add(source);
  if (!disk) {
    disk = openCalendarQueue({
      path: deps.queuePath,
      owner: deps.queueOwner,
      isAlive: deps.isAlive,
      onReset: () => {
        for (const job of live.values()) saveJob(job);
      },
    });
    onDisk((saved) => saved.check(), undefined);
    claimTimer = setInterval(() => claimJobs(deps), CLAIM_MS);
    claimTimer.unref?.();
  }
  claimJobs(deps);
}

/**
 * @param {{ source: string, message: object, calendarOnly?: boolean }} item
 * @param {{ debounceMs?: number, limitRetryMs?: number[], limitGiveUpMs?: number, runJob?: Function, prefetch?: Function, now?: () => Date, skillText?: string, prompt?: Function }} [deps]
 * @returns {boolean} false when this message is already saved
 */
export function enqueueCalendarThread(item, deps = {}) {
  const key = threadKey(item.source, item.message);
  let slot = slots.get(key);
  const job = slot?.job || {
    id: randomUUID(),
    key,
    source: item.source,
    messages: [],
    state: "queued",
    arrivedAt: new Date(),
    limitTries: 0,
    nextAt: 0,
    giveUpAt: 0,
    t3Thread: "",
    cutOffs: 0,
  };
  const row = { ...item, key: savedKey(item.source, item.message) || `none|${randomUUID()}` };
  const added = onDisk(
    (saved) => saved.add(toSave(job), { ...row, message: messageToSave(row.message) }),
    true
  );
  if (!added) return false;
  if (!slot) {
    slot = { job, timer: null };
    slots.set(key, slot);
    live.set(job.id, job);
  }
  job.messages.push(row);
  job.deps = deps;
  if (deps.runJob) job.run = deps.runJob;
  if (slot.timer) clearTimeout(slot.timer);
  const wait = Number.isFinite(deps.debounceMs) ? deps.debounceMs : DEBOUNCE_MS;
  slot.timer = setTimeout(() => {
    slots.delete(key);
    queueJob(job);
  }, wait);
  slot.timer.unref?.();
  return true;
}

/**
 * A message that is already queued, running, or over. The mail filer reads the
 * same mail again on every poll until it can move it.
 * @param {string} source
 * @param {object} message
 */
function alreadySaved(source, message) {
  const key = savedKey(source, message);
  return Boolean(key) && onDisk((saved) => saved.has(key), false);
}

/**
 * @param {string} source
 * @param {object} message
 * @param {object} [deps]
 */
export async function considerCalendarMessage(source, message, deps = {}) {
  if (source === "school-mail" && isStudentSurveySchoolMail(message)) {
    return { ok: true, skipped: "student-survey" };
  }
  if (!rowEligible(source, message)) return { ok: true, skipped: "noise" };
  if (alreadySaved(source, message)) return { ok: true, skipped: "already-queued" };
  let question = CALENDAR_SIGNAL_QUESTION;
  let isYes = calendarSignalYes;
  let calendarOnly = false;
  let answer = deps.calendarAnswer;
  if (answer == null) {
    if (!typesafeConfig().configured && !deps.systemOne) {
      return { ok: false, skipped: "no-key" };
    }
    const run = deps.systemOne || systemOne;
    const result = await run({
      state: buildJevState(source, message),
      questions: { calendar: question },
    });
    answer = result?.answers?.calendar;
  }
  if (!isYes(answer)) return { ok: true, skipped: "no-signal" };
  if (!enqueueCalendarThread({ source, message, calendarOnly }, deps)) {
    return { ok: true, skipped: "already-queued" };
  }
  console.log(`[calendar-on-demand] queued ${threadKey(source, message)}`);
  return { ok: true, queued: true };
}

async function loadSeen(path) {
  if (seenLoaded && path === SEEN_PATH) return;
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    if (raw && typeof raw === "object") {
      for (const [source, keys] of Object.entries(raw)) {
        if (!Array.isArray(keys)) continue;
        const set = memorySeen.get(source) || new Set();
        for (const key of keys) {
          if (key) set.add(String(key));
        }
        memorySeen.set(source, set);
      }
    }
  } catch {
    /* empty on first run */
  }
  if (path === SEEN_PATH) seenLoaded = true;
}

async function persistSeen(path) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [source, set] of memorySeen) {
    out[source] = [...set].slice(-SEEN_MAX);
  }
  await writeFile(path, `${JSON.stringify(out)}\n`, "utf8");
}

/**
 * Classify new rows. Seen keys are remembered so the overlap window does not
 * ask Jev twice.
 * @param {string} source
 * @param {object[]} rows
 * @param {object} [deps]
 */
export async function ingestCalendarRows(source, rows, deps = {}) {
  if (!typesafeConfig().configured && !deps.systemOne && !deps.calendarAnswer) {
    return { ok: false, skipped: "no-key", queued: 0 };
  }
  const path = deps.seenPath || SEEN_PATH;
  if (deps.seenPath) seenLoaded = false;
  await loadSeen(path);
  const set = memorySeen.get(source) || new Set();
  memorySeen.set(source, set);
  /** @type {object[]} */
  const fresh = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!rowEligible(source, row)) continue;
    const key = rowKey(source, row);
    if (!key || set.has(key) || inflight.has(`${source}:${key}`)) continue;
    inflight.add(`${source}:${key}`);
    fresh.push({ row, key });
  }
  let queued = 0;
  let errors = 0;
  for (const item of fresh) {
    try {
      const result = await considerCalendarMessage(source, item.row, deps);
      if (result.queued) queued += 1;
      set.add(item.key);
    } catch (err) {
      errors += 1;
      set.add(item.key);
      console.error(
        "[calendar-on-demand] jev",
        source,
        err instanceof Error ? err.message : err
      );
    } finally {
      inflight.delete(`${source}:${item.key}`);
    }
  }
  if (set.size > SEEN_MAX) {
    const kept = [...set].slice(-SEEN_MAX);
    memorySeen.set(source, new Set(kept));
  }
  // Every mention poll lands here, most with nothing new.
  if (!fresh.length) return { ok: true, scanned: 0, queued: 0, errors: 0 };
  try {
    await persistSeen(path);
  } catch (err) {
    console.error("[calendar-on-demand] seen", err);
  }
  return { ok: true, scanned: fresh.length, queued, errors };
}

/**
 * @param {string} source
 * @param {object[]} rows
 * @param {object} [deps]
 */
export function observeCalendarMessages(source, rows, deps) {
  return ingestCalendarRows(source, rows, deps);
}

async function loadStamp(path) {
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    const lastAt = String(raw?.lastAt || "").trim();
    return { lastAt: Number.isFinite(Date.parse(lastAt)) ? new Date(lastAt).toISOString() : "" };
  } catch {
    return { lastAt: "" };
  }
}

async function saveStamp(path, lastAt) {
  await writeFile(path, `${JSON.stringify({ lastAt }, null, 2)}\n`, "utf8");
}

/**
 * @param {object} [deps]
 */
export async function pollSchoolMailCalendar(deps = {}) {
  if (!typesafeConfig().configured && !deps.systemOne) {
    return { ok: false, skipped: "no-key" };
  }
  const path = deps.statePath || SCHOOL_MAIL_STATE_PATH;
  const now = (deps.now || (() => new Date()))();
  const nowIso = now.toISOString();
  const state = await loadStamp(path);
  if (!state.lastAt) {
    await saveStamp(path, nowIso);
    return { ok: true, skipped: "watermark", queued: 0 };
  }
  const since = new Date(now.getTime() - SCHOOL_MAIL_LOOKBACK_MS).toISOString();
  const fetch =
    deps.fetchSchoolMessages ||
    (await import("./school-mail.js")).fetchSchoolMessages;
  let rows = [];
  try {
    rows = await fetch({ since, max: SCHOOL_MAIL_FETCH_MAX, includeBody: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[calendar-on-demand] school mail", msg);
    return { ok: false, error: msg };
  }
  const result = await ingestCalendarRows("school-mail", rows, deps);
  if (!result.errors) {
    await saveStamp(path, nextObservedStamp(state.lastAt, rows, "received"));
  }
  return { ok: true, ...result };
}

/**
 * @param {object} [deps]
 */
export async function pollTeamsChannelCalendar(deps = {}) {
  if (!typesafeConfig().configured && !deps.systemOne) {
    return { ok: false, skipped: "no-key" };
  }
  const path = deps.statePath || TEAMS_CHANNEL_STATE_PATH;
  const now = (deps.now || (() => new Date()))();
  const nowIso = now.toISOString();
  const state = await loadStamp(path);
  if (!state.lastAt) {
    await saveStamp(path, nowIso);
    return { ok: true, skipped: "watermark", queued: 0 };
  }
  const since = new Date(now.getTime() - TEAMS_CHANNEL_LOOKBACK_MS).toISOString();
  const fetch =
    deps.fetchRecentChannelMessages ||
    (await import("./school-teams.js")).fetchRecentChannelMessages;
  let rows = [];
  try {
    rows = await fetch({ since, max: 40 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const { isTeamsAuthError } = await import("./school-teams.js");
    if (isTeamsAuthError(err)) {
      return { ok: false, skipped: "not-signed-in", error: msg };
    }
    console.error("[calendar-on-demand] teams channels", msg);
    return { ok: false, error: msg };
  }
  const result = await ingestCalendarRows("teams-channel", rows, deps);
  if (!result.errors) {
    await saveStamp(path, nextObservedStamp(state.lastAt, rows, "at"));
  }
  return { ok: true, ...result };
}

export function startSchoolMailCalendarScheduler() {
  if (schoolTimer) return;
  if (!typesafeConfig().configured) {
    console.warn("[calendar-on-demand] TYPESAFE_API_KEY missing; school mail calendar and todo off");
    return;
  }
  resumeCalendarJobs(["school-mail"]);
  const tick = () => {
    if (schoolTicking) return;
    schoolTicking = true;
    pollSchoolMailCalendar()
      .catch((err) => console.error("[calendar-on-demand] school mail poll", err))
      .finally(() => {
        schoolTicking = false;
      });
  };
  schoolTimer = setInterval(tick, SCHOOL_MAIL_POLL_MS);
  schoolTimer.unref?.();
  tick();
}

export function startTeamsChannelCalendarScheduler() {
  if (channelTimer) return;
  if (!typesafeConfig().configured) {
    console.warn("[calendar-on-demand] TYPESAFE_API_KEY missing; Teams channel calendar and todo off");
    return;
  }
  resumeCalendarJobs(["teams-channel"]);
  const tick = () => {
    if (channelTicking) return;
    channelTicking = true;
    pollTeamsChannelCalendar()
      .catch((err) => console.error("[calendar-on-demand] teams channel poll", err))
      .finally(() => {
        channelTicking = false;
      });
  };
  channelTimer = setInterval(tick, TEAMS_CHANNEL_POLL_MS);
  channelTimer.unref?.();
  tick();
}
