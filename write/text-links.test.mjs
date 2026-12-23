import assert from "node:assert/strict";
import test from "node:test";
import { drawObjects, linkAt, pdfKey } from "./draw.js";
import { parseTextLinks, safeHref, shownText } from "./text-links.mjs";

function measureCtx() {
  return {
    font: "",
    fillStyle: "",
    textBaseline: "",
    textAlign: "left",
    lineWidth: 1,
    strokeStyle: "",
    measureText(s) {
      return { width: [...s].length * 8 };
    },
    fillText() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    save() {},
    restore() {},
    closePath() {},
    fill() {},
  };
}

const note = {
  id: "t",
  type: "text",
  x: 40,
  y: 30,
  w: 600,
  h: 40,
  size: 16,
  text: "See https://example.com/notes today",
  color: "#1c1c1e",
};

test("a point on the URL opens it and a point on the words does not", () => {
  const ctx = measureCtx();
  const href = linkAt([note], 40 + "See ".length * 8 + 4, 36, ctx);
  assert.equal(href, "https://example.com/notes");
  assert.equal(linkAt([note], 44, 36, ctx), null);
  assert.equal(linkAt([note], 40 + "See https://example.com/notes ".length * 8 + 4, 36, ctx), null);
  assert.equal(linkAt([{ ...note, text: "No address in this box" }], 50, 36, ctx), null);
});

test("www and a trailing period still open the address", () => {
  const ctx = measureCtx();
  const text = "Go www.example.com/a. now";
  const object = { ...note, text };
  const start = "Go ".length * 8;
  const href = linkAt([object], 40 + start + 8, 36, ctx);
  assert.equal(href, "https://www.example.com/a");
  const periodX = 40 + start + "www.example.com/a".length * 8 + 4;
  assert.equal(linkAt([object], periodX, 36, ctx), null);
});

test("plain text still draws as one run", () => {
  const calls = [];
  const ctx = {
    ...measureCtx(),
    fillText(s, x, y) {
      calls.push({ s, x, y, align: this.textAlign, fill: this.fillStyle });
    },
  };
  drawObjects(ctx, [{ ...note, text: "No address in this box" }], new Map());
  assert.deepEqual(
    calls.map((c) => c.s),
    ["No address in this box"]
  );
  assert.equal(calls[0].x, 40);
  assert.equal(calls[0].y, 30);
  assert.equal(calls[0].align, "left");
});

test("the topmost box wins", () => {
  const ctx = measureCtx();
  const under = { ...note, id: "a", z: "a", text: "https://under.example/a" };
  const over = { ...note, id: "b", z: "b", text: "https://over.example/b" };
  assert.equal(linkAt([under, over], 48, 36, ctx), "https://over.example/b");
});

test("a labeled link shows only its label", () => {
  const source = "Watch [the video](https://example.com/v?id=1) first.";
  assert.deepEqual(parseTextLinks(source), {
    text: "Watch the video first.",
    links: [{ start: 6, end: 15, href: "https://example.com/v?id=1" }],
  });
  const drawn = [];
  const ctx = {
    ...measureCtx(),
    fillText(s, x) {
      drawn.push([s, x, this.fillStyle]);
    },
  };
  drawObjects(ctx, [{ ...note, text: source }], new Map(), "rgb(1, 2, 3)");
  assert.deepEqual(drawn, [
    ["Watch ", 40, "rgba(28, 28, 30, 1)"],
    ["the video", 88, "rgb(1, 2, 3)"],
    [" first.", 160, "rgba(28, 28, 30, 1)"],
  ]);
  assert.equal(linkAt([{ ...note, text: source }], 90, 36, ctx), "https://example.com/v?id=1");
  assert.equal(linkAt([{ ...note, text: source }], 164, 36, ctx), null);
});

test("a label that wraps opens from both lines, and repeated words do not move it", () => {
  const ctx = measureCtx();
  const object = { ...note, w: 80, text: "go go [go go now](https://example.com/go) go" };
  // 10 characters fit, so the lines are "go go go", "go now go".
  assert.equal(linkAt([object], 40 + 7 * 8, 36, ctx), "https://example.com/go");
  assert.equal(linkAt([object], 40 + 8, 36, ctx), null);
  assert.equal(linkAt([object], 40 + 8, 56, ctx), "https://example.com/go");
  assert.equal(linkAt([object], 40 + 7 * 8 + 4, 56, ctx), null);
});

test("only web and mail addresses open", () => {
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "tel:911", "mailto:", "/home"]) {
    assert.equal(safeHref(bad), null, bad);
    assert.equal(shownText(`[tap](${bad})`), `[tap](${bad})`);
    assert.deepEqual(parseTextLinks(`[tap](${bad})`).links, []);
  }
  assert.equal(safeHref("mailto:you@example.com"), "mailto:you@example.com");
  assert.equal(safeHref("www.example.com"), "https://www.example.com/");
});

test("addresses with parentheses, two links on a line, and plain math", () => {
  assert.deepEqual(
    parseTextLinks("[Torque](https://example.com/Torque_(physics)) or [CED](www.example.com/ced)").links.map((l) => l.href),
    ["https://example.com/Torque_(physics)", "https://www.example.com/ced"]
  );
  const math = "x[1](t) = f[a](b)";
  assert.deepEqual(parseTextLinks(math), { text: math, links: [] });
});

test("a link in a placed PDF opens, moves with the page, and hides under an image", () => {
  const ctx = measureCtx();
  const pdf = { id: "p", type: "pdf", asset: "A", page: 1, x: 100, y: 100, w: 306, h: 396, z: "a" };
  const links = new Map([
    [pdfKey(pdf), { width: 612, height: 792, links: [{ url: "https://example.com/ced", x: 72, y: 72, w: 100, h: 12 }] }],
  ]);
  assert.equal(linkAt([pdf], 140, 140, ctx, links), "https://example.com/ced");
  assert.equal(linkAt([pdf], 140, 160, ctx, links), null);
  assert.equal(linkAt([{ ...pdf, x: 200 }], 240, 140, ctx, links), "https://example.com/ced");
  const image = { id: "i", type: "image", asset: "I", x: 120, y: 120, w: 60, h: 60, z: "b" };
  assert.equal(linkAt([pdf, image], 140, 140, ctx, links), null);
});
