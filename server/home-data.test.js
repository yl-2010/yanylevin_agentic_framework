import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, utimes, rm, stat } from "node:fs/promises";
import { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  contextFileListOpts,
  decodeHomeFileQuery,
  isSafeContextFileName,
  listContextFiles,
  parseHiddenFileNames,
  parseOrderedFileNames,
  parseVisibleFileNames,
  parseOrderedProjectPins,
  mergeCreateOpenedAt,
  sortHomeProjects,
  meetingHighlightStartMin,
  isMeetingHighlighted,
  activeMeetingAt,
  partitionClassTodos,
  slimHomeTreeForWidget,
  publishClassRows,
  siteFilesFromProps,
  collapseExtraOneNoteFiles,
  loadClassScopedObjects,
  resolveLinkedTodoFile,
  appendProjectFileLinks,
  resolveProjectLinkedFile,
  parseLinkedFiles,
  highestTodoTag,
  stripTodoTagPrefix,
  uiPanelDateKeys,
  publicDebateCase,
  sendContextFile,
} from "./home-data.js";

const require = createRequire(import.meta.url);
const {
  encodeHomeFileQueryValue,
  decodeHomeFileQueryValue,
  contextFileOpensInline,
  contextFileShouldDownload,
  contentDispositionForFile,
  fileTileIcon,
} = require("../home/file-query.js");

describe("publishClassRows", () => {
  it("strips snapshot fields and keeps the todo the page renders", () => {
    const { classes } = publishClassRows(
      [
        {
          id: "physics",
          props: { name: "Physics", trimester: "year", period: "H" },
          onedriveFolder: "H. Physics",
          todos: [
            {
              id: "hw-1",
              name: "Displacement",
              done: false,
              _raw: { name: "Displacement", done: false },
              _jsonPath: "/Users/you/Library/CloudStorage/todo.json",
            },
          ],
          dates: [],
          files: [{ name: "notes.pdf", kind: "file" }],
        },
      ],
      {
        includeFixtures: true,
        schedule: {},
        todayKey: "2026-10-25",
        panelKeys: [],
      }
    );
    assert.equal(classes.length, 1);
    assert.equal(classes[0].todos[0].name, "Displacement");
    assert.equal(classes[0].todos[0]._raw, undefined);
    assert.equal(classes[0].todos[0]._jsonPath, undefined);
    assert.equal(classes[0].onedriveFolder, "H. Physics");
    assert.equal(classes[0].files[0].name, "notes.pdf");
  });

  it("collapses extra OneNote pages on a stored class todo", () => {
    const { classes } = publishClassRows(
      [
        {
          id: "physics",
          props: { name: "Physics", trimester: "year", period: "H" },
          todos: [
            {
              id: "hw-1",
              name: "Displacement",
              done: false,
              sites: [
                {
                  name: "Displacement",
                  url: "https://example.com/p1",
                  oneNote: "personal",
                  main: true,
                },
                {
                  name: "Content Library: motion",
                  url: "https://example.com/p2",
                  oneNote: "content-library",
                },
              ],
              files: [
                {
                  name: "Displacement",
                  kind: "url",
                  url: "https://example.com/p1",
                  webUrl: "https://example.com/p1",
                  officeUri: "onenote:https://example.com/p1",
                },
                {
                  name: "Content Library: motion",
                  kind: "url",
                  url: "https://example.com/p2",
                  webUrl: "https://example.com/p2",
                  officeUri: "onenote:https://example.com/p2",
                },
              ],
            },
          ],
          dates: [],
          files: [],
        },
      ],
      {
        includeFixtures: true,
        schedule: {},
        todayKey: "2026-10-25",
        panelKeys: [],
      }
    );
    const files = classes[0].todos[0].files;
    assert.deepEqual(
      files.map((file) => file.name),
      ["Displacement", "Extra OneNote Pages"]
    );
    assert.equal(files[1].files[0].name, "Content Library: motion");
  });
});

describe("home file query", () => {
  const id = "HW Sep 24 STUDY GUIDE QA #1 ESCRITO AUDITIVO GUÍA DE ESTUDIO Otoño 2026";

  it("roundtrips folder names that contain #", () => {
    const enc = encodeHomeFileQueryValue(id);
    assert.equal(enc.includes("#"), false);
    assert.equal(decodeHomeFileQueryValue(enc), id);
    assert.equal(encodeHomeFileQueryValue("spanish-4"), "spanish-4");
    assert.equal(encodeHomeFileQueryValue("image-57b18e43.png"), "image-57b18e43.png");
  });

  it("keeps a dragged link from splitting on #", () => {
    const q = new URLSearchParams();
    q.set("scope", "todo");
    q.set("name", "image-57b18e43-adb7-4bd1-b40c-8cc412a38c18.png");
    q.set("id", encodeHomeFileQueryValue(id));
    q.set("classId", "spanish-4");
    const url = new URL(`https://yanylevin.com/api/home/file?${q}`);
    assert.equal(url.hash, "");
    const decoded = decodeHomeFileQuery({
      scope: url.searchParams.get("scope"),
      name: url.searchParams.get("name"),
      id: url.searchParams.get("id"),
      classId: url.searchParams.get("classId"),
    });
    assert.equal(decoded.id, id);
    assert.equal(decoded.classId, "spanish-4");
  });
});

describe("context file open mode", () => {
  it("downloads a notebook and leaves Office files inline", () => {
    assert.equal(contextFileOpensInline("notes.pdf"), true);
    assert.equal(contextFileOpensInline("read.txt"), true);
    assert.equal(contextFileShouldDownload("CW - ML fundamental classification.ipynb"), true);
    assert.equal(contextFileShouldDownload("essay.docx"), false);
    assert.equal(contextFileShouldDownload("slides.pptx"), false);
    assert.equal(contextFileShouldDownload("sheet.xlsx"), false);
    assert.equal(contentDispositionForFile("essay.docx"), "inline");
    assert.equal(contentDispositionForFile("notes.pdf"), "inline");
    assert.equal(
      contentDispositionForFile("CW - ML fundamental classification.ipynb"),
      "attachment"
    );
  });
});

