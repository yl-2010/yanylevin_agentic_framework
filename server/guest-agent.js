/**
 * Other people calling @agent on iMessage, Teams, WhatsApp, TikTok, and Instagram.
 * Yan fromMe stays on the existing Personal Agent path. This module is
 * contacts, clock-hour limits, and guest model pick.
 */

import { readFile, writeFile } from "node:fs/promises";
import { listEntities } from "./brain-lib.js";
import { contactMatchesQuery } from "./contacts-read.js";
import {
  applyAgentSentFooter,
  isClassOf2028Thread,
  isGradeWideThread,
  isJypeThread,
  isNoWaterThread,
  messageForcesGrok,
  normalizeIMessageOrigin,
  replyTargetForMessage,
} from "./imessage-mention.js";
import { sendIMessage } from "./imessage-send.js";
import { sendWhatsApp } from "./whatsapp-send.js";
import { isDirectChatId } from "./imessage-read.js";
import { sendTeamsMessage } from "./school-teams.js";
import { normalizeTeamsOrigin } from "./teams-mention.js";
import {
  isJypeMember,
  jypeEmailForSlug,
  jypeMember,
  originIsJypeThread,
} from "./jype.js";

export const GUEST_LIMITS_PATH = "/tmp/yanylevin-guest-agent-limits.json";
export const GUEST_TZ = "America/Los_Angeles";
export const HOURLY_LIMIT = 10;
export const FRIEND_HOURLY_LIMIT = 20;
/** @agentg turns per Pacific day for anyone who is not a JYPE member. */
export const AGENTG_DAILY_LIMIT = 5;
/** Family @agentg hourly cap. The names live in the private block below. */
export const ADI_SLUG =
  "";
export const ADI_AGENTG_HOURLY = 10;
const AGENTG_HOURLY_SLUGS = new Set([
]);
export const CONTACTS_TTL_MS = 60_000;
export const PEOPLE_TTL_MS = 60_000;

export const HOURLY_BY_SLUG = {
};

/** No hourly cap, no @agentg daily cap, no Grok ceiling. @agent stays Composer. */
export const UNCAPPED_GUEST_SLUGS = new Set([
]);

/** Quota keys that still match when the people card has not loaded. */
const UNCAPPED_QUOTA_KEYS = new Set([
]);

/**
 * @agent is Composer with no hourly cap. @agentg does not use this.
 * Those turns still return before the counter when the caller is a JYPE member.
 */
export const UNLIMITED_COMPOSER_SLUGS = new Set([
]);

const UNLIMITED_COMPOSER_KEYS = new Set([
]);

/** Display name or given name to slug. Teams often sends the name and no email. */
const KNOWN_DISPLAY_SLUGS = {
};

/** Emails that still resolve when the people list has not loaded. */
const KNOWN_EMAIL_SLUGS = {
};

const ADI_QUOTA_KEYS = new Set([
]);

export function isUncappedGuest(slug) {
  const key = String(slug || "").trim().toLowerCase();
  return UNCAPPED_GUEST_SLUGS.has(key) || UNCAPPED_QUOTA_KEYS.has(key);
}

export function isUnlimitedComposerGuest(slug) {
  const key = String(slug || "").trim().toLowerCase();
  return UNLIMITED_COMPOSER_SLUGS.has(key) || UNLIMITED_COMPOSER_KEYS.has(key);
}

/**
 * Slug for a known guest when the brain people list is empty or missing them.
 * Email wins. A display name is enough on its own, because Teams often sends
 * the name and leaves the email blank.
 * @param {{ email?: string, name?: string, handle?: string }} ids
 */
