/**
 * Personal and school OneDrive project folders.
 * Main folders are visible. Hidden and backend folders use a leading dot.
 * `project.json` `tier` is how the app tells hidden from backend.
 * `id` stays the old kebab id when the Finder name has spaces.
 */

import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  cloudBackupPreferred,
  isCloudStoragePath,
  isTransientCloudError,
  noteCloudReadOk,
  preferCloudBackup,
  withCloudRetry,
} from "./cloud-storage-io.js";
import { canonicalizeEmail, OWNER_EMAIL as YAN_EMAIL } from "./identity.js";
import { IN_TEST } from "./in-test.js";

export const PERSONAL_PROJECTS =
  "/Users/you/Library/CloudStorage/OneDrive-Personal/Projects";
export const SCHOOL_PROJECTS =
  "$HOME/Documents/Projects";

export { YAN_EMAIL };

export const YAN_BACKEND_DIR = join(PERSONAL_PROJECTS, ".backend");
export const YAN_HOME_DIR = join(PERSONAL_PROJECTS, ".education");
export const FITNESS_DIR = join(PERSONAL_PROJECTS, ".fitness");
export const TESTS_DIR = join(PERSONAL_PROJECTS, ".tests");
export const JYPE_DIR = join(PERSONAL_PROJECTS, "JYPE");
export const BRAIN_DIR = join(YAN_BACKEND_DIR, "brain");
export const USAGE_DIR = join(YAN_BACKEND_DIR, "usage");
export const FUTURE_AGENTS_DIR = join(YAN_BACKEND_DIR, "future-agents");
export const GRADE_WATCHES_DIR = join(YAN_BACKEND_DIR, "grade-watches");
export const STUDY_DIR = join(YAN_BACKEND_DIR, "study");
export const AP_STUDY_DIR = join(YAN_BACKEND_DIR, "ap-study");
/** Write tab notebooks. `NOTEBOOKS_DIR` env points cloud workers and tests at a temp folder. */
export const NOTEBOOKS_DIR =
  process.env.NOTEBOOKS_DIR || join(YAN_BACKEND_DIR, "Notebooks");
export const CHAT_LOG_PATH = join(YAN_BACKEND_DIR, "chat-log.md");
export const CHAT_LOG_HIDDEN_PATH = join(YAN_BACKEND_DIR, "chat-log-hidden.jsonl");
export const LOGIN_LOG_PATH = join(YAN_BACKEND_DIR, "login-log.md");
export const AGENT_ACTIONS_PATH = join(YAN_BACKEND_DIR, "agent-actions.jsonl");
export const YAN_MD_PATH = join(YAN_BACKEND_DIR, "yan.md");

export const PROJECT_ROOTS = [PERSONAL_PROJECTS, SCHOOL_PROJECTS];

/** A test that lost its own folder must not change the real one. @param {...string} paths */
export function keepTestsOut(...paths) {
  const real = IN_TEST && paths.find((path) => PROJECT_ROOTS.some((root) => (resolve(path) + sep).startsWith(root + sep)));
  if (!real) return;
  console.error(`[test] a write to the real folder was stopped: ${real}`);
  throw new Error("a test may not write to the real project folders");
}

export const SCHOOL_ONEDRIVE_ROOT =
  "$HOME/Documents";
export const SCHOOL_GRADE_DIR = join(SCHOOL_ONEDRIVE_ROOT, "School Year");
export const COLLEGE_PREP_DIR = join(PERSONAL_PROJECTS, "College Prep");
export const INDEPENDENT_STUDY_DIR = join(PERSONAL_PROJECTS, "Independent Study");
export const SOCKETHR_DIR = join(PERSONAL_PROJECTS, "sockethr");

/** Whole trees copied hourly: backend, both home trees, and fitness. */
export const BACKUP_FULL_DIRS = [
  YAN_BACKEND_DIR,
  YAN_HOME_DIR,
  FITNESS_DIR,
];

/**
 * Json, markdown, jsonl, and .chat-history only.
 * A project missing here drops off /home when OneDrive reads time out.
 */
export const BACKUP_PROJECT_DIRS = [
  JYPE_DIR,
  COLLEGE_PREP_DIR,
  INDEPENDENT_STUDY_DIR,
  SOCKETHR_DIR,
  join(PERSONAL_PROJECTS, ".YanYLevin"),
  join(PERSONAL_PROJECTS, ".eStore"),
  SCHOOL_PROJECTS,
];

function backupLatestDir() {
  const root =
    String(process.env.ONEDRIVE_BACKUP_DIR || "").trim() ||
    join(homedir(), "Library/Application Support/yanylevin/onedrive-backup");
  return join(root, "latest");
}