describe("fileTileIcon", () => {
  it("picks the tile icon and leaves folders blank", () => {
    assert.equal(fileTileIcon({ kind: "folder", name: "Extra OneNote Pages" }), "");
    assert.equal(fileTileIcon({ kind: "url", write: "page", pageId: "p", name: "Day 1" }), "write");
    assert.equal(
      fileTileIcon({ kind: "url", name: "Notes", officeUri: "onenote:https://example.com/p" }),
      "onenote"
    );
    assert.equal(
      fileTileIcon({ kind: "url", name: "Study guide", url: "https://yanylevin.com/spanish4/" }),
      "link"
    );
    assert.equal(fileTileIcon({ kind: "file", name: "essay.docx" }), "word");
    assert.equal(fileTileIcon({ kind: "file", name: "template.dotx" }), "word");
    assert.equal(
      fileTileIcon({ kind: "file", name: "notes.bin", officeUri: "ms-word:ofe|u|https://x/n" }),
      "word"
    );
    assert.equal(fileTileIcon({ kind: "file", name: "sheet.xlsx" }), "excel");
    assert.equal(fileTileIcon({ kind: "file", name: "addin.xlam" }), "excel");
    assert.equal(fileTileIcon({ kind: "file", name: "slides.pptx" }), "powerpoint");
    assert.equal(fileTileIcon({ kind: "file", name: "show.ppsx" }), "powerpoint");
    assert.equal(fileTileIcon({ kind: "file", name: "hw.pdf" }), "pdf");
    assert.equal(fileTileIcon({ kind: "file", name: "page.html" }), "html");
    assert.equal(fileTileIcon({ kind: "file", name: "page.htm" }), "html");
    assert.equal(fileTileIcon({ kind: "file", name: "scan.HEIC" }), "image");
    assert.equal(fileTileIcon({ kind: "file", name: "photo.jpg" }), "image");
    assert.equal(fileTileIcon({ kind: "file", name: "notes.txt" }), "file");
    assert.equal(fileTileIcon({ kind: "file", name: "notes.md" }), "file");
    assert.equal(fileTileIcon({ kind: "file", name: "lab.ipynb" }), "file");
    assert.equal(fileTileIcon({ kind: "file", name: "archive.zip" }), "file");
    assert.equal(fileTileIcon(null), "");
  });
});

describe("parseHiddenFileNames", () => {
  it("returns empty set when hiddenFiles is absent", () => {
    assert.deepEqual([...parseHiddenFileNames({})], []);
    assert.deepEqual([...parseHiddenFileNames(null)], []);
  });

  it("keeps valid basenames lowercase", () => {
    const names = parseHiddenFileNames({
      hiddenFiles: ["worksheet.pdf", "Notes.md"],
    });
    assert.equal(names.size, 2);
    assert.ok(names.has("worksheet.pdf"));
    assert.ok(names.has("notes.md"));
  });

  it("rejects dotfiles and property JSON names", () => {
    const names = parseHiddenFileNames({
      hiddenFiles: [".secret", "todo.json", "../evil", "ok.txt"],
    });
    assert.deepEqual([...names], ["ok.txt"]);
  });
});

describe("parseVisibleFileNames", () => {
  it("parses visibleFiles lowercase", () => {
    const names = parseVisibleFileNames({
      visibleFiles: ["CONTEXT.md", ".secret"],
    });
    assert.deepEqual([...names], ["context.md"]);
  });
});

describe("listContextFiles hiddenNames", () => {
  /** @type {string} */
  let dir;

  it("setup temp folder", async () => {
    dir = await mkdtemp(join(tmpdir(), "home-context-"));
    await writeFile(join(dir, "visible.pdf"), "a");
    await writeFile(join(dir, "hidden.pdf"), "b");
    await writeFile(join(dir, "also-visible.txt"), "c");
    await writeFile(join(dir, ".dotfile"), "d");
    await writeFile(join(dir, "todo.json"), "{}");
    await writeFile(join(dir, "CONTEXT.md"), "model notes");
    await writeFile(join(dir, "deleted.md"), "# Manually deleted\n");
  });

  it("lists safe files and hides context.md by default", async () => {
    const files = await listContextFiles(dir);
    assert.deepEqual(
      files.map((f) => f.name).sort(),
      ["also-visible.txt", "hidden.pdf", "visible.pdf"]
    );
  });

  it("omits names in hiddenNames", async () => {
    const files = await listContextFiles(dir, {
      hiddenNames: parseHiddenFileNames({ hiddenFiles: ["hidden.pdf"] }),
    });
    assert.deepEqual(
      files.map((f) => f.name).sort(),
      ["also-visible.txt", "visible.pdf"]
    );
  });

  it("ignores invalid hiddenFiles entries", async () => {
    const files = await listContextFiles(dir, {
      hiddenNames: parseHiddenFileNames({
        hiddenFiles: ["hidden.pdf", ".secret", "missing.doc"],
      }),
    });
    assert.deepEqual(
      files.map((f) => f.name).sort(),
      ["also-visible.txt", "visible.pdf"]
    );
  });

  it("shows context.md when listed in visibleFiles", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({ visibleFiles: ["CONTEXT.md"] })
    );
    assert.deepEqual(
      files.map((f) => f.name).sort(),
      ["CONTEXT.md", "also-visible.txt", "hidden.pdf", "visible.pdf"]
    );
  });

  it("lets visibleFiles override hiddenFiles", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({
        hiddenFiles: ["hidden.pdf"],
        visibleFiles: ["hidden.pdf"],
      })
    );
    assert.deepEqual(
      files.map((f) => f.name).sort(),
      ["also-visible.txt", "hidden.pdf", "visible.pdf"]
    );
  });

  it("cleanup", async () => {
    await rm(dir, { recursive: true, force: true });
  });
});

describe("parseOrderedFileNames", () => {
  it("keeps first-occurrence order and skips junk", () => {
    assert.deepEqual(
      parseOrderedFileNames(["Z.pdf", "a.txt", "Z.PDF", ".dot", "todo.json", "a.txt"]),
      ["z.pdf", "a.txt"]
    );
  });

  it("returns empty when absent", () => {
    assert.deepEqual(parseOrderedFileNames(undefined), []);
    assert.deepEqual(parseOrderedFileNames(null), []);
  });
});

