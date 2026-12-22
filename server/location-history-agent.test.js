import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LOCATION_HISTORY_MODEL_SPEC,
  buildLocationHistoryPrompt,
  locationHistoryModelSpec,
  nextLocationHistoryAt,
  nextLocalHmAt,
} from "./location-history-agent.js";
import { promptWithSkills } from "./job-prompt.js";

const META = {
  timezone: "America/Chicago",
  timezoneAfter: {
    on: "2026-08-27",
    timezone: "America/Los_Angeles",
  },
  nightlyAgentsLocalTime: "01:00",
};

describe("location history model", () => {
  it("uses claude-sonnet-5-6 with Fast off", () => {
    assert.equal(LOCATION_HISTORY_MODEL_SPEC.id, "claude-sonnet-5-6");
    const spec = locationHistoryModelSpec();
    assert.equal(spec.id, "claude-sonnet-5-6");
    assert.deepEqual(spec.params, [
      { id: "context", value: "300k" },
      { id: "effort", value: "medium" },
    ]);
    assert.doesNotMatch(spec.id, /fast/);
  });
});

describe("location history prompt", () => {
  it("points at the skill, Mail receipts, and stays local", () => {
    const prompt = buildLocationHistoryPrompt({
      dateKey: "2026-08-16",
      timezone: "America/Chicago",
      force: false,
    });
    const rules = promptWithSkills(prompt);
    assert.match(prompt, /Follow \.cursor\/skills\/location-history\/SKILL\.md/);
    assert.doesNotMatch(rules, /cloud agent/i);
    assert.match(rules, /Only his\. Never do this for another user, and never search anyone else\'s mail/);
    assert.match(rules, /outside the [A-Za-z]+ metro/);
    assert.match(rules, /Look for ride receipts only when a new stay or trip is outside/);
    assert.match(rules, /At home, skip mail entirely/);
    assert.match(rules, /uber/);
    assert.match(rules, /robotaxi/);
    assert.match(rules, /life-state\.js day <yesterday>/);
    assert.match(rules, /Do not rewrite that log/);
    assert.match(rules, /Never split it into rooms/);
    assert.match(rules, /Keep a specific name/);
    assert.match(rules, /Never turn them back into a street number or a walk/);
    assert.match(rules, /Check last month\'s file too/);
    assert.match(rules, /No fares, payment details, or mail text/);
    assert.doesNotMatch(rules, /light search at home/);
    assert.doesNotMatch(rules, /Do not git add/);
  });
});

describe("location history schedule", () => {
  it("prefers now+4h when that is before 01:00", () => {
    const now = new Date("2026-08-16T15:00:00.000Z");
    const next = nextLocationHistoryAt(META, now);
    assert.equal(next.toISOString(), "2026-08-16T19:00:00.000Z");
  });

  it("prefers 01:00 local when that is sooner than +4h", () => {
    const now = new Date("2026-08-17T04:30:00.000Z");
    const close = nextLocalHmAt(META, "01:00", now);
    const next = nextLocationHistoryAt(META, now);
    assert.equal(next.toISOString(), close.toISOString());
    assert.equal(close.toISOString(), "2026-08-17T06:00:00.000Z");
  });

  it("does not schedule the repeated 1:00 or 1:30 after the clocks fall back", () => {
    const la = { timezone: "America/Los_Angeles" };
    const before = new Date("2026-11-01T07:40:00.000Z");
    assert.equal(
      nextLocalHmAt(la, "01:00", before).toISOString(),
      "2026-11-01T08:00:00.000Z"
    );
    assert.equal(
      nextLocalHmAt(la, "01:30", before).toISOString(),
      "2026-11-01T08:30:00.000Z"
    );
    const secondHour = new Date("2026-11-01T09:10:00.000Z");
    assert.equal(
      nextLocalHmAt(la, "01:00", secondHour).toISOString(),
      "2026-11-02T09:00:00.000Z"
    );
    assert.equal(
      nextLocalHmAt(la, "01:30", secondHour).toISOString(),
      "2026-11-02T09:30:00.000Z"
    );
  });
});
