import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_EVENT_MAX_BYTES,
  REV_LOG_MAX,
  chatRevision,
  compareRevision,
  createChatPublisher,
  revisionToken,
} from "./chat-sync.js";

const read = {
  messages: (s) => [
    ...s.messages.map(({ role, content, at }) => ({ role, content, at })),
    ...s.turnQueue.map((t) => ({ role: "user", content: t.bubble, queued: true, queueId: t.queueId })),
  ],
  meta: (s) => ({
    status: s.status,
    workingLabel: s.workingLabel || null,
    queueLength: s.turnQueue.length,
    ...(s.navigate ? { navigate: s.navigate } : {}),
  }),
};
const at = (n) => `2026-12-01T10:00:0${n}.000Z`;
const chat = (...texts) => ({
  status: "idle",
  workingLabel: null,
  messages: texts.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content, at: at(i) })),
  turnQueue: [],
});
const rev = (s) => revisionToken(chatRevision(s, read));
const since = (s, token) => compareRevision(chatRevision(s, read), token);

/** What every client does with a reply or an event. */
const apply = (held, { keep, messages }) => [...held.slice(0, keep), ...messages];

describe("chat revision", () => {
  it("answers unchanged without reading the messages again", () => {
    const s = chat("a", "b");
    const token = rev(s);
    let reads = 0;
    const counting = { ...read, messages: (x) => ((reads += 1), read.messages(x)) };
    assert.deepEqual(compareRevision(chatRevision(s, counting), token), { unchanged: true, keep: 2 });
    assert.equal(reads, 0);
  });

  it("notices every kind of visible change with nobody reporting it", () => {
    const edits = [
      (s) => s.messages.push({ role: "assistant", content: "new", at: at(5) }),
      (s) => (s.messages[1].content = "longer"),
      (s) => (s.messages[1].at = at(9)),
      (s) => (s.messages.length = 1),
      (s) => s.messages.reverse(),
      (s) => (s.messages = [{ role: "user", content: "other", at: at(1) }]),
      (s) => (s.status = "running"),
      (s) => (s.workingLabel = "Reading"),
      (s) => (s.navigate = { id: "n1", view: "home" }),
      (s) => s.turnQueue.push({ bubble: "next", queueId: "q1" }),
    ];
    for (const edit of edits) {
      const s = chat("a", "b");
      const before = rev(s);
      edit(s);
      assert.equal(since(s, before).unchanged, false, String(edit));
      assert.notEqual(rev(s), before);
    }
  });

  it("does not raise the number for a change nobody can see", () => {
    const s = chat("a", "b");
    const before = rev(s);
    s.messages[1].endOfTurn = true;
    s.lastUsedAt = 5;
    s.messages = s.messages.map((m) => ({ ...m }));
    assert.equal(rev(s), before);
  });

  it("gives a client that is behind the right transcript, whatever happened", () => {
    // Fixed seed, so a failure repeats.
    let seed = 7;
    const rand = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const s = chat("a", "b", "c");
    const held = [];
    for (let step = 0; step < 400; step++) {
      const pick = rand(6);
      if (pick === 0) s.messages.push({ role: "user", content: `m${step}`, at: at(1) });
      if (pick === 1 && s.messages.length) s.messages[rand(s.messages.length)].content = `e${step}`;
      if (pick === 2) s.messages.pop();
      if (pick === 3) s.turnQueue.push({ bubble: `q${step}`, queueId: `q${step}` });
      if (pick === 4 && s.turnQueue.length) {
        const turn = s.turnQueue.shift();
        s.messages.push({ role: "user", content: turn.bubble, at: at(2) });
      }
      if (pick === 5) s.status = s.status === "idle" ? "running" : "idle";
      const state = chatRevision(s, read);
      held.push({ token: revisionToken(state), rows: state.rows.slice() });
      const old = held[rand(held.length)];
      const { keep } = compareRevision(state, old.token);
      assert.deepEqual(apply(old.rows, { keep, messages: state.rows.slice(keep) }), read.messages(s));
    }
  });

  it("sends only the tail to a copy from before a restart, by its hash", () => {
    const token = rev(chat("a", "b"));
    const later = chat("a", "b", "c");
    assert.deepEqual(since(later, token), { unchanged: false, keep: 2 });
    assert.deepEqual(since(chat("a", "x", "c"), token), { unchanged: false, keep: 0 });
    assert.deepEqual(since(chat("a"), token), { unchanged: false, keep: 0 });
  });

  it("sends everything for a missing, broken, or future revision", () => {
    const s = chat("a", "b");
    const [epoch] = rev(s).split(".");
    for (const token of [undefined, "", "junk", "1.2.3", `${epoch}.99.9-zzzzzzzzzzzz`, { a: 1 }]) {
      assert.deepEqual(since(s, token), { unchanged: false, keep: 0 });
    }
  });

  it("falls back once the log no longer reaches the client", () => {
    const s = chat("a", "b");
    const token = rev(s);
    for (let i = 0; i < REV_LOG_MAX + 5; i++) {
      s.workingLabel = `step ${i}`;
      rev(s);
    }
    // The hash still proves the messages are the same.
    assert.deepEqual(since(s, token), { unchanged: false, keep: 2 });
    s.messages[0].content = "edited";
    assert.deepEqual(since(s, token), { unchanged: false, keep: 0 });
  });
});

