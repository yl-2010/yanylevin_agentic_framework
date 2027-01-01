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

  it("fits the dots to an icon with another viewBox", () => {
    const own = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32'/></svg>`;
    const dotted = drawIcon(own, "", 0);
    assert.ok(dotted.startsWith(own.replace("</svg>", '<svg viewBox="0 0 252 252"><circle')));
    assert.ok(dotted.endsWith("</svg></svg>"));
  });

  it("comes with the chat script, so no page needs its own tag", async () => {
    assert.match(await read("home/chatbot.js"), /tabIcon\.src = "\/js\/chat-tab-icon\.js/);
    for (const page of ["home", "dashboard"]) {
      const html = await read(`${page}/index.html`);
      assert.ok(html.includes("/home/chatbot.js"));
      assert.ok(!html.includes("chat-tab-icon.js"));
    }
  });
});
