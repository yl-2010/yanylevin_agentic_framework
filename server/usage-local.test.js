import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalIndex, refreshLocalIndex } from "./usage-local.js";
import { readUsageRows, usageRowFiles, usageRowsPathFor } from "./usage-log.js";

const bill = (id) =>
  `${JSON.stringify({ id: `bill:${id}`, source: "billing", conversationId: id })}\n`;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "usage-local-"));
  const dir = join(root, "usage");
  const projectsDir = join(root, "projects");
  await mkdir(join(dir, "rows"), { recursive: true });
  await writeFile(
    join(dir, "local-index.json"),
    JSON.stringify({ rows: { gone: { person: "Yan", repo: "r", kind: "k", prompt: "old", mtimeMs: 1, project: "p", v: 6 } } })
  );
  const transcript = async (id, text) => {
    const folder = join(projectsDir, "empty-window", "agent-transcripts", id);
    await mkdir(folder, { recursive: true });
    const file = join(folder, `${id}.jsonl`);
    await writeFile(file, `${JSON.stringify({ message: { content: text } })}\n`);
    return file;
  };
  const size = (name) => stat(join(dir, name)).then((s) => s.size, () => -1);
  return { dir, projectsDir, transcript, size };
}

describe("usage row files", () => {
  it("reads the old log, then each day, and skips OneDrive conflict copies", async () => {
    const { dir } = await setup();
    await writeFile(join(dir, "rows.jsonl"), '{"id":"a","n":1}\n');
    await writeFile(join(dir, "rows", "2026-12-22.jsonl"), '{"id":"a","n":3}\n{"torn');
    await writeFile(join(dir, "rows", "2026-12-21.jsonl"), '{"id":"a","n":2}\n');
    await writeFile(join(dir, "rows", "2026-12-21 2.jsonl"), '{"id":"a","n":9}\n');
    assert.deepEqual((await readUsageRows(dir)).map((row) => row.n), [1, 2, 3]);
    assert.equal((await usageRowFiles(dir)).length, 3);
    assert.equal(
      usageRowsPathFor(new Date("2026-12-22T01:00:00Z"), dir),
      join(dir, "rows", "2026-12-22.jsonl")
    );
  });
});

describe("local transcript index", () => {
  it("appends new tags and leaves the main index alone", async () => {
    const { dir, projectsDir, transcript, size } = await setup();
    const main = await readFile(join(dir, "local-index.json"), "utf8");
    await writeFile(join(dir, "rows.jsonl"), bill("one"));
    const file = await transcript("one", "first prompt");
    await transcript("unbilled", "not in the feed");
    const map = await refreshLocalIndex({ dir, projectsDir });
    assert.deepEqual([...map.keys()], ["gone", "one"]);
    assert.equal(map.get("one").prompt, "first prompt");
    const delta = await size("local-index-delta.jsonl");
    assert.ok(delta > 0);

    // A longer transcript has the same first prompt, so nothing is written.
    await appendFile(file, '{"more":1}\n');
    await utimes(file, new Date(), new Date(Date.now() + 5000));
    assert.equal(await refreshLocalIndex({ dir, projectsDir, load: false }), null);
    assert.equal(await size("local-index-delta.jsonl"), delta);

    await appendFile(join(dir, "rows", "2026-12-22.jsonl"), bill("two"));
    await transcript("two", "second prompt");
    await refreshLocalIndex({ dir, projectsDir, load: false });
    assert.deepEqual([...(await readLocalIndex(dir)).keys()], ["gone", "one", "two"]);
    assert.equal(await readFile(join(dir, "local-index.json"), "utf8"), main);
  });

  it("folds a large delta into the main index without losing a tag", async () => {
    const { dir, projectsDir, transcript, size } = await setup();
    await writeFile(join(dir, "rows.jsonl"), bill("one") + bill("two"));
    await transcript("one", "first prompt");
    await refreshLocalIndex({ dir, projectsDir, load: false, fold: true });
    await transcript("two", "second prompt");
    await refreshLocalIndex({ dir, projectsDir, load: false, fold: true, deltaMax: 10 });
    assert.equal(await size("local-index-delta.jsonl"), -1);
    const folded = JSON.parse(await readFile(join(dir, "local-index.json"), "utf8")).rows;
    assert.deepEqual(Object.keys(folded), ["gone", "one", "two"]);
    assert.equal(folded.gone.prompt, "old");
    await refreshLocalIndex({ dir, projectsDir, load: false, fold: true, deltaMax: 10 });
    assert.equal(await size("local-index-delta.jsonl"), -1);
  });

  it("does not replace an index it cannot read", async () => {
    const { dir, projectsDir, transcript, size } = await setup();
    await writeFile(join(dir, "rows.jsonl"), bill("one"));
    await transcript("one", "first prompt");
    await writeFile(join(dir, "local-index.json"), '{"rows":{"gone":');
    await assert.rejects(refreshLocalIndex({ dir, projectsDir }), SyntaxError);
    assert.equal(await readFile(join(dir, "local-index.json"), "utf8"), '{"rows":{"gone":');
    assert.equal(await size("local-index-delta.jsonl"), -1);
  });
});
