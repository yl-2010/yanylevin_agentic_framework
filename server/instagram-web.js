/**
 * Instagram web DM reads and sends.
 * A browser session cookie is rejected by i.instagram.com direct_v2 with
 * HTTP 400. The website loads the inbox with a GraphQL query on
 * www.instagram.com/api/graphql. This client does that.
 * It does not open /direct/inbox, and it does not mark a chat seen.
 */

import { requireInstagramSession } from "./instagram-session.js";
import { INSTAGRAM_APP_ID, INSTAGRAM_USER_AGENT } from "./instagram-read.js";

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
  const res = await fetchImpl(opts)(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      Accept: "text/html",
      "User-Agent": INSTAGRAM_USER_AGENT,
      Cookie: session.cookie,
    },
  });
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
  const res = await fetchImpl(opts)(url, {
    method: "POST",
    redirect: "manual",
    headers: webHeaders(tokens, friendlyName),
    body: body.toString(),
  });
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

/**
 * One GraphQL thread into the same row shape the REST reader returns.
 * Text only. View-once and other media stay out of this page.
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
    const rawText = String(message.text_body || "");
    const text = rawText.trim();
    if (!text || !threadId) continue;
    const atMs = Number(message.timestamp_ms);
    if (!Number.isFinite(atMs)) continue;
    if (sinceMs != null && atMs < sinceMs) continue;
    const fromMe = ownMessage(message, session, rawText) || ownMessage(message, session, text);
    const id = clean(message.message_id || message.id);
    if (!id) continue;
    rows.push({
      id,
      at: new Date(atMs).toISOString(),
      text,
      fromMe,
      handle: fromMe ? "" : otherHandle(message, text),
      senderId: fromMe ? String(session.userId) : clean(message?.sender?.user_dict?.pk || message?.sender?.igid),
      chatId: threadId,
      chat,
      group,
      threadId,
      media: null,
      mediaLines: [],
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
  return capRows(rowsFromMailbox(json, session, sinceMsOf(opts.since)), limit);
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
