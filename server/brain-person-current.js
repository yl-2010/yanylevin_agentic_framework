// Rewrites a teacher's current class on the person card from Canvas and
// class.json. No model. A second pass lists cards whose timeline is newer
// than current_as_of so the nightly entities run can fold those lines in.

import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BRAIN_ROOT,
  REPO_ROOT,
  listEntities,
  parseFrontmatter,
  serializeFrontmatter,
  splitTimeline,
} from "./brain-lib.js";
import {
  classPeriodOnDate,
  effectiveTrimesterForVisibility,
  isClassInSeasonToday,
  listClassEntriesForRoot,
  scheduleTodayKey,
  trimesterForDate,
} from "./home-data.js";
import { resolveBookkeepingFile } from "./home-onedrive.js";
import { YAN_HOME_DIR } from "./onedrive-projects.js";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PERSON_CURRENT_FILE = "person-current.json";

const CLASS_ALIASES = {
  "american-literature": ["american literature", "am lit", "american lit"],
  "us-history": ["united states history", "us history"],
  "advanced-calculus": ["advanced calculus", "adv calc"],
  physics: ["physics"],
  "spanish-4": ["spanish 4"],
  "advanced-programming-ai-ml": ["adv prog: ai & ml", "adv prog: ai and ml", "ai & ml"],
  "advanced-programming-emergent-topics": ["adv prog: topics", "emergent topics"],
  "data-science-1": ["data science 1", "data science", "data sci"],
  "pe-yoga": ["p.e. yoga", "yoga"],
};

const DRIFT_SKIP = new Set([
  "school",
  "outlook",
  "imessage",
  "correction",
  "teacher",
  "period",
  "canvas",
  "winter",
  "spring",
  "summer",
  "trimester",
]);

