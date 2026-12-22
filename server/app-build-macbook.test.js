import http from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

const OLD = "a".repeat(64);
const NEW = "b".repeat(64);
let home;
let shared;
let copy;
let server;
let accepted;
let seen;
let post;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "yl-app-build-"));
  shared = join(home, "shared-token");
  copy = join(home, "Library", "Application Support", "yanylevin", "app-build-token");
  server = http.createServer((req, res) => {
    const bearer = String(req.headers.authorization || "").replace("Bearer ", "");
    seen.push(bearer);
    req.resume();
    res.writeHead(bearer === accepted ? 200 : 403).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.HOME = home;
  process.env.APP_BUILD_TOKEN_PATH = shared;
  process.env.APP_BUILD_API = `http://127.0.0.1:${server.address().port}`;
  ({ post } = await import("./app-build-macbook.js"));
});

after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

beforeEach(async () => {
  seen = [];
  accepted = OLD;
  await writeFile(shared, `${OLD}\n`);
  await rm(copy, { force: true });
});

describe("the MacBook's own token copy", () => {
  it("is made on the first post, and only its owner can read it", async () => {
    await post("/x", {});
    assert.equal((await readFile(copy, "utf8")).trim(), OLD);
    assert.equal((await stat(copy)).mode & 0o777, 0o600);
  });

  it("is enough on its own when the shared file cannot be read", async () => {
    await post("/x", {});
    await rm(shared);
    await post("/x", {});
    assert.deepEqual(seen, [OLD, OLD]);
  });

  it("is updated when the server refuses the old token", async () => {
    await post("/x", {});
    accepted = NEW;
    await writeFile(shared, `${NEW}\n`);
    await post("/x", {});
    assert.deepEqual(seen, [OLD, OLD, NEW]);
    assert.equal((await readFile(copy, "utf8")).trim(), NEW);
  });

  it("reports a refusal without sending the same token twice", async () => {
    accepted = NEW;
    await assert.rejects(post("/x", {}), /403/);
    assert.deepEqual(seen, [OLD]);
  });
});