describe("listContextFiles pin order", () => {
  /** @type {string} */
  let dir;

  it("setup temp folder with known mtimes", async () => {
    dir = await mkdtemp(join(tmpdir(), "home-pins-"));
    await writeFile(join(dir, "old.pdf"), "a");
    await writeFile(join(dir, "mid.pdf"), "b");
    await writeFile(join(dir, "new.pdf"), "c");
    await writeFile(join(dir, "hidden.pdf"), "d");
    const t0 = new Date("2024-01-01T00:00:00Z");
    const t1 = new Date("2024-06-01T00:00:00Z");
    const t2 = new Date("2024-12-01T00:00:00Z");
    const t3 = new Date("2025-01-01T00:00:00Z");
    await utimes(join(dir, "old.pdf"), t0, t0);
    await utimes(join(dir, "mid.pdf"), t1, t1);
    await utimes(join(dir, "new.pdf"), t2, t2);
    await utimes(join(dir, "hidden.pdf"), t3, t3);
  });

  it("defaults to newest mtime first", async () => {
    const files = await listContextFiles(dir);
    assert.deepEqual(
      files.map((f) => f.name),
      ["hidden.pdf", "new.pdf", "mid.pdf", "old.pdf"]
    );
  });

  it("pins filesTop above mtime order", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({ filesTop: ["old.pdf", "new.pdf"] })
    );
    assert.deepEqual(
      files.map((f) => f.name),
      ["old.pdf", "new.pdf", "hidden.pdf", "mid.pdf"]
    );
  });

  it("pins filesBottom below mtime order", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({ filesBottom: ["new.pdf", "old.pdf"] })
    );
    assert.deepEqual(
      files.map((f) => f.name),
      ["hidden.pdf", "mid.pdf", "new.pdf", "old.pdf"]
    );
  });

  it("puts unpinned files between top and bottom", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({
        filesTop: ["old.pdf"],
        filesBottom: ["new.pdf"],
      })
    );
    assert.deepEqual(
      files.map((f) => f.name),
      ["old.pdf", "hidden.pdf", "mid.pdf", "new.pdf"]
    );
  });

  it("lets filesTop win when a name is in both lists", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({
        filesTop: ["new.pdf"],
        filesBottom: ["new.pdf"],
      })
    );
    assert.deepEqual(
      files.map((f) => f.name),
      ["new.pdf", "hidden.pdf", "mid.pdf", "old.pdf"]
    );
  });

  it("skips missing names and matches case-insensitively", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({ filesTop: ["missing.doc", "OLD.PDF"] })
    );
    assert.deepEqual(
      files.map((f) => f.name),
      ["old.pdf", "hidden.pdf", "new.pdf", "mid.pdf"]
    );
  });

  it("does not show a hidden file just because it is pinned", async () => {
    const files = await listContextFiles(
      dir,
      contextFileListOpts({
        hiddenFiles: ["hidden.pdf"],
        filesTop: ["hidden.pdf", "old.pdf"],
      })
    );
    assert.deepEqual(
      files.map((f) => f.name),
      ["old.pdf", "new.pdf", "mid.pdf"]
    );
  });

  it("cleanup", async () => {
    await rm(dir, { recursive: true, force: true });
  });
});

describe("isSafeContextFileName", () => {
  it("rejects dotfiles", () => {
    assert.equal(isSafeContextFileName(".notes.pdf"), null);
  });
});

describe("siteFilesFromProps", () => {
  it("turns sites[] into kind url tiles", () => {
    const files = siteFilesFromProps({
      sites: [
        { name: "QA #1", url: "https://yanylevin.com/spanish4/fall-qa-1/" },
        { title: "dup", href: "https://yanylevin.com/spanish4/fall-qa-1/" },
        { name: "skip", url: "ftp://nope.example" },
        {
          name: "problem set one",
          url: "https://example.com/p1",
          clientUrl: "onenote:https://example.com/p1",
          oneNote: "personal",
          pageId: "p1",
        },
        "nope",
      ],
    });
    assert.deepEqual(files, [
      {
        name: "QA #1",
        kind: "url",
        source: "site",
        url: "https://yanylevin.com/spanish4/fall-qa-1/",
        webUrl: "https://yanylevin.com/spanish4/fall-qa-1/",
        webViewUrl: "https://yanylevin.com/spanish4/fall-qa-1/",
      },
      {
        name: "problem set one",
        kind: "url",
        source: "site",
        url: "https://example.com/p1",
        webUrl: "https://example.com/p1",
        webViewUrl: "https://example.com/p1",
        officeUri: "onenote:https://example.com/p1",
      },
    ]);
  });

  it("returns empty when sites is missing", () => {
    assert.deepEqual(siteFilesFromProps({}), []);
    assert.deepEqual(siteFilesFromProps(null), []);
  });

  it("turns a Write page site into the same url chip", () => {
    const files = siteFilesFromProps({
      sites: [
        {
          name: "stale title",
          url: "https://yanylevin.com/write/?page=01PAGE",
          write: "page",
          pageId: "01PAGE",
          notebookId: "01NB",
          sectionId: "01SEC",
        },
        {
          name: "QA #1",
          url: "https://yanylevin.com/spanish4/fall-qa-1/",
        },
      ],
    });
    assert.equal(files.length, 2);
    assert.deepEqual(files[0], {
      name: "stale title",
      kind: "url",
      source: "site",
      url: "https://yanylevin.com/write/?page=01PAGE",
      webUrl: "https://yanylevin.com/write/?page=01PAGE",
      webViewUrl: "https://yanylevin.com/write/?page=01PAGE",
      write: "page",
      pageId: "01PAGE",
      notebookId: "01NB",
      sectionId: "01SEC",
    });
    assert.equal(files[1].write, undefined);
  });
});

function oneNoteTile(name, url) {
  return {
    name,
    kind: "url",
    source: "site",
    url,
    webUrl: url,
    webViewUrl: url,
    officeUri: `onenote:${url}`,
  };
}

describe("collapseExtraOneNoteFiles", () => {
  it("keeps the marked page open and folds the other OneNote page", () => {
    const todo = {
      name: "Day 1 problem set",
      sites: [
        {
          name: "Day 1 problem set",
          url: "https://example.com/p1",
          oneNote: "personal",
          pageId: "p1",
        },
        {
          name: "Content Library: Day 1",
          url: "https://example.com/p2",
          oneNote: "content-library",
          pageId: "p2",
          main: true,
        },
      ],
      files: [
        {
          name: "Study guide",
          kind: "url",
          source: "site",
          url: "https://yanylevin.com/g/",
          webUrl: "https://yanylevin.com/g/",
          webViewUrl: "https://yanylevin.com/g/",
        },
        oneNoteTile("Day 1 problem set", "https://example.com/p1"),
        oneNoteTile("Content Library: Day 1", "https://example.com/p2"),
        { name: "worksheet.pdf", kind: "file", source: "home" },
      ],
    };
    collapseExtraOneNoteFiles(todo);
    assert.deepEqual(
      todo.files.map((file) => file.name),
      ["Study guide", "Content Library: Day 1", "Extra OneNote Pages", "worksheet.pdf"]
    );
    const folder = todo.files[2];
    assert.equal(folder.kind, "folder");
    assert.equal(folder.path, "onenote-more");
    assert.equal(folder.files[0].name, "Day 1 problem set");
    assert.equal(folder.files[0].officeUri, "onenote:https://example.com/p1");
    assert.equal(todo.sites[0].main, undefined);
    assert.equal(todo.sites[1].main, true);
  });

  it("uses the todo name, then the personal page, when nothing is marked", () => {
    const named = {
      name: "Day 1 problem set",
      sites: [
        {
          name: "Content Library: Day 1",
          url: "https://example.com/p2",
          oneNote: "content-library",
        },
        {
          name: "Day 1 problem set",
          url: "https://example.com/p1",
          oneNote: "personal",
        },
      ],
      files: [
        oneNoteTile("Content Library: Day 1", "https://example.com/p2"),
        oneNoteTile("Day 1 problem set", "https://example.com/p1"),
      ],
    };
    collapseExtraOneNoteFiles(named);
    assert.equal(named.files[0].name, "Day 1 problem set");
    assert.equal(named.files[1].files[0].name, "Content Library: Day 1");
    assert.equal(named.sites[1].main, undefined);

    const personal = {
      name: "Quiz",
      sites: [
        {
          name: "Content Library: notes",
          url: "https://example.com/c",
          oneNote: "content-library",
        },
        {
          name: "Yan's notes",
          url: "https://example.com/y",
          oneNote: "personal",
        },
      ],
      files: [
        oneNoteTile("Content Library: notes", "https://example.com/c"),
        oneNoteTile("Yan's notes", "https://example.com/y"),
      ],
    };
    collapseExtraOneNoteFiles(personal);
    assert.equal(personal.files[0].name, "Yan's notes");
    assert.equal(personal.files[1].name, "Extra OneNote Pages");
  });

  it("leaves a single OneNote page as a link", () => {
    const todo = {
      name: "Quiz",
      sites: [
        { name: "Quiz", url: "https://example.com/p", oneNote: "personal" },
      ],
      files: [
        oneNoteTile("Quiz", "https://example.com/p"),
        { name: "a.pdf", kind: "file" },
      ],
    };
    const before = todo.files;
    collapseExtraOneNoteFiles(todo);
    assert.equal(todo.files, before);
    assert.equal(todo.files.some((file) => file.kind === "folder"), false);
  });

  it("keeps a sibling OneNote page collapsed when this todo has its own", () => {
    const todo = {
      name: "Prep",
      sites: [
        {
          name: "essay notes",
          url: "https://example.com/p1",
          oneNote: "personal",
          pageId: "p1",
        },
      ],
      files: [
        oneNoteTile("essay notes", "https://example.com/p1"),
        oneNoteTile("Content Library: prep", "https://example.com/p2"),
      ],
    };
    collapseExtraOneNoteFiles(todo);
    assert.equal(todo.files[0].name, "essay notes");
    assert.equal(todo.files[1].files[0].name, "Content Library: prep");
  });
});

