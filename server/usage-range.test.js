import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import usageRange from "../usage/range.js";

const dir = await mkdtemp(join(tmpdir(), "usage-range-"));
process.env.CLAUDE_USAGE_DIR = dir;
const { createClaudeUsage, mountClaudeUsage } = await import("./claude-usage.js");
const { RANGE_TEXT_MAX, rangeFromWords, rangePrompt, readRange, UnreadableRange } = await import("./usage-range.js");
after(() => rm(dir, { recursive: true, force: true }));

const at = usageRange.parseClock;
const NOW = at("2026-12-28T19:12");
const WEEK = { from: at("2026-12-22"), to: at("2026-12-29") };
const reply = (from, to) => JSON.stringify({ from, to });

test("days are whole, times are to the minute, and now has no end", () => {
  assert.deepEqual(readRange(reply("2026-12-01", "2026-12-15"), NOW), { from: at("2026-12-01"), until: at("2026-12-16") });
  assert.deepEqual(readRange(reply("2026-12-22", "2026-12-22"), NOW), { from: at("2026-12-22"), until: at("2026-12-23") });
  assert.deepEqual(readRange(reply("2026-12-08T00:00", "2026-12-15T00:00"), NOW), { from: at("2026-12-08"), until: at("2026-12-15") });
  assert.deepEqual(readRange(reply("2026-12-27T12:00", "2026-12-27T23:59"), NOW), { from: at("2026-12-27T12:00"), until: at("2026-12-28") });
  assert.deepEqual(readRange(reply("2026-11-26", "now"), NOW), { from: at("2026-11-26"), until: null });
});

test("a day or a week still going on keeps its end, and the page stops it at now", () => {
  const range = readRange(reply("2026-12-28", "2026-12-28"), NOW);
  assert.equal(range.until, at("2026-12-29"));
  assert.ok(usageRange.openAt(range, NOW));
});

test("JSON inside a fence or a sentence still counts", () => {
  const want = { from: at("2026-12-01"), until: null };
  assert.deepEqual(readRange("```json\n" + reply("2026-12-01", "now") + "\n```", NOW), want);
  assert.deepEqual(readRange(`Here you go: ${reply("2026-12-01", " Now ")} Enjoy!`, NOW), want);
});

test("anything else is refused", () => {
  const bad = [
    "", null, "I can't help with that.", "{", "{}", "[]", '{"from": 2026, "to": 2027}',
    '{"from": null, "to": null}', '{"from": "2026-12-01"}', '{"from": "2026-12-01", "to": null}',
    reply("2026-02-30", "now"), reply("2026-12-01", "2026-12-32"), reply("2026-12-01", "2026-12-32T23:59"),
    reply("2026-12-15", "2026-12-01"), reply("2026-12-15T10:00", "2026-12-15T10:00"),
    reply("December 1", "December 5"), reply("2026-12-01T00:00Z", "now"), reply("now", "now"), reply("0001-01-01", "now"),
    `${reply("2026-12-01", "now")} or ${reply("2026-12-02", "now")}`,
  ];
  for (const text of bad) assert.throws(() => readRange(text, NOW), UnreadableRange, String(text));
  assert.throws(() => readRange(reply("2027-01-01", "2027-01-02"), NOW), /hasn't happened/);
});

test("Haiku gets the clock, the usage weeks and the words apart from the instructions", async () => {
  let asked;
  const ask = async (question) => ((asked = question), reply("2026-12-01", "now"));
  await rangeFromWords({ text: `  since\n ${"x".repeat(500)}`, person: "Yan", week: WEEK, firstAt: at("2026-12-21T15:49"), now: NOW, ask });
  assert.equal(asked.text.length, RANGE_TEXT_MAX);
  assert.ok(asked.text.startsWith("since x"));
  assert.ok(!asked.system.includes("xxx"));
  assert.match(asked.system, /Now: Monday, 2026-12-28T19:12/);
  assert.match(asked.system, /America\/Los_Angeles/);
  assert.match(asked.system, /this usage week: 2026-12-22T00:00 to 2026-12-29T00:00/);
  assert.match(asked.system, /2 usage weeks ago: 2026-12-08T00:00 to 2026-12-15T00:00/);
  assert.match(asked.system, /Oldest data: 2026-12-21/);
  await assert.rejects(rangeFromWords({ text: "  ", person: "Yan", week: WEEK, firstAt: null, now: NOW, ask: () => assert.fail("asked") }), UnreadableRange);
});

test("the prompt holds up before the first reading and the first use", () => {
  const text = rangePrompt({ now: NOW, week: null, firstAt: null });
  assert.match(text, /reset time is not known/);
  assert.match(text, /none yet/);
});

test("the calendar comes from the stored reading and the oldest call", async () => {
  const usage = createClaudeUsage(dir);
  const resetsAt = new Date(WEEK.to).toISOString();
  const call = (id, clock) => ({ t: "call", id, at: new Date(at(clock)).toISOString(), session: "s", prompt: "p", model: "claude-haiku-5-5", in: 1, out: 1, read: 0, w5: 0, w1: 0 });
  assert.deepEqual(await usage.calendar(NOW), { now: NOW, week: null, firstAt: null });
  await usage.ingest({
    rows: [call("b", "2026-12-23"), call("a", "2026-12-21T15:49")],
    reading: { at: new Date(NOW).toISOString(), limits: [{ kind: "weekly_all", group: "weekly", scope: "", percent: 9, resetsAt }] },
  });
  assert.deepEqual(await usage.calendar(NOW), { now: NOW, week: WEEK, firstAt: at("2026-12-21T15:49") });
});

test("the endpoint has the page's own gate and says what went wrong", async () => {
  const routes = new Map();
  const app = { get: (path, ...stack) => routes.set(`GET ${path}`, stack), post: (path, ...stack) => routes.set(`POST ${path}`, stack) };
  const reader = () => {};
  let readWords = async () => ({ from: 1, until: null });
  mountClaudeUsage(app, { reader, tokenOk: () => false, readWords: (opts) => readWords(opts) });
  const [gate, handle] = routes.get("POST /api/usage/claude/range");
  assert.equal(gate, reader);
  assert.equal(gate, routes.get("GET /api/usage/claude")[0]);

  const post = async (body) => {
    const got = { status: 200, body: null };
    const res = { setHeader() {}, status: (code) => ((got.status = code), res), json: (value) => (got.body = value) };
    await handle({ path: "/api/usage/claude/range", body, user: { email: "you@example.com" } }, res);
    return got;
  };
  assert.deepEqual(await post({ text: "all" }), { status: 200, body: { ok: true, from: 1, until: null } });
  readWords = async ({ text }) => readRange(text, NOW);
  assert.equal((await post(undefined)).status, 422);
  readWords = async () => { throw new Error("claude exited 1: secret detail"); };
  const quiet = console.error;
  console.error = () => {};
  const failed = await post({ text: "all" }).finally(() => (console.error = quiet));
  assert.deepEqual(failed, { status: 502, body: { ok: false, error: "Haiku didn't answer" } });
});
