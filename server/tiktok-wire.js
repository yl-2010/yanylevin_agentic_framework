/**
 * Protobuf and HTTP for TikTok web DMs.
 * Refuses the messages page, mark_read, and typing.
 */

import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { withTransientRetry } from "./net-retry.js";

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.110 Safari/537.36";

export const TICKET_GUARD_KEYS = [
  "tt-ticket-guard-iteration-version",
  "tt-ticket-guard-public-key",
  "tt-ticket-guard-version",
  "tt-ticket-guard-web-version",
  "tt-ticket-guard-client-data",
];

const BLOCKED_PATHS = [
  "/messages",
  "/v3/conversation/mark_read",
  "/v1/conversation/mark_read",
  "/v1/client/input_status",
];

/** Inbox and thread reads. A dropped socket can be tried again. Send cannot. */
const RETRYABLE_READS = new Set([
  "/v2/message/get_by_user_init",
  "/v1/message/get_by_conversation",
]);

/**
 * Throw when a path would open the inbox page, mark a chat read, or send typing.
 * @param {unknown} input
 */
export function assertSafeTikTokPath(input) {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("TikTok path is empty");
  let pathname = raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("TikTok path is not a URL");
    }
    pathname = url.pathname;
  } else {
    const query = raw.indexOf("?");
    const hash = raw.indexOf("#");
    let end = raw.length;
    if (query >= 0) end = Math.min(end, query);
    if (hash >= 0) end = Math.min(end, hash);
    pathname = raw.slice(0, end);
  }
  if (!pathname.startsWith("/")) {
    const slash = pathname.indexOf("/");
    pathname = slash >= 0 ? pathname.slice(slash) : `/${pathname}`;
  }
  const path = pathname.replace(/\/+$/, "") || "/";
  if (BLOCKED_PATHS.some((item) => path === item || path.endsWith(item))) {
    throw new Error(`TikTok path is not allowed: ${path}`);
  }
}

/**
 * @param {bigint|number|string} value
 */
export function encodeVarint(value) {
  let v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) throw new Error("varint must be unsigned");
  const bytes = [];
  while (true) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v === 0n) {
      bytes.push(byte);
      break;
    }
    bytes.push(byte | 0x80);
  }
  return Buffer.from(bytes);
}

function encodeKey(field, wire) {
  return encodeVarint((BigInt(field) << 3n) | BigInt(wire));
}

/**
 * @param {number} field
 * @param {bigint|number|string} value
 */
export function encodeVarintField(field, value) {
  return Buffer.concat([encodeKey(field, 0), encodeVarint(value)]);
}

/**
 * @param {number} field
 * @param {Buffer|Uint8Array|string} value
 */
export function encodeBytes(field, value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([encodeKey(field, 2), encodeVarint(buf.length), buf]);
}

/**
 * @param {number} field
 * @param {unknown} value
 */
export function encodeString(field, value) {
  return encodeBytes(field, Buffer.from(String(value), "utf8"));
}

function encodeId(field, id) {
  const text = String(id ?? "").trim();
  if (/^\d+$/.test(text)) return encodeVarintField(field, BigInt(text));
  return encodeString(field, text);
}

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i];
    i += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, i];
    shift += 7n;
    if (shift > 70n) throw new Error("varint is too long");
  }
  throw new Error("truncated varint");
}

function fixed64(buf) {
  let n = 0n;
  for (let i = 0; i < 8; i += 1) n |= BigInt(buf[i]) << (8n * BigInt(i));
  return n;
}

/**
 * @param {Buffer|Uint8Array} input
 * @returns {Map<number, { wire: number, value: bigint|Buffer }[]>}
 */
