/**
 * "Changes since" for the chat list. The contract is docs/AGENT_SYNC.md.
 *
 * Each person's list is its own view, because unread marks are per person. A
 * view keeps the rows it last answered with, and every load is compared with
 * them. Nothing has to report what it changed, so a chat renamed by a nightly
 * job or deleted by OneDrive shows up the same way as a new reply.
 */

import { randomBytes } from "node:crypto";
import { canonicalizeEmail } from "./identity.js";

/** Removed ids kept per view. A client from before the oldest one reloads. */
export const REMOVED_MAX = 500;
/** A larger event only names the new cursor, and the client asks for the rows. */
export const LIST_EVENT_MAX_BYTES = 64 * 1024;
/** Views nobody asked for in this long are dropped. */
const VIEW_IDLE_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {{ email: string, workspace: string, origin: string }} ListKey
 * @typedef {{ sessionId: string } & Record<string, unknown>} ListRow
 * @typedef {{ chats?: ListRow[], drafts?: object[], sessionId?: string|null, workspace?: string, origin?: string }} ListResult
 * @typedef {ListKey & {
 *   epoch: string,
 *   seq: number,
 *   floor: number,
 *   sent: number,
 *   rows: Map<string, { row: ListRow, json: string, seq: number }>,
 *   removed: Map<string, number>,
 *   drafts: object[],
 *   draftsJson: string,
 *   draftsSeq: number,
 *   focus: string|null,
 *   loaded: boolean,
 *   askedAt: number,
 *   running: Promise<unknown>|null,
 *   queued: Promise<void>|null,
 *   timer: ReturnType<typeof setTimeout>|null,
 * }} ListView
 */

/** @param {unknown} raw */
function parseCursor(raw) {
  const m = /^([a-f0-9]{10})\.(\d{1,12})$/.exec(String(raw || ""));
  return m ? { epoch: m[1], seq: Number(m[2]) } : null;
}

/**
 * @param {{
 *   load: (key: ListKey) => Promise<ListResult>,
 *   listening?: (key: ListKey) => boolean,
 *   send?: (key: ListKey, payload: Record<string, unknown>) => void,
 *   delayMs?: number,
 * }} opts
 */