describe("chat events", () => {
  function setup(s) {
    const got = [];
    const pub = createChatPublisher({
      find: (sid) => (sid === "s1" ? s : null),
      revision: (x) => chatRevision(x, read),
      send: (sid, _s, payload) => got.push({ sid, ...payload }),
      delayMs: 5,
    });
    return { got, pub };
  }
  const number = (token) => Number(token.split(".")[1]);

  it("sends one event for one change, however often it is touched", async () => {
    const s = chat("a");
    const { got, pub } = setup(s);
    pub.baseline(s);
    s.messages.push({ role: "assistant", content: "b", at: at(1) });
    pub.touch("s1");
    pub.touch("s1");
    await new Promise((r) => setTimeout(r, 30));
    pub.touch("s1");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(got.length, 1);
    assert.equal(got[0].keep, 1);
    assert.deepEqual(got[0].messages.map((m) => m.content), ["b"]);
  });

  it("says nothing when a chat is only opened", () => {
    const s = chat("a", "b");
    const { got, pub } = setup(s);
    pub.baseline(s);
    pub.flush("s1");
    pub.flush("missing");
    assert.equal(got.length, 0);
  });

  it("covers a client that read a revision between two events", () => {
    const s = chat("a");
    const { got, pub } = setup(s);
    pub.baseline(s);
    s.messages.push({ role: "assistant", content: "b", at: at(1) });
    const state = chatRevision(s, read);
    const polled = { n: state.n, rows: state.rows.slice() };
    s.messages.push({ role: "assistant", content: "c", at: at(2) });
    pub.flush("s1");
    const [event] = got;
    assert.ok(polled.n >= number(event.base) && polled.n < number(event.rev));
    assert.deepEqual(apply(polled.rows, event).map((m) => m.content), ["a", "b", "c"]);
  });

  it("marks the end of a turn once and carries a page to open once", () => {
    const s = chat("a");
    const { got, pub } = setup(s);
    pub.baseline(s);
    s.status = "running";
    pub.flush("s1");
    s.status = "idle";
    s.navigate = { id: "n1", view: "home" };
    pub.flush("s1");
    s.messages.push({ role: "assistant", content: "late", at: at(3) });
    pub.flush("s1");
    assert.deepEqual(got.map((e) => Boolean(e.ended)), [false, true, false]);
    assert.deepEqual(got.map((e) => e.navigate?.id), [undefined, "n1", undefined]);
  });

  it("leaves the messages out of a very large event", () => {
    const s = chat("a");
    const { got, pub } = setup(s);
    pub.baseline(s);
    s.messages.push({ role: "assistant", content: "x".repeat(CHAT_EVENT_MAX_BYTES), at: at(1) });
    pub.flush("s1");
    assert.equal(got[0].messages, undefined);
    assert.equal(got[0].keep, undefined);
    assert.ok(got[0].rev);
  });

  it("sends a chat it never announced whole", () => {
    const s = chat("a", "b");
    const { got, pub } = setup(s);
    pub.flush("s1");
    assert.equal(got[0].keep, 0);
    assert.equal(got[0].messages.length, 2);
  });
});
