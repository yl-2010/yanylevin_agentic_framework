/**
 * Poll Messages chat.db for Yan fromMe texts that mention @agent.
 * Each hit starts a normal Personal Agent session (app + website).
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultMessagesDb, recentMessages } from "./imessage-read.js";
import { findChatGuid } from "./imessage-send.js";
import {
  deliverGuestRateLimit,
  evaluateGuestMention,
  isYanHandle,
  settleCharge,
} from "./guest-agent.js";
import { mentionTick } from "./mention-tick.js";
import { holdingRestart } from "./restart-hold.js";
import {
  isMutedChatThread,
  messageKey,
  shouldTriggerIMessageAgent,
} from "./imessage-mention.js";
import { OWNER_EMAIL as YAN_EMAIL } from "./identity.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const STATE_PATH = join(ROOT, "data", "agent-mentions", "imessage.json");
/** Old path. A short write there could truncate the file, and the next poll then treated it as a first run. */
export const LEGACY_STATE_PATH = "/tmp/yanylevin-imessage-agent-mentions.json";
export const POLL_MS = 3_000;
export const POLL_LIMIT = 40;
const SEEN_MAX = 400;
const OVERLAP_MS = 5_000;

/** Copies of one text to yourself are up to 14 s apart in chat.db. */
const COPY_MS = 30_000;


/** A file written more recently than this may hold a commit readers cannot see yet. */
const SETTLED_MS = 10_000;
/** Query at least this often, whatever the files say. */
export const FULL_POLL_MS = 30_000;

/** @type {ReturnType<typeof setInterval>|null} */
let timer = null;

/**
 * @param {unknown} raw
 */
export function parseMentionState(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const lastAt = String(src.lastAt || "").trim();
  const seen = Array.isArray(src.seenIds)
    ? src.seenIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  return {
    lastAt: Number.isFinite(Date.parse(lastAt)) ? new Date(lastAt).toISOString() : "",
    seenIds: seen.slice(-SEEN_MAX),
  };
}

/**
 * @param {string} [path]
 */
export async function loadMentionState(path = STATE_PATH) {
  const paths = path === STATE_PATH ? [path, LEGACY_STATE_PATH] : [path];
  for (const p of paths) {
    try {
      const raw = JSON.parse(await readFile(p, "utf8"));
      return parseMentionState(raw);
    } catch {
      // missing or half-written: try the next file
    }
  }
  return parseMentionState({});
}

/**
 * Atomic write. A failed write leaves the previous file in place.
 * @param {{ lastAt?: string, seenIds?: string[] }} state
 * @param {string} [path]
 */
export async function saveMentionState(state, path = STATE_PATH) {
  const next = parseMentionState(state);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(tmp, path);
  return next;
}

/**
 * @param {string[]} nextSeen
 * @param {Set<string>} seen
 * @param {string} key
 */
export function removeSeenMentionKey(nextSeen, seen, key) {
  const trimmed = String(key || "").trim();
  if (!trimmed) return;
  const i = nextSeen.lastIndexOf(trimmed);
  if (i >= 0) nextSeen.splice(i, 1);
  seen.delete(trimmed);
}