describe("listContextFiles url tiles", () => {
  it("treats link json and .url shortcuts as kind url", async () => {
    const dir = await mkdtemp(join(tmpdir(), "home-url-"));
    await writeFile(
      join(dir, "qa-1.json"),
      JSON.stringify({
        kind: "url",
        name: "QA #1 Study Guide",
        url: "https://yanylevin.com/spanish4/fall-qa-1/",
      })
    );
    await writeFile(
      join(dir, "notes.url"),
      "[InternetShortcut]\nURL=https://yanylevin.com/notes/\n"
    );
    await writeFile(join(dir, "worksheet.pdf"), "bytes");
    await writeFile(join(dir, "random.json"), JSON.stringify({ hello: "world" }));
    const files = await listContextFiles(dir);
    const qa = files.find((f) => f.url === "https://yanylevin.com/spanish4/fall-qa-1/");
    const notes = files.find((f) => f.url === "https://yanylevin.com/notes/");
    const pdf = files.find((f) => f.name === "worksheet.pdf");
    const random = files.find((f) => f.name === "random.json");
    assert.equal(qa?.kind, "url");
    assert.equal(qa?.name, "QA #1 Study Guide");
    assert.equal(notes?.kind, "url");
    assert.equal(notes?.name, "notes");
    assert.equal(pdf?.kind, "file");
    assert.equal(random?.kind, "file");
    await rm(dir, { recursive: true, force: true });
  });
});

