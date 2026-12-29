import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import * as history from "./home-chat-history.js";

/** The part of home/chatbot.js that splits a chat list title. */
const source = await readFile(new URL("../home/chatbot.js", import.meta.url), "utf8");
const block = source.match(/const TITLE_MODIFIERS = [\s\S]*?\n {2}}\n/)?.[0];
assert.ok(block, "home/chatbot.js lost splitChatTitle");
const { TITLE_MODIFIERS, splitChatTitle } = new Function(
  `${block}\nreturn { TITLE_MODIFIERS, splitChatTitle };`
)();

const split = (title, starter) => {
  const { label, rest } = splitChatTitle(title, starter);
  return label ? [label, rest] : [rest];
};

describe("chat list title modifiers", () => {
  it("knows every prefix the server adds", () => {
    const server = Object.entries(history)
      .filter(([name]) => name.endsWith("_TITLE_PREFIX"))
      .map(([, prefix]) => prefix);
    assert.deepEqual(TITLE_MODIFIERS.map((name) => `${name}: `).sort(), server.sort());
  });

  it("takes a prefix, the starter's name, or both, with the name first", () => {
    assert.deepEqual(split("iMessage: Cafe hunt"), ["iMessage", "Cafe hunt"]);
    assert.deepEqual(split("Voice router: Cafe hunt"), ["Voice router", "Cafe hunt"]);
    assert.deepEqual(split("Alex: Cafe hunt", "Alex"), ["Alex", "Cafe hunt"]);
    assert.deepEqual(split("Teams: Alex: Cafe: part 2", "Alex"), ["Alex Teams", "Cafe: part 2"]);
    assert.deepEqual(split("Scheduled: Alex: Cafe hunt", "Alex"), ["Alex Scheduled", "Cafe hunt"]);
  });

  it("leaves an ordinary title whole", () => {
    assert.deepEqual(split("Physics: unit 3 review"), ["Physics: unit 3 review"]);
    assert.deepEqual(split("Physics: unit 3 review", "Alex"), ["Physics: unit 3 review"]);
    assert.deepEqual(split("Alex: Cafe hunt"), ["Alex: Cafe hunt"]);
    assert.deepEqual(split("Fix iMessage: no replies"), ["Fix iMessage: no replies"]);
    assert.deepEqual(split("Teams: "), ["Teams: "]);
    assert.deepEqual(split("Fictional Poem: Truths About Comfort", "Alex"), ["Fictional Poem: Truths About Comfort"]);
  });
});