export function foldText(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function termOnDate(dateKey, schedule) {
  return trimesterForDate(dateKey, schedule) || effectiveTrimesterForVisibility(dateKey, schedule);
}

export function termLabel(term, schedule) {
  const range = schedule?.trimesters?.[term];
  const start = String(range?.start || "");
  const end = String(range?.end || start);
  if (!/^\d{4}/.test(start)) return term || "";
  const y1 = start.slice(0, 4);
  const y2 = end.slice(0, 4);
  const span = y2 && y2 !== y1 ? `${y1}-${y2.slice(2)}` : y1;
  return `${term} ${span}`;
}

export function classAliases(classId, className) {
  const extra = CLASS_ALIASES[classId] || [];
  const name = foldText(className);
  return [...new Set([name, ...extra.map(foldText)].filter((item) => item.length >= 3))];
}

export function parseTeachers(syllabus) {
  const flat = String(syllabus || "").replace(/\s+/g, " ").trim();
  const blob = flat.match(
    /Teachers?:\s*(.+?)(?=\s+Academic Discipline|\s+Grade Level|\s+Trimester:|\s+Course Description|$)/i,
  );
  if (!blob) return [];
  const text = blob[1];
  const emails = [...text.matchAll(/([a-z0-9._+-]+@eastsideprep\.org)/gi)];
  return emails.map((match, index) => {
    const from = index === 0 ? 0 : emails[index - 1].index + emails[index - 1][0].length;
    const preface = text.slice(from, match.index);
    return {
      name: teacherName(preface),
      email: match[1].toLowerCase(),
      periods: extractPeriods(preface),
    };
  }).filter((teacher) => teacher.name && teacher.email);
}

function teacherName(preface) {
  return preface
    .replace(/\(.*?\)/g, " ")
    .replace(/[()]/g, " ")
    .replace(/Periods?\s+(?:[A-H]\s*\|\s*)+[A-H]/gi, " ")
    .replace(/\b(Teacher|Email|Periods?)\b/gi, " ")
    .replace(/[:|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPeriods(preface) {
  const chunks = [...preface.matchAll(/\(([^)]*)\)/g)].map((match) => match[1]);
  for (const chunk of chunks) {
    const letters = periodLetters(chunk);
    if (letters.length) return letters;
  }
  const bars = preface.match(/Periods?\s+((?:[A-H]\s*\|\s*)+[A-H])/i);
  if (bars) return periodLetters(bars[1]);
  return [];
}

function periodLetters(text) {
  const cleaned = String(text || "").replace(/periods?/gi, " ");
  const letters = [...cleaned.matchAll(/\b([A-H])\b/g)].map((match) => match[1]);
  if (!letters.length) return [];
  const residue = cleaned
    .replace(/\b[A-H]\b/g, " ")
    .replace(/[^a-z]/gi, "");
  if (residue.length) return [];
  return [...new Set(letters)];
}

export function courseTerm(name) {
  const match = String(name || "").match(/\((Fall|Winter|Spring)\)/i);
  return match ? match[1].toLowerCase() : null;
}

export function courseIdFromLink(link) {
  const match = String(link || "").match(/courses\/(\d+)/);
  return match ? Number(match[1]) : null;
}

export function teachersForPeriod(teachers, period) {
  const letter = String(period || "").trim().toUpperCase();
  const list = teachers || [];
  if (!letter || !list.length) return [];
  const dated = list.filter((teacher) => teacher.periods.length);
  if (!dated.length) return list.length === 1 ? list : [];
  return dated.filter((teacher) => teacher.periods.includes(letter));
}

export function identityLineForClass(schoolText, aliases, term) {
  const wanted = (aliases || []).map(foldText).filter(Boolean).sort((a, b) => b.length - a.length);
  const hits = [];
  for (const line of String(schoolText || "").split("\n")) {
    const low = foldText(line);
    const alias = wanted.find((item) => low.includes(item));
    if (!alias) continue;
    hits.push({ line, alias, termHit: term ? low.includes(term) : false });
  }
  const termed = hits.filter((hit) => hit.termHit);
  const pool = termed.length ? termed : hits;
  pool.sort((a, b) => b.alias.length - a.alias.length);
  return pool[0]?.line || "";
}

export function nameOnLine(name, line) {
  const tokens = foldText(name)
    .replace(/^dr\.?\s+/, "")
    .split(/\s+/)
    .filter((token) => token.length >= 4);
  const low = foldText(line);
  return tokens.some((token) => low.includes(token));
}

export function pickTeacher(candidates, line) {
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0];
  if (!line) return null;
  const hits = candidates.filter((teacher) => nameOnLine(teacher.name, line));
  return hits.length === 1 ? hits[0] : null;
}

export function roomNear(line, alias) {
  const low = foldText(line);
  const at = low.indexOf(foldText(alias));
  if (at < 0) return "";
  const slice = line.slice(at, at + alias.length + 70);
  const match = slice.match(/\b([A-Z]{2,5})-(\d{3}[A-Z]?)\b/);
  return match ? `${match[1]}-${match[2]}` : "";
}

function summaryOf(body) {
  const lines = String(body || "").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("> ")) {
      start = i;
      break;
    }
  }
  if (start < 0) return { summary: "", start: -1, end: -1, lines };
  let end = start;
  while (end < lines.length && (lines[end].startsWith("> ") || lines[end] === ">")) end += 1;
  const summary = lines.slice(start, end).map((line) => line.replace(/^>\s?/, "")).join(" ");
  return { summary, start, end, lines };
}

function standingHasCurrent(body, alias, term) {
  const match = String(body || "").match(/^Current \([^)]*\):.*$/m);
  if (!match) return false;
  const low = foldText(match[0]);
  return low.includes(foldText(alias)) && low.includes(term);
}

export function alreadyCurrent(text, fields, assignment) {
  const alias = assignment.aliases[0];
  const term = assignment.term;
  const relationship = foldText(fields?.relationship || "");
  const { summary } = summaryOf(text);
  const lowSummary = foldText(summary);
  return (
    relationship.includes(foldText(alias)) &&
    relationship.includes(term) &&
    lowSummary.includes(foldText(alias)) &&
    lowSummary.includes(term) &&
    standingHasCurrent(text, alias, term)
  );
}

