import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIST_EVENT_MAX_BYTES, REMOVED_MAX, createChatListSync } from "./chat-list-sync.js";

const A = { email: "a@example.com", workspace: "", origin: "" };
const B = { email: "b@example.com", workspace: "", origin: "" };
const row = (sessionId, title = sessionId, extra = {}) => ({
  sessionId,
  title,
  updated: "2026-12-01T10:00:00.000Z",
  unread: false,
  working: false,
  ...extra,
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(lists) {
  const sent = [];
  let loads = 0;
  const sync = createChatListSync({
    load: async (key) => {
      loads += 1;
      return structuredClone(lists[key.email]);
    },
    listening: () => true,
    send: (key, payload) => sent.push({ to: key.email, ...payload }),
    delayMs: 5,
  });
  return { sync, sent, loads: () => loads };
}

/** What every client does with a reply or an event. */
function apply(held, reply) {
  const map = new Map(reply.snapshot ? [] : held.map((r) => [r.sessionId, r]));
  for (const sid of reply.removed || []) map.delete(sid);
  for (const r of reply.chats) map.set(r.sessionId, r);
  return [...map.values()].sort((x, y) => x.sessionId.localeCompare(y.sessionId));
}

describe("chat list changes since", () => {
  it("starts with everything, then says nothing changed in a few bytes", async () => {
    const { sync } = setup({ [A.email]: { chats: [row("s1"), row("s2")], drafts: [], sessionId: "s1" } });
    const first = await sync.read(A, "");
    assert.equal(first.snapshot, true);
    assert.equal(first.chats.length, 2);
    assert.deepEqual(first.drafts, []);
    const again = await sync.read(A, first.cursor);
    assert.equal(again.cursor, first.cursor);
    assert.deepEqual([again.snapshot, again.chats, again.removed, again.drafts], [false, [], [], undefined]);
    assert.ok(JSON.stringify(again).length < 200);
  });

  it("sends a renamed, new, or read row, and the id of a deleted one", async () => {
    const lists = {
      [A.email]: { chats: [row("s1", "Old", { unread: true }), row("s2"), row("s3")], drafts: [] },
    };
    const { sync } = setup(lists);
    const first = await sync.read(A, "");
    lists[A.email].chats = [row("s1", "New"), row("s3"), row("s4")];
    const next = await sync.read(A, first.cursor);
    assert.deepEqual(next.chats.map((r) => r.sessionId).sort(), ["s1", "s4"]);
    assert.deepEqual(next.removed, ["s2"]);
    assert.deepEqual(apply(first.chats, next), lists[A.email].chats);
  });

  it("sends a deleted chat that came back", async () => {
    const lists = { [A.email]: { chats: [row("s1"), row("s2")] } };
    const { sync } = setup(lists);
    const first = await sync.read(A, "");
    lists[A.email].chats = [row("s1")];
    const gone = await sync.read(A, first.cursor);
    lists[A.email].chats = [row("s1"), row("s2")];
    const back = await sync.read(A, gone.cursor);
    assert.deepEqual(back.chats.map((r) => r.sessionId), ["s2"]);
    const both = await sync.read(A, first.cursor);
    assert.deepEqual(both.removed, []);
    assert.deepEqual(both.chats.map((r) => r.sessionId), ["s2"]);
  });

  it("sends drafts only when they changed", async () => {
    const lists = { [A.email]: { chats: [row("s1")], drafts: [] } };
    const { sync } = setup(lists);
    const first = await sync.read(A, "");
    lists[A.email].drafts = [{ id: "d1", text: "hi" }];
    const next = await sync.read(A, first.cursor);
    assert.deepEqual(next.drafts, [{ id: "d1", text: "hi" }]);
    assert.equal((await sync.read(A, next.cursor)).drafts, undefined);
  });

  it("asks for a full reload when it cannot answer", async () => {
    const lists = { [A.email]: { chats: [row("s1")] } };
    const before = setup(lists);
    const old = await before.sync.read(A, "");
    const after = setup(lists);
    await after.sync.read(A, "");
    const [epoch] = old.cursor.split(".");
    for (const since of [old.cursor, "junk", undefined, `${epoch}.5`]) {
      assert.equal((await after.sync.read(A, since)).snapshot, true);
    }
    assert.equal((await before.sync.read(A, `${epoch}.99`)).snapshot, true);
  });

  it("reloads a client from before the oldest remembered deletion", async () => {
    const many = Array.from({ length: REMOVED_MAX + 1 }, (_, i) => row(`s${i}`));
    const lists = { [A.email]: { chats: many } };
    const { sync } = setup(lists);
    const first = await sync.read(A, "");
    lists[A.email].chats = [];
    assert.equal((await sync.read(A, first.cursor)).snapshot, true);
  });

  it("keeps two people's lists and cursors apart", async () => {
    const lists = {
      [A.email]: { chats: [row("shared", "T", { unread: true })] },
      [B.email]: { chats: [row("shared", "T")] },
    };
    const { sync, sent } = setup(lists);
    const a = await sync.read(A, "");
    const b = await sync.read(B, "");
    assert.equal(a.chats[0].unread, true);
    assert.equal(b.chats[0].unread, false);
    assert.equal((await sync.read(B, a.cursor)).snapshot, true);
    lists[A.email].chats[0].unread = false;
    sync.poke();
    await wait(30);
    assert.deepEqual(sent.map((e) => e.to), [A.email]);
  });

  it("does not lose its place when a load fails", async () => {
    const lists = { [A.email]: { chats: [row("s1")] } };
    let down = false;
    const sync = createChatListSync({
      load: async () => {
        if (down) throw Object.assign(new Error("worker down"), { status: 503 });
        return structuredClone(lists[A.email]);
      },
    });
    const first = await sync.read(A, "");
    down = true;
    await assert.rejects(sync.read(A, first.cursor), (err) => err.status === 503);
    down = false;
    const next = await sync.read(A, first.cursor);
    assert.deepEqual([next.snapshot, next.chats], [false, []]);
  });

  it("never lets a slow old load undo a newer one", async () => {
    let title = "one";
    const gates = [];
    const sync = createChatListSync({
      load: () => {
        const chats = [row("s1", title)];
        return new Promise((r) => gates.push(() => r({ chats })));
      },
    });
    const first = sync.read(A, "");
    await wait(1);
    title = "two";
    const second = sync.read(A, "");
    const third = sync.read(A, "");
    gates.shift()();
    assert.equal((await first).chats[0].title, "one");
    await wait(1);
    assert.equal(gates.length, 1);
    gates.shift()();
    assert.equal((await second).chats[0].title, "two");
    assert.equal((await third).chats[0].title, "two");
  });
});

describe("chat list events", () => {
  it("sends one event for a change, whoever finds it first", async () => {
    const lists = { [A.email]: { chats: [row("s1"), row("s2")] } };
    const { sync, sent } = setup(lists);
    const first = await sync.read(A, "");
    lists[A.email].chats[0].title = "Renamed";
    const polled = await sync.read(A, first.cursor);
    sync.poke({ email: A.email });
    sync.poke({ email: A.email });
    await wait(30);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].base, first.cursor);
    assert.equal(sent[0].cursor, polled.cursor);
    assert.deepEqual(sent[0].chats.map((r) => r.title), ["Renamed"]);
  });

  it("joins a burst of pokes into one load", async () => {
    const { sync, sent, loads } = setup({ [A.email]: { chats: [row("s1")] } });
    await sync.read(A, "");
    for (let i = 0; i < 20; i++) sync.poke();
    await wait(30);
    assert.equal(loads(), 2);
    assert.equal(sent.length, 0);
  });

  it("names the cursor only when most of a long list changed", async () => {
    const lists = { [A.email]: { chats: Array.from({ length: 400 }, (_, i) => row(`s${i}`, "x".repeat(200))) } };
    const { sync, sent } = setup(lists);
    await sync.read(A, "");
    for (const r of lists[A.email].chats) r.title = "y".repeat(200);
    sync.poke();
    await wait(30);
    assert.equal(sent[0].reload, true);
    assert.equal(sent[0].chats, undefined);
    assert.ok(JSON.stringify(sent[0]).length < LIST_EVENT_MAX_BYTES);
  });
});
