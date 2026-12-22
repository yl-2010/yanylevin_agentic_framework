/**
 * Tags billing rows from Cursor agent transcripts on this Mac.
 * The transcript folder name is the billing conversation id.
 * The MacBook collector posts its own transcript tags to the Studio.
 * Billing neither Mac can tag follows UNTRACED in usage-log.js.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { createJsonlTail } from "./jsonl-tail.js";
import { KNOWN_PEOPLE, personFromEmail, USAGE_DIR, usageLiveDir, usageRowFiles } from "./usage-log.js";

export const PROJECTS = join(homedir(), ".cursor", "projects");
/** Fold the delta into the main index past this size. That rewrites the whole index. */
const DELTA_MAX_BYTES = 4 * 1024 * 1024;
const PROMPT_MAX = 6000;
const READ_MAX = 80_000;
const TAG_VERSION = 6;

const FROM_PERSON = new RegExp(`\\bFrom (${KNOWN_PEOPLE.join("|")})\\b`);

const AGENT_RULES = [
  [/life-state skill/i, "life-state"],
  [/short chat list title/i, "chat-title"],
  [/JYPE agent/i, "jype-agent"],
  [/Personal Agent for yanylevin/i, "personal-agent"],
  [/brain extraction/i, "brain-extract"],
  [/calendar-on-demand/i, "calendar-on-demand"],
  [/personal-canvas[\s\S]{0,120}hourly pass/i, "canvas-hourly"],
  [/personal-canvas[\s\S]{0,120}new assignment pass/i, "canvas-assignment"],
  [/personal-canvas/i, "canvas-nightly"],
  [/location-history skill/i, "location-compose"],
  [/health-takeaways skill/i, "health-takeaways"],
  [/home-agent skill/i, "home-agent"],
  [/Daily Briefing/i, "daily-briefing"],
  [/agent-recap skill/i, "agent-recap"],
  [/daily-news skill/i, "daily-briefing"],
  [/chat-title-refresh/i, "chat-title-refresh"],
  [/nightly-fact-check|fact-check skill/i, "fact-check"],
  [/health-brain skill/i, "health-brain"],
  [/location-brain skill/i, "location-brain"],
  [/nightly-lint skill/i, "nightly-lint"],
  [/nightly-actions skill/i, "nightly-actions"],
  [/context-synthesis skill/i, "context-synthesis"],
  [/location-enrichment skill/i, "location-enrichment"],
  [/life-state-cleanup/i, "life-state-cleanup"],
  [/glossary-seed/i, "glossary-seed"],
  [/fitness-agent/i, "fitness-agent"],
  [/health-history/i, "health-history"],
];

/** @type {Promise<Map<string, object>|null>} */
let refreshing = null;
let refreshedAt = 0;

/**
 * @param {string} text
 * @param {string} repo
 * @param {string} [fallbackPerson]
 */
export function classifyLocalPrompt(text, repo, fallbackPerson = "Yan") {
  const raw = String(text || "");
  let kind = "cursor-desktop";
  let agent = false;
  for (const [pattern, name] of AGENT_RULES) {
    if (pattern.test(raw)) {
      kind = name;
      agent = true;
      break;
    }
  }
  const from = raw.match(FROM_PERSON);
  let person = from ? from[1] : "";
  if (!person) {
    const signed = raw.match(/Signed-in user(?: email)?:\s*([^\s(]+)/);
    if (signed) {
      const email = signed[1].replace(/[),]+$/g, "");
      if (email.includes("@")) person = personFromEmail(email);
    }
  }
  if (!person || person === "Other") person = fallbackPerson || "Yan";
  if (kind === "canvas-hourly" || kind === "canvas-nightly" || kind === "canvas-assignment") person = "Yan";
  if (kind === "personal-agent") {
    if (/\bon Teams:/i.test(raw)) kind = "teams-agent";
    else if (/\bon iMessage:/i.test(raw)) kind = "imessage-agent";
  }
  // A repeating poll runs as Yan's signed-in email. The caller is the
  // "Called by" line, or "Sam asked in a private ..." on the scheduled block.
  const scheduled =
    /You are a scheduled agent\b/i.test(raw) || /\bAgent scheduled for /i.test(raw);
  if (
    scheduled &&
    (kind === "personal-agent" ||
      kind === "teams-agent" ||
      kind === "imessage-agent" ||
      kind === "cursor-desktop")
  ) {
    kind = "future-agent";
    agent = true;
    const called = raw.match(/Called by ([A-Z][a-z]+) \(not Yan\)/);
    const asked = raw.match(/\b([A-Z][a-z]+) asked in a private\b/);
    if (called) person = called[1];
    else if (asked) person = asked[1];
  }
  return {
    person,
    repo: agent ? "yanylevin-agents" : repo || "Other",
    kind,
    prompt: clipPrompt(displayPrompt(raw)),
  };
}

