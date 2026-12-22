import assert from "node:assert/strict";
import test from "node:test";
import { drawObjects, textLinkAt } from "./draw.js";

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
  const href = textLinkAt([note], 40 + "See ".length * 8 + 4, 36, ctx);
  assert.equal(href, "https://example.com/notes");
  assert.equal(textLinkAt([note], 44, 36, ctx), null);
  assert.equal(textLinkAt([note], 40 + "See https://example.com/notes ".length * 8 + 4, 36, ctx), null);
  assert.equal(textLinkAt([{ ...note, text: "No address in this box" }], 50, 36, ctx), null);
});

test("www and a trailing period still open the address", () => {
  const ctx = measureCtx();
  const text = "Go www.example.com/a. now";
  const object = { ...note, text };
  const start = "Go ".length * 8;
  const href = textLinkAt([object], 40 + start + 8, 36, ctx);
  assert.equal(href, "https://www.example.com/a");
  const periodX = 40 + start + "www.example.com/a".length * 8 + 4;
  assert.equal(textLinkAt([object], periodX, 36, ctx), null);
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
  assert.equal(textLinkAt([under, over], 48, 36, ctx), "https://over.example/b");
});
