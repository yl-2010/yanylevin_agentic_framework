import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { copyForOverlay, createHomeTreeCache, homeTreeImpact } from "./home-tree-cache.js";

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const read = async (cache, email, opts) => JSON.parse(String((await cache.payload(email, opts)).raw));

describe("what a file change means for the home tree", () => {
  it("skips files the tree never reads", () => {
    for (const rel of [
      ".education/.chat-history/a.json",
      ".education/life-state/2026-01-01.jsonl",
      ".education/health/x.json",
      ".backend/usage/rows.jsonl",
      ".backend/Notebooks/n/s/p/ink.json",
      ".fitness/a/machines/x.json",
      "Some Project/.DS_Store",
    ]) {
      assert.equal(homeTreeImpact(rel), "", rel);
    }
  });

  it("rebuilds for anything it might read, and for a path it does not know", () => {
    for (const rel of [
      null,
      "",
      ".education/.todos/x/todo.json",
      ".education/schedule.json",
      "Some Project/project.json",
      "Some Project/notes.pdf",
      ".backend/Notebooks/n/s/p/page.json",
      "brand-new-folder",
    ]) {
      assert.equal(homeTreeImpact(rel), "tree", String(rel));
    }
    assert.equal(homeTreeImpact(".education/.canvas/snapshot.json"), "canvas");
  });
});

describe("the kept home response", () => {
  let dir;
  let cache;
  let builds;
  let time;
  let files;
  const overlay = { yan: () => false, stamp: async () => "", disk: async () => {}, live: async () => {} };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "home-tree-"));
    mkdirSync(join(dir, ".education", ".chat-history"), { recursive: true });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  async function start(extra = {}) {
    builds = 0;
    time = 1_800_000_000_000;
    files = { title: "one" };
    cache = createHomeTreeCache({
      roots: [dir],
      now: () => time,
      overlay,
      readTree: async (email) => {
        builds += 1;
        return { who: email, todos: [{ id: "a", title: files.title }], classes: [], projects: [], ...extra };
      },
    });
    // The build compares todayKey with the schedule's, so take it from a first try.
    await cache.payload("a@example.com");
    await sleep(700);
    await cache.payload("a@example.com");
    builds = 0;
  }

  it("rebuilds after a write from outside, and not for a chat file", async () => {
    const { scheduleTodayKey } = await import("./home-data.js");
    await start({ todayKey: scheduleTodayKey(undefined, new Date(1_800_000_000_000)) });
    try {
      assert.equal((await read(cache, "a@example.com")).todos[0].title, "one");
      assert.equal(builds, 0);
      writeFileSync(join(dir, ".education", ".chat-history", "x.json"), "{}");
      await sleep(400);
      await cache.payload("a@example.com");
      assert.equal(builds, 0);
      files.title = "two";
      writeFileSync(join(dir, "todo.json"), "{}");
      for (let i = 0; i < 40 && !builds; i += 1) {
        await sleep(50);
        await cache.payload("a@example.com");
      }
      assert.equal((await read(cache, "a@example.com")).todos[0].title, "two");
    } finally {
      cache.close();
    }
  });

  it("keeps accounts apart and rebuilds when told, or after two minutes", async () => {
    const { scheduleTodayKey } = await import("./home-data.js");
    await start({ todayKey: scheduleTodayKey(undefined, new Date(1_800_000_000_000)) });
    try {
      const [a, b] = await Promise.all([read(cache, "a@example.com"), read(cache, "b@example.com")]);
      assert.equal(a.who, "a@example.com");
      assert.equal(b.who, "b@example.com");
      await sleep(400);
      await cache.payload("a@example.com");
      builds = 0;
      cache.invalidate();
      await cache.payload("a@example.com");
      assert.equal(builds, 1);
      time += 121_000;
      await cache.payload("a@example.com");
      assert.equal(builds, 2);
    } finally {
      cache.close();
    }
  });

  it("runs one build at a time during a burst of changes, and never answers with an older tree", async () => {
    let version = 0;
    let running = 0;
    let most = 0;
    let started = 0;
    const burst = createHomeTreeCache({
      roots: [dir],
      overlay,
      readTree: async () => {
        const seen = version;
        started += 1;
        most = Math.max(most, ++running);
        await sleep(30);
        running -= 1;
        if (started === 2) throw new Error("one failed read");
        return { version: seen, todos: [], classes: [], projects: [] };
      },
    });
    try {
      const asked = [];
      for (let i = 0; i < 40; i += 1) {
        version += 1;
        burst.invalidate();
        const wanted = version;
        asked.push(read(burst, "a@example.com").then((got) => assert.ok(got.version >= wanted), (err) => err));
        await sleep(3);
      }
      const failed = (await Promise.all(asked)).filter(Boolean);
      assert.ok(failed.every((err) => err.message === "one failed read"), String(failed[0]));
      assert.ok(failed.length < 40);
      assert.equal(most, 1);
      assert.ok(started < 20, `${started} builds`);
    } finally {
      burst.close();
    }
  });

  it("copies what the Canvas overlay writes on", () => {
    const tree = { todos: [{ id: 1 }], classes: [{ id: "c", todos: [{ id: 2 }] }], projects: [] };
    const copy = copyForOverlay(tree);
    copy.todos[0].grade = "A";
    copy.classes[0].grade = "A";
    copy.classes[0].todos[0].grade = "A";
    assert.deepEqual(tree, { todos: [{ id: 1 }], classes: [{ id: "c", todos: [{ id: 2 }] }], projects: [] });
  });
});
