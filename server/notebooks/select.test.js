import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { AGENT_ORANGE, renderSelection, selectObjects, selectResult } from "./select.js";

const fat = [0, 0, 320, 220];
const objects = [
  {
    id: "stroke-a",
    type: "stroke",
    ink: "pen",
    color: "#1c1c1c",
    width: 8,
    by: "ipad",
    z: "a0",
    rev: 3,
    updated: "2026-12-01T00:00:00.000Z",
    bbox: fat,
    pts: [
      [20, 100, 0.5],
      [300, 100, 0.5],
    ],
  },
  {
    id: "stroke-b",
    type: "stroke",
    ink: "pen",
    color: "#fd5802",
    width: 6,
    by: "agent:sess-1",
    agentic: "batch-1",
    z: "a1",
    rev: 4,
    updated: "2026-12-01T02:00:00.000Z",
    bbox: fat,
    pts: [
      [200, 20, 0.5],
      [200, 180, 0.5],
    ],
  },
  {
    id: "text-in",
    type: "text",
    by: "ipad",
    z: "a2",
    rev: 5,
    color: "#1c1c1c",
    text: "inside the box",
    x: 410,
    y: 410,
    w: 60,
    h: 40,
    bbox: [410, 410, 470, 450],
    updated: "2026-12-01T01:00:00.000Z",
  },
  {
    id: "text-over",
    type: "text",
    by: "agent:sess-2",
    z: "a3",
    rev: 6,
    color: "#333333",
    text: "hangs out",
    x: 500,
    y: 430,
    w: 60,
    h: 70,
    bbox: [500, 430, 560, 500],
    updated: "2026-12-01T03:00:00.000Z",
  },
  {
    id: "text-out",
    type: "text",
    by: "ipad",
    z: "a4",
    rev: 2,
    color: "#1c1c1c",
    text: "elsewhere",
    x: 700,
    y: 700,
    w: 60,
    h: 40,
    bbox: [700, 700, 760, 740],
    updated: "2026-12-01T00:30:00.000Z",
  },
  {
    id: "gone",
    type: "stroke",
    deleted: true,
    by: "ipad",
    z: "a9",
    pts: [
      [160, 120, 0.5],
      [161, 120, 0.5],
    ],
    bbox: [150, 110, 170, 130],
  },
];

function ids(rows) {
  return rows.map((row) => row.id).sort();
}

function bboxHolds(bbox, x, y) {
  return x >= bbox[0] && x <= bbox[2] && y >= bbox[1] && y <= bbox[3];
}

describe("notebook selection", () => {
  it("hits the stroke outline, not the shared bbox", () => {
    const a = objects.find((object) => object.id === "stroke-a");
    const b = objects.find((object) => object.id === "stroke-b");
    assert.equal(bboxHolds(a.bbox, 50, 100), true);
    assert.equal(bboxHolds(b.bbox, 50, 100), true);
    assert.equal(bboxHolds(a.bbox, 200, 40), true);
    assert.equal(bboxHolds(b.bbox, 200, 40), true);

    const onA = selectObjects({ objects, at: [50, 100] });
    assert.deepEqual(ids(onA), ["stroke-a"]);
    assert.equal(onA[0].by, "ipad");
    assert.equal(onA[0].summary, "pen stroke");

    const onB = selectObjects({ objects, at: [200, 40] });
    assert.deepEqual(ids(onB), ["stroke-b"]);

    assert.deepEqual(ids(selectObjects({ objects, at: [200, 100] })), ["stroke-a", "stroke-b"]);
    assert.deepEqual(ids(selectObjects({ objects, at: [10, 10] })), []);
  });

  it("filters by author, batch, color, time, and contains", () => {
    assert.deepEqual(ids(selectObjects({ objects, by: "ipad" })), ["stroke-a", "text-in", "text-out"]);
    assert.deepEqual(ids(selectObjects({ objects, by: "agent" })), ["stroke-b", "text-over"]);
    assert.deepEqual(ids(selectObjects({ objects, by: "me", me: "sess-1" })), ["stroke-b"]);
    assert.deepEqual(ids(selectObjects({ objects, by: "sess-2" })), ["text-over"]);
    assert.deepEqual(ids(selectObjects({ objects, agentic: "batch-1" })), ["stroke-b"]);
    assert.deepEqual(ids(selectObjects({ objects, color: "#FD5802" })), ["stroke-b"]);
    assert.deepEqual(ids(selectObjects({ objects, createdAfter: "2026-12-01T01:30:00.000Z" })), [
      "stroke-b",
      "text-over",
    ]);

    const rect = [400, 400, 120, 80];
    assert.deepEqual(ids(selectObjects({ objects, rect, contains: "full", type: "text" })), ["text-in"]);
    assert.deepEqual(ids(selectObjects({ objects, rect, contains: "touch", type: "text" })), [
      "text-in",
      "text-over",
    ]);
    const strokeRect = [30, 90, 40, 20];
    const strokeTouch = ids(selectObjects({ objects, rect: strokeRect, contains: "touch" }));
    assert.deepEqual(strokeTouch, ["stroke-a"]);
    assert.deepEqual(ids(selectObjects({ objects, rect: strokeRect, contains: "full" })), []);
    const touch = ids(selectObjects({ objects, rect, contains: "touch" }));
    assert.equal(touch.includes("stroke-a"), false);
    assert.equal(touch.includes("stroke-b"), false);
    assert.equal(touch.includes("text-out"), false);
    assert.ok(touch.includes("text-in"));
    assert.ok(touch.includes("text-over"));
    const full = ids(selectObjects({ objects, rect, contains: "full" }));
    assert.deepEqual(full, ["text-in"]);

    const polygon = [
      [400, 400],
      [490, 400],
      [490, 470],
      [400, 470],
    ];
    assert.deepEqual(
      ids(selectObjects({ objects, polygon, contains: "full", type: "text" })),
      ["text-in"]
    );
  });

  it("caps the rows and outlines the selection in agent orange", async () => {
    const limited = selectResult({ objects, by: "ipad", limit: 1 });
    assert.equal(limited.matches.length, 1);
    assert.equal(limited.truncated, true);
    assert.equal(limited.total, 3);
    assert.equal(limited.matches[0].id, "text-out");

    const preview = await renderSelection({
      objects,
      at: [50, 100],
      page: { background: "#ffffff" },
      scale: 2,
    });
    assert.deepEqual(ids(preview.matches), ["stroke-a"]);
    const img = await loadImage(preview.png);
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    const orange = [parseInt(AGENT_ORANGE.slice(1, 3), 16), parseInt(AGENT_ORANGE.slice(3, 5), 16), parseInt(AGENT_ORANGE.slice(5, 7), 16)];
    let near = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (
        Math.abs(data[i] - orange[0]) < 40 &&
        Math.abs(data[i + 1] - orange[1]) < 50 &&
        data[i + 2] < 80 &&
        data[i] > data[i + 1]
      ) {
        near += 1;
      }
    }
    assert.ok(near > 10, `expected orange outline pixels, saw ${near}`);
  });
});
