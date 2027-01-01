/**
 * SSE live updates when home/<email>/** changes,
 * plus in-process broadcasts (e.g. agent status) for instant clients.
 */

import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalizeEmail } from "./identity.js";
import { userHomeRoot } from "./home-data.js";
import { gradeDirFromMeta } from "./home-onedrive.js";

/**
 * `sync` streams asked for the leaner chat events (docs/AGENT_SYNC.md).
 * @typedef {{
 *   email: string,
 *   sync: boolean,
 *   send: (event: string, data: object) => void,
 * }} HomeListener
 */

/** @type {Map<string, Set<HomeListener>>} */
const listenersByEmail = new Map();

/** Live chat content. Only a stream that asked for it gets these. */
const SYNC_EVENTS = new Set(["chat", "chats", "resync"]);
/** A sync client this far behind is cut off. It reconnects and catches up. */
const SYNC_BUFFER_MAX = 1024 * 1024;

/** @param {unknown} path */
function isChatFilePath(path) {
  return /^(?:\.?\/)?\.chat-(?:history|drafts)(?:\/|$)/.test(String(path || ""));
}

/**
 * A `change` that only says a chat or a draft moved. Sync streams get `chat`
 * and `chats` for those.
 * @param {string} event
 * @param {any} data
 */
function isChatOnlyChange(event, data) {
  if (event !== "change") return false;
  return data?.source === "agent" || data?.source === "drafts" || isChatFilePath(data?.path);
}

/** @param {string} email @param {unknown} workspace */
function listenerKeyFor(email, workspace) {
  return String(workspace || "").trim().toLowerCase() === "jype" ? "jype" : canonicalizeEmail(email);
}

/** @type {Set<(email: string, event: string, data: object) => void>} */
const notifyTaps = new Set();

/**
 * Observe every notifyHomeClients call. The agent worker forwards
 * these to the API process, which owns the browser/iOS SSE streams.
 * @param {(email: string, event: string, data: object) => void} fn
 * @returns {() => void} unsubscribe
 */
export function onHomeNotify(fn) {
  notifyTaps.add(fn);
  return () => notifyTaps.delete(fn);
}

/**
 * Push an SSE event to all live home event subscribers for this user.
 * Used for filesystem changes and agent status (same "change" path clients already handle).
 * @param {string} email
 * @param {string} [event='change']
 * @param {object} [data]
 */
export function notifyHomeClients(email, event = "change", data = {}) {
  for (const tap of notifyTaps) {
    try {
      tap(email, event, data);
    } catch {
      /* ignore broken tap */
    }
  }
  const set = listenersByEmail.get(listenerKeyFor(email, /** @type {any} */ (data)?.workspace));
  if (!set || !set.size) return;
  const payload = {
    at: new Date().toISOString(),
    ...data,
  };
  const syncOnly = SYNC_EVENTS.has(event);
  const chatOnly = isChatOnlyChange(event, data);
  for (const listener of set) {
    if (listener.sync ? chatOnly : syncOnly) continue;
    try {
      listener.send(event, listener.sync && event === "chat" ? chatEventFor(listener, payload) : payload);
    } catch {
      /* ignore broken listener */
    }
  }
}

/**
 * `owner` started the chat. In a shared workspace, only their screen follows
 * the agent to a page.
 * @param {HomeListener} listener
 * @param {any} payload
 */
function chatEventFor(listener, payload) {
  const { owner, navigate, ...rest } = payload;
  if (navigate && (!owner || canonicalizeEmail(owner) === listener.email)) rest.navigate = navigate;
  return rest;
}

/**
 * Send one person's own sync event. Unread marks differ per person, so a list
 * event never goes to the whole workspace.
 * @param {{ email: string, workspace?: string }} to
 * @param {string} event
 * @param {object} data
 */
export function notifyHomeSync(to, event, data) {
  const payload = { at: new Date().toISOString(), ...data };
  for (const listener of listenersByEmail.get(listenerKeyFor(to.email, to.workspace)) || []) {
    if (!listener.sync || listener.email !== canonicalizeEmail(to.email)) continue;
    try {
      listener.send(event, payload);
    } catch {
      /* ignore broken listener */
    }
  }
}

/** @param {{ email: string, workspace?: string }} to */
export function hasHomeSyncListener(to) {
  const email = canonicalizeEmail(to.email);
  for (const listener of listenersByEmail.get(listenerKeyFor(to.email, to.workspace)) || []) {
    if (listener.sync && listener.email === email) return true;
  }
  return false;
}

