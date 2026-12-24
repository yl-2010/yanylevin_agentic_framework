import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { YAN_EMAIL } from "./onedrive-projects.js";
import { ulid } from "./notebooks/paths.js";
import { NotebookStore } from "./notebooks/store.js";
import { attachWriteRoutes } from "./notebooks/routes.js";
import { WRITE_TOOL_NAMES, writeCanvasTools } from "./write-canvas-tools.js";

const LOOPBACK = "test-loopback-token";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function textOf(result) {
  if (typeof result === "string") return result;
  const part = result?.content?.find((row) => row.type === "text");
  return part?.text || "";
}

function jsonOf(result) {
  return JSON.parse(textOf(result));
}

function pngPart(result) {
  return result?.content?.find((row) => row.type === "image" && row.mimeType === "image/png");
}

async function listen(app) {
  const server = createServer(app);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

async function seedPage(store) {
  const notebook = await store.createNotebook({ title: "Notes" });
  const section = await store.createSection({ notebookId: notebook.id, title: "Scratch" });
  const page = await store.createPage({ sectionId: section.id, title: "Page", background: "#FFFFFF" });
  return page.id;
}

function buildSimplePdf(pages, { width = 200, height = 80 } = {}) {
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
    `2 0 obj\n<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>\nendobj\n`
  );
  pages.forEach((content, i) => {
    const stream = content.endsWith("\n") ? content : `${content}\n`;
    start(pageIds[i]);
    push(
      `${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[i]} 0 R >>\nendobj\n`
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

describe("write canvas tools", () => {
  it("stays off a normal session and loads on a write session", async () => {
    const { sessionToolNames } = await import("./personal-agent.js");
    const plain = sessionToolNames({ email: YAN_EMAIL, role: "" });
    assert.equal(plain.includes("write_add_text"), false);
    assert.equal(plain.includes("write_set_background"), false);
    const writeTools = writeCanvasTools("sid", { origin: "write", writePage: "page" });
    assert.match(writeTools.write_add_text.description, /A chat answer, a status, and a time stay in the chat/);
    assert.doesNotMatch(writeTools.write_add_text.description, /default way to write words/);
    assert.match(writeTools.write_add_strokes.description, /not for the chat answer/);
    assert.match(writeTools.write_highlight.description, /Not the chat answer/);
    const names = sessionToolNames({ email: YAN_EMAIL, origin: "write", writePage: "page" });
    for (const name of WRITE_TOOL_NAMES) assert.equal(names.includes(name), true, name);
    assert.equal(WRITE_TOOL_NAMES.includes("write_place_image"), true);
    assert.equal(WRITE_TOOL_NAMES.includes("write_set_background"), true);
  });

  it("draws, views, erases one scribble, brakes a large delete, and undoes", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-tools-"));
    const uploads = await mkdtemp(join(tmpdir(), "write-views-"));
    const store = new NotebookStore({ root });
    const events = [];
    const treeEvents = [];
    const app = express();
    app.use(express.json({ limit: "4mb" }));
    attachWriteRoutes(app, {
      store,
      watch: false,
      loopbackToken: LOOPBACK,
      notify: (_email, event, data) => {
        if (data?.type === "tree") treeEvents.push(data);
        else events.push({ event, data });
      },
      startAgent: async () => {
        throw new Error("tools must not start an agent");
      },
    });
    const server = await listen(app);
    const sid = "sess-test-12345678";
    const session = { origin: "write", uploadDirRel: uploads };
    try {
      const pageId = await seedPage(store);
      const scribble = {
        id: ulid(),
        type: "stroke",
        ink: "pen",
        color: "#1C1C1C",
        width: 3,
        pts: [
          [20, 20, 0.4],
          [40, 30, 0.6],
          [55, 22, 0.3],
        ],
      };
      const far = {
        id: ulid(),
        type: "stroke",
        ink: "pen",
        color: "#1C1C1C",
        width: 2,
        pts: [
          [500, 500, 0.4],
          [540, 520, 0.4],
        ],
      };
      const label = { id: ulid(), type: "text", x: 200, y: 400, w: 160, h: 28, text: "Leave this" };
      const seeded = await store.applyOps(pageId, {
        by: "ipad",
        call: `ipad:${ulid()}`,
        ops: [
          { op: "put", object: scribble },
          { op: "put", object: far },
        ],
      });
      const labeled = await store.applyOps(pageId, {
        by: "ipad",
        call: `ipad:${ulid()}`,
        ops: [{ op: "put", object: label }],
      });
      assert.equal(seeded.ok, true);
      assert.equal(labeled.ok, true);
      assert.equal(events.length, 2);
      assert.equal(events[0].event, "write");

      const tools = writeCanvasTools(sid, session, { baseUrl: server.base, token: LOOPBACK });
      const listed = jsonOf(await tools.write_list_notebooks.execute({}));
      assert.equal(listed.notebooks[0].title, "Notes");
      const info = jsonOf(await tools.write_page_info.execute({ pageId }));
      assert.equal(info.counts.stroke, 2);
      assert.equal(info.counts.text, 1);
      const space = jsonOf(await tools.write_find_space.execute({ pageId, near: [0, 0], w: 40, h: 20 }));
      assert.equal(typeof space.x, "number");

      const view = await tools.write_view.execute({ pageId, rect: [0, 0, 120, 80], scale: 1 });
      const image = pngPart(view);
      assert.ok(image);
      const png = Buffer.from(image.data, "base64");
      assert.equal(png.subarray(0, 4).toString("latin1"), "\x89PNG");
      const viewBody = jsonOf(view);
      assert.equal(viewBody.imagePaths.length, 1);
      const spilled = await readFile(viewBody.imagePaths[0]);
      assert.equal(spilled.subarray(0, 4).toString("latin1"), "\x89PNG");

      const selected = jsonOf(await tools.write_select.execute({ pageId, at: [30, 25], radius: 12 }));
      assert.deepEqual(
        selected.matches.map((row) => row.id),
        [scribble.id]
      );
      const rev = selected.matches[0].rev;
      const dry = jsonOf(
        await tools.write_delete.execute({
          pageId,
          ids: [scribble.id],
          dryRun: true,
          expectRev: { [scribble.id]: rev },
        })
      );
      assert.equal(dry.dryRun, true);
      assert.equal(dry.diff.some((row) => row.id === scribble.id && row.change === "delete"), true);
      const gone = jsonOf(
        await tools.write_delete.execute({
          pageId,
          ids: [scribble.id],
          expectRev: { [scribble.id]: rev },
        })
      );
      assert.equal(gone.ok, true);
      const left = jsonOf(await tools.write_read_objects.execute({ pageId }));
      const leftIds = left.objects.map((obj) => obj.id).sort();
      assert.deepEqual(leftIds, [far.id, label.id].sort());
      assert.equal(events.filter((row) => row.event === "write").length, 3);

      const typed = jsonOf(
        await tools.write_add_text.execute({ pageId, text: "F = ma", x: 16, y: 220 })
      );
      assert.equal(typed.ok, true);
      const shaped = jsonOf(
        await tools.write_add_shape.execute({ pageId, kind: "rect", x: 300, y: 40, w: 40, h: 24 })
      );
      assert.equal(shaped.ok, true);
      const marked = jsonOf(await tools.write_highlight.execute({ pageId, rect: [16, 220, 80, 24] }));
      assert.equal(marked.ok, true);
      const drawn = jsonOf(
        await tools.write_add_strokes.execute({
          pageId,
          strokes: [{ ink: "pencil", pts: [[8, 8], [18, 12]], color: "#333333", width: 1.5 }],
        })
      );
      assert.equal(drawn.ok, true);
      const textId = typed.diff.find((row) => row.change === "add").id;
      const edited = jsonOf(
        await tools.write_update.execute({ pageId, ids: [textId], text: "F = ma.", expectRev: true })
      );
      assert.equal(edited.ok, true);
      const readBack = jsonOf(await tools.write_read_objects.execute({ pageId, ids: [textId] }));
      assert.equal(readBack.objects[0].text, "F = ma.");

      const painted = jsonOf(await tools.write_set_background.execute({ pageId, color: "#112233" }));
      assert.equal(painted.background, "#112233");
      const undoPaint = jsonOf(await tools.write_undo.execute({ pageId, call: painted.call }));
      assert.equal(undoPaint.ok, true);
      const restored = jsonOf(await tools.write_page_info.execute({ pageId }));
      assert.equal(restored.background, "#FFFFFF");

      const added = jsonOf(await tools.write_add_text.execute({ pageId, text: "agent line", x: 16, y: 280 }));
      assert.equal(added.ok, true);
      const undoneLast = jsonOf(await tools.write_undo.execute({ pageId, last: true }));
      assert.equal(undoneLast.ok, true);
      const afterLast = jsonOf(await tools.write_read_objects.execute({ pageId }));
      assert.equal(afterLast.objects.some((obj) => obj.text === "agent line"), false);
      const history = jsonOf(await tools.write_history.execute({ pageId, by: "ipad" }));
      const yanCall = history.calls.find((row) => row.ids.includes(label.id) && !row.undone);
      assert.ok(yanCall);
      assert.equal(typeof yanCall.at, "string");
      const undoneYan = jsonOf(await tools.write_undo.execute({ pageId, call: yanCall.call }));
      assert.equal(undoneYan.ok, true);
      const afterYan = jsonOf(await tools.write_read_objects.execute({ pageId }));
      assert.equal(afterYan.objects.some((obj) => obj.id === label.id), false);
      assert.equal(afterYan.objects.some((obj) => obj.id === far.id), true);

      const pngPath = join(uploads, "dot.png");
      await writeFile(pngPath, PNG);
      const placed = jsonOf(
        await tools.write_place_image.execute({
          pageId,
          source: { kind: "file", path: pngPath, name: "dot.png" },
          x: 12,
          y: 12,
          w: 40,
          h: 40,
        })
      );
      assert.equal(placed.ok, true);
      const pdfPath = join(uploads, "note.pdf");
      await writeFile(
        pdfPath,
        buildSimplePdf(["BT /F1 18 Tf 10 40 Td (Torque) Tj ET"])
      );
      const printed = jsonOf(
        await tools.write_place_pdf.execute({
          pageId,
          source: { kind: "file", path: pdfPath, name: "note.pdf" },
          x: 0,
          y: 600,
          width: 120,
        })
      );
      assert.equal(printed.ok, true);
      const pdfId = printed.ids[0];
      const runs = jsonOf(await tools.write_read_pdf_text.execute({ pageId, id: pdfId }));
      assert.equal(runs.runs.some((run) => String(run.str).includes("Torque")), true);
      const locked = await tools.write_update.execute({ pageId, ids: [pdfId], dx: 10 });
      assert.match(String(locked), /locked/);

      const crowdPage = await seedPage(store);
      const many = [];
      for (let i = 0; i < 60; i++) {
        many.push({
          op: "put",
          object: {
            id: ulid(),
            type: "stroke",
            ink: "pen",
            color: "#111111",
            width: 2,
            pts: [
              [10, 8 + i * 3, 0.4],
              [36, 8 + i * 3, 0.4],
            ],
          },
        });
      }
      const crowd = await store.applyOps(crowdPage, { by: "ipad", call: `ipad:${ulid()}`, ops: many });
      assert.equal(crowd.ok, true);
      const ids = many.map((op) => op.object.id);
      const beforeDelete = events.length;
      const refused = await tools.write_delete.execute({ pageId: crowdPage, ids });
      const refusedText = textOf(refused);
      assert.match(refusedText, /Refused/);
      assert.match(refusedText, /confirm/);
      assert.equal(pngPart(refused).mimeType, "image/png");
      assert.equal(events.length, beforeDelete);
      const stillThere = jsonOf(await tools.write_read_objects.execute({ pageId: crowdPage }));
      assert.equal(stillThere.objects.length, 60);
      const cleared = jsonOf(
        await tools.write_delete.execute({ pageId: crowdPage, ids, confirm: "large" })
      );
      assert.equal(cleared.ok, true);
      const empty = jsonOf(await tools.write_read_objects.execute({ pageId: crowdPage }));
      assert.equal(empty.objects.length, 0);
      assert.equal(events.length, beforeDelete + 1);
      assert.equal(events.at(-1).data.by, `agent:${sid}`);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
      await rm(uploads, { recursive: true, force: true });
    }
  });

  it("creates, recolors, renames, and deletes notebooks and sections", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-tools-tree-"));
    const store = new NotebookStore({ root });
    const treeEvents = [];
    const app = express();
    app.use(express.json({ limit: "4mb" }));
    attachWriteRoutes(app, {
      store,
      watch: false,
      loopbackToken: LOOPBACK,
      notify: (_email, _event, data) => {
        if (data?.type === "tree") treeEvents.push(data);
      },
    });
    const server = await listen(app);
    const tools = writeCanvasTools("sess-tree-12345678", { origin: "write" }, {
      baseUrl: server.base,
      token: LOOPBACK,
    });
    try {
      const nb = jsonOf(await tools.write_create_notebook.execute({ title: "Recolor test", color: "#3d5a80" }));
      assert.equal(nb.color, "#3D5A80");
      const sec = jsonOf(await tools.write_create_section.execute({ notebookId: nb.id, title: "Rotation" }));
      assert.equal(sec.color, null);

      const before = store.treeVersion;
      const painted = jsonOf(await tools.write_set_section_color.execute({ sectionId: sec.id, color: "#D65A7A" }));
      assert.equal(painted.color, "#D65A7A");
      assert.notEqual(store.treeVersion, before);
      assert.equal(treeEvents.at(-1).version, store.treeVersion);
      const tree = jsonOf(await tools.write_list_notebooks.execute({}));
      assert.equal(tree.notebooks[0].sections[0].color, "#D65A7A");

      const nbPainted = jsonOf(await tools.write_set_notebook_color.execute({ notebookId: nb.id, color: "#2BA8A0" }));
      assert.equal(nbPainted.color, "#2BA8A0");
      const refused = jsonOf(await tools.write_set_section_color.execute({ sectionId: sec.id, color: "teal" }));
      assert.equal(refused.ok, false);
      assert.match(refused.error, /#RRGGBB/);
      const cleared = jsonOf(await tools.write_set_section_color.execute({ sectionId: sec.id, color: "" }));
      assert.equal(cleared.color, null);

      const renamedSec = jsonOf(await tools.write_rename_section.execute({ sectionId: sec.id, title: "Forces" }));
      assert.equal(renamedSec.title, "Forces");
      const renamedNb = jsonOf(await tools.write_rename_notebook.execute({ notebookId: nb.id, title: "Physics C" }));
      assert.equal(renamedNb.title, "Physics C");

      const hid = jsonOf(await tools.write_hide_notebook.execute({ notebookId: nb.id, hidden: true }));
      assert.equal(hid.hidden, true);
      assert.equal(treeEvents.at(-1).version, store.treeVersion);
      const listed = jsonOf(await tools.write_list_notebooks.execute({})).notebooks[0];
      assert.equal(listed.title, "Physics C");
      assert.equal(listed.hidden, true);
      const back = jsonOf(await tools.write_hide_notebook.execute({ notebookId: nb.id, hidden: false }));
      assert.equal(back.hidden, false);
      assert.equal(await tools.write_hide_notebook.execute({ notebookId: nb.id }), "hidden must be true or false");

      const gone = jsonOf(await tools.write_delete_section.execute({ sectionId: sec.id }));
      assert.equal(gone.ok, true);
      assert.equal(jsonOf(await tools.write_list_notebooks.execute({})).notebooks[0].sections.length, 0);
      const goneNb = jsonOf(await tools.write_delete_notebook.execute({ notebookId: nb.id }));
      assert.equal(goneNb.ok, true);
      assert.equal(jsonOf(await tools.write_list_notebooks.execute({})).notebooks.length, 0);
      assert.equal(await tools.write_set_section_color.execute({ color: "#FFFFFF" }), "sectionId required");
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a labeled link through a write, a move, a new label, and an undo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "write-tools-link-"));
    const store = new NotebookStore({ root: dir });
    const app = express();
    app.use(express.json({ limit: "4mb" }));
    attachWriteRoutes(app, { store, watch: false, loopbackToken: LOOPBACK, notify: () => {} });
    const server = await listen(app);
    try {
      const pageId = await seedPage(store);
      const tools = writeCanvasTools("sess-link-12345678", { origin: "write", uploadDirRel: join(dir, "up") }, {
        baseUrl: server.base,
        token: LOOPBACK,
      });
      const text = `Watch [the lesson](https://example.com/${"a".repeat(300)})`;
      assert.match(tools.write_add_text.description, /\[label\]\(https:/);
      assert.equal(jsonOf(await tools.write_add_text.execute({ pageId, text, x: 16, y: 20 })).ok, true);
      const read = async () => jsonOf(await tools.write_read_objects.execute({ pageId })).objects[0];
      const added = await read();
      assert.equal(added.text, text);
      assert.ok(added.h < 60, `the box is sized for the label, not the address: ${added.h}`);
      await tools.write_update.execute({ pageId, ids: [added.id], dx: 40, useRev: true });
      assert.equal((await read()).text, text);
      await tools.write_update.execute({ pageId, ids: [added.id], text: "[Done](https://example.com/b)", useRev: true });
      assert.equal((await read()).text, "[Done](https://example.com/b)");
      await tools.write_undo.execute({ pageId, last: true });
      const back = await read();
      assert.equal(back.text, text);
      assert.equal(back.x, 56);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not hand dissolved agentic ink to a write agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-tools-fade-"));
    const uploads = await mkdtemp(join(tmpdir(), "write-views-fade-"));
    const store = new NotebookStore({ root });
    const app = express();
    app.use(express.json({ limit: "4mb" }));
    attachWriteRoutes(app, { store, watch: false, loopbackToken: LOOPBACK, notify: () => {} });
    const server = await listen(app);
    const session = { origin: "write", uploadDirRel: uploads };
    try {
      const pageId = await seedPage(store);
      const pen = {
        id: ulid(),
        type: "stroke",
        ink: "pen",
        color: "#924207",
        width: 2,
        pts: [
          [30, 40, 0.4],
          [48, 44, 0.5],
        ],
      };
      const asked = {
        id: ulid(),
        type: "stroke",
        ink: "pen",
        color: "#000000",
        width: 2.7,
        agentic: "batch-sent",
        faded: true,
        pts: [
          [90, 50, 0.6],
          [140, 70, 0.4],
        ],
      };
      const pdf = { id: ulid(), type: "pdf", x: 36, y: 72, w: 612, h: 792, asset: "packet", page: 0 };
      await store.applyOps(pageId, {
        by: "ipad",
        call: `ipad:${ulid()}`,
        ops: [
          { op: "put", object: pen },
          { op: "put", object: asked },
          { op: "put", object: pdf },
        ],
      });
      const tools = writeCanvasTools("sess-fade-12345678", session, { baseUrl: server.base, token: LOOPBACK });
      const read = jsonOf(await tools.write_read_objects.execute({ pageId }));
      assert.deepEqual(
        read.objects.map((obj) => obj.id).sort(),
        [pen.id, pdf.id].sort()
      );
      assert.deepEqual(read.objects.find((obj) => obj.id === pen.id).pts, pen.pts);
      const info = jsonOf(await tools.write_page_info.execute({ pageId }));
      assert.equal(info.counts.stroke, 1);
      assert.equal(info.counts.pdf, 1);
      assert.equal(info.agentic.length, 0);
      const selected = jsonOf(await tools.write_select.execute({ pageId, at: [100, 55], radius: 20 }));
      assert.equal(selected.matches.some((row) => row.id === asked.id), false);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
      await rm(uploads, { recursive: true, force: true });
    }
  });
});
