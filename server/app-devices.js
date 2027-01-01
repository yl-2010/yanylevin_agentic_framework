/**
 * Last Xcode install and last open for Yan's iPhone, iPad, and Watch.
 * Stored next to the chat log. Not committed.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withCloudRetry } from "./cloud-storage-io.js";
import { formatPacificTime } from "./chat-log.js";
import { YAN_BACKEND_DIR } from "./onedrive-projects.js";
import { repoRoot, sourceFingerprint } from "./app-build-stamp.js";

export const APP_SLOTS = ["iphone", "ipad", "watch"];

const SLOT_LABEL = {
  iphone: "iPhone",
  ipad: "iPad",
  watch: "Watch",
};

const STATUS_LABEL = {
  current: "Current",
  built: "Built, not opened",
  rebuild: "Rebuild in Xcode",
  missing: "Not installed",
};

const HASH_RE = /^[a-f0-9]{64}$/;

/** @type {Promise<void>} */
let writeChain = Promise.resolve();

function enqueue(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

export function appDevicesPath(override) {
  const explicit = String(override || "").trim();
  if (explicit) return explicit;
  const env = String(process.env.APP_DEVICES_PATH || "").trim();
  return env || join(YAN_BACKEND_DIR, "app-devices.json");
}

export function emptyAppDevices() {
  return {
    source: null,
    sources: {},
    iphone: { built: null, opened: null },
    ipad: { built: null, opened: null },
    watch: { built: null, opened: null },
  };
}

export function appBuildTokenPath(override) {
  const explicit = String(override || "").trim();
  if (explicit) return explicit;
  const env = String(process.env.APP_BUILD_TOKEN_PATH || "").trim();
  return env || join(YAN_BACKEND_DIR, "app-build-token");
}

function clip(value, max) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * @param {unknown} raw
 */
export function parseDeviceReport(raw) {
  const body = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : {};
  const slot = clip(body.slot, 16).toLowerCase();
  if (!APP_SLOTS.includes(slot)) {
    const err = new Error("slot must be iphone, ipad, or watch");
    err.status = 400;
    throw err;
  }
  const hash = clip(body.hash, 80).toLowerCase();
  if (!HASH_RE.test(hash)) {
    const err = new Error("hash must be a sha256 hex string");
    err.status = 400;
    throw err;
  }
  return {
    slot,
    hash,
    version: clip(body.version, 32),
    build: clip(body.build, 32),
    deviceName: clip(body.deviceName, 80),
    expiresAt: parseTime(body.expiresAt),
  };
}

export function isLoopbackAddress(addr) {
  const raw = String(addr || "").trim().toLowerCase();
  return raw === "127.0.0.1" || raw === "::1" || raw === "::ffff:127.0.0.1";
}

/**
 * Xcode on this Mac posts to 127.0.0.1. The public tunnel also arrives
 * on loopback, so a Cloudflare header means the request is not local.
 * @param {{ socket?: { remoteAddress?: string }, headers?: Record<string, unknown> }} req
 */
export function isLocalAppBuild(req) {
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) return false;
  const headers = req?.headers || {};
  if (headers["cf-connecting-ip"] || headers["cf-ray"] || headers["x-forwarded-for"]) {
    return false;
  }
  return true;
}

function bearerValue(req) {
  const headers = req?.headers || {};
  const header = headers.authorization || headers.Authorization || "";
  return String(header).replace(/^Bearer\s+/i, "").trim();
}