describe("listContextFiles office open", () => {
  it("attaches SharePoint URLs to Office files only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "home-office-"));
    await writeFile(join(dir, "quotes.html"), "<h1>q</h1>");
    await writeFile(join(dir, "notes.docx"), "doc");
    const web =
      "https://contoso-my.sharepoint.com/personal/yan_contoso_org/Documents";
    const files = await listContextFiles(dir, {
      onedriveRoot: dir,
      onedriveWebRoot: web,
    });
    const html = files.find((f) => f.name === "quotes.html");
    const docx = files.find((f) => f.name === "notes.docx");
    assert.equal(html.webUrl, undefined);
    assert.equal(html.officeUri, undefined);
    assert.equal(docx.webUrl, `${web}/notes.docx`);
    assert.equal(docx.webViewUrl, `${web}/notes.docx?web=1`);
    assert.equal(docx.officeUri, `ms-word:ofe|u|${web}/notes.docx`);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("listContextFiles nested folders", () => {
  /** @type {string} */
  let dir;

  it("setup nested todo files", async () => {
    dir = await mkdtemp(join(tmpdir(), "home-nested-"));
    await writeFile(join(dir, "prompt.docx"), "doc");
    await mkdir(join(dir, "breastcancer prediction", "inner"), { recursive: true });
    await mkdir(join(dir, "breastcancer prediction", ".ipynb_checkpoints"), {
      recursive: true,
    });
    await writeFile(join(dir, "breastcancer prediction", "data.csv"), "a,b\n");
    await writeFile(
      join(dir, "breastcancer prediction", "brestcancerpred.ipynb"),
      "{}"
    );
    await writeFile(
      join(dir, "breastcancer prediction", "inner", "notes.txt"),
      "hi"
    );
    await writeFile(
      join(dir, "breastcancer prediction", ".ipynb_checkpoints", "brestcancerpred-checkpoint.ipynb"),
      "{}"
    );
    await mkdir(join(dir, "todos", "HW 1"), { recursive: true });
    await writeFile(join(dir, "todos", "HW 1", ".todo.json"), "{}");
    await writeFile(join(dir, "todos", "HW 1", "sheet.pdf"), "pdf");
    await mkdir(join(dir, "nested-todo"), { recursive: true });
    await writeFile(join(dir, "nested-todo", ".todo.json"), "{}");
    await writeFile(join(dir, "nested-todo", "secret.pdf"), "nope");
    await writeFile(join(dir, "breastcancer prediction", "CONTEXT.md"), "model");
    const older = new Date("2024-01-01T00:00:00Z");
    const newer = new Date("2025-06-01T00:00:00Z");
    await utimes(join(dir, "prompt.docx"), older, older);
    await utimes(join(dir, "breastcancer prediction"), newer, newer);
  });

  it("keeps subfolders and hides object dirs, checkpoints, and context.md", async () => {
    const files = await listContextFiles(dir);
    assert.deepEqual(
      files.map((f) => f.name),
      ["breastcancer prediction", "prompt.docx"]
    );
    const folder = files[0];
    assert.equal(folder.kind, "folder");
    assert.equal(folder.source, "home");
    assert.equal(folder.path, "breastcancer prediction");
    assert.deepEqual(
      folder.files.map((f) => f.name).sort(),
      ["brestcancerpred.ipynb", "data.csv", "inner"]
    );
    const csv = folder.files.find((f) => f.name === "data.csv");
    const notebook = folder.files.find((f) => f.name === "brestcancerpred.ipynb");
    const inner = folder.files.find((f) => f.name === "inner");
    assert.equal(csv.path, "breastcancer prediction/data.csv");
    assert.equal(csv.kind, "file");
    assert.equal(notebook.path, "breastcancer prediction/brestcancerpred.ipynb");
    assert.equal(inner.kind, "folder");
    assert.equal(inner.path, "breastcancer prediction/inner");
    assert.deepEqual(
      inner.files.map((f) => f.name),
      ["notes.txt"]
    );
    assert.equal(inner.files[0].path, "breastcancer prediction/inner/notes.txt");
    assert.equal(files[1].path, "prompt.docx");
  });

  it("cleanup nested todo files", async () => {
    await rm(dir, { recursive: true, force: true });
  });
});

describe("linkedFiles", () => {
  /** @type {string} */
  let classDir;
  const maId = "MA Oct 7 Essay";
  const cwId = "CW Oct 6 Prep";
  const web =
    "https://contoso-my.sharepoint.com/personal/yan_contoso_org/Documents";

  it("setup class todos", async () => {
    classDir = await mkdtemp(join(tmpdir(), "home-linked-"));
    const maDir = join(classDir, `.${maId}`);
    const cwDir = join(classDir, cwId);
    await mkdir(maDir);
    await mkdir(cwDir);
    await writeFile(join(maDir, "essay.docx"), "doc");
    await writeFile(join(maDir, "prep.pdf"), "pdf-bytes");
    await writeFile(join(maDir, "secret.docx"), "secret");
    await writeFile(join(maDir, "local.docx"), "ma-local-longer");
    await writeFile(
      join(maDir, ".todo.json"),
      JSON.stringify({
        name: "Essay",
        tag: "MA",
        canvasId: "40000000",
        hiddenFiles: ["secret.docx"],
        sites: [
          {
            name: "essay notes",
            url: "https://example.com/p1",
            clientUrl: "onenote:https://example.com/p1",
            oneNote: "personal",
            pageId: "p1",
          },
          {
            name: "Content Library: prep",
            url: "https://example.com/p2",
            clientUrl: "onenote:https://example.com/p2",
            oneNote: "content-library",
            pageId: "p2",
          },
        ],
      })
    );
    await writeFile(join(cwDir, "worksheet.txt"), "own");
    await writeFile(join(cwDir, "local.docx"), "cw");
    await writeFile(
      join(cwDir, ".todo.json"),
      JSON.stringify({
        name: "Prep",
        tag: "CW",
        canvasId: "40000001",
        sites: [
          {
            name: "essay notes",
            url: "https://example.com/p1",
            clientUrl: "onenote:https://example.com/p1",
            oneNote: "personal",
            pageId: "p1",
          },
        ],
        linkedFiles: [
          { todo: "MA Oct 1 Old Title", canvasId: "40000000", name: "essay.docx" },
          { todo: maId, canvasId: "40000000", name: "missing.docx" },
          { todo: maId, canvasId: "40000000", name: "secret.docx" },
          { todo: maId, canvasId: "40000000", name: "local.docx" },
          { todo: maId, canvasId: "40000000", name: "prep.pdf" },
          { todo: maId, canvasId: "40000000", pageId: "p1" },
          { todo: maId, canvasId: "40000000", pageId: "p2" },
          { todo: maId, canvasId: "40000000", pageId: "gone" },
        ],
      })
    );
  });

  it("shows the sibling Word file and OneNote page on the CW", async () => {
    const todos = await loadClassScopedObjects(
      { id: "american-literature", objectDir: classDir, classFolder: classDir },
      "todo",
      {
        includeFixtures: true,
        classId: "american-literature",
        officeOpen: { onedriveRoot: classDir, onedriveWebRoot: web },
      }
    );
    const ma = todos.find((t) => t.id === maId);
    const cw = todos.find((t) => t.id === cwId);
    const maEssay = ma.files.find((f) => f.name === "essay.docx");
    const cwEssay = cw.files.find((f) => f.name === "essay.docx");
    const names = cw.files.map((f) => f.name);
    assert.equal(cw._objectDir, undefined);
    assert.ok(names.indexOf("worksheet.txt") < names.indexOf("essay.docx"));
    assert.equal(names.filter((n) => n === "local.docx").length, 1);
    assert.equal(cw.files.find((f) => f.name === "local.docx").size, 2);
    assert.equal(names.includes("missing.docx"), false);
    assert.equal(names.filter((n) => n === "essay notes").length, 1);
    assert.equal(cwEssay.officeUri, maEssay.officeUri);
    assert.equal(cwEssay.officeUri, `ms-word:ofe|u|${maEssay.webUrl}`);
    const secret = cw.files.find((f) => f.name === "secret.docx");
    assert.equal(secret.officeUri, `ms-word:ofe|u|${secret.webUrl}`);
    assert.match(secret.officeUri, /^ms-word:ofe\|u\|/);
    const folder = cw.files.find((f) => f.path === "onenote-more");
    const prepPage = folder?.files?.find((f) => f.name === "Content Library: prep");
    assert.equal(folder.name, "Extra OneNote Pages");
    assert.equal(prepPage.kind, "url");
    assert.equal(prepPage.officeUri, "onenote:https://example.com/p2");
    assert.equal(cw.files.some((f) => f.name === "Content Library: prep"), false);
    assert.equal(cw.files.some((f) => f.name === "gone"), false);
    const pdf = cw.files.find((f) => f.name === "prep.pdf");
    assert.equal(pdf.kind, "file");
    assert.equal(pdf.officeUri, undefined);
  });

  it("downloads the CW link from the MA folder", async () => {
    const pdf = await resolveLinkedTodoFile(classDir, cwId, "prep.pdf");
    assert.equal(pdf.name, "prep.pdf");
    assert.equal(pdf.path, join(classDir, `.${maId}`, "prep.pdf"));
    const own = await resolveLinkedTodoFile(classDir, cwId, "local.docx");
    assert.equal(own, null);
    const missing = await resolveLinkedTodoFile(classDir, cwId, "missing.docx");
    assert.equal(missing, null);
  });

  it("cleanup", async () => {
    await rm(classDir, { recursive: true, force: true });
  });
});

describe("project file links", () => {
  /** @type {string} */
  let root;

  it("shows the project pdf on the todo and does not copy it", async () => {
    root = await mkdtemp(join(tmpdir(), "home-project-link-"));
    const projectDir = join(root, "projects", "yanylevin");
    const todoDir = join(root, "todos", "submit-stripe-app");
    await mkdir(projectDir, { recursive: true });
    await mkdir(todoDir, { recursive: true });
    await writeFile(join(projectDir, "Resume October 2026.pdf"), "pdf");
    await writeFile(
      join(todoDir, "todo.json"),
      JSON.stringify({
        name: "Submit Stripe app",
        linkedFiles: [
          { project: "yanylevin", name: "Resume October 2026.pdf" },
          { project: "../x", name: "Resume October 2026.pdf" },
          { project: "yanylevin", name: "missing.pdf" },
        ],
      })
    );
    const parsed = parseLinkedFiles([
      { project: "yanylevin", name: "Resume October 2026.pdf" },
      { project: "../x", name: "Resume October 2026.pdf" },
    ]);
    assert.deepEqual(parsed, [
      {
        name: "Resume October 2026.pdf",
        pageId: "",
        todo: "",
        canvasId: "",
        project: "yanylevin",
      },
    ]);
    const todos = [
      {
        id: "submit-stripe-app",
        linkedFiles: [
          { project: "yanylevin", name: "Resume October 2026.pdf" },
          { project: "yanylevin", name: "missing.pdf" },
        ],
        files: [{ name: "Stripe cover letter.pdf", kind: "file", size: 1 }],
      },
    ];
    await appendProjectFileLinks(todos, root);
    assert.deepEqual(
      todos[0].files.map((file) => file.name),
      ["Stripe cover letter.pdf", "Resume October 2026.pdf"]
    );
    assert.equal(todos[0].files[1].kind, "file");
    assert.equal(todos[0].files[1].size, 3);
    await assert.rejects(stat(join(todoDir, "Resume October 2026.pdf")));
    const resolved = await resolveProjectLinkedFile(
      root,
      todoDir,
      "Resume October 2026.pdf"
    );
    assert.equal(resolved.path, join(projectDir, "Resume October 2026.pdf"));
    const gone = await resolveProjectLinkedFile(root, todoDir, "missing.pdf");
    assert.equal(gone, null);
  });

  it("cleanup", async () => {
    await rm(root, { recursive: true, force: true });
  });
});

describe("sortHomeProjects", () => {
  it("parses projectsTop names lowercase and skips paths", () => {
    assert.deepEqual(
      parseOrderedProjectPins(["PathIvy", "pathivy", "../x", "ϵStore"]),
      ["pathivy", "ϵstore"]
    );
  });

  it("puts newest lastOpened first", () => {
    const sorted = sortHomeProjects(
      [
        { id: "a", name: "Alpha" },
        { id: "b", name: "Beta" },
        { id: "c", name: "Gamma" },
      ],
      {
        openedAt: {
          a: "2026-08-01T00:00:00.000Z",
          c: "2026-08-20T00:00:00.000Z",
        },
      }
    );
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["c", "a", "b"]
    );
  });

  it("keeps leftover order among never-opened projects", () => {
    const sorted = sortHomeProjects([
      { id: "debate", name: "Debate", order: 4 },
      { id: "yanylevin", name: "YanYLevin", order: 1 },
      { id: "estore", name: "ϵStore", order: 3 },
    ]);
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["yanylevin", "estore", "debate"]
    );
  });

  it("pins projectsTop above recency, projectsBottom below", () => {
    const sorted = sortHomeProjects(
      [
        { id: "pathivy", name: "PathIvy" },
        { id: "estore", name: "ϵStore" },
        { id: "debate", name: "Debate" },
        { id: "sockethr", name: "ExampleCo" },
      ],
      {
        projectsTop: ["PathIvy"],
        projectsBottom: ["debate"],
        openedAt: {
          estore: "2026-08-29T00:00:00.000Z",
          sockethr: "2026-08-20T00:00:00.000Z",
        },
      }
    );
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["pathivy", "estore", "sockethr", "debate"]
    );
  });

  it("matches pins by folder id or name, case-insensitive", () => {
    const sorted = sortHomeProjects(
      [
        { id: "estore", name: "ϵStore" },
        { id: "jype-frontier-cascadia", name: "JYPE - Frontier Cascadia" },
      ],
      {
        projectsTop: ["ESTORE"],
        projectsBottom: ["JYPE - Frontier Cascadia"],
      }
    );
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["estore", "jype-frontier-cascadia"]
    );
  });

  it("lets projectsTop win when a name is in both lists", () => {
    const sorted = sortHomeProjects(
      [
        { id: "a", name: "Alpha" },
        { id: "b", name: "Beta" },
      ],
      {
        projectsTop: ["b"],
        projectsBottom: ["b", "a"],
      }
    );
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["b", "a"]
    );
  });

  it("skips missing pin names", () => {
    const sorted = sortHomeProjects(
      [{ id: "a", name: "Alpha", order: 2 }],
      { projectsTop: ["gone", "Alpha"], projectsBottom: ["also-gone"] }
    );
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["a"]
    );
  });

  it("puts a create timestamp above leftover order, below projectsTop", () => {
    const sorted = sortHomeProjects(
      [
        { id: "old", name: "Old", order: 1 },
        { id: "fresh", name: "Fresh" },
        { id: "pinned", name: "Pinned" },
      ],
      {
        projectsTop: ["pinned"],
        openedAt: { fresh: "2026-08-30T00:00:00.000Z" },
      }
    );
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["pinned", "fresh", "old"]
    );
  });
});

