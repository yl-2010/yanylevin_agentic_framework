/**
 * The /api/home/data response, kept until a file it was built from changes.
 * Building the tree is about a thousand OneDrive reads, and the iPhone asks
 * every 20 seconds plus once per live event. Most of those events are chat
 * transcripts and life-state files that the tree never reads.
 *
 * Three layers: the tree from disk (dropped on a relevant file event), the
 * Canvas overlay on a copy of it, and the encoded bytes.
 */

import { watch } from "node:fs";
import { join } from "node:path";
import { applyLiveCanvasOverlay, liveCanvasStamp, YAN_EMAIL } from "./canvas-sync.js";
import { cloudBackupPreferred, cloudFailureCount } from "./cloud-storage-io.js";
import {
  applyDiskCanvasOverlay,
  HOME_ROOT,
  readHomeTree,
  resolveNowScheduleContext,
  scheduleTodayKey,
  slimHomeTreeForWidget,
} from "./home-data.js";
import { packJson, weakEtag } from "./http-compress.js";
import { canonicalizeEmail } from "./identity.js";
import { PROJECT_ROOTS } from "./onedrive-projects.js";

/** Longest a tree is served with every watcher healthy, in case an event is lost. */
const WATCHED_MS = 2 * 60_000;
/** Without a watcher, or when OneDrive failed a read during the build. */
const UNWATCHED_MS = 20_000;
/** Nobody has asked for this long: let the memory go. */
const IDLE_MS = 10 * 60_000;

const HOME_FOLDERS = new Set([
  ".education",
]);
/** Folders inside a home root that the tree never reads. */
const HOME_IGNORED = new Set([
  ".location-history",
  ".location.json",
  "calendar",
  "daily-briefing",
  "health",
  "life-state",
  "location",
  "quiz-attempts",
  "seen-comment-ids.json",
]);
const CHAT_FOLDERS = new Set([".chat-history", ".chat-drafts", ".chat-uploads"]);
const NOTEBOOK_MANIFESTS = new Set(["notebook.json", "section.json", "page.json"]);

/**
 * What a change under a Projects folder means for the tree. An unknown path
 * counts as a change, so a new kind of file is slow and never stale.
 * @param {string|null|undefined} rel path relative to the Projects folder
 * @returns {"tree"|"canvas"|""}
 */
export function homeTreeImpact(rel) {
  if (!rel) return "tree";
  const parts = String(rel).split("/");
  const base = parts[parts.length - 1];
  // The File Provider makes these next to a file it is syncing.
  if (base === ".DS_Store" || base.endsWith(".fetch") || base.endsWith(".tmp")) return "";
  if (parts.some((part) => CHAT_FOLDERS.has(part))) return "";
  const [top, second] = parts;
  if (top === ".backend") {
    if (!second || second === "project.json") return "tree";
    if (second !== "Notebooks") return "";
    // Page titles show on todo tiles. Strokes and assets do not.
    return NOTEBOOK_MANIFESTS.has(base) || !base.includes(".") ? "tree" : "";
  }
  if (top === ".fitness" || top === ".tests" || top === ".Trash") {
    return second === "project.json" || !second ? "tree" : "";
  }
  if (HOME_FOLDERS.has(top)) {
    if (second === ".canvas") return "canvas";
    if (HOME_IGNORED.has(second)) return "";
  }
  return "tree";
}

/**
 * A copy the Canvas overlay can write on. It only sets fields on classes,
 * projects, and their todos, so everything below those stays shared.
 * @param {object} tree
 */
export function copyForOverlay(tree) {
  const rows = (list) =>
    Array.isArray(list) ? list.map((row) => (row && typeof row === "object" ? { ...row } : row)) : list;
  const owner = (row) => {
    if (!row || typeof row !== "object") return row;
    const next = { ...row };
    if (next.todos) next.todos = rows(next.todos);
    if (next.classOnlyTodos) next.classOnlyTodos = rows(next.classOnlyTodos);
    return next;
  };
  const out = { ...tree };
  out.todos = rows(tree.todos);
  if (Array.isArray(tree.classes)) out.classes = tree.classes.map(owner);
  if (Array.isArray(tree.projects)) out.projects = tree.projects.map(owner);
  for (const key of ["canvasTermContext", "nowClasses"]) {
    Object.defineProperty(out, key, { value: tree[key], enumerable: false, configurable: true });
  }
  return out;
}

/**
 * The clock inside nowContext moves every minute. The ETag leaves it out so an
 * otherwise equal tree is a 304. A class starting or ending still changes it.
 * @param {string} json
 * @param {object|null|undefined} now
 */
function treeEtag(json, now) {
  if (!now) return weakEtag([json]);
  const text = `"nowContext":${JSON.stringify(now)}`;
  const at = json.lastIndexOf(text);
  if (at < 0) return weakEtag([json]);
  const { localTime, minutes, ...rest } = now;
  return weakEtag([json.slice(0, at), JSON.stringify(rest), json.slice(at + text.length)]);
}

/**
 * @param {{
 *   roots?: string[],
 *   readTree?: (email: string) => Promise<object>,
 *   overlay?: { yan: (email: string) => boolean, stamp: Function, disk: Function, live: Function },
 *   now?: () => number,
 *   watchDir?: typeof watch,
 * }} [deps] replaced in tests
 */
