import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { createChatListSync } from "./chat-list-sync.js";
import { chatRevision, compareRevision, revisionToken } from "./chat-sync.js";

/** The part of home/chatbot.js that decides what a reply or an event changes. */
const source = await readFile(new URL("../home/chatbot.js", import.meta.url), "utf8");
const block = source.split("// sync-core-start")[1]?.split("// sync-core-end")[0];
assert.ok(block, "home/chatbot.js lost its sync-core markers");
const core = new Function(`//${block}\nreturn syncCore;`)();

/** The part that finds a message sent from here in the server's list. */
const landedBlock = source.split("// landed-start")[1]?.split("// landed-end")[0];
assert.ok(landedBlock, "home/chatbot.js lost its landed markers");
const landedAt = new Function("agentMailId", `//${landedBlock}\nreturn landedAt;`)((m) => m.agentMailId || "");

/** The part that says where the boxes of ended subagents stand. */
const boxBlock = source.split("// subagent-boxes-start")[1]?.split("// subagent-boxes-end")[0];
assert.ok(boxBlock, "home/chatbot.js lost its subagent-boxes markers");
const placeResults = new Function(`//${boxBlock}\nreturn placeResults;`)();

/** Small repeatable random numbers, so a failure can be run again. */
function random(seed) {
  let x = seed;
  return (n) => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((x / 0x7fffffff) * n) % n;
  };
}

const read = {
  messages: (s) => s.messages.map((m) => ({ ...m })),
  meta: (s) => ({ status: s.status, workingLabel: s.status === "running" ? "Working" : null }),
};

/** What the server answers for `rev`, built from the real revision code. */
function reply(session, rev) {
  const state = chatRevision(session, read);
  const token = revisionToken(state);
  const { unchanged, keep } = compareRevision(state, rev);
  if (unchanged) return { unchanged: true, rev: token };
  return { rev: token, ...read.meta(session), keep, messages: read.messages(session).slice(keep) };
}

describe("the web chat's copy of one chat", () => {
  it("matches the server after lost events, a restart, and late replies", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const pick = random(seed);
      let session = { status: "idle", messages: [{ role: "user", content: "start" }] };
      let copy = core.mergeChat(undefined, reply(session, ""), "");
      let sent = copy.rev;
      let late = null;
      for (let step = 0; step < 40; step++) {
        const before = `${revisionToken(chatRevision(session, read))}`;
        const what = pick(6);
        const messages = session.messages.map((m) => ({ ...m }));
        if (what <= 2) messages.push({ role: pick(2) ? "user" : "assistant", content: `m${step}` });
        else if (what === 3) messages[messages.length - 1].content += " more";
        else if (what === 4 && messages.length > 1) messages.splice(pick(messages.length), 1);
        else session.status = session.status === "idle" ? "running" : "idle";
        session.messages = messages;
        if (pick(12) === 0) session = { status: "idle", messages };

        if (pick(3)) {
          const event = { ...reply(session, before), base: before };
          if (!event.unchanged) {
            const act = core.chatEventStep(copy, event);
            if (act === "apply") {
              const next = core.mergeChat(copy, event, event.base);
              if (next) copy = next;
            }
          }
        }
        if (late && pick(2)) {
          // An answer that was on its way while events came in.
          copy = core.mergeChat(copy, late.data, late.rev) || copy;
          late = null;
        }
        if (!late && !pick(4)) late = { rev: copy.rev, data: reply(session, copy.rev) };
        sent = copy.rev;
      }
      let next = core.mergeChat(copy, reply(session, sent), sent);
      next ||= core.mergeChat(copy, reply(session, ""), "");
      assert.deepEqual(next.rows, read.messages(session), `seed ${seed}`);
      assert.equal(next.status, session.status, `seed ${seed}`);
    }
  });

  it("asks for the whole chat when a partial answer does not fit", () => {
    const partial = { rev: "aa.5.4-x", keep: 3, status: "idle", messages: [{ role: "user", content: "d" }] };
    assert.equal(core.mergeChat(undefined, partial, "aa.4.3-x"), null);
    const short = { rev: "aa.1.1-x", rows: [{ role: "user", content: "a" }] };
    assert.equal(core.mergeChat(short, partial, "aa.4.3-x"), null);
    assert.equal(core.chatEventStep(short, { ...partial, base: "aa.4" }), "read");
    assert.equal(core.chatEventStep(short, { rev: "aa.6.4-x", base: "aa.1" }), "read");
    assert.equal(core.chatEventStep(undefined, partial), "ignore");
  });
});

