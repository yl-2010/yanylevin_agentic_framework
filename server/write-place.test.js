import assert from "node:assert/strict";
import { describe, it } from "node:test";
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

