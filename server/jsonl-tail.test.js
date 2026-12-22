import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonlTail, readJsonlFromEnd } from "./jsonl-tail.js";

async function setup(names = ["a.jsonl"]) {
  const dir = await mkdtemp(join(tmpdir(), "jsonl-tail-"));
  const paths = names.map((name) => join(dir, name));
  const tail = createJsonlTail(() => paths);
  const read = async () => {
    /** @type {string[]} */
    const lines = [];
    let resets = 0;
    await tail.read({ onLine: (line) => lines.push(line), onReset: () => (resets += 1) });
    return { lines, resets };
  };
  return { paths, read };
}

describe("jsonl tail", () => {
  it("hands over only the lines added since the last read", async () => {
    const { paths, read } = await setup();
    assert.deepEqual(await read(), { lines: [], resets: 0 });
    await writeFile(paths[0], "1\n2\n");
    assert.deepEqual(await read(), { lines: ["1", "2"], resets: 0 });
    assert.deepEqual(await read(), { lines: [], resets: 0 });
    await appendFile(paths[0], "3\n");
    assert.deepEqual(await read(), { lines: ["3"], resets: 0 });
  });

  it("repeats an unfinished last line once it is whole", async () => {
    const { paths, read } = await setup();
    await writeFile(paths[0], '1\n{"a":');
    assert.deepEqual((await read()).lines, ["1", '{"a":']);
    await appendFile(paths[0], "2}\n");
    assert.deepEqual((await read()).lines, ['{"a":2}']);
  });

  it("starts over when the file is replaced, cut, rewritten, or removed", async () => {
    const { paths, read } = await setup();
    await writeFile(paths[0], "1\n2\n");
    await read();
    await writeFile(`${paths[0]}.tmp`, "4\n5\n6\n");
    await rename(`${paths[0]}.tmp`, paths[0]);
    assert.deepEqual(await read(), { lines: ["4", "5", "6"], resets: 1 });
    await writeFile(paths[0], "9\n");
    assert.deepEqual(await read(), { lines: ["9"], resets: 1 });
    await writeFile(paths[0], "7\n8\n");
    assert.deepEqual(await read(), { lines: ["7", "8"], resets: 1 });
    await rm(paths[0]);
    assert.deepEqual(await read(), { lines: [], resets: 1 });
  });

  it("keeps its place when OneDrive swaps in an equal file", async () => {
    const { paths, read } = await setup();
    await writeFile(paths[0], "1\n2\n");
    await read();
    await writeFile(`${paths[0]}.tmp`, "1\n2\n3\n");
    await rename(`${paths[0]}.tmp`, paths[0]);
    assert.deepEqual(await read(), { lines: ["3"], resets: 0 });
  });

  it("reads several files in order and splits characters across chunks", async () => {
    const { paths, read } = await setup(["a.jsonl", "b.jsonl"]);
    const wide = "é".repeat(3 * 1024 * 1024);
    await writeFile(paths[0], `x${wide}\nlast\n`);
    await writeFile(paths[1], "b\n");
    const { lines } = await read();
    assert.equal(lines.length, 3);
    assert.equal(lines[0] === `x${wide}`, true);
    assert.deepEqual(lines.slice(1), ["last", "b"]);
  });
});

describe("jsonl from the end", () => {
  it("gives the same lines backwards at any block size, and stops when told", async () => {
    const { paths } = await setup();
    const lines = Array.from({ length: 40 }, (_, i) => `${i}-${"é".repeat(i % 7)}`);
    for (const text of [`${lines.join("\n")}\n`, lines.join("\n"), ""]) {
      await writeFile(paths[0], text);
      for (const block of [1, 2, 5, 16, 65536]) {
        const got = [];
        await readJsonlFromEnd(paths[0], (line) => Boolean(got.push(line)), block);
        assert.deepEqual(got, text ? [...lines].reverse() : []);
      }
    }
    await writeFile(paths[0], `${lines.join("\n")}\n`);
    const last = [];
    await readJsonlFromEnd(paths[0], (line) => last.push(line) < 2, 8);
    assert.deepEqual(last, [lines[39], lines[38]]);
  });
});