export function createChatListSync({ load, listening = () => false, send = () => {}, delayMs = 150 }) {
  /** @type {Map<string, ListView>} */
  const views = new Map();

  /** @param {ListKey} key */
  function viewFor(key) {
    const id = `${key.workspace}\n${key.origin}\n${key.email}`;
    let view = views.get(id);
    if (!view) {
      for (const [old, row] of views) {
        if (Date.now() - row.askedAt > VIEW_IDLE_MS && !listening(row)) views.delete(old);
      }
      view = {
        ...key,
        epoch: randomBytes(5).toString("hex"),
        seq: 1,
        floor: 1,
        sent: 1,
        rows: new Map(),
        removed: new Map(),
        drafts: [],
        draftsJson: "[]",
        draftsSeq: 1,
        focus: null,
        loaded: false,
        askedAt: Date.now(),
        running: null,
        queued: null,
        timer: null,
      };
      views.set(id, view);
    }
    return view;
  }

  /** @param {ListView} view @param {ListResult} result */
  function absorb(view, result) {
    const next = view.seq + 1;
    let changed = false;
    /** @type {ListView["rows"]} */
    const rows = new Map();
    for (const row of result.chats || []) {
      const had = view.rows.get(row.sessionId);
      const json = JSON.stringify(row);
      if (had && had.json === json) {
        rows.set(row.sessionId, had);
        continue;
      }
      rows.set(row.sessionId, { row, json, seq: next });
      view.removed.delete(row.sessionId);
      changed = true;
    }
    for (const sid of view.rows.keys()) {
      if (rows.has(sid)) continue;
      view.removed.delete(sid);
      view.removed.set(sid, next);
      changed = true;
    }
    view.rows = rows;
    const draftsJson = JSON.stringify(result.drafts || []);
    if (draftsJson !== view.draftsJson) {
      view.drafts = result.drafts || [];
      view.draftsJson = draftsJson;
      view.draftsSeq = next;
      changed = true;
    }
    while (view.removed.size > REMOVED_MAX) {
      const [sid, seq] = /** @type {[string, number]} */ (view.removed.entries().next().value);
      view.removed.delete(sid);
      view.floor = Math.max(view.floor, seq);
    }
    view.focus = result.sessionId || null;
    if (!view.loaded) {
      // Nobody can hold a cursor from before the first load.
      view.loaded = true;
      for (const entry of view.rows.values()) entry.seq = view.seq;
      view.draftsSeq = view.seq;
      return;
    }
    if (changed) view.seq = next;
  }

  /**
   * One load at a time per view, so an older answer cannot land on a newer
   * one. A caller that arrives during a load waits for the next.
   * @param {ListView} view
   * @returns {Promise<void>}
   */
  function refresh(view) {
    if (view.queued) return view.queued;
    const before = view.running || Promise.resolve();
    const job = before.then(async () => {
      view.queued = null;
      const work = load({ email: view.email, workspace: view.workspace, origin: view.origin });
      view.running = work.then(
        () => {},
        () => {}
      );
      absorb(view, await work);
      announce(view);
    });
    view.queued = job;
    return job;
  }

  /** @param {ListView} view @param {number} since */
  function changesSince(view, since) {
    /** @type {Record<string, unknown>} */
    const out = {
      workspace: view.workspace,
      ...(view.origin ? { origin: view.origin } : {}),
      sessionId: view.focus,
      cursor: `${view.epoch}.${view.seq}`,
      snapshot: false,
      chats: [...view.rows.values()].filter((entry) => entry.seq > since).map((entry) => entry.row),
      removed: [...view.removed].filter(([, seq]) => seq > since).map(([sid]) => sid),
    };
    if (view.draftsSeq > since) out.drafts = view.drafts;
    return out;
  }

  /** Tell open clients, once per change, whichever request or timer found it. */
  /** @param {ListView} view */
  function announce(view) {
    const base = view.sent;
    if (view.seq === base) return;
    view.sent = view.seq;
    if (!listening(view)) return;
    const cursor = `${view.epoch}.${view.seq}`;
    let payload = { ...changesSince(view, base), base: `${view.epoch}.${base}` };
    if (base < view.floor || Buffer.byteLength(JSON.stringify(payload)) > LIST_EVENT_MAX_BYTES) {
      payload = {
        workspace: view.workspace,
        ...(view.origin ? { origin: view.origin } : {}),
        cursor,
        base: `${view.epoch}.${base}`,
        reload: true,
      };
    }
    send(view, payload);
  }

  /** @param {Partial<ListKey>} raw @returns {ListKey} */
  const cleanKey = (raw) => ({
    email: canonicalizeEmail(raw.email || ""),
    workspace: String(raw.workspace || ""),
    origin: String(raw.origin || ""),
  });

  return {
    /**
     * @param {Partial<ListKey>} rawKey
     * @param {unknown} since
     */
    async read(rawKey, since) {
      const view = viewFor(cleanKey(rawKey));
      view.askedAt = Date.now();
      await refresh(view);
      const had = parseCursor(since);
      if (had && had.epoch === view.epoch && had.seq <= view.seq && had.seq >= view.floor) {
        return { ok: true, ...changesSince(view, had.seq) };
      }
      return {
        ok: true,
        workspace: view.workspace,
        ...(view.origin ? { origin: view.origin } : {}),
        sessionId: view.focus,
        cursor: `${view.epoch}.${view.seq}`,
        snapshot: true,
        chats: [...view.rows.values()].map((entry) => entry.row),
        drafts: view.drafts,
      };
    },

    /**
     * Something in these lists may have changed. No email means every person
     * in that workspace.
     * @param {{ email?: string, workspace?: string }} [which]
     */
    poke(which = {}) {
      const workspace = which.workspace == null ? null : String(which.workspace);
      const email = which.email ? canonicalizeEmail(which.email) : "";
      for (const view of views.values()) {
        if (workspace != null && view.workspace !== workspace) continue;
        if (email && view.email !== email) continue;
        if (view.timer || !listening(view)) continue;
        view.timer = setTimeout(() => {
          view.timer = null;
          refresh(view).catch((err) => {
            console.error("[chat-list-sync]", err instanceof Error ? err.message : err);
          });
        }, delayMs);
        view.timer.unref?.();
      }
    },
  };
}