export function decodeProtobuf(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  /** @type {Map<number, { wire: number, value: bigint|Buffer }[]>} */
  const fields = new Map();
  let i = 0;
  while (i < buf.length) {
    const [key, next] = readVarint(buf, i);
    i = next;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    /** @type {bigint|Buffer} */
    let value;
    if (wire === 0) {
      const [decoded, after] = readVarint(buf, i);
      i = after;
      value = decoded;
    } else if (wire === 2) {
      const [len, after] = readVarint(buf, i);
      i = after;
      const size = Number(len);
      if (size < 0 || i + size > buf.length) throw new Error("truncated length");
      value = Buffer.from(buf.subarray(i, i + size));
      i += size;
    } else if (wire === 1) {
      if (i + 8 > buf.length) throw new Error("truncated fixed64");
      value = Buffer.from(buf.subarray(i, i + 8));
      i += 8;
    } else if (wire === 5) {
      if (i + 4 > buf.length) throw new Error("truncated fixed32");
      value = Buffer.from(buf.subarray(i, i + 4));
      i += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
    const list = fields.get(field);
    if (list) list.push({ wire, value });
    else fields.set(field, [{ wire, value }]);
  }
  return fields;
}

/**
 * @param {Map<number, { wire: number, value: bigint|Buffer }[]>} fields
 * @param {number} number
 */
export function fieldScalar(fields, number) {
  for (const item of fields.get(number) || []) {
    if (item.wire === 0) return item.value.toString();
    if (item.wire === 1 && Buffer.isBuffer(item.value) && item.value.length === 8) {
      return fixed64(item.value).toString();
    }
    if (item.wire === 2 && Buffer.isBuffer(item.value)) return item.value.toString("utf8");
  }
  return "";
}

/**
 * @param {Map<number, { wire: number, value: bigint|Buffer }[]>} fields
 * @param {number} number
 */
export function fieldBytesList(fields, number) {
  /** @type {Buffer[]} */
  const out = [];
  for (const item of fields.get(number) || []) {
    if (item.wire === 2 && Buffer.isBuffer(item.value)) out.push(item.value);
  }
  return out;
}

function fieldBig(fields, number) {
  const text = fieldScalar(fields, number);
  return /^\d+$/.test(text) ? BigInt(text) : 0n;
}

function encodeKv(key, value) {
  return Buffer.concat([encodeString(1, key), encodeString(2, value ?? "")]);
}

/**
 * Inbox metadata, in wire order. is_page_visible and focus_state stay false.
 * Ticket-guard keys, when present, sit immediately before the last pair.
 * @param {{ deviceId?: string, verifyFp?: string, msToken?: string }} session
 * @param {{ publicKeyB64?: string, clientData?: string }|null} [guard]
 */
export function metadataPairs(session, guard = null) {
  const ua = USER_AGENT;
  /** @type {[string, string][]} */
  const pairs = [
    ["aid", "1988"],
    ["app_name", "tiktok_web"],
    ["channel", "web"],
    ["device_platform", "web_pc"],
    ["device_id", String(session?.deviceId || "")],
    ["region", "US"],
    ["priority_region", "US"],
    ["os", "mac"],
    ["referer", "https://www.tiktok.com/"],
    ["root_referer", ""],
    ["cookie_enabled", "true"],
    ["screen_width", "1800"],
    ["screen_height", "1169"],
    ["browser_language", "en-US"],
    ["browser_platform", "MacIntel"],
    ["browser_name", "Mozilla"],
    ["browser_version", ua],
    ["browser_online", "true"],
  ];
  if (session?.verifyFp) pairs.push(["verifyFp", session.verifyFp]);
  pairs.push(
    ["app_language", "en"],
    ["webcast_language", "en"],
    ["tz_name", "America/Los_Angeles"],
    ["is_page_visible", "false"],
    ["focus_state", "false"],
    ["is_fullscreen", "false"],
    ["history_len", "2"],
    ["user_is_login", "true"],
    ["data_collection_enabled", "true"],
    ["from_appID", "1988"],
    ["locale", "en"],
    ["user_agent", ua]
  );
  if (session?.msToken) pairs.push(["Web-Sdk-Ms-Token", session.msToken]);
  if (guard?.publicKeyB64) {
    const extra = [
      ["tt-ticket-guard-iteration-version", "0"],
      ["tt-ticket-guard-public-key", guard.publicKeyB64],
      ["tt-ticket-guard-version", "2"],
      ["tt-ticket-guard-web-version", "1"],
      ["tt-ticket-guard-client-data", guard.clientData || ""],
    ];
    pairs.splice(pairs.length - 1, 0, ...extra);
  }
  return pairs;
}

/**
 * @param {{ deviceId?: string, verifyFp?: string, msToken?: string }} session
 * @param {{
 *   messageType: number,
 *   subCommand: number,
 *   reserved6: number,
 *   payload: Buffer,
 *   deviceId: string|null,
 *   guard?: { publicKeyB64?: string, clientData?: string }|null,
 * }} spec
 */
function encodeEnvelope(session, spec) {
  const parts = [
    encodeVarintField(1, spec.messageType),
    encodeVarintField(2, spec.subCommand),
    encodeString(3, "1.6.0"),
    encodeBytes(4, Buffer.alloc(0)),
    encodeVarintField(5, 3),
    encodeVarintField(6, spec.reserved6),
    encodeString(7, ""),
    encodeBytes(8, spec.payload),
  ];
  if (spec.deviceId != null) parts.push(encodeString(9, spec.deviceId));
  parts.push(encodeString(11, "web"));
  for (const [key, value] of metadataPairs(session, spec.guard)) {
    parts.push(encodeBytes(15, encodeKv(key, value)));
  }
  // Field 18 closes the envelope. Web session sends use 1.
  parts.push(encodeVarintField(18, 1));
  return Buffer.concat(parts);
}

/**
 * @param {{ deviceId?: string, verifyFp?: string, msToken?: string }} session
 * @param {number} subCommand 10002 groups, 10006 direct
 */
export function buildInboxRequest(session, subCommand) {
  const command = Number(subCommand);
  const payload = encodeBytes(203, encodeVarintField(1, 0));
  return {
    path: "/v2/message/get_by_user_init",
    body: encodeEnvelope(session, {
      messageType: 203,
      subCommand: command,
      reserved6: command === 10002 ? 1 : 0,
      payload,
      deviceId: String(session?.deviceId || ""),
    }),
  };
}

/**
 * @param {{ deviceId?: string, verifyFp?: string, msToken?: string }} session
 * @param {{ conversationId: string, sourceId: string, limit?: number, cursorUs?: bigint|number }} opts
 */
export function buildThreadRequest(session, opts) {
  const query = Buffer.concat([
    encodeString(1, opts.conversationId),
    encodeVarintField(2, 1),
    encodeId(3, opts.sourceId),
    encodeVarintField(4, 1),
    encodeVarintField(5, opts.cursorUs ?? 0),
    encodeVarintField(6, opts.limit ?? 40),
  ]);
  return {
    path: "/v1/message/get_by_conversation",
    body: encodeEnvelope(session, {
      messageType: 301,
      subCommand: 1,
      reserved6: 0,
      payload: encodeBytes(301, query),
      deviceId: null,
    }),
  };
}

function b64url(text) {
  return Buffer.from(text).toString("base64url");
}

function createTicketGuard() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const exported = publicKey.export({ format: "jwk" });
  const x = Buffer.from(String(exported.x), "base64url");
  const y = Buffer.from(String(exported.y), "base64url");
  const point = Buffer.concat([Buffer.from([0x04]), x, y]);
  if (point.length !== 65) throw new Error("P-256 public key was not 65 bytes");
  return {
    privateKey,
    publicKeyB64: point.toString("base64"),
    jwk: {
      kty: "EC",
      crv: "P-256",
      x: String(exported.x),
      y: String(exported.y),
    },
  };
}