/**
 * @param {string} text
 */
function displayPrompt(text) {
  const unwrapped = String(text || "")
    .replace(/<timestamp>[\s\S]*?<\/timestamp>\s*/g, "")
    .replace(/<\/?user_query>/g, "")
    .trim();
  if (/short chat list title/i.test(unwrapped)) {
    const msg = unwrapped.match(/\nMessage:\n([\s\S]*)$/);
    if (msg) return msg[1].trim();
  }
  return unwrapped;
}

/**
 * @param {string} text
 */
function clipPrompt(text) {
  const clean = String(text || "").replace(/\s+\n/g, "\n").trim();
  if (clean.length <= PROMPT_MAX) return clean;
  return clean.slice(0, PROMPT_MAX);
}

/**
 * Cursor project folders are the workspace path with slashes turned into dashes.
 * @param {string} folderName
 * @param {string} [home]
 * @param {(path: string) => boolean} [exists]
 */
export function projectRepo(folderName, home = homedir(), exists = existsSync) {
  const name = String(folderName || "");
  if (!name || name === "empty-window" || /^\d+$/.test(name) || /^var-folders-/i.test(name)) return "temp";
  const prefix = `Users-${basename(home)}-`;
  if (!name.startsWith(prefix) && name !== `Users-${basename(home)}`) return "Other";
  let rest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
  rest = rest.replace(/-[0-9a-f]{16,}$/i, "");
  if (!rest) return "temp";
  const parts = rest.split("-");
  let current = home;
  let i = 0;
  while (i < parts.length) {
    let found = -1;
    for (let j = parts.length; j > i; j--) {
      const candidate = join(current, parts.slice(i, j).join("-"));
      if (exists(candidate)) {
        found = j;
        break;
      }
    }
    if (found < 0) break;
    current = join(current, parts.slice(i, found).join("-"));
    i = found;
  }
  if (current === home) return "Other";
  let dir = current;
  while (dir.startsWith(home)) {
    if (exists(join(dir, ".git"))) return basename(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return basename(current);
}

/**
 * First user message of a transcript jsonl.
 * @param {string} path
 */
export async function readHead(path) {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(READ_MAX);
    const { bytesRead } = await fh.read(buf, 0, READ_MAX, 0);
    const chunk = buf.slice(0, bytesRead).toString("utf8");
    const line = chunk.includes("\n") ? chunk.slice(0, chunk.indexOf("\n")) : chunk;
    try {
      const obj = JSON.parse(line);
      const content = obj?.message?.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        const part = content.find((item) => item && item.type === "text" && item.text);
        if (part) return String(part.text);
      }
    } catch {
      const match = chunk.match(/"text":"((?:\\.|[^"\\])*)/);
      if (match) {
        try {
          return JSON.parse(`"${match[1]}"`);
        } catch {
          return match[1];
        }
      }
    }
    return "";
  } finally {
    await fh.close();
  }
}

/** @type {Set<string>} */
const billedIds = new Set();
/** @type {Map<string, ReturnType<typeof createJsonlTail>>} */
const billedTails = new Map();

