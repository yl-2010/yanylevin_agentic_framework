import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { markToText, placeRedMarks } from "./ap-study-write.js";
import { canvasNoteHeight, fittedTextBox, textBlock } from "./write-place.js";

const NOTE = "9.5/20 · Name the law that makes your answer true";

describe("textBlock", () => {
  it("measures a link by its label", () => {
    const url = `https://example.com/${"a".repeat(200)}`;
    assert.deepEqual(fittedTextBox(`Watch [this](${url})`, 200, 13), fittedTextBox("Watch this", 200, 13));
  });

  it("reports a short saved note at the height it draws and does not move the request", () => {
    const saved = {
      id: "old",
      type: "text",
      x: 100,
      y: 200,
      w: 238.5,
      h: 16,
      size: 13,
      text: NOTE,
    };
    const fit = fittedTextBox(NOTE, saved.w, 13);
    assert.ok(fit.h >= 40, `drawn height ${fit.h}`);
    const next = textBlock(
      { type: "text", x: 100, y: 216, w: 238.5, h: 20, size: 13, text: "1/1" },
      [saved]
    );
    assert.equal(next.blocked, true);
    assert.equal(next.x, 100);
    assert.equal(next.y, 216);
    assert.ok(next.conflicts.some((region) => region.id === "old" && region.h >= fit.h));
    assert.equal(saved.x, 100);
    assert.equal(saved.y, 200);
    assert.equal(saved.w, 238.5);
    assert.equal(saved.h, 16);
    assert.equal(saved.text, NOTE);
  });

  it("lets a clear spot sit on the PDF and ignores a full-page image", () => {
    const saved = { id: "note", type: "text", x: 100, y: 200, w: 238.5, h: 40, size: 13, text: NOTE };
    const pdf = { id: "page", type: "pdf", x: 36, y: 72, w: 612, h: 792 };
    const pageImage = { id: "scan", type: "image", x: 36, y: 900, w: 612, h: 792 };
    const clear = textBlock({ x: 100, y: 260, w: 180, h: 20, size: 13, text: "1/1" }, [saved, pdf, pageImage]);
    assert.equal(clear.blocked, false);
    assert.equal(clear.x, 100);
    assert.equal(clear.y, 260);
    assert.equal(clear.conflicts.length, 0);
    assert.equal(clear.occupied.some((region) => region.id === "page" || region.id === "scan"), false);
    assert.equal(clear.occupied.some((region) => region.id === "note"), true);
  });

  it("names the ink it would cover and leaves the point where it was asked", () => {
    const stroke = { id: "ink", type: "stroke", width: 2, pts: [[80, 150], [220, 150]] };
    const blocked = textBlock({ x: 90, y: 140, w: 80, h: 20, size: 13, text: "0/2" }, [stroke]);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.x, 90);
    assert.equal(blocked.y, 140);
    assert.equal(blocked.conflicts[0].id, "ink");
    assert.equal(blocked.conflicts[0].type, "stroke");
    const photo = { id: "photo", type: "image", x: 40, y: 40, w: 120, h: 80 };
    const onPhoto = textBlock({ x: 50, y: 50, w: 60, h: 20, size: 13, text: "note" }, [photo]);
    assert.equal(onPhoto.blocked, true);
    assert.equal(onPhoto.y, 50);
    assert.equal(onPhoto.conflicts[0].id, "photo");
  });

  it("reserves the canvas height for the sentence that used to be 16pt", () => {
    const px = canvasNoteHeight(NOTE, 318);
    const fit = fittedTextBox(NOTE, 318 * (612 / 816), 13);
    assert.ok(px * (612 / 816) >= fit.h);
    assert.ok(fit.h >= 40);
  });
});

describe("placeRedMarks", () => {
  it("keeps the chosen point and does not rewrite the box already on the page", async () => {
    const his = {
      id: "his",
      type: "text",
      by: "ipad",
      text: NOTE,
      x: 80,
      y: 120,
      w: 238.5,
      h: 16,
      size: 13,
    };
    const previous = { id: "old-red", type: "text", by: "ap-study", text: "0/2", x: 400, y: 120, w: 40, h: 16, size: 13 };
    const pdf = { type: "pdf", x: 36, y: 72, w: 612, h: 792 };
    const objects = [his, previous, pdf];
    /** @type {any[]} */
    const calls = [];
    const store = {
      async listObjects() {
        return objects.map((o) => ({ ...o }));
      },
      async applyOps(_pageId, req) {
        calls.push(req);
        return { ok: true };
      },
    };
    const surface = { x: 36, y: 72, w: 612, h: 792 };
    const scale = 612 / 816;
    const marks = [
      {
        page: 0,
        left: (his.x - surface.x) / scale,
        top: (his.y - surface.y) / scale,
        width: his.w / scale,
        height: 20,
        text: NOTE,
      },
      {
        page: 0,
        left: (his.x - surface.x) / scale,
        top: (his.y - surface.y) / scale + 24,
        width: his.w / scale,
        height: 20,
        text: "1/1",
      },
    ];
    const placed = await placeRedMarks("page", [surface], marks, { store });
    assert.equal(placed.ok, true);
    assert.equal(placed.marks, 2);
    assert.equal(his.h, 16);
    assert.equal(his.y, 120);
    assert.equal(his.text, NOTE);
    const ops = calls[0].ops;
    assert.equal(ops.some((op) => op.op === "del" && op.id === "his"), false);
    assert.equal(ops.some((op) => op.op === "del" && op.id === "old-red"), true);
    const notes = ops.filter((op) => op.op === "put").map((op) => op.object);
    const wanted = marks.map((mark) => markToText(surface, mark));
    assert.equal(notes[0].x, wanted[0].x);
    assert.equal(notes[0].y, wanted[0].y);
    assert.equal(notes[1].x, wanted[1].x);
    assert.equal(notes[1].y, wanted[1].y);
    assert.ok(notes[0].y < his.y + fittedTextBox(NOTE, his.w, 13).h);
  });
});
