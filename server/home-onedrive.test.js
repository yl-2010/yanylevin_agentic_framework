import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, utimes, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gradeDirFromMeta,
  listClassObjectDirs,
  hiddenOnedriveFolderName,
  isSafeRelativePath,
  listOnedriveTree,
  matchOnedriveFolder,
  mergeContextFileLists,
  normalizeClassFolderName,
  onedriveNameScore,
  objectDirId,
  objectFolderPaths,
  classObjectFinderName,
  formatFinderShortDate,
  sanitizeFinderFolderName,
  uniqueFinderFolderName,
  resolveOnedriveAbsolutePath,
  officeSchemeForName,
  onedriveWebRootFromMeta,
  onedriveWebUrlForAbs,
  officeOpenUri,
  officeWebViewUrl,
  officeOpenOptsFromMeta,
  urlTileFromObject,
  urlTileFromInternetShortcut,
} from "./home-onedrive.js";

describe("gradeDirFromMeta", () => {
  it("joins root and grade folder", () => {
    assert.equal(
      gradeDirFromMeta({
        onedriveRoot: "/Users/yan/OneDrive",
        gradeFolder: "School Year",
      }),
      join("/Users/yan/OneDrive", "School Year")
    );
  });

  it("returns null when unset or pathy", () => {
    assert.equal(gradeDirFromMeta({}), null);
    assert.equal(gradeDirFromMeta({ onedriveRoot: "/x", gradeFolder: "" }), null);
    assert.equal(
      gradeDirFromMeta({ onedriveRoot: "/x", gradeFolder: "../etc" }),
      null
    );
  });
});

describe("onedrive class name match", () => {
  const folders = [
    "A. Computer Sci 1",
    "B. Intro Calc",
    "C. French 2",
    "D. US Government",
    "E. World Lit",
    "F. PE Dance",
    "G. Biology",
  ];

  it("normalizes aliases", () => {
    assert.equal(normalizeClassFolderName("E. World Lit"), "world lit");
    assert.equal(
      normalizeClassFolderName("United States Government"),
      "us government"
    );
    assert.equal(normalizeClassFolderName("P.E. Dance (US)"), "pe dance us");
  });

  it("matches grade folders by name, not period", () => {
    assert.equal(
      matchOnedriveFolder({ name: "Biology", period: "H" }, folders),
      "G. Biology"
    );
    assert.equal(
      matchOnedriveFolder({ name: "Computer Science 1", period: "A" }, folders),
      "A. Computer Sci 1"
    );
    assert.equal(
      matchOnedriveFolder({ name: "Intro Calculus", period: "C" }, folders),
      "B. Intro Calc"
    );
    assert.equal(
      matchOnedriveFolder({ name: "French 2", period: "D" }, folders),
      "C. French 2"
    );
    assert.equal(
      matchOnedriveFolder(
        { name: "United States Government", period: "F" },
        folders
      ),
      "D. US Government"
    );
    assert.equal(
      matchOnedriveFolder(
        { name: "World Literature", period: "E" },
        folders
      ),
      "E. World Lit"
    );
    assert.equal(
      matchOnedriveFolder({ name: "P.E. Dance (US)", period: "G" }, folders),
      "F. PE Dance"
    );
  });

  it("lets onedriveFolder override", () => {
    assert.equal(
      matchOnedriveFolder(
        { name: "Biology", onedriveFolder: "B. Intro Calc" },
        folders
      ),
      "B. Intro Calc"
    );
  });

  it("skips free periods and unmatched names unless an explicit folder exists", () => {
    assert.equal(
      matchOnedriveFolder(
        { name: "Free Period", period: "B", freePeriod: true },
        folders
      ),
      null
    );
    assert.equal(
      matchOnedriveFolder({ name: "Independent Study", period: "A" }, folders),
      null
    );
    assert.equal(onedriveNameScore("Independent Study", "A. Computer Sci 1"), 0);
    assert.equal(
      matchOnedriveFolder(
        {
          name: "Free Period",
          period: "A",
          freePeriod: true,
          onedriveFolder: ".Free Period A",
        },
        [".Free Period A", ...folders]
      ),
      ".Free Period A"
    );
  });
});

