/**
 * Read TikTok DMs and group chats.
 * Inbox and thread fetches do not mark anything read.
 */

import { mediaPreviewLines } from "./tiktok-mention.js";
import { requireTikTokSession } from "./tiktok-session.js";
import {
  buildInboxRequest,
  buildThreadRequest,
  parseInboxResponse,
  parseThreadResponse,
  tiktokGetJson,
  tiktokPost,
} from "./tiktok-wire.js";

const DIRECT_ID = /^0:1:(\d+):(\d+)$/;

/** @type {Map<string, Promise<{ id: string, username: string, nickname: string }|null>>} */
const userCache = new Map();

export function clearTikTokUserCache() {
  userCache.clear();
}

function usToMillis(us) {
  return Number(us / 1000n);
}

function toMillis(since) {
  if (since instanceof Date) return since.getTime();
  if (typeof since === "number") {
    if (!Number.isFinite(since)) return null;
    if (since > 1e14) return Math.floor(since / 1000);
    if (since > 1e11) return Math.floor(since);
    return Math.floor(since * 1000);
  }
  const parsed = Date.parse(String(since));
  return Number.isFinite(parsed) ? parsed : null;
}

function blankConversation(id) {
  return {
    id,
    type: 0,
    sourceId: "",
    title: "",
    members: [],
    lastTsUs: 0n,
  };
}

function mergeConversations(batches) {
  /** @type {Map<string, ReturnType<typeof blankConversation>>} */
  const map = new Map();
  for (const batch of batches) {
    for (const entry of batch.entries) {
      if (!entry.conversationId) continue;
      const cur = map.get(entry.conversationId) || blankConversation(entry.conversationId);
      if (entry.type) cur.type = entry.type;
      if (entry.sourceId) cur.sourceId = entry.sourceId;
      if (entry.lastTsUs >= cur.lastTsUs) cur.lastTsUs = entry.lastTsUs;
      map.set(entry.conversationId, cur);
    }
    for (const detail of batch.details) {
      if (!detail.id) continue;
      const cur = map.get(detail.id) || blankConversation(detail.id);
      if (detail.type) cur.type = detail.type;
      if (detail.sourceId) cur.sourceId = detail.sourceId;
      if (detail.title) cur.title = detail.title;
      if (detail.members?.length) cur.members = detail.members;
      map.set(detail.id, cur);
    }
  }
  return [...map.values()];
}

function otherParticipant(convo, myUid) {
  const match = DIRECT_ID.exec(convo.id);
  const mine = String(myUid);
  if (match) {
    if (match[1] === mine) return match[2];
    if (match[2] === mine) return match[1];
    return match[2];
  }
  return (convo.members || []).find((id) => String(id) !== mine) || "";
}

async function fetchProfile(uid, session, fetchImpl) {
  const url = new URL("https://www.tiktok.com/tiktok/v1/im/user/profile/");
  url.searchParams.set("aid", "1988");
  url.searchParams.set("user_ids", JSON.stringify([uid]));
  const json = await tiktokGetJson(session, url.toString(), { fetch: fetchImpl });
  const profile = json?.users?.[0]?.im_user_profile;
  if (!profile) return null;
  return {
    id: String(profile.user_id_str || uid),
    username: String(profile.unique_id || ""),
    nickname: String(profile.nick_name || ""),
  };
}

/**
 * User lookup. Not a read receipt. Cached for the life of the process.
 * @param {unknown} uid
 * @param {{ session?: object, fetch?: typeof fetch }} [opts]
 */
export function lookupTikTokUser(uid, opts = {}) {
  const id = String(uid ?? "").trim();
  if (!id) return Promise.resolve(null);
  const hit = userCache.get(id);
  if (hit) return hit;
  const session = requireTikTokSession(opts.session);
  const pending = fetchProfile(id, session, opts.fetch).then(
    (user) => user,
    () => {
      userCache.delete(id);
      return null;
    }
  );
  userCache.set(id, pending);
  return pending;
}

async function usernameFor(uid, session, fetchImpl) {
  if (!uid) return "";
  const user = await lookupTikTokUser(uid, { session, fetch: fetchImpl });
  return user?.username || String(uid);
}

async function shapeRow(msg, convo, session, fetchImpl) {
  const group = convo.type === 2;
  const senderId = String(msg.senderId || "");
  const handle = await usernameFor(senderId, session, fetchImpl);
  let chat = "";
  if (group) chat = convo.title || "";
  else chat = await usernameFor(otherParticipant(convo, session.uid), session, fetchImpl);
  const media = msg.media || null;
  const mediaLines = mediaPreviewLines(media, msg.text);
  return {
    id: String(msg.id || ""),
    at: new Date(msg.atMs).toISOString(),
    text: String(msg.text || ""),
    media,
    mediaLines,
    fromMe: senderId !== "" && senderId === String(session.uid),
    handle,
    senderId,
    chatId: convo.id,
    chat,
    group,
    sourceId: String(convo.sourceId || ""),
    conversationType: convo.type,
    atMs: msg.atMs,
  };
}

