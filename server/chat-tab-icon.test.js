import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

/** The part of js/chat-tab-icon.js that draws the browser-tab icon. */
const source = await read("js/chat-tab-icon.js");
const block = source.split("// tab-icon-start")[1]?.split("// tab-icon-end")[0];
assert.ok(block, "js/chat-tab-icon.js lost its tab-icon markers");
const { drawIcon, DOTS } = new Function(`//${block}\nreturn { drawIcon, DOTS };`)();

describe("the browser-tab icon", () => {
  for (const file of ["favicon.svg", "favicon-dark.svg"]) {
    it(`keeps the logo of ${file} the same size and shape`, async () => {
      const logo = await read(file);
      const shape = (svg) => [svg.match(/viewBox="[^"]+"/)[0], svg.match(/ d="[^"]+"/)[0]];
      assert.equal(drawIcon(logo, "", -1), logo);
      for (const accent of ["", "#123456"]) {
        const dotted = drawIcon(logo, accent, 3);
        assert.deepEqual(shape(dotted), shape(logo));
        assert.equal(dotted.match(/<circle /g).length, DOTS.length);
        assert.equal(dotted.match(/opacity="1"/g).length, 1);
        assert.equal(/#(000|fff)\b/.test(dotted), !accent);
      }
      assert.equal(drawIcon(logo, "#123456", -1).match(/#123456/g).length, 2);
    });
  }

  it("loads on the chat page before the chat script", async () => {
    const html = await read("home/index.html");
    const icon = html.indexOf("/js/chat-tab-icon.js");
    assert.ok(icon > 0 && icon < html.indexOf("/home/chatbot.js"));
  });
});
