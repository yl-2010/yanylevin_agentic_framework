/**
 * Read Instagram web DMs.
 * Inbox and thread fetches do not mark anything seen, and they do not open view-once media.
 */

import { requireInstagramSession } from "./instagram-session.js";

export const INSTAGRAM_APP_ID = "936619743392459";
export const INSTAGRAM_BASE = "https://i.instagram.com";
export const INSTAGRAM_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const PAGE_CAP = 20;

function clean(value) {
  return String(value ?? "").trim();
}

function oneLine(value, max) {
  const text = clean(value).replace(/\s+/g, " ").trim();
  if (max == null) return text;
  return text.slice(0, max);
}

function pathnameOf(input) {
  const text = clean(input);
  if (!text) return "";
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return new URL(text).pathname;
  } catch {
    return text.split("?")[0].split("#")[0];
  }
  return text.split("?")[0].split("#")[0];
}

/**
 * Throw if this path would mark a chat seen or open the inbox page.
 * @param {unknown} input
 */
export function assertSafeInstagramPath(input) {
  const pathname = pathnameOf(input);
  const parts = pathname
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part).toLowerCase();
      } catch {
        return part.toLowerCase();
      }
    });
  if (parts.includes("seen")) {
    throw new Error("Refusing to request an Instagram seen URL");
  }
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === "direct" && parts[i + 1] === "inbox") {
      throw new Error("Refusing to open the Instagram inbox page");
    }
  }
  const lowered = `/${parts.join("/")}`;
  if (!lowered.startsWith("/api/v1/direct_v2/")) {
    throw new Error("Refusing to open an Instagram page");
  }
  return pathname;
}

function pageSize(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return PAGE_CAP;
  return Math.min(PAGE_CAP, Math.floor(n));
}

function inboxPath(limit) {
  const n = pageSize(limit);
  const params = new URLSearchParams({
    limit: String(n),
    thread_message_limit: String(n),
  });
  return `/api/v1/direct_v2/inbox/?${params.toString()}`;
}

function threadPath(threadId, limit) {
  const n = pageSize(limit);
  return `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/?limit=${n}`;
}

function responseOk(res) {
  if (!res || typeof res !== "object") return false;
  if (res.ok === false) return false;
  if (typeof res.status === "number" && res.status >= 400) return false;
  return true;
}

async function readJson(res) {
  if (typeof res?.json === "function") return res.json();
  if (typeof res?.text === "function") {
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }
  throw new Error("Instagram response was not JSON");
}

/**
 * @param {ReturnType<import("./instagram-session.js").loadInstagramSession>} session
 * @param {string} path
 * @param {{ method?: string, body?: string, headers?: Record<string, string>, fetch?: typeof fetch }} [opts]
 */
export async function instagramJson(session, path, opts = {}) {
  assertSafeInstagramPath(path);
  const url = new URL(path, `${INSTAGRAM_BASE}/`);
  assertSafeInstagramPath(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "i.instagram.com") {
    throw new Error("Refusing to request a non-API Instagram host");
  }
  const fetchImpl = opts.fetch || globalThis.fetch;
  const res = await fetchImpl(url.toString(), {
    method: opts.method || "GET",
    redirect: "manual",
    headers: {
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": INSTAGRAM_USER_AGENT,
      "X-IG-App-ID": INSTAGRAM_APP_ID,
      "X-CSRFToken": session.csrfToken,
      Cookie: session.cookie,
      Origin: "https://www.instagram.com",
      Referer: "https://www.instagram.com/",
      "X-Requested-With": "XMLHttpRequest",
      ...opts.headers,
    },
    body: opts.body,
  });
  if (!responseOk(res)) {
    throw new Error(`Instagram request failed (${res?.status ?? "error"})`);
  }
  const json = await readJson(res);
  if (json && typeof json === "object" && json.status && json.status !== "ok") {
    throw new Error("Instagram request failed");
  }
  return json;
}

