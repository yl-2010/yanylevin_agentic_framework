/**
 * Signs in with the real desktop app against an empty, throwaway T3 home, so an
 * app update that moves the code this script reads fails here. Skipped on a
 * machine without the app.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = join(dirname(fileURLToPath(import.meta.url)), "t3-mint-full-access.mjs");
const launcher = join(homedir(), ".t3", "bin", "t3");
const app = existsSync(launcher) ? readFileSync(launcher, "utf8").match(/^app='([^']+)'/m)?.[1] : "";

function mint(home) {
  return run(app, [script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", T3_AGENT_HOME: home, T3CODE_HOME: home },
    timeout: 45_000,
  });
}

describe("t3 full-access mint", { skip: app && existsSync(app) ? false : "needs the T3 desktop app" }, () => {
  it("prints one full-access token and stores its session, also while the database is locked for a moment", async () => {
    const home = await mkdtemp(join(tmpdir(), "t3-mint-"));
    try {
      await mkdir(join(home, "userdata"));
      const { stdout } = await mint(home);
      const lines = stdout.trim().split("\n");
      assert.equal(lines.length, 1);
      const { token, exp } = JSON.parse(lines[0]);
      const claims = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
      assert.equal(claims.rtc, "full-access");
      assert.ok(exp > Date.now() + 24 * 60 * 60 * 1000);

      const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
      try {
        const sessions = () => db.prepare("SELECT count(*) AS n FROM auth_sessions").get().n;
        assert.equal(sessions(), 1);
        // T3 itself waits 5 seconds for a lock, so hold it for longer than that.
        db.exec("BEGIN IMMEDIATE");
        const second = mint(home);
        await new Promise((resolve) => setTimeout(resolve, 7000));
        db.exec("COMMIT");
        assert.match((await second).stdout, /"token"/);
        assert.equal(sessions(), 2);
      } finally {
        db.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
