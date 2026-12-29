/**
 * Dump clocks and speaker labels for nightly writers.
 * iMessage sqlite `at` is UTC with no suffix. Agents paste it as local unless
 * we also give them atLocal and a speaker they cannot confuse with the chat.
 */

import { textHasAgentSentFooter } from "./imessage-mention.js";

export const DEFAULT_LOCAL_TZ = "America/Los_Angeles";

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * @param {unknown} raw
 */
export function parseDumpAt(raw) {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  if (s.includes("T") || /Z$/i.test(s) || /[+-]\d{2}:\d{2}$/.test(s)) {
    return Date.parse(s);
  }
  return Date.parse(`${s.replace(" ", "T")}Z`);
}

/**
 * @param {unknown} raw
 */
export function isoUtcFromDumpAt(raw) {
  const ms = parseDumpAt(raw);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toISOString();
}

/**
 * @param {unknown} raw
 */
export function phoneDigits(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) return d;
  if (d.length === 10) return `1${d}`;
  return d;
}

/**
 * First name writers can copy. Phones stay phones.
 * @param {unknown} raw
 */
export function givenName(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("+") || /^\d+$/.test(s)) return s;
  const beforeAt = s.includes("@") ? s.slice(0, s.indexOf("@")) : s;
  const token = beforeAt.split(/[\s._-]+/).filter(Boolean)[0] || "";
  if (!token) return s;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * @param {unknown} raw
 * @param {string} [timeZone]
 */
export function formatAtLocal(raw, timeZone = DEFAULT_LOCAL_TZ) {
  const ms = parseDumpAt(raw);
  if (!Number.isFinite(ms)) return "";
  const tz = String(timeZone || DEFAULT_LOCAL_TZ);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  const weekday = get("weekday");
  const month = get("month");
  const day = get("day");
  const hour = get("hour");
  const minute = get("minute");
  const dayPeriod = get("dayPeriod");
  if (!weekday || !month || !day) return "";
  return `${weekday} ${month} ${day}, ${hour}:${minute} ${dayPeriod} PT`;
}

/**
 * @param {string} dateKey
 */
export function addDateKeyDays(dateKey, days) {
  const [y, m, d] = String(dateKey)
    .split("-")
    .map((n) => Number(n));
  if (!y || !m || !d) return "";
  const dt = new Date(Date.UTC(y, m - 1, d + Number(days || 0)));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * Wall-clock parts of an instant in `timeZone`.
 * @param {number} utcMs
 * @param {string} timeZone
 */
function zonedWallParts(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(utcMs));
  const num = (type) => Number(parts.find((p) => p.type === type)?.value);
  return {
    y: num("year"),
    m: num("month"),
    d: num("day"),
    hour: num("hour"),
    minute: num("minute"),
  };
}

/**
 * Interpret YYYY-MM-DD HH:MM in `timeZone` as a UTC Date.
 * A repeated hour (fall back) keeps the earlier instant, so 1:00 and 1:30
 * happen once. A missing hour (spring forward) moves forward by the gap,
 * so 2:30 becomes 3:30 instead of sliding back to 1:30.
 * @param {string} dateKey
 * @param {string} hm
 * @param {string} [timeZone]
 */
export function zonedLocalToUtc(dateKey, hm, timeZone = DEFAULT_LOCAL_TZ) {
  const tz = String(timeZone || DEFAULT_LOCAL_TZ);
  const [y, mo, d] = String(dateKey)
    .split("-")
    .map((n) => Number(n));
  const [hour, minute] = String(hm)
    .split(":")
    .map((n) => Number(n));
  if (![y, mo, d, hour, minute].every((n) => Number.isFinite(n))) {
    throw new Error(`bad zoned local ${dateKey} ${hm}`);
  }
  const wanted = Date.UTC(y, mo - 1, d, hour, minute);
  let utc = wanted;
  let prev = utc;
  for (let i = 0; i < 4; i++) {
    const got = zonedWallParts(utc, tz);
    const actual = Date.UTC(got.y, got.m - 1, got.d, got.hour, got.minute);
    if (actual === wanted) return new Date(utc);
    prev = utc;
    utc += wanted - actual;
  }
  return new Date(Math.max(utc, prev));
}

