/**
 * Last-known iPhone location for Yan's Personal Agent (web + iOS).
 * Written by the iOS app (or an iPhone Shortcut) via POST /api/home/location.
 * iPhone Always: significant-change, visits, and a 5-minute `periodic` heartbeat.
 * Stored as home/<email>/.location.json plus
 * home/<email>/location/ (append-only JSONL + composed stays/trips).
 */

import { timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalizeEmail, OWNER_EMAIL as YAN_EMAIL } from "./identity.js";
import { YAN_HOME_DIR } from "./onedrive-projects.js";

export { YAN_EMAIL };
export const LOCATION_HISTORY_DIRNAME = "location";
export const LOCATION_REL = join(YAN_HOME_DIR, ".location.json");
export const LOCATION_HISTORY_REL = join(YAN_HOME_DIR, LOCATION_HISTORY_DIRNAME);
export const HISTORY_DEDUPE_MS = 60_000;

/**
 * iPhone only. Missing idiom (old iPhone builds / Shortcut) is allowed.
 * `pad` / `mac` posts must not overwrite the iPhone pin.
 * @param {unknown} raw
 */
export function locationIdiomAllowed(raw) {
  if (!raw || typeof raw !== "object") return true;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const idiom = clipStr(src.idiom ?? src.deviceIdiom, 16).toLowerCase();
  if (!idiom) return true;
  return idiom === "phone" || idiom === "iphone";
}

const MAX_PLACE = 120;
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
/** Without `fixAt`, only a report this late is surely older than a newer pin. */
const LATE_REPORT_MS = 5 * 60_000;
const AUDIO_SET = new Set(["speaker", "headphones", "bluetooth", "car"]);
/** What the iPhone's settings allow. "imprecise" is Always without Precise Location. */
const ACCESS_SET = new Set(["always", "imprecise", "whenInUse", "none"]);
const NETWORK_SET = new Set(["wifi", "cellular", "none"]);

/** @param {string|null|undefined} email */
export function isYanLocationUser(email) {
  return canonicalizeEmail(email) === YAN_EMAIL;
}

/** @param {string} [override] */
export function phoneLocationPath(override) {
  const explicit = String(override || "").trim();
  if (explicit) return explicit;
  const env = String(process.env.PHONE_LOCATION_PATH || "").trim();
  return env || LOCATION_REL;
}

/** @param {string} [override] */
export function locationHistoryDir(override) {
  const explicit = String(override || "").trim();
  if (explicit) return explicit;
  const env = String(process.env.PHONE_LOCATION_HISTORY_DIR || "").trim();
  return env || LOCATION_HISTORY_REL;
}

/**
 * @param {{ path?: string, historyDir?: string }} [opts]
 */
function historyDirForWrite(opts = {}) {
  const explicit = String(opts.historyDir || "").trim();
  if (explicit) return explicit;
  const locPath = String(opts.path || "").trim();
  if (locPath) return join(dirname(locPath), LOCATION_HISTORY_DIRNAME);
  return locationHistoryDir();
}

/** @param {string} iso */
export function locationLogMonthKey(iso) {
  const ms = Date.parse(iso);
  const d = Number.isFinite(ms) ? new Date(ms) : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(d);
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  return y && m ? `${y}-${m}` : "";
}

