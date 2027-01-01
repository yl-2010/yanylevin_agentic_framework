/**
 * API side of the leaner chat sync (docs/AGENT_SYNC.md): what counts as asking
 * for the new formats, and when the open chat lists are looked at again.
 */

import { createChatListSync } from "./chat-list-sync.js";
import { hasHomeSyncListener, notifyHomeSync, onHomeNotify } from "./home-events.js";
import { canonicalizeEmail } from "./identity.js";

/**
 * `rev` in the query or body asks for the new state format. It can be empty,
 * for a client with nothing yet. Without it the reply is the old one.
 * @param {any} input
 * @returns {{ sync?: { rev: string } }}
 */
export function syncOpts(input) {
  if (!input || typeof input !== "object" || input.rev == null) return {};
  return { sync: { rev: typeof input.rev === "string" ? input.rev : "" } };
}

/** `?sync=1` on the event stream. @param {any} query */
export function wantsSyncStream(query) {
  return String(query?.sync || "") === "1";
}

/** False for a page that has the chat and no files of its own to follow. */
export function wantsFileEvents(query) {
  return String(query?.files || "") !== "0";
}

/**
 * @param {(email: string, opts: { workspace?: string, origin?: string }) => Promise<any>} listChats
 */
export function createAgentListApi(listChats) {
  const lists = createChatListSync({
    load: ({ email, workspace, origin }) =>
      listChats(email, {
        ...(workspace ? { workspace } : {}),
        ...(origin ? { origin } : {}),
      }),
    listening: hasHomeSyncListener,
    send: (key, payload) => notifyHomeSync(key, "chats", payload),
  });

  /** Running flag from the last `chat` event of each chat. A label is not a list change. */
  /** @type {Map<string, boolean>} */
  const working = new Map();

  onHomeNotify((email, event, rawData) => {
    const data = /** @type {any} */ (rawData || {});
    const jype = String(data.workspace || "") === "jype";
    const where = jype ? { workspace: "jype" } : { email: canonicalizeEmail(email), workspace: "" };
    if (event === "chat") {
      const sid = String(data.sessionId || "");
      const now = data.status === "running" || Number(data.queueLength) > 0;
      const flipped = working.get(sid) !== now;
      if (now) working.set(sid, true);
      else working.delete(sid);
      if (flipped || !Array.isArray(data.messages) || data.messages.length) lists.poke(where);
      return;
    }
    if (event !== "change") return;
    if (data.source === "drafts") lists.poke(where);
    // A running turn comes as `chat` too. This is a read, a stop, a hide timer.
    else if (data.source === "agent" && data.status !== "running") lists.poke(where);
  });

  return {
    read: lists.read,
    poke: lists.poke,
    /** The worker is back, and its chats may have stopped with it. */
    pokeAll() {
      working.clear();
      lists.poke();
    },
  };
}