function pathInsideRoot(root, path) {
  const base = resolve(root);
  const target = resolve(path);
  return target === base || target.startsWith(base + sep);
}

/**
 * Hourly rsync copy of a CloudStorage file, or null when that tree is not backed up.
 * The File Provider can return EDEADLK or ETIMEDOUT while this copy is still readable.
 * @param {string} path
 * @returns {string|null}
 */
export function cloudBackupPath(path) {
  const latest = backupLatestDir();
  /** @type {{ live: string, backup: string }[]} */
  const roots = [
    { live: YAN_BACKEND_DIR, backup: join(latest, "personal", ".backend") },
    { live: YAN_HOME_DIR, backup: join(latest, "personal", ".education") },
    { live: FITNESS_DIR, backup: join(latest, "personal", ".fitness") },
    { live: JYPE_DIR, backup: join(latest, "personal", "JYPE") },
    { live: COLLEGE_PREP_DIR, backup: join(latest, "personal", "College Prep") },
    { live: PERSONAL_PROJECTS, backup: join(latest, "personal") },
    { live: SCHOOL_GRADE_DIR, backup: join(latest, "school", "School Year") },
    { live: SCHOOL_PROJECTS, backup: join(latest, "school", "Projects") },
  ];
  let best = null;
  for (const row of roots) {
    if (!pathInsideRoot(row.live, path)) continue;
    if (!best || row.live.length > best.live.length) best = row;
  }
  if (!best) return null;
  const rel = resolve(path).slice(resolve(best.live).length);
  return best.backup + rel;
}

