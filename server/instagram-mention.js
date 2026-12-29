/**
 * Instagram DM and group @agent / @agentg.
 * fromMe and guests share the token and footer gates.
 * Who may start a session is the poller's job.
 */

import {
  guestCallerLines,
  messageMentionsAgent,
  replyReaderLine,
  textHasAgentSentFooter,
} from "./imessage-mention.js";
import { appTurnLine, mentionReplyLines, REPLY_SIGNATURE_LINE, startingNote } from "./prompt-rules.js";
import { PHONE_REPLY_LINE } from "./tiktok-mention.js";

const THREAD_PREVIEW_MAX = 40;

function clip(raw, max = 200) {
  if (raw == null) return "";
  return String(raw).trim().slice(0, max);
}

/**
 * @param {object|null|undefined} message
 */
export function shouldTriggerInstagramAgent(message) {
  if (!message || typeof message !== "object") return false;
  const text = String(message.text || "").trim();
  if (!text) return false;
  if (textHasAgentSentFooter(text)) return false;
  return messageMentionsAgent(text);
}

/**
 * Seen-set id. Empty when the row has no id, so the poller will not start it.
 * @param {object|null|undefined} message
 */
export function instagramMessageKey(message) {
  const id = message?.id;
  if (id == null) return "";
  const trimmed = String(id).trim();
  if (!trimmed) return "";
  return `id:${trimmed}`;
}

/**
 * @param {object|null|undefined} message
 */
function groupFlag(message) {
  const group = message?.group;
  if (group === true || group === 1 || group === "1") return "1";
  return "0";
}

/**
 * Prompt origin for one Instagram chat.
 * `to` and `key` are the thread id (`--thread`).
 * Null when there is no thread id and no chat id.
 * @param {object|null|undefined} message
 */
export function normalizeInstagramOrigin(message) {
  if (!message || typeof message !== "object") return null;
  const threadId = clip(message.threadId, 200);
  const chatId = clip(message.chatId, 200);
  if (!threadId && !chatId) return null;
  const to = threadId || chatId;
  return {
    to,
    chat: clip(message.chat, 200),
    chatId: chatId || to,
    handle: clip(message.handle, 120),
    key: to,
    text: String(message.text || "").trim().slice(0, 10_000),
    group: groupFlag(message),
    ...(typeof message.groupName === "string" ? { groupName: clip(message.groupName, 80) } : {}),
  };
}

function quoteArg(value) {
  return JSON.stringify(String(value ?? ""));
}

/**
 * The Instagram chat this thread was started from, and how to answer there.
 * A guest gets the same caller rules as on iMessage and Teams.
 * @param {object|null|undefined} origin
 * @param {{ deliverFinal?: boolean, guestCaller?: object|null }} [opts]
 */
export function formatInstagramOriginBlock(origin, opts = {}) {
  if (!origin || typeof origin !== "object") return "";
  const threadId = String(origin.to || origin.key || "").trim();
  const group = String(origin.group || "") === "1";
  const command = [
    "node server/instagram-send.js",
    "--thread",
    quoteArg(threadId),
    "--text",
    quoteArg("<reply>"),
    ...(opts.deliverFinal === false ? [] : ["--reply"]),
  ].join(" ");
  const guestLines = guestCallerLines(opts.guestCaller, "Instagram");
  const preview = String(origin.threadPreview || "").trim();
  return [
    ...(guestLines.length ? guestLines : ["Called from Instagram by Yan's own @agent."]),
    `- ${group ? "Instagram group" : "Instagram DM"}: ${String(origin.chat || origin.handle || "").trim() || "?"}`,
    `- Send there with: ${command} ${startingNote(opts.deliverFinal !== false)}`,
    preview
      ? `Recent messages, oldest first. The last line is the newest. A line with Sent by Yan's Personal Agent is yours, not Yan's.\n${preview}`
      : "The recent messages could not be loaded. If you need them to answer, say so.",
    "A Video, Photo post, or Photo line is media someone sent. When the ask depends on it, look at it, because the one-line preview is not enough: node server/instagram-watch.js --item <id from the brackets>, or --message <message id> when there is no item id. Read the image files it prints. A View once line stays a note. Do not open a view-once photo.",
    "Do not open instagram.com/direct, and do not mark the chat seen.",
    ...(opts.deliverFinal === false
      ? [appTurnLine("instagram")]
      : [
          "",
          ...mentionReplyLines({
            where: "Instagram",
            reader: replyReaderLine(opts.guestCaller, "Instagram", group ? "that group" : "that DM"),
            length: PHONE_REPLY_LINE,
            format: `Plain words, no markdown. ${opts.serverSends === true ? "Do not write the signature. The server adds it." : REPLY_SIGNATURE_LINE}`,
            serverSends: opts.serverSends === true,
          }),
        ]),
  ].join("\n");
}

function oneLine(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return max == null ? text : text.slice(0, max);
}

function mediaKind(media) {
  return String(media?.kind || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

function isViewOnce(media) {
  const kind = mediaKind(media);
  return kind === "view-once" || kind === "viewonce";
}

/**
 * One or two lines for a video, a photo post, or a picture in the chat.
 * View once is one line and stays a note. No item id on that line.
 * The item id is how a later watch command finds a post.
 * Message text is the caption when the media object has none.
 * The word placeholder is not a caption.
 * A shared video or photo post with no caption says No title.
 * @param {object|null|undefined} media
 * @param {unknown} [fallbackText]
 * @returns {string[]}
 */
export function mediaPreviewLines(media, fallbackText = "") {
  if (!media || !media.kind) return [];
  if (isViewOnce(media)) {
    const author = oneLine(media.author);
    return [author ? `View once from ${author}` : "View once"];
  }
  const kind = mediaKind(media);
  const label =
    kind === "photos" || kind === "carousel" ? "Photo post" : kind === "photo" ? "Photo" : "Video";
  const author = oneLine(media.author);
  let caption = oneLine(media.caption, 180);
  if (!caption) {
    const extra = oneLine(fallbackText, 180);
    if (extra.toLowerCase() !== "placeholder") caption = extra;
  }
  const item = String(media.itemId || "").trim();
  const head = author ? `${label} from ${author}` : label;
  const tag = item ? ` [item ${item}]` : "";
  if (!caption && (kind === "video" || kind === "photos" || kind === "carousel")) {
    return [`${head}${tag}`, "No title"];
  }
  if (!caption) return [`${head}${tag}`];
  return [`${head}${tag}`, caption];
}

/**
 * Oldest first. fromMe speaks as Yan. Everyone else speaks as their handle.
 * A video, photo post, photo, or view once stays even when the text is empty.
 * Keeps the newest 40 lines.
 * @param {object[]|null|undefined} rows
 */
export function formatInstagramThreadPreview(rows) {
  const list = Array.isArray(rows) ? rows : [];
  /** @type {string[]} */
  const lines = [];
  for (const row of list) {
    const speaker =
      row?.fromMe === true ? "Yan" : String(row?.handle || "").trim() || "unknown";
    const media = mediaPreviewLines(row?.media, row?.text);
    if (media.length) {
      for (const line of media.slice(0, 2)) lines.push(`${speaker}: ${line}`);
      continue;
    }
    const text = oneLine(row?.text);
    if (!text) continue;
    lines.push(`${speaker}: ${text}`);
  }
  const kept = lines.length > THREAD_PREVIEW_MAX ? lines.slice(-THREAD_PREVIEW_MAX) : lines;
  return kept.join("\n");
}
