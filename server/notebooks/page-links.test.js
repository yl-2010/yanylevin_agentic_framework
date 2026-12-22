import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { NotebookStore } from "./store.js";
import { attachWriteRoutes } from "./routes.js";
import { writeCanvasTools } from "../write-canvas-tools.js";
import {
  applyWriteSite,
  refreshWriteLinkNames,
  writePageHref,
  writeSite,
} from "./page-links.js";

const LOOPBACK = "test-loopback-token";

function textOf(result) {
  if (typeof result === "string") return result;
  const part = result?.content?.find((row) => row.type === "text");
  return part?.text || "";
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

describe("write page link data", () => {
  it("uses the canonical href and leaves other sites in place", () => {
    const props = {
      name: "Torque practice",
      sites: [
        {
          name: "problem set",
          url: "https://example.com/p1",
          oneNote: "personal",
          pageId: "graph-page",
          clientUrl: "onenote:https://example.com/p1",
        },
      ],
    };
    const site = writeSite({
      pageId: "01PAGE",
      title: "Torque problems",
      notebookId: "01NB",
      sectionId: "01SEC",
    });
    assert.equal(site.url, writePageHref("01PAGE"));
    assert.equal(site.url, "https://yanylevin.com/write/?page=01PAGE");
    const first = applyWriteSite(props, { pageId: "01PAGE", site });
    assert.equal(first.changed, true);
    assert.equal(props.sites.length, 2);
    assert.equal(props.sites[0].oneNote, "personal");
    assert.equal(props.sites[1].name, "Torque problems");
    const again = applyWriteSite(props, {
      pageId: "01PAGE",
      site: writeSite({ pageId: "01PAGE", title: "Moment of inertia", notebookId: "01NB", sectionId: "01SEC" }),
    });
    assert.equal(again.changed, true);
    assert.equal(props.sites.filter((row) => row.write === "page").length, 1);
    assert.equal(props.sites[1].name, "Moment of inertia");
    const detached = applyWriteSite(props, { pageId: "01PAGE", detach: true });
    assert.equal(detached.changed, true);
    assert.equal(props.sites.length, 1);
    assert.equal(props.sites[0].oneNote, "personal");
  });

  it("refreshes the chip title from page.json", async () => {
    const tree = {
      todos: [
        {
          id: "hw-1",
          files: [
            {
              name: "Old title",
              kind: "url",
              source: "site",
              url: "https://yanylevin.com/write/?page=01PAGE",
              webUrl: "https://yanylevin.com/write/?page=01PAGE",
              webViewUrl: "https://yanylevin.com/write/?page=01PAGE",
              write: "page",
              pageId: "01PAGE",
            },
            { name: "notes.pdf", kind: "file" },
          ],
        },
      ],
    };
    await refreshWriteLinkNames(tree, async (id) => {
      assert.equal(id, "01PAGE");
      return { title: "Torque problems", notebookId: "01NB", sectionId: "01SEC" };
    });
    const file = tree.todos[0].files[0];
    assert.equal(file.name, "Torque problems");
    assert.equal(file.notebookId, "01NB");
    assert.equal(file.sectionId, "01SEC");
    assert.equal(file.url, "https://yanylevin.com/write/?page=01PAGE");
    assert.equal(tree.todos[0].files[1].name, "notes.pdf");
  });
});

describe("write_link_page", () => {
  it("attaches and detaches a page on a todo, and the title follows page.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-link-nb-"));
    const home = await mkdtemp(join(tmpdir(), "write-link-home-"));
    const store = new NotebookStore({ root });
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    attachWriteRoutes(app, {
      store,
      watch: false,
      loopbackToken: LOOPBACK,
      homeRoot: home,
      notify: () => {},
    });
    const server = await listen(app);
    const todoDir = join(home, "todos", "hw-torque");
    await mkdir(todoDir, { recursive: true });
    await writeFile(
      join(todoDir, "todo.json"),
      `${JSON.stringify({ name: "Torque practice", sites: [{ name: "guide", url: "https://example.com/g" }] }, null, 2)}\n`
    );
    try {
      const notebook = await store.createNotebook({ title: "Physics" });
      const section = await store.createSection({ notebookId: notebook.id, title: "Rotation" });
      const page = await store.createPage({ sectionId: section.id, title: "Torque problems" });
      const tools = writeCanvasTools("sess-link-test", { origin: "write", writePage: page.id }, {
        baseUrl: server.base,
        token: LOOPBACK,
      });
      const linked = JSON.parse(textOf(await tools.write_link_page.execute({
        kind: "todo",
        id: "hw-torque",
      })));
      assert.equal(linked.ok, true);
      assert.equal(linked.attached, true);
      assert.equal(linked.site.name, "Torque problems");
      assert.equal(linked.site.url, `https://yanylevin.com/write/?page=${page.id}`);
      assert.equal(linked.site.notebookId, notebook.id);
      assert.equal(linked.site.sectionId, section.id);
      assert.equal(linked.site.write, "page");

      await store.updatePage(page.id, { title: "Moment of inertia" });
      const tree = {
        todos: [
          {
            files: [
              {
                name: linked.site.name,
                write: "page",
                pageId: page.id,
                url: linked.site.url,
                webUrl: linked.site.url,
                webViewUrl: linked.site.url,
              },
            ],
          },
        ],
      };
      await refreshWriteLinkNames(tree, (id) => store.pageLinkMeta(id));
      assert.equal(tree.todos[0].files[0].name, "Moment of inertia");

      const props = JSON.parse(await readFile(join(todoDir, "todo.json"), "utf8"));
      assert.equal(props.sites.length, 2);
      assert.equal(props.sites[0].url, "https://example.com/g");
      assert.equal(props.sites[1].pageId, page.id);

      const removed = JSON.parse(textOf(await tools.write_link_page.execute({
        pageId: page.id,
        kind: "todo",
        id: "hw-torque",
        detach: true,
      })));
      assert.equal(removed.ok, true);
      assert.equal(removed.detached, true);
      const after = JSON.parse(await readFile(join(todoDir, "todo.json"), "utf8"));
      assert.deepEqual(after.sites, [{ name: "guide", url: "https://example.com/g" }]);

      const missing = JSON.parse(textOf(await tools.write_link_page.execute({
        pageId: "missing-page",
        kind: "todo",
        id: "hw-torque",
      })));
      assert.equal(missing.ok, false);
      assert.match(missing.error, /page not found/);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
});
