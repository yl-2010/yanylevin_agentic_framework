/**
 * Which prompt caused each call on the Claude plan, for /usage. Its cost counts
 * for whoever sent that prompt.
 *
 * Only a person's prompt can have use attached:
 *   - In a chat, a prompt has everything from when the agent got it until it got
 *     the next one from a person. A notice, a message from an agent or a
 *     scheduled task does not end that.
 *   - A subagent's work is split at each prompt it gets. Each part goes to the
 *     prompt its parent was at work on when the parent sent it, and so on up to a
 *     person's. A person who writes to a subagent has what follows it there.
 *   - The report of a Personal Agent subagent wakes its chat, for whoever asked
 *     for the work. That turn goes to the prompt the subagent was at work on,
 *     also when someone wrote in the chat since.
 *   - A router's work goes to the same mention in the thread it handed it to.
 * What no person asked for, such as a scheduled job, stays on its chat, and
 * counts for the person usage-people.js names.
 *
 * Three kinds of row, kept with the usage rows, say who sent what to whom. None
 * has any text:
 *   ask     a message an agent got, and who wrote it. A subagent of Claude Code
 *           has its own, with `agent`. `mid`: it came in during a run. `reports`:
 *           the subagent whose report it is
 *   sent    a tool call that starts or prompts another agent, and the message
 *           the caller was at work on
 *   router  a session that hands mentions to threads
 */

import { createHash } from "node:crypto";
import { senderIsNotOwner, withSenderName } from "./prompt-parts.js";

/** T3 Code opens a prompt with the thread that sent it. */
const SENT_BY = /^\[T3 Code: the agent in T3 thread "([^"]+)" sent/;
const T3_NOTE = /^\[T3 Code: [^\]]*\]\s*/;
/** A message from another Personal Agent chat, below the server's line about it. */
const MAIL = /(?:^|\n)Sender, checked by the server: another agent[^\n]*\s*\nUser:\n((?:>[^\n]*(?:\n|$))+)/;
/** How a wake opens, see wakeText in subagents.js. */
const REPORT = /^Subagent "[^\n]*" \((subagent-[\w-]+)\) \[(?:completed|failed|cancelled)\]/;
/** How long a router can take to hand a mention over. */
const HANDOVER = 10 * 60 * 1000;
const KEY_CHARS = 300;

/** Tells the same message in two logs, without its words. "" for one with none. */
export function messageKey(text) {
  const start = String(text || "").replace(T3_NOTE, "").replace(/\s+/g, " ").trim().slice(0, KEY_CHARS);
  return start ? createHash("sha256").update(start).digest("hex").slice(0, 16) : "";
}

/**
 * What an "ask" row says about a message.
 * @param {string} text the whole message
 * @param {import("./prompt-parts.js").PromptParts} parts
 */
export function askOf(text, parts) {
  const from = text.match(SENT_BY)?.[1];
  const mail = parts.by === "agent" && parts.source === "personal-agent" && text.match(MAIL)?.[1].replace(/^> ?/gm, "");
  const reports = mail && mail.match(REPORT)?.[1];
  const key = parts.by === "person" ? messageKey(parts.said) : parts.by === "agent" ? messageKey(mail || text) : "";
  return {
    by: parts.by,
    ...(parts.by === "person" && parts.sender ? { sender: parts.sender, ...(senderIsNotOwner(text) ? { guest: true } : {}) } : {}),
    ...(parts.source === "notice" ? { notice: true } : {}),
    ...(from ? { from } : {}),
    ...(reports ? { reports } : {}),
    ...(key ? { key } : {}),
  };
}

const streamKey = (session, agent) => `${session}|${agent || ""}`;
/** Whether an ask replaces the one there, as `beats` in prompt-parts.js does for its words. */
export const askBeats = (row, have) => !have || (!!have.notice && !row.notice) || (!!row.reports && !have.reports);