function capRows(rows, limit) {
  rows.sort((a, b) => a.atMs - b.atMs || String(a.id).localeCompare(String(b.id)));
  return rows.slice(-limit).map(({ atMs, ...row }) => row);
}

async function loadThread(session, convo, limit, fetchImpl) {
  const built = buildThreadRequest(session, {
    conversationId: convo.id,
    sourceId: convo.sourceId || "0",
    limit,
    cursorUs: 0,
  });
  const bytes = await tiktokPost(session, built.path, built.body, { fetch: fetchImpl });
  return parseThreadResponse(bytes).map((msg) => ({
    ...msg,
    atMs: usToMillis(msg.atUs),
  }));
}

/**
 * @param {{
 *   since?: string|number|Date,
 *   limit?: number,
 *   session?: object,
 *   fetch?: typeof fetch,
 * }} [opts]
 */
export async function recentMessages(opts = {}) {
  const session = requireTikTokSession(opts.session);
  const limit = opts.limit == null ? 40 : Math.max(0, Number(opts.limit) || 0);
  if (!limit) return [];
  let sinceMs = null;
  if (opts.since != null && opts.since !== "") {
    sinceMs = toMillis(opts.since);
    if (sinceMs == null) throw new Error("since is not a time");
  }
  const fetchImpl = opts.fetch;
  const batches = [];
  for (const sub of [10002, 10006]) {
    const built = buildInboxRequest(session, sub);
    const bytes = await tiktokPost(session, built.path, built.body, { fetch: fetchImpl });
    batches.push(parseInboxResponse(bytes));
  }
  /** @type {Awaited<ReturnType<typeof shapeRow>>[]} */
  const rows = [];
  for (const convo of mergeConversations(batches)) {
    const lastMs = usToMillis(convo.lastTsUs);
    if (sinceMs != null && lastMs < sinceMs) continue;
    const page = await loadThread(session, convo, limit, fetchImpl);
    for (const msg of page) {
      if (sinceMs != null && msg.atMs < sinceMs) continue;
      rows.push(await shapeRow(msg, convo, session, fetchImpl));
    }
  }
  return capRows(rows, limit);
}

/**
 * @param {{
 *   conversationId: string,
 *   sourceId: string,
 *   limit?: number,
 *   session?: object,
 *   fetch?: typeof fetch,
 * }} opts
 */
export async function threadMessages(opts) {
  const session = requireTikTokSession(opts?.session);
  const conversationId = String(opts?.conversationId || "").trim();
  const sourceId = String(opts?.sourceId || "").trim();
  if (!conversationId) throw new Error("conversationId is required");
  if (!sourceId) throw new Error("sourceId is required");
  const limit = opts.limit == null ? 40 : Math.max(0, Number(opts.limit) || 0);
  if (!limit) return [];
  const direct = DIRECT_ID.test(conversationId);
  const convo = {
    id: conversationId,
    type: direct ? 1 : 2,
    sourceId,
    title: "",
    members: [],
    lastTsUs: 0n,
  };
  const page = await loadThread(session, convo, limit, opts.fetch);
  const rows = [];
  for (const msg of page) rows.push(await shapeRow(msg, convo, session, opts.fetch));
  return capRows(rows, limit);
}

/**
 * Find a shared post or a picture in the recent inbox. Does not mark read.
 * @param {{ itemId?: string, messageId?: string, session?: object, fetch?: typeof fetch }} opts
 */
export async function findTikTokMedia(opts = {}) {
  const session = requireTikTokSession(opts.session);
  const itemId = String(opts.itemId || "").trim();
  const messageId = String(opts.messageId || "").trim();
  if (!itemId && !messageId) return null;
  const batches = [];
  for (const sub of [10002, 10006]) {
    const built = buildInboxRequest(session, sub);
    const bytes = await tiktokPost(session, built.path, built.body, { fetch: opts.fetch });
    batches.push(parseInboxResponse(bytes));
  }
  for (const convo of mergeConversations(batches)) {
    if (!convo.id || !convo.sourceId) continue;
    const page = await loadThread(session, convo, 40, opts.fetch);
    for (const msg of page) {
      const media = msg.media;
      if (!media) continue;
      const id = String(msg.id || "");
      const sameItem = itemId !== "" && String(media.itemId || "") === itemId;
      const sameMessage = messageId !== "" && id === messageId;
      if (!sameItem && !sameMessage) continue;
      return { ...media, messageId: id };
    }
  }
  return null;
}
