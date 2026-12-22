import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { noteTurn, readT3Threads } from "./usage-people.js";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "usage-people-"));
  process.env.CLAUDE_USAGE_DIR = dir;
});
afterEach(async () => {
  delete process.env.CLAUDE_USAGE_DIR;
  await rm(dir, { recursive: true, force: true });
});

test("a turn is noted with its thread, person and time, and one with no person is not", async () => {
  await noteTurn({ thread: "t1", person: "Ana", at: Date.parse("2030-01-10T12:00:00Z") });
  await noteTurn({ thread: "t1" });
  await noteTurn({ thread: "", person: "Ana" });
  const [name, ...more] = await readdir(join(dir, "rows"));
  assert.deepEqual(more, []);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "rows", name), "utf8")), {
    t: "turn", id: "t1|2030-01-10T12:00:00.000Z", at: "2030-01-10T12:00:00.000Z", thread: "t1", person: "Ana",
  });
});

test("a turn that names its job is noted with it", async () => {
  await noteTurn({ thread: "t1", person: "Ana", job: "daily-briefing", at: 0 });
  const [name] = await readdir(join(dir, "rows"));
  assert.equal(JSON.parse(await readFile(join(dir, "rows", name), "utf8")).job, "daily-briefing");
});

test("reads the thread behind each Claude session, with what started it", async () => {
  await mkdir(join(dir, "userdata"));
  const db = new DatabaseSync(join(dir, "userdata", "statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, provider_instance_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, created_at TEXT, payload_json TEXT);`);
  const add = (thread, provider, native, lineage) => {
    db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)").run(thread, provider, JSON.stringify({ nativeThreadRef: native && { nativeId: native } }));
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)").run(thread, "2030-01-10T12:00:00Z", JSON.stringify({ lineage }));
  };
  add("a", "claudeAgent", "s-a", { parentThreadId: null, rootThreadId: "a" });
  add("b", "claudeAgent", "s-b", { parentThreadId: "a", rootThreadId: "a" });
  add("c", "cursor", "s-c", {});
  add("d", "claudeAgent", null, {});
  db.close();
  assert.deepEqual(readT3Threads([{ home: "agents", dir }, { home: "own", dir: join(dir, "missing") }]), [
    { t: "thread", id: "s-a", home: "agents", thread: "a", at: "2030-01-10T12:00:00Z" },
    { t: "thread", id: "s-b", home: "agents", thread: "b", at: "2030-01-10T12:00:00Z", parent: "a", root: "a" },
  ]);
});
