import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const { apiCost } = require("./cursor-rates.cjs");

const M = 1e6;

function cost(model, tokens) {
  return apiCost(model, tokens);
}

describe("usage model rates", () => {
  it("prices published cursor models at the base rate", () => {
    assert.equal(cost("composer-2.5", { input: M }).dollars, 0.5);
    assert.equal(cost("composer-2.5", { cacheRead: M }).dollars, 0.2);
    assert.equal(cost("composer-2.5", { output: M }).dollars, 2.5);
    assert.equal(cost("composer-2.5-fast", { input: M }).dollars, 3);
    assert.equal(cost("composer-2.5-fast", { output: M }).dollars, 15);
    assert.equal(cost("grok-4.7-high", { input: M }).dollars, 2);
    assert.equal(cost("grok-4.7-xhigh", { cacheRead: M }).dollars, 0.5);
    assert.equal(cost("grok-4.7", { output: M }).dollars, 6);
    assert.equal(cost("grok-4.7-high-fast", { output: M }).dollars, 12);
    assert.equal(cost("cursor-grok-4.6-high", { input: M }).dollars, 2);
    assert.equal(cost("cursor-grok-4.5-high", { output: M }).dollars, 6);
    assert.equal(cost("grok-4.5-high-fast", { output: M }).dollars, 18);
    assert.equal(cost("grok-4.7-high", { input: M }).estimated, false);
  });

  it("ignores long-context multipliers", () => {
    assert.equal(cost("grok-4.7-high", { input: 5 * M }).dollars, 10);
    assert.equal(cost("grok-4.7-500k", { input: M }).dollars, 2);
    assert.equal(cost("grok-4.7-500k", { input: M }).estimated, false);
  });

  it("bills reasoning as output and cache writes at the published write rate", () => {
    assert.equal(cost("grok-4.7-high", { reasoning: M }).dollars, 6);
    assert.equal(cost("grok-4.7-high", { cacheWrite: M }).dollars, 2);
    assert.equal(cost("claude-opus-5-5-high", { cacheRead: M }).dollars, 0.2);
    assert.equal(cost("claude-opus-5-5-high", { cacheWrite: M }).dollars, 5);
    assert.equal(cost("claude-opus-5-5-high", { output: M }).dollars, 20);
    assert.equal(cost("claude-fable-5-1-thinking-high", { cacheRead: M }).dollars, 0.25);
    assert.equal(cost("claude-fable-5-thinking-high", { cacheRead: M }).dollars, 1);
    assert.equal(cost("claude-4.5-sonnet", { input: M }).dollars, 3);
    assert.equal(cost("gpt-5.4-medium", { input: M }).dollars, 2.5);
    assert.equal(cost("gpt-5.4-medium", { cacheRead: M }).dollars, 0.25);
    assert.equal(cost("gpt-5.4-mini-fast", { input: M }).dollars, 1.5);
    assert.equal(cost("gpt-5.4-mini-fast", { input: M }).estimated, true);
  });

  it("estimates models with no published price", () => {
    const auto = cost("auto", { input: M });
    assert.equal(auto.dollars, 0.5);
    assert.equal(auto.estimated, true);
    assert.equal(auto.asName, "Composer 2.5");
    assert.equal(cost("default", { cacheRead: M }).dollars, 0.2);
    assert.equal(cost("unknown", { output: M }).dollars, 2.5);
    assert.equal(cost("", { input: M }).dollars, 0.5);
    const preview = cost("claude-opus-9-high", { input: M });
    assert.equal(preview.dollars, 4);
    assert.equal(preview.estimated, true);
    assert.equal(preview.asName, "Claude Opus 9 at Claude Opus 5.6 rates");
  });

  it("prices and names the current Claude models as themselves", () => {
    const listed = [
      ["claude-opus-5-6-high", "Claude Opus 5.6", 4, 5, 0.2, 20],
      ["claude-sonnet-5-6-medium", "Claude Sonnet 5.6", 2, 2.5, 0.1, 10],
      ["claude-fable-5-2-high", "Claude Fable 5.2", 8, 10, 0.2, 40],
      ["claude-haiku-5-5-thinking-medium", "Claude Haiku 5.5", 0.1, 0.125, 0.01, 0.5],
    ];
    for (const [model, name, input, cacheWrite, cacheRead, output] of listed) {
      for (const [kind, dollars] of Object.entries({ input, cacheWrite, cacheRead, output })) {
        assert.equal(cost(model, { [kind]: M }).dollars, dollars, `${model} ${kind}`);
      }
      assert.equal(cost(model, {}).asName, name);
      assert.equal(cost(model, {}).estimated, false);
    }
  });

  it("keeps the old Claude versions on their own price and name", () => {
    const old = [
      ["claude-opus-5-high", "Claude Opus 5", 5],
      ["claude-opus-5-5-high", "Claude Opus 5.5", 4],
      ["claude-opus-4-8-high", "Claude Opus 4.8", 5],
      ["claude-4.7-opus-high", "Claude 4.7 Opus", 5],
      ["claude-sonnet-5-high", "Claude Sonnet 5", 2],
      ["claude-sonnet-5-5-high", "Claude Sonnet 5.5", 2],
      ["claude-fable-5-thinking-high", "Claude Fable 5", 10],
      ["claude-fable-5-1-thinking-high", "Claude Fable 5.1", 10],
      ["claude-haiku-4-5", "Claude 4.5 Haiku", 1],
    ];
    for (const [model, name, dollars] of old) {
      const got = cost(model, { input: M });
      assert.deepEqual([got.asName, got.dollars, got.estimated], [name, dollars, false], model);
    }
  });

  it("shows an unlisted version's real name, never an older label alone", () => {
    const names = {
      "claude-opus-5-7-high": "Claude Opus 5.7 at Claude Opus 5.6 rates",
      "claude-opus-5-7-high-fast": "Claude Opus 5.7 Fast at Claude Opus 5.6 Fast rates",
      "claude-sonnet-6-medium": "Claude Sonnet 6 at Claude Sonnet 5.6 rates",
      "claude-fable-5-3-thinking-high": "Claude Fable 5.3 at Claude Fable 5.2 rates",
      "claude-haiku-6": "Claude Haiku 6 at Claude Haiku 5.5 rates",
      "claude-3.5-sonnet": "Claude 3.5 Sonnet at Claude 4.5 Sonnet rates",
      "gpt-5.7-high": "GPT-5.7 at GPT-5 rates",
    };
    for (const [model, name] of Object.entries(names)) {
      const got = cost(model, { input: M });
      assert.equal(got.asName, name, model);
      assert.equal(got.estimated, true, model);
    }
  });
});