describe("mergeCreateOpenedAt", () => {
  it("fills birthtime for new projects that have no leftover order", () => {
    const merged = mergeCreateOpenedAt(
      { clicked: "2026-08-01T00:00:00.000Z" },
      [
        { id: "clicked", _birthMs: 1 },
        { id: "fresh", _birthMs: Date.parse("2026-08-30T12:00:00.000Z") },
        { id: "legacy", order: 2, _birthMs: Date.parse("2026-08-30T12:00:00.000Z") },
      ]
    );
    assert.equal(merged.clicked, "2026-08-01T00:00:00.000Z");
    assert.equal(merged.fresh, "2026-08-30T12:00:00.000Z");
    assert.equal(merged.legacy, undefined);
  });
});

describe("class highlight lead", () => {
  const defaultDay = [
    { period: "A", startMin: 8 * 60 + 30, endMin: 9 * 60 + 40 },
    { period: "B", startMin: 9 * 60 + 55, endMin: 11 * 60 + 5 },
    { period: "C", startMin: 12 * 60 + 25, endMin: 13 * 60 + 35 },
    { period: "D", startMin: 13 * 60 + 50, endMin: 15 * 60 },
  ];
  const ahDay = [
    { period: "A", startMin: 9 * 60 + 10, endMin: 9 * 60 + 40 },
    { period: "B", startMin: 9 * 60 + 50, endMin: 10 * 60 + 20 },
    { period: "C", startMin: 10 * 60 + 30, endMin: 11 * 60 },
    { period: "D", startMin: 11 * 60 + 10, endMin: 11 * 60 + 40 },
    { period: "E", startMin: 11 * 60 + 45, endMin: 12 * 60 + 15 },
    { period: "F", startMin: 13 * 60 + 5, endMin: 13 * 60 + 35 },
  ];

  it("highlights the first period 10 minutes before 08:30", () => {
    assert.equal(meetingHighlightStartMin(defaultDay, 0), 8 * 60 + 20);
    assert.equal(activeMeetingAt(defaultDay, 8 * 60 + 20)?.period, "A");
    assert.equal(activeMeetingAt(defaultDay, 8 * 60 + 19), null);
  });

  it("uses a 10-minute lead on 15-minute passing", () => {
    assert.equal(meetingHighlightStartMin(defaultDay, 1), 9 * 60 + 45);
    assert.equal(isMeetingHighlighted(defaultDay, 0, 9 * 60 + 40), false);
    assert.equal(activeMeetingAt(defaultDay, 9 * 60 + 44), null);
    assert.equal(activeMeetingAt(defaultDay, 9 * 60 + 45)?.period, "B");
  });

  it("highlights after lunch for 10 minutes, not the whole lunch", () => {
    assert.equal(meetingHighlightStartMin(defaultDay, 2), 12 * 60 + 15);
    assert.equal(activeMeetingAt(defaultDay, 11 * 60 + 5), null);
    assert.equal(activeMeetingAt(defaultDay, 12 * 60 + 14), null);
    assert.equal(activeMeetingAt(defaultDay, 12 * 60 + 15)?.period, "C");
  });

  it("uses the whole passing period when it is under 10 minutes", () => {
    assert.equal(meetingHighlightStartMin(ahDay, 4), 11 * 60 + 40);
    assert.equal(activeMeetingAt(ahDay, 11 * 60 + 40)?.period, "E");
    assert.equal(isMeetingHighlighted(ahDay, 3, 11 * 60 + 40), false);
  });
});

