/**
 * Instagram web DM reads and sends.
 * A browser session cookie is rejected by i.instagram.com direct_v2 with
 * HTTP 400. The website loads the inbox with a GraphQL query on
 * www.instagram.com/api/graphql. This client does that.
 * It does not open /direct/inbox, and it does not mark a chat seen.
 */

import { mediaPreviewLines } from "./instagram-mention.js";
import { requireInstagramSession } from "./instagram-session.js";
import { INSTAGRAM_APP_ID, INSTAGRAM_USER_AGENT, instagramGroupName } from "./instagram-read.js";
import { withTransientRetry } from "./net-retry.js";

export const INSTAGRAM_WEB_ORIGIN = "https://www.instagram.com";
export const INBOX_DOC_ID = "27262915580045003";
export const INBOX_QUERY = "PolarisDirectInboxQuery";
export const THREAD_DOC_ID = "28395443243391552";
export const THREAD_QUERY = "IGDThreadDetailQuery";
export const SEND_DOC_ID = "26911679871773184";
export const SEND_QUERY = "IGDirectTextSendMutation";

const TOKEN_TTL_MS = 60_000;
const RELOAD_ERROR = 1357054;

/** @type {Map<string, { at: number, lsd: string, dtsg: string, rev: string, hsi: string, deviceId: string, cookie: string, csrf: string }>} */
const tokenCache = new Map();

function clean(value) {
  return String(value ?? "").trim();
}

function fetchImpl(opts) {
  return opts?.fetch || globalThis.fetch;
}

/**
 * Homepage and the GraphQL API only.
 * @param {string} url
 * @param {string} method
 */
export function assertInstagramWebUrl(url, method) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname !== "www.instagram.com") {
    throw new Error("Refusing to request a non-API Instagram host");
  }
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  const verb = String(method || "GET").toUpperCase();
  if (verb === "GET" && path === "/") return parsed;
  if (verb === "POST" && path === "/api/graphql") return parsed;
  throw new Error("Refusing to open an Instagram page");
}

function mergeCookies(cookie, setCookies) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const part of String(cookie || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const raw of setCookies || []) {
    const pair = String(raw).split(";")[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (!name || /^(path|domain|expires|max-age|secure|httponly|samesite)$/i.test(name)) continue;
    map.set(name, pair.slice(eq + 1));
  }
  return [...map.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function cookieValue(cookie, name) {
  const part = String(cookie || "")
    .split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));
  return part ? part.slice(name.length + 1) : "";
}

function pick(html, re) {
  const match = String(html || "").match(re);
  return match ? match[1] : "";
}

function graphqlFailure(json) {
  if (!json || typeof json !== "object") return "Instagram request failed";
  if (json.error) {
    const summary = clean(json.errorSummary);
    return summary
      ? `Instagram request failed (${json.error} ${summary})`
      : `Instagram request failed (${json.error})`;
  }
  const message = clean(json.errors?.[0]?.message);
  if (message) return `Instagram request failed (${message.slice(0, 160)})`;
  return "";
}

function parseGraphql(text) {
  const raw = String(text || "").replace(/^for\s*\(;;\);/, "");
  if (!raw) return {};
  return JSON.parse(raw);
}

/**
 * @param {ReturnType<import("./instagram-session.js").loadInstagramSession>} session
 * @param {{ fetch?: typeof fetch }} [opts]
 */
