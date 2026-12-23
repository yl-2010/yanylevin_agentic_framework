import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_RECAP_MODEL_SPEC,
  BRIEFING_NEWS_MODEL_SPEC,
  BRIEFING_UNSLOP_MODEL_SPEC,
  DEFAULT_COMPILE_HM,
  NEWS_DRAFT_PATH,
  NIGHTLY_STATUS_PATH,
  addDaysToDateKey,
  agentRecapDraftPath,
  buildAgentRecapPrompt,
  buildNewsPrompt,
  buildUnslopPrompt,
  dueHm,
  isoOnDateKey,
  newsDraftPath,
  nextCompileAt,
  prefetchNightlyStatus,
  schedulerWait,
  zonedLocalToUtc,
} from "./daily-briefing-agent.js";
import { promptWithSkills } from "./job-prompt.js";
import { BRAIN_DIR } from "./onedrive-projects.js";

const META = {
  timezone: "America/Chicago",
  compileLocalTime: "06:00",
  dueLocalTime: "07:00",
};

describe("daily briefing schedule", () => {
  it("defaults compile to 06:00", () => {
    assert.equal(DEFAULT_COMPILE_HM, "06:00");
  });

  it("reads due time from meta", () => {
    assert.equal(dueHm(META), "07:00");
    assert.equal(dueHm({}), "07:00");
  });

  it("next compile is 06:00 Chicago before LA switch", () => {
    const when = nextCompileAt(META, new Date("2026-08-16T12:00:00Z"));
    assert.equal(when.toISOString(), "2026-08-17T11:00:00.000Z");
  });
});

describe("isoOnDateKey", () => {
  it("matches calendar date in timezone", () => {
    assert.equal(
      isoOnDateKey("2026-08-22T06:10:35.000Z", "2026-08-22", "America/Chicago"),
      true
    );
    assert.equal(
      isoOnDateKey("2026-08-21T06:10:35.000Z", "2026-08-22", "America/Chicago"),
      false
    );
  });
});

describe("briefing model specs", () => {
  it("news uses Claude Opus 5.6 high", () => {
    assert.equal(BRIEFING_NEWS_MODEL_SPEC.id, "claude-opus-5-6");
    assert.equal(BRIEFING_NEWS_MODEL_SPEC.params.find((p) => p.id === "effort")?.value, "high");
    assert.equal(BRIEFING_NEWS_MODEL_SPEC.params.find((p) => p.id === "fast"), undefined);
  });

  it("agent recap uses claude-sonnet-5-6 with Fast off", () => {
    assert.equal(AGENT_RECAP_MODEL_SPEC.id, "claude-sonnet-5-6");
    assert.deepEqual(AGENT_RECAP_MODEL_SPEC.params, [
      { id: "context", value: "300k" },
      { id: "effort", value: "medium" },
    ]);
  });

  it("unslop uses claude-haiku-5-5 with Fast off", () => {
    assert.equal(BRIEFING_UNSLOP_MODEL_SPEC.id, "claude-haiku-5-5");
    assert.deepEqual(BRIEFING_UNSLOP_MODEL_SPEC.params, [
      { id: "context", value: "300k" },
      { id: "effort", value: "medium" },
    ]);
  });
});

describe("briefing draft paths", () => {
  it("date-keys news and recap drafts", () => {
    assert.equal(
      newsDraftPath("2026-08-26"),
      "/tmp/yanylevin-daily-briefing-news-draft-2026-08-26.json"
    );
    assert.equal(
      agentRecapDraftPath("2026-08-26"),
      "/tmp/yanylevin-daily-briefing-agent-recap-2026-08-26.json"
    );
    assert.equal(newsDraftPath(""), NEWS_DRAFT_PATH);
  });
});

