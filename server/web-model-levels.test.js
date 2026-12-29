import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

/** The part of home/chatbot.js that reads the model selector's levels. */
const source = await readFile(new URL("../home/chatbot.js", import.meta.url), "utf8");
const block = source.split("// model-levels-start")[1]?.split("// model-levels-end")[0];
assert.ok(block, "home/chatbot.js lost its model-levels markers");
const { EFFORTS, cleanChoice, readModelOptions } = new Function(
  `//${block}\nreturn { EFFORTS, cleanChoice, readModelOptions };`
)();

describe("the web model selector's levels", () => {
  it("has no Max column, also when the server lists it", () => {
    const [opus] = readModelOptions([
      { key: "opus", name: "Opus", version: "5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
    ]);
    assert.deepEqual(opus.efforts, ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(EFFORTS.map((e) => e.id), opus.efforts);
  });

  it("shows a choice on Max as the highest level left", () => {
    assert.deepEqual(cleanChoice({ model: "opus", effort: "max", fast: false }), { model: "opus", effort: "xhigh" });
    assert.deepEqual(cleanChoice({ model: "opus", effort: "low" }), { model: "opus", effort: "low" });
    assert.equal(cleanChoice({ model: "opus" }), null);
  });
});