function readBackupSync(path) {
  const alt = cloudBackupPath(path);
  if (!alt) return null;
  try {
    return readFileSync(alt, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function readBackup(path) {
  const alt = cloudBackupPath(path);
  if (!alt) return null;
  try {
    return await readFile(alt, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

const LIVE_WAIT_MS = 500;
const BACKUP_RACE = Symbol("backup");

/**
 * Read a CloudStorage text file. A provider failure or a stuck queue uses the hourly local copy.
 * @param {string} path
 */
export async function readCloudUtf8(path) {
  if (!isCloudStoragePath(path)) return readFile(path, "utf8");
  if (cloudBackupPreferred()) {
    const cached = await readBackup(path);
    if (cached != null) return cached;
    // Do not touch the File Provider again. A timeout there stalls the dashboard.
    const err = Object.assign(new Error("cloud storage paused"), {
      code: "ETIMEDOUT",
      errno: -60,
    });
    throw err;
  }

  let usedBackup = false;
  let timer;
  const live = withCloudRetry(path, () => readFile(path, "utf8"))
    .then((text) => {
      if (!usedBackup) noteCloudReadOk();
      return { ok: true, text };
    })
    .catch((err) => ({ ok: false, err }));
  const backupP = readBackup(path).catch(() => null);
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(BACKUP_RACE), LIVE_WAIT_MS);
  });
  try {
    const winner = await Promise.race([live, timeout]);
    if (winner === BACKUP_RACE) {
      usedBackup = true;
    preferCloudBackup();
    const cached = await backupP;
    if (cached != null) return cached;
    const err = Object.assign(new Error("cloud storage paused"), {
      code: "ETIMEDOUT",
      errno: -60,
    });
    throw err;
  }
    if (winner.ok) return winner.text;
    if (!isTransientCloudError(winner.err)) throw winner.err;
    usedBackup = true;
    preferCloudBackup();
    const cached = await backupP;
    if (cached != null) return cached;
    throw winner.err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sync twin of readCloudUtf8. /health must not sit on a File Provider read.
 * @param {string} path
 */
export function readCloudTextSync(path) {
  if (!isCloudStoragePath(path)) return readFileSync(path, "utf8");
  if (cloudBackupPreferred()) {
    const cached = readBackupSync(path);
    if (cached != null) return cached;
    const err = Object.assign(new Error("cloud storage paused"), {
      code: "ETIMEDOUT",
      errno: -60,
    });
    throw err;
  }
  try {
    const text = readFileSync(path, "utf8");
    noteCloudReadOk();
    return text;
  } catch (err) {
    if (!isTransientCloudError(err)) throw err;
    preferCloudBackup();
    const cached = readBackupSync(path);
    if (cached == null) throw err;
    return cached;
  }
}

/** Pinned once with OneDrive /pin /r. School bookkeeping is pinned file by file. */
export const PIN_RECURSIVE_DIRS = [...BACKUP_FULL_DIRS, JYPE_DIR];

export const GRADE_BOOKKEEPING_NAMES = new Set([
  ".todo.json",
  ".date.json",
  ".CONTEXT.md",
  ".deleted.md",
]);

const PROJECT_BOOKKEEPING_EXT = new Set([".json", ".md", ".jsonl"]);

/**
 * Whether an hourly backup keeps this file.
 * `full` copies the tree. `grade` keeps class bookkeeping and `.education/`.
 * `project` keeps json, markdown, jsonl, and `.chat-history/`.
 * @param {string} rel slash-separated path relative to the tree root
 * @param {"full"|"grade"|"project"} kind
 */
export function backupShouldCopy(rel, kind) {
  const parts = String(rel || "")
    .split("/")
    .filter(Boolean);
  const base = parts[parts.length - 1] || "";
  if (!base || base === ".DS_Store" || base.startsWith("._") || parts.includes(".Trash")) {
    return false;
  }
  if (kind === "full") return true;
  if (kind === "grade") {
    if (parts.includes(".education")) return true;
    return GRADE_BOOKKEEPING_NAMES.has(base);
  }
  if (kind === "project") {
    if (parts.includes(".chat-history")) return true;
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot).toLowerCase() : "";
    return PROJECT_BOOKKEEPING_EXT.has(ext);
  }
  return false;
}

const TIERS = new Set(["main", "hidden", "backend"]);

/** Yan's personal dashboard lists the two Projects directories. Other workspaces and users keep a projects/ folder inside their own root. */
export function usesTopLevelProjects(email, workspace) {
  if (String(workspace || "").trim().toLowerCase() === "jype") return false;
  return canonicalizeEmail(email) === YAN_EMAIL;
}

/**
 * Live data root for an home login.
 * @param {string} email
 * @param {string} [workspace]
 * @returns {string|null}
 */
export function homeDataDir(email, workspace) {
  if (String(workspace || "").trim().toLowerCase() === "jype") return JYPE_DIR;
  const normalized = canonicalizeEmail(email);
  if (normalized === YAN_EMAIL) return YAN_HOME_DIR;
  return null;
}

export function chatHistoryAbsDir(email, workspace) {
  const root = homeDataDir(email, workspace);
  if (!root) return "";
  return join(root, ".chat-history");
}

/**
 * @param {unknown} raw
 * @param {string} folderName
 */
export function normalizeTier(raw, folderName) {
  const tier = String(raw || "").trim().toLowerCase();
  if (TIERS.has(tier)) return tier;
  return String(folderName || "").startsWith(".") ? "hidden" : "main";
}

/**
 * @param {object|null|undefined} props
 * @param {string} folderName
 */
export function stableProjectId(props, folderName) {
  const fromJson = String(props?.id || "").trim();
  if (
    fromJson &&
    !fromJson.includes("..") &&
    !fromJson.includes("/") &&
    !fromJson.includes("\\")
  ) {
    return fromJson;
  }
  return String(folderName || "").replace(/^\.+/, "");
}

/**
 * One level of both Projects folders. Backend is omitted unless asked.
 * @param {{ includeBackend?: boolean, roots?: string[] }} [opts]
 */
export async function listTopLevelProjects(opts = {}) {
  const includeBackend = opts.includeBackend === true;
  const roots = Array.isArray(opts.roots) && opts.roots.length ? opts.roots : PROJECT_ROOTS;
  /** @type {{ id: string, dir: string, folderName: string, tier: string, props: object, drive: "personal"|"school" }[]} */
  const out = [];
  for (const root of roots) {
    /** @type {import('node:fs').Dirent[]} */
    let entries = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    const drive = resolve(root) === resolve(SCHOOL_PROJECTS) ? "school" : "personal";
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folderName = String(entry.name || "");
      if (!folderName || folderName === ".Trash" || folderName.startsWith("._")) continue;
      const dir = join(root, folderName);
      /** @type {object|null} */
      let props = null;
      try {
        props = JSON.parse(await readCloudUtf8(join(dir, "project.json")));
      } catch {
        continue;
      }
      if (!props || typeof props !== "object" || Array.isArray(props)) continue;
      const tier = normalizeTier(props.tier, folderName);
      if (!includeBackend && tier === "backend") continue;
      out.push({
        id: stableProjectId(props, folderName),
        dir,
        folderName,
        tier,
        props,
        drive,
      });
    }
  }
  return out;
}

/**
 * @param {string} id
 * @param {{ roots?: string[] }} [opts]
 */
export async function findTopLevelProject(id, opts = {}) {
  const want = String(id || "").trim().toLowerCase();
  if (!want) return null;
  const rows = await listTopLevelProjects({ includeBackend: true, roots: opts.roots });
  return (
    rows.find((row) => {
      if (row.id.toLowerCase() === want) return true;
      return row.folderName.replace(/^\.+/, "").toLowerCase() === want;
    }) || null
  );
}
