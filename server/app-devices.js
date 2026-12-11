/**
 * Last Xcode install and last open for Yan's iPhone, iPad, and Watch.
 * Stored next to the chat log. Not committed.
 */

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
    iphone: { built: null, opened: null },
    ipad: { built: null, opened: null },
    watch: { built: null, opened: null },
  };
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

function blankReport(report) {
  return {
    hash: report.hash,
    version: report.version,
    build: report.build,
    deviceName: report.deviceName,
    at: new Date().toISOString(),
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
  };
}

async function writeStore(file, store) {
  await withCloudRetry(file, async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  });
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
    store[report.slot][kind] = blankReport(report);
    await writeStore(file, store);
    return store[report.slot][kind];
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
 */
export function deviceCard(slot, state, sourceHash) {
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
    detail: deviceDetail(status, { built, opened }),
  };
}

/**
 * @param {string} status
 * @param {{ built: object|null, opened: object|null }} state
 */
export function deviceDetail(status, { built, opened }) {
  const openedVersion = versionText(opened);
  const builtVersion = versionText(built);
  const openedWhen = whenText(opened);
  const builtWhen = whenText(built);
  const name = (status === "built" ? built?.deviceName : opened?.deviceName || built?.deviceName) || "";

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
    return `Last opened ${openedVersion}${when}.`;
  }
  if (built && builtVersion) {
    const when = builtWhen ? `, ${builtWhen}` : "";
    return `Last installed ${builtVersion}${when}.`;
  }
  return "The build on this device is behind the Mac source.";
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
  const hashes = await currentSourceHashes(root, opts.ttlMs ?? 5000);
  return APP_SLOTS.map((slot) => {
    const source = slot === "watch" ? hashes.watch : hashes.ios;
    return deviceCard(slot, store[slot], source);
  });
}
