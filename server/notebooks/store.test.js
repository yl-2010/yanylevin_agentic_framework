import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { tileKeysForBbox } from "./paths.js";
import { computeBbox, NotebookError, NotebookStore } from "./store.js";

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T12:00:00Z");

function stroke(id, x, y) {
  return {
    id,
    type: "stroke",
    ink: "pen",
    color: "#000",
    width: 2,
    pts: [
      [x, y, 0.5],
      [x + 50, y + 20, 0.6],
    ],
  };
}

function textBox(id, text, x = 16, y = 16) {
  return { id, type: "text", text, x, y, w: 160, h: 28 };
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function without(obj, ...keys) {
  const copy = { ...obj };
  for (const key of keys) delete copy[key];
  return copy;
}

function clientView(stored, input) {
  const copy = without(stored, "rev", "by", "updated", "z");
  if (!Object.prototype.hasOwnProperty.call(input, "bbox")) delete copy.bbox;
  return copy;
}

function allObjects(got) {
  const out = [];
  for (const tile of Object.values(got.tiles)) out.push(...(tile.objects || []));
  return out;
}

function shiftStroke(obj, dx) {
  return {
    id: obj.id,
    type: "stroke",
    ink: obj.ink,
    color: obj.color,
    width: obj.width,
    pts: obj.pts.map(([x, y, p]) => [x + dx, y, p]),
  };
}

async function tempStore() {
  const root = await mkdtemp(join(tmpdir(), "nb-store-"));
  const time = { clock: START };
  const store = new NotebookStore({ root, now: () => new Date(time.clock) });
  return {
    root,
    time,
    store,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function tempPage() {
  const ctx = await tempStore();
  const nb = await ctx.store.createNotebook({ title: "Notes" });
  const sec = await ctx.store.createSection({ notebookId: nb.id });
  const page = await ctx.store.createPage({ sectionId: sec.id });
  return { ...ctx, nb, sec, page, pageId: page.id };
}

async function snapshotFiles(root) {
  const out = new Map();
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) out.set(path, await readFile(path));
    }
  }
  await walk(root);
  return out;
}

function assertSameBytes(before, after) {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  for (const [path, bytes] of before) assert.equal(after.get(path).equals(bytes), true, path);
}