/**
 * @typedef {{ ask: object|null, chat: string, person: string, why: string }} Cause
 *   ask: the person's prompt, or null. chat: the session it is listed under.
 *   person: who sent it, or "" without one. why: what was missing, if anything
 */

/** @param {ReturnType<typeof import("./usage-people.js").createPeople>} people */
export function createAttribution(people) {
  /** @type {Map<string, object>} */
  let asks = new Map();
  /** Asks worked out from an older prompt's text. @type {Map<string, object>} */
  let guessed = new Map();
  /** @type {Map<string, object>} by tool use id */
  let sents = new Map();
  /** @type {Set<string>} */
  let routers = new Set();
  /** What a session ran in, and on which Mac. @type {Map<string, { session: string, app?: string, machine?: string }>} */
  let ranIn = new Map();
  /** The Personal Agent subagent a T3 thread is, from the agents' own log of finished turns. @type {Map<string, string>} */
  const subagents = new Map();
  /** The subagent each call started or prompted. @type {Map<string, string>} */
  const tasks = new Map();
  /** The subagent a session is. @type {Map<string, string>} */
  let subagentOf = new Map();
  /** What an agent got, oldest first. @type {Map<string, object[]>} */
  let streams = new Map();
  /** Where each ask is in its stream. @type {Map<string, number>} */
  let places = new Map();
  /** People's prompts on the agents' T3 home, oldest first. @type {Map<string, object[]>} */
  let byKey = new Map();
  /** @type {Map<string, object>} */
  let found = new Map();
  /** @type {Map<string, string>} */
  let chats = new Map();
  let ready = false;

  const change = (work) => (row) => {
    ready = false;
    work(row);
  };

  function build() {
    if (ready) return;
    ready = true;
    streams = new Map();
    places = new Map();
    byKey = new Map();
    found = new Map();
    chats = new Map();
    subagentOf = new Map();
    for (const row of [...asks.values(), ...[...guessed.values()].filter((row) => !asks.has(row.id))]) {
      const time = Date.parse(row.at);
      if (!Number.isFinite(time)) continue;
      const key = streamKey(row.session, row.agent);
      if (!streams.has(key)) streams.set(key, []);
      streams.get(key).push({ ...row, time });
    }
    for (const list of streams.values()) {
      list.sort((a, b) => a.time - b.time);
      list.forEach((row, i) => places.set(row.id, i));
      for (const row of list) {
        if (row.by !== "person" || !row.key || routers.has(row.session) || !people.agentThread(row.session)) continue;
        byKey.set(row.key, [...(byKey.get(row.key) || []), row]);
      }
    }
    const given = [...tasks].map(([call, id]) => ({ id, key: sents.get(call)?.key, time: Date.parse(sents.get(call)?.at) })).sort((a, b) => a.time - b.time);
    for (const [first] of streams.values()) {
      const thread = !first.agent && people.agentThread(first.session);
      if (!thread) continue;
      // Its first turn is only in that log once it is over. Until then its task tells.
      const task = first.by === "agent" && first.key && given.findLast((one) => one.key === first.key && one.time <= first.time);
      const id = subagents.get(thread) || (task && task.id);
      if (id) subagentOf.set(first.session, id);
    }
  }

  /** Whether a session was run by a script, so a person did not type its prompts, whatever they say. */
  const isScript = (session) => !!people.startOf(session) || people.isScript(ranIn.get(session) || { session });
  const isPerson = (row) => row.by === "person" && (!!row.agent || !isScript(row.session));
  const onFile = (session) => ranIn.has(session) || streams.has(streamKey(session));

  /** Whether something started this session or agent, so what it is sent splits its work. */
  function isStarted(session, agent) {
    return !!agent || subagentOf.has(session) || !!people.startOf(session) || !!people.parentOf(session) || streams.get(streamKey(session))?.[0]?.by === "agent";
  }

  /** The call that sent a T3 thread a message: the one with the same words, or the newest before it. */
  function linkTo(row) {
    const links = people.linksTo(subagentOf.get(row.session) || people.threadOf(row.session)).filter((link) => link.at <= row.time);
    const same = row.key && links.findLast((link) => sents.get(link.call)?.key === row.key);
    return same || links.findLast((link) => !row.from || people.threadOf(link.session) === row.from);
  }

  /** Where a message an agent sent came from: a session, an agent in it, and the message or time it was at. */
  function senderOf(row) {
    const sent = sents.get(row.call);
    if (sent) return sent;
    const at = Date.parse(row.sentAt || row.at);
    if (row.agent) {
      // A later message to a subagent does not name its call. It comes from the one that started it.
      const first = sents.get(streams.get(streamKey(row.session, row.agent))?.[0]?.call);
      return { session: row.session, agent: first ? first.agent : row.up, at };
    }
    const by = people.startOf(row.session);
    if (by) return { session: by, at };
    const link = linkTo(row);
    if (link) return sents.get(link.call) || { session: link.session, at: link.at };
    for (const thread of [row.from, people.parentOf(row.session)]) {
      const sessions = people.sessionsOf(thread).filter(onFile);
      const session = sessions.findLast((id) => streams.get(streamKey(id))?.[0]?.time <= at) || sessions[0];
      if (session) return { session, at };
    }
    return null;
  }

  /** The session a subagent was in at a time. */
  const sessionOfSubagent = (id, time) =>
    [...subagentOf].filter(([session, one]) => one === id && streams.get(streamKey(session))[0].time <= time).map(([session]) => session)
      .sort((a, b) => streams.get(streamKey(a))[0].time - streams.get(streamKey(b))[0].time).pop();

  /**
   * The person's prompt behind what an agent did after a message or at a time.
   * @returns {{ ask: object|null, session: string, why: string }}
   */
  function trace({ session, agent = "", ask = "", at }, seen = new Set()) {
    const key = streamKey(session, agent);
    const list = streams.get(key) || [];
    const time = typeof at === "number" ? at : Date.parse(at);
    let i = list[places.get(ask)]?.id === ask ? places.get(ask) : list.findLastIndex((row) => row.time <= time);
    // The first line of a log can be a little later than its first answer.
    if (i < 0 && list.length && isStarted(session, agent)) i = 0;
    const memo = `${key}|${i}`;
    if (list.length && found.has(memo)) return found.get(memo);
    if (seen.has(memo)) return { ask: null, session, why: "a loop" };
    seen.add(memo);
    const answer = climb({ session, agent, list, i, time }, seen);
    if (list.length) found.set(memo, answer);
    return answer;
  }

  function climb({ session, agent, list, i, time }, seen) {
    const started = isStarted(session, agent);
    for (; i >= 0; i -= 1) {
      const row = list[i];
      if (isPerson(row)) return { ask: row, session, why: "" };
      const reporter = row.reports && sessionOfSubagent(row.reports, row.time);
      if (reporter) return trace({ session: reporter, at: row.time }, seen);
      // The first message of anything that was started came from what started it.
      if (!started || !(row.by === "agent" || i === 0)) continue;
      const from = senderOf(row);
      if (from && onFile(from.session)) return trace(from, seen);
      return { ask: null, session, why: "nothing on file says what started it" };
    }
    if (agent) return { ...trace({ session, at: time }, seen), why: "a subagent with no first message on file" };
    const by = started && people.startOf(session);
    if (by && onFile(by)) return trace({ session: by, at: time }, seen);
    return { ask: null, session, why: started ? "nothing on file says what started it" : "" };
  }

  /** The chat a session is listed under. What a chat starts is part of it. */
  function chatOf(session, seen = new Set()) {
    if (chats.has(session)) return chats.get(session);
    if (seen.has(session)) return session;
    seen.add(session);
    let chat = session;
    if (subagentOf.has(session) || people.startOf(session) || people.parentOf(session)) {
      const first = streams.get(streamKey(session))?.[0];
      const from = senderOf(first || { session, at: people.startedAt(session), time: Date.parse(people.startedAt(session)) });
      if (from && onFile(from.session)) chat = chatOf(from.session, seen);
    }
    chats.set(session, chat);
    return chat;
  }

  /** The mention a router handed over, as the thread got it. */
  function handedOver(row) {
    if (!routers.has(row.session)) return row;
    return byKey.get(row.key)?.find((other) => other.time >= row.time && other.time - row.time <= HANDOVER && other.sender === row.sender) || row;
  }

  /** @returns {{ person: string, why: string }} */
  function senderName(row) {
    if (!people.agentThread(row.session)) return { person: people.owner(), why: "" };
    // A test on this Mac can make up a sender. The server notes every thread of its own.
    const name = row.sender && people.isNoted(row.session) ? people.named(row.sender, row.guest === true, row.session) : "";
    if (name) return { person: name, why: "" };
    return { person: people.whose({ session: row.session }).person, why: "a prompt with no checked sender" };
  }

  /**
   * @param {object} call a "call" row
   * @returns {Cause}
   */
  function causeOf(call) {
    build();
    // Older rows do not say which subagent it was, only the prompt it began under.
    const lost = call.sub && !call.agent;
    const { ask, session, why } = trace({ session: call.session, agent: call.agent, ask: call.ask || call.by || call.prompt, at: call.at });
    const missing = why || (lost ? "a subagent its call does not name" : "");
    if (!ask) return { ask: null, chat: chatOf(session), person: "", why: missing };
    const row = handedOver(ask);
    const { person, why: unnamed } = senderName(row);
    return { ask: row, chat: chatOf(row.session), person, why: missing || unnamed };
  }

  return {
    /** A resumed chat copies old messages into a new log. They belong to the first one. */
    addAsk: change((row) => void (askBeats(row, asks.get(row.id)) && asks.set(row.id, withSenderName(row)))),
    /** An ask for a prompt whose log was read before asks were kept. */
    addGuess: change((row) => void guessed.set(row.id, row)),
    addSent: change((row) => void sents.set(row.id, row)),
    addRouter: change((row) => void routers.add(row.id)),
    /** Call it when a row that `people` keeps has come in. */
    changed: change((row) => void (row.t === "from" && row.started.startsWith("subagent-") && tasks.set(row.id.slice(row.started.length + 1), row.started))),
    /** Which T3 thread a Personal Agent chat ran in. Only a subagent's matters. */
    addChat(thread, chat) {
      if (!thread || !chat?.startsWith("subagent-") || subagents.get(thread) === chat) return;
      subagents.set(thread, chat);
      ready = false;
    },
    addCall(row) {
      if (ranIn.has(row.session)) return;
      ranIn.set(row.session, { session: row.session, app: row.app, machine: row.machine });
      ready = false;
    },
    reset() {
      asks = new Map();
      guessed = new Map();
      sents = new Map();
      routers = new Set();
      ranIn = new Map();
      ready = false;
    },
    hasAsk: (row) => !askBeats(row, asks.get(row.id)),
    hasSent: (row) => sents.has(row.id),
    hasRouter: (row) => routers.has(row.id),
    knows: (id) => asks.has(id) || guessed.has(id),
    appOf: (session) => ranIn.get(session)?.app || "",
    askFor: (id) => asks.get(id) || guessed.get(id),
    causeOf,
    chatOf(session) {
      build();
      return chatOf(session);
    },
    /** The messages a chat got itself, and people's messages to what it started. */
    asksIn(chat) {
      build();
      const own = streams.get(streamKey(chat)) || [];
      const below = [...streams.values()].flat().filter((row) => row.session !== chat && !row.agent && isPerson(row) && !routers.has(row.session) && chatOf(row.session) === chat);
      return [...own, ...below];
    },
    isPerson(row) {
      build();
      return isPerson(row);
    },
  };
}
