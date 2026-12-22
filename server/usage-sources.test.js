import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sourceOf } from "./usage-sources.js";

describe("usage sources", () => {
  it("puts Cursor's own models in first party", () => {
    for (const model of ["composer-2.5", "composer-2.5-fast", "grok-4.7-high", "grok-4.7-xhigh", "cursor-grok-4.6-high", "default", "auto", "", "unknown"]) {
      assert.equal(sourceOf(model), "first", model);
    }
  });

  it("puts outside models in third party", () => {
    for (const model of ["claude-opus-5-5-high", "claude-fable-5-1-thinking-high", "gpt-5.4-medium", "muse-wonder-1.0-high", "gemini-3-1-pro", "claude-4.5-sonnet", "kimi-k3"]) {
      assert.equal(sourceOf(model), "third", model);
    }
  });

  it("leaves the other product on the billing feed out of every view", () => {
    for (const model of ["grok-bot-default", "Grok-Bot"]) {
      assert.equal(sourceOf(model), "outside", model);
    }
    assert.equal(sourceOf("grok-4.7"), "first");
  });
});
