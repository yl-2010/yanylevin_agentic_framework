/**
 * Send an Instagram text DM.
 * Files stay off Instagram. Put them on yanylevin.com.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
  const textIn = String(opts.text ?? "");
  if (!threadId) throw new Error("threadId is required");
  if (!textIn.trim()) throw new Error("text is required");
  const text = textHasAgentSentFooter(textIn)
    ? textIn
    : applyAgentSentFooter(textIn, { platform: "instagram", chat: threadId });
  if (!text.trim()) throw new Error("text is required");
  if (!opts.fetch || opts.web) {
    const { sendInstagramWeb } = await import("./instagram-web.js");
    return sendInstagramWeb({ ...opts, threadId, text, session });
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
  return { ok: true, id, threadId };
}

function parseCliArgs(argv) {
  const out = { thread: "", text: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--thread" && next != null) {
      out.thread = next;
      i += 1;
    } else if (arg === "--text" && next != null) {
      out.text = next;
      i += 1;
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
    console.error("Usage: node server/instagram-send.js --thread <id> --text <text>");
    process.exit(1);
  }
  sendInstagram({
    threadId: parsed.thread,
    text: parsed.text,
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