/** Conversation ids the billing feed has named. Reads only the lines added since the last call. */
async function conversationIds(dir) {
  let tail = billedTails.get(dir);
  if (!tail) {
    billedTails.clear();
    billedIds.clear();
    tail = createJsonlTail(() => usageRowFiles(dir));
    billedTails.set(dir, tail);
  }
  await tail.read({
    onReset: () => billedIds.clear(),
    onLine: (line) => {
      // Most of the log is prompt text. Parse the billing rows only.
      if (!line.includes('"source":"billing"')) return;
      try {
        const row = JSON.parse(line);
        if (row?.source === "billing" && row.conversationId) billedIds.add(String(row.conversationId));
      } catch {
        /* torn line */
      }
    },
  });
  return billedIds;
}

/**
 * `old` is the pair in OneDrive. It is read until the live folder has a main index.
 * @param {string} dir
 * @param {string} [live]
 */
function indexPaths(dir, live = usageLiveDir(dir)) {
  const pair = (at) => ({ main: join(at, "local-index.json"), delta: join(at, "local-index-delta.jsonl") });
  const paths = pair(live);
  return { ...paths, old: live !== dir && !existsSync(paths.main) ? pair(dir) : null };
}

/** The files the index is read from now. */
export function localIndexFiles(dir = USAGE_DIR) {
  const { main, delta, old } = indexPaths(dir);
  return old ? [old.main, old.delta, main, delta] : [main, delta];
}

/**
 * The main index, then the lines added since it was last written. The last
 * entry for an id wins.
 * @param {string} dir
 * @returns {Promise<Record<string, object>>}
 */
async function readIndexRows(dir) {
  const paths = indexPaths(dir);
  /** @type {Record<string, object>} */
  let rows = {};
  try {
    const raw = JSON.parse(await readFile(paths.old?.main || paths.main, "utf8"));
    if (raw && typeof raw.rows === "object" && raw.rows) rows = raw.rows;
  } catch (err) {
    // An unreadable index must not become an empty one. It has tags for transcripts Cursor deleted.
    if (!err || err.code !== "ENOENT") throw err;
  }
  await createJsonlTail(() => (paths.old ? [paths.old.delta, paths.delta] : [paths.delta])).read({
    onLine: (line) => {
      try {
        const { id, ...entry } = JSON.parse(line);
        if (id) rows[id] = entry;
      } catch {
        /* torn line */
      }
    },
  });
  return rows;
}

async function fileStamp(path) {
  try {
    const info = await stat(path);
    return { key: `${info.ino}:${info.mtimeMs}:${info.size}`, size: info.size };
  } catch (err) {
    if (err && err.code === "ENOENT") return { key: "none", size: 0 };
    throw err;
  }
}

async function indexStamp(dir) {
  const stamps = await Promise.all(localIndexFiles(dir).map(fileStamp));
  return { key: `${dir}|${stamps.map((s) => s.key).join("|")}`, deltaSize: stamps.at(-1)?.size || 0 };
}

/** What a transcript was tagged as. Its modified time is not part of that. */
function entrySignature(entry) {
  const text = JSON.stringify([entry.person, entry.repo, entry.kind, entry.prompt, entry.project, entry.v]);
  return createHash("sha1").update(text).digest("base64");
}

function slimEntry(entry) {
  const usable = entry?.v === TAG_VERSION && entry.prompt != null;
  return { mtimeMs: usable ? entry.mtimeMs : -1, sig: entrySignature(entry || {}) };
}

/**
 * Modified time and tag signature per transcript, valid while the index files
 * keep this stamp. The prompts stay on disk.
 * @type {{ key: string, entries: Map<string, { mtimeMs: number, sig: string }> }}
 */
let known = { key: "", entries: new Map() };

export async function readLocalIndex(dir = USAGE_DIR) {
  try {
    return new Map(Object.entries(await readIndexRows(dir)));
  } catch (err) {
    console.error("[usage-local] index", err instanceof Error ? err.message : err);
    return new Map();
  }
}

/**
 * Write the main index with the delta folded in, then drop the delta.
 * @param {string} dir
 */
