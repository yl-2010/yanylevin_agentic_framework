/**
 * Other people calling @agent on iMessage, Teams, TikTok, and Instagram.
 * Yan fromMe stays on the existing Personal Agent path. This module is
 * contacts, clock-hour limits, and guest model pick.
 */

import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listEntities } from "./brain-lib.js";
import { normalizePhone, YAN_EMAILS, YAN_PHONES } from "./brain-placement-lint.js";
import { contactMatchesQuery } from "./contacts-read.js";
import {
  AGENTG_OFF_REPLY,
  agentgIsOff,
  applyAgentSentFooter,
  effectiveMentionCommand,
  isOwnGradeThread,
  isGradeWideThread,
  isJypeThread,
  isMutedChatThread,
  isAgentOffChat,
  messageMentionCommand,
  normalizeIMessageOrigin,
  replyTargetForMessage,
} from "./imessage-mention.js";
import {
  FABLE_HIGH_SPEC,
  HAIKU_MEDIUM_SPEC,
  OPUS_56_HIGH_SPEC,
  SONNET_MEDIUM_SPEC,
} from "./claude-models.js";
import {
  mentionCommandLimit,
  mentionLimitBand,
} from "./instruction-rank.js";
import {
  allCreditBalances,
  creditBucket,
  creditsBeside,
  noCredits,
  refundCredit,
  settleCredit,
  spendCredit,
  USAGE_CREDITS_PATH,
} from "./usage-credits.js";
import { channelHadSend } from "./channel-send-log.js";
import { sendIMessage } from "./imessage-send.js";
import { isDirectChatId } from "./imessage-read.js";
import { sendTeamsMessage } from "./school-teams.js";
import { normalizeTeamsOrigin } from "./teams-mention.js";
import {
  isJypeMember,
  jypeEmailForSlug,
  jypeMember,
  originIsJypeThread,
} from "./jype.js";
import { canonicalizeEmail, OWNER_EMAIL as YAN_EMAIL } from "./identity.js";
import { channelOriginIsGroup } from "./home-chat-history.js";
import { IN_TEST } from "./in-test.js";


/** A test must not count against a real person. */
export const GUEST_LIMITS_PATH =
  process.env.GUEST_LIMITS_PATH ||
  (IN_TEST
    ? join(tmpdir(), `yanylevin-guest-limits-test-${process.pid}.json`)
    : "/tmp/yanylevin-guest-agent-limits.json");
export const GUEST_TZ = "America/Los_Angeles";
/** Bottom-band @agent turns per Pacific clock hour, per platform. */
export const HOURLY_LIMIT = 10;
/** Middle-band @agent turns per Pacific clock hour, per platform. */
export const FRIEND_HOURLY_LIMIT = 20;
/** Middle-band @agent+ turns per Pacific clock hour, per platform. */
export const AGENT_PLUS_HOURLY_LIMIT = 5;
/** Bottom-band @agent+ turns per Pacific day, per platform. */
export const AGENTG_DAILY_LIMIT = 5;
/** Middle-band @agent! turns per Pacific day, per platform. */
export const AGENT_BANG_DAILY_LIMIT = 1;
export const CONTACTS_TTL_MS = 60_000;
export const PEOPLE_TTL_MS = 60_000;

/** Display name or given name to slug. Teams often sends the name and no email. */
const KNOWN_DISPLAY_SLUGS = {
};

/** Emails that still resolve when the people list has not loaded. */
const KNOWN_EMAIL_SLUGS = {
};

/** People who may get private things of the owner's, so the account has to be theirs. */
const ACCOUNT_CHECK_SLUGS = new Set([
]);

/**
 * True when the phone, email, or account a mention came in on is one of
 * theirs. A slug can come from a display name, so the slug is not proof.
 * The caller record saves the answer as `familyAccess`.
 * @param {string} platform
 * @param {object|null} person
 * @param {{ handle?: string, email?: string }} ids
 */
function accountIsTheirs(platform, person, ids) {
  if (!ACCOUNT_CHECK_SLUGS.has(personSlug(person))) return false;
  // These two find the card by the account itself, never by a name.
  if (platform === "tiktok" || platform === "instagram") return true;
  return identifierMatch(person, ids);
}

/**
 * One key per person, the same on every platform where their account is known:
 * the people card their phone, email or handle is on. An account on no card is
 * its own key, so it stays one person on its own platform. A display name never
 * counts, and "" means nothing checked who it was.
 * @param {string} platform
 * @param {object|null} person
 * @param {object[]|null|undefined} people
 * @param {{ handle?: string, email?: string }} ids
 */
function checkedAccount(platform, person, people, { handle, email }) {
  // These two find the card by the account itself, never by a name.
  if (platform === "tiktok" || platform === "instagram") return personSlug(person);
  const id = String(email || (platform === "imessage" ? handle : "") || "").trim();
  if (!id) return "";
  const cards = (people || []).filter((card) => identifierMatch(card, { handle: id, email }));
  if (cards.length === 1 && personSlug(cards[0])) return personSlug(cards[0]);
  // Not quotaKeyFor: it reads the digits in an email, or the end of a foreign number, as a US phone.
  if (id.includes("@")) return knownGuestSlug({ email: id }) || `email:${normalizeEmail(id)}`;
  const digits = phoneDigits(id);
  return digits ? `phone:${digits.length === 10 ? `1${digits}` : digits}` : "";
}