export async function loadInstagramWebTokens(session, opts = {}) {
  const cached = tokenCache.get(session.userId);
  if (cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached;
  const url = `${INSTAGRAM_WEB_ORIGIN}/`;
  assertInstagramWebUrl(url, "GET");
  const res = await withTransientRetry(
    () =>
      fetchImpl(opts)(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "text/html",
          "User-Agent": INSTAGRAM_USER_AGENT,
          Cookie: session.cookie,
        },
      }),
    3
  );
  const html = await res.text();
  const setCookies = typeof res.headers?.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const cookie = mergeCookies(session.cookie, setCookies);
  const lsd = pick(html, /\["LSD",\[\],\{"token":"([^"]+)"\}/);
  const dtsg = pick(html, /\["DTSGInitialData",\[\],\{"token":"([^"]+)"\}/);
  const rev = pick(html, /"server_revision":(\d+)/);
  const hsi = pick(html, /"hsi":"(\d+)"/);
  const deviceId = pick(html, /\["IGDMqttWebDeviceID",\[\],\{"clientId":"([^"]+)"\}/);
  if (!lsd || !dtsg || !deviceId) {
    throw new Error("Instagram web session is missing a page token");
  }
  const csrf = cookieValue(cookie, "csrftoken") || session.csrfToken;
  const tokens = { at: Date.now(), lsd, dtsg, rev, hsi, deviceId, cookie, csrf };
  tokenCache.set(session.userId, tokens);
  return tokens;
}

export function clearInstagramWebTokens(userId) {
  if (userId) tokenCache.delete(String(userId));
  else tokenCache.clear();
}

function webHeaders(tokens, friendlyName) {
  return {
    Accept: "*/*",
    "User-Agent": INSTAGRAM_USER_AGENT,
    "X-IG-App-ID": INSTAGRAM_APP_ID,
    "X-CSRFToken": tokens.csrf,
    "X-ASBD-ID": "129477",
    "X-FB-LSD": tokens.lsd,
    "X-Instagram-AJAX": tokens.rev || "0",
    "X-FB-Friendly-Name": friendlyName,
    "X-Requested-With": "XMLHttpRequest",
    Cookie: tokens.cookie,
    Origin: INSTAGRAM_WEB_ORIGIN,
    Referer: `${INSTAGRAM_WEB_ORIGIN}/`,
    "Content-Type": "application/x-www-form-urlencoded",
    "Sec-CH-UA": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"macOS"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  };
}

/**
 * @param {ReturnType<import("./instagram-session.js").loadInstagramSession>} session
 * @param {string} friendlyName
 * @param {string} docId
 * @param {object} variables
 * @param {{ fetch?: typeof fetch, tokens?: object, retried?: boolean }} [opts]
 */
export async function instagramWebQuery(session, friendlyName, docId, variables, opts = {}) {
  const tokens = opts.tokens || (await loadInstagramWebTokens(session, opts));
  const url = `${INSTAGRAM_WEB_ORIGIN}/api/graphql`;
  assertInstagramWebUrl(url, "POST");
  const body = new URLSearchParams({
    av: session.userId,
    __d: "www",
    __user: "0",
    __a: "1",
    __req: "1",
    dpr: "2",
    __ccg: "EXCELLENT",
    __rev: tokens.rev || "",
    __hsi: tokens.hsi || "",
    __s: "::",
    __jssesw: "1",
    lsd: tokens.lsd,
    fb_dtsg: tokens.dtsg,
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: friendlyName,
    variables: JSON.stringify(variables),
    server_timestamps: "true",
    doc_id: docId,
  });
  const attempts = friendlyName === SEND_QUERY ? 1 : 3;
  const res = await withTransientRetry(
    () =>
      fetchImpl(opts)(url, {
        method: "POST",
        redirect: "manual",
        headers: webHeaders(tokens, friendlyName),
        body: body.toString(),
      }),
    attempts
  );
  const json = parseGraphql(await res.text());
  if (json?.error === RELOAD_ERROR && !opts.retried && !opts.tokens) {
    clearInstagramWebTokens(session.userId);
    return instagramWebQuery(session, friendlyName, docId, variables, { ...opts, retried: true });
  }
  const failure = graphqlFailure(json);
  if (failure && !json?.data) throw new Error(failure);
  return json;
}

function inboxVariables(deviceId) {
  return {
    device_id_for_iris_subscription: deviceId,
    __relay_internal__pv__IGDIsProfessionalAccountGKrelayprovider: false,
    __relay_internal__pv__IGDPinnedThreadsRenderEnabledGKrelayprovider: true,
    __relay_internal__pv__IGDMaxUnreadMessagesCountrelayprovider: 5,
    __relay_internal__pv__PolarisAIGMAccountLabelEnabledrelayprovider: false,
    __relay_internal__pv__IGDThreadListActionsEnabledGKrelayprovider: true,
  };
}

function threadOf(edge) {
  const node = edge?.node || edge || {};
  return node.as_ig_direct_thread || node;
}

function ownMessage(message, session, text) {
  const snippet = String(message?.igd_snippet || "");
  if (text && snippet === `You: ${text}`) return true;
  const sender = message?.sender || {};
  const dict = sender.user_dict || {};
  const me = String(session.userId);
  return [dict.pk, sender.igid, dict.id].some((value) => value != null && String(value) === me);
}

function otherHandle(message, text) {
  const named = clean(message?.sender?.user_dict?.username || message?.sender?.name);
  if (named) return named;
  const snippet = String(message?.igd_snippet || "");
  if (!text || !snippet.endsWith(text)) return "";
  const head = snippet
    .slice(0, snippet.length - text.length)
    .replace(/:\s*$/, "")
    .trim();
  if (!head || /^you$/i.test(head)) return "";
  return head;
}

const SKIP_CONTENT = new Set(["REACTION_LOG_XMAT", "THEME_COLOR_XMAT", "CHANGE_THREAD_IMAGE_XMAT"]);

function oneLine(value, max) {
  const text = clean(value).replace(/\s+/g, " ").trim();
  return max == null ? text : text.slice(0, max);
}

function pictureUrl(value) {
  const text = clean(value);
  if (!/^https?:\/\//i.test(text)) return "";
  let host = "";
  try {
    host = new URL(text).hostname;
  } catch {
    return "";
  }
  if (/(^|\.)cdninstagram\.com$/i.test(host) || /(^|\.)fbcdn\.net$/i.test(host)) return text;
  return "";
}

function pageUrlOf(target) {
  const text = clean(target);
  if (!text) return "";
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(withScheme);
    if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return "";
    if (!/\/(reel|p|tv|stories)\//i.test(url.pathname)) return "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

function shortcodeOf(url) {
  const match = String(url || "").match(/\/(?:reel|p|tv)\/([^/?#]+)/);
  return match ? match[1] : "";
}

function emptyMedia(kind) {
  return {
    kind,
    caption: "",
    author: "",
    itemId: "",
    shortcode: "",
    coverUrl: "",
    urls: [],
    pageUrl: "",
  };
}

function isViewOnceMessage(message, content) {
  const type = clean(message?.content_type).toLowerCase();
  if (type.includes("raven") || type.includes("view_once") || type.includes("view-once")) return true;
  const mode = clean(content?.view_mode || content?.visual_media?.view_mode).toLowerCase();
  if (mode === "once" || mode === "view_once" || mode === "raven") return true;
  const name = clean(content?.__typename);
  return /raven|viewonce|view_once/i.test(name);
}

function isUnavailableTitle(value) {
  const text = oneLine(value).toLowerCase();
  return text === "placeholder" || text === "message unavailable" || text === "story unavailable";
}

function stripAuthor(value, author) {
  const text = oneLine(value, 180);
  const name = oneLine(author);
  if (!text || isUnavailableTitle(text)) return "";
  if (name && text.toLowerCase().startsWith(`${name.toLowerCase()} `)) {
    const rest = text.slice(name.length).trim();
    return isUnavailableTitle(rest) ? "" : rest;
  }
  return text;
}

function pictureKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function pushUrl(urls, seen, value) {
  const url = pictureUrl(value);
  if (!url) return;
  const key = pictureKey(url);
  if (seen.has(key)) return;
  seen.add(key);
  urls.push(url);
}

function extraPictureUrls(info) {
  /** @type {string[]} */
  const urls = [];
  const seen = new Set();
  const list = Array.isArray(info) ? info : [];
  for (const item of list) {
    if (typeof item === "string") pushUrl(urls, seen, item);
    else pushUrl(urls, seen, item?.url || item?.src);
  }
  return urls;
}

function attachmentPhotos(attachments) {
  /** @type {string[]} */
  const urls = [];
  const seen = new Set();
  for (const item of Array.isArray(attachments) ? attachments : []) {
    pushUrl(urls, seen, item?.attachment_cdn_url);
    pushUrl(urls, seen, item?.preview_cdn_url);
  }
  if (!urls.length) return null;
  return { ...emptyMedia("photo"), coverUrl: urls[0], urls };
}

function animatedPhoto(raw) {
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  /** @type {string[]} */
  const urls = [];
  const seen = new Set();
  for (const item of items) {
    pushUrl(urls, seen, item?.preview_cdn_url);
    pushUrl(urls, seen, item?.attachment_webp_url);
  }
  if (!urls.length) return null;
  return { ...emptyMedia("photo"), coverUrl: urls[0], urls };
}

function sharedCaption(content, xma, author) {
  for (const candidate of [
    xma?.caption_body_text,
    xma?.header_subtitle_text,
    xma?.subtitle_text,
    xma?.title_text,
    xma?.xmaTitle,
    content?.xma_text_body,
  ]) {
    const text = stripAuthor(candidate, author);
    if (text) return text;
  }
  return "";
}

function xmaMedia(content) {
  const xma = content?.xma;
  if (!xma || typeof xma !== "object") return { media: null, text: "" };
  const typename = clean(xma.__typename);
  if (typename === "SlideMessagePlaceholderXMA" || typename === "SlideMessageExpiredPlaceholderXMA") {
    const text = oneLine(xma.title_text || xma.caption_body_text);
    return { media: null, text };
  }
  const pageUrl = pageUrlOf(xma.target_url);
  const decor = clean(xma.preview_image?.preview_image_decoration_type || xma.xmaPreviewImage?.preview_image_decoration_type);
  const story = /\/stories\//i.test(pageUrl);
  const video = decor === "REEL" || /\/(reel|tv)\//i.test(pageUrl);
  const post = !video && (/\/p\//i.test(pageUrl) || typename === "SlideMessageStandardXMA");
  const author = oneLine(xma.header_title_text || xma.xmaHeaderTitle);
  const cover = pictureUrl(xma.preview_image?.url) || pictureUrl(xma.xmaPreviewImage?.url);
  if (!video && !post && !(story && cover)) return { media: null, text: "" };
  const kind = video ? "video" : story ? "photo" : "photos";
  const itemId = kind === "photo" ? "" : postItemId(xma, pageUrl);
  /** @type {string[]} */
  const urls = [];
  const seen = new Set();
  if (kind !== "video") {
    pushUrl(urls, seen, cover);
    for (const url of extraPictureUrls(xma.preview_extra_urls_info)) pushUrl(urls, seen, url);
  }
  return {
    text: "",
    media: {
      kind,
      caption: sharedCaption(content, xma, author),
      author,
      itemId,
      shortcode: shortcodeOf(pageUrl),
      coverUrl: cover,
      urls,
      pageUrl: kind === "video" ? pageUrl : "",
    },
  };
}

function postItemId(xma, pageUrl) {
  const id = clean(xma?.target_id);
  if (/^\d+(?:_\d+)?$/.test(id)) return id;
  return shortcodeOf(pageUrl);
}

/**
 * GraphQL slide message into media the thread preview can show.
 * A view-once payload keeps no picture URL.
 * @param {object} message
 * @returns {{ skip?: boolean, text: string, media: object|null }}
 */
export function slideMessageMedia(message) {
  const type = clean(message?.content_type).toUpperCase();
  if (SKIP_CONTENT.has(type)) return { skip: true, text: "", media: null };
  const content = message?.content;
  if (!content || typeof content !== "object") return { text: "", media: null };
  if (isViewOnceMessage(message, content)) return { text: "", media: emptyMedia("view-once") };
  if (type === "IMAGES" || content.__typename === "SlideMessageImageContent") {
    return { text: "", media: attachmentPhotos(content.attachments) };
  }
  if (type === "INSTAGRAM_MESSAGING_ANIMATED_IMAGE" || content.__typename === "SlideMessageAnimatedMediaContent") {
    return { text: "", media: animatedPhoto(content.animated_media) };
  }
  if (content.xma || content.__typename === "SlideMessageXMAContent") return xmaMedia(content);
  return { text: "", media: null };
}

/**
 * One GraphQL thread into the same row shape the REST reader returns.
 * A reel, a photo post, and a picture in the chat keep a short preview.
 * View-once stays a note with no picture URL.
 * @param {object} thread
 * @param {{ userId: string }} session
 * @param {number|null} sinceMs
 */
export function rowsFromWebThread(thread, session, sinceMs) {
  const users = Array.isArray(thread?.users) ? thread.users : [];
  const group = thread?.is_group === true || users.length > 1;
  // Web send wants the short thread id. thread_id is the long native id.
  const threadId = clean(thread?.id || thread?.thread_fbid || thread?.thread_id);
  const names = users.map((user) => clean(user?.username)).filter(Boolean);
  const title = clean(thread?.thread_title);
  const chat = group ? title || names.join(", ") : names[0] || title;
  /** @type {object[]} */
  const rows = [];
  const edges = thread?.slide_messages?.edges || [];
  for (const edge of edges) {
    const message = edge?.node || {};
    if (!threadId) continue;
    const atMs = Number(message.timestamp_ms);
    if (!Number.isFinite(atMs)) continue;
    if (sinceMs != null && atMs < sinceMs) continue;
    const id = clean(message.message_id || message.id);
    if (!id) continue;
    const parsed = slideMessageMedia(message);
    if (parsed.skip) continue;
    const rawText = String(message.text_body || "");
    const text = rawText.trim() || parsed.text || "";
    const media = parsed.media;
    if (!text && !media) continue;
    const fromMe = ownMessage(message, session, rawText) || ownMessage(message, session, text);
    // Inbox rows for someone else have no sender object. A 1:1 lists only
    // that person on the thread, and the snippet is the text with no name.
    const counterpart = !group && users.length === 1 ? users[0] : null;
    let handle = fromMe ? "" : otherHandle(message, text);
    let senderId = fromMe
      ? String(session.userId)
      : clean(message?.sender?.user_dict?.id || message?.sender?.igid || message?.sender?.id);
    if (!fromMe && counterpart) {
      if (!handle) handle = clean(counterpart.username);
      if (!senderId) senderId = clean(counterpart.id || counterpart.igid);
    }
    rows.push({
      id,
      at: new Date(atMs).toISOString(),
      text,
      fromMe,
      handle,
      senderId,
      chatId: threadId,
      chat,
      group,
      ...(group ? { groupName: instagramGroupName(thread) } : {}),
      threadId,
      media,
      mediaLines: mediaPreviewLines(media, text),
    });
  }
  return rows;
}

function rowsFromMailbox(json, session, sinceMs) {
  const box = json?.data?.get_slide_mailbox_for_iris_subscription;
  const edges = box?.threads_by_folder?.edges || [];
  /** @type {object[]} */
  const rows = [];
  for (const edge of edges) rows.push(...rowsFromWebThread(threadOf(edge), session, sinceMs));
  return rows;
}

function capRows(rows, limit) {
  const sorted = [...rows].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return [];
  return sorted.slice(-Math.floor(n));
}

function dedupeRows(rows) {
  const seen = new Set();
  /** @type {object[]} */
  const out = [];
  for (const row of rows) {
    const id = String(row?.id || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

/** thread id -> earliest `since` already read from the full thread */
const threadCoveredSince = new Map();

/**
 * Inbox preview is only the newest lines. When those all start after `since`,
 * an older mention in that chat is still inside the window.
 * Once a thread has been read back to a `since`, a later poll does not read it again.
 * @param {string} threadId
 * @param {number|null} oldestPreviewMs
 * @param {number|null} sinceMs
 */
export function threadNeedsBackfill(threadId, oldestPreviewMs, sinceMs) {
  if (!threadId || sinceMs == null || !Number.isFinite(oldestPreviewMs)) return false;
  if (oldestPreviewMs <= sinceMs) return false;
  const covered = threadCoveredSince.get(threadId);
  if (covered != null && covered <= sinceMs) return false;
  return true;
}

/**
 * @param {string} threadId
 * @param {number} sinceMs
 */
function markThreadCovered(threadId, sinceMs) {
  const covered = threadCoveredSince.get(threadId);
  if (covered == null || sinceMs < covered) threadCoveredSince.set(threadId, sinceMs);
}

/** Tests start from an empty cache. */
export function resetInstagramThreadBackfill() {
  threadCoveredSince.clear();
}

function sinceMsOf(since) {
  if (since == null || since === "") return null;
  const ms = Date.parse(String(since));
  if (!Number.isFinite(ms)) throw new Error("since is not a time");
  return ms;
}

/**
 * @param {{ since?: string, limit?: number, session?: object, fetch?: typeof fetch, tokens?: object }} [opts]
 */
export async function recentWebMessages(opts = {}) {
  const session = requireInstagramSession(opts.session);
  const limit = opts.limit == null ? 20 : Math.max(0, Number(opts.limit) || 0);
  if (!limit) return [];
  const tokens = opts.tokens || (await loadInstagramWebTokens(session, opts));
  const json = await instagramWebQuery(session, INBOX_QUERY, INBOX_DOC_ID, inboxVariables(tokens.deviceId), {
    ...opts,
    tokens,
  });
  const sinceMs = sinceMsOf(opts.since);
  /** @type {object[]} */
  let rows = rowsFromMailbox(json, session, sinceMs);
  const edges = json?.data?.get_slide_mailbox_for_iris_subscription?.threads_by_folder?.edges || [];
  for (const edge of edges) {
    const thread = threadOf(edge);
    const threadId = clean(thread?.id || thread?.thread_fbid || thread?.thread_id);
    const preview = rowsFromWebThread(thread, session, null);
    if (!preview.length) continue;
    let oldest = Date.parse(preview[0].at);
    for (const row of preview) {
      const at = Date.parse(row.at);
      if (at < oldest) oldest = at;
    }
    if (!threadNeedsBackfill(threadId, oldest, sinceMs)) continue;
    try {
      const extra = await threadWebMessages({
        ...opts,
        threadId,
        session,
        tokens,
        limit,
      });
      rows.push(...(Array.isArray(extra) ? extra : []));
      markThreadCovered(threadId, sinceMs);
    } catch (err) {
      console.error("[instagram-web] thread backfill", err instanceof Error ? err.message : err);
    }
  }
  if (sinceMs != null) {
    rows = rows.filter((row) => Date.parse(row.at) >= sinceMs);
  }
  return capRows(dedupeRows(rows), limit);
}

/**
 * @param {{ threadId: string, limit?: number, session?: object, fetch?: typeof fetch, tokens?: object }} opts
 */
export async function threadWebMessages(opts = {}) {
  const session = requireInstagramSession(opts.session);
  const threadId = clean(opts.threadId);
  if (!threadId) throw new Error("threadId is required");
  const limit = opts.limit == null ? 20 : Math.max(0, Number(opts.limit) || 0);
  if (!limit) return [];
  const tokens = opts.tokens || (await loadInstagramWebTokens(session, opts));
  const json = await instagramWebQuery(
    session,
    THREAD_QUERY,
    THREAD_DOC_ID,
    {
      min_uq_seq_id: null,
      thread_fbid: threadId,
      __relay_internal__pv__IGDEnableOffMsysChatThemesQErelayprovider: false,
      __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20,
      __relay_internal__pv__PolarisAIGMAccountLabelEnabledrelayprovider: false,
    },
    { ...opts, tokens }
  );
  const thread = threadOf(json?.data?.get_slide_thread_nullable);
  if (!thread.thread_id && !thread.id) thread.thread_id = threadId;
  return capRows(rowsFromWebThread(thread, session, null), limit);
}

function sameMedia(media, itemId) {
  if (!itemId || !media) return false;
  if (clean(media.itemId) === itemId) return true;
  if (clean(media.shortcode) === itemId) return true;
  return false;
}

function mediaHit(rows, itemId, messageId) {
  for (const row of rows) {
    const media = row?.media;
    if (!media) continue;
    const sameItem = sameMedia(media, itemId);
    const sameMessage = messageId !== "" && row.id === messageId;
    if (!sameItem && !sameMessage) continue;
    return { ...media, messageId: row.id };
  }
  return null;
}

/**
 * Find a shared post or a picture in the GraphQL inbox, then in each thread.
 * Does not mark a chat seen and does not open a view-once photo.
 * @param {{ itemId?: string, messageId?: string, session?: object, fetch?: typeof fetch, tokens?: object }} [opts]
 */
export async function findWebInstagramMedia(opts = {}) {
  const itemId = clean(opts.itemId);
  const messageId = clean(opts.messageId);
  if (!itemId && !messageId) return null;
  const session = requireInstagramSession(opts.session);
  const tokens = opts.tokens || (await loadInstagramWebTokens(session, opts));
  const inbox = await instagramWebQuery(session, INBOX_QUERY, INBOX_DOC_ID, inboxVariables(tokens.deviceId), {
    ...opts,
    tokens,
  });
  const edges = inbox?.data?.get_slide_mailbox_for_iris_subscription?.threads_by_folder?.edges || [];
  const threads = edges.map((edge) => threadOf(edge));
  for (const thread of threads) {
    const hit = mediaHit(rowsFromWebThread(thread, session, null), itemId, messageId);
    if (hit) return hit;
  }
  for (const thread of threads) {
    const threadId = clean(thread?.id || thread?.thread_fbid || thread?.thread_id);
    if (!threadId) continue;
    const json = await instagramWebQuery(
      session,
      THREAD_QUERY,
      THREAD_DOC_ID,
      {
        min_uq_seq_id: null,
        thread_fbid: threadId,
        __relay_internal__pv__IGDEnableOffMsysChatThemesQErelayprovider: false,
        __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20,
        __relay_internal__pv__PolarisAIGMAccountLabelEnabledrelayprovider: false,
      },
      { ...opts, tokens }
    );
    const full = threadOf(json?.data?.get_slide_thread_nullable);
    if (!full.id && !full.thread_id) full.id = threadId;
    const hit = mediaHit(rowsFromWebThread(full, session, null), itemId, messageId);
    if (hit) return hit;
  }
  return null;
}

function offlineId() {
  return `${Date.now()}${Math.floor(Math.random() * 1000)}`;
}

/**
 * @param {{ threadId: string, text: string, session?: object, fetch?: typeof fetch, tokens?: object }} opts
 */
export async function sendInstagramWeb(opts = {}) {
  const session = requireInstagramSession(opts.session);
  const threadId = clean(opts.threadId);
  const text = String(opts.text ?? "");
  if (!threadId) throw new Error("threadId is required");
  if (!text.trim()) throw new Error("text is required");
  const tokens = opts.tokens || (await loadInstagramWebTokens(session, opts));
  const json = await instagramWebQuery(
    session,
    SEND_QUERY,
    SEND_DOC_ID,
    {
      ig_thread_igid: threadId,
      offline_threading_id: offlineId(),
      text: { sensitive_string_value: text },
      mentions: [],
      mentioned_user_ids: [],
      commands: [],
      send_attribution: "igd_web_chat_tab:in_thread",
    },
    { ...opts, tokens }
  );
  const sent = json?.data?.xig_direct_text_send_with_slide_messaging_response;
  const id = clean(sent?.message_id || sent?.id);
  if (!id) throw new Error(graphqlFailure(json) || "Instagram send did not return a message id");
  return { ok: true, id, threadId };
}
