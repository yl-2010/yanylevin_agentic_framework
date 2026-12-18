/**
 * TikTok DM and group @agent / @agentg.
 * fromMe and guests share the token and footer gates.
 * Who may start a session is the poller's job.
 */

import {
  AGENT_GROK_MENTION_RE,
  AGENT_MENTION_RE,
  messageForcesGrok,
  messageMentionsAgent,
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
  if (messageForcesGrok(text) || AGENT_GROK_MENTION_RE.test(text)) return true;
  return messageMentionsAgent(text) && AGENT_MENTION_RE.test(text);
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
 * Worker prompt for a reply that has to land in this TikTok chat.
 * @param {object|null|undefined} origin
 */
export function formatTikTokOriginBlock(origin) {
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
  return [
    `Your reply is one TikTok message in ${room}.`,
    `Chat id: ${chatId}`,
    `Source id: ${sourceId}`,
    `Send with ${command}`,
    "The send command adds the footer.",
    "Plain words, no markdown.",
    "Do not open tiktok.com/messages.",
    "Do not mark the chat read.",
    "On a long job, one short line in that chat before the work, then the final reply the same way.",
    "send_chat_message does not reach TikTok.",
  ].join("\n");
}

/**
 * Oldest first. `fromMe` speaks as Yan. Everyone else speaks as their handle.
 * Keeps the newest 40 non-empty lines.
 * @param {object[]|null|undefined} rows
 */
export function formatTikTokThreadPreview(rows) {
  const list = Array.isArray(rows) ? rows : [];
  /** @type {string[]} */
  const lines = [];
  for (const row of list) {
    const text = String(row?.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const speaker =
      row?.fromMe === true ? "Yan" : String(row?.handle || "").trim() || "unknown";
    lines.push(`${speaker}: ${text}`);
  }
  const kept = lines.length > THREAD_PREVIEW_MAX ? lines.slice(-THREAD_PREVIEW_MAX) : lines;
  return kept.join("\n");
}
