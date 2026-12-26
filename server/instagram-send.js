/**
 * Send an Instagram text DM.
 * Files stay off Instagram. Put them on yanylevin.com.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { recordChannelSend, sendMarks } from "./channel-send-log.js";
import { applyAgentSentFooter, textHasAgentSentFooter } from "./imessage-mention.js";
import { instagramJson } from "./instagram-read.js";
import { loadInstagramSession, requireInstagramSession } from "./instagram-session.js";

export const INSTAGRAM_NO_FILES =
  "Instagram cannot attach files. Put the file on yanylevin.com and send the link.";

function present(files) {
  if (files == null) return false;
  const list = Array.isArray(files) ? files : [files];
  return list.some((item) => item != null && String(item).trim() !== "");
}

function sentId(json) {
  const payload = json?.payload;
  return String(payload?.item_id ?? json?.item_id ?? payload?.payload?.item_id ?? "").trim();
}

/**
 * The send CLI is a child process. The turn reads this file to see that
 * the chat already got a message, so it does not ask for a second copy.
 * @param {string} threadId
 * @param {{ recordChannelSend?: typeof recordChannelSend, channelLogPath?: string, ids?: unknown[] }} [opts]
 */
async function recordInstagramSend(threadId, opts = {}) {
  const record = opts.recordChannelSend || recordChannelSend;
  const ids = Array.isArray(opts.ids) && opts.ids.length ? opts.ids : [threadId];
  await record({
    kind: "instagram",
    ids,
    path: opts.channelLogPath,
    ...sendMarks(opts),
  }).catch((err) => console.error("[channel-send] instagram", err));
}

/**
 * A send already landed in this thread after the turn started.
 * Record it so the worker does not ask for another copy.
 * @param {{ threadId?: string, ids?: unknown[], sinceMs?: number, path?: string }} opts
 * @param {{
 *   threadMessages?: (query: object) => Promise<object[]>,
 *   recordChannelSend?: typeof recordChannelSend,
 *   channelLogPath?: string,
 * }} [deps]
 */
export async function logInstagramIfAlreadyInThread(opts = {}, deps = {}) {
  const sinceMs = Number(opts.sinceMs);
  const threadId = String(opts.threadId || "").trim();
  if (!threadId || !Number.isFinite(sinceMs) || sinceMs <= 0) return false;
  const read =
    deps.threadMessages || (await import("./instagram-read.js")).threadMessages;
  let rows = [];
  try {
    rows = await read({ threadId, limit: 20 });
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
  await recordInstagramSend(threadId, {
    recordChannelSend: deps.recordChannelSend,
    channelLogPath: opts.path || deps.channelLogPath,
    ids: opts.ids,
  });
  return true;
}

/**
 * @param {{
 *   threadId: string,
 *   text: string,
 *   files?: unknown,
 *   file?: unknown,
 *   session?: object,
 *   fetch?: typeof fetch,
 * }} [opts]
 */
export async function sendInstagram(opts = {}) {
  if (present(opts.files) || present(opts.file)) throw new Error(INSTAGRAM_NO_FILES);
  const session = requireInstagramSession(opts.session);
  const threadId = String(opts.threadId || "").trim();
  const text = String(opts.text ?? "");
  if (!threadId) throw new Error("threadId is required");
  if (!text.trim()) throw new Error("text is required");
  if (!opts.fetch || opts.web) {
    const { sendInstagramWeb } = await import("./instagram-web.js");
    const sent = await sendInstagramWeb({ ...opts, threadId, text, session });
    await recordInstagramSend(threadId, opts);
    return sent;
  }
  const clientContext = randomUUID();
  const body = new URLSearchParams({
    action: "send_item",
    client_context: clientContext,
    mutation_token: clientContext,
    _csrftoken: session.csrfToken,
    text,
    thread_ids: JSON.stringify([threadId]),
  });
  const json = await instagramJson(session, "/api/v1/direct_v2/threads/broadcast/text/", {
    method: "POST",
    fetch: opts.fetch,
    body: body.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const id = sentId(json);
  if (!id) throw new Error("Instagram send did not return a message id");
  await recordInstagramSend(threadId, opts);
  return { ok: true, id, threadId };
}

function parseCliArgs(argv) {
  const out = { thread: "", text: "", starting: false, reply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--thread" && next != null) {
      out.thread = next;
      i += 1;
    } else if (arg === "--text" && next != null) {
      out.text = next;
      i += 1;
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
  const session = loadInstagramSession();
  if (!session.ok) {
    console.error(session.reason || "Instagram session is not configured");
    process.exit(1);
  }
  if (!parsed.thread || !parsed.text) {
    console.error("Usage: node server/instagram-send.js --thread <id> --text <text> [--reply] [--starting]");
    process.exit(1);
  }
  sendInstagram({
    threadId: parsed.thread,
    text: parsed.reply ? applyAgentSentFooter(parsed.text, { platform: "instagram", chat: parsed.thread }) : parsed.text,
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
