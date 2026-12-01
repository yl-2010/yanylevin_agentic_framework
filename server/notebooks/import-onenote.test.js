import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotebookStore } from "./store.js";
import {
  IMPORT_BY,
  MAP_NAME,
  importOnenoteNotebook,
  inkToStrokes,
  parseOnenoteHtml,
  readOnlyGraph,
} from "./import-onenote.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

describe("onenote page conversion", () => {
  it("keeps text, images, and PDF attachments at their page positions", () => {
    const parsed = parseOnenoteHtml(`<html><body style="font-family:Calibri;font-size:11pt">
      <div style="position:absolute;left:912px;top:96px;width:440px">
        <p><span style="font-weight:bold">AP: Physics 2</span></p>
        <p>Yesterday: 10 of 12.</p>
      </div>
      <div style="position:absolute;left:48px;top:120px;width:80px"><br /></div>
      <img alt="page 1" width="816" height="1056" src="https://example.test/a.png" style="position:absolute;left:48px;top:96px" />
      <div style="position:absolute;left:48px;top:6720px;width:816px">
        <p>PDF copy</p>
        <object data-attachment="work.pdf" type="application/pdf" data="https://example.test/work.pdf" />
        <object data-attachment="notes.docx" type="application/vnd.openxmlformats-officedocument.wordprocessingml.document" data="https://example.test/notes.docx" />
      </div>
    </body></html>`);

    assert.equal(parsed.texts.length, 2);
    const note = parsed.texts.find((t) => t.text.startsWith("AP:"));
    assert.equal(note.text, "AP: Physics 2\nYesterday: 10 of 12.");
    assert.equal(note.x, 684);
    assert.equal(note.y, 72);
    assert.equal(note.w, 330);
    assert.equal(note.font, "Calibri");
    assert.equal(note.size, 11);

    const label = parsed.texts.find((t) => t.text === "PDF copy");
    assert.equal(label.x, 36);
    assert.equal(label.y, 5040);

    assert.equal(parsed.images.length, 1);
    assert.equal(parsed.images[0].x, 36);
    assert.equal(parsed.images[0].y, 72);
    assert.equal(parsed.images[0].w, 612);
    assert.equal(parsed.images[0].h, 792);
    assert.equal(parsed.images[0].url, "https://example.test/a.png");

    assert.equal(parsed.pdfs.length, 1);
    assert.equal(parsed.pdfs[0].name, "work.pdf");
    assert.equal(parsed.pdfs[0].x, 36);
    assert.ok(parsed.pdfs[0].y > label.y);
    assert.equal(parsed.pdfs[0].w, 612);
    assert.equal(parsed.skipped.length, 1);
    assert.equal(parsed.skipped[0].name, "notes.docx");
  });

  it("turns ink into strokes and drops erasers", () => {
    const strokes = inkToStrokes(`<?xml version="1.0"?>
      <inkml:ink xmlns:inkml="http://www.w3.org/2003/InkML">
        <inkml:definitions>
          <inkml:brush xml:id="pen"><inkml:brushProperty name="width" value="26.25" units="himetric" /><inkml:brushProperty name="color" value="#004F8B" /><inkml:brushProperty name="rasterOp" value="copyPen" /><inkml:brushProperty name="ignorePressure" value="false" /></inkml:brush>
          <inkml:brush xml:id="hi"><inkml:brushProperty name="width" value="80" /><inkml:brushProperty name="color" value="#FFFF00" /><inkml:brushProperty name="rasterOp" value="maskPen" /></inkml:brush>
          <inkml:brush xml:id="erase"><inkml:brushProperty name="color" value="#FFFFFF" /><inkml:brushProperty name="rasterOp" value="maskPen" /></inkml:brush>
        </inkml:definitions>
        <inkml:trace brushRef="#pen">2540 5080 16384,'2540 '0 '0</inkml:trace>
        <inkml:trace brushRef="#hi">1000 1000 8000</inkml:trace>
        <inkml:trace brushRef="#erase">100 100 100</inkml:trace>
      </inkml:ink>`);
    assert.equal(strokes.length, 2);
    const pen = strokes.find((s) => s.ink === "pen");
    assert.equal(pen.color, "#004f8b");
    assert.equal(pen.width, 1.13);
    assert.deepEqual(pen.pts[0], [72, 144, 1]);
    assert.deepEqual(pen.pts[1], [144, 144, 1]);
    const marker = strokes.find((s) => s.ink === "marker");
    assert.equal(marker.color, "#ffff00");
  });

  it("refuses a write to OneNote", async () => {
    let called = false;
    const graph = readOnlyGraph(async () => {
      called = true;
    });
    await assert.rejects(() => graph("DELETE", "https://graph.microsoft.com/v1.0/me/onenote/pages/1", "t"), /refused DELETE/);
    assert.equal(called, false);
  });
});

