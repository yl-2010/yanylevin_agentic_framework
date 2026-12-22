/**
 * Fuzzy match for home dates/todos so nightly actions and chat agents
 * update an existing folder instead of minting a second slug.
 *
 *   node --test server/home-match.test.js
 */

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isFixture, listClassEntriesForRoot } from "./home-data.js";
import { objectDirId, resolveBookkeepingFile } from "./home-onedrive.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_HOME_EMAIL = "you@example.com";

const YEAR_RE = /\b20\d{2}(?:\s*[-/]\s*\d{2,4})?\b/g;
const STOP_TOKENS = new Set([
  "a",
  "an",
  "the",
  "of",
  "to",
  "in",
  "on",
  "at",
  "and",
  "or",
  "for",
  "with",
]);

export function defaultHomeRoot(email = DEFAULT_HOME_EMAIL) {
  return join(REPO_ROOT, "home", email);
}

/**
 * Lowercase, strip year tokens, treat advisor/advisory as one word, singularize.
 * @param {unknown} name
 */
export function normalizeHomeName(name) {
  let s = String(name || "")
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[''`]/g, "");
  s = s.replace(YEAR_RE, " ");
  s = s.replace(/\badvisory\b/g, "advisor");
  s = s.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  return s.split(" ").map(singularizeToken).filter(Boolean).join(" ");
}

function singularizeToken(tok) {
  if (tok.length < 4) return tok;
  if (tok.endsWith("ies") && tok.length > 4) return `${tok.slice(0, -3)}y`;
  if (tok.endsWith("sses")) return tok.slice(0, -2);
  if (/(?:s|x|z|ch|sh)es$/.test(tok) && tok.length > 4) {
    return tok.replace(/es$/, "");
  }
  if (tok.endsWith("s") && !tok.endsWith("ss") && !tok.endsWith("us")) {
    return tok.slice(0, -1);
  }
  return tok;
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
export function namesAreSimilar(a, b) {
  const na = normalizeHomeName(a);
  const nb = normalizeHomeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (shorter.length >= 10 && longer.includes(shorter)) return true;
  const ta = na.split(" ").filter(Boolean);
  const tb = nb.split(" ").filter(Boolean);
  if (!ta.length || !tb.length) return false;
  const setB = new Set(tb);
  const overlap = ta.filter((t) => setB.has(t));
  return (
    overlap.length >= 2 &&
    (overlap.length === ta.length || overlap.length === tb.length)
  );
}

function significantTokens(name) {
  return normalizeHomeName(name)
    .split(" ")
    .filter((t) => t.length >= 4 && !STOP_TOKENS.has(t));
}

export function sharesSignificantToken(a, b) {
  const sa = new Set(significantTokens(a));
  if (!sa.size) return false;
  return significantTokens(b).some((t) => sa.has(t));
}

function normDay(value) {
  const s = String(value || "").trim();
  return s || "";
}

function normTime(value) {
  const s = String(value || "").trim();
  return s || "";
}

function sameParent(a, b) {
  return String(a?.parent || "") === String(b?.parent || "");
}

/**
 * @param {{ parent?: string, date?: string, name?: string, time?: string }} existing
 * @param {{ parent?: string, date?: string, name?: string, time?: string }} candidate
 */
export function isSameHomeDate(existing, candidate) {
  if (!sameParent(existing, candidate)) return false;
  if (!normDay(existing?.date) || normDay(existing.date) !== normDay(candidate?.date)) {
    return false;
  }
  if (namesAreSimilar(existing?.name, candidate?.name)) return true;
  const t1 = normTime(existing?.time);
  const t2 = normTime(candidate?.time);
  return Boolean(t1 && t1 === t2 && sharesSignificantToken(existing?.name, candidate?.name));
}

/**
 * @param {{ parent?: string, dueDate?: string, name?: string, dueTime?: string }} existing
 * @param {{ parent?: string, dueDate?: string, name?: string, dueTime?: string }} candidate
 */
export function isSameHomeTodo(existing, candidate) {
  if (!sameParent(existing, candidate)) return false;
  if (normDay(existing?.dueDate) !== normDay(candidate?.dueDate)) return false;
  if (namesAreSimilar(existing?.name, candidate?.name)) return true;
  const t1 = normTime(existing?.dueTime);
  const t2 = normTime(candidate?.dueTime);
  return Boolean(t1 && t1 === t2 && sharesSignificantToken(existing?.name, candidate?.name));
}

/**
 * @template T
 * @param {T} candidate
 * @param {T[]} existing
 * @param {(a: T, b: T) => boolean} same
 * @returns {T|null}
 */
export function findMatch(candidate, existing, same) {
  const list = Array.isArray(existing) ? existing : [];
  return list.find((row) => same(row, candidate)) || null;
}

export function findMatchingDate(candidate, existing) {
  return findMatch(candidate, existing, isSameHomeDate);
}

export function findMatchingTodo(candidate, existing) {
  return findMatch(candidate, existing, isSameHomeTodo);
}

async function listDirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(
        (e) =>
          e.isDirectory() &&
          !e.name.startsWith(".") &&
          !e.name.startsWith("_example")
      )
      .map((e) => e.name);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

async function listObjectDirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(
        (e) =>
          e.isDirectory() &&
          objectDirId(e.name) &&
          !e.name.startsWith("_example")
      )
      .map((e) => e.name);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Each row's path is the folder on disk: relative to the home folder when it is
 * inside it, otherwise absolute. A job writes to that path, so it must be real.
 * @param {string} userRoot
 * @param {string} parentDir
 * @param {string} fileName
 * @param {string} parent
 */
async function loadObjects(userRoot, parentDir, fileName, parent) {
  const names = await listObjectDirs(parentDir);
  /** @type {Map<string, string>} */
  const dirById = new Map();
  for (const dirName of names) {
    const id = objectDirId(dirName);
    if (!id) continue;
    const prev = dirById.get(id);
    if (!prev || !dirName.startsWith(".")) dirById.set(id, dirName);
  }
  /** @type {object[]} */
  const out = [];
  for (const [id, dirName] of dirById) {
    const jsonPath = await resolveBookkeepingFile(
      join(parentDir, dirName),
      fileName
    );
    const props = jsonPath ? await readJson(jsonPath) : null;
    if (!props || typeof props !== "object") continue;
    const dir = join(parentDir, dirName);
    const inHome = relative(userRoot, dir);
    const item = { id, ...props };
    if (isFixture(item) || isFixture({ id })) continue;
    out.push({
      id,
      name: String(props.name || id),
      parent,
      path: inHome.startsWith("..") ? dir : inHome,
      date: typeof props.date === "string" ? props.date : "",
      time: typeof props.time === "string" ? props.time : "",
      dueDate: typeof props.dueDate === "string" ? props.dueDate : "",
      dueTime: typeof props.dueTime === "string" ? props.dueTime : "",
      done: props.done === true,
    });
  }
  return out;
}

function compareByDayThenPath(a, b, dayKey) {
  const da = normDay(a[dayKey]) || "9999-99-99";
  const db = normDay(b[dayKey]) || "9999-99-99";
  if (da !== db) return da.localeCompare(db);
  return String(a.path).localeCompare(String(b.path));
}

function formatLine(row, dayKey, timeKey) {
  const day = normDay(row[dayKey]) || "undated";
  const time = normTime(row[timeKey]) || "--";
  return `${day} ${time} "${row.name}" ${row.parent} ${row.path}`;
}

/**
 * Compact prompt block of existing non-fixture dates and open todos.
 * @param {string} [userRoot]
 */
function mergeUniqueById(existing, incoming) {
  const seen = new Set(existing.map((row) => row.id));
  const out = [...existing];
  for (const row of incoming) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/**
 * @param {string} [userRoot]
 * @param {{ since?: string, projects?: { id: string, dir: string }[] }} [opts]
 *   since: leave older dates and older class todos out of the text. Canvas keeps
 *   finished work, so those lists are long. projects: folders outside the home
 *   folder, which is where all of Yan's projects are.
 */
export async function loadHomeActionIndex(userRoot = defaultHomeRoot(), opts = {}) {
  let dates = [
    ...(await loadObjects(userRoot, join(userRoot, "dates"), "date.json", "user-level")),
  ];
  let todos = [
    ...(await loadObjects(userRoot, join(userRoot, "todos"), "todo.json", "user-level")),
  ];

  for (const entry of await listClassEntriesForRoot(userRoot)) {
    const parent = `class:${entry.id}`;
    const classFolder = entry.classFolder || entry.objectDir;
    dates = mergeUniqueById(
      dates,
      await loadObjects(userRoot, classFolder, "date.json", parent)
    );
    dates = mergeUniqueById(
      dates,
      await loadObjects(userRoot, join(entry.objectDir, "dates"), "date.json", parent)
    );
    todos = mergeUniqueById(
      todos,
      await loadObjects(userRoot, classFolder, "todo.json", parent)
    );
    todos = mergeUniqueById(
      todos,
      await loadObjects(userRoot, join(entry.objectDir, "todos"), "todo.json", parent)
    );
  }

  const projects = (await listDirs(join(userRoot, "projects"))).map((id) => ({
    id,
    dir: join(userRoot, "projects", id),
  }));
  for (const { id, dir } of [...projects, ...(opts.projects || [])]) {
    const parent = `project:${id}`;
    dates.push(...(await loadObjects(userRoot, join(dir, "dates"), "date.json", parent)));
    todos.push(...(await loadObjects(userRoot, join(dir, "todos"), "todo.json", parent)));
  }

  dates.sort((a, b) => compareByDayThenPath(a, b, "date"));
  const openTodos = todos
    .filter((t) => !t.done)
    .sort((a, b) => compareByDayThenPath(a, b, "dueDate"));

  const deletedMarkdown = await loadDeletedMarkdown(userRoot);
  const deletedBlock = formatDeletedBlock(deletedMarkdown);
  const current = (row, dayKey) => {
    const day = normDay(row[dayKey]);
    return !opts.since || !day || day >= opts.since;
  };
  const listedDates = dates.filter((row) => current(row, "date"));
  const listedTodos = openTodos.filter(
    (row) =>
      !(opts.since && /-daily-briefing$/.test(row.id)) &&
      (current(row, "dueDate") || !row.parent.startsWith("class:"))
  );

  return {
    dates,
    todos: openTodos,
    deletedMarkdown,
    text: [formatHomeActionIndex(listedDates, listedTodos), deletedBlock]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/**
 * Raw `deleted.md` at the user home root, or "" if missing/empty.
 * @param {string} [userRoot]
 */
export async function loadDeletedMarkdown(userRoot = defaultHomeRoot()) {
  try {
    const text = await readFile(join(userRoot, "deleted.md"), "utf8");
    return String(text || "").trim();
  } catch (err) {
    if (err?.code === "ENOENT") return "";
    throw err;
  }
}

const CALENDAR_ROW = /^\s*-\s+deleted\s[^|]*\|\s*calendar\s*\|/i;

/** The day a deleted.md row was for, or "" when it names none. */
function rowDay(line) {
  return line.match(/\|\s*on\s+(\d{4}-\d{2}-\d{2})/i)?.[1] || "";
}

/**
 * Prompt block for nightly jobs: the rows, without the file's own intro.
 * Empty string when there is no list. Matching is judgement, not a keyed
 * date/time equality check.
 * @param {string} [deletedMarkdown]
 * @param {{ calendar?: boolean, now?: Date }} [opts] calendar false leaves out
 *   the Apple Calendar rows, for a job that does not write Apple Calendar. A
 *   calendar row whose day is over is always left out. No job writes past events.
 */
export function formatDeletedBlock(deletedMarkdown, opts = {}) {
  const withCalendar = opts.calendar !== false;
  const from = new Date((opts.now || new Date()).getTime() - 2 * 24 * 3600_000).toISOString().slice(0, 10);
  const rows = String(deletedMarkdown || "")
    .split("\n")
    .filter((line) => /^\s*-\s/.test(line))
    .filter((line) => {
      if (!CALENDAR_ROW.test(line)) return true;
      const day = rowDay(line);
      return withCalendar && (!day || day >= from);
    });
  if (!rows.length) return "";
  const rule = [
    "Manually deleted objects (deleted.md). Do not recreate a date or todo that looks like one of these. Judgement, not exact date/time: the same event in the same year counts even if the name differs a little. Do not write update <gone-path>. Next year's occurrence is allowed.",
  ];
  if (withCalendar) {
    rule.push(
      "For an Apple Calendar event, skip only an identical one: a similar title and the same start, end, location, and link. A new time, place, or link is a new event. Only calendar rows from yesterday on are listed. Their links are in /Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.education/calendar/deleted-events.jsonl."
    );
  }
  return `${rule.join(" ")}\n${rows.join("\n")}`;
}

/**
 * @param {object[]} dates
 * @param {object[]} todos
 */
export function formatHomeActionIndex(dates, todos) {
  const dateLines = (dates || []).map((row) => `- ${formatLine(row, "date", "time")}`);
  const todoLines = (todos || []).map((row) => `- ${formatLine(row, "dueDate", "dueTime")}`);
  return [
    "Home dates. Same parent + date + similar name means update that folder, never a new slug.",
    dateLines.length ? dateLines.join("\n") : "None",
    "Open home todos. Same parent + dueDate + similar name means update that folder, never a second copy unless Yan asked for one.",
    todoLines.length ? todoLines.join("\n") : "None",
  ].join("\n");
}
