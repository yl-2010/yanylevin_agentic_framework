/**
 * TikTok DM and group @agent / @agentg.
 * fromMe and guests share the token and footer gates.
 * Who may start a session is the poller's job.
 */

import {
  AGENT_GROK_MENTION_RE,
  AGENT_MENTION_RE,
  guestCallerLines,
  messageForcesGrok,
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
export function shouldTriggerTikTokAgent(message) {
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
export function tiktokMessageKey(message) {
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
 * Prompt origin for one TikTok chat.
 * `to` is the chat id. `key` is the send source id (`--source`), not the seen-set id.
 * Null when there is nowhere to send.
 * @param {object|null|undefined} message
 */
export function normalizeTikTokOrigin(message) {
  if (!message || typeof message !== "object") return null;
  const chatId = clip(message.chatId, 200);
  const givenTo = clip(message.to, 200);
  const id = chatId || givenTo;
  if (!id) return null;
  return {
    to: id,
    chat: clip(message.chat, 200),
    chatId: id,
    handle: clip(message.handle, 120),
    key: clip(message.sourceId, 200),
    text: String(message.text || "").trim().slice(0, 10_000),
    group: groupFlag(message),
  };
}

function quoteArg(value) {
  return JSON.stringify(String(value ?? ""));
}

/**
 * Prompt for a reply that has to land in this TikTok chat.
 * A guest gets the same caller rules as on iMessage and Teams.
 * @param {object|null|undefined} origin
 * @param {{ guestCaller?: object|null }} [opts]
 */
export function formatTikTokOriginBlock(origin, opts = {}) {
  if (!origin || typeof origin !== "object") return "";
  const chatId = String(origin.chatId || origin.to || "").trim();
  const sourceId = String(origin.key || "").trim();
  const group = String(origin.group || "") === "1";
  const room = group ? "that group" : "that DM";
  const command = [
    "node server/tiktok-send.js",
    "--chat",
    quoteArg(chatId),
    "--source",
    quoteArg(sourceId),
    "--text",
    quoteArg("<reply>"),
    group ? "--group" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const guestLines = guestCallerLines(opts.guestCaller, "TikTok");
  return [
    ...guestLines,
    ...(guestLines.length ? [POSTED_TEXT_LINE] : []),
    `Your reply is one TikTok message in ${room}.`,
    `Chat id: ${chatId}`,
    `Source id: ${sourceId}`,
    `Send with ${command}`,
    "The send command adds the footer.",
    "Plain words, no markdown.",
    "This chat stays very short. One or two short sentences. A list is a few short lines. The whole message fits on a phone screen without scrolling. A long explanation, an essay, or a study guide goes on a page. This chat gets the link and one line.",
    "A short question is one message. Send another only when it says something new.",
    "When someone says tell the person, and that person is already in this chat, say it in this same chat. If that person is not in this chat, reach them on another thread. If the ask names the place, use that place. This only picks the thread. Yan is a person in the chat too. \"Tell Yan\" in a chat Yan is already in means say it in that same chat. Do not text Yan on iMessage, or on any other app, unless the ask names that place. The same is true for anyone else who is already in the chat. Name iMessage only when the ask names iMessage.",
    "When someone says slime a person out for something, keep that in the chat it was said in, unless they name another place. Sliming out is a joke. If that person is in the thread, they see the slime-out in that same thread. If they are not in the thread, the slime-out is an inside joke for the people in the thread. Do not message that person in another chat to say they were slimed out. Text a person outside this chat only when you were directly told to tell that person. A funny line between the people in the chat stays in this chat. A mention, a complaint, or a joke about someone stays in this chat. A direct tell still follows the same-chat rule.",
    "Do not open tiktok.com/messages.",
    "Do not mark the chat read.",
    "On a long job, one short line in that chat before the work, then the answer. Send that line with send_chat_message, to \"origin\" or \"both\", or with the send command and --starting, because it is not the answer yet. Another update goes here only for a key change. The answer itself stays that short.",
    "A Video, Photo post, or Photo line is media someone sent. The item id is in brackets. To see the frames or the pictures, run node server/tiktok-watch.js --item <id>. A Photo line with no item id is a picture sent in the chat. Watch that one with node server/tiktok-watch.js --message <message id>. Read the image files it prints.",
    "The answer goes out with the send command, not as an update.",
  ].join("\n");
}

function oneLine(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return max == null ? text : text.slice(0, max);
}

/**
 * One or two lines for a video, a photo slideshow, or a picture in the chat.
 * The item id is how a later watch command finds the post.
 * Message text is the caption when the media object has none.
 * The word placeholder is not a caption.
 * @param {object|null|undefined} media
 * @param {unknown} [fallbackText]
 * @returns {string[]}
 */
export function mediaPreviewLines(media, fallbackText = "") {
  if (!media || !media.kind) return [];
  const label =
    media.kind === "photos" ? "Photo post" : media.kind === "photo" ? "Photo" : "Video";
  const author = oneLine(media.author);
  let caption = oneLine(media.caption, 180);
  if (!caption) {
    const extra = oneLine(fallbackText, 180);
    if (extra.toLowerCase() !== "placeholder") caption = extra;
  }
  const item = String(media.itemId || "").trim();
  const head = author ? `${label} from ${author}` : label;
  const tag = item ? ` [item ${item}]` : "";
  if (!caption) return [`${head}${tag}`];
  return [`${head}${tag}`, caption];
}

/**
 * Oldest first. fromMe speaks as Yan. Everyone else speaks as their handle.
 * A video, photo post, or photo stays even when the text is empty.
 * Keeps the newest 40 lines.
 * @param {object[]|null|undefined} rows
 */
export function formatTikTokThreadPreview(rows) {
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
