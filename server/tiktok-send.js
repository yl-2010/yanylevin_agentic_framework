/**
 * Send a TikTok text DM or group message.
 * Files stay off TikTok. Put them on yanylevin.com.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
 * @param {{
 *   chatId: string,
 *   sourceId: string,
 *   text: string,
 *   group?: boolean,
 *   files?: unknown,
 *   session?: object,
 *   fetch?: typeof fetch,
 * }} opts
 */
export async function sendTikTok(opts = {}) {
  if (hasFiles(opts.files)) throw new Error(TIKTOK_NO_FILES);
  const session = requireTikTokSession(opts.session);
  const chatId = String(opts.chatId || "").trim();
  const sourceId = String(opts.sourceId || "").trim();
  const textIn = String(opts.text ?? "");
  if (!chatId) throw new Error("chatId is required");
  if (!sourceId) throw new Error("sourceId is required");
  if (!textIn.trim()) throw new Error("text is required");
  const text = textHasAgentSentFooter(textIn)
    ? textIn
    : applyAgentSentFooter(textIn, { platform: "tiktok", chat: chatId });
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
  return { ok: true, id, chatId, clientMessageId: built.clientMessageId };
}

function parseCliArgs(argv) {
  const out = { chat: "", source: "", text: "", group: false };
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
      "Usage: node server/tiktok-send.js --chat <id> --source <id> --text <text> [--group]"
    );
    process.exit(1);
  }
  sendTikTok({
    chatId: parsed.chat,
    sourceId: parsed.source,
    text: parsed.text,
    group: parsed.group,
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