describe("highestTodoTag", () => {
  it("keeps the highest tag when a title lists more than one", () => {
    assert.equal(highestTodoTag("[CW/HW] Breast Cancer Prediction"), "HW");
    assert.equal(highestTodoTag("CW/HW: Comparing Motion Diagrams"), "HW");
    assert.equal(highestTodoTag("HW/QA: Reading check"), "QA");
    assert.equal(highestTodoTag("[CW/HW/MA] Final"), "MA");
    assert.equal(highestTodoTag("QA/HW: Oral"), "QA");
  });

  it("reads a single prefix and ignores titles with no tag", () => {
    assert.equal(highestTodoTag("HW: Signed Syllabus"), "HW");
    assert.equal(highestTodoTag("[CW] Aggregation & Penguin"), "CW");
    assert.equal(highestTodoTag("MA #F2: Forces & Graphs of Motion"), "MA");
    assert.equal(highestTodoTag("Summer Read"), "");
    assert.equal(highestTodoTag("Mathematics of Constant Acceleration"), "");
  });
});

describe("stripTodoTagPrefix", () => {
  it("drops HW:/CW:/QA:/MA: prefixes", () => {
    assert.equal(stripTodoTagPrefix("HW: Signed Syllabus"), "Signed Syllabus");
    assert.equal(stripTodoTagPrefix("CW: Presentation"), "Presentation");
    assert.equal(stripTodoTagPrefix("QA: Constitution Quiz"), "Constitution Quiz");
    assert.equal(stripTodoTagPrefix("MA: Final Exam"), "Final Exam");
    assert.equal(
      stripTodoTagPrefix("CW/HW: Comparing Motion Diagrams"),
      "Comparing Motion Diagrams"
    );
    assert.equal(
      stripTodoTagPrefix("CW - ML fundamental classification"),
      "ML fundamental classification"
    );
    assert.equal(
      stripTodoTagPrefix("[CW] Aggregation & Penguin"),
      "Aggregation & Penguin"
    );
    assert.equal(
      stripTodoTagPrefix("[CW/HW] Breast Cancer Prediction"),
      "Breast Cancer Prediction"
    );
  });

  it("keeps the rest after a tag plus space", () => {
    assert.equal(stripTodoTagPrefix("MA #F2: Forces & Graphs of Motion"), "#F2: Forces & Graphs of Motion");
    assert.equal(stripTodoTagPrefix("MA Final: Presentación oral"), "Final: Presentación oral");
  });

  it("leaves titles without a tag prefix alone", () => {
    assert.equal(stripTodoTagPrefix("Summer Read"), "Summer Read");
    assert.equal(stripTodoTagPrefix(""), "");
  });
});

describe("partitionClassTodos", () => {
  it("keeps ordinary todos on home and splits hiddenFromHome", () => {
    const { home, classOnly } = partitionClassTodos([
      { id: "essay", name: "Essay" },
      { id: "yoga", name: "Yoga Class #3", hiddenFromHome: true },
      { id: "quiz", name: "Quiz", hiddenFromHome: false },
    ]);
    assert.deepEqual(
      home.map((t) => t.id),
      ["essay", "quiz"]
    );
    assert.deepEqual(
      classOnly.map((t) => t.id),
      ["yoga"]
    );
  });

  it("treats a missing list as empty", () => {
    assert.deepEqual(partitionClassTodos(null), { home: [], classOnly: [] });
    assert.deepEqual(partitionClassTodos(undefined), { home: [], classOnly: [] });
  });
});

describe("slimHomeTreeForWidget", () => {
  it("drops heavy fields and leaves the cached tree alone", () => {
    const tree = {
      todos: [
        {
          id: "briefing",
          name: "Morning briefing",
          dueDate: "2026-12-14",
          files: [{ name: "x" }],
          capsules: [{ title: "News" }],
          description: "long",
          canvasWork: { display: "10/10" },
        },
      ],
      classes: [
        {
          id: "calc",
          name: "Calculus",
          period: "A",
          files: [{ name: "notes" }],
          dates: [{ id: "exam" }],
          todos: [{ id: "hw", name: "Set", sites: [{ url: "https://example.com" }] }],
          classOnlyTodos: [{ id: "hid", name: "Hidden", citations: [{ url: "https://example.com" }] }],
        },
      ],
      projects: [
        {
          id: "paper",
          name: "Paper",
          cases: [{ id: "c" }],
          files: [{ name: "draft" }],
          todos: [{ id: "task", name: "Outline", notes: "n" }],
        },
      ],
      dates: [{ id: "d" }],
      schedule: { timezone: "America/Los_Angeles" },
    };
    const slim = slimHomeTreeForWidget(tree);
    assert.equal(slim.todos[0].files, undefined);
    assert.equal(slim.todos[0].capsules, undefined);
    assert.equal(slim.todos[0].description, undefined);
    assert.equal(slim.todos[0].name, "Morning briefing");
    assert.equal(slim.todos[0].dueDate, "2026-12-14");
    assert.equal(slim.todos[0].canvasWork.display, "10/10");
    assert.equal(slim.classes[0].files, undefined);
    assert.equal(slim.classes[0].dates, undefined);
    assert.equal(slim.classes[0].period, "A");
    assert.equal(slim.classes[0].todos[0].sites, undefined);
    assert.equal(slim.classes[0].todos[0].name, "Set");
    assert.equal(slim.classes[0].classOnlyTodos[0].citations, undefined);
    assert.equal(slim.classes[0].classOnlyTodos[0].name, "Hidden");
    assert.equal(slim.projects[0].cases, undefined);
    assert.equal(slim.projects[0].files, undefined);
    assert.equal(slim.projects[0].todos[0].notes, undefined);
    assert.equal(slim.projects[0].todos[0].name, "Outline");
    assert.equal(slim.dates, undefined);
    assert.equal(slim.schedule.timezone, "America/Los_Angeles");
    assert.equal(tree.todos[0].files[0].name, "x");
    assert.equal(tree.classes[0].todos[0].sites[0].url, "https://example.com");
    assert.equal(tree.dates[0].id, "d");
    assert.ok(JSON.stringify(slim).length < JSON.stringify(tree).length);
  });
});

