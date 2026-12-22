import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FACT_CHECK_MODEL_SPEC,
  buildFactCheckPrompt,
  factCheckModelSpec,
  shouldStartFactCheck,
} from "./fact-check-agent.js";
import { promptWithSkills } from "./job-prompt.js";

describe("fact-check model", () => {
  it("uses claude-sonnet-5-6 with Fast off", () => {
    assert.equal(FACT_CHECK_MODEL_SPEC.id, "claude-sonnet-5-6");
    assert.deepEqual(factCheckModelSpec().params, [
      { id: "context", value: "300k" },
      { id: "effort", value: "medium" },
    ]);
  });
});

describe("fact-check prompt", () => {
  it("points at the skill, overnight writes, and speaker rules", () => {
    const prompt = buildFactCheckPrompt({
      dateKey: "2026-08-24",
      timezone: "America/Chicago",
      journalKey: "2026-08-23",
      force: false,
    });
    const rules = promptWithSkills(prompt);
    assert.match(prompt, /Follow \.cursor\/skills\/nightly-fact-check\/SKILL\.md/);
    assert.doesNotMatch(rules, /cloud agent/i);
    assert.match(prompt, /journal\/2026-08-23\.md/);
    assert.match(rules, /`workouts\.md` times are already local, normally America\/Los_Angeles/);
    assert.match(rules, /Never do this for another user/);
    assert.match(rules, /`handle` and `chatId` are the other person even on Yan\'s texts/);
    assert.match(rules, /`at` and `latestAt` are UTC\. Copy `atLocal`/);
    assert.match(rules, /yanylevin-context-tiktok\.json/);
    assert.match(rules, /Do not open tiktok\.com\/messages/);
    assert.match(rules, /Do not mark a chat read/);
    assert.match(rules, /yanylevin-context-instagram\.json/);
    assert.match(rules, /or instagram\.com\/direct/);
    assert.match(rules, /Do not mark a chat seen/);
    assert.match(rules, /Do not fetch view-once media/);
    assert.match(rules, /only `From Yan on \.\.\.` is Yan/);
    assert.match(rules, /search older mail/);
    assert.match(rules, /Do not scan OneNote/);
    assert.match(rules, /a missing dump is expected/);
    assert.match(rules, /`timezoneAfter` and an Airbnb checkout are not a boarding pass/);
    assert.match(rules, /notes\.factCheck/);
    assert.match(rules, /Do not write news or the briefing/);
    assert.match(rules, /life-state/);
    assert.match(rules, /`places\.md` is name, address, and times only/);
    assert.match(rules, /Never edit or delete an old row/);
    assert.match(rules, /Never edit an older one/);
  });
});

describe("fact-check start gate", () => {
  it("waits until both 03:00 agents have run", () => {
    assert.deepEqual(
      shouldStartFactCheck({
        locationBrainRan: false,
        healthBrainRan: false,
        factCheckRan: false,
      }),
      { start: false, reason: "waiting-for-brain" }
    );
    assert.deepEqual(
      shouldStartFactCheck({
        locationBrainRan: true,
        healthBrainRan: false,
        factCheckRan: false,
      }),
      { start: false, reason: "waiting-for-brain" }
    );
    assert.deepEqual(
      shouldStartFactCheck({
        locationBrainRan: false,
        healthBrainRan: true,
        factCheckRan: false,
      }),
      { start: false, reason: "waiting-for-brain" }
    );
  });

  it("starts once both projections are done", () => {
    assert.deepEqual(
      shouldStartFactCheck({
        locationBrainRan: true,
        healthBrainRan: true,
        factCheckRan: false,
      }),
      { start: true, reason: "projections-done" }
    );
  });

  it("skips when today's fact-check already ran", () => {
    assert.deepEqual(
      shouldStartFactCheck({
        locationBrainRan: true,
        healthBrainRan: true,
        factCheckRan: true,
      }),
      { start: false, reason: "already-ran" }
    );
  });
});