function relationshipWith(relationship, clause, alias, term) {
  const current = String(relationship || "").trim();
  const low = foldText(current);
  if (low.includes(foldText(alias)) && low.includes(term)) return current;
  const match = current.match(/^(.*)\(([^)]*)\)\s*$/);
  if (!match) return `${current} (${clause})`.trim();
  const prefix = match[1].trim();
  const inner = match[2].trim();
  const next = inner ? `${clause}; ${inner}` : clause;
  return `${prefix} (${next})`;
}

function summaryWith(summary, sentence, alias, term) {
  const low = foldText(summary);
  if (low.includes(foldText(alias)) && low.includes(term)) return summary;
  if (!summary) return sentence;
  return `${sentence} ${summary}`;
}

function currentLine(assignment) {
  const room = assignment.room ? `, ${assignment.room}` : "";
  return `Current (${assignment.label}): ${assignment.className}, period ${assignment.period}${room}.`;
}

function sentenceFor(assignment) {
  const room = assignment.room ? `, ${assignment.room}` : "";
  return `Yan's ${assignment.className} teacher (${assignment.label}, period ${assignment.period}${room}).`;
}

function clauseFor(assignment) {
  return `${assignment.className}, ${assignment.term} ${assignment.period}`;
}

function upsertCurrent(body, line) {
  if (/^Current \([^)]*\):.*$/m.test(body)) return body.replace(/^Current \([^)]*\):.*$/m, line);
  const marker = "## Standing";
  const at = body.indexOf(marker);
  if (at < 0) return `${body.trim()}\n\n## Standing\n\n${line}\n`;
  const after = body.indexOf("\n", at);
  const rest = body.slice(after + 1).replace(/^\n+/, "");
  return `${body.slice(0, after + 1)}\n${line}\n\n${rest}`;
}

function upsertSummary(body, sentence, alias, term) {
  const parts = summaryOf(body);
  const next = summaryWith(parts.summary, sentence, alias, term);
  if (parts.start < 0) {
    const trimmed = body.replace(/^\n+/, "");
    return `> ${next}\n\n${trimmed}`;
  }
  const lines = parts.lines.slice();
  lines.splice(parts.start, parts.end - parts.start, `> ${next}`);
  return lines.join("\n");
}

export function timelineHas(body, assignment) {
  const { timeline } = splitTimeline(body);
  const low = foldText(timeline);
  return low.includes(foldText(assignment.aliases[0])) && low.includes(assignment.term);
}

function appendTimeline(body, line) {
  const { truth, timeline } = splitTimeline(body);
  let tail = timeline || "\n## Timeline\n";
  if (!/## Timeline/.test(tail)) tail = `\n## Timeline\n${tail}`;
  if (!tail.endsWith("\n")) tail += "\n";
  const next = `${truth.replace(/\s*$/, "\n")}<!-- timeline -->${tail.startsWith("\n") ? tail : `\n${tail}`}${line}\n`;
  return next;
}

export function patchCard(text, fields, assignments) {
  let body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  let relationship = fields.relationship || "";
  const pending = assignments.filter(
    (item) => !alreadyCurrent(body, { ...fields, relationship }, item),
  );
  if (!pending.length) return null;
  for (const item of assignments) {
    relationship = relationshipWith(relationship, clauseFor(item), item.aliases[0], item.term);
    body = upsertSummary(body, sentenceFor(item), item.aliases[0], item.term);
  }
  body = upsertCurrent(body, assignments.map(currentLine).join(" "));
  for (const item of pending) {
    if (timelineHas(body, item)) continue;
    const room = item.room ? `, ${item.room}` : "";
    const fact = `- ${item.started} | ${item.label}: Yan's ${item.className} teacher, period ${item.period}${room}. [canvas]`;
    body = appendTimeline(body, fact);
  }
  return { relationship, body };
}

export function scheduleBullet(assignment) {
  const room = assignment.room ? `, ${assignment.room}` : "";
  return `- ${assignment.label}: ${assignment.className}, period ${assignment.period}${room}.`;
}

export function upsertSchedule(text, assignment) {
  const bullet = scheduleBullet(assignment);
  const key = foldText(assignment.className);
  const lines = String(text || "# Schedule\n").split("\n");
  let found = false;
  const next = lines.map((line) => {
    if (line.startsWith("-") && foldText(line).includes(key)) {
      found = true;
      return bullet;
    }
    return line;
  });
  if (!found) {
    if (next.length && next[next.length - 1] !== "") next.push(bullet);
    else next.push(bullet);
  }
  return `${next.join("\n").replace(/\n*$/, "")}\n`;
}

export function fingerprintOf(rows) {
  return rows
    .map((row) =>
      [row.classId, row.term, row.email, row.period, row.room || "", row.slug].join("|"),
    )
    .sort()
    .join("\n");
}

function distinctive(fact) {
  return foldText(fact)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 6 && !DRIFT_SKIP.has(word));
}