function signDpop(privateKey, jwk, htu) {
  const header = { alg: "ES256", typ: "dpop+jwt", jwk };
  const payload = {
    htm: "POST",
    htu,
    iat: Math.floor(Date.now() / 1000),
    jti: randomUUID(),
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("SHA256");
  signer.update(signingInput);
  const sig = signer.sign({ key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${sig.toString("base64url")}`;
}

/**
 * @param {{ base: string, deviceId?: string, verifyFp?: string, msToken?: string }} session
 * @param {{ chatId: string, sourceId: string, text: string, group?: boolean }} opts
 */
export function buildSendRequest(session, opts) {
  const guard = createTicketGuard();
  const clientMessageId = randomUUID();
  const group = opts.group === true;
  const url = `${String(session.base || "").replace(/\/+$/, "")}/v1/message/send`;
  const dpop = signDpop(guard.privateKey, guard.jwk, url);
  const content = JSON.stringify({ aweType: 0, text: opts.text });
  const mentioned = Buffer.concat([
    encodeString(1, "s:mentioned_users"),
    encodeBytes(2, Buffer.alloc(0)),
  ]);
  const clientTag = Buffer.concat([
    encodeString(1, "s:client_message_id"),
    encodeBytes(2, Buffer.from(clientMessageId)),
  ]);
  const sendBody = Buffer.concat([
    encodeString(1, opts.chatId),
    encodeVarintField(2, group ? 2 : 1),
    encodeId(3, opts.sourceId),
    encodeString(4, content),
    encodeBytes(5, mentioned),
    encodeBytes(5, clientTag),
    encodeVarintField(6, 7),
    encodeString(7, ""),
    encodeString(8, clientMessageId),
  ]);
  const body = encodeEnvelope(session, {
    messageType: 100,
    subCommand: group ? 10014 : 10009,
    reserved6: group ? 1 : 0,
    payload: encodeBytes(100, sendBody),
    deviceId: String(session.deviceId || ""),
    guard,
  });
  return {
    url,
    path: "/v1/message/send",
    body,
    clientMessageId,
    dpop,
    publicKey: guard.publicKeyB64,
    headers: ticketGuardHeaders(guard.publicKeyB64),
    query: [
      ["ztca-version", "1"],
      ["ztca-dpop", dpop],
    ],
  };
}

function ticketGuardHeaders(publicKeyB64) {
  return {
    "tt-ticket-guard-iteration-version": "0",
    "tt-ticket-guard-public-key": publicKeyB64,
    "tt-ticket-guard-version": "2",
    "tt-ticket-guard-web-version": "1",
  };
}

/**
 * @param {Buffer|Uint8Array} bytes
 */
function parseContentJson(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isPlaceholderWord(value) {
  return String(value ?? "").trim().toLowerCase() === "placeholder";
}

function safeHttpUrl(value) {
  const text = String(value ?? "").trim();
  if (!text.startsWith("http") || isPlaceholderWord(text)) return "";
  try {
    assertSafeTikTokPath(text);
  } catch {
    return "";
  }
  return text;
}

function collectHttpUrls(node, into, depth) {
  if (node == null || depth > 6 || into.length >= 8) return;
  if (typeof node === "string") {
    const url = safeHttpUrl(node);
    if (url && !into.includes(url)) into.push(url);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectHttpUrls(item, into, depth + 1);
    return;
  }
  if (typeof node === "object") {
    for (const value of Object.values(node)) collectHttpUrls(value, into, depth + 1);
  }
}

function firstHttpUrl(node) {
  const found = [];
  collectHttpUrls(node, found, 0);
  return found[0] || "";
}

function listedUrls(node) {
  const found = [];
  collectHttpUrls(node, found, 0);
  return found;
}

/**
 * A shared video, a photo slideshow, or a picture sent in the chat.
 * itemId is set when the post can be watched. The word placeholder is not a picture.
 * @param {unknown} parsed
 */
export function mediaFromParsed(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const awe = Number(parsed.aweType);
  const caption = String(parsed.content_title || "").trim();
  const author = String(parsed.content_name || "").trim();
  const itemId = String(parsed.itemId || "").trim();
  const uid = String(parsed.uid || "").trim();
  const coverUrl = firstHttpUrl(parsed.content_thumb) || firstHttpUrl(parsed.cover_url);
  if (awe === 800) {
    return {
      kind: "video",
      caption,
      author,
      itemId,
      uid,
      coverUrl,
      urls: coverUrl ? [coverUrl] : [],
    };
  }
  if (awe === 810) {
    const urls = [];
    for (const url of [...listedUrls(parsed.content_thumb), ...listedUrls(parsed.cover_url)]) {
      if (!urls.includes(url)) urls.push(url);
    }
    return {
      kind: "photos",
      caption,
      author,
      itemId,
      uid,
      coverUrl: coverUrl || urls[0] || "",
      urls,
    };
  }
  if (awe === 0 || awe === 700 || awe === 703 || itemId) return null;
  const loose = [];
  collectHttpUrls(parsed, loose, 0);
  if (!loose.length) return null;
  let looseCaption = String(parsed.text || "").trim();
  if (isPlaceholderWord(looseCaption)) looseCaption = "";
  return {
    kind: "photo",
    caption: looseCaption,
    author,
    itemId: "",
    uid,
    coverUrl: loose[0],
    urls: loose.slice(0, 8),
  };
}

/**
 * Pictures attached on the message itself, not a shared post.
 * Field 24 is the private image blob. URLs are http strings nested under it.
 * @param {Buffer|Uint8Array|undefined} blob
 */
export function photoFromPrivateImage(blob) {
  if (!blob || !blob.length) return null;
  /** @type {string[]} */
  const urls = [];
  collectProtoUrls(blob, urls, 0);
  if (!urls.length) return null;
  return {
    kind: "photo",
    caption: "",
    author: "",
    itemId: "",
    uid: "",
    coverUrl: urls[0],
    urls: urls.slice(0, 8),
  };
}

function collectProtoUrls(buf, into, depth) {
  if (!buf || depth > 8 || into.length >= 8) return;
  let fields;
  try {
    fields = decodeProtobuf(buf);
  } catch {
    return;
  }
  for (const list of fields.values()) {
    for (const part of list) {
      if (part.wire !== 2 || !Buffer.isBuffer(part.value)) continue;
      const text = part.value.toString("utf8");
      if (isPlaceholderWord(text)) continue;
      const url = safeHttpUrl(text);
      if (url) {
        if (!into.includes(url)) into.push(url);
        continue;
      }
      collectProtoUrls(part.value, into, depth + 1);
    }
  }
}

export function textFromContent(bytes) {
  const parsed = parseContentJson(bytes);
  if (!parsed) return "";
  const awe = Number(parsed.aweType);
  if (awe !== 0 && awe !== 700 && awe !== 703) return "";
  return String(parsed.text ?? "");
}

export function mediaFromContent(bytes) {
  return mediaFromParsed(parseContentJson(bytes));
}

function parseTags(fields) {
  /** @type {Map<string, string>} */
  const tags = new Map();
  for (const raw of fieldBytesList(fields, 9)) {
    const tag = decodeProtobuf(raw);
    const key = fieldScalar(tag, 1);
    if (!key) continue;
    const value = fieldBytesList(tag, 2)[0];
    tags.set(key, value ? value.toString("utf8") : "");
  }
  return tags;
}

function hiddenByTags(tags) {
  if (tags.get("s:is_recalled") === "1") return true;
  const invisible = tags.get("s:invisible");
  return invisible != null && invisible !== "";
}

function parseInboxEntry(buf) {
  const fields = decodeProtobuf(buf);
  return {
    conversationId: fieldScalar(fields, 1),
    type: Number(fieldScalar(fields, 2) || 0),
    lastMessageId: fieldScalar(fields, 3),
    lastTsUs: fieldBig(fields, 4),
    sourceId: fieldScalar(fields, 5),
    senderUid: fieldScalar(fields, 7),
  };
}

function parseInboxDetail(buf) {
  const fields = decodeProtobuf(buf);
  const membersWrap = fieldBytesList(fields, 6)[0];
  /** @type {string[]} */
  const members = [];
  if (membersWrap) {
    for (const raw of fieldBytesList(decodeProtobuf(membersWrap), 1)) {
      const uid = fieldScalar(decodeProtobuf(raw), 1);
      if (uid) members.push(uid);
    }
  }
  const core = fieldBytesList(fields, 50)[0];
  const title = core ? fieldScalar(decodeProtobuf(core), 5) : "";
  return {
    id: fieldScalar(fields, 1),
    sourceId: fieldScalar(fields, 2),
    type: Number(fieldScalar(fields, 3) || 0),
    members,
    title,
  };
}

/**
 * @param {Buffer|Uint8Array} buf
 */
export function parseInboxResponse(buf) {
  const payload = fieldBytesList(decodeProtobuf(buf), 6)[0];
  if (!payload) return { entries: [], details: [] };
  const list = fieldBytesList(decodeProtobuf(payload), 203)[0];
  if (!list) return { entries: [], details: [] };
  const body = decodeProtobuf(list);
  return {
    entries: fieldBytesList(body, 1).map(parseInboxEntry),
    details: fieldBytesList(body, 2).map(parseInboxDetail),
  };
}

function parseThreadMessage(buf) {
  const fields = decodeProtobuf(buf);
  const tags = parseTags(fields);
  if (hiddenByTags(tags)) return null;
  const content = fieldBytesList(fields, 8)[0];
  const text = content ? textFromContent(content) : "";
  let media = mediaFromContent(content) || photoFromPrivateImage(fieldBytesList(fields, 24)[0]);
  const caption = text.trim();
  if (media && !String(media.caption || "").trim() && caption && !isPlaceholderWord(caption)) {
    media = { ...media, caption };
  }
  return {
    id: fieldScalar(fields, 3),
    conversationId: fieldScalar(fields, 1),
    senderId: fieldScalar(fields, 7),
    atUs: fieldBig(fields, 4),
    text,
    media,
  };
}

/**
 * @param {Buffer|Uint8Array} buf
 */
export function parseThreadResponse(buf) {
  const payload = fieldBytesList(decodeProtobuf(buf), 6)[0];
  if (!payload) return [];
  const list = fieldBytesList(decodeProtobuf(payload), 301)[0];
  if (!list) return [];
  return fieldBytesList(decodeProtobuf(list), 1)
    .map(parseThreadMessage)
    .filter((row) => row != null);
}

/**
 * Server message id from field 6 or field 8, then field 100, then field 1.
 * @param {Buffer|Uint8Array} buf
 */
export function parseSendResponse(buf) {
  const top = decodeProtobuf(buf);
  for (const slot of [6, 8]) {
    const mid = fieldBytesList(top, slot)[0];
    if (!mid) continue;
    const body = fieldBytesList(decodeProtobuf(mid), 100)[0];
    if (!body) continue;
    const id = fieldScalar(decodeProtobuf(body), 1);
    if (id) return id;
  }
  return "";
}

export function protobufHeaders(session, extra = {}) {
  return {
    Accept: "application/x-protobuf",
    "Content-Type": "application/x-protobuf",
    Origin: "https://www.tiktok.com",
    Referer: "https://www.tiktok.com/",
    Cookie: session?.cookie || "",
    "User-Agent": USER_AGENT,
    ...extra,
  };
}

function imQuery(session, extra) {
  const query = new URLSearchParams();
  query.set("aid", "1988");
  query.set("version_code", "1.0.0");
  query.set("app_name", "tiktok_web");
  query.set("device_platform", "web_pc");
  query.set("msToken", session?.msToken || "");
  for (const [key, value] of extra || []) query.set(key, value);
  return query;
}

/**
 * @param {Buffer|Uint8Array|string} seed
 */
export function makeXBogus(seed) {
  return createHash("sha256").update(seed).digest("base64url").slice(0, 22);
}

async function readBody(res) {
  if (res && typeof res.arrayBuffer === "function") {
    return Buffer.from(await res.arrayBuffer());
  }
  if (res && typeof res.text === "function") return Buffer.from(await res.text());
  throw new Error("TikTok response has no body");
}

/**
 * POST protobuf to the IM host. Refuses mark_read, typing, and /messages.
 * @param {{ base: string, cookie?: string, msToken?: string }} session
 * @param {string} path
 * @param {Buffer} body
 * @param {{ fetch?: typeof fetch, headers?: Record<string, string>, query?: [string, string][] }} [opts]
 */
export async function tiktokPost(session, path, body, opts = {}) {
  assertSafeTikTokPath(path);
  const url = new URL(path, `${String(session.base || "").replace(/\/+$/, "")}/`);
  assertSafeTikTokPath(url.toString());
  const query = imQuery(session, opts.query || []);
  query.set("X-Bogus", makeXBogus(Buffer.concat([Buffer.from(url.pathname), Buffer.from(body)])));
  url.search = query.toString();
  assertSafeTikTokPath(url.toString());
  const fetchImpl = opts.fetch || globalThis.fetch;
  const attempts = RETRYABLE_READS.has(url.pathname) ? 3 : 1;
  return withTransientRetry(async () => {
    const res = await fetchImpl(url.toString(), {
      method: "POST",
      headers: protobufHeaders(session, opts.headers),
      body,
    });
    const bytes = await readBody(res);
    const status = Number(res?.status ?? 0);
    const ok = typeof res?.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    if (!ok) throw new Error(`TikTok request failed (${status})`);
    return bytes;
  }, attempts);
}

/**
 * @param {{ cookie?: string }} session
 * @param {string} urlString
 * @param {{ fetch?: typeof fetch }} [opts]
 */
export async function tiktokGetJson(session, urlString, opts = {}) {
  assertSafeTikTokPath(urlString);
  const fetchImpl = opts.fetch || globalThis.fetch;
  return withTransientRetry(async () => {
    const res = await fetchImpl(urlString, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Origin: "https://www.tiktok.com",
        Referer: "https://www.tiktok.com/",
        Cookie: session?.cookie || "",
        "User-Agent": USER_AGENT,
      },
    });
    const status = Number(res?.status ?? 0);
    const ok = typeof res?.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    if (!ok) throw new Error(`TikTok request failed (${status})`);
    if (typeof res.json === "function") return res.json();
    return JSON.parse((await readBody(res)).toString("utf8"));
  }, 3);
}
