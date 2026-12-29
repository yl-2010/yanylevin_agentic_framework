/**
 * Public site chat: a visitor's question, answered by the local model in LM Studio on
 * this Mac from the sections of yan.md that match it.
 *
 * Visitors are strangers. Their text goes to a plain completion with no tools,
 * files or shell, and never to an agent, not even when the local model is down.
 * site-chat.test.js fails if this module can load an agent runtime.
 */

import { appendChatTurn } from "./chat-log.js";
import { finalizeChatTheme } from "./chat-theme.js";
import { extractClientSignals } from "./client-signals.js";
import { chatCompletions, getLmStudioConfig } from "./lmstudio.js";
import { buildYanSystemPrompt } from "./yan-kb.js";

export const SITE_CHAT_OFFLINE =
  "The local AI on Yan’s Mac Studio is offline right now. Please try again later.";

/** Just under the 120 seconds that api/chat.js waits. */
const TIMEOUT_MS = 110_000;

/**
 * The visitor's side of the conversation. Client system messages are dropped,
 * so a visitor cannot replace the persona or the facts.
 * @param {unknown} messages
 * @returns {Array<{ role: string, content: string }>}
 */
function visitorConversation(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter(
      (m) =>
        (m?.role === "user" || m?.role === "assistant") &&
        typeof m.content === "string"
    )
    .slice(-40)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 16000) }));
}

/**
 * Express handler for POST /api/chat.
 * @param {{ log?: typeof appendChatTurn, timeoutMs?: number }} [deps] replaced in tests
 */
export function createSiteChatHandler({
  log = appendChatTurn,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  return async function siteChat(req, res) {
    const conversation = visitorConversation(req.body?.messages);
    const query = conversation.findLast((m) => m.role === "user")?.content;
    if (!query) {
      res.status(400).json({ ok: false, error: "messages required" });
      return;
    }
    try {
      const result = await chatCompletions({
        messages: [
          {
            role: "system",
            content: buildYanSystemPrompt(req.body.uiContext, { query }),
          },
          ...conversation,
        ],
        temperature: 0.4,
        maxTokens: 2048,
        signal: AbortSignal.timeout(timeoutMs),
      });

      // The theme changes only when the model writes [[set_theme:…]] (or compatible JSON).
      const applied = finalizeChatTheme(result.content);

      // Audit trail: every visitor prompt and reply goes to chat-log.md.
      log({
        messages: conversation,
        assistantContent: applied.content,
        model: result.model,
        ...extractClientSignals(req),
      }).catch((err) => console.error("[chat-log]", err));

      res.json({
        ok: true,
        content: applied.content,
        model: result.model,
        usage: result.usage,
        lmStudio: getLmStudioConfig(),
        ...(applied.themeUpdate ? { themeUpdate: applied.themeUpdate } : {}),
      });
    } catch (err) {
      console.error("[/api/chat]", err);
      res.status(503).json({ ok: false, error: SITE_CHAT_OFFLINE });
    }
  };
}