describe("briefing phase prompts", () => {
  it("news phase writes today's dated draft only", () => {
    const prompt = buildNewsPrompt({
      dateKey: "2026-08-22",
      timezone: "America/Chicago",
      force: false,
      dueTime: "07:00",
    });
    const rules = promptWithSkills(prompt);
    assert.match(prompt, /Follow \.cursor\/skills\/daily-news\/SKILL\.md\. Do only the news draft/);
    assert.match(prompt, /news-draft-2026-08-22\.json/);
    assert.match(prompt, /Any other news draft in \/tmp is old/);
    assert.match(prompt, /If that file already exists, stop/);
    assert.match(rules, /Never copy an old capsule/);
    assert.match(rules, /\*\*Never\*\* use anything to the right of it/);
    assert.match(rules, /Never Fox News/);
    assert.match(rules, /Do not write the todo or `taste\.md`, and do not unslop/);
    assert.doesNotMatch(rules, /cloud agent|grok ?bot/i);
  });

  it("agent recap phase references status prefetch and dated recap draft", () => {
    const prompt = buildAgentRecapPrompt({
      dateKey: "2026-08-22",
      timezone: "America/Chicago",
    });
    const rules = promptWithSkills(prompt);
    assert.match(prompt, /Follow \.cursor\/skills\/agent-recap\/SKILL\.md/);
    assert.match(prompt, new RegExp(NIGHTLY_STATUS_PATH.replace(/\//g, "\\/")));
    assert.match(prompt, /agent-recap-2026-08-22\.json/);
    assert.match(rules, /pipelineFinished/);
    assert.match(rules, /lifeState\.issues/);
    assert.match(rules, /healthShortcut\.issues/);
    assert.match(rules, /URGENT/);
    assert.match(rules, /last 7 recaps stays until you check/);
    assert.match(rules, /A quiet night is not a fix/);
    assert.match(rules, /School OneNote signed out/);
    assert.match(rules, /noVote/);
    assert.match(rules, /An old GPS pin is not urgent/);
    assert.match(rules, /no-new-points/);
    assert.match(rules, /`notes\.calendar` was written before actions ran/);
    assert.match(rules, /Before you say an event stayed off the calendar, list that day/);
    assert.doesNotMatch(rules, /cloud agent|grok ?bot/i);
  });

  it("unslop phase merges today's drafts into todo", () => {
    const prompt = buildUnslopPrompt({
      dateKey: "2026-08-22",
      timezone: "America/Chicago",
      force: true,
      dueTime: "07:00",
    });
    const rules = promptWithSkills(prompt);
    assert.match(prompt, /Follow \.cursor\/skills\/daily-news\/assemble\.md/);
    assert.match(prompt, /Unslop skill: .*unslop\/SKILL\.md/);
    assert.match(prompt, /news-draft-2026-08-22\.json/);
    assert.match(prompt, /agent-recap-2026-08-22\.json/);
    assert.match(prompt, /This is a rebuild/);
    assert.match(rules, /keep the vote of any capsule whose id is the same/);
    assert.match(rules, /Keep every URGENT bullet/);
    assert.match(rules, /If the news draft is missing, stop/);
    assert.match(rules, /The recap is first/);
    assert.match(rules, /Do not add an AP Study capsule/);
    assert.match(rules, /"done": false/);
    assert.match(rules, /not a copy of yesterday/);
    assert.match(rules, /taste\.md/);
  });
});

describe("prefetchNightlyStatus", () => {
  it("writes structured agent list to the given path", async (t) => {
    const dateKey = "2026-08-22";
    // Its own file. The real one is what this morning's recap was given.
    const dir = await mkdtemp(join(tmpdir(), "nightly-status-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const outPath = join(dir, "status.json");
    const payload = await prefetchNightlyStatus(dateKey, "America/Chicago", outPath);
    const raw = await readFile(outPath, "utf8");
    const parsed = JSON.parse(raw);

    assert.equal(parsed.dateKey, dateKey);
    assert.equal(parsed.timezone, "America/Chicago");
    assert.equal(parsed.journalKey, addDaysToDateKey(dateKey, -1));
    assert.equal(parsed.journalPath, join(BRAIN_DIR, "journal", "2026-08-21.md"));
    assert.ok(Array.isArray(parsed.agents));
    assert.equal(parsed.agents.length, 10);
    assert.ok(parsed.agents.every((a) => typeof a.name === "string"));
    assert.ok(parsed.agents.every((a) => typeof a.ran === "boolean"));
    assert.ok(parsed.agents.some((a) => a.name === "context-synthesis"));
    assert.ok(parsed.agents.some((a) => a.name === "canvas-sync"));
    assert.ok(parsed.agents.some((a) => a.name === "fact-check"));
    assert.ok(parsed.agents.some((a) => a.name === "life-state-cleanup"));
    assert.ok(parsed.lifeState && typeof parsed.lifeState === "object");
    assert.equal(typeof parsed.lifeState.ok, "boolean");
    assert.ok(Array.isArray(parsed.lifeState.issues));
    assert.ok(parsed.healthShortcut && typeof parsed.healthShortcut === "object");
    assert.equal(typeof parsed.healthShortcut.ok, "boolean");
    assert.ok(Array.isArray(parsed.healthShortcut.issues));
    assert.equal(typeof parsed.pipelineFinished, "boolean");
    assert.ok("pipelinePhase" in parsed);
    assert.ok(parsed.brainNotes && typeof parsed.brainNotes === "object");
    assert.equal(payload.dateKey, dateKey);
  });
});

describe("addDaysToDateKey", () => {
  it("steps calendar days", () => {
    assert.equal(addDaysToDateKey("2026-08-22", -1), "2026-08-21");
  });
});

describe("zonedLocalToUtc", () => {
  it("maps 06:00 Chicago on a summer date", () => {
    const when = zonedLocalToUtc("2026-08-22", "06:00", "America/Chicago");
    assert.equal(when.toISOString(), "2026-08-22T11:00:00.000Z");
  });

  it("keeps the first 1:00 and 1:30 on the fall-back night", () => {
    assert.equal(
      zonedLocalToUtc("2026-11-01", "01:00", "America/Los_Angeles").toISOString(),
      "2026-11-01T08:00:00.000Z"
    );
    assert.equal(
      zonedLocalToUtc("2026-11-01", "01:30", "America/Los_Angeles").toISOString(),
      "2026-11-01T08:30:00.000Z"
    );
  });

  it("moves a missing 2:30 forward to 3:30 on the spring-forward morning", () => {
    assert.equal(
      zonedLocalToUtc("2026-03-08", "02:30", "America/Los_Angeles").toISOString(),
      "2026-03-08T10:30:00.000Z"
    );
  });
});

describe("schedulerWait", () => {
  it("does not fire a job when the next slot is more than 24 hours away", () => {
    const when = new Date(Date.UTC(2026, 10, 2, 9, 0, 0));
    const now = Date.UTC(2026, 10, 1, 8, 5, 0);
    const wait = schedulerWait(when, now);
    assert.equal(wait.fire, false);
    assert.equal(wait.delay, 24 * 60 * 60 * 1000);
  });
});