export function timelineDrift(fields, body) {
  const asOf = String(fields?.current_as_of || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return [];
  const { truth, timeline } = splitTimeline(body);
  const current = foldText(`${fields?.relationship || ""}\n${truth}`);
  const facts = [];
  for (const line of String(timeline || "").split("\n")) {
    const match = line.match(/^- (\d{4}-\d{2}-\d{2}) \| (.+)$/);
    if (!match || match[1] <= asOf) continue;
    if (/\[canvas\]/i.test(match[2]) || /^\s*correction:/i.test(match[2])) continue;
    const words = distinctive(match[2]);
    if (words.length < 2) continue;
    const hits = words.filter((word) => current.includes(word)).length;
    if (hits * 2 >= words.length) continue;
    facts.push(`${match[1]} ${match[2].slice(0, 180)}`);
  }
  return facts.slice(0, 3);
}

export function slugsInDigest(digest) {
  const text = String(digest || "");
  const start = text.indexOf("## Entities that appeared");
  if (start < 0) return new Set();
  const slugs = new Set();
  for (const line of text.slice(start).split("\n").slice(1)) {
    if (line.startsWith("## ")) break;
    const match = line.match(/\b(?:people\/)?([a-z0-9]+(?:-[a-z0-9]+)+)\b/);
    if (match) slugs.add(match[1]);
  }
  return slugs;
}

export function selectDrift(entries, digestSlugs, limit = 8) {
  const skip = digestSlugs || new Set();
  return (entries || [])
    .filter((entry) => entry?.slug && entry.facts?.length && !skip.has(entry.slug))
    .sort((a, b) => String(a.currentAsOf).localeCompare(String(b.currentAsOf)))
    .slice(0, limit);
}

export function formatDriftPrompt(entries) {
  const rows = entries || [];
  if (!rows.length) return "";
  return [
    "Also refresh these cards. A timeline line is newer than current_as_of and the current-state block does not mention it. Rewrite only relationship, the one-line summary, and the opening of Standing. Do not open dumps. Do not delete a Current class line.",
    ...rows.map((row) => `- ${row.slug}: ${row.facts.join(" | ")}`),
  ].join("\n");
}

function personEmail(entity, email) {
  const wanted = email.toLowerCase();
  const listed = Array.isArray(entity.fields?.emails) ? entity.fields.emails : [];
  if (listed.some((item) => String(item).toLowerCase() === wanted)) return true;
  return String(entity.fields?.contacts_raw || "").toLowerCase().includes(wanted);
}

export function personByName(people, teacherName) {
  const tokens = foldText(teacherName)
    .replace(/^dr\.?\s+/, "")
    .split(/\s+/)
    .filter((token) => token.length >= 4);
  if (!tokens.length) return null;
  const hits = (people || []).filter((entity) => {
    const blob = foldText(
      [entity.fields?.name, ...(Array.isArray(entity.fields?.aliases) ? entity.fields.aliases : [])].join(" "),
    );
    return tokens.every((token) => blob.includes(token));
  });
  return hits.length === 1 ? hits[0] : null;
}

function stampFields(fields, today) {
  const next = {};
  let stamped = false;
  const put = () => {
    if (stamped) return;
    next.current_as_of = today;
    next.last_edited = today;
    stamped = true;
  };
  for (const [key, value] of Object.entries(fields || {})) {
    if (key === "last_touched" || key === "last_edited" || key === "current_as_of") {
      put();
      continue;
    }
    next[key] = value;
  }
  put();
  next.relationship = fields.relationship;
  return next;
}

export function chooseAssignments({
  classes,
  courses,
  courseMap,
  schedule,
  schoolText,
  people,
  dateKey,
}) {
  const term = termOnDate(dateKey, schedule);
  if (!term) return { term, rows: [], skipped: ["no trimester"] };
  const byId = new Map((courses || []).map((course) => [Number(course.id), course]));
  const skipped = [];
  const rows = [];
  for (const cls of classes || []) {
    if (!cls?.id || String(cls.id).startsWith("project:")) continue;
    if (!isClassInSeasonToday(cls, dateKey, schedule)) continue;
    const mapped = Object.entries(courseMap || {})
      .filter(([, value]) => value === cls.id)
      .map(([id]) => byId.get(Number(id)))
      .filter(Boolean);
    const linked = byId.get(courseIdFromLink(cls.canvasLink));
    const named = mapped.filter((course) => courseTerm(course.name) === term);
    const course = (linked && mapped.some((item) => item.id === linked.id) && linked) || named[0] || (mapped.length === 1 ? mapped[0] : null);
    if (!course?.syllabus) {
      skipped.push(`${cls.id}: no syllabus`);
      continue;
    }
    const period = classPeriodOnDate(cls, dateKey, schedule);
    const teachers = teachersForPeriod(parseTeachers(course.syllabus), period);
    if (!teachers.length) {
      skipped.push(`${cls.id}: no teacher for period ${period || "?"}`);
      continue;
    }
    const aliases = classAliases(cls.id, cls.name);
    const line = identityLineForClass(schoolText, aliases, term);
    const teacher = pickTeacher(teachers, line);
    if (!teacher) {
      skipped.push(`${cls.id}: ${teachers.map((item) => item.email).join(", ")} ambiguous`);
      continue;
    }
    let person = (people || []).find((entity) => personEmail(entity, teacher.email));
    let addEmail = false;
    if (!person) {
      person = personByName(people, teacher.name);
      addEmail = Boolean(person);
    }
    if (!person) {
      skipped.push(`${cls.id}: no card for ${teacher.email}`);
      continue;
    }
    const alias = aliases.slice().sort((a, b) => b.length - a.length).find((item) => foldText(line).includes(item)) || aliases[0];
    rows.push({
      classId: cls.id,
      className: cls.name || cls.id,
      term,
      label: termLabel(term, schedule),
      started: schedule?.trimesters?.[term]?.start || dateKey,
      period,
      email: teacher.email,
      slug: person.id.replace(/^people\//, ""),
      person,
      room: roomNear(line, alias),
      aliases,
      addEmail: addEmail ? teacher.email : "",
    });
  }
  return { term, rows, skipped };
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function collectDrift(people) {
  const drift = [];
  for (const person of people || []) {
    if (person.kind && person.kind !== "person") continue;
    const facts = timelineDrift(person.fields, person.body || "");
    if (!facts.length) continue;
    drift.push({
      slug: person.id.replace(/^people\//, ""),
      currentAsOf: String(person.fields?.current_as_of || ""),
      facts,
    });
  }
  return drift;
}

async function loadClasses(homeRoot) {
  const entries = await listClassEntriesForRoot(homeRoot);
  const classes = [];
  for (const entry of entries) {
    const classPath = await resolveBookkeepingFile(entry.objectDir, "class.json");
    if (!classPath) continue;
    try {
      const props = JSON.parse(await readFile(classPath, "utf8"));
      classes.push(props);
    } catch {
      /* skip a class the disk would not read */
    }
  }
  return classes;
}

export async function runPersonCurrent(opts = {}) {
  const brainRoot = opts.brainRoot || BRAIN_ROOT;
  const homeRoot = opts.homeRoot || YAN_HOME_DIR;
  const write = opts.write !== false;
  const schedule = opts.schedule || JSON.parse(await readFile(path.join(homeRoot, "schedule.json"), "utf8"));
  const dateKey = opts.dateKey || scheduleTodayKey(schedule);
  const snapshot = opts.snapshot || JSON.parse(await readFile(path.join(homeRoot, ".canvas", "snapshot.json"), "utf8"));
  const courseMap = opts.courseMap || JSON.parse(await readFile(path.join(homeRoot, ".canvas", "course-map.json"), "utf8"));
  const classes = opts.classes || (await loadClasses(homeRoot));
  let schoolText = opts.schoolText;
  if (schoolText == null) {
    try {
      schoolText = await readFile(path.join(brainRoot, "identity-school.md"), "utf8");
    } catch {
      schoolText = "";
    }
  }
  const listed = opts.people || listEntities().entities.filter((entity) => entity.kind === "person");
  const { rows, skipped } = chooseAssignments({
    classes,
    courses: snapshot.courses || [],
    courseMap,
    schedule,
    schoolText,
    people: listed,
    dateKey,
  });
  const fingerprint = fingerprintOf(rows);
  const statePath = path.join(brainRoot, PERSON_CURRENT_FILE);
  const previous = readState(statePath);
  const bySlug = new Map();
  for (const row of rows) {
    const list = bySlug.get(row.slug) || [];
    list.push(row);
    bySlug.set(row.slug, list);
  }
  const planned = [];
  for (const [slug, assignments] of bySlug) {
    const person = assignments[0].person;
    const full = person.filePath ? fs.readFileSync(person.filePath, "utf8") : person.body || "";
    const fields = person.fields || parseFrontmatter(full).fields || {};
    if (patchCard(full.includes("---\n") ? full : `---\nrelationship: ${fields.relationship || ""}\n---\n${full}`, fields, assignments)) {
      planned.push(slug);
    }
  }
  const changed = [];
  if (write && fingerprint !== previous.fingerprint) {
    for (const [slug, assignments] of bySlug) {
      const person = assignments[0].person;
      const cardPath = person.filePath || path.join(brainRoot, "people", slug, "person.md");
      const full = fs.readFileSync(cardPath, "utf8");
      const parsed = parseFrontmatter(full);
      const patched = patchCard(full, parsed.fields, assignments);
      if (!patched) continue;
      const fields = stampFields({ ...parsed.fields, relationship: patched.relationship }, dateKey);
      const emails = Array.isArray(fields.emails) ? fields.emails.map((item) => String(item)) : [];
      for (const item of assignments) {
        if (!item.addEmail) continue;
        if (emails.some((email) => email.toLowerCase() === item.addEmail)) continue;
        emails.push(item.addEmail);
      }
      if (emails.length) fields.emails = emails;
      const body = patched.body.replace(/^\n+/, "");
      const next = `${serializeFrontmatter(fields)}\n${body.endsWith("\n") ? body : `${body}\n`}`;
      await mkdir(path.dirname(cardPath), { recursive: true });
      await writeFile(cardPath, next);
      const schedulePath = path.join(path.dirname(cardPath), "schedule.md");
      let scheduleText = "";
      try {
        scheduleText = await readFile(schedulePath, "utf8");
      } catch {
        scheduleText = "";
      }
      let nextSchedule = scheduleText;
      for (const item of assignments) nextSchedule = upsertSchedule(nextSchedule, item);
      if (nextSchedule !== scheduleText) await writeFile(schedulePath, nextSchedule);
      changed.push(slug);
    }
    if (changed.length && brainRoot === BRAIN_ROOT) {
      await execFileAsync(process.execPath, [path.join(HERE, "brain-graph.js")], {
        cwd: REPO_ROOT,
        env: { ...process.env, BRAIN_ROOT: brainRoot },
      });
    }
  }
  const peopleForDrift =
    changed.length && brainRoot === BRAIN_ROOT
      ? listEntities().entities.filter((entity) => entity.kind === "person")
      : listed;
  const drift = collectDrift(peopleForDrift);
  if (write) {
    const nextState = `${JSON.stringify({ fingerprint, drift, dateKey }, null, 2)}\n`;
    const prevState = fs.existsSync(statePath) ? fs.readFileSync(statePath, "utf8") : "";
    if (nextState !== prevState) await writeFile(statePath, nextState);
  }
  return {
    dateKey,
    fingerprint,
    changed: write ? changed : planned,
    skipped,
    drift: drift.length,
    unchanged: fingerprint === previous.fingerprint,
  };
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const write = !process.argv.includes("--dry-run");
  runPersonCurrent({ write })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
