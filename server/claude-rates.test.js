import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeCost, claudeModelKey, claudeModelName } from "./claude-rates.js";

test("names a model from its id", () => {
  assert.equal(claudeModelName("claude-opus-5-6"), "Opus 5.6");
  assert.equal(claudeModelName("claude-haiku-4-5-20251001"), "Haiku 4.5");
  assert.equal(claudeModelName("something-else"), "something-else");
  assert.equal(claudeModelKey("claude-opus-5-6[1m]"), "opus-5-6");
});

test("prices each kind of token at its own rate", () => {
  const million = 1e6;
  assert.equal(claudeCost("claude-opus-5-6", { input: million }).dollars, 4);
  assert.equal(claudeCost("claude-opus-5-6", { output: million }).dollars, 20);
  assert.equal(claudeCost("claude-opus-5-6", { read: million }).dollars, 0.2);
  assert.equal(claudeCost("claude-opus-5-6", { w5: million }).dollars, 5);
  assert.equal(claudeCost("claude-opus-5-6", { w1: million }).dollars, 8);
  assert.equal(claudeCost("claude-opus-5-6", { output: million, fast: true }).dollars, 40);
});

test("a long Haiku 5.5 prompt costs more", () => {
  const short = claudeCost("claude-haiku-5-5", { input: 100_000 }).dollars;
  const long = claudeCost("claude-haiku-5-5", { input: 100_001 }).dollars;
  assert.ok(long > short * 4.9);
});

test("a new version is priced like its family and marked, an unknown model has no price", () => {
  assert.deepEqual(claudeCost("claude-opus-9", { input: 1e6 }), { dollars: 4, estimated: true });
  assert.equal(claudeCost("claude-opus-5-6", { input: 1 }).estimated, false);
  assert.equal(claudeCost("other-model", { input: 1e6 }).dollars, null);
});
