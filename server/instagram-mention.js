/**
 * Instagram DM and group @agent / @agentg.
 * fromMe and guests share the token and footer gates.
 * Who may start a session is the poller's job.
 */

import {
  guestCallerLines,
  messageMentionsAgent,
  POSTED_TEXT_LINE,
  textHasAgentSentFooter,
} from "./imessage-mention.js";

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
  };
}

function quoteArg(value) {
  return JSON.stringify(String(value ?? ""));
}

/**
 * Prompt for a reply that has to land in this Instagram chat.
 * A guest gets the same caller rules as on iMessage and Teams.
 * @param {object|null|undefined} origin
 * @param {{ guestCaller?: object|null }} [opts]
 */
export function formatInstagramOriginBlock(origin, opts = {}) {
  if (!origin || typeof origin !== "object") return "";
  const chatId = String(origin.chatId || "").trim();
  const threadId = String(origin.to || origin.key || "").trim();
  const group = String(origin.group || "") === "1";
  const room = group ? "that group" : "that DM";
  const command = [
    "node server/instagram-send.js",
    "--thread",
    quoteArg(threadId),
    "--text",
    quoteArg("<reply>"),
  ].join(" ");
  const guestLines = guestCallerLines(opts.guestCaller, "Instagram");
  return [
    ...guestLines,
    ...(guestLines.length ? [POSTED_TEXT_LINE] : []),
    `Your reply is one Instagram message in ${room}.`,
    `Chat id: ${chatId}`,
    `Thread id: ${threadId}`,
    `Send with ${command}`,
    "Footer is added by send.",
    "Plain text.",
    "Do not open instagram.com/direct.",
    "Do not mark the chat seen.",
    "Do not open a view-once photo.",
    "A Video, Photo post, or Photo line is media someone sent. The item id is in brackets. When the ask depends on that reel or picture, run node server/instagram-watch.js --item <id>. A Photo line with no item id is a picture sent in the chat. Watch that one with node server/instagram-watch.js --message <message id>. Read the image files it prints. A one-line preview is not a substitute for watching.",
    "View once stays a note.",
    "This chat stays very short. One or two short sentences. A list is a few short lines. The whole message fits on a phone screen without scrolling. A long explanation, an essay, or a study guide goes on a page. This chat gets the link and one line.",
    "A short question is one message. Send another only when it says something new.",
    "When someone says tell the person, and that person is already in this chat, say it in this same chat. If that person is not in this chat, reach them on another thread. If the ask names the place, use that place. This only picks the thread. Yan is a person in the chat too. \"Tell Yan\" in a chat Yan is already in means say it in that same chat. Do not text Yan on iMessage, or on any other app, unless the ask names that place. The same is true for anyone else who is already in the chat. Name iMessage only when the ask names iMessage.",
    "When someone says slime a person out for something, keep that in the chat it was said in, unless they name another place. Sliming out is a joke. If that person is in the thread, they see the slime-out in that same thread. If they are not in the thread, the slime-out is an inside joke for the people in the thread. Do not message that person in another chat to say they were slimed out. Text a person outside this chat only when you were directly told to tell that person. A funny line between the people in the chat stays in this chat. A mention, a complaint, or a joke about someone stays in this chat. A direct tell still follows the same-chat rule.",
    "On a long job, one short line in that chat before the work, then the answer. Send that line with send_chat_message, to \"origin\" or \"both\", or with the send command and --starting, because it is not the answer yet. Another update goes here only for a key change. The answer itself stays that short.",
    "The answer goes out with the send command, not as an update.",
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
