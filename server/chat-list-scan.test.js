import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { SWEEP_THREAD_MIN, sweepStats } from "./dir-stat-sweep.js";
import {
  chatIndexPath,
  listChatHistory,
  loadChatHistory,
  loadChatLastReadMap,
  markChatHistoryRead,
  patchChatHistoryTitle,
  persistChatHistory,
} from "./home-chat-history.js";

const EMAIL = "someone@example.com";
const OTHER = "another@example.com";
const realHome = process.env.HOME;
/** @type {string} */
let base;
/** Looks like CloudStorage, so the disk index is used. HOME is moved too. */
let root;

const sid = (n) => `synthetic-${String(n).padStart(5, "0")}`;
const chatDir = (email = EMAIL) => join(root, "home", email, ".chat-history");

function chatText(id, title, minute) {
  const at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  return `# Chat ${id}\n\nstarted: ${at}\nupdated: ${at}\ntitle: ${title}\nvisibility: showing\n\n## User  ${at}\n\nhello ${id}\n`;
}

const put = (n, title, email) =>
  writeFile(join(chatDir(email), `${sid(n)}.md`), chatText(sid(n), title, n));
const titles = async (email = EMAIL) =>
  new Map((await listChatHistory({ email, root })).map((row) => [row.sessionId, row.title]));

before(async () => {
  base = await mkdtemp(join(tmpdir(), "chat-list-"));
  process.env.HOME = join(base, "home-dir");
  root = join(base, "Library", "CloudStorage", "OneDrive-Test");
  await mkdir(chatDir(), { recursive: true });
  await mkdir(chatDir(OTHER), { recursive: true });
  for (let n = 0; n < SWEEP_THREAD_MIN + 20; n++) await put(n, `Title ${n}`);
  await put(1, "Private to another", OTHER);
});

after(async () => {
  process.env.HOME = realHome;
  await rm(base, { recursive: true, force: true });
});

describe("chat list scan", () => {
  it("sees files another process added, retitled, renamed, and deleted", async () => {
    assert.equal((await titles()).size, SWEEP_THREAD_MIN + 20);

    await put(900, "Added");
    await put(3, "Retitled");
    await unlink(join(chatDir(), `${sid(4)}.md`));
    await unlink(join(chatDir(), `${sid(5)}.md`));
    await put(905, "Renamed");

    const now = await titles();
    assert.equal(now.get(sid(900)), "Added");
    assert.equal(now.get(sid(3)), "Retitled");
    assert.equal(now.has(sid(4)), false);
    assert.equal(now.has(sid(5)), false);
    assert.equal(now.get(sid(905)), "Renamed");
  });

  it("sees a same-length retitle", async () => {
    await put(7, "Aaaa");
    assert.equal((await titles()).get(sid(7)), "Aaaa");
    await put(7, "Bbbb");
    assert.equal((await titles()).get(sid(7)), "Bbbb");
  });

  it("keeps each person's chats apart", async () => {
    const mine = await titles();
    const theirs = await titles(OTHER);
    assert.deepEqual([...theirs.values()], ["Private to another"]);
    assert.equal([...mine.values()].includes("Private to another"), false);
  });

  it("lists a chat written while another list was running", async () => {
    const early = titles();
    await put(910, "During a scan");
    const [, late] = await Promise.all([early, titles()]);
    assert.equal(late.get(sid(910)), "During a scan");
  });

  it("writes the index only when a row changed", async () => {
    const path = chatIndexPath(chatDir(OTHER));
    await titles(OTHER);
    const first = await stat(path);
    const old = new Date(0);
    await utimes(path, old, old);
    await titles(OTHER);
    await titles(OTHER);
    assert.equal((await stat(path)).mtimeMs, 0);
    assert.ok(first.size > 0);
    assert.ok(JSON.parse(await readFile(path, "utf8")).files[sid(1)]);
  });

  it("marks a file it cannot stat, and keeps the rest", async () => {
    const out = await sweepStats(chatDir(), [`${sid(1)}.md`, "missing.md"]);
    assert.ok(out[0] > 0 && out[1] > 0);
    assert.ok(Number.isNaN(out[2]));
  });
});

describe("overlapping chat writes", () => {
  const line = (i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `line ${i} ${"x".repeat(200)}`,
    at: new Date(1.7e12 + i * 1000).toISOString(),
  });
  const lines = (n) => Array.from({ length: n }, (_, i) => line(i));

  it("keeps the last save whole and keeps a title set in between", async () => {
    for (let n = 2000; n < 2040; n++) {
      const chat = { email: EMAIL, sessionId: sid(n), root };
      await persistChatHistory({ ...chat, title: "First", messages: lines(4) });
      await Promise.all([
        persistChatHistory({ ...chat, messages: lines(6) }),
        patchChatHistoryTitle({ ...chat, title: "A Better Title" }),
        persistChatHistory({ ...chat, messages: lines(40) }),
      ]);
      const loaded = await loadChatHistory(chat);
      assert.equal(loaded?.title, "A Better Title");
      assert.deepEqual(
        loaded?.messages.map((m) => m.content),
        lines(40).map((m) => m.content)
      );
    }
  });

  it("keeps every read mark", async () => {
    const at = "2030-01-01T00:00:00.000Z";
    const ids = Array.from({ length: 50 }, (_, i) => sid(3000 + i));
    await Promise.all(ids.map((sessionId) => markChatHistoryRead({ email: EMAIL, sessionId, root, at })));
    const map = await loadChatLastReadMap({ email: EMAIL, root });
    assert.deepEqual(ids.filter((id) => map[id] !== at), []);
  });

  it("still answers a call with no valid chat", async () => {
    assert.equal(await persistChatHistory({ email: EMAIL, sessionId: "bad", root, messages: lines(1) }), null);
    assert.equal(await patchChatHistoryTitle({ email: "", sessionId: sid(1), root, title: "x" }), null);
  });
});