export function createHomeTreeCache(deps = {}) {
  const roots = deps.roots || PROJECT_ROOTS;
  const readTree = deps.readTree || ((email) => readHomeTree(email, { skipCanvasOverlay: true }));
  const clock = deps.now || Date.now;
  const watchDir = deps.watchDir || watch;
  const overlay = deps.overlay || {
    yan: (email) => email === YAN_EMAIL,
    stamp: liveCanvasStamp,
    disk: applyDiskCanvasOverlay,
    live: applyLiveCanvasOverlay,
  };

  let treeGen = 0;
  let canvasGen = 0;
  let watchesOk = false;
  /** @type {Map<string, import('node:fs').FSWatcher>} */
  const watchers = new Map();
  /** @type {Map<string, object>} */
  const trees = new Map();
  /** @type {Map<string, { gen: number, job: Promise<object>, next?: Promise<object> }>} */
  const building = new Map();
  /** @type {Map<string, { key: string, job: Promise<object> }>} */
  const bodies = new Map();
  let idleTimer = null;

  function invalidate() {
    treeGen += 1;
  }

  /** @param {string} dir @param {boolean} recursive @param {(name: string|null) => void} onEvent */
  function watchOnce(dir, recursive, onEvent) {
    if (watchers.has(dir)) return true;
    try {
      const watcher = watchDir(dir, { recursive }, (_event, name) => onEvent(name ? String(name) : null));
      watcher.on("error", () => {
        watcher.close();
        watchers.delete(dir);
        watchesOk = false;
        invalidate();
      });
      watcher.unref?.();
      watchers.set(dir, watcher);
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} email */
  function ensureWatches(email) {
    const before = watchers.size;
    let ok = true;
    for (const root of roots) {
      ok =
        watchOnce(root, true, (name) => {
          const impact = homeTreeImpact(name);
          if (impact === "tree") invalidate();
          else if (impact === "canvas") canvasGen += 1;
        }) && ok;
    }
    // .projects-opened.json is the one input that stays in the repo.
    if (!deps.roots) {
      ok =
        watchOnce(join(HOME_ROOT, email), false, (name) => {
          if (!name || name === ".projects-opened.json") invalidate();
        }) && ok;
    }
    watchesOk = ok;
    if (watchers.size !== before) noteWatchReset();
  }

  /**
   * macOS rebuilds the process's one event stream whenever any folder watch
   * opens or closes, and can lose events while it does.
   */
  function noteWatchReset() {
    invalidate();
    setTimeout(invalidate, 300).unref?.();
  }

  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      trees.clear();
      bodies.clear();
    }, IDLE_MS);
    idleTimer.unref?.();
  }

  /** @param {string} email */
  async function baseTree(email) {
    const hit = trees.get(email);
    if (
      hit &&
      hit.gen === treeGen &&
      clock() - hit.at < (watchesOk && hit.clean ? WATCHED_MS : UNWATCHED_MS) &&
      hit.tree.todayKey === scheduleTodayKey(hit.tree.schedule, new Date(clock()))
    ) {
      return hit;
    }
    const pending = building.get(email);
    if (pending && pending.gen === treeGen) return pending.job;
    // A burst of file events must not start a build each. Everyone who asks after
    // the change shares one build, which starts when the running one is done.
    if (pending) return (pending.next ||= pending.job.catch(() => {}).then(() => baseTree(email)));
    const gen = treeGen;
    const failures = cloudFailureCount();
    const at = clock();
    const job = readTree(email)
      .then((tree) => {
        const entry = {
          tree,
          gen,
          at,
          clean: cloudFailureCount() === failures && !cloudBackupPreferred(),
        };
        const newest = trees.get(email);
        if (!newest || newest.gen <= gen) trees.set(email, entry);
        return entry;
      })
      .finally(() => {
        if (building.get(email)?.job === job) building.delete(email);
      });
    building.set(email, { gen, job });
    return job;
  }

  /** @param {string} email @param {object} base @param {number} at */
  async function buildBody(email, base, at) {
    const tree = copyForOverlay(base.tree);
    if (Math.floor(base.at / 60_000) !== Math.floor(at / 60_000)) {
      try {
        tree.nowContext = await resolveNowScheduleContext(email, new Date(at), {
          classes: tree.nowClasses,
        });
      } catch (err) {
        console.error("[home-data] nowContext", err);
      }
    }
    await overlay.disk(tree, email);
    if (overlay.yan(email)) await overlay.live(tree);
    /** @param {object} value */
    const pack = (value) => {
      const json = JSON.stringify({ ok: true, ...value });
      return packJson(json, treeEtag(json, tree.nowContext));
    };
    let full = null;
    let widget = null;
    return {
      full: () => (full ||= pack(tree)),
      widget: () => (widget ||= pack(slimHomeTreeForWidget(tree))),
    };
  }

  return {
    invalidate,
    noteWatchReset,
    /**
     * Encoded response for one signed-in account. Never shared across emails.
     * @param {string} rawEmail
     * @param {{ live?: boolean, widget?: boolean }} [opts]
     */
    async payload(rawEmail, { live = false, widget = false } = {}) {
      const email = canonicalizeEmail(rawEmail);
      ensureWatches(email);
      touch();
      const base = await baseTree(email);
      const stamp = overlay.yan(email) ? await overlay.stamp({ force: live }) : "";
      const at = clock();
      const key = [base.gen, base.at, canvasGen, stamp, Math.floor(at / 60_000)].join("|");
      let body = bodies.get(email);
      if (!body || body.key !== key) {
        body = { key, job: buildBody(email, base, at) };
        const mine = body;
        bodies.set(email, mine);
        mine.job.catch(() => {
          if (bodies.get(email) === mine) bodies.delete(email);
        });
      }
      const built = await body.job;
      return widget ? built.widget() : built.full();
    },
    close() {
      clearTimeout(idleTimer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