describe("hiddenOnedriveFolderName", () => {
  it("uses a leading-dot name for missing classes", () => {
    assert.equal(
      hiddenOnedriveFolderName({ name: "Independent Study" }, "independent-study"),
      ".Independent Study"
    );
    assert.equal(
      hiddenOnedriveFolderName({ freePeriod: true, period: "B" }, "free-period-b"),
      ".Free Period B"
    );
  });
});

describe("listClassObjectDirs", () => {
  it("includes nested extra class folders", async () => {
    const grade = join(tmpdir(), `home-class-dirs-${Date.now()}`);
    const nested = join(grade, "D. US Government", ".education", "government-spring");
    await mkdir(nested, { recursive: true });
    await writeFile(join(grade, "D. US Government", ".education", "class.json"), "{}");
    await writeFile(join(nested, "class.json"), "{}");
    await mkdir(join(grade, "D. US Government", ".education", "todos"), {
      recursive: true,
    });
    const dirs = await listClassObjectDirs(grade, "D. US Government");
    assert.deepEqual(
      dirs.map((d) => d.slice(grade.length)),
      [
        "/D. US Government/.education",
        "/D. US Government/.education/government-spring",
      ]
    );
    await rm(grade, { recursive: true, force: true });
  });
});

describe("isSafeRelativePath", () => {
  it("allows nested OneDrive names", () => {
    assert.equal(isSafeRelativePath("hw scans/hw1 cells.pdf"), "hw scans/hw1 cells.pdf");
    assert.equal(isSafeRelativePath("lab writeup.docx"), "lab writeup.docx");
  });

  it("rejects traversal and dotfiles", () => {
    assert.equal(isSafeRelativePath("../secret.pdf"), null);
    assert.equal(isSafeRelativePath("hw scans/../x.pdf"), null);
    assert.equal(isSafeRelativePath(".DS_Store"), null);
    assert.equal(isSafeRelativePath("/etc/passwd"), null);
  });
});

describe("listOnedriveTree", () => {
  /** @type {string} */
  let dir;

  it("setup", async () => {
    dir = join(tmpdir(), `home-onedrive-${Date.now()}`);
    await mkdir(join(dir, "hw scans"), { recursive: true });
    await writeFile(join(dir, "notes.docx"), "doc");
    await writeFile(join(dir, "hw scans", "scan.pdf"), "pdf");
    await writeFile(join(dir, ".DS_Store"), "skip");
    await mkdir(join(dir, "todos", "hw-1"), { recursive: true });
    await writeFile(join(dir, "todos", "hw-1", "todo.json"), "{}");
    await mkdir(join(dir, "hw-personal-infographic"), { recursive: true });
    await writeFile(join(dir, "hw-personal-infographic", "todo.json"), "{}");
    await writeFile(join(dir, "hw-personal-infographic", "notes.pdf"), "pdf");
    await mkdir(join(dir, ".education"), { recursive: true });
    await writeFile(join(dir, ".education", "class.json"), "{}");
    const t0 = new Date("2024-01-01T00:00:00Z");
    const t1 = new Date("2025-01-01T00:00:00Z");
    await utimes(join(dir, "notes.docx"), t0, t0);
    await utimes(join(dir, "hw scans"), t1, t1);
  });

  it("lists files and nested folders", async () => {
    const rows = await listOnedriveTree(dir);
    assert.deepEqual(
      rows.map((r) => r.name),
      ["hw scans", "notes.docx"]
    );
    assert.equal(rows[0].kind, "folder");
    assert.equal(rows[0].source, "onedrive");
    assert.equal(rows[0].path, "hw scans");
    assert.deepEqual(
      rows[0].files.map((f) => f.name),
      ["scan.pdf"]
    );
    assert.equal(rows[0].files[0].path, "hw scans/scan.pdf");
    assert.equal(rows[1].kind, "file");
    assert.equal(rows[1].path, "notes.docx");
  });

  it("cleanup", async () => {
    await rm(dir, { recursive: true, force: true });
  });
});

