import palette from "../../brand/palette.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import {
  FALLBACK_FONT_FAMILY,
  registerRenderFonts,
  renderRegion,
  renderThumbnail,
  renderTile,
} from "./render.js";

const fixtureDir = fileURLToPath(new URL("./fixtures/", import.meta.url));

describe("notebook render", () => {
  it("registers the bundled face when SF Pro is not on the machine", () => {
    const fonts = registerRenderFonts();
    assert.equal(fonts.fallback, FALLBACK_FONT_FAMILY);
    if (process.platform !== "darwin") assert.equal(fonts.sfPro, false);
  });

  it("matches the fixture golden within a small pixel tolerance", async () => {
    const fixture = JSON.parse(await readFile(join(fixtureDir, "page.json"), "utf8"));
    const first = await renderFixture(fixture);
    const second = await renderFixture(fixture);
    assert.ok(first.png.equals(second.png), "two renders of the fixture differed");
    assert.ok(await countDark(first.png) > 40, "fixture render has no ink");
    const goldenPath = join(fixtureDir, "golden.png");
    if (process.env.WRITE_GOLDEN === "1") await writeFile(goldenPath, first.png);
    const golden = await readFile(goldenPath);
    const diff = await pngDiff(first.png, golden);
    assert.ok(diff.ratio < 0.002, `pixel mismatch ${diff.ratio}`);
    assert.ok(diff.mean < 1.5, `mean channel mismatch ${diff.mean}`);
  });

  it("fills with the page hex and uses white when it is missing", async () => {
    const plain = await renderRegion({ objects: [], rect: [0, 0, 8, 8], scale: 1 });
    await assertFill(plain.png, [255, 255, 255, 255]);
    const tinted = await renderRegion({
      page: { background: "#1b7d8a" },
      objects: [],
      rect: [0, 0, 6, 4],
      scale: 1,
    });
    await assertFill(tinted.png, [0x1b, 0x7d, 0x8a, 255]);
    const bad = await renderRegion({
      page: { background: "paper" },
      objects: [],
      rect: [0, 0, 3, 3],
      scale: 1,
    });
    await assertFill(bad.png, [255, 255, 255, 255]);
  });

  it("draws SF Pro text with the fallback face", async () => {
    const rendered = await renderRegion({
      page: { background: "#ffffff" },
      objects: [
        {
          id: "t",
          type: "text",
          x: 8,
          y: 8,
          w: 200,
          h: 40,
          text: "Torque",
          font: "SF Pro",
          size: 22,
          color: "#111111",
        },
      ],
      rect: [0, 0, 220, 56],
      scale: 2,
    });
    assert.ok((await countDark(rendered.png)) > 20);
  });

  it("draws text that does not fit the box", async () => {
    const rendered = await renderRegion({
      page: { background: "#ffffff" },
      objects: [
        {
          id: "t",
          type: "text",
          x: 4,
          y: 4,
          w: 36,
          h: 8,
          text: "normal force on the ramp",
          size: 16,
          color: "#111111",
        },
      ],
      rect: [0, 0, 240, 140],
      scale: 2,
    });
    const below = await countBand(rendered.png, 28, 140, (r, g, b) => r < 40 && g < 40 && b < 40);
    assert.ok(below > 20, "the rest of the note was clipped to the box");
  });

  it("shows a link's label in the accent with an underline, and never its address", async () => {
    const shot = (text, background = "#ffffff") =>
      renderRegion({
        page: { background },
        objects: [{ id: "t", type: "text", x: 10, y: 10, w: 400, h: 30, size: 20, text, color: "#111111" }],
        rect: [0, 0, 420, 50],
        scale: 2,
      });
    const near = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
      return (x, y, z) => Math.abs(x - r) < 12 && Math.abs(y - g) < 12 && Math.abs(z - b) < 12;
    };
    const { light, dark } = palette.personal.accent;
    const linked = await shot("Watch [the video](https://example.com/a/very/long/address)");
    assert.ok((await countWhere(linked.png, near(light))) > 100);
    assert.equal(await countWhere((await shot("Watch the video")).png, near(light)), 0);
    assert.ok((await countWhere((await shot("[the video](https://example.com)", "#101010")).png, near(dark))) > 100);
    const ink = (png) => countWhere(png, (r, g, b) => r < 60 && g < 60 && b < 60);
    assert.equal(await ink(linked.png), await ink((await shot("Watch ")).png), "the address is not drawn");
  });

  it("paints marker ink with alpha instead of a solid fill", async () => {
    const rendered = await renderRegion({
      page: { background: "#fdfcf8" },
      objects: [
        {
          id: "m",
          type: "stroke",
          ink: "marker",
          color: "#ffe066",
          width: 18,
          pts: [
            [20, 30, 0.7],
            [180, 30, 0.7],
          ],
        },
      ],
      rect: [0, 0, 200, 60],
      scale: 2,
    });
    const tinted = await countWhere(rendered.png, (r, g, b) => r > 230 && g > 190 && b > 140 && b < 230);
    const solid = await countWhere(rendered.png, (r, g, b) => r > 230 && g > 180 && b < 130);
    assert.ok(tinted > 30, "marker did not land as a translucent yellow");
    assert.equal(solid, 0);
  });

  it("draws an image from the page assets map", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-render-"));
    try {
      const canvas = createCanvas(20, 10);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#cc2211";
      ctx.fillRect(0, 0, 20, 10);
      const png = Buffer.from(await canvas.encode("png"));
      await writeFile(join(dir, "red.png"), png);
      const rendered = await renderRegion({
        pageDir: dir,
        page: { background: "#ffffff", assets: { red: { file: "red.png", kind: "image" } } },
        objects: [{ id: "im", type: "image", asset: "red", x: 10, y: 10, w: 40, h: 20 }],
        rect: [0, 0, 80, 50],
        scale: 2,
      });
      const reds = await countWhere(rendered.png, (r, g, b) => r > 160 && g < 80 && b < 80);
      assert.ok(reds > 20);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("caches a tile preview until the rev changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-tile-"));
    try {
      const objects = [
        {
          id: "s",
          type: "stroke",
          ink: "pen",
          color: "#111111",
          width: 4,
          pts: [
            [20, 20, 0.5],
            [80, 60, 0.5],
          ],
        },
      ];
      const tile = { tile: [0, 0], rev: 3, objects };
      const first = await renderTile({ pageDir: dir, tile, scale: 1, maxEdge: 128 });
      assert.equal(first.cached, false);
      assert.equal(first.rect.x, 0);
      const cached = await renderTile({ pageDir: dir, tile, scale: 1, maxEdge: 128 });
      assert.equal(cached.cached, true);
      assert.ok(cached.png.equals(first.png));
      const again = await renderTile({
        pageDir: dir,
        tile: { tile: [-1, 2], rev: 1, objects: [] },
        scale: 1,
        maxEdge: 64,
      });
      assert.equal(again.rect.x, -2048);
      assert.equal(again.rect.y, 4096);
      const next = await renderTile({
        pageDir: dir,
        tile: { tile: [0, 0], rev: 4, objects },
        scale: 1,
        maxEdge: 128,
      });
      assert.equal(next.cached, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("highlights only the asked agentic strokes and leaves faded ink off the page", async () => {
    const oldStroke = {
      id: "old",
      type: "stroke",
      ink: "pen",
      color: "#32245C",
      width: 4,
      agentic: "batch-old",
      pts: [
        [12, 24],
        [100, 24],
      ],
    };
    const nextStroke = {
      id: "next",
      type: "stroke",
      ink: "pen",
      color: "#32245C",
      width: 4,
      agentic: "batch-next",
      pts: [
        [12, 70],
        [100, 70],
      ],
    };
    const faded = {
      id: "gone",
      type: "stroke",
      ink: "pen",
      color: "#111111",
      width: 10,
      faded: true,
      agentic: "batch-old",
      pts: [
        [12, 48],
        [100, 48],
      ],
    };
    const rect = [0, 0, 120, 96];
    const plain = await renderRegion({
      page: { background: "#ffffff" },
      objects: [oldStroke, nextStroke, faded],
      rect,
      scale: 2,
    });
    const marked = await renderRegion({
      page: { background: "#ffffff" },
      objects: [oldStroke, nextStroke, faded],
      rect,
      scale: 2,
      highlightIds: ["next", "gone"],
    });
    const tint = (r, g, b) => b > r + 4 && r < 246 && b < 252 && g < 246;
    const dark = (r, g, b) => r < 80 && g < 80 && b < 80;
    // 4pt off the centerline: inside a width+6 halo, outside the solid pen.
    assert.equal(await countBand(plain.png, 40, 44, tint), 0);
    assert.equal(await countBand(marked.png, 40, 44, tint), 0);
    assert.equal(await countBand(plain.png, 132, 136, tint), 0);
    assert.ok((await countBand(marked.png, 132, 136, tint)) > 20);
    assert.equal(await countBand(plain.png, 90, 102, dark), 0);
    assert.equal(await countBand(marked.png, 90, 102, dark), 0);
  });

  it("writes a content-bounds thumbnail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-thumb-"));
    try {
      const fixture = JSON.parse(await readFile(join(fixtureDir, "page.json"), "utf8"));
      const thumb = await renderThumbnail({
        pageDir: dir,
        page: fixture.page,
        objects: fixture.objects,
        maxEdge: 120,
      });
      const saved = await readFile(join(dir, "previews", "thumb.png"));
      assert.ok(saved.equals(thumb.png));
      assert.ok(Math.max(thumb.width, thumb.height) <= 120);
      assert.equal(saved[0], 0x89);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function renderFixture(fixture) {
  return renderRegion({
    pageDir: fixtureDir,
    page: fixture.page,
    objects: fixture.objects,
    rect: fixture.rect,
    scale: fixture.scale,
  });
}

async function raster(png) {
  const img = await loadImage(png);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  return { canvas, ctx, width: img.width, height: img.height };
}

async function assertFill(png, rgba) {
  const { ctx, width, height } = await raster(png);
  const data = ctx.getImageData(0, 0, width, height).data;
  assert.ok(data.length > 0);
  for (let i = 0; i < data.length; i += 4) {
    assert.deepEqual([data[i], data[i + 1], data[i + 2], data[i + 3]], rgba);
  }
}

async function countDark(png) {
  return countWhere(png, (r, g, b) => r < 40 && g < 40 && b < 40);
}

async function countBand(png, y0, y1, pred) {
  const { ctx, width, height } = await raster(png);
  const data = ctx.getImageData(0, 0, width, height).data;
  const top = Math.max(0, y0);
  const bottom = Math.min(height, y1);
  let n = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (pred(data[i], data[i + 1], data[i + 2], data[i + 3])) n += 1;
    }
  }
  return n;
}

async function countWhere(png, pred) {
  const { ctx, width, height } = await raster(png);
  const data = ctx.getImageData(0, 0, width, height).data;
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (pred(data[i], data[i + 1], data[i + 2], data[i + 3])) n += 1;
  }
  return n;
}

async function pngDiff(a, b) {
  const left = await raster(a);
  const right = await raster(b);
  if (left.width !== right.width || left.height !== right.height) {
    return { ratio: 1, mean: 255 };
  }
  const da = left.ctx.getImageData(0, 0, left.width, left.height).data;
  const db = right.ctx.getImageData(0, 0, right.width, right.height).data;
  let bad = 0;
  let sum = 0;
  const pixels = da.length / 4;
  for (let i = 0; i < da.length; i += 4) {
    let off = false;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(da[i + c] - db[i + c]);
      sum += d;
      if (d > 8) off = true;
    }
    if (off) bad += 1;
  }
  return { ratio: bad / pixels, mean: sum / (pixels * 4) };
}