function toMillis(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (value > 1e14) return Math.floor(value / 1000);
    if (value > 1e11) return Math.floor(value);
    return Math.floor(value * 1000);
  }
  const text = clean(value);
  if (!text) return null;
  if (/^\d+$/.test(text)) return toMillis(Number(text));
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSince(since) {
  if (since == null || since === "") return null;
  const ms = toMillis(since);
  if (ms == null) throw new Error("since is not a time");
  return ms;
}

function userIdOf(user) {
  if (!user || typeof user !== "object") return "";
  return clean(user.pk_id ?? user.pk ?? user.id);
}

function usernameMap(thread) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const list = [...(thread?.users || []), ...(thread?.left_users || [])];
  if (thread?.inviter) list.push(thread.inviter);
  for (const user of list) {
    const id = userIdOf(user);
    const name = clean(user?.username);
    if (id && name) map.set(id, name);
  }
  return map;
}

function isGroupThread(thread) {
  if (typeof thread?.is_group === "boolean") return thread.is_group;
  const type = clean(thread?.thread_type).toLowerCase();
  if (type === "group") return true;
  if (type === "private" || type === "one_to_one") return false;
  return (thread?.users || []).length > 1;
}

function otherUsernames(thread, session) {
  const me = String(session.userId);
  /** @type {string[]} */
  const names = [];
  for (const user of thread?.users || []) {
    if (userIdOf(user) === me) continue;
    const name = clean(user?.username);
    if (name) names.push(name);
  }
  return names;
}

/**
 * What the group itself is called. Instagram can fill the title of one with no
 * name from its members, and that counts as none.
 * @param {object} thread
 */
export function instagramGroupName(thread) {
  const title = clean(thread?.thread_title || thread?.title);
  if (thread?.named === false) return "";
  const members = new Set(
    (thread?.users || [])
      .flatMap((user) => [clean(user?.username), clean(user?.full_name), clean(user?.full_name).split(" ")[0]])
      .filter(Boolean)
      .map((name) => name.toLowerCase())
  );
  const parts = title.toLowerCase().split(/, | and (?=\d+ others?$)/);
  return parts.every((part) => members.has(part) || /^\d+ others?$/.test(part)) ? "" : title;
}

function chatLabel(thread, session, group) {
  const title = clean(thread?.thread_title || thread?.title);
  if (group) {
    if (title) return title;
    return otherUsernames(thread, session).join(", ");
  }
  const others = otherUsernames(thread, session);
  if (others.length) return others[0];
  return title;
}

function isViewOnce(item) {
  const type = clean(item?.item_type);
  if (type === "raven_media") return true;
  if (item?.view_once === true || item?.is_view_once === true) return true;
  const mode = clean(item?.visual_media?.view_mode || item?.view_mode || item?.media?.view_mode).toLowerCase();
  return mode === "once" || mode === "view_once" || mode === "raven";
}

function viewOnceMedia() {
  return {
    kind: "view-once",
    caption: "",
    author: "",
    itemId: "",
    coverUrl: "",
    urls: [],
  };
}

function imageUrl(media) {
  if (!media || typeof media !== "object") return "";
  const candidates = media.image_versions2?.candidates || media.image_versions?.candidates || [];
  for (const candidate of candidates) {
    if (candidate?.url) return String(candidate.url);
  }
  for (const key of ["preview_url", "thumbnail_url", "display_url"]) {
    if (media[key]) return String(media[key]);
  }
  return "";
}

function videoUrl(media) {
  if (!media || typeof media !== "object") return "";
  if (Array.isArray(media.video_versions)) {
    for (const version of media.video_versions) {
      if (version?.url) return String(version.url);
    }
  }
  if (media.playable_url) return String(media.playable_url);
  if (media.video_url) return String(media.video_url);
  return "";
}

function productName(media) {
  return clean(media?.product_type).toLowerCase();
}

function isAlbum(media) {
  if (!media || typeof media !== "object") return false;
  if (Number(media.media_type) === 8) return true;
  if (Array.isArray(media.carousel_media) && media.carousel_media.length > 0) return true;
  const name = `${productName(media)} ${clean(media.media_type)}`.toLowerCase();
  return name.includes("carousel") || name.includes("album");
}