const DAY_MINUTES = 24 * 60;

/**
 * The next planned time of a repeat after `now`. It counts from the planned
 * start, so a run that starts late or takes long moves nothing. A repeat of
 * whole days keeps its Pacific clock time when the clocks change. A shorter one
 * stays on its own grid.
 * @param {{ runAt: string, repeatMinutes: number, repeatFrom?: string }} repeat
 *   runAt: the time that was just used, which never comes back.
 *   repeatFrom: the first planned time. Counting from runAt would lose a 2:30 AM
 *   repeat its clock time on the day that has no 2:30.
 * @param {number} [now]
 * @returns {string}
 */
export function nextRepeatAt({ runAt, repeatMinutes, repeatFrom }, now = Date.now()) {
  const from = Date.parse(repeatFrom || runAt);
  const after = Math.max(Date.parse(runAt), now);
  const every = repeatMinutes * 60_000;
  let n = Math.max(1, Math.floor((after - from) / every));
  let slot = (count) => new Date(from + count * every);
  if (repeatMinutes % DAY_MINUTES === 0) {
    const at = zonedWallParts(from, DEFAULT_LOCAL_TZ);
    const two = (value) => String(value).padStart(2, "0");
    const day = `${at.y}-${two(at.m)}-${two(at.d)}`;
    slot = (count) => zonedLocalToUtc(addDateKeyDays(day, (count * repeatMinutes) / DAY_MINUTES), `${two(at.hour)}:${two(at.minute)}`);
  }
  while (slot(n).getTime() <= after) n += 1;
  return slot(n).toISOString();
}

/**
 * YYYY-MM in `timeZone` for an ISO instant. Log files follow the local month,
 * so a 11pm Pacific sample stays in that month when UTC has already rolled.
 * @param {unknown} iso
 * @param {string} [timeZone]
 */
export function pacificMonthKey(iso, timeZone = DEFAULT_LOCAL_TZ) {
  const ms = Date.parse(String(iso || ""));
  const d = Number.isFinite(ms) ? new Date(ms) : new Date();
  const parts = zonedWallParts(d.getTime(), String(timeZone || DEFAULT_LOCAL_TZ));
  if (!parts.y || !parts.m) return "";
  return `${parts.y}-${String(parts.m).padStart(2, "0")}`;
}

/**
 * Weekday of a YYYY-MM-DD calendar date. US zones share the same weekday.
 * @param {string} dateKey
 */
export function dateKeyWeekday(dateKey) {
  const [y, m, d] = String(dateKey)
    .split("-")
    .map((n) => Number(n));
  if (!y || !m || !d) return "";
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return WEEKDAYS[dt.getUTCDay()] || "";
}

/**
 * @param {string} dateKey
 * @param {{ year?: boolean }} [opts]
 */
export function prettyDateKey(dateKey, opts = {}) {
  const [y, m, d] = String(dateKey)
    .split("-")
    .map((n) => Number(n));
  if (!y || !m || !d) return "";
  const weekday = dateKeyWeekday(dateKey);
  const month = MONTHS[m - 1] || "";
  const day = String(d);
  if (opts.year) return `${weekday} ${month} ${day}, ${y}`;
  return `${weekday} ${month} ${day}`;
}

/**
 * @param {string} dateKey
 * @param {string} [timeZone]
 */
