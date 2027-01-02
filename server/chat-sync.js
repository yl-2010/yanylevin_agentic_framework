/**
 * Revisions for one chat's state, and the `chat` live event.
 * The contract is docs/AGENT_SYNC.md.
 *
 * A revision is found by comparing, not by asking every place that changes a
 * chat to remember to raise a counter. A forgotten counter looks like a frozen
 * chat. The compare reads references only, so an idle poll does no text work.
 */

import { createHash, randomBytes } from "node:crypto";

/** Revisions back from now that still get a partial answer. */
export const REV_LOG_MAX = 200;
/** A larger event leaves the messages out, and the client asks for them. */
export const CHAT_EVENT_MAX_BYTES = 64 * 1024;

/**
 * @typedef {{
 *   epoch: string,
 *   n: number,
 *   inputs: unknown[],
 *   rows: object[],
 *   json: string[],
 *   chain: string[],
 *   meta: Record<string, unknown>,
 *   metaJson: string,
 *   log: { n: number, keep: number }[],
 * }} ChatRevision
 */

/** A session object that is loaded again is a new object, so it gets a new epoch. */
/** @type {WeakMap<object, ChatRevision>} */
const revisions = new WeakMap();

/**
 * Everything a client can see, by reference. Strings and arrays here are
 * replaced, never edited in place.
 * @param {any} session
 * @param {string} [status] what the client is shown. It can be "running" for
 *   a chat that is only waiting on its subagents.
 * @param {string} [extra] what it shows of its subagents, as text
 */
function sessionInputs(session, status = session.status, extra = "") {
  /** @type {unknown[]} */
  const out = [
    status,
    extra,
    session.workingLabel,
    session.navigate,
    session.origin,
    session.workspace,
    session.modelLock,
    session.writePage,
    session.writeBatch,
    session.writeNotebook,
    session.writeSection,
  ];
  for (const m of session.messages || []) {
    out.push(m?.role, m?.content, m?.at, m?.widgets, m?.files, m?.mailFrom, m?.subagentResults, m?.scratch, m?.queued, m?.queueId, m?.resume, m?.blocked);
  }
  out.push("queue");
  for (const turn of session.turnQueue || []) {
    out.push(turn?.scratch, turn?.bubble, turn?.files, turn?.mailFrom, turn?.queueId);
  }
  return out;
}