function isVideo(media) {
  if (!media || typeof media !== "object") return false;
  if (Number(media.media_type) === 2) return true;
  if (Array.isArray(media.video_versions) && media.video_versions.length > 0) return true;
  if (media.playable_url || media.video_url) return true;
  const name = productName(media);
  if (name === "clips" || name === "igtv" || name === "reel" || name === "reels") return true;
  const type = clean(media.media_type).toLowerCase();
  return type === "video" || type === "clips";
}

function hasImage(media) {
  if (imageUrl(media)) return true;
  return Array.isArray(media?.carousel_media) && media.carousel_media.length > 0;
}

function targetKind(media) {
  const url = String(media?.target_url || media?.url || "");
  if (/\/(reel|tv)\//.test(url)) return "video";
  if (/\/p\//.test(url)) return "photos";
  return null;
}

function sharedKind(media) {
  if (isAlbum(media)) return "photos";
  const hinted = targetKind(media);
  if (isVideo(media) || hinted === "video") return "video";
  if (hinted === "photos") return "photos";
  if (hasImage(media) && (media.pk != null || media.id != null || media.media_type != null)) return "photos";
  return null;
}

function unwrapMedia(raw, depth = 0) {
  if (!raw || typeof raw !== "object" || depth > 3) return null;
  if (Array.isArray(raw)) return unwrapMedia(raw[0], depth + 1);
  if (raw.clip && typeof raw.clip === "object") return unwrapMedia(raw.clip, depth + 1);
  if (
    raw.media &&
    typeof raw.media === "object" &&
    (raw.media.image_versions2 || raw.media.video_versions || raw.media.pk || raw.media.id)
  ) {
    return raw.media;
  }
  return raw;
}

function idFromTarget(url) {
  const match = String(url || "").match(/\/(?:reel|p|tv)\/([^/?#]+)/);
  return match ? match[1] : "";
}

function mediaIdOf(media) {
  if (!media || typeof media !== "object") return "";
  for (const key of ["pk", "pk_id", "media_id", "id"]) {
    const value = clean(media[key]);
    if (value) return value;
  }
  return idFromTarget(media.target_url || media.url || "");
}

function authorOf(media) {
  const user = media?.user || media?.owner || media?.caption?.user;
  return oneLine(user?.username || media?.username || media?.header_title_text || "");
}

function captionOf(media, item) {
  let text = "";
  const raw = media?.caption;
  if (typeof raw === "string") text = raw;
  else if (raw && typeof raw === "object") text = raw.text || "";
  if (!text) {
    const title = oneLine(media?.title || "");
    const header = oneLine(media?.header_title_text || "");
    if (title && title !== header) text = title;
  }
  if (!text && (item?.item_type === "media" || item?.item_type === "animated_media")) {
    text = item.text || "";
  }
  text = oneLine(text, 180);
  if (!text || text.toLowerCase() === "placeholder") return "";
  return text;
}

function coverOf(media) {
  const image = imageUrl(media);
  if (image) return image;
  if (Array.isArray(media?.carousel_media)) {
    for (const child of media.carousel_media) {
      const childImage = imageUrl(child);
      if (childImage) return childImage;
    }
  }
  return "";
}

function collectUrls(media, kind) {
  if (kind === "view-once") return [];
  if (Array.isArray(media?.carousel_media) && media.carousel_media.length) {
    /** @type {string[]} */
    const urls = [];
    for (const child of media.carousel_media) {
      const video = videoUrl(child);
      const image = imageUrl(child);
      if (video && isVideo(child)) urls.push(video);
      else if (image) urls.push(image);
      else if (video) urls.push(video);
    }
    if (urls.length) return urls;
  }
  const video = videoUrl(media);
  const image = imageUrl(media);
  if (kind === "video") {
    if (video) return [video];
    return [];
  }
  if (image) return [image];
  if (video) return [video];
  return [];
}

function buildMedia(kind, media, item) {
  return {
    kind,
    caption: captionOf(media, item),
    author: authorOf(media),
    itemId: mediaIdOf(media),
    coverUrl: coverOf(media),
    urls: collectUrls(media, kind),
  };
}

function extractMedia(item) {
  if (!item || typeof item !== "object") return null;
  if (item.item_type === "placeholder") return null;
  if (isViewOnce(item)) return viewOnceMedia();

  if (item.item_type === "clip") {
    const media = unwrapMedia(item.clip);
    if (media) return buildMedia("video", media, item);
  }
  if (item.item_type === "felix_share") {
    const media = unwrapMedia(item.felix_share?.video || item.felix_share);
    if (media) return buildMedia("video", media, item);
  }
  if (item.item_type === "reel" || item.item_type === "reel_share") {
    const media = unwrapMedia(item.reel_share?.media || item.reel || item.reel_share || item.media);
    if (media) return buildMedia("video", media, item);
  }

  const sharedRaw = item.media_share || item.xma_media_share || item.generic_xma;
  if (sharedRaw && item.item_type !== "media" && item.item_type !== "animated_media") {
    const shared = unwrapMedia(sharedRaw);
    const kind = shared && sharedKind(shared);
    if (kind) return buildMedia(kind, shared, item);
  }

  if (item.item_type === "story_share") {
    const media = unwrapMedia(item.story_share?.media || item.story_share);
    const kind = media && sharedKind(media);
    if (kind) return buildMedia(kind, media, item);
  }

  if (item.item_type === "media" && item.media) {
    if (isAlbum(item.media)) return buildMedia("photos", item.media, item);
    if (isVideo(item.media)) return buildMedia("video", item.media, item);
    if (hasImage(item.media)) return buildMedia("photo", item.media, item);
  }

  if (item.item_type === "animated_media") {
    const url =
      item.animated_media?.images?.fixed_height?.url ||
      item.animated_media?.images?.fixed_height_small?.url ||
      "";
    if (!url) return null;
    return {
      kind: "photo",
      caption: "",
      author: "",
      itemId: clean(item.animated_media?.id),
      coverUrl: String(url),
      urls: [String(url)],
    };
  }

  return null;
}

function rowText(item) {
  if (item.item_type === "placeholder") return oneLine(item.placeholder?.message || item.text || "");
  if (item.item_type === "link") {
    return oneLine(item.link?.text || item.text || item.link?.link_context?.link_url || "");
  }
  const text = oneLine(item.text);
  if (item.item_type !== "text" && text.toLowerCase() === "placeholder") return "";
  return text;
}

function mediaLines(media) {
  if (!media?.kind) return [];
  if (media.kind === "view-once") return ["View once"];
  const caption = oneLine(media.caption, 180);
  const usable = caption.toLowerCase() === "placeholder" ? "" : caption;
  if (media.kind === "photo") return usable ? ["Photo", usable] : ["Photo"];
  const label = media.kind === "photos" ? "Photo post" : "Video";
  const author = oneLine(media.author);
  const item = oneLine(media.itemId);
  let head = label;
  if (author) head += ` from ${author}`;
  if (item) head += ` [item ${item}]`;
  return usable ? [head, usable] : [head];
}

function shapeItem(item, thread, session) {
  const id = clean(item?.item_id ?? item?.id);
  if (!id) return null;
  const atMs = toMillis(item?.timestamp);
  if (atMs == null) return null;
  const media = extractMedia(item);
  const text = rowText(item);
  if (!text && !media) return null;
  const senderId = clean(item?.user_id ?? item?.userId);
  const handle = usernameMap(thread).get(senderId) || oneLine(item?.user?.username || "");
  const group = isGroupThread(thread);
  const threadId = clean(thread?.thread_id || thread?.id || thread?.thread_v2_id);
  return {
    id,
    at: new Date(atMs).toISOString(),
    text,
    fromMe: senderId !== "" && senderId === String(session.userId),
    handle,
    senderId,
    chatId: threadId,
    chat: chatLabel(thread, session, group),
    group,
    ...(group ? { groupName: instagramGroupName(thread) } : {}),
    threadId,
    media,
    mediaLines: mediaLines(media),
  };
}

function rowsFromThread(thread, session, sinceMs) {
  /** @type {ReturnType<typeof shapeItem>[]} */
  const rows = [];
  for (const item of thread?.items || []) {
    const row = shapeItem(item, thread, session);
    if (!row) continue;
    if (sinceMs != null && Date.parse(row.at) < sinceMs) continue;
    rows.push(row);
  }
  return rows;
}

function capRows(rows, limit) {
  const sorted = [...rows].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return sorted.slice(-limit);
}

function threadsFromInbox(json) {
  if (Array.isArray(json?.inbox?.threads)) return json.inbox.threads;
  if (Array.isArray(json?.threads)) return json.threads;
  return [];
}

function threadFromResponse(json, threadId) {
  const thread = json?.thread && typeof json.thread === "object" ? json.thread : json || {};
  return { ...thread, thread_id: thread.thread_id || threadId };
}

async function loadInbox(session, limit, fetchImpl) {
  const json = await instagramJson(session, inboxPath(limit), { fetch: fetchImpl });
  return threadsFromInbox(json);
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
  if (!opts.fetch || opts.web) {
    const { recentWebMessages } = await import("./instagram-web.js");
    return recentWebMessages(opts);
  }
  const session = requireInstagramSession(opts.session);
  const limit = opts.limit == null ? PAGE_CAP : Math.max(0, Number(opts.limit) || 0);
  if (!limit) return [];
  const sinceMs = parseSince(opts.since);
  const threads = await loadInbox(session, limit, opts.fetch);
  /** @type {ReturnType<typeof shapeItem>[]} */
  const rows = [];
  for (const thread of threads) {
    const last = toMillis(thread?.last_activity_at);
    if (sinceMs != null && last != null && last < sinceMs) continue;
    rows.push(...rowsFromThread(thread, session, sinceMs));
  }
  return capRows(rows, limit);
}

/**
 * @param {{
 *   threadId: string,
 *   limit?: number,
 *   session?: object,
 *   fetch?: typeof fetch,
 * }} opts
 */
export async function threadMessages(opts = {}) {
  if (!opts.fetch || opts.web) {
    const { threadWebMessages } = await import("./instagram-web.js");
    return threadWebMessages(opts);
  }
  const session = requireInstagramSession(opts.session);
  const threadId = clean(opts.threadId);
  if (!threadId) throw new Error("threadId is required");
  const limit = opts.limit == null ? PAGE_CAP : Math.max(0, Number(opts.limit) || 0);
  if (!limit) return [];
  const json = await instagramJson(session, threadPath(threadId, limit), { fetch: opts.fetch });
  const thread = threadFromResponse(json, threadId);
  return capRows(rowsFromThread(thread, session, null), limit);
}

/**
 * Find a shared post or a picture in the recent inbox. Does not mark seen.
 * @param {{ itemId?: string, messageId?: string, session?: object, fetch?: typeof fetch }} [opts]
 */
export async function findInstagramMedia(opts = {}) {
  const itemId = clean(opts.itemId);
  const messageId = clean(opts.messageId);
  if (!itemId && !messageId) return null;
  if (!opts.fetch || opts.web) {
    const { findWebInstagramMedia } = await import("./instagram-web.js");
    return findWebInstagramMedia(opts);
  }
  const session = requireInstagramSession(opts.session);
  const threads = await loadInbox(session, PAGE_CAP, opts.fetch);
  for (const thread of threads) {
    for (const row of rowsFromThread(thread, session, null)) {
      const media = row?.media;
      if (!media) continue;
      const sameItem = itemId !== "" && media.itemId === itemId;
      const sameMessage = messageId !== "" && row.id === messageId;
      if (!sameItem && !sameMessage) continue;
      return { ...media, messageId: row.id };
    }
  }
  return null;
}
