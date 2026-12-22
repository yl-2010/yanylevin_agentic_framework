import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));

/** Runs in its own process, because the folders are fixed when the modules load. */
async function inHome(home, code) {
  const env = { ...process.env, USAGE_DIR: join(home, "drive"), USAGE_LIVE_DIR: join(home, "live") };
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { cwd: here, env });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

const line = (id, input, at = "2026-12-20T10:00:00.000Z") =>
  `${JSON.stringify({ id: `bill:${id}`, source: "billing", at, conversationId: id, tokens: { input } })}\n`;

describe("usage files outside OneDrive", () => {
  it("keeps a test run out of the real log", async () => {
    const { USAGE_LIVE_DIR } = await import("./usage-log.js");
    if (!process.env.USAGE_LIVE_DIR) assert.ok(USAGE_LIVE_DIR.startsWith(tmpdir()), USAGE_LIVE_DIR);
    const env = { ...process.env, USAGE_LIVE_DIR: "", NODE_TEST_CONTEXT: "" };
    const code = 'console.log(JSON.stringify((await import("./usage-log.js")).USAGE_LIVE_DIR))';
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { cwd: here, env });
    assert.match(JSON.parse(stdout), /Application Support\/yanylevin\/usage$/);
  });

  it("keeps every line whole when two processes write at once", async () => {
    const home = await mkdtemp(join(tmpdir(), "usage-two-"));
    await mkdir(join(home, "drive"), { recursive: true });
    const big = `import { ingestUsageBatch } from "./usage-log.js";
      for (let i = 0; i < 12; i++) await ingestUsageBatch({ machine: "studio", transcripts: Array.from({ length: 24 }, (_, k) => (
        { conversationId: "t" + i + "-" + k, person: "Yan", repo: "r", kind: "agent", prompt: "x".repeat(70000), at: "2026-12-20T10:00:00.000Z" })) });
      console.log("true");`;
    const small = `import { logSdkResult } from "./usage-log.js";
      for (let i = 0; i < 1500; i++) await logSdkResult({ kind: "agent", conversationId: "s" + i, prompt: "p", always: true, result: { id: "s" + i, usage: { inputTokens: 1 } } });
      console.log("true");`;
    await Promise.all([inHome(home, big), inHome(home, small), inHome(home, small.replaceAll('"s"', '"u"'))]);
    const [name] = await readdir(join(home, "live", "rows"));
    const lines = (await readFile(join(home, "live", "rows", name), "utf8")).trim().split("\n");
    const broken = lines.filter((text) => {
      try {
        return !JSON.parse(text);
      } catch {
        return true;
      }
    });
    assert.equal(broken.length, 0);
    assert.equal(lines.length, 12 * 24 + 3000);
  });

  it("reads what OneDrive has, and writes only to the live folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "usage-live-"));
    const drive = join(home, "drive");
    const live = join(home, "live");
    await mkdir(join(drive, "rows"), { recursive: true });
    await writeFile(join(drive, "rows.jsonl"), line("a", 1) + line("b", 1));
    await writeFile(join(drive, "rows", "2026-12-20.jsonl"), line("a", 2));
    await writeFile(join(drive, "meta.json"), JSON.stringify({ periodStart: "2026-12-01T00:00:00.000Z" }));
    const entry = { person: "Yan", repo: "r", kind: "k", prompt: "p", mtimeMs: 1, project: "p", v: 6 };
    await writeFile(join(drive, "local-index.json"), JSON.stringify({ rows: { a: entry, b: entry } }));
    await writeFile(join(drive, "local-index-delta.jsonl"), `${JSON.stringify({ id: "b", ...entry, repo: "newer" })}\n`);
    const before = await run("find", [drive, "-type", "f", "-exec", "shasum", "{}", "+"]);

    const out = await inHome(
      home,
      `import { ingestUsageBatch as ingestUsage, readUsageRows, resolveRange } from "./usage-log.js";
       import { readLocalIndex, refreshLocalIndex } from "./usage-local.js";
       const bill = (id, inputTokens) => ({ usageEventId: id, conversationId: id, timestamp: Date.parse("2026-12-20T10:00:00Z"), tokens: { input: inputTokens } });
       const range = await resolveRange({ range: "period" }, Date.parse("2026-12-21T00:00:00Z"));
       const first = await ingestUsage({ machine: "studio", billing: [bill("a", 2), bill("b", 5), bill("c", 7)] });
       const again = await ingestUsage({ machine: "studio", billing: [bill("a", 2), bill("b", 5), bill("c", 7)] });
       const same = [...(await readLocalIndex())];
       await refreshLocalIndex({ load: false, fold: true });
       const latest = Object.fromEntries((await readUsageRows()).map((row) => [row.id, row.tokens.input]));
       console.log(JSON.stringify({ range, first, again, latest, same, folded: [...(await readLocalIndex())] }));`
    );
    assert.equal(out.range.from, "2026-12-01T00:00:00.000Z");
    assert.equal(out.first.wrote, 2);
    assert.equal(out.again.wrote, 0);
    assert.deepEqual(out.latest, { "bill:a": 2, "bill:b": 5, "bill:c": 7 });
    assert.equal(out.same.find(([id]) => id === "b")[1].repo, "newer");
    assert.deepEqual(out.folded, out.same);

    const after = await run("find", [drive, "-type", "f", "-exec", "shasum", "{}", "+"]);
    assert.equal(after.stdout, before.stdout);
    assert.deepEqual((await readdir(live)).sort(), ["local-index.json", "meta.json", "rows"]);
    assert.equal(JSON.parse(await readFile(join(live, "meta.json"), "utf8")).periodStart, "2026-12-01T00:00:00.000Z");

    const copied = await inHome(
      home,
      `import { copyUsageLive } from "../scripts/onedrive-backend-backup.mjs";
       await copyUsageLive();
       console.log("true");`
    );
    assert.equal(copied, true);
    assert.deepEqual((await readdir(join(drive, "live-copy"))).sort(), ["local-index.json", "meta.json", "rows"]);
  });
});
