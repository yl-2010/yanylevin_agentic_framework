import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));

/** Each run writes over 20 MB here, so the folders go when the tests end. */
const homes = [];
after(() => Promise.all(homes.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempHome(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  homes.push(dir);
  return dir;
}

/** Runs in its own process, because the folders are fixed when the modules load. */
async function inHome(home, code) {
  const env = { ...process.env, USAGE_DIR: join(home, "drive"), USAGE_LIVE_DIR: join(home, "live") };
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { cwd: here, env });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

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
    const home = await tempHome("usage-two-");
    await mkdir(join(home, "drive"), { recursive: true });
    const log = (who, runs, size) => `import { logSdkResult } from "./usage-log.js";
      for (let i = 0; i < ${runs}; i++) await logSdkResult({ kind: "agent", prompt: "x".repeat(${size}), always: true, result: { id: "${who}" + i, usage: { inputTokens: 1 } } });
      console.log("true");`;
    await Promise.all([inHome(home, log("a", 150, 90_000)), inHome(home, log("b", 1500, 1)), inHome(home, log("c", 1500, 1))]);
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
    assert.equal(lines.length, 3150);
  });

  it("reads what OneDrive has, and writes only to the live folder", async () => {
    const home = await tempHome("usage-live-");
    const drive = join(home, "drive");
    const live = join(home, "live");
    await mkdir(join(drive, "rows"), { recursive: true });
    await writeFile(join(drive, "rows.jsonl"), '{"id":"sdk:a","n":1}\n');
    await writeFile(join(drive, "rows", "2026-12-20.jsonl"), '{"id":"sdk:b","n":2}\n');
    const before = await run("find", [drive, "-type", "f", "-exec", "shasum", "{}", "+"]);

    const ids = await inHome(
      home,
      `import { logSdkResult, readUsageRows } from "./usage-log.js";
       for (const id of ["a", "b", "c"]) await logSdkResult({ kind: "agent", result: { id, status: "finished" } });
       console.log(JSON.stringify((await readUsageRows()).map((row) => row.id)));`
    );
    assert.deepEqual(ids, ["sdk:a", "sdk:b", "sdk:c"]);

    const after = await run("find", [drive, "-type", "f", "-exec", "shasum", "{}", "+"]);
    assert.equal(after.stdout, before.stdout);
    assert.deepEqual(await readdir(live), ["rows"]);

    const copied = await inHome(
      home,
      `import { copyUsageLive } from "../scripts/onedrive-backend-backup.mjs";
       await copyUsageLive();
       console.log("true");`
    );
    assert.equal(copied, true);
    assert.deepEqual(await readdir(join(drive, "live-copy")), ["rows"]);
  });
});