/**
 * Agent events were lost while the worker was out of reach. Every open client
 * refreshes once. Older clients already treat this `change` as a reconnect.
 */
export function notifyHomeResync() {
  const at = new Date().toISOString();
  for (const set of listenersByEmail.values()) {
    for (const listener of set) {
      try {
        if (listener.sync) listener.send("resync", { at, reason: "worker" });
        else listener.send("change", { at, source: "reconnect" });
      } catch {
        /* ignore broken listener */
      }
    }
  }
}

/** A burst with more files than this is sent without the list. */
export const BURST_PATHS_MAX = 100;

/**
 * File names seen since the last `change`. `path` is the newest, as before.
 * `paths` is all of them, and is left out when the list would not be complete.
 */
export function createPathBurst() {
  let path = "";
  let whole = true;
  /** @type {Set<string>} */
  const names = new Set();
  return {
    /** @param {string} name */
    add(name) {
      path = name || "";
      if (!name || (!names.has(name) && names.size >= BURST_PATHS_MAX)) whole = false;
      else names.add(name);
    },
    /** @returns {{ path: string, paths?: string[] }} */
    done() {
      return { path, ...(whole ? { paths: [...names] } : {}) };
    },
  };
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} email
 * @param {{ workspace?: string, sync?: boolean, files?: boolean, onChatFile?: () => void }} [opts] files false: no folder watches
 */
export function attachHomeEvents(req, res, email, opts = {}) {
  const workspace = String(opts.workspace || "").trim().toLowerCase();
  const normalized = canonicalizeEmail(email);
  const listenerKey = workspace === "jype" ? "jype" : normalized;
  const root = userHomeRoot(normalized, { workspace });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-store, no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  const sync = opts.sync === true;
  const send = (event, data) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    if (sync && res.writableLength > SYNC_BUFFER_MAX) res.destroy();
  };

  if (!listenersByEmail.has(listenerKey)) {
    listenersByEmail.set(listenerKey, new Set());
  }
  /** @type {HomeListener} */
  const listener = { email: normalized, sync, send };
  listenersByEmail.get(listenerKey).add(listener);

  send("ready", {
    ...(sync ? { sync: 1 } : {}),
    email: normalized,
    workspace: workspace || "",
    root: workspace === "jype" ? "home/projects/jype" : `home/${normalized}`,
  });

  let timer = null;
  let burst = createPathBurst();
  const bump = (filename) => {
    // On a sync stream a chat save must not hide the todo saved just before it.
    if (sync && isChatFilePath(filename)) {
      opts.onChatFile?.();
      return;
    }
    burst.add(filename);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const paths = burst.done();
      burst = createPathBurst();
      send("change", { ...paths, at: new Date().toISOString() });
    }, 200);
  };

  const files = opts.files !== false;
  let watcher;
  try {
    if (files) {
      watcher = watch(root, { recursive: true }, (_event, filename) => {
        bump(filename ? String(filename) : "");
      });
    }
  } catch (err) {
    send("error", {
      error: err instanceof Error ? err.message : "watch failed",
    });
  }

  /** @type {import('node:fs').FSWatcher|null} */
  let driveWatcher = null;
  let closed = false;
  readFile(join(root, "meta.json"), "utf8")
    .then((raw) => {
      if (closed || !files) return;
      let meta = {};
      try {
        meta = JSON.parse(raw);
      } catch {
        return;
      }
      const gradeDir = gradeDirFromMeta(meta);
      if (!gradeDir) return;
      driveWatcher = watch(gradeDir, { recursive: true }, (_event, filename) => {
        bump(filename ? `onedrive:${String(filename)}` : "onedrive");
      });
    })
    .catch(() => {
      /* no OneDrive watch */
    });

  const heartbeat = setInterval(() => {
    res.write(`: ping ${Date.now()}\n\n`);
  }, 25000);

  const cleanup = () => {
    closed = true;
    clearInterval(heartbeat);
    if (timer) clearTimeout(timer);
    try {
      watcher?.close();
    } catch {
      /* ignore */
    }
    try {
      driveWatcher?.close();
    } catch {
      /* ignore */
    }
    const set = listenersByEmail.get(listenerKey);
    if (set) {
      set.delete(listener);
      if (!set.size) listenersByEmail.delete(listenerKey);
    }
  };

  req.on("close", cleanup);
  res.on("close", cleanup);
}
