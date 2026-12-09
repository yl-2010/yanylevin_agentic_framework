import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decidePlay, tierFor } from "./trackpad-speak.js";

const now = 1_000_000_000_000;

describe("trackpad speak permissions", () => {
  it("gives Yan and Alex no cap besides the motor limit", () => {
    assert.equal(tierFor("Yan Levin"), "unlimited");
    assert.equal(tierFor("prasham"), "unlimited");
    const long = decidePlay({ who: "Yan", seconds: 40, now });
    assert.equal(long.ok, true);
    assert.equal(long.trimmed, false);
    assert.equal(long.seconds, 40);
    const huge = decidePlay({ who: "Alex Rivera", seconds: 900, now });
    assert.equal(huge.ok, true);
    assert.equal(huge.seconds, 600);
    assert.equal(huge.trimmed, true);
  });

  it("moderates Alex's level and people above him except Alex and Yan", () => {
    for (const who of ["Alex Xu", "Samarth", "Batu", "Example Friend", "Example Neighbor", "agent"]) {
      assert.equal(tierFor(who), "moderated", who);
    }
    const play = decidePlay({ who: "Alex", seconds: 30, now });
    assert.equal(play.ok, true);
    assert.equal(play.seconds, 12);
    assert.equal(play.trimmed, true);
    const inClass = decidePlay({ who: "Example Neighbor", seconds: 8, inClass: true, now });
    assert.equal(inClass.seconds, 3);
  });

  it("refuses a fourth moderated play inside 15 minutes, and a second one during class", () => {
    const history = [0, 1, 2].map((i) => ({ at: now - i * 1000, tier: "moderated", seconds: 2 }));
    const blocked = decidePlay({ who: "Samarth Patankar", seconds: 2, history, now });
    assert.equal(blocked.ok, false);
    const classHistory = [{ at: now - 60_000, tier: "moderated", seconds: 1 }];
    const during = decidePlay({ who: "Batuhan", seconds: 1, inClass: true, history: classHistory, now });
    assert.equal(during.ok, false);
  });

  it("refuses everyone below Alex", () => {
    assert.equal(tierFor("Jayesh"), "none");
    assert.equal(tierFor(""), "none");
    const no = decidePlay({ who: "Lev", seconds: 1, now });
    assert.equal(no.ok, false);
  });
});