export function knownGuestSlug(ids = {}) {
  const handle = String(ids.handle || "").trim();
  const mail = normalizeEmail(
    ids.email || (handle.includes("@") ? handle : "")
  );
  if (mail) {
    const member = jypeMember(mail);
    if (member?.slug && member.slug !== "yan-levin") return member.slug;
    if (KNOWN_EMAIL_SLUGS[mail]) return KNOWN_EMAIL_SLUGS[mail];
  }
  const full = String(ids.name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (KNOWN_DISPLAY_SLUGS[full]) return KNOWN_DISPLAY_SLUGS[full];
  const given = givenNameOf(full);
  if (KNOWN_DISPLAY_SLUGS[given]) return KNOWN_DISPLAY_SLUGS[given];
  return "";
}

export function hourlyLimitForSlug(slug) {
  if (isUncappedGuest(slug)) return Infinity;
  const n = Number(HOURLY_BY_SLUG[String(slug || "")]);
  return n > 0 ? n : HOURLY_LIMIT;
}

/**
 * @agentg per Pacific hour for this person. 0 means the 5/day cap.
 * Adi, Rajasi, and Michael have their own Grok bucket. Their @agent does not use it.
 * @param {string} [slug]
 * @param {string} [personKey]
 */
export function agentgHourlyLimitFor(slug, personKey = "") {
  const s = String(slug || "").trim().toLowerCase();
  const k = String(personKey || "").trim().toLowerCase();
  if (
    AGENTG_HOURLY_SLUGS.has(s) ||
    AGENTG_HOURLY_SLUGS.has(k) ||
    ADI_QUOTA_KEYS.has(s) ||
    ADI_QUOTA_KEYS.has(k)
  ) {
    return ADI_AGENTG_HOURLY;
  }
  return 0;
}

/**
 * Example Classmate, iMessage only. No hourly cap, no @agentg daily cap,
 * every turn on Grok 4.7 high. Teams stays on the normal contact path.
 * Exclusive end, so 10:33 PM PT 2026-10-06 is already the old limits.
 */
export const NIKHIL_IMESSAGE_BOOST_SLUG =
  "";
export const NIKHIL_IMESSAGE_BOOST_FROM_MS = Date.parse(
  "2026-10-05T22:29:00-07:00"
);
export const NIKHIL_IMESSAGE_BOOST_UNTIL_MS = Date.parse(
  "2026-10-06T22:33:00-07:00"
);

export function exampleImessageBoostActive(slug, platform, now = new Date()) {
  if (platform !== "imessage") return false;
  if (String(slug || "") !== NIKHIL_IMESSAGE_BOOST_SLUG) return false;
  const t = now instanceof Date ? now.getTime() : Number(now);
  return (
    t >= NIKHIL_IMESSAGE_BOOST_FROM_MS && t < NIKHIL_IMESSAGE_BOOST_UNTIL_MS
  );
}

/** Teams Class of 2028 only. Yan is fromMe and never hits this. */
export const TEAMS_CLASS_OF_2028_ALLOW_SLUGS = new Set([
]);

export const TEAMS_CLASS_OF_2028_ALLOW_GIVEN = new Set([
]);

export const GUEST_COMPOSER_SPEC = {
  id: "composer-2.5",
  params: [{ id: "fast", value: "false" }],
};

export const GUEST_FRIEND_COMPOSER_SPEC = {
  id: "composer-2.5",
  params: [{ id: "fast", value: "false" }],
};

/** Grok for @agent (iMessage, Teams 1:1, JYPE iMessage). Fast off. */
export const GUEST_GROK_SPEC = {
  id: "grok-4.7",
  params: [
    { id: "context", value: "500k" },
    { id: "reasoning_effort", value: "high" },
    { id: "fast", value: "false" },
  ],
};

/** @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} spec */
export function copyModelSpec(spec) {
  return {
    id: String(spec?.id || ""),
    params: (spec?.params || []).map((p) => ({
      id: String(p.id),
      value: String(p.value),
    })),
  };
}

/** Fast off, keep other params (reasoning_effort, context, etc.). */
export function withoutFast(spec) {
  const next = copyModelSpec(spec);
  next.params = next.params.filter((p) => p.id !== "fast");
  next.params.push({ id: "fast", value: "false" });
  return next;
}

export function isFriendGuest(slug, name = "") {
  if (HOURLY_BY_SLUG[String(slug || "")]) return true;
  return TEAMS_CLASS_OF_2028_ALLOW_GIVEN.has(givenNameOf(name).toLowerCase());
}

const PLATFORMS = ["imessage", "teams", "whatsapp", "tiktok", "instagram"];

/**
 * @param {unknown} raw
 * @returns {"imessage"|"teams"|"whatsapp"|"tiktok"|"instagram"}
 */
export function guestPlatform(raw) {
  const p = String(raw || "").trim().toLowerCase();
  if (p === "teams" || p === "whatsapp" || p === "tiktok" || p === "instagram") return p;
  return "imessage";
}

/** @type {{ at: number, rows: object[]|null }} */
let contactsCache = { at: 0, rows: null };
/** @type {{ at: number, rows: object[]|null }} */
let peopleCache = { at: 0, rows: null };

export function resetGuestAgentCaches() {
  contactsCache = { at: 0, rows: null };
  peopleCache = { at: 0, rows: null };
}

export function phoneDigits(raw) {
  return String(raw || "").replace(/\D/g, "");
}

export function phonesMatch(a, b) {
  const da = phoneDigits(a);
  const db = phoneDigits(b);
  if (!da || !db) return false;
  if (da === db) return true;
  const last10 = (s) => (s.length >= 10 ? s.slice(-10) : "");
  const a10 = last10(da);
  const b10 = last10(db);
  return Boolean(a10 && a10 === b10);
}

export function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

/**
 * @param {Date} date
 * @param {string} [tz]
 */
export function zonedParts(date, tz = GUEST_TZ) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
  });
  /** @type {Record<string, string>} */
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: Number(parts.hour),
  };
}

export function hourKey(date, tz = GUEST_TZ) {
  const p = zonedParts(date, tz);
  return `${p.year}-${p.month}-${p.day}T${String(p.hour).padStart(2, "0")}`;
}