describe("uiPanelDateKeys", () => {
  const schedule = {
    schoolStart: "2026-09-02",
    schoolEnd: "2027-06-11",
    closedDates: ["2026-09-03", "2026-09-04", "2026-09-07", "2026-09-18", "2026-09-21"],
    dayOverrides: {
      "2026-09-02": { allPeriods: true, label: "AH" },
    },
  };

  it("keeps today plus the next two school days", () => {
    assert.deepEqual(uiPanelDateKeys(schedule, "2026-09-14"), [
      "2026-09-14",
      "2026-09-15",
      "2026-09-16",
    ]);
  });

  it("skips weekend to the next two school days", () => {
    assert.deepEqual(uiPanelDateKeys(schedule, "2026-09-12"), [
      "2026-09-14",
      "2026-09-15",
    ]);
  });

  it("still includes following days on an A-H date", () => {
    assert.deepEqual(uiPanelDateKeys(schedule, "2026-09-02"), [
      "2026-09-02",
      "2026-09-08",
      "2026-09-09",
    ]);
  });

  it("skips a closed Friday to Monday", () => {
    assert.deepEqual(uiPanelDateKeys(schedule, "2026-09-17"), [
      "2026-09-17",
      "2026-09-22",
      "2026-09-23",
    ]);
  });
});

describe("publicDebateCase", () => {
  it("keeps a speech and drops a bad link", () => {
    const out = publicDebateCase({
      name: "Example",
      resolution: "Resolved: Justice requires open borders for human migration.",
      aff: {
        framework: { value: "Justice", criterion: "Util", text: ["Why."] },
        definitions: [{ term: "Open borders", text: "No quota." }],
        contentions: [
          {
            label: "C1",
            title: "The number",
            chain: ["Chain."],
            cards: [
              {
                tag: "Clemens 11: warrant",
                quote: "The line that says it.",
                source: "Clemens 2011",
                url: "https://example.com/paper.pdf",
                means: ["this means 3 billion times 7500."],
              },
              {
                tag: "Nope",
                quote: "No link",
                url: "javascript:alert(1)",
              },
            ],
          },
        ],
      },
    });
    assert.equal(out.aff.contentions[0].cards.length, 1);
    assert.equal(out.aff.contentions[0].cards[0].url, "https://example.com/paper.pdf");
    assert.equal(out.neg, undefined);
  });

  it("keeps the cite, the summary, and bold markers in the quote", () => {
    const out = publicDebateCase({
      resolution: "Resolved: Example.",
      aff: {
        contentions: [
          {
            title: "One",
            cards: [
              {
                tag: "Smith 24",
                summary: "The line he says.",
                quote: "Before **the point** after.",
                url: "https://example.com/a",
              },
            ],
          },
        ],
      },
    });
    const card = out.aff.contentions[0].cards[0];
    assert.equal(card.tag, "Smith 24");
    assert.equal(card.summary, "The line he says.");
    assert.match(card.quote, /\*\*the point\*\*/);
  });

  it("loads the open borders case with a direct link on every card", async () => {
    const { readFile } = await import("node:fs/promises");
    const raw = JSON.parse(
      await readFile(
        new URL(
          "$HOME/Documents/Projects/Debate/cases/justice-requires-open-borders/case.json",
          import.meta.url
        ),
        "utf8"
      )
    );
    const out = publicDebateCase(raw);
    for (const side of ["aff", "neg"]) {
      const cards = out[side].contentions.flatMap((c) => c.cards);
      assert.ok(cards.length >= 4);
      for (const card of cards) {
        assert.match(card.url, /^https:\/\//);
        assert.ok(card.quote.length > 40);
        assert.ok(card.tag.includes(":"));
      }
    }
    assert.equal(out.aff.framework.value, "Justice");
    assert.equal(out.neg.framework.value, "Justice");
    assert.ok(out.aff.contentions[0].chain.length > 8);
    assert.ok(out.aff.definitions[0].points.length >= 2);
    assert.equal(out.aff.definitions[0].text, undefined);
    assert.equal(out.aff.blockfile, undefined);
    assert.ok(out.neg.blockfile.length >= 5);
    for (const block of out.neg.blockfile) {
      assert.equal(block.label, "A2");
      assert.ok(block.title.length > 4);
      assert.ok((block.cards || []).length >= 1);
      for (const card of block.cards) {
        assert.match(card.url, /^https:\/\//);
        assert.ok(card.quote.length > 40);
      }
    }
    for (const side of ["aff", "neg"]) {
      assert.ok(out[side].framework.cards.length >= 1);
      const defCards = out[side].definitions.flatMap((def) => def.cards || []);
      assert.ok(defCards.length >= 4);
      for (const card of defCards) {
        assert.match(card.url, /^https:\/\//);
        assert.ok(card.quote.length > 40);
      }
    }
  });
});

describe("sendContextFile", () => {
  function mockRes() {
    const chunks = [];
    const res = new Writable({
      write(chunk, _enc, cb) {
        res.headersSent = true;
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    res.headersSent = false;
    res.setHeader = () => {};
    res.statusCode = 0;
    res.body = null;
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body) => {
      res.body = body;
    };
    res.chunks = () => Buffer.concat(chunks);
    return res;
  }

  it("writes the file and survives a missing path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "home-file-"));
    const file = join(dir, "notes.pdf");
    await writeFile(file, Buffer.from("%PDF-1.4 test"));
    const ok = mockRes();
    await sendContextFile(ok, { path: file, name: "notes.pdf", size: 13 });
    assert.equal(ok.chunks().toString(), "%PDF-1.4 test");

    const missing = mockRes();
    await sendContextFile(missing, {
      path: join(dir, "gone.pdf"),
      name: "gone.pdf",
      size: 1,
    });
    assert.equal(missing.statusCode, 500);
    assert.equal(missing.body?.error, "file read failed");
    await rm(dir, { recursive: true, force: true });
  });
});