async function journalSnapshot(dir) {
  const journal = join(dir, "journal");
  let names = [];
  try {
    names = (await readdir(journal)).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const out = new Map();
  for (const name of names) {
    const path = join(journal, name);
    out.set(name, { bytes: await readFile(path), mtimeMs: (await stat(path)).mtimeMs });
  }
  return out;
}

async function seedThirteen(store, pageId) {
  const ids = Array.from({ length: 13 }, (_, i) => `s${i}`);
  await store.applyOps(pageId, {
    by: "ipad",
    call: "seed",
    ops: ids.map((id, i) => ({ op: "put", object: stroke(id, 20 + (i % 5) * 70, 20 + Math.floor(i / 5) * 70) })),
  });
  const before = new Map((await store.listObjects(pageId)).map((obj) => [obj.id, obj]));
  const moved = ids.slice(0, 10);
  const deleted = ids.slice(10);
  await store.applyOps(pageId, {
    by: "agent:C",
    call: "agent:C",
    ops: [
      ...moved.map((id) => ({ op: "put", object: shiftStroke(before.get(id), 90) })),
      ...deleted.map((id) => ({ op: "del", id })),
    ],
  });
  return { ids, moved, deleted, before };
}

describe("notebook store", () => {
  it("1 round-trips stroke, text, shape, image, and pdf", async () => {
    const ctx = await tempPage();
    try {
      const inputs = [
        stroke("stroke-1", 12, 18),
        textBox("text-1", "hello tile"),
        {
          id: "shape-1",
          type: "shape",
          kind: "arrow",
          points: [
            [20, 80],
            [140, 40],
            [120, 110],
          ],
          stroke: "#111",
          fill: "none",
        },
        { id: "image-1", type: "image", asset: "img-asset", x: 200, y: 30, w: 180, h: 120 },
        { id: "pdf-1", type: "pdf", asset: "pdf-asset", page: 2, x: 420, y: 24, w: 300, h: 400 },
      ];
      const put = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "round",
        ops: inputs.map((object) => ({ op: "put", object })),
      });
      assert.equal(put.ok, true);

      const first = await ctx.store.getPage(ctx.pageId);
      const got = new Map(allObjects(first).map((obj) => [obj.id, obj]));
      assert.equal(got.size, inputs.length);
      for (const input of inputs) {
        const stored = got.get(input.id);
        assert.ok(stored, input.id);
        assert.equal(typeof stored.rev, "number");
        assert.equal(stored.by, "ipad");
        assert.equal(typeof stored.updated, "string");
        assert.equal(typeof stored.z, "string");
        assert.equal(Array.isArray(stored.bbox) && stored.bbox.length === 4, true);
        assert.deepEqual(clientView(stored, input), input);
      }

      const again = new NotebookStore({ root: ctx.root, now: () => new Date(ctx.time.clock) });
      assert.deepEqual(await again.getPage(ctx.pageId), first);
    } finally {
      await ctx.cleanup();
    }
  });

  it("2 returns a stroke that crosses x=2048 once, including from the stub tile", async () => {
    const ctx = await tempPage();
    try {
      const object = {
        id: "cross",
        type: "stroke",
        ink: "pen",
        color: "#000",
        width: 2,
        pts: [
          [1900, 10, 0.5],
          [2100, 40, 0.6],
        ],
      };
      await ctx.store.applyOps(ctx.pageId, { by: "ipad", ops: [{ op: "put", object }] });

      const page = await ctx.store.getPage(ctx.pageId);
      assert.ok(page.tiles["0_0"].objects.some((obj) => obj.id === "cross"));
      assert.equal(page.tiles["1_0"].objects.some((obj) => obj.id === "cross"), false);
      assert.equal(
        page.tiles["1_0"].stubs.some((stub) => stub.id === "cross" && stub.anchor === "0_0"),
        true
      );

      const wide = await ctx.store.readRegion(ctx.pageId, [0, 0, 4096, 200]);
      assert.deepEqual(
        wide.map((obj) => obj.id),
        ["cross"]
      );

      const stubOnly = [2048, 0, 3000, 120];
      assert.deepEqual(tileKeysForBbox(stubOnly), ["1_0"]);
      const viaStub = await ctx.store.readRegion(ctx.pageId, stubOnly);
      assert.deepEqual(
        viaStub.map((obj) => obj.id),
        ["cross"]
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it("3 keeps every stroke from 200 concurrent applyOps and one page rev", async () => {
    const ctx = await tempPage();
    try {
      const jobs = [];
      for (let i = 0; i < 100; i++) {
        jobs.push(
          ctx.store.applyOps(ctx.pageId, {
            by: "ipad",
            clientId: "ipad",
            ops: [{ op: "put", object: stroke(`ipad-${i}`, (i % 10) * 40, Math.floor(i / 10) * 30) }],
          })
        );
        jobs.push(
          ctx.store.applyOps(ctx.pageId, {
            by: "agent:a",
            clientId: "agent-a",
            ops: [{ op: "put", object: stroke(`agent-${i}`, (i % 10) * 40, 400 + Math.floor(i / 10) * 30) }],
          })
        );
      }
      const results = await Promise.all(jobs);
      assert.equal(results.length, 200);
      assert.equal(
        results.every((result) => result.ok),
        true
      );

      const ids = new Set(allObjects(await ctx.store.getPage(ctx.pageId)).map((obj) => obj.id));
      assert.equal(ids.size, 200);
      for (let i = 0; i < 100; i++) {
        assert.equal(ids.has(`ipad-${i}`), true);
        assert.equal(ids.has(`agent-${i}`), true);
      }

      const [left, right] = await Promise.all([ctx.store.getPage(ctx.pageId), ctx.store.getPage(ctx.pageId)]);
      assert.equal(left.page.rev, 200);
      assert.equal(right.page.rev, 200);
    } finally {
      await ctx.cleanup();
    }
  });

  it("4 treats an identical put as a noop and does not append the journal", async () => {
    const ctx = await tempPage();
    try {
      const object = stroke("same", 30, 40);
      const first = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        ops: [{ op: "put", object }],
      });
      const journalPath = join(await ctx.store.pageDir(ctx.pageId), "journal", `${dayKey(ctx.time.clock)}.jsonl`);
      const before = await readFile(journalPath);

      const second = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        ops: [{ op: "put", object }],
      });
      assert.equal(second.ok, true);
      assert.deepEqual(second.noop, ["same"]);
      assert.equal(second.rev, first.rev);
      assert.equal((await ctx.store.getPage(ctx.pageId)).page.rev, first.rev);
      assert.equal((await readFile(journalPath)).equals(before), true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("5 merges a conflict copy, keeps the winner, and files the loser", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        ops: [
          { op: "put", object: textBox("T", "original-text", 20, 20) },
          { op: "put", object: textBox("U", "untouched", 20, 80) },
        ],
      });
      const dir = await ctx.store.pageDir(ctx.pageId);
      const tile = JSON.parse(await readFile(join(dir, "tiles", "0_0.json"), "utf8"));
      const existing = tile.objects.find((obj) => obj.id === "T");
      const old = structuredClone(existing);
      const edited = {
        ...existing,
        text: "copy-text",
        rev: existing.rev + 5,
        updated: "2026-12-01T18:00:00.000Z",
      };
      const fresh = {
        id: "N",
        type: "text",
        text: "brand-new-text",
        x: 360,
        y: 24,
        w: 140,
        h: 32,
        rev: 1,
        by: "ipad",
        updated: "2026-12-01T18:00:00.000Z",
      };
      const copyPath = join(dir, "tiles", "0_0-Mac-Studio.json");
      await writeFile(copyPath, JSON.stringify({ ...tile, objects: [fresh, edited] }));

      const reopened = new NotebookStore({ root: ctx.root, now: () => new Date(ctx.time.clock) });
      const got = await reopened.getPage(ctx.pageId);
      const byId = new Map(allObjects(got).map((obj) => [obj.id, obj]));
      assert.equal(byId.get("N").text, "brand-new-text");
      assert.equal(byId.get("T").text, "copy-text");
      assert.equal(byId.get("U").text, "untouched");

      const conflictDir = join(await reopened.pageDir(ctx.pageId), "conflicts");
      const names = (await readdir(conflictDir)).filter((name) => name.endsWith(".json"));
      assert.equal(names.length, 1);
      const saved = JSON.parse(await readFile(join(conflictDir, names[0]), "utf8"));
      assert.deepEqual(saved, old);
      await assert.rejects(
        () => stat(copyPath),
        (err) => err.code === "ENOENT"
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it("6 keeps the later agent edit and stores the ipad rev in conflicts/T-2.json", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        baseRev: 0,
        ops: [{ op: "put", object: textBox("T", "ipad-1") }],
      });
      const edited = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        baseRev: 1,
        ops: [{ op: "put", object: textBox("T", "ipad-2") }],
      });
      assert.equal(edited.rev, 2);

      const result = await ctx.store.applyOps(ctx.pageId, {
        by: "agent:x",
        baseRev: 1,
        ops: [{ op: "put", object: textBox("T", "agent-3") }],
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.conflicts, [{ id: "T", rev: 2, by: "ipad", file: "conflicts/T-2.json" }]);

      const live = (await ctx.store.getObjects(ctx.pageId, ["T"])).T;
      assert.equal(live.text, "agent-3");
      assert.equal(live.by, "agent:x");
      const saved = JSON.parse(
        await readFile(join(await ctx.store.pageDir(ctx.pageId), "conflicts", "T-2.json"), "utf8")
      );
      assert.equal(saved.text, "ipad-2");
      assert.equal(saved.by, "ipad");
      assert.equal(saved.rev, 2);
    } finally {
      await ctx.cleanup();
    }
  });

  it("7 rejects a stale expectRev without changing the page", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        ops: [{ op: "put", object: textBox("T", "kept") }],
      });
      const before = await ctx.store.getPage(ctx.pageId);
      const stored = (await ctx.store.getObjects(ctx.pageId, ["T"])).T;
      const journalPath = join(await ctx.store.pageDir(ctx.pageId), "journal", `${dayKey(ctx.time.clock)}.jsonl`);
      const journalBefore = await readFile(journalPath);

      const result = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        baseRev: before.page.rev,
        ops: [{ op: "put", object: textBox("T", "rejected"), expectRev: stored.rev + 4 }],
      });
      assert.equal(result.ok, false);
      assert.equal(result.error, "stale");
      assert.equal(result.rev, before.page.rev);
      assert.equal(result.rejected[0].id, "T");
      assert.deepEqual(result.rejected[0].current, stored);
      assert.deepEqual(await ctx.store.getPage(ctx.pageId), before);
      assert.equal((await readFile(journalPath)).equals(journalBefore), true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("8 dry-run reports add, edit, and delete and leaves every file untouched", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "seed",
        ops: [
          { op: "put", object: stroke("A", 10, 10) },
          { op: "put", object: stroke("B", 10, 80) },
        ],
      });
      const stored = await ctx.store.getObjects(ctx.pageId, ["A", "B"]);
      const pageRev = (await ctx.store.getPage(ctx.pageId)).page.rev;
      const added = stroke("C", 10, 160);
      const edited = stroke("A", 80, 10);
      const before = await snapshotFiles(ctx.root);

      const result = await ctx.store.applyOps(ctx.pageId, {
        by: "agent:dry",
        call: "dry",
        dryRun: true,
        ops: [
          { op: "put", object: added },
          { op: "put", object: edited },
          { op: "del", id: "B" },
        ],
      });
      assert.equal(result.ok, true);
      assert.equal(result.dryRun, true);
      assert.equal(result.rev, pageRev);
      assert.equal(result.diff.length, 3);

      const add = result.diff.find((entry) => entry.change === "add");
      const edit = result.diff.find((entry) => entry.change === "edit");
      const del = result.diff.find((entry) => entry.change === "delete");
      const strokeSummary = (obj, rev, by, bbox) => ({
        type: "stroke",
        by,
        rev,
        bbox,
        ink: "pen",
        color: "#000",
        width: 2,
        points: 2,
      });

      assert.equal(add.id, "C");
      assert.equal(add.type, "stroke");
      assert.equal(add.by, "agent:dry");
      assert.deepEqual(add.bbox, computeBbox(added));
      assert.equal(add.before, null);
      assert.deepEqual(add.after, strokeSummary(added, pageRev + 1, "agent:dry", computeBbox(added)));

      assert.equal(edit.id, "A");
      assert.equal(edit.type, "stroke");
      assert.equal(edit.by, "ipad");
      assert.deepEqual(edit.bbox, computeBbox(edited));
      assert.deepEqual(edit.before, strokeSummary(stored.A, stored.A.rev, "ipad", stored.A.bbox));
      assert.deepEqual(edit.after, strokeSummary(edited, pageRev + 1, "agent:dry", computeBbox(edited)));

      assert.equal(del.id, "B");
      assert.equal(del.type, "stroke");
      assert.equal(del.by, "ipad");
      assert.deepEqual(del.bbox, stored.B.bbox);
      assert.equal(del.after, null);
      assert.deepEqual(del.before, strokeSummary(stored.B, stored.B.rev, "ipad", stored.B.bbox));

      assert.equal((await ctx.store.getPage(ctx.pageId)).page.rev, pageRev);
      assertSameBytes(before, await snapshotFiles(ctx.root));
    } finally {
      await ctx.cleanup();
    }
  });

  it("9 undoes a call that moved 10 strokes and deleted 3", async () => {
    const ctx = await tempPage();
    try {
      const { before } = await seedThirteen(ctx.store, ctx.pageId);
      const result = await ctx.store.undo(ctx.pageId, { call: "agent:C" }, { by: "ipad" });
      assert.equal(result.ok, true);
      assert.deepEqual(result.skipped, []);
      const after = await ctx.store.listObjects(ctx.pageId);
      assert.equal(after.length, 13);
      for (const obj of after) {
        assert.deepEqual(without(obj, "rev", "updated"), without(before.get(obj.id), "rev", "updated"));
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it("10 skips a stroke edited after the call and restores the other 12", async () => {
    const ctx = await tempPage();
    try {
      const { ids, before } = await seedThirteen(ctx.store, ctx.pageId);
      const editedId = "s0";
      const tweaked = shiftStroke(before.get(editedId), 400);
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "ipad:tweak",
        ops: [{ op: "put", object: tweaked }],
      });
      const result = await ctx.store.undo(ctx.pageId, { call: "agent:C" }, { by: "ipad" });
      assert.equal(result.ok, true);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].id, editedId);
      assert.equal(result.skipped[0].reason, "changed");

      const after = new Map((await ctx.store.listObjects(ctx.pageId)).map((obj) => [obj.id, obj]));
      assert.equal(after.size, 13);
      let restored = 0;
      for (const id of ids) {
        if (id === editedId) continue;
        assert.deepEqual(without(after.get(id), "rev", "updated"), without(before.get(id), "rev", "updated"));
        restored += 1;
      }
      assert.equal(restored, 12);
      assert.deepEqual(after.get(editedId).pts, tweaked.pts);
    } finally {
      await ctx.cleanup();
    }
  });

  it("11 undoes and redoes a call made 6 days ago", async () => {
    const ctx = await tempPage();
    try {
      ctx.time.clock = START - 6 * DAY;
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "base",
        ops: [{ op: "put", object: textBox("T", "before") }],
      });
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "later",
        ops: [{ op: "put", object: textBox("T", "after") }],
      });
      ctx.time.clock = START;

      const text = async () => (await ctx.store.getObjects(ctx.pageId, ["T"])).T.text;
      assert.equal(await text(), "after");
      const undone = await ctx.store.undo(ctx.pageId, { call: "later" }, { by: "ipad" });
      assert.equal(undone.ok, true);
      assert.equal(await text(), "before");
      const redone = await ctx.store.undo(ctx.pageId, { call: undone.call }, { by: "ipad" });
      assert.equal(redone.ok, true);
      assert.equal(await text(), "after");
    } finally {
      await ctx.cleanup();
    }
  });

  it("12 rejects undo of a call made 8 days ago", async () => {
    const ctx = await tempPage();
    try {
      ctx.time.clock = START - 8 * DAY;
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "ancient",
        ops: [{ op: "put", object: textBox("T", "ancient") }],
      });
      ctx.time.clock = START;
      await assert.rejects(
        () => ctx.store.undo(ctx.pageId, { call: "ancient" }, { by: "ipad" }),
        (err) => {
          assert.ok(err instanceof NotebookError);
          assert.equal(err.code, "call_not_found");
          assert.equal(err.status, 410);
          return true;
        }
      );
      assert.equal((await ctx.store.getObjects(ctx.pageId, ["T"])).T.text, "ancient");
    } finally {
      await ctx.cleanup();
    }
  });

  it("13 prunes journal days older than 7 and does not rewrite the rest", async () => {
    const ctx = await tempPage();
    try {
      for (let i = 0; i < 10; i++) {
        await ctx.store.applyOps(ctx.pageId, {
          by: "ipad",
          call: `d${i}`,
          ops: [{ op: "put", object: stroke(`d${i}`, 12 + i * 24, 16) }],
        });
        if (i < 9) ctx.time.clock += DAY;
      }
      const cutoff = dayKey(ctx.time.clock - 7 * DAY);
      const days = Array.from({ length: 10 }, (_, i) => dayKey(START + i * DAY));
      const kept = days.filter((day) => day >= cutoff).map((day) => `${day}.jsonl`);
      const dropped = days.filter((day) => day < cutoff).map((day) => `${day}.jsonl`);
      const before = await journalSnapshot(await ctx.store.pageDir(ctx.pageId));
      for (const name of kept) assert.ok(before.has(name), name);

      await ctx.store.maintain(ctx.pageId);
      const after = await journalSnapshot(await ctx.store.pageDir(ctx.pageId));
      assert.deepEqual([...after.keys()].sort(), [...kept].sort());
      for (const name of kept) {
        assert.equal(after.get(name).bytes.equals(before.get(name).bytes), true, name);
        assert.equal(after.get(name).mtimeMs, before.get(name).mtimeMs, name);
      }
      for (const name of dropped) assert.equal(after.has(name), false, name);
    } finally {
      await ctx.cleanup();
    }
  });

  it("14 still opens a page after a folder rename and after updateNotebook", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, { by: "ipad", ops: [{ op: "put", object: stroke("s", 8, 8) }] });
      await ctx.store.getPage(ctx.pageId);
      const [folder] = await readdir(ctx.root);
      await rename(join(ctx.root, folder), join(ctx.root, "Finder Rename"));

      const afterRename = await ctx.store.getPage(ctx.pageId);
      assert.equal(afterRename.page.id, ctx.pageId);
      assert.equal(allObjects(afterRename)[0].id, "s");

      const updated = await ctx.store.updateNotebook(ctx.nb.id, { title: "New" });
      assert.equal(updated.title, "New");
      assert.deepEqual(await readdir(ctx.root), ["New"]);
      const afterTitle = await ctx.store.getPage(ctx.pageId);
      assert.equal(afterTitle.page.id, ctx.pageId);
      assert.equal(allObjects(afterTitle)[0].id, "s");
    } finally {
      await ctx.cleanup();
    }
  });

  it("15 keeps escaped titles inside the root and rejects a bad object id", async () => {
    const ctx = await tempStore();
    try {
      const parent = dirname(ctx.root);
      const before = (await readdir(parent)).sort();
      const nb = await ctx.store.createNotebook({ title: "../../evil" });
      const sec = await ctx.store.createSection({ notebookId: nb.id, title: ".." });
      const page = await ctx.store.createPage({ sectionId: sec.id, title: "../../../x" });
      await assert.rejects(
        () =>
          ctx.store.applyOps(page.id, {
            by: "ipad",
            ops: [{ op: "put", object: { ...stroke("ok", 4, 4), id: "../x" } }],
          }),
        (err) => {
          assert.ok(err instanceof NotebookError);
          assert.equal(err.code, "bad_request");
          return true;
        }
      );
      assert.deepEqual((await readdir(parent)).sort(), before);
      assert.deepEqual(await readdir(ctx.root), ["evil"]);
      const pageDir = await ctx.store.pageDir(page.id);
      assert.equal(pageDir.startsWith(ctx.root + sep), true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("16 returns ops since a rev, or reload when the journal was pruned", async () => {
    const ctx = await tempPage();
    try {
      for (let rev = 1; rev <= 3; rev++) {
        await ctx.store.applyOps(ctx.pageId, {
          by: "ipad",
          call: `c${rev}`,
          ops: [{ op: "put", object: stroke(`s${rev}`, 10, rev * 30) }],
        });
      }
      const recent = await ctx.store.opsSince(ctx.pageId, 1);
      assert.notEqual(recent.reload, true);
      assert.deepEqual(
        recent.ops.map((entry) => entry.rev),
        [2, 3]
      );

      ctx.time.clock += 8 * DAY;
      const stale = await ctx.store.opsSince(ctx.pageId, 1);
      assert.equal(stale.reload, true);
      assert.equal(stale.ops, undefined);
      assert.equal(typeof stale.tiles, "object");
      assert.ok(stale.tiles);
      assert.equal(typeof stale.tiles["0_0"], "number");
    } finally {
      await ctx.cleanup();
    }
  });

  it("opsSince still returns an agent write when the journal stat is stale", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "c1",
        ops: [{ op: "put", object: stroke("s1", 10, 10) }],
      });
      await ctx.store.opsSince(ctx.pageId, 0);
      const pageDir = await ctx.store.pageDir(ctx.pageId);
      const journal = join(pageDir, "journal", "2026-12-01.jsonl");
      const before = await readFile(journal);
      await ctx.store.applyOps(ctx.pageId, {
        by: "agent:s",
        call: "agent:1",
        ops: [{ op: "put", object: textBox("t1", "4.8") }],
      });
      await writeFile(journal, before);
      const state = ctx.store.pageCache.get(ctx.pageId);
      const hit = state.journalCache.get("2026-12-01");
      const st = await stat(journal);
      hit.size = st.size;
      hit.mtimeMs = st.mtimeMs;
      const since = await ctx.store.opsSince(ctx.pageId, 1);
      assert.notEqual(since.reload, true);
      assert.ok(since.ops.some((entry) => entry.op.object?.id === "t1"));
    } finally {
      await ctx.cleanup();
    }
  });

  it("a stale tile file does not wipe a stroke still in memory", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "c1",
        ops: [{ op: "put", object: stroke("s1", 10, 10) }],
      });
      const pageDir = await ctx.store.pageDir(ctx.pageId);
      const tilePath = join(pageDir, "tiles", "0_0.json");
      const oldTile = await readFile(tilePath);
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "c2",
        ops: [{ op: "put", object: stroke("s2", 30, 30) }],
      });
      await writeFile(tilePath, oldTile);
      const pagePath = join(pageDir, "page.json");
      await writeFile(pagePath, await readFile(pagePath));
      const ids = allObjects(await ctx.store.getPage(ctx.pageId)).map((obj) => obj.id);
      assert.ok(ids.includes("s1"));
      assert.ok(ids.includes("s2"));
    } finally {
      await ctx.cleanup();
    }
  });

  it("17 lists history newest first, filters agent calls, and flags an undo", async () => {
    const ctx = await tempPage();
    try {
      const calls = [
        { by: "ipad", call: "c-ipad" },
        { by: "agent:alpha", call: "c-alpha" },
        { by: "agent:beta", call: "c-beta" },
      ];
      for (const [i, spec] of calls.entries()) {
        await ctx.store.applyOps(ctx.pageId, {
          by: spec.by,
          call: spec.call,
          ops: [{ op: "put", object: stroke(spec.call, 16, 20 + i * 40) }],
        });
      }
      const history = await ctx.store.history(ctx.pageId);
      assert.deepEqual(
        history.calls.map((call) => call.call),
        ["c-beta", "c-alpha", "c-ipad"]
      );
      assert.equal(
        history.calls.every((call) => call.undone === false),
        true
      );

      const agents = await ctx.store.history(ctx.pageId, { by: "agent:" });
      assert.deepEqual(
        agents.calls.map((call) => call.call),
        ["c-beta", "c-alpha"]
      );
      assert.equal(
        agents.calls.every((call) => call.by.startsWith("agent:")),
        true
      );

      const undone = await ctx.store.undo(ctx.pageId, { call: "c-beta" }, { by: "ipad" });
      const after = await ctx.store.history(ctx.pageId);
      assert.equal(after.calls[0].call, undone.call);
      assert.equal(after.calls.find((call) => call.call === "c-beta").undone, true);
      const filtered = await ctx.store.history(ctx.pageId, { by: "agent:" });
      assert.equal(filtered.calls.find((call) => call.call === "c-beta").undone, true);
      assert.equal(
        filtered.calls.some((call) => call.by === "ipad" || call.call === undone.call),
        false
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it("18 sets a journaled, undoable page background hex", async () => {
    const ctx = await tempPage();
    try {
      const bg = async () => (await ctx.store.getPage(ctx.pageId)).page.background;
      assert.equal(await bg(), "#FFFFFF");

      for (const bad of ["red", "#FFF", "#GGGGGG", "FFFFFF", 0xffffff, { kind: "plain" }]) {
        await assert.rejects(
          () => ctx.store.updatePage(ctx.pageId, { background: bad }, { by: "agent:a" }),
          (err) => err instanceof NotebookError && err.code === "bad_request"
        );
      }
      assert.equal(await bg(), "#FFFFFF");

      const rev0 = (await ctx.store.getPage(ctx.pageId)).page.rev;
      const set = await ctx.store.updatePage(ctx.pageId, { background: "#fdfcf8" }, { by: "agent:a", call: "agent:bg" });
      assert.equal(set.background, "#FDFCF8");
      assert.equal(set.call, "agent:bg");
      assert.equal(await bg(), "#FDFCF8");
      assert.equal((await ctx.store.getPage(ctx.pageId)).page.rev, rev0 + 1);

      const since = await ctx.store.opsSince(ctx.pageId, rev0);
      assert.deepEqual(since.ops.map((o) => o.op), [{ op: "page", set: { background: "#FDFCF8" } }]);
      const hist = await ctx.store.history(ctx.pageId, { by: "agent:a" });
      assert.equal(hist.calls[0].call, "agent:bg");
      assert.equal(hist.calls[0].counts.page, 1);

      const same = await ctx.store.updatePage(ctx.pageId, { background: "#FDFCF8" }, { by: "agent:a" });
      assert.equal(same.call, undefined);
      assert.equal((await ctx.store.getPage(ctx.pageId)).page.rev, rev0 + 1);

      const undone = await ctx.store.undo(ctx.pageId, { call: "agent:bg" }, { by: "ipad" });
      assert.equal(undone.ok, true);
      assert.equal(await bg(), "#FFFFFF");
      await ctx.store.undo(ctx.pageId, { call: undone.call }, { by: "ipad" });
      assert.equal(await bg(), "#FDFCF8");

      await ctx.store.updatePage(ctx.pageId, { background: "#000000" }, { by: "agent:b" });
      const skipped = await ctx.store.undo(ctx.pageId, { call: "agent:bg" }, { by: "ipad" });
      assert.equal(skipped.skipped[0].field, "background");
      assert.equal(skipped.skipped[0].reason, "changed");
      assert.equal(await bg(), "#000000");

      const fresh = new NotebookStore({ root: ctx.root, now: () => new Date(ctx.time.clock) });
      assert.equal((await fresh.getPage(ctx.pageId)).page.background, "#000000");
    } finally {
      await ctx.cleanup();
    }
  });

  it("19 includes the page background when opsSince reloads", async () => {
    const ctx = await tempPage();
    try {
      await ctx.store.updatePage(ctx.pageId, { background: "#112233" }, { by: "ipad" });
      ctx.time.clock += 8 * DAY;
      const stale = await ctx.store.opsSince(ctx.pageId, 0);
      assert.equal(stale.reload, true);
      assert.equal(stale.ops, undefined);
      assert.equal(stale.background, "#112233");
    } finally {
      await ctx.cleanup();
    }
  });

  it("20 omits dissolved agentic ink and drops its points, and a delete leaves the page", async () => {
    const ctx = await tempPage();
    try {
      const pen = stroke("pen", 10, 10);
      const asked = { ...stroke("asked", 80, 80), agentic: "batch-1", faded: true };
      const open = { ...stroke("open", 200, 40), agentic: "batch-2" };
      const saved = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "ipad:ink",
        ops: [
          { op: "put", object: pen },
          { op: "put", object: asked },
          { op: "put", object: open },
        ],
      });
      assert.equal(saved.ok, true);

      const listed = await ctx.store.listObjects(ctx.pageId);
      assert.deepEqual(listed.map((obj) => obj.id).sort(), ["open", "pen"]);
      const faded = (await ctx.store.listObjects(ctx.pageId, { includeFaded: true })).find((obj) => obj.id === "asked");
      assert.equal(faded.faded, true);
      assert.equal(faded.pts, undefined);
      assert.equal(faded.agentic, "batch-1");
      const page = await ctx.store.getPage(ctx.pageId);
      assert.deepEqual(
        (page.page.agentic || []).map((batch) => batch.batch),
        ["batch-2"]
      );
      const stored = allObjects(page).find((obj) => obj.id === "asked");
      assert.equal(stored.pts, undefined);
      assert.deepEqual(allObjects(page).find((obj) => obj.id === "pen").pts, pen.pts);

      const erased = await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "ipad:erase",
        ops: [{ op: "del", id: "open" }],
      });
      assert.equal(erased.ok, true);
      const afterErase = await ctx.store.listObjects(ctx.pageId);
      assert.deepEqual(afterErase.map((obj) => obj.id), ["pen"]);
      const afterPage = await ctx.store.getPage(ctx.pageId);
      assert.equal((afterPage.page.agentic || []).length, 0);
      const tomb = allObjects(afterPage).find((obj) => obj.id === "open");
      assert.equal(tomb.deleted, true);
      assert.equal(tomb.pts, undefined);
      assert.deepEqual(allObjects(afterPage).find((obj) => obj.id === "pen").pts, pen.pts);
    } finally {
      await ctx.cleanup();
    }
  });

  it("21 clears dissolved ink that was already stored with its points", async () => {
    const ctx = await tempPage();
    try {
      const asked = { ...stroke("asked", 80, 80), agentic: "batch-old", faded: true };
      await ctx.store.applyOps(ctx.pageId, {
        by: "ipad",
        call: "ipad:fade",
        ops: [{ op: "put", object: asked }],
      });
      const dir = await ctx.store.pageDir(ctx.pageId);
      const tilePath = join(dir, "tiles", "0_0.json");
      const tile = JSON.parse(await readFile(tilePath, "utf8"));
      const obj = tile.objects.find((row) => row.id === "asked");
      obj.pts = asked.pts;
      await writeFile(tilePath, JSON.stringify(tile));
      const pagePath = join(dir, "page.json");
      const manifest = JSON.parse(await readFile(pagePath, "utf8"));
      manifest.agentic = [{ batch: "batch-old", strokes: ["asked"], bbox: obj.bbox, created: manifest.updated }];
      await writeFile(pagePath, JSON.stringify(manifest));

      const fresh = new NotebookStore({ root: ctx.root, now: () => new Date(ctx.time.clock) });
      const cleared = await fresh.clearDissolvedInk();
      assert.equal(cleared.strokes, 1);
      const again = await fresh.clearDissolvedInk();
      assert.equal(again.strokes, 0);
      const loaded = await fresh.getPage(ctx.pageId);
      const stored = allObjects(loaded).find((row) => row.id === "asked");
      assert.equal(stored.faded, true);
      assert.equal(stored.pts, undefined);
      assert.equal((loaded.page.agentic || []).length, 0);
    } finally {
      await ctx.cleanup();
    }
  });
});