describe("onenote notebook import", () => {
  it("copies a notebook and refreshes it without duplicating pages", { timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "nb-import-"));
    const store = new NotebookStore({ root });
    const pdf = buildSimplePdf(["BT\n/F1 18 Tf\n1 0 0 1 72 720 Tm\n(Packet) Tj\nET\n"]);
    const state = fixture(pdf);
    const graph = fakeGraph(state);
    try {
      const first = await importOnenoteNotebook({
        token: "t",
        store,
        graph,
        notebookName: "AP Study 2026-27",
        log() {},
      });
      assert.equal(first.sections, 2);
      assert.equal(first.pages, 3);
      assert.equal(first.created, 3);
      assert.equal(first.objects.image, 1);
      assert.equal(first.objects.pdf, 1);
      assert.equal(first.objects.text, 3);
      assert.equal(first.objects.stroke, 1);
      assert.equal(first.warnings.length, 1);
      assert.equal(first.warnings[0].page, "Setup note");
      assert.equal(first.warnings[0].name, "notes.docx");
      assert.ok(graph.urls.every((url) => !/\/notebooks['"]?$/.test(url)));
      assert.ok(graph.methods.every((method) => method === "GET"));

      const tree = await store.listTree();
      assert.equal(tree.length, 1);
      assert.equal(tree[0].title, "AP Study 2026-27");
      assert.deepEqual(
        tree[0].sections.map((s) => s.title),
        ["Nov 2026", "Setup test"]
      );
      assert.deepEqual(
        tree[0].sections[0].pages.map((p) => p.title),
        ["Tue Nov 24 AP packet: Physics 2 diagnostic", "Wed Nov 25 AP packet: US History diagnostic"]
      );
      const pageId = tree[0].sections[0].pages[0].id;
      const opened = await store.getPage(pageId);
      assert.equal(opened.page.background, "#FFFFFF");
      const objects = await store.listObjects(pageId);
      assert.ok(objects.every((o) => o.by === IMPORT_BY));
      const image = objects.find((o) => o.type === "image");
      assert.equal(image.x, 36);
      assert.equal(image.y, 72);
      assert.equal(image.w, 612);
      assert.equal(image.h, 792);
      const text = objects.find((o) => o.type === "text");
      assert.equal(text.text, "PDF copy");
      assert.equal(text.x, 36);
      const placed = objects.find((o) => o.type === "pdf");
      assert.equal(placed.x, 36);
      assert.ok(placed.y > text.y);
      assert.equal(placed.locked, true);
      const assets = await readdir(join(opened.page ? (await store.pageDir(pageId)) : "", "assets"));
      assert.equal(assets.length, 2);

      graph.urls.length = 0;
      const second = await importOnenoteNotebook({
        token: "t",
        store,
        graph,
        notebookName: "AP Study 2026-27",
        log() {},
      });
      assert.equal(second.skipped, 3);
      assert.equal(second.created, 0);
      assert.equal(second.replaced, 0);
      assert.equal((await store.listTree())[0].sections.reduce((n, s) => n + s.pages.length, 0), 3);
      assert.equal(graph.urls.some((url) => url.includes("/content")), false);
      const same = await store.listTree();
      assert.equal(same[0].sections[0].pages[0].id, pageId);

      state.pages[0].lastModifiedDateTime = "2026-11-27T04:12:32Z";
      state.htmls[state.pages[0].id] = state.htmls[state.pages[0].id].replace("PDF copy", "PDF copy revised");
      state.pages.splice(2, 1);
      state.sectionPages["sec-setup"] = [];
      graph.urls.length = 0;
      const third = await importOnenoteNotebook({
        token: "t",
        store,
        graph,
        notebookName: "AP Study 2026-27",
        log() {},
      });
      assert.equal(third.replaced, 1);
      assert.equal(third.skipped, 1);
      assert.equal(third.removed, 1);
      const after = await store.listTree();
      const titles = after[0].sections.flatMap((s) => s.pages.map((p) => p.title));
      assert.deepEqual(titles, [
        "Tue Nov 24 AP packet: Physics 2 diagnostic",
        "Wed Nov 25 AP packet: US History diagnostic",
      ]);
      assert.notEqual(after[0].sections[0].pages[0].id, pageId);
      const rewritten = await store.listObjects(after[0].sections[0].pages[0].id);
      assert.equal(rewritten.find((o) => o.type === "text").text, "PDF copy revised");
      const mapDir = (await store.index.lookup(after[0].id, "notebook")).dir;
      const names = await readdir(mapDir);
      assert.ok(names.includes(MAP_NAME));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not create a missing OneNote notebook", async () => {
    const root = await mkdtemp(join(tmpdir(), "nb-import-missing-"));
    const store = new NotebookStore({ root });
    const calls = [];
    const graph = async (method, url) => {
      calls.push(`${method} ${url}`);
      if (String(url).includes("$filter=")) return { value: [] };
      throw new Error(`unexpected ${url}`);
    };
    try {
      await assert.rejects(
        () => importOnenoteNotebook({ token: "t", store, graph, notebookName: "Missing notebook", log() {} }),
        /not found/
      );
      assert.equal((await store.listTree()).length, 0);
      assert.ok(calls.every((line) => line.startsWith("GET ")));
      assert.equal(calls.length, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function pageRaw(id, title, modified, guid) {
  return {
    id,
    title,
    lastModifiedDateTime: modified,
    links: {
      oneNoteClientUrl: { href: `onenote:https://example.test/notebook?page-id=${guid}&end` },
      oneNoteWebUrl: { href: "https://example.test/notebook" },
    },
  };
}

function fixture(pdf) {
  const packet = pageRaw(
    "1-packet",
    "Tue Nov 24 AP packet: Physics 2 diagnostic",
    "2026-11-26T04:12:32Z",
    "ca999452-581c-4f2f-96af-6d727b3b80bf"
  );
  const next = pageRaw(
    "1-next",
    "Wed Nov 25 AP packet: US History diagnostic",
    "2026-11-26T10:49:27Z",
    "7928514e-b4ea-401f-872f-148545a2f348"
  );
  const setup = pageRaw(
    "1-setup",
    "Setup note",
    "2026-11-23T20:49:21Z",
    "7a689e4a-6a25-4930-b68d-57fbb5fae8e0"
  );
  const packetHtml = `<html><body style="font-family:Calibri;font-size:11pt" data-absolute-enabled="true">
    <img alt="page 1" width="816" height="1056" src="https://example.test/page.png" style="position:absolute;left:48px;top:96px" />
    <div style="position:absolute;left:48px;top:6720px;width:816px"><p>PDF copy</p>
      <object data-attachment="work.pdf" type="application/pdf" data="https://example.test/work.pdf" />
    </div>
  </body></html>`;
  const ink = `<?xml version="1.0"?><inkml:ink xmlns:inkml="http://www.w3.org/2003/InkML"><inkml:definitions><inkml:brush xml:id="pen"><inkml:brushProperty name="color" value="#004F8B" /><inkml:brushProperty name="width" value="26.25" /><inkml:brushProperty name="rasterOp" value="copyPen" /></inkml:brush></inkml:definitions><inkml:trace brushRef="#pen">2540 5080 16384,3000 5200 8000</inkml:trace></inkml:ink>`;
  const pages = [packet, next, setup];
  return {
    pdf,
    pages,
    sectionPages: { "sec-nov": [packet, next], "sec-setup": [setup] },
    htmls: {
      [packet.id]: packetHtml + ink,
      [next.id]: `<html><body style="font-family:Calibri;font-size:11pt"><div style="position:absolute;left:40px;top:40px;width:200px"><p>Hello &amp; welcome</p></div></body></html>`,
      [setup.id]: `<html><body><object data-attachment="notes.docx" type="application/vnd.openxmlformats-officedocument.wordprocessingml.document" data="https://example.test/notes.docx" /><div style="position:absolute;left:10px;top:10px;width:120px"><p>Box</p></div></body></html>`,
    },
  };
}

function fakeGraph(state) {
  const methods = [];
  const urls = [];
  const graph = async (method, url) => {
    methods.push(String(method).toUpperCase());
    urls.push(String(url));
    if (String(url).includes("$filter=")) {
      return { value: [{ id: "nb-1", displayName: "AP Study 2026-27" }] };
    }
    if (String(url).includes("$expand=")) {
      return {
        id: "nb-1",
        displayName: "AP Study 2026-27",
        sections: [
          { id: "sec-nov", displayName: "Nov 2026" },
          { id: "sec-setup", displayName: "Setup test" },
        ],
        sectionGroups: [],
      };
    }
    if (String(url).includes("/sections/") && String(url).includes("/pages")) {
      const id = decodeURIComponent(String(url).match(/sections\/([^/]+)\/pages/)[1]);
      return { value: state.sectionPages[id] || [] };
    }
    if (String(url).includes("/content")) {
      const id = decodeURIComponent(String(url).match(/pages\/([^/]+)\/content/)[1]);
      return { contentType: "text/html; charset=utf-8", buffer: Buffer.from(state.htmls[id] || "") };
    }
    if (String(url).includes("work.pdf")) return { contentType: "application/pdf", buffer: state.pdf };
    if (String(url).includes("page.png")) return { contentType: "image/png", buffer: PNG };
    throw new Error(`unexpected ${method} ${url}`);
  };
  graph.methods = methods;
  graph.urls = urls;
  return graph;
}

function buildSimplePdf(pages, { width = 612, height = 792 } = {}) {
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
  push(`2 0 obj\n<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>\nendobj\n`);
  pages.forEach((content, i) => {
    const stream = content.endsWith("\n") ? content : `${content}\n`;
    start(pageIds[i]);
    push(
      `${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[i]} 0 R >>\nendobj\n`
    );
    start(contentIds[i]);
    push(`${contentIds[i]} 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`);
  });
  const xrefAt = len;
  let xref = `xref\n0 ${next}\n0000000000 65535 f \n`;
  for (let i = 1; i < next; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size ${next} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(chunks);
}
