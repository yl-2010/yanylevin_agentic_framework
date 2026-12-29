/**
 * Poll TikTok DMs and group chats for @agent / @agentg.
 * First run only writes a watermark. No backlog.
 * The scheduler is not started from this file's import.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deliverGuestRateLimit,
  evaluateGuestMention,
  settleCharge,
} from "./guest-agent.js";
import { holdingRestart } from "./restart-hold.js";
import {
  shouldTriggerTikTokAgent,
  tiktokMessageKey,
} from "./tiktok-mention.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const STATE_PATH = join(ROOT, "data", "agent-mentions", "tiktok.json");
export const POLL_MS = 4_000;
export const POLL_LIMIT = 40;
const SEEN_MAX = 400;
const OVERLAP_MS = 5_000;

/** @type {ReturnType<typeof setInterval>|null} */
let timer = null;
let ticking = false;

/**
 * Live reader. Loaded on a poll that needs it, so tests can inject a reader
 * before server/tiktok-read.js is on disk.
 * @param {{ since?: string, limit?: number, session?: object, fetch?: typeof fetch }} opts
 */
async function defaultRecentMessages(opts) {
  const { recentMessages } = await import("./tiktok-read.js");
  return recentMessages(opts);
}

/**
 * @returns {Promise<{ ok?: boolean, reason?: string }>}
 */
async function defaultLoadTikTokSession() {
  const { loadTikTokSession } = await import("./tiktok-session.js");
  return loadTikTokSession();
}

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
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    return parseMentionState(raw);
  } catch {
    return parseMentionState({});
  }
}

/**
 * Atomic write. A failed write leaves the previous file in place.
 * @param {{ lastAt?: string, seenIds?: string[] }} state
 * @param {string} [path]
 */
export async function saveMentionState(state, path = STATE_PATH) {
  const next = parseMentionState(state);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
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
 * One poll. First run with empty state only writes a watermark (no backlog).
 * No TikTok session returns skipped no-session and does not throw.
 * @param {{
 *   recentMessages?: (opts: { since?: string, limit?: number }) => Promise<object[]>,
 *   loadTikTokSession?: () => Promise<{ ok?: boolean, reason?: string }>,
 *   startFromMessage?: (message: object) => Promise<unknown>,
 *   evaluateGuestMention?: typeof evaluateGuestMention,
 *   deliverGuestRateLimit?: typeof deliverGuestRateLimit,
 *   now?: () => Date,
 *   statePath?: string,
 *   limitsPath?: string,
 *   people?: object[],
 * }} [deps]
 */
export function pollTikTokAgentMentions(deps = {}) {
  return holdingRestart((hold) => pollOnce(deps, hold));
}

/** @param {NonNullable<Parameters<typeof pollTikTokAgentMentions>[0]>} deps @param {() => void} hold */
async function pollOnce(deps, hold) {
  const path = deps.statePath || STATE_PATH;
  const nowFn = deps.now || (() => new Date());
  const nowIso = nowFn().toISOString();
  const state = await loadMentionState(path);

  if (!state.lastAt) {
    await saveMentionState({ lastAt: nowIso, seenIds: [] }, path);
    return { ok: true, skipped: "watermark", started: 0 };
  }

  const loadSession = deps.loadTikTokSession || defaultLoadTikTokSession;
  let sessionOk = false;
  try {
    const session = await loadSession();
    sessionOk = Boolean(session && session.ok === true);
  } catch (err) {
    console.error("[tiktok-agent] session", err);
    sessionOk = false;
  }
  if (!sessionOk) {
    return { ok: true, skipped: "no-session", started: 0 };
  }

  const sinceMs = Date.parse(state.lastAt) - OVERLAP_MS;
  const since = new Date(Math.max(0, sinceMs)).toISOString();
  const recent = deps.recentMessages || defaultRecentMessages;
  let rows = [];
  try {
    rows = await recent({ since, limit: POLL_LIMIT });
  } catch (err) {
    console.error("[tiktok-agent] recent", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const seen = new Set(state.seenIds);
  /** @type {object[]} */
  const hits = [];
  let newest = state.lastAt;
  if (newest > nowIso) newest = nowIso;
  for (const row of Array.isArray(rows) ? rows : []) {
    const at = messageAtIso(row);
    if (at && at <= nowIso && at > newest) newest = at;
    if (!shouldTriggerTikTokAgent(row)) continue;
    const key = tiktokMessageKey(row);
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
      const { startAgentFromTikTokMention } = await import("./personal-agent.js");
      return startAgentFromTikTokMention(message);
    });
  const evaluateGuest = deps.evaluateGuestMention || evaluateGuestMention;
  const sendRateLimit = deps.deliverGuestRateLimit || deliverGuestRateLimit;

  let started = 0;
  /** Created time of the oldest start() that threw. The reply is sent only after start() returns. */
  let failedCreatedMs = NaN;
  const nextSeen = [...state.seenIds];
  // From the first save below, no later poll finds these again.
  if (hits.length) hold();
  for (const hit of hits) {
    const key = tiktokMessageKey(hit);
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
    if (message.fromMe !== true) {
      let decision;
      try {
        decision = await evaluateGuest({
          platform: "tiktok",
          message,
          now: nowFn(),
          people: deps.people,
          statePath: deps.limitsPath,
          messageKey: key,
        });
      } catch (err) {
        console.error("[tiktok-agent] guest", err);
        continue;
      }
      if (!decision || decision.action === "ignore") continue;
      if (decision.action === "rate-limit") {
        try {
          await sendRateLimit({
            platform: "tiktok",
            message,
            text: decision.text,
          });
        } catch (err) {
          console.error("[tiktok-agent] rate-limit", err);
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
      console.error("[tiktok-agent] start", err);
      await settleCharge(charge, { answered: false });
      removeSeenMentionKey(nextSeen, seen, key);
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
  return { ok: true, started, scanned: Array.isArray(rows) ? rows.length : 0 };
}

function runTikTokPoll() {
  if (ticking) return;
  ticking = true;
  pollTikTokAgentMentions()
    .catch((err) => console.error("[tiktok-agent] poll", err))
    .finally(() => {
      ticking = false;
    });
}

export function startTikTokAgentMentionScheduler() {
  if (timer) return;
  timer = setInterval(runTikTokPoll, POLL_MS);
  timer.unref?.();
  runTikTokPoll();
}