function messageAtIso(message) {
  const raw = String(message?.at || "").trim();
  if (!raw) return "";
  const withZ = /Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw.replace(" ", "T")}Z`;
  const ms = Date.parse(withZ);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toISOString();
}

/**
 * Messages saves a text Yan sends to himself as sent and again as received,
 * sometimes several times, each with its own guid. This key says which text it is.
 * @param {object} message
 */
function yanTextKey(message) {
  const text = String(message.text || "").replace(/\uFFFC/g, "").replace(/\s+/g, " ").trim();
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const way = message.fromMe === true ? "sent" : "received";
  return `yan:${way}:${Date.parse(messageAtIso(message)) || 0}:${hash}`;
}

/**
 * The key of the copy that already started, or "". Two sent rows are two texts.
 * Rows from the same second are copies even when an edit changed one of them.
 * @param {string[]} seenIds
 * @param {string} key
 */
function startedCopy(seenIds, key) {
  const [, way, at, hash] = key.split(":");
  return (
    seenIds.find((id) => {
      const [kind, otherWay, otherAt, otherHash] = id.split(":");
      if (kind !== "yan" || (way === "sent" && otherWay === "sent")) return false;
      const gap = Math.abs(Number(at) - Number(otherAt));
      return gap === 0 || (gap <= COPY_MS && hash === otherHash);
    }) || ""
  );
}

/**
 * One poll. First run with empty state only writes a watermark (no backlog).
 * @param {{
 *   recentMessages?: typeof recentMessages,
 *   findChatGuid?: typeof findChatGuid,
 *   startFromMessage?: (message: object) => Promise<unknown>,
 *   evaluateGuestMention?: typeof evaluateGuestMention,
 *   deliverGuestRateLimit?: typeof deliverGuestRateLimit,
 *   now?: () => Date,
 *   statePath?: string,
 *   limitsPath?: string,
 *   listContacts?: () => Promise<object[]>,
 *   people?: object[],
 * }} [deps]
 */
export function pollIMessageAgentMentions(deps = {}) {
  return holdingRestart((hold) => pollOnce(deps, hold));
}

/** @param {NonNullable<Parameters<typeof pollIMessageAgentMentions>[0]>} deps @param {() => void} hold */
async function pollOnce(deps, hold) {
  const path = deps.statePath || STATE_PATH;
  const nowFn = deps.now || (() => new Date());
  const nowIso = nowFn().toISOString();
  const state = await loadMentionState(path);

  if (!state.lastAt) {
    await saveMentionState({ lastAt: nowIso, seenIds: [] }, path);
    return { ok: true, skipped: "watermark", started: 0 };
  }

  const sinceMs = Date.parse(state.lastAt) - OVERLAP_MS;
  const since = new Date(Math.max(0, sinceMs)).toISOString();
  const recent = deps.recentMessages || recentMessages;
  let rows = [];
  try {
    rows = await recent({ since, limit: POLL_LIMIT, previewStills: 0 });
  } catch (err) {
    console.error("[imessage-agent] recent", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  /** @type {Promise<unknown>} */
  const calendarTask = deps.liveCalendar
    ? import("./calendar-on-demand.js")
        .then((mod) => mod.observeCalendarMessages("imessage", rows))
        .catch((err) => console.error("[imessage-agent] calendar", err))
    : Promise.resolve();

  const seen = new Set(state.seenIds);
  /** @type {object[]} */
  const hits = [];
  let newest = state.lastAt;
  if (newest > nowIso) newest = nowIso;
  for (const row of Array.isArray(rows) ? rows : []) {
    const at = messageAtIso(row);
    if (at && at <= nowIso && at > newest) newest = at;
    if (!shouldTriggerIMessageAgent(row)) continue;
    const key = messageKey(row);
    if (!key || seen.has(key)) continue;
    hits.push(row);
  }

  hits.sort((a, b) => {
    const atA = messageAtIso(a);
    const atB = messageAtIso(b);
    if (atA && atB && atA !== atB) return atA < atB ? -1 : 1;
    return Number(a?.id || 0) - Number(b?.id || 0);
  });

  const start =
    deps.startFromMessage ||
    (async (message) => {
      const { startAgentFromIMessageMention } = await import("./personal-agent.js");
      return startAgentFromIMessageMention(message);
    });
  const findGuid = deps.findChatGuid || findChatGuid;
  const evaluateGuest = deps.evaluateGuestMention || evaluateGuestMention;
  const sendRateLimit = deps.deliverGuestRateLimit || deliverGuestRateLimit;

  let started = 0;
  /** Created time of the oldest start() that threw. The reply is sent only after start() returns. */
  let failedCreatedMs = NaN;
  const nextSeen = [...state.seenIds];
  // From the first save below, no later poll finds these again.
  if (hits.length) hold();
  for (const hit of hits) {
    const key = messageKey(hit);
    nextSeen.push(key);
    seen.add(key);
    // Persist before start, so a crash mid-start does not run this mention again.
    await saveMentionState(
      { lastAt: state.lastAt, seenIds: nextSeen.slice(-SEEN_MAX) },
      path
    );
    /** @type {object} */
    const message = { ...hit };
    /** What this mention was charged. Null for Yan. */
    let charge = null;
    if (isMutedChatThread(message)) continue;
    let yanKey = "";
    if (message.fromMe === true || isYanHandle(message.handle || message.chatId)) {
      // Anyone can fake the sender of an SMS. Apple checks the one on an iMessage.
      if (message.fromMe !== true && message.service !== "iMessage") continue;
      yanKey = yanTextKey(message);
      const copy = startedCopy(nextSeen, yanKey);
      // The sent row takes over the key, so the same words sent again still start.
      if (copy && message.fromMe === true) removeSeenMentionKey(nextSeen, seen, copy);
      if (!copy || message.fromMe === true) nextSeen.push(yanKey);
      await saveMentionState(
        { lastAt: state.lastAt, seenIds: nextSeen.slice(-SEEN_MAX) },
        path
      );
      if (copy) continue;
      message.fromMe = true;
    }
    if (!message.chatGuid) {
      try {
        const guid =
          (message.chatId && (await findGuid(message.chatId))) ||
          (message.handle && (await findGuid(message.handle))) ||
          "";
        if (guid) message.chatGuid = guid;
      } catch (err) {
        console.warn(
          "[imessage-agent] chat guid",
          err instanceof Error ? err.message : err
        );
      }
    }
    if (message.fromMe !== true) {
      let decision;
      try {
        decision = await evaluateGuest({
          platform: "imessage",
          message,
          now: nowFn(),
          listContacts: deps.listContacts,
          people: deps.people,
          statePath: deps.limitsPath,
          messageKey: key,
        });
      } catch (err) {
        console.error("[imessage-agent] guest", err);
        continue;
      }
      if (!decision || decision.action === "ignore") continue;
      if (decision.action === "rate-limit") {
        try {
          await sendRateLimit({
            platform: "imessage",
            message,
            text: decision.text,
          });
        } catch (err) {
          console.error("[imessage-agent] rate-limit", err);
        }
        continue;
      }
      if (decision.action === "start" && decision.caller) {
        message.guestCaller = decision.caller;
        charge = decision.charge;
        // From a start that works, the agent settles it when the turn is over.
        message.guestCharge = charge;
      } else {
        continue;
      }
    }
    try {
      await start(message);
      started += 1;
    } catch (err) {
      console.error("[imessage-agent] start", err);
      await settleCharge(charge, { answered: false });
      removeSeenMentionKey(nextSeen, seen, key);
      removeSeenMentionKey(nextSeen, seen, yanKey);
      const createdMs = Date.parse(messageAtIso(hit));
      if (Number.isFinite(createdMs)) {
        failedCreatedMs = Number.isFinite(failedCreatedMs)
          ? Math.min(failedCreatedMs, createdMs)
          : createdMs;
      }
      await saveMentionState(
        { lastAt: state.lastAt, seenIds: nextSeen.slice(-SEEN_MAX) },
        path
      );
    }
  }

  if (nowIso > newest) newest = nowIso;
  if (Number.isFinite(failedCreatedMs)) {
    const cap = new Date(failedCreatedMs + OVERLAP_MS).toISOString();
    if (cap < newest) newest = cap;
  }
  await saveMentionState(
    { lastAt: newest, seenIds: nextSeen.slice(-SEEN_MAX) },
    path
  );
  await calendarTask;
  return {
    ok: true,
    started,
    scanned: Array.isArray(rows) ? rows.length : 0,
    ...(Number.isFinite(failedCreatedMs) ? { retry: true } : {}),
  };
}

/**
 * Changes on every Messages write. SQLite appends each commit to the -wal
 * file, or to the main file after a checkpoint. "" when they cannot be read
 * or were written in the last few seconds.
 * @param {string} [db]
 * @param {number} [nowMs]
 */
export async function settledMessagesStamp(db = defaultMessagesDb(), nowMs = Date.now()) {
  const parts = [];
  for (const path of [db, `${db}-wal`]) {
    try {
      const info = await stat(path, { bigint: true });
      if (nowMs - Number(info.mtimeMs) < SETTLED_MS) return "";
      parts.push(`${info.ino}:${info.size}:${info.mtimeNs}`);
    } catch (err) {
      if (err?.code !== "ENOENT" || path === db) return "";
      parts.push("none");
    }
  }
  return parts.join("|");
}

/**
 * A poll that skips the sqlite3 child when Messages has written nothing since
 * the last clean query. A mention is a write, so the next tick still sees it.
 * @param {{
 *   poll: () => Promise<{ ok?: boolean, retry?: boolean }>,
 *   stamp?: () => Promise<string>,
 *   now?: () => number,
 * }} deps
 * @returns {() => Promise<boolean>} true when the poll ran
 */
export function createQuietIMessagePoll({ poll, stamp = settledMessagesStamp, now = Date.now }) {
  let clean = "";
  let polledAt = 0;
  return async () => {
    // Read before the query, so a write during the query is not missed.
    const seen = await stamp();
    if (seen && seen === clean && now() - polledAt < FULL_POLL_MS) return false;
    clean = "";
    polledAt = now();
    const result = await poll();
    if (result?.ok && !result.retry) clean = seen;
    return true;
  };
}

export function startIMessageAgentMentionScheduler() {
  if (timer) return;
  import("./calendar-on-demand.js")
    .then((mod) => mod.resumeCalendarJobs(["imessage"]))
    .catch((err) => console.error("[imessage-agent] calendar", err));
  const poll = createQuietIMessagePoll({
    poll: () => pollIMessageAgentMentions({ liveCalendar: true }),
  });
  const tick = mentionTick(poll, "imessage-agent");
  timer = setInterval(tick, POLL_MS);
  timer.unref?.();
  tick();
}

export const IMESSAGE_AGENT_EMAIL = YAN_EMAIL;
