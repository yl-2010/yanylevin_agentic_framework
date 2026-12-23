import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { importPdf, pdfLinksToWorld, pdfRunsToWorld, placePdfPages, readPdfText } from "./pdf.js";
import { renderRegion } from "./render.js";

describe("notebook pdf import", () => {
  it("rasterizes six pages and puts text boxes on the words", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-pdf-"));
    try {
      const bytes = buildSimplePdf(sixPages());
      const result = await importPdf({
        pageDir: dir,
        source: { kind: "bytes", bytes, name: "HW4.pdf" },
      });
      assert.equal(result.pages, 6);
      assert.equal(result.rasters.length, 6);
      assert.equal(result.texts.length, 6);
      assert.equal(result.entry.kind, "pdf");
      assert.equal(result.entry.pages, 6);
      assert.equal(result.entry.name, "HW4.pdf");
      const saved = await readFile(join(dir, result.file));
      assert.ok(saved.equals(bytes));

      for (let i = 0; i < 6; i++) {
        const png = await loadImage(join(dir, result.rasters[i]));
        assert.equal(png.width, 1224);
        assert.equal(png.height, 1584);
      }

      const page0 = await readPdfText(dir, result.assetId, 0);
      assert.equal(page0.hasText, true);
      assert.equal(page0.runs.some((run) => !run.str.trim()), false);
      const torque = runNamed(page0, "Torque");
      const left = runNamed(page0, "Left");
      const right = runNamed(page0, "Right");
      assert.ok(left.x + left.w < right.x);
      assert.ok(torque.y + torque.h < left.y);
      const pixels = await pagePixels(join(dir, result.rasters[0]));
      assert.equal(boxHasInk(pixels, torque), true);
      assert.equal(boxHasInk(pixels, left), true);
      assert.equal(boxHasInk(pixels, right), true);
      assert.equal(boxHasInk(pixels, { x: 4, y: 4, w: 24, h: 24 }), false);

      const page5 = await readPdfText(dir, result.assetId, 5);
      const top = runNamed(page5, "Top");
      const bottom = runNamed(page5, "Bottom");
      assert.ok(top.y < bottom.y);
      const last = await pagePixels(join(dir, result.rasters[5]));
      assert.equal(boxHasInk(last, top), true);
      assert.equal(boxHasInk(last, bottom), true);

      const placed = placePdfPages({
        assetId: result.assetId,
        sizes: result.sizes,
        x: 10,
        y: 20,
      });
      assert.equal(placed.length, 6);
      assert.equal(placed[0].locked, true);
      assert.equal(placed[0].w, 612);
      assert.equal(placed[0].h, 792);
      assert.equal(placed[1].y, 20 + 792 + 24);
      const world = pdfRunsToWorld(page0, placed[0]);
      const worldTorque = world.find((run) => run.str === "Torque");
      assert.equal(worldTorque.x, round2(placed[0].x + torque.x));
      assert.equal(worldTorque.y, round2(placed[0].y + torque.y));

      const shot = await renderRegion({
        pageDir: dir,
        page: { background: "#ffffff", assets: { [result.assetId]: result.entry } },
        objects: [placed[0]],
        rect: [placed[0].x, placed[0].y, 200, 120],
        scale: 1,
      });
      assert.ok((await countDark(shot.png)) > 10);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps web links, and reads them from a PDF placed before links were saved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-pdf-links-"));
    try {
      const link = (rect, uri) =>
        `<< /Type /Annot /Subtype /Link /Rect [${rect}] /A << /S /URI /URI (${uri}) >> >>`;
      const bytes = buildSimplePdf([textOps([{ str: "Watch", x: 72, y: 700, size: 18 }])], {
        annots: [link("72 696 130 714", "https://example.com/watch"), link("72 600 130 618", "javascript:alert\\(1\\)")],
      });
      const { assetId, sizes, texts } = await importPdf({ pageDir: dir, source: { kind: "bytes", bytes, name: "p.pdf" } });
      const want = [{ url: "https://example.com/watch", x: 72, y: 78, w: 58, h: 18 }];
      const doc = await readPdfText(dir, assetId, 0);
      assert.deepEqual(doc.links, want);
      const [placed] = placePdfPages({ assetId, sizes, x: 10, y: 20, width: 306 });
      assert.deepEqual(pdfLinksToWorld(doc, placed), [{ url: want[0].url, x: 46, y: 59, w: 29, h: 9 }]);

      delete doc.links;
      await writeFile(join(dir, texts[0]), JSON.stringify(doc));
      assert.deepEqual((await readPdfText(dir, assetId, 0)).links, want);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records a scan page as having no text layer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-pdf-blank-"));
    const projects = join(dir, "Projects");
    try {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(projects);
      const bytes = buildSimplePdf(["q\nQ\n"]);
      const src = join(projects, "scan.pdf");
      await writeFile(src, bytes);
      const result = await importPdf({
        pageDir: dir,
        projectsRoot: projects,
        source: { kind: "projects", path: "scan.pdf", name: "scan.pdf" },
      });
      assert.equal(result.pages, 1);
      const text = await readPdfText(dir, result.assetId, 0);
      assert.equal(text.hasText, false);
      assert.deepEqual(text.runs, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function round2(n) {
  return Math.round(n * 100) / 100;
}

function runNamed(doc, str) {
  const run = doc.runs.find((row) => row.str === str);
  assert.ok(run, `missing run ${str}`);
  return run;
}

function sixPages() {
  return [
    textOps([
      { str: "Torque", x: 72, y: 720, size: 24 },
      { str: "Left", x: 72, y: 400, size: 18 },
      { str: "Right", x: 400, y: 400, size: 18 },
    ]),
    textOps([{ str: "Friction", x: 72, y: 700, size: 18 }]),
    textOps([{ str: "Normal", x: 72, y: 700, size: 18 }]),
    textOps([{ str: "Weight", x: 72, y: 700, size: 18 }]),
    textOps([{ str: "Tension", x: 72, y: 700, size: 18 }]),
    textOps([
      { str: "Top", x: 72, y: 740, size: 18 },
      { str: "Bottom", x: 72, y: 72, size: 18 },
    ]),
  ];
}

function textOps(lines) {
  const parts = ["BT"];
  for (const line of lines) {
    parts.push(`/F1 ${line.size} Tf`);
    parts.push(`1 0 0 1 ${line.x} ${line.y} Tm`);
    parts.push(`(${line.str}) Tj`);
  }
  parts.push("ET");
  return parts.join("\n");
}

function buildSimplePdf(pages, { width = 612, height = 792, annots = [] } = {}) {
  const chunks = [];
  let len = 0;
  const offsets = [];
  const push = (s) => {
    const buf = Buffer.from(s, "latin1");
    chunks.push(buf);
    len += buf.length;
  };
  push("%PDF-1.4\n");
  const start = (n) => {
    offsets[n] = len;
  };
  start(1);
  push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  start(3);
  push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  const pageIds = [];
  const contentIds = [];
  let next = 4;
  for (let i = 0; i < pages.length; i++) {
    pageIds.push(next);
    contentIds.push(next + 1);
    next += 2;
  }
  start(2);
  push(
    `2 0 obj\n<< /Type /Pages /Count ${pages.length} /Kids [${pageIds
      .map((id) => `${id} 0 R`)
      .join(" ")}] >>\nendobj\n`
  );
  pages.forEach((content, i) => {
    const stream = content.endsWith("\n") ? content : `${content}\n`;
    start(pageIds[i]);
    push(
      `${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[i]} 0 R /Annots [${annots.join(" ")}] >>\nendobj\n`
    );
    start(contentIds[i]);
    push(
      `${contentIds[i]} 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`
    );
  });
  const xrefAt = len;
  let xref = `xref\n0 ${next}\n0000000000 65535 f \n`;
  for (let i = 1; i < next; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size ${next} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

async function pagePixels(path) {
  const img = await loadImage(path);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  return { ctx, width: img.width, height: img.height, scale: 2 };
}

function boxHasInk(pixels, run) {
  const x = Math.max(0, Math.floor(run.x * pixels.scale));
  const y = Math.max(0, Math.floor(run.y * pixels.scale));
  const w = Math.min(pixels.width - x, Math.max(1, Math.ceil(run.w * pixels.scale)));
  const h = Math.min(pixels.height - y, Math.max(1, Math.ceil(run.h * pixels.scale)));
  if (w <= 0 || h <= 0) return false;
  const data = pixels.ctx.getImageData(x, y, w, h).data;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] < 80 && data[i + 1] < 80 && data[i + 2] < 80) return true;
  }
  return false;
}

async function countDark(png) {
  const img = await loadImage(png);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, img.width, img.height).data;
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] < 40 && data[i + 1] < 40 && data[i + 2] < 40) n += 1;
  }
  return n;
}