export function dayKey(date, tz = GUEST_TZ) {
  const p = zonedParts(date, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Next Pacific clock hour, like "6:00 PM".
 * @param {Date} date
 * @param {string} [tz]
 */
export function formatRetryAt(date, tz = GUEST_TZ) {
  const p = zonedParts(date, tz);
  const nextHour = (p.hour + 1) % 24;
  const hour12 = nextHour % 12 || 12;
  const ampm = nextHour < 12 ? "AM" : "PM";
  return `${hour12}:00 ${ampm}`;
}

export function formatRateLimitMessage(retryAt) {
  return `Your hourly rate limit has been reached. Try again at ${retryAt}.`;
}

export function formatAgentgDailyLimitMessage() {
  return "Your daily @agentg limit has been reached. Try again tomorrow.";
}

/**
 * @param {{ name: string, platform: string, text: string }} opts
 */
export function formatGuestUserBubble(opts) {
  const name = String(opts?.name || "someone").trim() || "someone";
  const platform = String(opts?.platform || "").trim() || "iMessage";
  const text = String(opts?.text || "").trim();
  return `From ${name} on ${platform}:\n\n${text}`;
}

export function platformLabel(platform) {
  const p = guestPlatform(platform);
  if (p === "teams") return "Teams";
  if (p === "whatsapp") return "WhatsApp";
  if (p === "tiktok") return "TikTok";
  if (p === "instagram") return "Instagram";
  return "iMessage";
}

export function personSlug(entity) {
  return String(entity?.id || "")
    .replace(/^people\//, "")
    .trim();
}

export function givenNameOf(raw) {
  const name = String(raw || "").trim();
  if (!name) return "";
  return name.split(/\s+/)[0];
}

/**
 * @param {object} row
 * @param {string} handle
 */
export function contactHasHandle(row, handle) {
  const h = String(handle || "").trim();
  if (!h || !row) return false;
  if (h.includes("@")) {
    const emails = String(row.emails || "")
      .toLowerCase()
      .split(/[\s,;]+/)
      .filter(Boolean);
    return emails.includes(h.toLowerCase());
  }
  const phones = String(row.phones || "");
  if (phonesMatch(phones, h)) return true;
  for (const part of phones.split(/[\s,;|/]+/)) {
    if (part && phonesMatch(part, h)) return true;
  }
  return contactMatchesQuery(row, h);
}

function emailsOf(entity) {
  const fields = entity?.fields || {};
  const raw = Array.isArray(fields.emails) ? fields.emails : [];
  return raw.map((e) => normalizeEmail(e)).filter(Boolean);
}

function phonesOf(entity) {
  const fields = entity?.fields || {};
  return Array.isArray(fields.phones) ? fields.phones : [];
}

function aliasesOf(entity) {
  const fields = entity?.fields || {};
  const raw = Array.isArray(fields.aliases) ? fields.aliases : [];
  return raw.map((a) => String(a || "").trim().toLowerCase()).filter(Boolean);
}

/**
 * @param {object} entity
 * @param {{ handle?: string, email?: string, name?: string }} ids
 */
export function personMatches(entity, ids) {
  if (!entity) return false;
  const handle = String(ids?.handle || "").trim();
  const email = normalizeEmail(ids?.email || (handle.includes("@") ? handle : ""));
  const name = String(ids?.name || "").trim().toLowerCase();
  const emails = emailsOf(entity);
  const phones = phonesOf(entity);
  if (email && emails.includes(email)) return true;
  if (handle && !handle.includes("@") && phones.some((p) => phonesMatch(p, handle))) {
    return true;
  }
  if (!name) return false;
  const full = String(entity.name || "").trim().toLowerCase();
  if (full && full === name) return true;
  const aliases = aliasesOf(entity);
  if (aliases.includes(name)) return true;
  return false;
}

function identifierMatch(entity, ids) {
  const handle = String(ids?.handle || "").trim();
  const email = normalizeEmail(ids?.email || (handle.includes("@") ? handle : ""));
  const emails = emailsOf(entity);
  const phones = phonesOf(entity);
  if (email && emails.includes(email)) return true;
  if (handle && !handle.includes("@") && phones.some((p) => phonesMatch(p, handle))) {
    return true;
  }
  return false;
}

function tiktokHandleKey(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
}

function tiktokHandlesOf(entity) {
  const raw = entity?.fields?.tiktok;
  const list = Array.isArray(raw) ? raw : raw == null || raw === "" ? [] : [raw];
  return list.map((value) => tiktokHandleKey(value)).filter(Boolean);
}

/**
 * Person card whose fields.tiktok is this handle. A display name, alias,
 * phone, or email does not count. The field may be a string or an array.
 * @param {object[]|null|undefined} people
 * @param {unknown} handle
 */
export function findPersonByTikTok(people, handle) {
  const needle = tiktokHandleKey(handle);
  if (!needle) return null;
  const list = Array.isArray(people) ? people : [];
  const hits = list.filter((person) => tiktokHandlesOf(person).includes(needle));
  return hits.length === 1 ? hits[0] : null;
}

function instagramHandleKey(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
}

function instagramHandlesOf(entity) {
  const raw = entity?.fields?.instagram;
  const list = Array.isArray(raw) ? raw : raw == null || raw === "" ? [] : [raw];
  return list.map((value) => instagramHandleKey(value)).filter(Boolean);
}

/**
 * Person card whose fields.instagram is this handle. A display name, alias,
 * phone, or email does not count. The field may be a string or an array.
 * @param {object[]|null|undefined} people
 * @param {unknown} handle
 */
export function findPersonByInstagram(people, handle) {
  const needle = instagramHandleKey(handle);
  if (!needle) return null;
  const list = Array.isArray(people) ? people : [];
  const hits = list.filter((person) => instagramHandlesOf(person).includes(needle));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * @param {object[]} people
 * @param {{ handle?: string, email?: string, name?: string }} ids
 */
export function resolvePerson(people, ids) {
  const list = Array.isArray(people) ? people : [];
  const hits = list.filter((p) => personMatches(p, ids));
  if (hits.length === 1) return hits[0];
  const exact = hits.filter((p) => identifierMatch(p, ids));
  if (exact.length === 1) return exact[0];
  const fullName = String(ids?.name || "").trim().toLowerCase();
  if (fullName.includes(" ")) {
    const named = hits.filter(
      (p) => String(p.name || "").trim().toLowerCase() === fullName
    );
    if (named.length === 1) return named[0];
  }
  return null;
}

/**
 * List label for a DM whose chat id is a phone number.
 * Uses the given name when that name is how the card is aliased.
 * A card whose aliases are only the full name keeps the full name,
 * so "Some Oracle" does not become "Some".
 * No unique person returns "".
 * @param {object[]|null|undefined} people
 * @param {unknown} handle
 */
export function personLabelForHandle(people, handle) {
  const raw = String(handle || "").trim();
  const digits = phoneDigits(raw);
  if (!raw || raw.includes("@") || digits.length < 10) return "";
  const person = resolvePerson(people, { handle: raw });
  if (!person) return "";
  const name = String(person.name || "").replace(/\s+/g, " ").trim();
  if (!name) return "";
  const given = givenNameOf(name);
  const aliases = aliasesOf(person);
  if (!aliases.length || aliases.includes(given.toLowerCase())) return given;
  return name;
}

export function displayGivenName({ person, contact, fromName }) {
  if (person?.name) return givenNameOf(person.name) || "someone";
  const first = String(contact?.first || "").trim();
  if (first) return first;
  const from = givenNameOf(fromName);
  if (from) return from;
  const contactName = givenNameOf(contact?.name);
  if (contactName) return contactName;
  return "someone";
}

/**
 * @param {unknown} raw
 */
export function parseLimitState(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  /** @type {Record<string, Record<string, { hourKey: string, hourCount: number, dayKey: string, grokCount: number }>> & { agentg?: Record<string, { dayKey: string, count: number }> }} */
  const out = { imessage: {}, teams: {}, agentg: {} };
  for (const platform of PLATFORMS) {
    const bag = src[platform] && typeof src[platform] === "object" ? src[platform] : {};
    /** @type {Record<string, { hourKey: string, hourCount: number, dayKey: string, grokCount: number }>} */
    const next = {};
    for (const [key, row] of Object.entries(bag)) {
      const id = String(key || "").trim();
      if (!id) continue;
      const rec = row && typeof row === "object" ? row : {};
      next[id] = {
        hourKey: String(rec.hourKey || ""),
        hourCount: Math.max(0, Number(rec.hourCount) || 0),
        dayKey: String(rec.dayKey || ""),
        grokCount: Math.max(0, Number(rec.grokCount) || 0),
        agentgHourKey: String(rec.agentgHourKey || ""),
        agentgHourCount: Math.max(0, Number(rec.agentgHourCount) || 0),
      };
    }
    out[platform] = next;
  }
  const agentgBag = src.agentg && typeof src.agentg === "object" ? src.agentg : {};
  /** @type {Record<string, { dayKey: string, count: number }>} */
  const agentg = {};
  for (const [key, row] of Object.entries(agentgBag)) {
    const id = String(key || "").trim();
    if (!id) continue;
    const rec = row && typeof row === "object" ? row : {};
    agentg[id] = {
      dayKey: String(rec.dayKey || ""),
      count: Math.max(0, Number(rec.count) || 0),
    };
  }
  out.agentg = agentg;
  return out;
}

export async function loadLimitState(path = GUEST_LIMITS_PATH) {
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    return parseLimitState(raw);
  } catch {
    return parseLimitState({});
  }
}

export async function saveLimitState(state, path = GUEST_LIMITS_PATH) {
  const next = parseLimitState(state);
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

/**
 * Count one guest @agent against the clock-hour and (if eligible) Grok day.
 * @param {{
 *   platform: 'imessage'|'teams',
 *   personKey: string,
 *   slug?: string,
 *   now?: Date,
 *   statePath?: string,
 *   agentg?: boolean,
 * }} opts
 */
export async function takeGuestSlot(opts) {
  const platform = guestPlatform(opts.platform);
  const personKey = String(opts.personKey || "").trim();
  const slug = String(opts.slug || "").trim();
  const now = opts.now || new Date();
  const path = opts.statePath || GUEST_LIMITS_PATH;
  const countAgentg = opts.agentg === true;
  if (!personKey) {
    return { overHourly: true, overDaily: false, useGrok: false };
  }
  const state = await loadLimitState(path);
  const hour = hourKey(now);
  const day = dayKey(now);
  const bag = state[platform];
  const row = bag[personKey] || {
    hourKey: "",
    hourCount: 0,
    dayKey: "",
    grokCount: 0,
    agentgHourKey: "",
    agentgHourCount: 0,
  };
  if (row.hourKey !== hour) {
    row.hourKey = hour;
    row.hourCount = 0;
    row.grokCount = 0;
  }
  if (row.agentgHourKey !== hour) {
    row.agentgHourKey = hour;
    row.agentgHourCount = 0;
  }
  if (row.dayKey !== day) {
    row.dayKey = day;
    row.grokCount = 0;
  }
  const uncapped = isUncappedGuest(slug) || isUncappedGuest(personKey);
  const composerOpen =
    !countAgentg &&
    (isUnlimitedComposerGuest(slug) || isUnlimitedComposerGuest(personKey));
  const boosted = exampleImessageBoostActive(slug, platform, now);
  const agentgHourlyCap =
    !boosted && !uncapped && countAgentg
      ? agentgHourlyLimitFor(slug, personKey)
      : 0;
  if (agentgHourlyCap > 0) {
    if (row.agentgHourCount >= agentgHourlyCap) {
      bag[personKey] = row;
      await saveLimitState(state, path);
      return {
        overHourly: true,
        overDaily: false,
        useGrok: false,
        hourCount: row.agentgHourCount,
      };
    }
    row.agentgHourCount += 1;
    bag[personKey] = row;
    await saveLimitState(state, path);
    return {
      overHourly: false,
      overDaily: false,
      useGrok: true,
      hourCount: row.hourCount,
      grokCount: row.grokCount,
      agentgCount: row.agentgHourCount,
    };
  }
  const hourCap = boosted || uncapped || composerOpen ? Infinity : hourlyLimitForSlug(slug);
  if (row.hourCount >= hourCap) {
    bag[personKey] = row;
    await saveLimitState(state, path);
    return {
      overHourly: true,
      overDaily: false,
      useGrok: false,
      hourCount: row.hourCount,
    };
  }

  const agentgBag = state.agentg;
  const agentgRow = agentgBag[personKey] || { dayKey: "", count: 0 };
  if (agentgRow.dayKey !== day) {
    agentgRow.dayKey = day;
    agentgRow.count = 0;
  }
  if (!boosted && !uncapped && countAgentg && agentgRow.count >= AGENTG_DAILY_LIMIT) {
    agentgBag[personKey] = agentgRow;
    bag[personKey] = row;
    await saveLimitState(state, path);
    return {
      overHourly: false,
      overDaily: true,
      useGrok: false,
      hourCount: row.hourCount,
      agentgCount: agentgRow.count,
    };
  }

  if (!boosted && !uncapped && !composerOpen) row.hourCount += 1;
  const useGrok = countAgentg === true;
  if (countAgentg) {
    agentgRow.count += 1;
    agentgBag[personKey] = agentgRow;
  }
  bag[personKey] = row;
  await saveLimitState(state, path);
  return {
    overHourly: false,
    overDaily: false,
    useGrok: countAgentg ? true : useGrok,
    hourCount: row.hourCount,
    grokCount: row.grokCount,
    agentgCount: countAgentg ? agentgRow.count : undefined,
  };
}

export function isTeamsOneOnOne(message) {
  return String(message?.chatType || "").trim().toLowerCase() === "oneonone";
}

export function isTeamsClassOf2028Chat(message) {
  if (!message || typeof message !== "object") return false;
  if (isTeamsOneOnOne(message)) return false;
  return isClassOf2028Thread(message.chat);
}

export function isAllowedTeamsClassOf2028Caller(slug, fromName) {
  if (TEAMS_CLASS_OF_2028_ALLOW_SLUGS.has(String(slug || "").trim())) return true;
  const given = givenNameOf(fromName).toLowerCase();
  return TEAMS_CLASS_OF_2028_ALLOW_GIVEN.has(given);
}

function viewerLabels(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const row of raw) {
    const label =
      typeof row === "string"
        ? row.trim()
        : String(row?.name || row?.email || "").trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    if (/^yan(\s|$)/i.test(label)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Who will see the outbound reply. dm = 1:1, group = everyone in the thread.
 * @param {'imessage'|'teams'|'whatsapp'|'tiktok'|'instagram'} platform
 * @param {object} message
 */
export function describeGuestAudience(platform, message) {
  const chat = String(message?.chat || "").trim();
  const kind =
    platform === "tiktok" || platform === "instagram"
      ? message?.group === true
        ? "group"
        : "dm"
      : platform === "teams"
        ? isTeamsOneOnOne(message)
          ? "dm"
          : "group"
        : platform === "whatsapp"
          ? message?.direct === true
            ? "dm"
            : "group"
          : isDirectChatId(message?.chatId, message?.handle)
            ? "dm"
            : "group";
  const viewers =
    platform === "teams"
      ? viewerLabels(message?.members || message?.viewers)
      : platform === "tiktok" || platform === "instagram"
        ? viewerLabels(message?.participants)
        : viewerLabels(
            message?.members || message?.viewers || message?.participants
          );
  const gradeWide = kind === "group" && isGradeWideThread(chat);
  return {
    kind,
    threadLabel: chat,
    viewers,
    ...(gradeWide ? { gradeWide: true } : {}),
  };
}

export function quotaKeyFor(handle, slug) {
  if (slug) return slug;
  const h = String(handle || "").trim().toLowerCase();
  const digits = phoneDigits(h);
  if (digits.length >= 10) return `phone:${digits.slice(-10)}`;
  if (h.includes("@")) return `email:${h}`;
  return h ? `id:${h}` : "";
}

async function getCachedContacts(deps = {}) {
  if (Array.isArray(deps.contacts)) return deps.contacts;
  const now = Date.now();
  if (contactsCache.rows && now - contactsCache.at < CONTACTS_TTL_MS) {
    return contactsCache.rows;
  }
  const list =
    deps.listContacts ||
    (await import("./contacts-read.js")).listContacts;
  let rows = [];
  try {
    rows = await list();
  } catch {
    rows = [];
  }
  const listRows = Array.isArray(rows) ? rows : [];
  contactsCache = { at: now, rows: listRows };
  return listRows;
}

export function getCachedPeople(deps = {}) {
  if (Array.isArray(deps.people)) return deps.people;
  const now = Date.now();
  if (peopleCache.rows && now - peopleCache.at < PEOPLE_TTL_MS) {
    return peopleCache.rows;
  }
  let rows = [];
  let failed = false;
  try {
    const listed = deps.listPeople
      ? { entities: deps.listPeople(), problems: [] }
      : listEntities();
    const entities = Array.isArray(listed?.entities)
      ? listed.entities
      : Array.isArray(listed)
        ? listed
        : [];
    rows = entities.filter((e) => {
      const kind = String(e?.kind || "");
      const id = String(e?.id || "");
      return kind === "person" || id.startsWith("people/");
    });
    failed = !rows.length && Array.isArray(listed?.problems) && listed.problems.length > 0;
  } catch {
    failed = true;
    rows = [];
  }
  if (failed) {
    if (Array.isArray(peopleCache.rows) && peopleCache.rows.length) return peopleCache.rows;
    return [];
  }
  peopleCache = { at: now, rows };
  return rows;
}

/**
 * JYPE group @agent. Composer 2.5, Fast off, on every platform.
 * @agentg does not use this.
 * @param {string} [_platform]
 */
export function jypeMentionModelSpec(_platform) {
  return copyModelSpec(GUEST_COMPOSER_SPEC);
}

function mentionModelForGuest() {
  return copyModelSpec(GUEST_COMPOSER_SPEC);
}

function messageIsJypeThread(message) {
  return originIsJypeThread(message) || isJypeThread(message?.chat);
}

function isJypeGuestCaller(slug, email, name) {
  if (jypeEmailForSlug(slug)) return true;
  if (isJypeMember(email)) return true;
  return TEAMS_CLASS_OF_2028_ALLOW_GIVEN.has(givenNameOf(name).toLowerCase());
}

/** Preferred + fallback for a guest @agent turn. Friends stay on Composer if Grok fails. */
export function guestRunModels(caller) {
  const friend = isFriendGuest(caller?.slug, caller?.displayName);
  const preferred = caller?.model ? copyModelSpec(caller.model) : null;
  const composerFallback = friend || caller?.forceGrok;
  return {
    preferred,
    fallback: composerFallback ? copyModelSpec(GUEST_COMPOSER_SPEC) : null,
  };
}

/**
 * Decide what to do with a non-Yan @agent mention.
 * Yan fromMe never belongs here; the poller should skip this.
 *
 * @param {{
 *   platform: 'imessage'|'teams'|'whatsapp'|'tiktok'|'instagram',
 *   message: object,
 *   now?: Date,
 *   contacts?: object[],
 *   people?: object[],
 *   listContacts?: () => Promise<object[]>,
 *   listPeople?: () => object[],
 *   statePath?: string,
 * }} opts
 * @returns {Promise<{
 *   action: 'ignore'|'rate-limit'|'start',
 *   caller?: object,
 *   text?: string,
 *   platform?: string,
 * }>}
 */
export async function evaluateGuestMention(opts) {
  const platform = guestPlatform(opts.platform);
  const message = opts.message || {};
  const now = opts.now || new Date();

  if (message.fromMe === true) {
    return { action: "ignore" };
  }

  const people = getCachedPeople(opts);
  let handle = "";
  let email = "";
  let fromName = "";
  /** @type {object|null} */
  let contact = null;
  let inContacts = false;
  /** @type {object|null} */
  let person = null;
  let slug = "";

  if (platform === "tiktok") {
    handle = String(message.handle || message.senderId || "").trim();
    const senderId = String(message.senderId || "").trim();
    if (!handle && !senderId) return { action: "ignore" };
    person = findPersonByTikTok(people, handle) || findPersonByTikTok(people, senderId);
    if (!person) return { action: "ignore" };
    if (!handle) handle = senderId;
    fromName = String(person.name || "").trim();
    slug = personSlug(person);
    inContacts = true;
  } else if (platform === "instagram") {
    handle = String(message.handle || message.senderId || "").trim();
    const senderId = String(message.senderId || "").trim();
    if (!handle && !senderId) return { action: "ignore" };
    person =
      findPersonByInstagram(people, handle) ||
      findPersonByInstagram(people, senderId);
    if (!person) return { action: "ignore" };
    if (!handle) handle = senderId;
    fromName = String(person.name || "").trim();
    slug = personSlug(person);
    inContacts = true;
  } else if (platform === "imessage") {
    handle = String(message.handle || "").trim();
    if (!handle) return { action: "ignore" };
    let contacts = [];
    try {
      contacts = await getCachedContacts(opts);
    } catch {
      return { action: "ignore" };
    }
    contact = contacts.find((row) => contactHasHandle(row, handle)) || null;
    inContacts = Boolean(contact);
    if (!inContacts) return { action: "ignore" };
    fromName = String(contact.name || contact.first || "").trim();
    if (handle.includes("@")) email = handle;
  } else if (platform === "whatsapp") {
    handle = String(message.handle || message.phone || "").trim();
    fromName = String(message.from || message.senderName || "").trim();
    if (!handle && fromName) handle = fromName;
    if (!handle) return { action: "ignore" };
    inContacts = true;
  } else {
    email = String(message.fromEmail || "").trim();
    fromName = String(message.from || "").trim();
    handle = email || fromName;
    if (!handle) return { action: "ignore" };
    inContacts = true;
  }

  if (platform !== "tiktok" && platform !== "instagram") {
    person = resolvePerson(people, {
      handle,
      email,
      name: fromName || contact?.name,
    });
    if (
      platform === "whatsapp" &&
      person &&
      !identifierMatch(person, { handle, email }) &&
      message.jypeMember !== true &&
      !jypeEmailForSlug(message.jypeSlug)
    ) {
      person = null;
    }
    slug = person ? personSlug(person) : "";
    // WhatsApp push names are not identity. A display name there is just a label.
    if (!slug && platform !== "whatsapp") {
      slug = knownGuestSlug({
        email,
        name: fromName || contact?.name || "",
        handle,
      });
    }
  }
  const displayName = displayGivenName({ person, contact, fromName });
  if (
    platform === "teams" &&
    isTeamsClassOf2028Chat(message) &&
    !isAllowedTeamsClassOf2028Caller(slug, fromName)
  ) {
    return { action: "ignore" };
  }
  if (platform === "imessage" && isNoWaterThread(message)) {
    return { action: "ignore" };
  }
  const personKey = quotaKeyFor(handle, slug);
  if (!personKey) return { action: "ignore" };

  const phoneMatchesPerson =
    Boolean(person) &&
    phonesOf(person).some((p) => phonesMatch(p, handle));
  const jypeCaller =
    platform === "whatsapp"
      ? Boolean(jypeEmailForSlug(message.jypeSlug)) ||
        message.jypeMember === true ||
        (Boolean(jypeEmailForSlug(slug)) && phoneMatchesPerson)
      : isJypeGuestCaller(slug, email, fromName);
  if (messageIsJypeThread(message) && !jypeCaller) return { action: "ignore" };

  const forceGrok = messageForcesGrok(message.text);

  if (platform === "whatsapp" && jypeCaller) {
    return {
      action: "start",
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        audience: describeGuestAudience(platform, message),
        model: forceGrok
          ? copyModelSpec(GUEST_GROK_SPEC)
          : copyModelSpec(GUEST_COMPOSER_SPEC),
        ...(forceGrok ? { forceGrok: true } : {}),
        jypeMember: true,
        ...(messageIsJypeThread(message) ? { workspace: "jype" } : {}),
      },
    };
  }

  if (messageIsJypeThread(message)) {
    return {
      action: "start",
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        audience: describeGuestAudience(platform, message),
        model: forceGrok
          ? copyModelSpec(GUEST_GROK_SPEC)
          : jypeMentionModelSpec(platform),
        workspace: "jype",
        ...(forceGrok ? { forceGrok: true } : {}),
      },
    };
  }

  if (forceGrok && jypeCaller) {
    return {
      action: "start",
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        audience: describeGuestAudience(platform, message),
        model: copyModelSpec(GUEST_GROK_SPEC),
        forceGrok: true,
      },
    };
  }

  if (forceGrok) {
    const slot = await takeGuestSlot({
      platform,
      personKey,
      slug,
      now,
      statePath: opts.statePath,
      agentg: true,
    });
    if (slot.overHourly) {
      return {
        action: "rate-limit",
        platform,
        text: formatRateLimitMessage(formatRetryAt(now)),
      };
    }
    if (slot.overDaily) {
      return {
        action: "rate-limit",
        platform,
        text: formatAgentgDailyLimitMessage(),
      };
    }
    return {
      action: "start",
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        audience: describeGuestAudience(platform, message),
        model: copyModelSpec(GUEST_GROK_SPEC),
        forceGrok: true,
      },
    };
  }

  const slot = await takeGuestSlot({
    platform,
    personKey,
    slug,
    now,
    statePath: opts.statePath,
  });

  if (slot.overHourly) {
    return {
      action: "rate-limit",
      platform,
      text: formatRateLimitMessage(formatRetryAt(now)),
    };
  }

  return {
    action: "start",
    platform,
    caller: {
      displayName,
      slug,
      platform,
      handle,
      inContacts,
      audience: describeGuestAudience(platform, message),
      model: mentionModelForGuest(),
    },
  };
}

/**
 * Programmatic hourly-cap reply. No agent.
 * @param {{
 *   platform: 'imessage'|'teams'|'whatsapp'|'tiktok'|'instagram',
 *   message: object,
 *   text: string,
 *   sendIMessage?: typeof sendIMessage,
 *   sendTeamsMessage?: typeof sendTeamsMessage,
 *   sendWhatsApp?: typeof sendWhatsApp,
 *   sendTikTok?: (opts: { chatId: unknown, sourceId: unknown, text: string, group: unknown }) => Promise<{ ok?: boolean, error?: string, skipped?: string }>,
 *   sendInstagram?: (opts: { threadId: unknown, text: string }) => Promise<{ ok?: boolean, error?: string, skipped?: string }>,
 * }} opts
 */
export async function deliverGuestRateLimit(opts) {
  const text = String(opts.text || "").trim();
  if (!text) return { ok: false, skipped: "empty" };
  const message = opts.message || {};
  if (guestPlatform(opts.platform) === "instagram") {
    const threadId = message.threadId || message.chatId;
    if (threadId == null || String(threadId).trim() === "") {
      return { ok: false, skipped: "no-target" };
    }
    const send =
      opts.sendInstagram || (await import("./instagram-send.js")).sendInstagram;
    return noteRateLimitSend(send({ threadId, text }));
  }
  if (guestPlatform(opts.platform) === "tiktok") {
    const chatId = message.chatId;
    if (chatId == null || String(chatId).trim() === "") {
      return { ok: false, skipped: "no-target" };
    }
    const send =
      opts.sendTikTok || (await import("./tiktok-send.js")).sendTikTok;
    return noteRateLimitSend(
      send({
        chatId,
        sourceId: message.sourceId,
        text,
        group: message.group,
      })
    );
  }
  if (guestPlatform(opts.platform) === "whatsapp") {
    const chat = String(message.chat || message.to || "").trim();
    const chatJid = String(message.chatJid || message.chatId || "").trim();
    if (!chat && !chatJid) return { ok: false, skipped: "no-target" };
    const send = opts.sendWhatsApp || sendWhatsApp;
    return noteRateLimitSend(
      send({
        to: chat || chatJid,
        chat,
        chatJid,
        text: applyAgentSentFooter(text, { platform: "whatsapp", chat }),
        serverPost: true,
      })
    );
  }
  if (opts.platform === "teams") {
    const origin = normalizeTeamsOrigin(message);
    const chat = String(origin?.chatId || origin?.to || origin?.chat || "").trim();
    if (!chat) return { ok: false, skipped: "no-target" };
    const send = opts.sendTeamsMessage || sendTeamsMessage;
    return noteRateLimitSend(send({ chat, text, serverPost: true }));
  }
  const origin = normalizeIMessageOrigin(message);
  const to =
    String(origin?.to || "").trim() ||
    replyTargetForMessage(message) ||
    String(origin?.chatId || origin?.handle || "").trim();
  const chatGuid = String(origin?.chatGuid || message.chatGuid || "").trim();
  if (!to && !chatGuid) return { ok: false, skipped: "no-target" };
  const send = opts.sendIMessage || sendIMessage;
  return noteRateLimitSend(
    send({
      to: to || chatGuid,
      text: applyAgentSentFooter(text, origin),
      chatGuid: chatGuid || undefined,
      serverPost: true,
    })
  );
}

/**
 * The worker refuses a shell send into the calling chat unless serverPost
 * is set. A refused cap notice used to come back ok:false and get dropped.
 * @param {Promise<{ ok?: boolean, error?: string, skipped?: string }>} pending
 */
async function noteRateLimitSend(pending) {
  const result = await pending;
  if (result && result.ok === false && !result.skipped) {
    console.error("[guest-agent] rate-limit send", result.error || "failed");
  }
  return result;
}