function tokenMatches(got, expected) {
  const a = Buffer.from(String(got || ""));
  const b = Buffer.from(String(expected || ""));
  if (a.length < 32 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Shared with the MacBook listener through OneDrive. Not committed.
 * @param {string} [override]
 */
export async function ensureAppBuildToken(override) {
  const file = appBuildTokenPath(override);
  try {
    const existing = (await readFile(file, "utf8")).trim();
    if (existing.length >= 32) return existing;
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  const token = randomBytes(32).toString("hex");
  await withCloudRetry(file, async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${token}\n`, { mode: 0o600 });
  });
  return token;
}

/**
 * Studio Xcode posts on loopback. The MacBook listener posts through the
 * public API with the shared token. The tunnel also arrives on loopback,
 * so the token is what keeps that path closed.
 * @param {{ socket?: { remoteAddress?: string }, headers?: Record<string, unknown> }} req
 * @param {{ tokenPath?: string }} [opts]
 */
export async function appBuildAllowed(req, opts = {}) {
  if (isLocalAppBuild(req)) return true;
  try {
    const token = (await readFile(appBuildTokenPath(opts.tokenPath), "utf8")).trim();
    return tokenMatches(bearerValue(req), token);
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * @param {unknown} raw
 */
export function parseSourceReport(raw) {
  const body = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : {};
  const ios = clip(body.ios, 80).toLowerCase();
  const watch = clip(body.watch, 80).toLowerCase();
  if (!HASH_RE.test(ios) || !HASH_RE.test(watch)) {
    const err = new Error("ios and watch hashes must be sha256 hex");
    err.status = 400;
    throw err;
  }
  return {
    ios,
    watch,
    host: clip(body.host, 80),
    iosAt: parseTime(body.iosAt),
    watchAt: parseTime(body.watchAt),
  };
}

function parseTime(value) {
  const text = clip(value, 40);
  if (!text || Number.isNaN(Date.parse(text))) return "";
  return new Date(text).toISOString();
}

function blankReport(report) {
  return {
    hash: report.hash,
    version: report.version,
    build: report.build,
    deviceName: report.deviceName,
    at: new Date().toISOString(),
    ...(report.expiresAt && { expiresAt: report.expiresAt }),
  };
}

/**
 * @param {string} file
 */
async function readStore(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return emptyAppDevices();
    throw err;
  }
  const parsed = JSON.parse(text);
  const store = emptyAppDevices();
  for (const slot of APP_SLOTS) {
    const row = parsed?.[slot];
    if (!row || typeof row !== "object") continue;
    store[slot] = {
      built: cleanSaved(row.built),
      opened: cleanSaved(row.opened),
    };
  }
  store.sources = cleanSources(parsed);
  store.source = newestSource(store.sources);
  return store;
}

function cleanSaved(row) {
  if (!row || typeof row !== "object") return null;
  const hash = clip(row.hash, 80).toLowerCase();
  if (!HASH_RE.test(hash)) return null;
  const at = clip(row.at, 40);
  if (!at || Number.isNaN(Date.parse(at))) return null;
  return {
    hash,
    version: clip(row.version, 32),
    build: clip(row.build, 32),
    deviceName: clip(row.deviceName, 80),
    at: new Date(at).toISOString(),
    ...(parseTime(row.expiresAt) && { expiresAt: parseTime(row.expiresAt) }),
  };
}

function cleanHostSource(row, fallbackHost = "") {
  if (!row || typeof row !== "object") return null;
  const ios = clip(row.ios, 80).toLowerCase();
  const watch = clip(row.watch, 80).toLowerCase();
  if (!HASH_RE.test(ios) || !HASH_RE.test(watch)) return null;
  const host = clip(row.host, 80) || clip(fallbackHost, 80);
  if (!host) return null;
  const at = parseTime(row.at);
  const iosAt = parseTime(row.iosAt) || at;
  const watchAt = parseTime(row.watchAt) || at;
  if (!iosAt || !watchAt) return null;
  return {
    ios,
    watch,
    host,
    iosAt,
    watchAt,
    at: laterIso(iosAt, watchAt),
  };
}

function cleanSources(parsed) {
  const sources = {};
  const raw = parsed?.sources;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, row] of Object.entries(raw)) {
      const cleaned = cleanHostSource(row, key);
      if (cleaned) sources[cleaned.host] = cleaned;
    }
  }
  if (!Object.keys(sources).length) {
    const legacy = cleanHostSource(parsed?.source, parsed?.source?.host || "macbook");
    if (legacy) sources[legacy.host] = legacy;
  }
  return sources;
}

function laterIso(a, b) {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function newestSource(sources) {
  let best = null;
  let bestTime = -1;
  for (const row of Object.values(sources || {})) {
    const time = Date.parse(row.at) || 0;
    if (time >= bestTime) {
      best = row;
      bestTime = time;
    }
  }
  return best;
}

function otherRoleTime(sources, host, role) {
  let best = "";
  let bestTime = 0;
  for (const row of Object.values(sources || {})) {
    if (row.host === host) continue;
    const at = role === "watch" ? row.watchAt : row.iosAt;
    const time = Date.parse(at) || 0;
    if (time > bestTime) {
      best = at;
      bestTime = time;
    }
  }
  return best;
}

/**
 * A repeat of the same hash keeps its old time, so a heartbeat cannot
 * steal the lead. The first report from a machine, with no time of its
 * own, sits just behind whoever is already publishing.
 */
function roleTime(reported, prevHash, nextHash, prevTime, otherIso, force = false) {
  if (force) return reported || new Date().toISOString();
  if (prevHash === nextHash && prevTime) return prevTime;
  if (prevHash && prevHash !== nextHash) return reported || new Date().toISOString();
  if (reported) return reported;
  if (otherIso) return new Date(Date.parse(otherIso) - 1).toISOString();
  return new Date().toISOString();
}

async function writeStore(file, store) {
  await withCloudRetry(file, async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  });
}

/** @param {{ path?: string }} [opts] */
export async function readAppDevices(opts = {}) {
  return readStore(appDevicesPath(opts.path));
}

/**
 * @param {"built"|"opened"} kind
 * @param {unknown} raw
 * @param {{ path?: string }} [opts]
 */
export async function recordAppEvent(kind, raw, opts = {}) {
  if (kind !== "built" && kind !== "opened") {
    const err = new Error("event must be built or opened");
    err.status = 400;
    throw err;
  }
  const report = parseDeviceReport(raw);
  const file = appDevicesPath(opts.path);
  return enqueue(async () => {
    const store = await readStore(file);
    const last = store[report.slot][kind];
    // Apps built before January 2027 do not say when their signing ends.
    if (!report.expiresAt && last?.hash === report.hash) report.expiresAt = last.expiresAt;
    store[report.slot][kind] = blankReport(report);
    await writeStore(file, store);
    return store[report.slot][kind];
  });
}

/**
 * Fingerprint of a checkout Xcode is building. The MacBook listener and the
 * Studio loop each publish their own host. Cards follow the machine whose
 * copy of that role changed last. With no report, the local checkout is
 * the fallback.
 * @param {unknown} raw
 * @param {{ path?: string, touch?: "ios"|"watch"|"both" }} [opts]
 */
export async function recordAppSource(raw, opts = {}) {
  const report = parseSourceReport(raw);
  if (!report.host) {
    const err = new Error("host is required");
    err.status = 400;
    throw err;
  }
  const file = appDevicesPath(opts.path);
  return enqueue(async () => {
    const store = await readStore(file);
    const prev = store.sources[report.host] || null;
    const touch = opts.touch === "both" || opts.touch === "ios" || opts.touch === "watch" ? opts.touch : "";
    const iosAt = roleTime(
      report.iosAt,
      prev?.ios,
      report.ios,
      prev?.iosAt,
      otherRoleTime(store.sources, report.host, "ios"),
      touch === "ios" || touch === "both"
    );
    const watchAt = roleTime(
      report.watchAt,
      prev?.watch,
      report.watch,
      prev?.watchAt,
      otherRoleTime(store.sources, report.host, "watch"),
      touch === "watch" || touch === "both"
    );
    const saved = {
      ios: report.ios,
      watch: report.watch,
      host: report.host,
      iosAt,
      watchAt,
      at: laterIso(iosAt, watchAt),
    };
    store.sources[report.host] = saved;
    store.source = newestSource(store.sources);
    await writeStore(file, store);
    return saved;
  });
}

function versionText(report) {
  if (!report) return "";
  const version = report.version || "";
  const build = report.build || "";
  if (version && build) return `${version} (${build})`;
  return version || build || "";
}

function whenText(report) {
  if (!report?.at) return "";
  return formatPacificTime(report.at);
}

/**
 * @param {string} slot
 * @param {{ built: object|null, opened: object|null }} state
 * @param {string} sourceHash
 * @param {string} [sourceHost]
 */
export function deviceCard(slot, state, sourceHash, sourceHost = "") {
  const built = state?.built || null;
  const opened = state?.opened || null;
  const builtHash = built?.hash || "";
  const openedHash = opened?.hash || "";
  const source = String(sourceHash || "");
  let status = "missing";
  if (!builtHash && !openedHash) status = "missing";
  else if (openedHash && openedHash === source) status = "current";
  else if (builtHash && builtHash === source) status = "built";
  else status = "rebuild";

  const shown =
    status === "built" ? built : opened || built;
  return {
    slot,
    label: SLOT_LABEL[slot] || slot,
    status,
    statusLabel: STATUS_LABEL[status],
    version: shown?.version || "",
    build: shown?.build || "",
    deviceName: shown?.deviceName || "",
    builtAt: built?.at || null,
    openedAt: opened?.at || null,
    detail: deviceDetail(status, { built, opened }, sourceHost),
  };
}

/**
 * @param {string} status
 * @param {{ built: object|null, opened: object|null }} state
 * @param {string} [sourceHost]
 */
export function deviceDetail(status, { built, opened }, sourceHost = "") {
  const openedVersion = versionText(opened);
  const builtVersion = versionText(built);
  const openedWhen = whenText(opened);
  const builtWhen = whenText(built);
  const name = (status === "built" ? built?.deviceName : opened?.deviceName || built?.deviceName) || "";
  const ahead = sourceAheadLine(sourceHost);

  if (status === "missing") return "No build on this device yet.";

  if (status === "current") {
    let line = openedVersion;
    if (line && name) line = `${line} on ${name}`;
    else if (!line) line = name;
    if (openedWhen) line = line ? `${line}. Opened ${openedWhen}` : `Opened ${openedWhen}`;
    return line ? `${line}.` : "This device is on the current build.";
  }

  if (status === "built") {
    const where = name ? ` on ${name}` : "";
    const when = builtWhen ? `, ${builtWhen}` : "";
    const what = builtVersion || "This build";
    return `${what} installed${where}${when}. Not opened since.`;
  }

  if (opened && openedVersion) {
    const when = openedWhen ? `, ${openedWhen}` : "";
    return `Last opened ${openedVersion}${when}.${ahead}`;
  }
  if (built && builtVersion) {
    const when = builtWhen ? `, ${builtWhen}` : "";
    return `Last installed ${builtVersion}${when}.${ahead}`;
  }
  if (ahead) return ahead.trim();
  return "The build on this device is behind the Mac source.";
}

export function sourceAheadLine(sourceHost) {
  const host = String(sourceHost || "");
  if (/macbook/i.test(host)) return " MacBook Xcode is ahead of this device.";
  if (/studio/i.test(host)) return " Studio Xcode is ahead of this device.";
  return "";
}

/**
 * The host whose copy of this role changed last.
 * @param {Record<string, { ios?: string, watch?: string, host?: string, iosAt?: string, watchAt?: string }>} sources
 * @param {"ios"|"watch"} role
 */
export function activeSource(sources, role) {
  let best = null;
  for (const row of Object.values(sources || {})) {
    const hash = role === "watch" ? row.watch : row.ios;
    const at = role === "watch" ? row.watchAt : row.iosAt;
    const time = Date.parse(at || "") || 0;
    if (!HASH_RE.test(hash || "")) continue;
    if (!best || time > best.time) best = { hash, host: row.host || "", time };
  }
  return best;
}

let printCache = { at: 0, root: "", ios: "", watch: "" };

/**
 * @param {string} [root]
 * @param {number} [ttlMs]
 */
export async function currentSourceHashes(root = repoRoot(), ttlMs = 5000) {
  const now = Date.now();
  if (
    printCache.root === root &&
    printCache.ios &&
    now - printCache.at < ttlMs
  ) {
    return { ios: printCache.ios, watch: printCache.watch };
  }
  const [ios, watch] = await Promise.all([
    sourceFingerprint(root, "ios"),
    sourceFingerprint(root, "watch"),
  ]);
  printCache = { at: now, root, ios, watch };
  return { ios, watch };
}

/**
 * @param {{ root?: string, path?: string, ttlMs?: number }} [opts]
 */
export async function appDeviceCards(opts = {}) {
  const root = opts.root || repoRoot();
  const file = appDevicesPath(opts.path);
  const store = await readStore(file);
  const reported = store.sources && Object.keys(store.sources).length ? store.sources : null;
  const fallback = reported ? null : await currentSourceHashes(root, opts.ttlMs ?? 5000);
  return APP_SLOTS.map((slot) => {
    const role = slot === "watch" ? "watch" : "ios";
    const picked = reported ? activeSource(reported, role) : null;
    const source = picked?.hash || fallback?.[role] || "";
    return deviceCard(slot, store[slot], source, picked?.host || "");
  });
}
