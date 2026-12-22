import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
    assert.equal(BRIEFING_NEWS_MODEL_SPEC.params.find((p) => p.id === "reasoning_effort")?.value, "high");
    assert.equal(BRIEFING_NEWS_MODEL_SPEC.params.find((p) => p.id === "fast"), undefined);
  });

  it("agent recap uses claude-sonnet-5-6 with Fast off", () => {
    assert.equal(AGENT_RECAP_MODEL_SPEC.id, "claude-sonnet-5-6");
    assert.deepEqual(AGENT_RECAP_MODEL_SPEC.params, [
      { id: "context", value: "300k" },
      { id: "reasoning_effort", value: "medium" },
    ]);
  });

  it("unslop uses claude-haiku-5-5 with Fast off", () => {
    assert.equal(BRIEFING_UNSLOP_MODEL_SPEC.id, "claude-haiku-5-5");
    assert.deepEqual(BRIEFING_UNSLOP_MODEL_SPEC.params, [
      { id: "context", value: "300k" },
      { id: "reasoning_effort", value: "medium" },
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
    assert.match(prompt, /daily-news skill/);
    assert.match(prompt, /Phase 1/);
    assert.match(prompt, /news-draft-2026-08-22\.json/);
    assert.match(prompt, /stale/);
    assert.match(prompt, /not a template/);
    assert.match(prompt, /Do not write todo\.json/);
    assert.match(prompt, /Do not unslop/);
  });

  it("agent recap phase references status prefetch and dated recap draft", () => {
    const prompt = buildAgentRecapPrompt({
      dateKey: "2026-08-22",
      timezone: "America/Chicago",
    });
    assert.match(prompt, /agent-recap skill/);
    assert.match(prompt, new RegExp(NIGHTLY_STATUS_PATH.replace(/\//g, "\\/")));
    assert.match(prompt, /agent-recap-2026-08-22\.json/);
    assert.match(prompt, /pipelineFinished/);
    assert.match(prompt, /lifeState\.issues/);
    assert.match(prompt, /healthShortcut\.issues/);
    assert.match(prompt, /URGENT/);
    assert.match(prompt, /last 7 daily briefing agent recaps stays on today's card until you check/);
    assert.match(prompt, /A quiet night is not a fix/);
    assert.match(prompt, /School OneNote signed out/);
    assert.match(prompt, /noVote/);
    assert.match(prompt, /stayed put is expected/);
    assert.match(prompt, /no-new-points/);
    assert.match(prompt, /notes\.calendar is written by synthesis before actions/);
    assert.match(prompt, /List Apple Calendar before saying an event stayed off/);
  });

  it("unslop phase merges today's drafts into todo", () => {
    const prompt = buildUnslopPrompt({
      dateKey: "2026-08-22",
      timezone: "America/Chicago",
      force: true,
      dueTime: "07:00",
    });
    assert.match(prompt, /unslop skill/);
    assert.match(prompt, /Do not remove an URGENT bullet/);
    assert.match(prompt, /news-draft-2026-08-22\.json/);
    assert.match(prompt, /agent-recap-2026-08-22\.json/);
    assert.match(prompt, /agent-recap first/);
    assert.match(prompt, /done false/);
    assert.match(prompt, /not a copy of yesterday/);
    assert.match(prompt, /taste\.md/);
  });
});

describe("prefetchNightlyStatus", () => {
  it("writes structured agent list to nightly status path", async () => {
    const dateKey = "2026-08-22";
    const payload = await prefetchNightlyStatus(dateKey, "America/Chicago");
    const raw = await readFile(NIGHTLY_STATUS_PATH, "utf8");
    const parsed = JSON.parse(raw);

    assert.equal(parsed.dateKey, dateKey);
    assert.equal(parsed.timezone, "America/Chicago");
    assert.equal(parsed.journalKey, addDaysToDateKey(dateKey, -1));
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
