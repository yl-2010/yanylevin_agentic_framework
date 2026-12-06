import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { placeRedMarks } from "./ap-study-write.js";
import { canvasNoteHeight, fittedTextBox, placeTextClear } from "./write-place.js";

const NOTE = "9.5/20 · Name the law that makes your answer true";

describe("placeTextClear", () => {
  it("moves a new box below a short saved note that draws tall", () => {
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
    const next = placeTextClear(
      { type: "text", x: 100, y: 216, w: 238.5, h: 20, size: 13, text: "1/1" },
      [saved]
    );
    assert.ok(next.y >= 200 + fit.h, `y ${next.y} drawn ${fit.h}`);
    assert.equal(saved.x, 100);
    assert.equal(saved.y, 200);
    assert.equal(saved.w, 238.5);
    assert.equal(saved.h, 16);
    assert.equal(saved.text, NOTE);
  });

  it("keeps a box that already misses the note, the ink, and the PDF", () => {
    const saved = { type: "text", x: 100, y: 200, w: 238.5, h: 40, size: 13, text: NOTE };
    const pdf = { type: "pdf", x: 36, y: 72, w: 612, h: 792 };
    const pageImage = { type: "image", x: 36, y: 900, w: 612, h: 792 };
    const clear = placeTextClear({ x: 100, y: 260, w: 180, h: 20, size: 13, text: "1/1" }, [saved, pdf, pageImage]);
    assert.equal(clear.x, 100);
    assert.equal(clear.y, 260);
  });

  it("moves down off ink and off a smaller image", () => {
    const stroke = { type: "stroke", width: 2, pts: [[80, 150], [220, 150]] };
    const moved = placeTextClear({ x: 90, y: 140, w: 80, h: 20, size: 13, text: "0/2" }, [stroke]);
    assert.equal(moved.x, 90);
    assert.ok(moved.y >= 151);
    const photo = { type: "image", x: 40, y: 40, w: 120, h: 80 };
    const offPhoto = placeTextClear({ x: 50, y: 50, w: 60, h: 20, size: 13, text: "note" }, [photo]);
    assert.ok(offPhoto.y >= 120);
  });

  it("separates two new boxes and leaves an open spot where it was", () => {
    const first = { type: "text", x: 10, y: 10, w: 200, h: 40, size: 13, text: "first line of the note" };
    const second = { type: "text", x: 10, y: 20, w: 200, h: 40, size: 13, text: "second line of the note" };
    const a = placeTextClear(first, []);
    const b = placeTextClear(second, [a]);
    assert.equal(a.x, 10);
    assert.equal(a.y, 10);
    assert.ok(b.y >= a.y + a.h);
    assert.equal(b.x, 10);
  });

  it("reserves the canvas height for the sentence that used to be 16pt", () => {
    const px = canvasNoteHeight(NOTE, 318);
    const fit = fittedTextBox(NOTE, 318 * (612 / 816), 13);
    assert.ok(px * (612 / 816) >= fit.h);
    assert.ok(fit.h >= 40);
  });
});

describe("placeRedMarks", () => {
  it("places the next red note off his text and does not rewrite that box", async () => {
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
    const placed = await placeRedMarks(
      "page",
      [surface],
      [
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
          top: (his.y - surface.y) / scale + 8,
          width: his.w / scale,
          height: 20,
          text: `${NOTE} again`,
        },
      ],
      { store }
    );
    assert.equal(placed.ok, true);
    assert.equal(placed.marks, 2);
    assert.equal(his.h, 16);
    assert.equal(his.y, 120);
    assert.equal(his.text, NOTE);
    const ops = calls[0].ops;
    assert.equal(ops.some((op) => op.op === "del" && op.id === "his"), false);
    assert.equal(ops.some((op) => op.op === "del" && op.id === "old-red"), true);
    const notes = ops.filter((op) => op.op === "put").map((op) => op.object);
    const drawnBottom = his.y + fittedTextBox(NOTE, his.w, 13).h;
    for (const note of notes) {
      assert.ok(note.y >= drawnBottom, `note y ${note.y} drawn ${drawnBottom}`);
    }
    const [a, b] = notes;
    const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    assert.equal(overlap, false);
  });
});