/** @param {string} dir @param {string} monthKey */
export function locationLogPath(dir, monthKey) {
  return join(dir, `log-${monthKey}.jsonl`);
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function clipStr(raw, max = MAX_PLACE) {
  const s = String(raw || "").trim().replace(/\s+/g, " ");
  if (!s) return "";
  return s.slice(0, max);
}

/**
 * @param {unknown} raw
 * @returns {number|null}
 */
function finiteNumber(raw) {
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown>|null}
 */
export function parseLocationPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const latitude = finiteNumber(src.latitude);
  const longitude = finiteNumber(src.longitude);
  if (latitude == null || longitude == null) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return null;
  }

  /** @type {Record<string, unknown>} */
  const out = {
    latitude: Math.round(latitude * 1e6) / 1e6,
    longitude: Math.round(longitude * 1e6) / 1e6,
  };

  const accuracy = finiteNumber(src.accuracyMeters ?? src.accuracy);
  if (accuracy != null && accuracy >= 0 && accuracy < 50_000) {
    out.accuracyMeters = Math.round(accuracy);
  }

  const ts = clipStr(src.timestamp, 40);
  if (ts && !Number.isNaN(Date.parse(ts))) out.timestamp = new Date(ts).toISOString();

  // When the GPS measured this. A heartbeat sends the last fix again with the
  // time of the heartbeat in `timestamp`. Older app versions send no `fixAt`.
  const fixAt = clipStr(src.fixAt, 40);
  if (fixAt && !Number.isNaN(Date.parse(fixAt))) out.fixAt = new Date(fixAt).toISOString();

  const receivedAt = clipStr(src.receivedAt, 40);
  if (receivedAt && !Number.isNaN(Date.parse(receivedAt))) {
    out.receivedAt = new Date(receivedAt).toISOString();
  }

  const source = clipStr(src.source, 24).toLowerCase();
  if (
    source === "ios" ||
    source === "shortcut" ||
    source === "ui" ||
    source === "visit" ||
    source === "geofence" ||
    source === "periodic"
  ) {
    out.source = source;
  }

  const speed = finiteNumber(src.speedMps ?? src.speed);
  if (speed != null && speed >= 0 && speed < 500) {
    out.speedMps = Math.round(speed * 100) / 100;
  }

  const course = finiteNumber(src.courseDegrees ?? src.course);
  if (course != null && course >= 0 && course <= 360) {
    out.courseDegrees = Math.round(course * 10) / 10;
  }

  const altitude = finiteNumber(src.altitudeMeters ?? src.altitude);
  if (altitude != null && altitude > -500 && altitude < 20_000) {
    out.altitudeMeters = Math.round(altitude);
  }

  const visitKind = clipStr(src.visitKind, 24).toLowerCase();
  if (visitKind === "arrival" || visitKind === "departure") {
    out.visitKind = visitKind;
  }

  const placeName = clipStr(src.placeName ?? src.name);
  const locality = clipStr(src.locality);
  const subLocality = clipStr(src.subLocality);
  const administrativeArea = clipStr(src.administrativeArea, 40);
  const postalCode = clipStr(src.postalCode, 20);
  const country = clipStr(src.country, 40);
  const areas = Array.isArray(src.areasOfInterest)
    ? src.areasOfInterest.map((x) => clipStr(x, 80)).filter(Boolean).slice(0, 6)
    : [];

  if (placeName) out.placeName = placeName;
  if (locality) out.locality = locality;
  if (subLocality) out.subLocality = subLocality;
  if (administrativeArea) out.administrativeArea = administrativeArea;
  if (postalCode) out.postalCode = postalCode;
  if (country) out.country = country;
  if (areas.length) out.areasOfInterest = areas;

  const device = parseDeviceContext(src);
  if (device) out.device = device;

  const idiom = clipStr(src.idiom ?? src.deviceIdiom, 16).toLowerCase();
  if (idiom === "phone" || idiom === "iphone") out.idiom = "phone";

  return out;
}

/**
 * iPhone battery / network / audio bundle on a location POST.
 * @param {unknown} raw
 * @returns {Record<string, unknown>|null}
 */
export function parseDeviceContext(raw) {
  if (!raw || typeof raw !== "object") return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const nested =
    src.device && typeof src.device === "object"
      ? /** @type {Record<string, unknown>} */ (src.device)
      : src;
  /** @type {Record<string, unknown>} */
  const out = {};
  const level = finiteNumber(nested.batteryLevel);
  if (level != null && level >= 0 && level <= 100) {
    const fraction = level > 0 && level <= 1 && !Number.isInteger(level);
    out.batteryLevel = Math.round(fraction ? level * 100 : level);
  }
  if (typeof nested.charging === "boolean") out.charging = nested.charging;
  if (typeof nested.lowPowerMode === "boolean") out.lowPowerMode = nested.lowPowerMode;
  const network = clipStr(nested.network, 16).toLowerCase();
  if (NETWORK_SET.has(network)) out.network = network;
  const access = clipStr(nested.locationAccess, 16);
  if (ACCESS_SET.has(access)) out.locationAccess = access;
  if (typeof nested.watchesHome === "boolean") out.watchesHome = nested.watchesHome;
  const ssid = clipStr(nested.ssid, 64);
  if (ssid) out.ssid = ssid;
  const audio = clipStr(nested.audio, 16).toLowerCase();
  if (AUDIO_SET.has(audio)) out.audio = audio;
  const postedAt = clipStr(nested.postedAt, 40);
  if (postedAt && !Number.isNaN(Date.parse(postedAt))) {
    out.postedAt = new Date(postedAt).toISOString();
  }
  return Object.keys(out).length ? out : null;
}

