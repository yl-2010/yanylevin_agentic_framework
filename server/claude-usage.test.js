import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createClaudeUsage, limitKey } from "./claude-usage.js";

let dir = "";
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "claude-usage-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const NOW = Date.parse("2030-01-10T12:00:00Z");
const RESET = "2030-01-12T08:00:00.000Z";
const ago = (hours) => new Date(NOW - hours * 3600_000).toISOString();
const call = (id, more = {}) => ({
  t: "call", id, at: ago(1), session: "s1", prompt: "p1", model: "claude-opus-5-6", effort: "high", project: "demo", app: "cli",
  in: 1, out: 1_000_000, read: 0, w5: 0, w1: 0, ...more,
});
const reading = (hours, percent) => ({
  at: ago(hours), plan: "Test plan", startedAt: ago(100),
  limits: [
    { kind: "weekly_all", group: "weekly", scope: "", percent, resetsAt: RESET },
    { kind: "weekly_scoped", group: "weekly", scope: "Fable", percent: 0, resetsAt: RESET },
  ],
});
const lines = async (name) => (await readFile(join(dir, name), "utf8")).trim().split("\n");

test("an empty folder answers with nothing, not with zeros for limits", async () => {
  const index = await createClaudeUsage(dir).index({ now: NOW });
  assert.equal(index.reading, null);
  assert.deepEqual(index.events, []);
  assert.equal(index.firstAt, "");
});

test("the same row twice is stored once, and survives a restart", async () => {
  const usage = createClaudeUsage(dir);
  assert.equal((await usage.ingest({ machine: "a", rows: [call("m1")] })).stored, 1);
  assert.equal((await usage.ingest({ machine: "a", rows: [call("m1")] })).stored, 0);
  assert.equal((await createClaudeUsage(dir).ingest({ machine: "a", rows: [call("m1")] })).stored, 0);
  const index = await createClaudeUsage(dir).index({ now: NOW });
  assert.equal(index.events.length, 1);
  assert.equal(index.events[0][10], 20.000004);
});

test("two posts at once cannot both store a row", async () => {
  const usage = createClaudeUsage(dir);
  const done = await Promise.all([usage.ingest({ rows: [call("m1")] }), usage.ingest({ rows: [call("m1")] })]);
  assert.deepEqual(done.map((one) => one.stored), [1, 0]);
});

test("a later count for a message replaces the first, and a resumed chat's copy stays with the first chat", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ rows: [call("m1", { out: 1 })] });
  await usage.ingest({ rows: [call("m1", { out: 9 })] });
  await usage.ingest({ rows: [call("m1", { out: 9, session: "s2", prompt: "p9", at: ago(0) })] });
  const index = await usage.index({ now: NOW });
  assert.deepEqual(index.names.session, ["s1"]);
  assert.equal(index.events.reduce((sum, event) => sum + event[7], 0), 9);
});

test("a limit gets a line when it moves, or after half an hour", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ reading: reading(3, 10) });
  await usage.ingest({ reading: reading(2.9, 10) });
  assert.equal((await lines("limits.jsonl")).length, 1);
  await usage.ingest({ reading: reading(2.8, 11) });
  await usage.ingest({ reading: reading(2, 11) });
  assert.equal((await lines("limits.jsonl")).length, 3);
  const index = await usage.index({ now: NOW });
  assert.equal(index.plan.name, "Test plan");
  assert.equal(index.reading.at, ago(2));
  assert.deepEqual([...new Set(index.history.map((row) => row[1]))], ["weekly_all", "weekly_scoped:Fable"]);
});

test("an older reading never replaces a newer one, and a failure keeps the last reading with its time", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ reading: reading(1, 20) });
  await usage.ingest({ reading: reading(2, 10) });
  await usage.ingest({ limitError: "could not ask" });
  let index = await usage.index({ now: NOW });
  assert.equal(index.reading.limits[0].percent, 20);
  assert.equal(index.reading.at, ago(1));
  assert.equal(index.limitError, "could not ask");
  await usage.ingest({ reading: reading(0.5, 21) });
  index = await usage.index({ now: NOW });
  assert.equal(index.limitError, "");
});

test("sends this week and the last one, from the plan's own reset", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({ reading: reading(1, 20), rows: [call("new"), call("old", { at: ago(24 * 20), session: "s0" })] });
  const index = await usage.index({ now: NOW });
  assert.equal(index.loadedFrom, "2029-12-29T08:00:00.000Z");
  assert.deepEqual(index.names.session, ["s1"]);
  assert.equal(index.firstAt, ago(24 * 20));
  assert.equal((await usage.index({ now: NOW, from: ago(24 * 30) })).names.session.length, 2);
});

test("a chat without a title takes its first prompt, and prompts carry what they used", async () => {
  const usage = createClaudeUsage(dir);
  await usage.ingest({
    rows: [
      { t: "prompt", id: "p1", at: ago(1), session: "s1", text: "fix the\n page" },
      call("m1"), call("m2", { sub: true }),
    ],
  });
  assert.equal((await usage.index({ now: NOW })).titles.s1, "fix the page");
  await usage.ingest({ rows: [{ t: "session", id: "s1", title: "Page fix" }] });
  assert.equal((await usage.index({ now: NOW })).titles.s1, "Page fix");
  const { total, prompts } = await usage.sessionPrompts({ session: "s1" });
  assert.equal(total, 1);
  assert.deepEqual(prompts[0].parts.map((part) => [part.sub, part.calls, part.tokens.output]), [[false, 1, 1e6], [true, 1, 1e6]]);
});


test("keeps only the kinds of row it knows", async () => {
  const usage = createClaudeUsage(dir);
  assert.equal((await usage.ingest({ rows: [{ t: "other", id: "x" }, null, { t: "call" }] })).stored, 0);
  assert.deepEqual((await readdir(dir)).sort(), ["status.json"]);
});

test("a model limit has its own key", () => {
  assert.equal(limitKey({ kind: "weekly_all", scope: "" }), "weekly_all");
  assert.equal(limitKey({ kind: "weekly_scoped", scope: "Fable" }), "weekly_scoped:Fable");
});
