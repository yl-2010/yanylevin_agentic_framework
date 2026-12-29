/**
 * TikTok DM and group @agent / @agentg.
 * fromMe and guests share the token and footer gates.
 * Who may start a session is the poller's job.
 */

import {
  AGENT_GROK_MENTION_RE,
  AGENT_MENTION_RE,
  guestCallerLines,
  messageMentionsAgent,
  replyReaderLine,
  textHasAgentSentFooter,
} from "./imessage-mention.js";
import { appTurnLine, mentionReplyLines, REPLY_SIGNATURE_LINE, startingNote } from "./prompt-rules.js";

/** TikTok and Instagram are read on a phone. */
export const PHONE_REPLY_LINE =
  "This chat stays very short: one or two short sentences, or a list of a few short lines. The whole message fits on a phone screen without scrolling. Anything longer goes on a page, and this chat gets the link and one line. A short question is one message. Send another only when it says something new.";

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
 * The TikTok chat this thread was started from, and how to answer there.
 * A guest gets the same caller rules as on iMessage and Teams.
 * @param {object|null|undefined} origin
 * @param {{ deliverFinal?: boolean, guestCaller?: object|null }} [opts]
 */
export function formatTikTokOriginBlock(origin, opts = {}) {
  if (!origin || typeof origin !== "object") return "";
  const chatId = String(origin.chatId || origin.to || "").trim();
  const sourceId = String(origin.key || "").trim();
  const group = String(origin.group || "") === "1";
  const command = [
    "node server/tiktok-send.js",
    "--chat",
    quoteArg(chatId),
    "--source",
    quoteArg(sourceId),
    "--text",
    quoteArg("<reply>"),
    group ? "--group" : "",
    opts.deliverFinal === false ? "" : "--reply",
  ]
    .filter(Boolean)
    .join(" ");
  const guestLines = guestCallerLines(opts.guestCaller, "TikTok");
  const preview = String(origin.threadPreview || "").trim();
  const place = group ? "TikTok group" : "TikTok DM";
  return [
    ...(guestLines.length ? guestLines : ["Called from TikTok by Yan's own @agent."]),
    `- ${place}: ${String(origin.chat || origin.handle || "").trim() || "?"}`,
    `- Send there with: ${command} ${startingNote(opts.deliverFinal !== false)}`,
    preview
      ? `Recent messages, oldest first. The last line is the newest. A line with Sent by Yan's Personal Agent is yours, not Yan's.\n${preview}`
      : "The recent messages could not be loaded. If you need them to answer, say so.",
    "A Video, Photo post, or Photo line is media someone sent. When the ask is about it, look at it: node server/tiktok-watch.js --item <id from the brackets>, or --message <message id> when there is no item id. Read the image files it prints.",
    "Do not open tiktok.com/messages, and do not mark the chat read.",
    ...(opts.deliverFinal === false
      ? [appTurnLine("tiktok")]
      : [
          "",
          ...mentionReplyLines({
            where: "TikTok",
            reader: replyReaderLine(opts.guestCaller, "TikTok", group ? "that group" : "that DM"),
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