/** @param {Record<string, unknown>|null} loc */
function measuredAt(loc) {
  return Date.parse(String(loc?.fixAt || loc?.timestamp || loc?.receivedAt || ""));
}

/**
 * @param {unknown} raw
 * @param {{ source?: string, path?: string, historyDir?: string }} [opts]
 */
export async function writePhoneLocation(raw, opts = {}) {
  if (!locationIdiomAllowed(raw)) {
    const err = new Error("iPhone location only");
    err.status = 403;
    throw err;
  }
  const parsed = parseLocationPayload(raw);
  if (!parsed) {
    const err = new Error("latitude and longitude required");
    err.status = 400;
    throw err;
  }
  if (opts.source && !parsed.source) parsed.source = opts.source;
  parsed.receivedAt = new Date().toISOString();
  const file = phoneLocationPath(opts.path);
  // A late report goes in the history, and must not move the pin back in time.
  const late =
    Boolean(parsed.fixAt) ||
    Date.parse(String(parsed.receivedAt)) - measuredAt(parsed) > LATE_REPORT_MS;
  if (!late || !(measuredAt(await readPhoneLocation(file)) > measuredAt(parsed))) {
    await writeFile(file, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  try {
    await appendLocationHistory(parsed, { historyDir: historyDirForWrite(opts) });
  } catch (err) {
    console.error("[phone-location] history append", err);
  }
  return parsed;
}

/**
 * Same rounded lat/lng and GPS timestamp within ~60s. Arriving and leaving
 * again within a minute are two events.
 * @param {Record<string, unknown>|null|undefined} a
 * @param {Record<string, unknown>|null|undefined} b
 * @param {number} [windowMs]
 */
export function isNearDuplicateLocation(a, b, windowMs = HISTORY_DEDUPE_MS) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (a.latitude !== b.latitude || a.longitude !== b.longitude) return false;
  if ((a.visitKind || "") !== (b.visitKind || "")) return false;
  const ta = reportedAt(a);
  const tb = reportedAt(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return false;
  return Math.abs(ta - tb) < windowMs;
}

/**
 * With `fixAt`, `timestamp` can be hours old: the app sends its last fix again when it opens.
 * @param {Record<string, any>} loc
 */
function reportedAt(loc) {
  return Date.parse(String((loc.fixAt && loc.device?.postedAt) || loc.timestamp || loc.receivedAt || ""));
}

/** @param {string} dir */
export async function listLocationLogFiles(dir) {
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names.filter((n) => /^log-\d{4}-\d{2}\.jsonl$/.test(n)).sort();
}

/** @param {string} file */
async function readLastJsonlObject(file) {
  let raw = "";
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return null;
  }
  const lines = raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  try {
    const parsed = JSON.parse(lines[lines.length - 1]);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {string} [dir] */
export async function readLastHistoryEntry(dir) {
  const root = locationHistoryDir(dir);
  const files = await listLocationLogFiles(root);
  for (let i = files.length - 1; i >= 0; i--) {
    const last = await readLastJsonlObject(join(root, files[i]));
    if (last) return last;
  }
  return null;
}

/**
 * @param {Record<string, unknown>} parsed
 * @param {{ historyDir?: string }} [opts]
 * @returns {Promise<boolean>} true if a line was appended
 */
export async function appendLocationHistory(parsed, opts = {}) {
  const loc = parseLocationPayload(parsed);
  if (!loc) return false;
  const dir = locationHistoryDir(opts.historyDir);
  await mkdir(dir, { recursive: true });
  const prev = await readLastHistoryEntry(dir);
  if (isNearDuplicateLocation(prev, loc)) return false;
  const month = locationLogMonthKey(String(loc.receivedAt || loc.timestamp || ""));
  const file = locationLogPath(dir, month);
  await appendFile(file, `${JSON.stringify(loc)}\n`, "utf8");
  return true;
}

/** @param {string} [dir] */
export async function readLocationHistoryState(dir) {
  const file = join(locationHistoryDir(dir), "state.json");
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

/** @param {string} [dir] */
export async function hasUnprocessedLocationPoints(dir) {
  const last = await readLastHistoryEntry(dir);
  const latest = String(last?.receivedAt || last?.timestamp || "").trim();
  if (!latest || Number.isNaN(Date.parse(latest))) return false;
  const state = await readLocationHistoryState(dir);
  const cursor = String(state?.lastProcessedReceivedAt || "").trim();
  if (!cursor || Number.isNaN(Date.parse(cursor))) return true;
  return Date.parse(latest) > Date.parse(cursor);
}

/** @param {string} [path] */
export async function readPhoneLocation(path) {
  try {
    const raw = JSON.parse(await readFile(phoneLocationPath(path), "utf8"));
    return parseLocationPayload(raw);
  } catch {
    return null;
  }
}

/**
 * Prefer a location object already on this turn (iOS uiContext), else disk.
 * @param {string} email
 * @param {Record<string, unknown>|null|undefined} uiContext
 */
export async function resolvePhoneLocation(email, uiContext) {
  if (!isYanLocationUser(email)) return null;
  const fromUi = parseLocationPayload(uiContext?.phoneLocation);
  if (fromUi) {
    writePhoneLocation(fromUi, { source: fromUi.source || "ui" }).catch((err) => {
      console.error("[phone-location] persist ui", err);
    });
    return fromUi;
  }
  return readPhoneLocation();
}

function ageLabel(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return "just now";
  if (mins === 1) return "1 minute ago";
  if (mins < 60) return `${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  if (hours === 1) return "1 hour ago";
  if (hours < 48) return `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function placeLabel(loc) {
  const bits = [];
  if (Array.isArray(loc.areasOfInterest) && loc.areasOfInterest[0]) {
    bits.push(String(loc.areasOfInterest[0]));
  }
  if (loc.placeName && loc.placeName !== loc.locality) bits.push(String(loc.placeName));
  if (loc.subLocality) bits.push(String(loc.subLocality));
  if (loc.locality) bits.push(String(loc.locality));
  if (loc.administrativeArea) bits.push(String(loc.administrativeArea));
  const seen = new Set();
  return bits.filter((b) => {
    const k = b.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).join(", ");
}

/**
 * One Live-context line, or null when there is no fix.
 * @param {Record<string, unknown>|null|undefined} loc
 */
export function formatPhoneLocationLine(loc) {
  const parsed = parseLocationPayload(loc);
  if (!parsed) return null;
  const whenIso = String(parsed.timestamp || parsed.receivedAt || "");
  const when = whenIso && !Number.isNaN(Date.parse(whenIso)) ? ageLabel(whenIso) : "time unknown";
  const stale =
    whenIso && Date.now() - Date.parse(whenIso) > STALE_AFTER_MS ? " stale" : "";
  const place = placeLabel(parsed);
  const acc =
    typeof parsed.accuracyMeters === "number" ? `, ±${parsed.accuracyMeters} m` : "";
  const coords = `${parsed.latitude}, ${parsed.longitude}`;
  const head = place ? `${place} (${coords})` : coords;
  return `Phone location: ${head}${acc}, ${when}${stale}.`;
}

/**
 * Constant-time compare for the optional Shortcut ingest token.
 * @param {string|null|undefined} provided
 */
export function ingestTokenMatches(provided) {
  const expected = String(process.env.LOCATION_INGEST_TOKEN || "").trim();
  const got = String(provided || "").trim();
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
