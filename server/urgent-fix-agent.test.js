import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promptWithSkills } from "./job-prompt.js";

const dir = await mkdtemp(join(tmpdir(), "urgent-fix-"));
process.env.URGENT_FIX_DIR = dir;
const { buildUrgentFixPrompt, DEFAULT_URGENT_FIX_HM, fixDeadline, fixReportPath, MAX_RUNS, nextFixStep, readFixReport, urgentFixHm } =
  await import("./urgent-fix-agent.js");
after(() => rm(dir, { recursive: true, force: true }));

const day = { dateKey: "2026-01-30", timezone: "America/Los_Angeles" };
const at = (hm) => Date.parse(`2026-01-30T${hm}:00-08:00`);

describe("urgent fix", () => {
  it("runs after the 03:00 jobs and before the briefing", () => {
    assert.equal(DEFAULT_URGENT_FIX_HM, "03:15");
    assert.equal(urgentFixHm({ urgentFixLocalTime: "03:20" }), "03:20");
  });

  it("stops five minutes before the briefing, and gives a late run time", () => {
    const meta = { compileLocalTime: "04:30" };
    assert.equal(fixDeadline({ meta, ...day, now: at("03:15") }), at("04:25"));
    assert.equal(fixDeadline({ meta, ...day, now: at("04:30") }), at("04:55"));
    assert.equal(fixDeadline({ meta, ...day, now: at("05:00"), minutes: 150 }), at("07:30"));
  });

  it("runs one time a night, waits for a run that is going, and takes a late failure", () => {
    const step = (state, more = {}) => nextFixStep(state, { dateKey: day.dateKey, reported: false, now: at("03:30"), ...more });
    const state = { dateKey: day.dateKey, threadId: "t", runs: 1, deadline: new Date(at("04:25")).toISOString() };
    assert.equal(step(null), "start");
    assert.equal(step({ ...state, dateKey: "2026-01-29", status: "done" }), "start");
    assert.equal(step({ ...state, status: "running" }), "resume");
    assert.equal(step({ ...state, status: "running" }, { now: at("04:40") }), "start", "it died with no report");
    assert.equal(step({ ...state, status: "running" }, { now: at("04:40"), reported: true }), "done");
    assert.equal(step({ ...state, status: "done" }, { reported: true }), "done");
    assert.equal(step({ ...state, status: "failed" }), "start");
    assert.equal(step({ ...state, status: "failed", runs: 2 }), "done");
    assert.equal(step({ ...state, status: "done" }, { reported: true, about: "It broke." }), "start");
    assert.equal(step({ ...state, status: "done", runs: MAX_RUNS }, { reported: true, about: "It broke." }), "done");
    assert.equal(step({ ...state, status: "done" }, { reported: true, force: true }), "start");
  });

  it("reads only a whole report", async () => {
    assert.equal(await readFixReport(day.dateKey), null);
    await writeFile(fixReportPath(day.dateKey), '{ "fixed": [] }');
    assert.equal(await readFixReport(day.dateKey), null);
    await writeFile(fixReportPath(day.dateKey), '{ "fixed": [], "open": [] }');
    assert.deepEqual(await readFixReport(day.dateKey), { fixed: [], open: [] });
  });

  it("tells the agent when to stop, what counts, and what to leave for Yan", () => {
    const prompt = buildUrgentFixPrompt({ ...day, stopAt: "4:22 AM", about: "The packet failed", again: true });
    assert.match(prompt, /Stop by 4:22 AM/);
    assert.match(prompt, /2026-01-30\.json/);
    assert.match(prompt, /Last night's report: .*2026-01-29\.json/);
    assert.match(prompt, /only about what just broke: The packet failed/);
    assert.match(prompt, /Keep what is in it/);
    const rules = promptWithSkills(buildUrgentFixPrompt({ ...day, stopAt: "4:22 AM" }));
    assert.match(rules, /someone's scheduled agent/);
    assert.match(rules, /estore repo/);
    assert.match(rules, /A message, a mail, or a post to anyone/);
    assert.match(rules, /Deleting, restoring, or overwriting his files/);
    assert.match(rules, /A force-push/);
    assert.match(rules, /A hard restart of the agent worker/);
    assert.match(rules, /It is fixed when you saw it work/);
    assert.doesNotMatch(rules, /only about what just broke/);
  });
});