/** @param {unknown[]} a @param {unknown[]} b */
function sameInputs(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** @param {string} before @param {string} row */
function link(before, row) {
  return createHash("sha1").update(before).update("\n").update(row).digest("base64url").slice(0, 12);
}

/**
 * The chat's current revision. Raises it when something visible changed since
 * the last look.
 * @param {any} session
 * @param {{ messages: (session: any) => object[], meta: (session: any) => Record<string, unknown>, status?: (session: any) => string, extra?: (session: any) => string }} read
 * @returns {ChatRevision}
 */
export function chatRevision(session, read) {
  let state = revisions.get(session);
  const inputs = () => sessionInputs(session, read.status?.(session), read.extra?.(session));
  if (state && sameInputs(state.inputs, inputs())) return state;
  const rows = read.messages(session);
  const json = rows.map((row) => JSON.stringify(row));
  const meta = read.meta(session);
  const metaJson = JSON.stringify(meta);
  if (!state) {
    state = {
      epoch: randomBytes(5).toString("hex"),
      n: 1,
      inputs: [],
      rows,
      json,
      chain: [""],
      meta,
      metaJson,
      log: [],
    };
    for (const row of json) state.chain.push(link(state.chain[state.chain.length - 1], row));
    revisions.set(session, state);
  } else {
    let keep = 0;
    while (keep < json.length && keep < state.json.length && json[keep] === state.json[keep]) keep += 1;
    const sameRows = keep === json.length && keep === state.json.length;
    if (!sameRows || metaJson !== state.metaJson) {
      state.n += 1;
      state.log.push({ n: state.n, keep });
      if (state.log.length > REV_LOG_MAX) state.log.shift();
    }
    if (!sameRows) {
      state.chain.length = keep + 1;
      for (let i = keep; i < json.length; i++) state.chain.push(link(state.chain[i], json[i]));
      state.rows = rows;
      state.json = json;
    }
    state.meta = meta;
    state.metaJson = metaJson;
  }
  // Reading the messages can put them in send order, so take the inputs after.
  state.inputs = inputs();
  return state;
}

/** `<epoch>.<number>.<message count>-<hash of those messages>` */
export function revisionToken(state) {
  return `${state.epoch}.${state.n}.${state.json.length}-${state.chain[state.json.length]}`;
}

/** @param {unknown} raw */
export function parseRevision(raw) {
  const m = /^([a-f0-9]{10})\.(\d{1,12})\.(\d{1,7})-([\w-]{0,12})$/.exec(String(raw || ""));
  if (!m) return null;
  return { epoch: m[1], n: Number(m[2]), count: Number(m[3]), hash: m[4] };
}

/**
 * How many of the client's first messages are still right. The hash lets a copy
 * saved on a device survive a worker restart, which starts a new epoch.
 * @param {ChatRevision} state
 * @param {unknown} token
 * @returns {{ unchanged: boolean, keep: number }}
 */
export function compareRevision(state, token) {
  const had = parseRevision(token);
  if (!had) return { unchanged: false, keep: 0 };
  if (had.epoch === state.epoch) {
    if (had.n === state.n) return { unchanged: true, keep: state.json.length };
    if (had.n < state.n && had.n >= state.n - state.log.length) return { unchanged: false, keep: keepSince(state, had.n) };
  }
  const whole = had.count <= state.json.length && state.chain[had.count] === had.hash;
  return { unchanged: false, keep: whole ? had.count : 0 };
}

/** @param {ChatRevision} state @param {number} n */
function keepSince(state, n) {
  let keep = state.json.length;
  for (const step of state.log) if (step.n > n && step.keep < keep) keep = step.keep;
  return keep;
}

/**
 * Sends one `chat` event per visible change of a live chat. Calls close
 * together become one event.
 * @param {{
 *   find: (sid: string) => any,
 *   revision: (session: any) => ChatRevision,
 *   send: (sid: string, session: any, payload: Record<string, unknown>) => void,
 *   delayMs?: number,
 * }} opts
 */
export function createChatPublisher({ find, revision, send, delayMs = 40 }) {
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const timers = new Map();
  /** What the last event for a session object said. */
  /** @type {WeakMap<object, { n: number, running: boolean, navigate: string }>} */
  const sent = new WeakMap();

  /** @param {string} sid */
  function publish(sid) {
    timers.delete(sid);
    const session = find(sid);
    if (!session) return;
    const state = revision(session);
    const last = sent.get(session);
    if (last && last.n === state.n) return;
    const running = state.meta.status === "running";
    const navigate = JSON.stringify(state.meta.navigate || null);
    sent.set(session, { n: state.n, running, navigate });
    const floor = state.n - state.log.length;
    let base = last && last.n >= floor ? last.n : floor;
    let keep = keepSince(state, base);
    if (base === state.n) {
      // Nothing to compare with: a chat never announced. Send all of it.
      base = state.n - 1;
      keep = 0;
    }
    const { navigate: nav, ...meta } = state.meta;
    /** @type {Record<string, unknown>} */
    const payload = { ...meta, rev: revisionToken(state), base: `${state.epoch}.${base}` };
    if (nav && navigate !== last?.navigate) payload.navigate = nav;
    if (last?.running && !running) payload.ended = true;
    let bytes = 0;
    for (let i = keep; i < state.json.length; i++) bytes += Buffer.byteLength(state.json[i]);
    if (bytes <= CHAT_EVENT_MAX_BYTES) {
      payload.keep = keep;
      payload.messages = state.rows.slice(keep);
    }
    send(sid, session, payload);
  }

  return {
    /**
     * Take a chat that was just loaded as already known, so opening it is not
     * a change.
     * @param {any} session
     */
    baseline(session) {
      if (sent.has(session)) return;
      const state = revision(session);
      sent.set(session, {
        n: state.n,
        running: state.meta.status === "running",
        navigate: JSON.stringify(state.meta.navigate || null),
      });
    },
    /** Something about this chat may have changed. */
    touch(/** @type {unknown} */ rawSid) {
      const sid = String(rawSid || "");
      if (!sid || timers.has(sid)) return;
      const timer = setTimeout(() => {
        try {
          publish(sid);
        } catch (err) {
          console.error("[chat-sync]", err);
        }
      }, delayMs);
      timer.unref?.();
      timers.set(sid, timer);
    },
    /** @param {string} sid */
    flush(sid) {
      const timer = timers.get(sid);
      if (timer) clearTimeout(timer);
      publish(sid);
    },
  };
}