async function foldIndex(dir) {
  const paths = indexPaths(dir);
  const before = (await indexStamp(dir)).key;
  const rows = await readIndexRows(dir);
  for (const [id, entry] of Object.entries(rows)) {
    const seen = known.entries.get(id);
    if (seen && seen.mtimeMs > 0) entry.mtimeMs = seen.mtimeMs;
  }
  const tmp = `${paths.main}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ rows }));
    // Another process added a line while this one was reading. Fold on a later tick.
    if ((await indexStamp(dir)).key !== before) return;
    await rename(tmp, paths.main);
    await rm(paths.delta, { force: true });
    known.key = (await indexStamp(dir)).key;
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Tag transcripts that are new since the last run. New tags are appended to a
 * small delta file, because the main index is close to 100 MB. A transcript
 * that only grew keeps its tag, so it writes nothing.
 * @param {{ dir?: string, projectsDir?: string, load?: boolean, fold?: boolean, deltaMax?: number }} [opts]
 *   `load: false` skips building the returned map. `fold` allows the rare full rewrite.
 * @returns {Promise<Map<string, object>|null>}
 */
export async function refreshLocalIndex(opts = {}) {
  const dir = opts.dir || USAGE_DIR;
  const projectsDir = opts.projectsDir || PROJECTS;
  const load = opts.load !== false;
  const wanted = await conversationIds(dir);
  const stamp = await indexStamp(dir);
  /** @type {Record<string, object>|null} */
  let rows = null;
  if (load || known.key !== stamp.key) {
    rows = await readIndexRows(dir);
    known = {
      key: stamp.key,
      entries: new Map(Object.entries(rows).map(([id, entry]) => [id, slimEntry(entry)])),
    };
  }
  let projects = [];
  try {
    projects = await readdir(projectsDir);
  } catch {
    return load && rows ? new Map(Object.entries(rows)) : null;
  }
  /** @type {string[]} */
  const added = [];
  for (const project of projects) {
    let names = [];
    try {
      names = await readdir(join(projectsDir, project, "agent-transcripts"));
    } catch {
      continue;
    }
    let repo = "";
    for (const id of names) {
      if (!wanted.has(id)) continue;
      const file = join(projectsDir, project, "agent-transcripts", id, `${id}.jsonl`);
      let info;
      try {
        // Tens of thousands of files each minute. The async call costs several times more per file.
        info = statSync(file, { throwIfNoEntry: false });
      } catch {
        continue;
      }
      if (!info) continue;
      const prior = known.entries.get(id);
      if (prior && prior.mtimeMs === info.mtimeMs) continue;
      let head = "";
      try {
        head = await readHead(file);
      } catch {
        continue;
      }
      if (!repo) repo = projectRepo(project);
      const entry = {
        ...classifyLocalPrompt(head, repo, "Yan"),
        mtimeMs: info.mtimeMs,
        project,
        v: TAG_VERSION,
      };
      const slim = slimEntry(entry);
      known.entries.set(id, slim);
      if (rows) rows[id] = entry;
      if (prior?.sig !== slim.sig) added.push(JSON.stringify({ id, ...entry }));
    }
  }
  if (added.length) {
    const text = `${added.join("\n")}\n`;
    const before = await indexStamp(dir);
    const { delta } = indexPaths(dir);
    await mkdir(dirname(delta), { recursive: true });
    await appendFile(delta, text, "utf8");
    const after = await indexStamp(dir);
    // Keep the memory copy only when these lines are the whole change.
    const mine =
      before.key === known.key && after.deltaSize === before.deltaSize + Buffer.byteLength(text);
    known.key = mine ? after.key : "";
    if (opts.fold && mine && after.deltaSize > (opts.deltaMax ?? DELTA_MAX_BYTES)) await foldIndex(dir);
  }
  // The first run after the move writes the index to the live folder. OneDrive's stays as it is.
  const { main, old } = indexPaths(dir);
  if (opts.fold && old && existsSync(old.main)) {
    await mkdir(dirname(main), { recursive: true });
    await foldIndex(dir);
  }
  return load && rows ? new Map(Object.entries(rows)) : null;
}

export async function localIndexForReport() {
  if (Date.now() - refreshedAt > 120_000) {
    if (!refreshing) {
      refreshing = refreshLocalIndex()
        .catch((err) => {
          console.error("[usage-local]", err instanceof Error ? err.message : err);
          return readLocalIndex();
        })
        .finally(() => {
          refreshing = null;
          refreshedAt = Date.now();
        });
    }
    return refreshing;
  }
  return readLocalIndex();
}