export function weekDateHelper(dateKey, timeZone = DEFAULT_LOCAL_TZ) {
  const key = String(dateKey || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return "";
  const tz = String(timeZone || DEFAULT_LOCAL_TZ);
  const job = prettyDateKey(key, { year: true });
  const yest = addDateKeyDays(key, -1);
  const yestPretty = prettyDateKey(yest);
  const [y, m, d] = key.split("-").map((n) => Number(n));
  const wd = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
  const sunday = addDateKeyDays(key, -wd);
  /** @type {string[]} */
  const days = [];
  for (let i = 0; i < 7; i++) {
    const k = addDateKeyDays(sunday, i);
    const label = prettyDateKey(k);
    if (k === key) days.push(`${label} (today)`);
    else if (k === yest) days.push(`${label} (yesterday)`);
    else days.push(label);
  }
  const nextSun = prettyDateKey(addDateKeyDays(sunday, 7));
  return [
    `Job date ${job} (${tz}).`,
    `Yesterday (journal day) is ${yestPretty}.`,
    `This week: ${days.join("; ")}.`,
    `Next Sunday is ${nextSun}.`,
    `A chat or mail that says Thursday without a date means this week's Thursday, not a guess.`,
    `Convert weekday words (tmmr, Thursday this week, Sunday) to YYYY-MM-DD in this zone before writing them.`,
  ].join(" ");
}

/**
 * @param {Iterable<Record<string, unknown>>} [people]
 * @returns {Map<string, string>}
 */
export function contactHandleNames(people) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const put = (key, label) => {
    const k = String(key || "").trim().toLowerCase();
    if (!k || !label || map.has(k)) return;
    map.set(k, label);
  };
  for (const p of people || []) {
    const label = String(p.first || "").trim() || givenName(p.name);
    if (!label) continue;
    for (const token of String(p.phones || "").split(/[,;]|\s+(?=\+)/)) {
      const digits = phoneDigits(token);
      if (digits.length >= 10) {
        put(digits, label);
        put(`+${digits}`, label);
      }
    }
    const whole = phoneDigits(p.phones);
    if (whole.length >= 10 && whole.length <= 11) {
      put(whole, label);
      put(`+${whole}`, label);
    }
    for (const token of String(p.emails || "").split(/[\s,;]+/)) {
      const email = String(token || "").trim().toLowerCase();
      if (email.includes("@")) put(email, label);
    }
  }
  return map;
}

/**
 * @param {unknown} handle
 * @param {Map<string, string>|undefined|null} names
 */
export function lookupSpeakerName(handle, names) {
  if (!names || typeof names.get !== "function") return "";
  const raw = String(handle || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (names.has(lower)) return names.get(lower) || "";
  const digits = phoneDigits(raw);
  if (digits && names.has(digits)) return names.get(digits) || "";
  if (digits && names.has(`+${digits}`)) return names.get(`+${digits}`) || "";
  return "";
}

/**
 * Display name of who said the line. Never the 1:1 chat title on a fromMe row.
 * @param {Record<string, unknown>} message
 * @param {Map<string, string>|undefined|null} [names]
 */
export function speakerLabel(message, names) {
  if (
    message?.fromAgent === true ||
    textHasAgentSentFooter(message?.text)
  ) {
    return "Agent";
  }
  if (message?.fromMe) return "Yan";
  const from = String(message?.from || "").trim();
  if (from) {
    return (
      lookupSpeakerName(message.fromEmail, names) ||
      givenName(from) ||
      from
    );
  }
  const who = String(message?.who || "");
  if (who === "yan") return "Yan";
  const looked =
    lookupSpeakerName(message?.handle, names) ||
    lookupSpeakerName(message?.chatId, names) ||
    lookupSpeakerName(who, names);
  if (looked) return looked;
  if (who === "them") {
    const chat = String(message?.chat || "").trim();
    if (chat && !chat.startsWith("+") && !/^chat/i.test(chat)) {
      return givenName(chat) || chat;
    }
    return "them";
  }
  if (who) return givenName(who) || who;
  return "them";
}

/**
 * Stamp UTC `at`, Pacific `atLocal`, and `speaker` onto a dump row.
 * @param {Record<string, unknown>} msg
 * @param {{ names?: Map<string, string>|null, timeZone?: string }} [opts]
 */
export function applyDumpClock(msg, opts = {}) {
  if (!msg || typeof msg !== "object") return msg;
  const iso = isoUtcFromDumpAt(msg.at);
  if (iso) msg.at = iso;
  msg.atLocal = formatAtLocal(msg.at, opts.timeZone);
  msg.fromAgent =
    msg.fromAgent === true || textHasAgentSentFooter(msg.text);
  msg.speaker = speakerLabel(msg, opts.names);
  return msg;
}
