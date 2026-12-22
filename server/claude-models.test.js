import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  claudeEffortFromParams,
  claudeIdFromEnv,
  currentClaudeModelId,
  FABLE_HIGH_SPEC,
  HAIKU_MEDIUM_SPEC,
  isGrokModelId,
  jobModelSpec,
  normalizeClaudeModelSpec,
  OPUS_56_HIGH_SPEC,
  remapComposerModelId,
  remapGrokModelId,
  remapStoredModelId,
  remapStoredModelSpec,
  SONNET_MEDIUM_SPEC,
} from "./claude-models.js";

describe("stored Composer remap", () => {
  it("turns a Composer id or lock into Sonnet 5.6 medium", () => {
    assert.equal(remapComposerModelId("composer-2.5"), "claude-sonnet-5-6");
    assert.equal(remapComposerModelId("composer"), "claude-sonnet-5-6");
    assert.equal(remapStoredModelId("composer-2.5"), "claude-sonnet-5-6");
    const spec = remapStoredModelSpec({
      id: "composer-2.5",
      params: [{ id: "fast", value: "false" }],
    });
    assert.equal(spec.id, "claude-sonnet-5-6");
    assert.equal(claudeEffortFromParams(spec.params), "medium");
  });

  it("does not request Composer when env still names it", () => {
    assert.equal(claudeIdFromEnv("composer-2.5", "claude-haiku-5-5"), "claude-haiku-5-5");
    const spec = jobModelSpec("composer-2.5", HAIKU_MEDIUM_SPEC);
    assert.equal(spec.id, HAIKU_MEDIUM_SPEC.id);
    assert.equal(claudeEffortFromParams(spec.params), "medium");
    assert.equal(jobModelSpec("", SONNET_MEDIUM_SPEC).id, "claude-sonnet-5-6");
  });
});

describe("stored Grok remap", () => {
  it("recognizes grok and cursor-grok ids", () => {
    assert.equal(isGrokModelId("grok-4.7"), true);
    assert.equal(isGrokModelId("grok"), true);
    assert.equal(isGrokModelId("cursor-grok-4.7"), true);
    assert.equal(isGrokModelId("cursor-grok-4.6-high"), true);
    assert.equal(isGrokModelId("claude-opus-5-6"), false);
  });

  it("turns a normal or strong Grok id into Opus 5.6 high", () => {
    assert.equal(remapGrokModelId("grok-4.7"), "claude-opus-5-6");
    assert.equal(remapGrokModelId("grok"), "claude-opus-5-6");
    assert.equal(remapStoredModelId("grok-4.7"), "claude-opus-5-6");
    assert.equal(remapStoredModelId("cursor-grok-4.7"), "claude-opus-5-6");
    const spec = remapStoredModelSpec({
      id: "cursor-grok-4.7",
      params: [{ id: "fast", value: "false" }],
    });
    assert.equal(spec.id, "claude-opus-5-6");
    assert.equal(claudeEffortFromParams(spec.params), "high");
  });

  it("turns a cheap Grok id into Sonnet 5.6 medium", () => {
    assert.equal(remapGrokModelId("grok-mini"), "claude-sonnet-5-6");
    assert.equal(remapStoredModelId("cursor-grok-4.6-fast"), "claude-sonnet-5-6");
    const spec = remapStoredModelSpec({
      id: "grok-flash",
      params: [{ id: "fast", value: "true" }],
    });
    assert.equal(spec.id, "claude-sonnet-5-6");
    assert.equal(claudeEffortFromParams(spec.params), "medium");
  });

  it("does not request Grok when env still names it", () => {
    assert.equal(claudeIdFromEnv("grok-4.7", "claude-haiku-5-5"), "claude-haiku-5-5");
    assert.equal(
      claudeIdFromEnv("cursor-grok-4.7", "claude-haiku-5-5"),
      "claude-haiku-5-5"
    );
  });
});

describe("Claude model params", () => {
  it("sends Haiku 5.5 medium as reasoning_effort with no Fast", () => {
    assert.deepEqual(HAIKU_MEDIUM_SPEC, {
      id: "claude-haiku-5-5",
      params: [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value: "medium" },
      ],
    });
  });

  it("sends Sonnet 5.6 medium as reasoning_effort with no Fast", () => {
    assert.deepEqual(SONNET_MEDIUM_SPEC, {
      id: "claude-sonnet-5-6",
      params: [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value: "medium" },
      ],
    });
  });

  it("sends Opus 5.6 high as reasoning_effort with no Fast", () => {
    assert.deepEqual(OPUS_56_HIGH_SPEC, {
      id: "claude-opus-5-6",
      params: [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value: "high" },
      ],
    });
  });

  it("moves an outdated Claude id to the current version of its family", () => {
    for (const id of ["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-4-5-opus", "claude-opus-4-20250514"]) {
      assert.equal(currentClaudeModelId(id), "claude-opus-5-6");
    }
    assert.equal(currentClaudeModelId("claude-4.5-sonnet"), "claude-sonnet-5-6");
    assert.equal(currentClaudeModelId("claude-fable-5-1"), "claude-fable-5-2");
    assert.equal(currentClaudeModelId("claude-4-5-haiku"), "claude-haiku-5-5");
    for (const id of ["claude-opus-5-6", "claude-opus-5-7", "claude-opus-6", "claude-haiku-5-5", "gpt-5.4", "auto", ""]) {
      assert.equal(currentClaudeModelId(id), id);
    }
  });

  it("gives a stored Opus 5.5 selection the settings Opus 5.6 accepts", () => {
    const stored = {
      id: "claude-opus-5-5",
      params: [
        { id: "cyber", value: "false" },
        { id: "context", value: "300k" },
        { id: "effort", value: "high" },
        { id: "fast", value: "false" },
      ],
    };
    assert.deepEqual(normalizeClaudeModelSpec(stored), OPUS_56_HIGH_SPEC);
    assert.deepEqual(remapStoredModelSpec(stored), OPUS_56_HIGH_SPEC);
    assert.equal(claudeIdFromEnv("claude-opus-5-5", "claude-sonnet-5-6"), "claude-opus-5-6");
  });

  it("keeps Fable 5.2 high on effort with Fast off", () => {
    assert.deepEqual(FABLE_HIGH_SPEC.params, [
      { id: "cyber", value: "false" },
      { id: "context", value: "300k" },
      { id: "effort", value: "high" },
      { id: "fast", value: "false" },
    ]);
  });

  it("rewrites leftover effort and fast on Haiku, Sonnet, and Opus 5.6", () => {
    assert.deepEqual(
      normalizeClaudeModelSpec({
        id: "claude-haiku-5-5",
        params: [
          { id: "cyber", value: "false" },
          { id: "context", value: "300k" },
          { id: "effort", value: "medium" },
          { id: "fast", value: "false" },
        ],
      }).params,
      [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value: "medium" },
      ]
    );
    assert.deepEqual(
      normalizeClaudeModelSpec({
        id: "claude-sonnet-5-6",
        params: [
          { id: "effort", value: "medium" },
          { id: "fast", value: "false" },
        ],
      }).params,
      [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value: "medium" },
      ]
    );
    assert.deepEqual(
      normalizeClaudeModelSpec({
        id: "claude-opus-5-6",
        params: [
          { id: "effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      }).params,
      [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value: "high" },
      ]
    );
  });
});