describe("what is at work in a chat", () => {
  const base = { rev: "aa.1.0-x", messages: [] };
  const sub = { sessionId: "c1", title: "Find hotels", status: "running", lastUpdate: null };

  it("tells the main agent from its subagents", () => {
    const only = core.mergeChat(undefined, { ...base, status: "running", main: { status: "idle" }, subagents: [sub] }, "");
    assert.equal(only.status, "running");
    assert.equal(only.mainBusy, false);
    assert.deepEqual(only.subagents, [{ sessionId: "c1", title: "Find hotels", lastUpdate: "" }]);
    const woken = { rev: "aa.2.0-x", keep: 0, messages: [], status: "running", main: { status: "running", workingLabel: "Reading" }, subagents: [] };
    const next = core.mergeChat(only, woken, only.rev);
    assert.equal(next.mainBusy, true);
    assert.equal(next.workingLabel, "Reading");
    assert.deepEqual(next.subagents, []);
  });

  it("shows one box for an older server, which has no main", () => {
    const busy = core.mergeChat(undefined, { ...base, status: "running", workingLabel: "Working" }, "");
    assert.equal(busy.mainBusy, true);
    assert.deepEqual(busy.subagents, []);
    assert.equal(core.mergeChat(undefined, { ...base, status: "idle" }, "").mainBusy, false);
  });

  it("keeps whose subagent a thread is when an event leaves it out", () => {
    const opened = { ...base, status: "running", parent: { sessionId: "p", title: "Trip" }, subagent: { title: "Find hotels" } };
    const copy = core.mergeChat(undefined, opened, "");
    const next = core.mergeChat(copy, { rev: "aa.2.1-x", keep: 0, messages: [{ role: "assistant", content: "a" }], status: "idle" }, copy.rev);
    assert.equal(next.parent.sessionId, "p");
    assert.equal(next.title, "Find hotels");
  });
});

describe("where the boxes of ended subagents stand", () => {
  const said = { role: "assistant", content: "ok" };
  const ended = (...ids) => ({ subagentResults: ids.map((sessionId) => ({ sessionId, title: sessionId, status: "completed" })) });
  const place = (list, ...working) => {
    const { rows, tail } = placeResults(list, working.map((sessionId) => ({ sessionId })));
    const ids = (results) => results.map((r) => r.sessionId);
    return { rows: [...rows].map(([at, results]) => [at, ids(results)]), tail: ids(tail) };
  };

  it("keeps the newest ones with the working boxes until a message comes after them", () => {
    assert.deepEqual(place([said, ended("a"), ended("b", "c")], "d"), { rows: [], tail: ["a", "b", "c"] });
    assert.deepEqual(place([said, ended("a"), ended("b"), said]), { rows: [[1, ["a", "b"]]], tail: [] });
    assert.deepEqual(place([ended("a"), said, ended("b")]), { rows: [[0, ["a"]]], tail: ["b"] });
    assert.deepEqual(place([ended("a"), { ...said, queued: true }]), { rows: [], tail: ["a"] });
  });

  it("draws a subagent once, at its latest result, and not while it works", () => {
    assert.deepEqual(place([ended("a", "b"), said, ended("a"), said]), { rows: [[2, ["a"]], [0, ["b"]]].reverse(), tail: [] });
    assert.deepEqual(place([ended("a"), said, ended("b")], "a", "b"), { rows: [], tail: [] });
    assert.deepEqual(place([said]), { rows: [], tail: [] });
  });
});