describe("mergeContextFileLists", () => {
  it("keeps home files when names collide and sorts by mtime", () => {
    const merged = mergeContextFileLists(
      [
        {
          name: "notes.docx",
          mtime: "2024-06-01T00:00:00.000Z",
          source: "home",
        },
      ],
      [
        {
          name: "notes.docx",
          mtime: "2026-01-01T00:00:00.000Z",
          source: "onedrive",
          path: "notes.docx",
        },
        {
          name: "hw scans",
          kind: "folder",
          mtime: "2026-02-01T00:00:00.000Z",
          source: "onedrive",
        },
      ]
    );
    assert.deepEqual(
      merged.map((f) => `${f.source}:${f.name}`),
      ["onedrive:hw scans", "home:notes.docx"]
    );
  });
});

describe("resolveOnedriveAbsolutePath", () => {
  it("stays inside the class folder", () => {
    const dir = "/tmp/grade/G. Biology";
    assert.equal(
      resolveOnedriveAbsolutePath(dir, "hw scans/scan.pdf"),
      join(dir, "hw scans", "scan.pdf")
    );
    assert.throws(
      () => resolveOnedriveAbsolutePath(dir, "../outside.pdf"),
      /invalid file name/
    );
  });
});

describe("objectDirId", () => {
  it("strips a leading dot and ignores .education", () => {
    assert.equal(objectDirId("hw-foo"), "hw-foo");
    assert.equal(objectDirId(".hw-foo"), "hw-foo");
    assert.equal(objectDirId(".education"), null);
    assert.equal(objectDirId(".Trash"), null);
    assert.equal(objectDirId("._sync"), null);
  });

  it("keeps spaces in Finder names and still strips one leading hide-dot", () => {
    assert.equal(
      objectDirId("HW Sep 15 Comparing Cell Diagrams"),
      "HW Sep 15 Comparing Cell Diagrams"
    );
    assert.equal(
      objectDirId(".HW Sep 15 Comparing Cell Diagrams"),
      "HW Sep 15 Comparing Cell Diagrams"
    );
    assert.deepEqual(
      objectFolderPaths("/class", "HW Sep 15 Foo"),
      ["/class/HW Sep 15 Foo", "/class/.HW Sep 15 Foo"]
    );
  });

  it("lists visible then hidden paths", () => {
    assert.deepEqual(objectFolderPaths("/class", "hw-foo"), [
      "/class/hw-foo",
      "/class/.hw-foo",
    ]);
  });
});

describe("classObjectFinderName", () => {
  it("builds HW Sep 15 Assignment Name for todos", () => {
    assert.equal(formatFinderShortDate("2026-09-15"), "Sep 15");
    assert.equal(formatFinderShortDate("2026-09-02"), "Sep 2");
    assert.equal(formatFinderShortDate(""), "");
    assert.equal(
      classObjectFinderName("todo", {
        name: "Comparing Cell Diagrams",
        tag: "HW",
        dueDate: "2026-09-15",
      }),
      "HW Sep 15 Comparing Cell Diagrams"
    );
  });

  it("strips a tag prefix from the JSON name and drops illegal chars", () => {
    assert.equal(
      classObjectFinderName("todo", {
        name: "HW: Bring a number/stat/visual to class",
        tag: "HW",
        dueDate: "2026-11-18",
      }),
      "HW Nov 18 Bring a number stat visual to class"
    );
    assert.equal(
      classObjectFinderName("todo", {
        name: "[CW/HW] Example Prediction",
        tag: "HW",
        dueDate: "2026-11-02",
      }),
      "HW Nov 2 Example Prediction"
    );
    assert.equal(
      classObjectFinderName("todo", {
        name: '#F1: Cells and Tissue',
        tag: "MA",
        dueDate: "2026-09-25",
      }),
      "MA Sep 25 #F1 Cells and Tissue"
    );
    assert.equal(
      sanitizeFinderFolderName(' "Example Book Title" '),
      "Example Book Title"
    );
  });

  it("omits missing tag or due date and names dates with the event date", () => {
    assert.equal(
      classObjectFinderName("todo", {
        name: "Introduction to Charts - Example Lab",
        tag: "CW",
      }),
      "CW Introduction to Charts Example Lab"
    );
    assert.equal(
      classObjectFinderName("date", {
        name: "Advisory conference",
        date: "2026-08-27",
      }),
      "Aug 27 Advisory conference"
    );
  });

  it("adds (2) when the Finder name is taken", () => {
    assert.equal(
      uniqueFinderFolderName("HW Sep 15 Essay", ["HW Sep 15 Essay"], ""),
      "HW Sep 15 Essay (2)"
    );
    assert.equal(
      uniqueFinderFolderName("HW Sep 15 Essay", ["HW Sep 15 Essay"], "HW Sep 15 Essay"),
      "HW Sep 15 Essay"
    );
    assert.equal(
      uniqueFinderFolderName("Survey", ["survey"], "survey"),
      "Survey"
    );
  });
});

