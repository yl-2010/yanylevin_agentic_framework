/**
 * Send a TikTok text DM or group message.
 * Files stay off TikTok. Put them on yanylevin.com.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { recordChannelSend, sendMarks } from "./channel-send-log.js";
import { applyAgentSentFooter, textHasAgentSentFooter } from "./imessage-mention.js";
import { loadTikTokSession, requireTikTokSession } from "./tiktok-session.js";
import { buildSendRequest, parseSendResponse, tiktokPost } from "./tiktok-wire.js";

export const TIKTOK_NO_FILES =
  "TikTok cannot attach files. Put the file on yanylevin.com and send the link.";

function hasFiles(files) {
  if (files == null) return false;
  const list = Array.isArray(files) ? files : [files];
  return list.some((item) => item != null && String(item).trim() !== "");
}

/**
 * The send CLI is a child process. The turn reads this file to see that
 * the chat already got a message, so it does not ask for a second copy.
 * A later message with different text still sends.
 * @param {string} chatId
 * @param {{ recordChannelSend?: typeof recordChannelSend, channelLogPath?: string, ids?: unknown[], sourceId?: string }} [opts]
 */
async function recordTikTokSend(chatId, opts = {}) {
  const record = opts.recordChannelSend || recordChannelSend;
  const ids = Array.isArray(opts.ids) && opts.ids.length ? opts.ids : [chatId, opts.sourceId];
  await record({
    kind: "tiktok",
    ids,
    path: opts.channelLogPath,
    ...sendMarks(opts),
  }).catch((err) => console.error("[channel-send] tiktok", err));
}

/**
 * A send already landed in this thread after the turn started.
 * Record it so the worker does not ask for another copy.
 * Reading the thread does not mark the chat read.
 * @param {{ chatId?: string, sourceId?: string, ids?: unknown[], sinceMs?: number, path?: string }} opts
 * @param {{
 *   threadMessages?: (query: object) => Promise<object[]>,
 *   recordChannelSend?: typeof recordChannelSend,
 *   channelLogPath?: string,
 * }} [deps]
 */
export async function logTikTokIfAlreadyInThread(opts = {}, deps = {}) {
  const sinceMs = Number(opts.sinceMs);
  const chatId = String(opts.chatId || "").trim();
  const sourceId = String(opts.sourceId || "").trim();
  if (!chatId || !sourceId || !Number.isFinite(sinceMs) || sinceMs <= 0) return false;
  const read = deps.threadMessages || (await import("./tiktok-read.js")).threadMessages;
  let rows = [];
  try {
    rows = await read({ conversationId: chatId, sourceId, limit: 20 });
  } catch {
    return false;
  }
  const found = (Array.isArray(rows) ? rows : []).some((row) => {
    if (row?.fromMe !== true) return false;
    if (!textHasAgentSentFooter(row?.text)) return false;
    const at = Date.parse(row.at);
    return Number.isFinite(at) && at >= sinceMs;
  });
  if (!found) return false;
  await recordTikTokSend(chatId, {
    recordChannelSend: deps.recordChannelSend,
    channelLogPath: opts.path || deps.channelLogPath,
    ids: opts.ids,
    sourceId,
  });
  return true;
}

/**
 * @param {{
 *   chatId: string,
 *   sourceId: string,
 *   text: string,
 *   group?: boolean,
 *   files?: unknown,
 *   session?: object,
 *   fetch?: typeof fetch,
 *   channelLogPath?: string,
 *   ids?: unknown[],
 *   recordChannelSend?: typeof recordChannelSend,
 * }} opts
 */
export async function sendTikTok(opts = {}) {
  if (hasFiles(opts.files)) throw new Error(TIKTOK_NO_FILES);
  const session = requireTikTokSession(opts.session);
  const chatId = String(opts.chatId || "").trim();
  const sourceId = String(opts.sourceId || "").trim();
  const text = String(opts.text ?? "");
  if (!chatId) throw new Error("chatId is required");
  if (!sourceId) throw new Error("sourceId is required");
  if (!text.trim()) throw new Error("text is required");
  const built = buildSendRequest(session, {
    chatId,
    sourceId,
    text,
    group: opts.group === true,
  });
  const bytes = await tiktokPost(session, built.path, built.body, {
    fetch: opts.fetch,
    headers: built.headers,
    query: built.query,
  });
  const id = parseSendResponse(bytes);
  if (!id) throw new Error("TikTok send did not return a message id");
  await recordTikTokSend(chatId, { ...opts, sourceId });
  return { ok: true, id, chatId, clientMessageId: built.clientMessageId };
}

function parseCliArgs(argv) {
  const out = { chat: "", source: "", text: "", group: false, starting: false, reply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--chat" && next != null) {
      out.chat = next;
      i += 1;
    } else if (arg === "--source" && next != null) {
      out.source = next;
      i += 1;
    } else if (arg === "--text" && next != null) {
      out.text = next;
      i += 1;
    } else if (arg === "--group") {
      out.group = true;
    } else if (arg === "--starting") {
      out.starting = true;
    } else if (arg === "--reply") {
      // Answers the chat that called @agent, so the signature is added.
      out.reply = true;
    }
  }
  return out;
}

function runningAsCli() {
  const arg = process.argv[1];
  if (!arg) return false;
  const self = fileURLToPath(import.meta.url);
  if (arg === self) return true;
  try {
    return realpathSync(arg) === realpathSync(self);
  } catch {
    return false;
  }
}

if (runningAsCli()) {
  const parsed = parseCliArgs(process.argv.slice(2));
  const session = loadTikTokSession();
  if (!session.ok) {
    console.error(session.reason || "TikTok session is not configured");
    process.exit(1);
  }
  if (!parsed.chat || !parsed.source || !parsed.text) {
    console.error(
      "Usage: node server/tiktok-send.js --chat <id> --source <id> --text <text> [--group] [--reply] [--starting]"
    );
    process.exit(1);
  }
  sendTikTok({
    chatId: parsed.chat,
    sourceId: parsed.source,
    text: parsed.reply ? applyAgentSentFooter(parsed.text, { platform: "tiktok", chat: parsed.chat }) : parsed.text,
    group: parsed.group,
    starting: parsed.starting,
    session,
  }).then(
    (result) => {
      console.log(JSON.stringify(result));
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  );
}