describe("the web chat's copy of the list", () => {
  it("matches the server when events are lost or come twice", async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const pick = random(seed);
      const key = { email: "a@example.com", workspace: "", origin: "" };
      let rows = [0, 1, 2, 3].map((i) => ({ sessionId: `s${i}`, title: "t", working: false }));
      let drafts = [];
      const events = [];
      const sync = createChatListSync({
        load: async () => structuredClone({ chats: rows, drafts, sessionId: "" }),
        listening: () => true,
        send: (_key, payload) => events.push(payload),
        delayMs: 0,
      });
      const list = { cursor: "", rows: new Map(), drafts: [] };
      core.mergeList(list, await sync.read(key, ""));
      for (let step = 0; step < 12; step++) {
        const what = pick(4);
        if (what === 0) rows = [...rows, { sessionId: `n${step}`, title: "new", working: true }];
        else if (what === 1) rows = rows.filter((_, i) => i !== pick(rows.length));
        else if (what === 2) rows = rows.map((r, i) => (i ? r : { ...r, title: `t${step}`, working: !r.working }));
        else drafts = [{ id: `d${step}`, text: "x" }];
        const cursor = list.cursor;
        const data = await sync.read(key, cursor);
        const event = { ...data, base: cursor };
        if (!pick(3)) continue;
        for (let twice = 0; twice < 2; twice++) {
          if (core.listEventStep(list, event) === "apply") assert.equal(core.mergeList(list, event), true);
        }
      }
      core.mergeList(list, await sync.read(key, list.cursor));
      const sorted = (all) => [...all].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      assert.deepEqual(sorted(list.rows.values()), sorted(rows), `seed ${seed}`);
      assert.deepEqual(list.drafts, drafts, `seed ${seed}`);
    }
  });

  it("does not let an older answer undo a newer event", () => {
    const list = { cursor: "aa.7", rows: new Map([["s1", { sessionId: "s1", working: false }]]), drafts: [] };
    const old = { cursor: "aa.6", snapshot: false, chats: [{ sessionId: "s1", working: true }], removed: [] };
    assert.equal(core.mergeList(list, old), false);
    assert.equal(list.rows.get("s1").working, false);
    assert.equal(core.listEventStep(list, { cursor: "aa.9", base: "aa.8" }), "read");
    assert.equal(core.listEventStep(list, { cursor: "bb.1", base: "bb.0" }), "read");
    assert.equal(core.listEventStep(list, { cursor: "aa.8", base: "aa.7", reload: true }), "read");
  });

  it("reads a list from a server that has no cursor", () => {
    const list = { cursor: "aa.7", rows: new Map([["gone", { sessionId: "gone" }]]), drafts: [] };
    assert.equal(core.mergeList(list, { chats: [{ sessionId: "s1" }], drafts: [] }), true);
    assert.deepEqual([...list.rows.keys()], ["s1"]);
    assert.equal(list.cursor, "");
  });
});

describe("finding a sent message in the server's list", () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  const at = (ms) => new Date(now + ms).toISOString();

  it("does not take older same words for a send made with no copy here", () => {
    const old = [
      { role: "user", content: "ok", at: at(-60_000) },
      { role: "assistant", content: "done", at: at(-50_000) },
    ];
    const msg = { content: "ok", serverBase: null, sentAt: now };
    assert.equal(landedAt(old, msg), -1);
    assert.equal(landedAt([...old, { role: "user", content: "ok", at: at(300) }], msg), 2);
    assert.equal(landedAt([...old, { role: "user", content: "ok", queued: true }], msg), 2);
    // A row with no time cannot be shown to be this one.
    assert.equal(landedAt([{ role: "user", content: "ok" }], msg), -1);
  });

  it("looks only past the rows this page already had", () => {
    const rows = [
      { role: "user", content: "ok" },
      { role: "assistant", content: "done" },
      { role: "user", content: " ok " },
    ];
    assert.equal(landedAt(rows, { content: "ok", serverBase: 2 }), 2);
    assert.equal(landedAt(rows.slice(0, 2), { content: "ok", serverBase: 2 }), -1);
    assert.equal(landedAt(rows, { content: "ok", serverBase: 0 }, new Set([0])), 2);
  });

  it("does not take a queued row for a message that goes ahead of the queue", () => {
    const rows = [
      { role: "user", content: "long job" },
      { role: "user", content: "next", queued: true },
    ];
    assert.equal(landedAt(rows, { content: "next", serverBase: 1, ahead: true }), -1);
    assert.equal(landedAt(rows, { content: "next", serverBase: 1 }), 1);
  });
});