describe("office open URLs", () => {
  const root = "/Users/yan/OneDrive";
  const web =
    "https://contoso-my.sharepoint.com/personal/yan_contoso_org/Documents";

  it("maps Word Excel PowerPoint only", () => {
    assert.equal(officeSchemeForName("Summer Reading.docx"), "ms-word");
    assert.equal(officeSchemeForName("data practice.xlsx"), "ms-excel");
    assert.equal(officeSchemeForName("interesting dataset.pptx"), "ms-powerpoint");
    assert.equal(officeSchemeForName("quotes.html"), null);
    assert.equal(officeSchemeForName("hw example.pdf"), null);
  });

  it("rejects non-https or non-sharepoint web roots", () => {
    assert.equal(
      onedriveWebRootFromMeta({ onedriveWebRoot: web }),
      web
    );
    assert.equal(
      onedriveWebRootFromMeta({ onedriveWebRoot: web + "/" }),
      web
    );
    assert.equal(
      onedriveWebRootFromMeta({ onedriveWebRoot: "http://evil.example/x" }),
      null
    );
    assert.equal(
      onedriveWebRootFromMeta({ onedriveWebRoot: "https://example.com/x" }),
      null
    );
  });

  it("builds a SharePoint URL from the local path", () => {
    assert.equal(
      onedriveWebUrlForAbs(
        join(root, "School Year", "E. World Lit", "Summer Reading.docx"),
        root,
        web
      ),
      `${web}/School%20Year/E.%20World%20Lit/Summer%20Reading.docx`
    );
    assert.equal(
      onedriveWebUrlForAbs("/tmp/other.docx", root, web),
      null
    );
  });

  it("builds an Office URI for the same cloud item", () => {
    const url = `${web}/School%20Year/G.%20Biology/lab%20writeup.docx`;
    assert.equal(officeOpenUri(url, "lab writeup.docx"), `ms-word:ofe|u|${url}`);
    assert.equal(officeOpenUri(url, "quotes.html"), null);
    assert.equal(officeWebViewUrl(url), `${url}?web=1`);
    assert.equal(
      officeOpenUri(
        `${web}/HW%20Sep%2015%20Reading%20%26%20Notes/hw.docx`,
        "hw.docx"
      ),
      `ms-word:ofe|u|${web}/HW%20Sep%2015%20Reading%20%26%20Notes/hw.docx`
    );
    assert.equal(officeOpenUri("https://contoso-my.sharepoint.com/a|b.docx", "hw.docx"), null);
  });

  it("needs both the local folder and the SharePoint root", () => {
    const opts = officeOpenOptsFromMeta({
      onedriveRoot: root,
      onedriveWebRoot: web,
    });
    assert.equal(opts.onedriveRoot, root);
    assert.equal(opts.onedriveWebRoot, web);
    assert.deepEqual(officeOpenOptsFromMeta({ onedriveRoot: root }), {});
  });

  it("opens personal OneDrive files in the app, with no browser link", async () => {
    const dir = join(tmpdir(), `home-office-personal-${Date.now()}`);
    await mkdir(join(dir, "drafts"), { recursive: true });
    await writeFile(join(dir, "My exam.docx"), "doc");
    await writeFile(join(dir, "notes.pdf"), "pdf");
    await writeFile(join(dir, "drafts", "old.docx"), "doc");
    const personal = "https://d.docs.live.net/0123456789abcdef";
    const opts = officeOpenOptsFromMeta({
      onedriveRoot: "/elsewhere/school",
      onedriveWebRoot: web,
      onedrivePersonalRoot: dir,
      onedrivePersonalWebRoot: `${personal}/`,
    });
    assert.equal(opts.onedriveWebRoot, web);
    const rows = await listOnedriveTree(dir, opts);
    const docx = rows.find((r) => r.name === "My exam.docx");
    const nested = rows.find((r) => r.name === "drafts")?.files?.[0];
    assert.equal(docx.officeUri, `ms-word:ofe|u|${personal}/My%20exam.docx`);
    assert.equal(docx.webUrl, undefined);
    assert.equal(docx.webViewUrl, undefined);
    assert.equal(nested?.officeUri, `ms-word:ofe|u|${personal}/drafts/old.docx`);
    assert.equal(rows.find((r) => r.name === "notes.pdf").officeUri, undefined);
    assert.deepEqual(
      officeOpenOptsFromMeta({
        onedrivePersonalRoot: dir,
        onedrivePersonalWebRoot: "https://evil.example/0123456789abcdef",
      }),
      {}
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("attaches office fields only to Office files in listOnedriveTree", async () => {
    const dir = join(tmpdir(), `home-office-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "notes.docx"), "doc");
    await writeFile(join(dir, "quotes.html"), "html");
    await mkdir(join(dir, "hw scans"), { recursive: true });
    await writeFile(join(dir, "hw scans", "sheet.xlsx"), "xls");
    const rows = await listOnedriveTree(dir, {
      onedriveRoot: dir,
      onedriveWebRoot: web,
    });
    const docx = rows.find((r) => r.name === "notes.docx");
    const html = rows.find((r) => r.name === "quotes.html");
    const folder = rows.find((r) => r.name === "hw scans");
    const xlsx = folder?.files?.find((f) => f.name === "sheet.xlsx");
    assert.equal(docx.webUrl, `${web}/notes.docx`);
    assert.equal(docx.webViewUrl, `${web}/notes.docx?web=1`);
    assert.equal(docx.officeUri, `ms-word:ofe|u|${web}/notes.docx`);
    assert.equal(html.webUrl, undefined);
    assert.equal(html.officeUri, undefined);
    assert.equal(xlsx?.webUrl, `${web}/hw%20scans/sheet.xlsx`);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("url tiles", () => {
  it("parses kind url objects and internet shortcuts", () => {
    assert.equal(
      urlTileFromObject({ dueDate: "2026-09-16", url: "https://x.example" })?.kind,
      undefined
    );
    assert.equal(
      urlTileFromObject({ name: "QA", url: "https://yanylevin.com/q/" })?.kind,
      "url"
    );
    assert.equal(
      urlTileFromObject({
        name: "problem set",
        url: "https://example.com/p",
        clientUrl: "onenote:https://example.com/p",
        oneNote: "personal",
        pageId: "p1",
        main: true,
      })?.kind,
      "url"
    );
    assert.equal(
      urlTileFromInternetShortcut(
        "[InternetShortcut]\nURL=https://yanylevin.com/notes/\n",
        "notes"
      )?.url,
      "https://yanylevin.com/notes/"
    );
  });

  it("lists dropped link files in listOnedriveTree", async () => {
    const dir = join(tmpdir(), `home-url-od-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "guide.json"),
      JSON.stringify({ kind: "url", name: "Guide", url: "https://yanylevin.com/g/" })
    );
    await writeFile(join(dir, "sheet.pdf"), "pdf");
    const rows = await listOnedriveTree(dir);
    const guide = rows.find((r) => r.kind === "url");
    const pdf = rows.find((r) => r.name === "sheet.pdf");
    assert.equal(guide?.name, "Guide");
    assert.equal(guide?.url, "https://yanylevin.com/g/");
    assert.equal(pdf?.kind, "file");
    await rm(dir, { recursive: true, force: true });
  });
});