/**
 * True when a person can use a mention command without a cap, so nothing is
 * saved by reaching that command's model through another one.
 * @param {string} slug
 * @param {string} command
 */
export function commandIsUncapped(slug, command) {
  return mentionLimitFor(slug, "", command).kind === "unlimited";
}

/**
 * Rank slug for a quota check. A people-card slug wins. A leftover
 * id: or email: key still resolves through the known-guest map.
 * @param {string} [slug]
 * @param {string} [personKey]
 */
export function rankSlugForQuota(slug, personKey = "") {
  const raw = String(slug || personKey || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower.startsWith("id:")) {
    return knownGuestSlug({ name: raw.slice(3) }) || "";
  }
  if (lower.startsWith("email:")) {
    return knownGuestSlug({ email: raw.slice(6) }) || "";
  }
  return raw;
}

export function isUncappedGuest(slug, personKey = "") {
  return mentionLimitBand(rankSlugForQuota(slug, personKey)) === "top";
}

export function isUnlimitedAgentGuest(slug, personKey = "") {
  return isUncappedGuest(slug, personKey);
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

export function mentionLimitFor(slug, personKey, command) {
  return mentionCommandLimit(rankSlugForQuota(slug, personKey), command);
}

export function isMiddleHourlyGuest(slug, personKey = "") {
  return mentionLimitBand(rankSlugForQuota(slug, personKey)) === "middle";
}

export function hourlyLimitForSlug(slug, personKey = "", command = "agent") {
  const limit = mentionLimitFor(slug, personKey, command);
  if (limit.kind === "unlimited") return Infinity;
  if (limit.kind === "hourly") return limit.n;
  return 0;
}

/**
 * True when this caller uses a daily bag for @agent+.
 * General population only. Everyone with another cap is unlimited or hourly.
 * @param {string} [slug]
 * @param {string} [personKey]
 */
export function usesDailyGuestCap(slug, personKey = "") {
  return mentionLimitFor(slug, personKey, "agent+").kind === "daily";
}

/**
 * @agent+ per Pacific hour for this person. 0 means no hourly @agent+ bucket.
 * @param {string} [slug]
 * @param {string} [personKey]
 */
export function agentgHourlyLimitFor(slug, personKey = "") {
  const limit = mentionLimitFor(slug, personKey, "agent+");
  if (limit.kind === "hourly") return limit.n;
  return 0;
}

/**
 * A temporary iMessage-only limit boost for one guest. The end is exclusive.
 */
export const GUEST_IMESSAGE_BOOST_SLUG =
  "";
export const GUEST_IMESSAGE_BOOST_FROM_MS =
  0;
export const GUEST_IMESSAGE_BOOST_UNTIL_MS =
  0;

export function guestImessageBoostActive(slug, platform, now = new Date()) {
  if (platform !== "imessage") return false;
  if (String(slug || "") !== GUEST_IMESSAGE_BOOST_SLUG) return false;
  const t = now instanceof Date ? now.getTime() : Number(now);
  return (
    t >= GUEST_IMESSAGE_BOOST_FROM_MS && t < GUEST_IMESSAGE_BOOST_UNTIL_MS
  );
}

/** The Teams chat of the owner's own grade only. The owner is fromMe and never hits this. */
export const TEAMS_GRADE_CHAT_ALLOW_SLUGS = new Set([
]);

export const TEAMS_GRADE_CHAT_ALLOW_GIVEN = new Set([
]);

/** @agent. Haiku 5.5, effort medium. */
export const GUEST_HAIKU_SPEC = HAIKU_MEDIUM_SPEC;

/** @agent+ and, after the off window, @agentg. Sonnet 5.6, effort medium. */
export const GUEST_SONNET_SPEC = SONNET_MEDIUM_SPEC;

/** @agent!. Opus 5.6, effort high. */
export const GUEST_OPUS_56_SPEC = OPUS_56_HIGH_SPEC;

/** @agent$. Fable 5.2, effort high. */
export const GUEST_FABLE_SPEC = FABLE_HIGH_SPEC;

/**
 * @param {string} command
 */
export function mentionModelSpec(command) {
  if (command === "agent+" || command === "agentg") return copyModelSpec(GUEST_SONNET_SPEC);
  if (command === "agent!") return copyModelSpec(GUEST_OPUS_56_SPEC);
  if (command === "agent$") return copyModelSpec(GUEST_FABLE_SPEC);
  return copyModelSpec(GUEST_HAIKU_SPEC);
}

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

export function isFriendGuest(slug, name = "") {
  if (TEAMS_GRADE_CHAT_ALLOW_SLUGS.has(String(slug || "").trim())) return true;
  return TEAMS_GRADE_CHAT_ALLOW_GIVEN.has(givenNameOf(name).toLowerCase());
}

/** jype is the JYPE website and app, which share one count. */
const PLATFORMS = ["imessage", "teams", "tiktok", "instagram", "jype"];

/**
 * @param {unknown} raw
 * @returns {"imessage"|"teams"|"tiktok"|"instagram"|"jype"}
 */
export function guestPlatform(raw) {
  const p = String(raw || "").trim().toLowerCase();
  if (p === "teams" || p === "tiktok" || p === "instagram" || p === "jype") return p;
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
  return "Your daily @agent+ limit has been reached. Try again tomorrow.";
}

export function formatAgentDailyLimitMessage() {
  return "Your daily @agent limit has been reached. Try again tomorrow.";
}

export function formatAgentBangDailyLimitMessage() {
  return "Your daily @agent! limit has been reached. Try again tomorrow.";
}

export function formatAgentBangDeniedMessage() {
  return "@agent! is not available.";
}

export function formatAgentDollarDeniedMessage() {
  return "@agent$ is not available.";
}

export function formatAgentDollarDailyLimitMessage() {
  return "Your daily @agent$ limit has been reached. Try again tomorrow.";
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
  if (p === "tiktok") return "TikTok";
  if (p === "instagram") return "Instagram";
  if (p === "jype") return "JYPE";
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
 * True for the phone and the emails Yan uses in iMessage. A name never answers this.
 * @param {unknown} handle
 */
export function isYanHandle(handle) {
  const h = String(handle || "").trim();
  return h.includes("@") ? canonicalizeEmail(h) === YAN_EMAIL : YAN_PHONES.has(normalizePhone(h));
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
 * so "The Baker" does not become "The".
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
 * First name of the other person in a DM, for the titles of its chats. Found
 * the way a guest's name is, so it is the same whoever wrote the mention.
 * "" for a group, and when nothing names them.
 * @param {string} platform
 * @param {{ chat?: string, chatId?: string, to?: string }|null|undefined} origin
 * @param {{ people?: object[], contacts?: object[] }} [deps]
 */
export async function dmPersonName(platform, origin, deps = {}) {
  if (channelOriginIsGroup(platform, origin) !== false) return "";
  const people = getCachedPeople(deps);
  const chat = String(origin.chat || "").replace(/[\u2066-\u2069]/g, "").trim();
  // A number, an address or an id is not a name.
  const fromName = /[@:]|^[+\d\s().-]+$/.test(chat) ? "" : chat;
  let person = null;
  let contact = null;
  if (platform === "tiktok") person = findPersonByTikTok(people, chat);
  else if (platform === "instagram") person = findPersonByInstagram(people, chat);
  else if (platform === "teams") person = resolvePerson(people, { name: fromName });
  else {
    const handle = String(origin.chatId || origin.to || "").trim();
    if (isYanHandle(handle) || YAN_EMAILS.has(normalizeEmail(handle))) return "";
    person = resolvePerson(people, { handle, name: fromName });
    if (!person) contact = (await getCachedContacts(deps)).find((row) => contactHasHandle(row, handle)) || null;
  }
  const name = givenNameOf(displayGivenName({ person, contact, fromName }));
  return name === "someone" ? "" : name;
}

/**
 * @param {unknown} raw
 */
export function parseLimitState(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  /** @type {Record<string, Record<string, { hourKey: string, hourCount: number, dayKey: string, grokCount: number }>> & { agentg?: Record<string, { dayKey: string, count: number }> }} */
  const out = { imessage: {}, teams: {}, agentg: {}, agent: {}, agentBang: {} };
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
        agentgHourKey: String(rec.agentgHourKey || rec.plusHourKey || ""),
        agentgHourCount: Math.max(
          0,
          Number(rec.agentgHourCount || rec.plusHourCount) || 0
        ),
        plusHourKey: String(rec.plusHourKey || rec.agentgHourKey || ""),
        plusHourCount: Math.max(
          0,
          Number(rec.plusHourCount || rec.agentgHourCount) || 0
        ),
        plusDayKey: String(rec.plusDayKey || ""),
        plusDayCount: Math.max(0, Number(rec.plusDayCount) || 0),
        bangHourKey: String(rec.bangHourKey || ""),
        bangHourCount: Math.max(0, Number(rec.bangHourCount) || 0),
        bangDayKey: String(rec.bangDayKey || ""),
        bangDayCount: Math.max(0, Number(rec.bangDayCount) || 0),
        dollarDayKey: String(rec.dollarDayKey || ""),
        dollarDayCount: Math.max(0, Number(rec.dollarDayCount) || 0),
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
  const agentBag = src.agent && typeof src.agent === "object" ? src.agent : {};
  /** @type {Record<string, { dayKey: string, count: number }>} */
  const agent = {};
  for (const [key, row] of Object.entries(agentBag)) {
    const id = String(key || "").trim();
    if (!id) continue;
    const rec = row && typeof row === "object" ? row : {};
    agent[id] = {
      dayKey: String(rec.dayKey || ""),
      count: Math.max(0, Number(rec.count) || 0),
    };
  }
  out.agent = agent;
  const bangBag = src.agentBang && typeof src.agentBang === "object" ? src.agentBang : {};
  /** @type {Record<string, { dayKey: string, count: number }>} */
  const agentBang = {};
  for (const [key, row] of Object.entries(bangBag)) {
    const id = String(key || "").trim();
    if (!id) continue;
    const rec = row && typeof row === "object" ? row : {};
    agentBang[id] = {
      dayKey: String(rec.dayKey || ""),
      count: Math.max(0, Number(rec.count) || 0),
    };
  }
  out.agentBang = agentBang;
  // Prompts that are charged and not over yet, by charge id. App messages from
  // chat-models.js, and mentions from openMentionCharge.
  out.pending = src.pending && typeof src.pending === "object" ? { ...src.pending } : {};
  return out;
}

/** @type {Map<string, Promise<unknown>>} */
const limitQueues = new Map();

/**
 * One read-change-write of a limits file at a time, so two sends cannot both
 * take the last slot.
 * @template T
 * @param {string} path
 * @param {() => Promise<T>} job
 * @returns {Promise<T>}
 */
export function withLimitState(path, job) {
  const next = (limitQueues.get(path) || Promise.resolve()).then(job, job);
  limitQueues.set(path, next.catch(() => {}));
  return next;
}

/**
 * One @agent! against the Pacific hour or day on this platform.
 * Limit 0 never starts. Unlimited does not write a counter.
 * @param {{ platform?: string, personKey: string, slug?: string, now?: Date, statePath?: string }} opts
 */
export async function takeAgentBangSlot(opts) {
  return takeGuestSlot({ ...opts, command: "agent!" });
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
  // In one step, so a worker killed here does not leave half a file.
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(tmp, path);
  return next;
}

/** Row fields each limit counts in. The first field is the hour or day. */
const COUNTERS = {
  hourly: {
    agent: ["hourKey", "hourCount"],
    "agent+": ["plusHourKey", "plusHourCount"],
    "agent!": ["bangHourKey", "bangHourCount"],
  },
  daily: {
    "agent+": ["plusDayKey", "plusDayCount"],
    "agent!": ["bangDayKey", "bangDayCount"],
    "agent$": ["dollarDayKey", "dollarDayCount"],
  },
};

/** @param {string} kind @param {string} command @param {Date} now */
export function counterFor(kind, command, now) {
  const fields = COUNTERS[kind]?.[command];
  if (!fields) return null;
  return {
    keyField: fields[0],
    countField: fields[1],
    window: kind === "hourly" ? hourKey(now) : dayKey(now),
  };
}

/**
 * Take one use back off a counter. A use from an earlier hour or day is gone
 * with that hour or day.
 * @param {any} state
 * @param {{ platform: string, personKey: string, kind: string, command: string, window: string }} use
 */
function giveBackUse(state, use) {
  const fields = COUNTERS[use.kind]?.[use.command];
  const row = state[use.platform]?.[use.personKey];
  if (!fields || !row || row[fields[0]] !== use.window) return;
  row[fields[1]] = Math.max(0, (Number(row[fields[1]]) || 0) - 1);
  // The old name of the same count. A leftover 1 would be read back.
  if (fields[1] === "plusHourCount") row.agentgHourCount = row.plusHourCount;
}

/**
 * The credits that go with a limits file. A test that passes its own limits
 * file gets its own credits too.
 * @param {string} [limitsPath]
 */
export function creditsPathFor(limitsPath = GUEST_LIMITS_PATH) {
  return limitsPath === GUEST_LIMITS_PATH ? USAGE_CREDITS_PATH : creditsBeside(limitsPath);
}

/**
 * Credits this caller has, by command. Unreadable credits are no credits.
 * @param {string} slug
 * @param {string} [personKey]
 * @param {string} [limitsPath]
 */
export function guestCredits(slug, personKey = "", limitsPath = GUEST_LIMITS_PATH) {
  try {
    return allCreditBalances(creditsPathFor(limitsPath))[rankSlugForQuota(slug, personKey).toLowerCase()] || noCredits();
  } catch (err) {
    console.error("[guest-agent] credits", err);
    return noCredits();
  }
}

function emptyPlatformRow() {
  return {
    hourKey: "",
    hourCount: 0,
    dayKey: "",
    grokCount: 0,
    agentgHourKey: "",
    agentgHourCount: 0,
    plusHourKey: "",
    plusHourCount: 0,
    plusDayKey: "",
    plusDayCount: 0,
    bangHourKey: "",
    bangHourCount: 0,
    bangDayKey: "",
    bangDayCount: 0,
    dollarDayKey: "",
    dollarDayCount: 0,
  };
}

/**
 * Count one guest prompt against this platform's rank cap. Over the cap, pay
 * with one usage credit if the person has one. A prompt paid that way leaves
 * the hour and day counts alone, so the cap still resets on time.
 *
 * ref names the prompt. The same prompt never pays twice.
 * @param {{
 *   platform: 'imessage'|'teams'|'tiktok'|'instagram'|'jype',
 *   personKey: string,
 *   slug?: string,
 *   now?: Date,
 *   statePath?: string,
 *   agentg?: boolean,
 *   command?: string,
 *   ref?: string,
 * }} opts
 */
export async function takeGuestSlot(opts) {
  return withLimitState(opts.statePath || GUEST_LIMITS_PATH, () => takeGuestSlotNow(opts));
}

/** takeGuestSlot for a caller that already holds withLimitState. */
export async function takeGuestSlotNow(opts) {
  const slot = await takeLimitSlot(opts);
  if (!slot.blocked && !slot.overHourly && !slot.overDaily) return slot;
  const bucket = creditBucket(opts.command || (opts.agentg === true ? "agent+" : "agent"));
  const ref = opts.ref || randomUUID();
  try {
    const paid = spendCredit({
      person: rankSlugForQuota(opts.slug, opts.personKey),
      bucket,
      ref,
      path: creditsPathFor(opts.statePath),
    });
    if (!paid) return slot;
  } catch (err) {
    console.error("[guest-agent] credits", err);
    return slot;
  }
  return {
    blocked: false,
    overHourly: false,
    overDaily: false,
    useGrok: bucket === "agent+",
    credit: ref,
  };
}

/**
 * One charged mention, from the poller to the reply.
 * @typedef {{
 *   chargeId: string,
 *   statePath: string,
 *   platform: string,
 *   credit: string,
 *   sessionId: string,
 *   since: number,
 *   threads: string[],
 *   chat: string[],
 *   app?: string,
 *   settled?: boolean,
 *   handedOff?: boolean,
 *   routerDone?: boolean,
 *   work?: string,
 * }} MentionCharge
 * work: whose reply it pays for, when only the subagents it waits for are left, see owedKey in personal-agent.js.
 * since: when the thread's turn for it began. 0 before that.
 * threads: the model threads that worked on it.
 * chat: ids of the chat its answer goes to.
 * app: the one that chat is in, when a redirect moved it to another one.
 */

/** @param {string} chargeId @param {any} row @param {string} statePath @returns {MentionCharge} */
function mentionCharge(chargeId, row, statePath) {
  return {
    chargeId,
    statePath,
    platform: String(row.platform || ""),
    credit: String(row.credit || ""),
    sessionId: String(row.sessionId || ""),
    since: Number(row.since) || 0,
    threads: Array.isArray(row.threads) ? row.threads.map(String) : [],
    chat: Array.isArray(row.chat) ? row.chat.map(String) : [],
    app: String(row.app || ""),
    ...(row.work ? { work: String(row.work) } : {}),
  };
}

/**
 * takeGuestSlot for a mention. What it took is written down as pending until
 * settleCharge, so a worker that dies in between can still give it back.
 * charge is null when nothing was taken.
 * @param {Parameters<typeof takeGuestSlot>[0]} opts
 * @returns {Promise<{ slot: Awaited<ReturnType<typeof takeGuestSlotNow>>, charge: MentionCharge|null }>}
 */
async function openMentionCharge(opts) {
  const path = opts.statePath || GUEST_LIMITS_PATH;
  const ref = opts.ref || randomUUID();
  const chargeId = `mention:${ref}`;
  return withLimitState(path, async () => {
    const paid = (await loadLimitState(path)).pending[chargeId];
    // The same message again, before the first one is over.
    if (paid) {
      return {
        slot: { blocked: false, overHourly: false, overDaily: false, useGrok: false },
        charge: mentionCharge(chargeId, paid, path),
      };
    }
    const slot = await takeGuestSlotNow({ ...opts, ref });
    if (!slot.credit && !slot.counted) return { slot, charge: null };
    const row = {
      mention: true,
      platform: guestPlatform(opts.platform),
      personKey: opts.personKey,
      command: opts.command,
      ...(slot.credit ? { credit: slot.credit } : slot.counted),
      at: (opts.now || new Date()).toISOString(),
    };
    const state = await loadLimitState(path);
    state.pending[chargeId] = row;
    await saveLimitState(state, path);
    return { slot, charge: mentionCharge(chargeId, row, path) };
  });
}

/**
 * The prompt is over. With no answer, its use or its credit comes back. The
 * pending row goes away in the same step, so only the first call counts, even
 * across a restart. Mentions and app messages both end here.
 * @param {{ chargeId: string, statePath?: string, settled?: boolean }|null|undefined} charge
 * @param {{ answered: boolean }} outcome
 */
export async function settleCharge(charge, { answered }) {
  if (!charge || charge.settled) return;
  charge.settled = true;
  const path = charge.statePath || GUEST_LIMITS_PATH;
  try {
    await withLimitState(path, async () => {
      const state = await loadLimitState(path);
      const row = state.pending[charge.chargeId];
      if (!row) return;
      delete state.pending[charge.chargeId];
      if (row.credit) {
        // A death before the save below runs this again. The ledger refunds a ref once.
        (answered ? settleCredit : refundCredit)(row.credit, creditsPathFor(path));
      } else if (!answered) {
        giveBackUse(state, { platform: "jype", ...row });
      }
      await saveLimitState(state, path);
      if (row.mention && !answered) console.log(`[guest-agent] no answer, charge returned ${charge.chargeId}`);
    });
  } catch (err) {
    console.error("[guest-agent] settle charge", err);
  }
}

/**
 * Write down how far a mention got. The next worker reads it after a crash.
 * @param {MentionCharge[]} charges
 * @param {{ sessionId?: string, since?: number, thread?: string, chat?: string[], app?: string, work?: string }} at
 */
export async function noteMentionCharges(charges, at) {
  const open = charges.filter((charge) => !charge.settled);
  for (const charge of open) {
    if (at.sessionId) charge.sessionId = at.sessionId;
    if (at.since && !charge.since) charge.since = at.since;
    if (at.chat?.length) Object.assign(charge, { chat: at.chat, app: at.app || "" });
    if (at.work) charge.work = at.work;
    if (at.thread && !charge.threads.includes(at.thread)) charge.threads.push(at.thread);
  }
  for (const path of new Set(open.map((charge) => charge.statePath))) {
    try {
      await withLimitState(path, async () => {
        const state = await loadLimitState(path);
        for (const charge of open) {
          const row = charge.statePath === path && state.pending[charge.chargeId];
          if (!row) continue;
          const { sessionId, since, threads, chat, app, work } = charge;
          Object.assign(row, { sessionId, since, threads, chat, app, work });
        }
        await saveLimitState(state, path);
      });
    } catch (err) {
      console.error("[guest-agent] note charge", err);
    }
  }
}

/**
 * True when the chat a mention came from got a message from the agent working
 * on it. A line that says work is starting is not an answer, and neither is a
 * notice the server posts.
 * @param {MentionCharge} charge
 */
export async function mentionWasAnswered(charge) {
  if (!charge.since) return false;
  return channelHadSend({
    kind: charge.app || charge.platform,
    ids: charge.chat,
    sinceMs: charge.since,
    answerFrom: charge.threads,
  });
}

/**
 * Mentions a dead worker left open, oldest first. Call at boot, before any new
 * one.
 * @param {string} [statePath]
 * @returns {Promise<MentionCharge[]>}
 */
export async function lostMentionCharges(statePath = GUEST_LIMITS_PATH) {
  const state = await withLimitState(statePath, () => loadLimitState(statePath));
  return Object.entries(state.pending)
    .filter(([, row]) => row?.mention === true)
    .sort((a, b) => (a[1].at < b[1].at ? -1 : 1))
    .map(([chargeId, row]) => mentionCharge(chargeId, row, statePath));
}

/** The person's own limit, without credits. */
async function takeLimitSlot(opts) {
  const platform = guestPlatform(opts.platform);
  const personKey = String(opts.personKey || "").trim();
  const slug = String(opts.slug || "").trim();
  const now = opts.now || new Date();
  const path = opts.statePath || GUEST_LIMITS_PATH;
  const command =
    opts.command || (opts.agentg === true ? "agent+" : "agent");
  const countPlus = command === "agent+" || command === "agentg";
  if (!personKey) {
    return { blocked: true, overHourly: true, overDaily: false, useGrok: false };
  }
  const boosted = guestImessageBoostActive(slug, platform, now);
  const limit = boosted
    ? { kind: "unlimited", n: Infinity }
    : mentionLimitFor(slug, personKey, command);
  if (limit.kind === "blocked") {
    return {
      blocked: true,
      overHourly: false,
      overDaily: false,
      useGrok: false,
      count: 0,
    };
  }
  if (limit.kind === "unlimited") {
    return {
      blocked: false,
      overHourly: false,
      overDaily: false,
      useGrok: countPlus,
      count: 0,
    };
  }

  const state = await loadLimitState(path);
  const hour = hourKey(now);
  const day = dayKey(now);
  const bag = state[platform];
  const row = { ...emptyPlatformRow(), ...(bag[personKey] || {}) };
  if (row.hourKey !== hour) {
    row.hourKey = hour;
    row.hourCount = 0;
    row.grokCount = 0;
  }
  if (row.plusHourKey !== hour) {
    row.plusHourKey = hour;
    row.plusHourCount = 0;
    row.agentgHourKey = hour;
    row.agentgHourCount = 0;
  }
  if (row.bangHourKey !== hour) {
    row.bangHourKey = hour;
    row.bangHourCount = 0;
  }
  if (row.plusDayKey !== day) {
    row.plusDayKey = day;
    row.plusDayCount = 0;
  }
  if (row.bangDayKey !== day) {
    row.bangDayKey = day;
    row.bangDayCount = 0;
  }
  if (row.dollarDayKey !== day) {
    row.dollarDayKey = day;
    row.dollarDayCount = 0;
  }
  if (row.dayKey !== day) {
    row.dayKey = day;
    row.grokCount = 0;
  }

  if (limit.kind === "hourly") {
    const bang = command === "agent!";
    const count = countPlus
      ? row.plusHourCount
      : bang
        ? row.bangHourCount
        : row.hourCount;
    if (count >= limit.n) {
      bag[personKey] = row;
      await saveLimitState(state, path);
      return {
        blocked: false,
        overHourly: true,
        overDaily: false,
        useGrok: false,
        hourCount: count,
      };
    }
    if (countPlus) {
      row.plusHourCount += 1;
      row.agentgHourCount = row.plusHourCount;
    } else if (bang) {
      row.bangHourCount += 1;
    } else {
      row.hourCount += 1;
    }
    bag[personKey] = row;
    await saveLimitState(state, path);
    return {
      blocked: false,
      overHourly: false,
      overDaily: false,
      useGrok: countPlus,
      hourCount: count + 1,
      counted: { kind: "hourly", window: hour },
      agentgCount: countPlus ? row.plusHourCount : undefined,
    };
  }

  const dayCount =
    command === "agent!"
      ? row.bangDayCount
      : command === "agent$"
        ? row.dollarDayCount
        : row.plusDayCount;
  if (dayCount >= limit.n) {
    bag[personKey] = row;
    await saveLimitState(state, path);
    return {
      blocked: false,
      overHourly: false,
      overDaily: true,
      useGrok: false,
      count: dayCount,
      agentgCount: countPlus ? dayCount : undefined,
    };
  }
  if (command === "agent!") row.bangDayCount += 1;
  else if (command === "agent$") row.dollarDayCount += 1;
  else row.plusDayCount += 1;
  bag[personKey] = row;
  await saveLimitState(state, path);
  return {
    blocked: false,
    overHourly: false,
    overDaily: false,
    useGrok: countPlus,
    counted: { kind: "daily", window: day },
    count:
      command === "agent!"
        ? row.bangDayCount
        : command === "agent$"
          ? row.dollarDayCount
          : row.plusDayCount,
    agentgCount: countPlus ? row.plusDayCount : undefined,
  };
}

export function isTeamsOneOnOne(message) {
  return String(message?.chatType || "").trim().toLowerCase() === "oneonone";
}

export function isTeamsOwnGradeChat(message) {
  if (!message || typeof message !== "object") return false;
  if (isTeamsOneOnOne(message)) return false;
  return isOwnGradeThread(message.chat);
}

export function isAllowedTeamsGradeChatCaller(slug, fromName) {
  if (TEAMS_GRADE_CHAT_ALLOW_SLUGS.has(String(slug || "").trim())) return true;
  const given = givenNameOf(fromName).toLowerCase();
  return TEAMS_GRADE_CHAT_ALLOW_GIVEN.has(given);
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
 * @param {'imessage'|'teams'|'tiktok'|'instagram'} platform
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
 * JYPE group @agent. Haiku 5.5 medium on every platform.
 * @agentg does not use this.
 * @param {string} [_platform]
 */
export function jypeMentionModelSpec(_platform) {
  return copyModelSpec(GUEST_HAIKU_SPEC);
}

function mentionModelForGuest() {
  return copyModelSpec(GUEST_HAIKU_SPEC);
}

function messageIsJypeThread(message) {
  return originIsJypeThread(message) || isJypeThread(message?.chat);
}

function isJypeGuestCaller(slug, email, name) {
  if (jypeEmailForSlug(slug)) return true;
  if (isJypeMember(email)) return true;
  return TEAMS_GRADE_CHAT_ALLOW_GIVEN.has(givenNameOf(name).toLowerCase());
}

/** Preferred + fallback for a guest mention. A failed Claude turn falls back to Haiku. */
export function guestRunModels(caller) {
  const preferred = caller?.model ? copyModelSpec(caller.model) : null;
  const claudeFallback = Boolean(caller?.forceGrok) || Boolean(caller?.mentionCommand);
  return {
    preferred,
    fallback: claudeFallback ? copyModelSpec(GUEST_HAIKU_SPEC) : null,
  };
}

/**
 * Decide what to do with a non-Yan @agent mention.
 * Yan fromMe never belongs here; the poller should skip this.
 *
 * @param {{
 *   platform: 'imessage'|'teams'|'tiktok'|'instagram',
 *   message: object,
 *   now?: Date,
 *   contacts?: object[],
 *   people?: object[],
 *   listContacts?: () => Promise<object[]>,
 *   listPeople?: () => object[],
 *   statePath?: string,
 *   messageKey?: string,
 * }} opts messageKey: the poller's id for this message
 * @returns {Promise<{
 *   action: 'ignore'|'rate-limit'|'start',
 *   caller?: object,
 *   charge?: MentionCharge|null, what it cost. Whoever starts it settles it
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
    // Yan is no guest, and his name can be on someone else's card. The poller takes his texts.
    if (!handle || isYanHandle(handle) || YAN_EMAILS.has(normalizeEmail(handle))) {
      return { action: "ignore" };
    }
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
    slug = person ? personSlug(person) : "";
    if (!slug) {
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
    isTeamsOwnGradeChat(message) &&
    !isAllowedTeamsGradeChatCaller(slug, fromName)
  ) {
    return { action: "ignore" };
  }
  if (isAgentOffChat(message) || (platform === "imessage" && isMutedChatThread(message))) {
    return { action: "ignore" };
  }
  const personKey = quotaKeyFor(handle, slug);
  if (!personKey) return { action: "ignore" };

  const jypeCaller = isJypeGuestCaller(slug, email, fromName);
  if (messageIsJypeThread(message) && !jypeCaller) return { action: "ignore" };

  const written = messageMentionCommand(message.text);
  if (written === "agentg" && agentgIsOff(now)) {
    return {
      action: "rate-limit",
      platform,
      text: AGENTG_OFF_REPLY,
    };
  }
  const command = effectiveMentionCommand(message.text, now) || "agent";
  const plus = command === "agent+";
  const rankSlug = rankSlugForQuota(slug, personKey);
  const jypeWorkspace = messageIsJypeThread(message) ? { workspace: "jype" } : {};
  // A live Teams row has no fromEmail. fromAccount is the directory's answer.
  const account = email || (platform === "teams" ? message.fromAccount : "");
  const familyAccess = accountIsTheirs(platform, person, { handle, email: account }) ? { familyAccess: true } : {};
  const checked = checkedAccount(platform, person, people, { handle, email: account });

  const { slot, charge } = await openMentionCharge({
    platform,
    personKey,
    slug: rankSlug || slug,
    now,
    statePath: opts.statePath,
    command,
    agentg: plus,
    ref: opts.messageKey ? `${platform}:${opts.messageKey}` : "",
  });
  if (slot.blocked) {
    return {
      action: "rate-limit",
      platform,
      text:
        command === "agent!"
          ? formatAgentBangDeniedMessage()
          : formatAgentDollarDeniedMessage(),
    };
  }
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
      text:
        command === "agent!"
          ? formatAgentBangDailyLimitMessage()
          : command === "agent$"
            ? formatAgentDollarDailyLimitMessage()
            : formatAgentgDailyLimitMessage(),
    };
  }

  if (command === "agent$") {
    return {
      action: "start",
      charge,
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        ...familyAccess,
        ...(checked ? { account: checked } : {}),
        audience: describeGuestAudience(platform, message),
        model: mentionModelSpec(command),
        mentionCommand: command,
        ...jypeWorkspace,
      },
    };
  }

  if (command === "agent!") {
    return {
      action: "start",
      charge,
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        ...familyAccess,
        ...(checked ? { account: checked } : {}),
        audience: describeGuestAudience(platform, message),
        model: mentionModelSpec(command),
        mentionCommand: command,
        ...jypeWorkspace,
      },
    };
  }

  if (plus) {
    return {
      action: "start",
      charge,
      platform,
      caller: {
        displayName,
        slug,
        platform,
        handle,
        inContacts,
        ...familyAccess,
        ...(checked ? { account: checked } : {}),
        audience: describeGuestAudience(platform, message),
        model: mentionModelSpec("agent+"),
        mentionCommand: command,
        forceGrok: true,
        ...jypeWorkspace,
      },
    };
  }

  return {
    action: "start",
    charge,
    platform,
    caller: {
      displayName,
      slug,
      platform,
      handle,
      inContacts,
      ...familyAccess,
      ...(checked ? { account: checked } : {}),
      audience: describeGuestAudience(platform, message),
      model: messageIsJypeThread(message)
        ? jypeMentionModelSpec(platform)
        : mentionModelForGuest(),
      mentionCommand: "agent",
      ...jypeWorkspace,
    },
  };
}

/**
 * Programmatic hourly-cap reply. No agent.
 * @param {{
 *   platform: 'imessage'|'teams'|'tiktok'|'instagram',
 *   message: object,
 *   text: string,
 *   sendIMessage?: typeof sendIMessage,
 *   sendTeamsMessage?: typeof sendTeamsMessage,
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
    return noteRateLimitSend(
      send({ threadId, text: applyAgentSentFooter(text, { platform: "instagram" }), serverPost: true })
    );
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
        text: applyAgentSentFooter(text, { platform: "tiktok" }),
        group: message.group,
        serverPost: true,
      })
    );
  }
  if (opts.platform === "teams") {
    const origin = normalizeTeamsOrigin(message);
    const chat = String(origin?.chatId || origin?.to || origin?.chat || "").trim();
    if (!chat) return { ok: false, skipped: "no-target" };
    const send = opts.sendTeamsMessage || sendTeamsMessage;
    return noteRateLimitSend(
      send({ chat, text: applyAgentSentFooter(text, { chat, platform: "teams" }), serverPost: true })
    );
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
 * The thread refuses a shell send into the calling chat unless serverPost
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
