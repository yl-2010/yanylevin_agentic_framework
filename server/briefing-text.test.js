import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { fillBodies, finishFile, partsOf, piecesOf, plainBody, textProblems } from "./briefing-text.js";

const parts = [
  { kind: "lead", text: "The old mill was **sold** Tuesday." },
  { kind: "figures", items: [{ value: "$9 million", label: "what the city says it is worth" }, { value: "$2 million", label: "the price" }] },
  { kind: "point", text: "The buyer runs three others." },
  { kind: "point", text: "Its roof failed in 2020." },
  { kind: "quote", text: "\"We'll see\"", by: "The mayor" },
  { kind: "next", text: "The sale closes in **90 days**." },
];
const story = (id, list = parts) => ({ id, title: id, parts: list });

describe("news stories in parts", () => {
  it("makes a plain body with no marks", () => {
    assert.equal(
      plainBody(parts),
      "The old mill was sold Tuesday.\n\n$9 million: what the city says it is worth\n$2 million: the price\n\n- The buyer runs three others.\n- Its roof failed in 2020.\n\n\"We'll see\"\nThe mayor\n\nNext: The sale closes in 90 days."
    );
  });

  it("finds nothing wrong with a good story, and leaves a card with no votes alone", () => {
    assert.deepEqual(textProblems([story("a"), { id: "agent-recap", noVote: true, body: "x" }]), []);
  });

  it("says what makes a story slow to read", () => {
    const long = "word ".repeat(40);
    const found = textProblems([
      { id: "block", body: "All one block." },
      story("b", [{ kind: "point", text: "**One** and **two**" }, { kind: "quote", text: "Hm" }, { kind: "table", text: "x" }]),
      story("c", [{ kind: "lead", text: long }, { kind: "figures", items: [{ value: "a lot", label: "" }] }]),
    ]).join("\n");
    for (const part of [/block: has no parts/, /b: does not start with its lead/, /b: has 2 key phrases in one point/, /b: has a quote with nobody/, /b: .*kind nobody shows/, /c: its lead has 40 words/, /"a lot" is not a short number/, /"a lot" needs a label/]) assert.match(found, part);
    assert.match(textProblems([story("a"), story("b"), story("c")]).join(), /c: is the third story in a row/);
  });

  it("gives a story back the parts it lost on the way from the draft", () => {
    const capsules = [{ id: "a", title: "A", body: "old" }, { id: "gone", body: "kept" }, { id: "agent-recap", noVote: true, body: "same" }];
    fillBodies(capsules, [story("a")]);
    assert.equal(capsules[0].body, plainBody(parts));
    assert.deepEqual(capsules.slice(1), [{ id: "gone", body: "kept" }, { id: "agent-recap", noVote: true, body: "same" }]);
  });

  it("fills in a file, and works with no draft", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "briefing-text-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "todo.json");
    await writeFile(path, JSON.stringify({ name: "x", capsules: [story("a")] }));
    assert.deepEqual(await finishFile(path, join(dir, "none.json")), []);
    const todo = JSON.parse(await readFile(path, "utf8"));
    assert.equal(todo.name, "x");
    assert.equal(todo.capsules[0].body, plainBody(parts));
  });

  it("shows every piece of every part in the page's HTML, with the text escaped", async () => {
    const window = {};
    runInNewContext(await readFile(new URL("../home/briefing-parts.js", import.meta.url), "utf8"), { window });
    const html = window.briefingParts.html(story("a"));
    const text = html.replace(/<[^>]+>/g, "|").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    for (const piece of partsOf(story("a")).flatMap(piecesOf)) assert.ok(text.replaceAll("|", "").includes(piece), piece);
    assert.match(html, /<strong>sold<\/strong>/);
    assert.equal(window.briefingParts.html({ body: "plain" }), "");
    assert.doesNotMatch(window.briefingParts.html(story("x", [{ kind: "lead", text: "<img src=x>" }])), /<img/);
  });
});
