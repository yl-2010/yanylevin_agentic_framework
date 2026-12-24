import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_DELETES, SKIP_MIRROR, syncMirror } from "./brain-home-mirror.js";
import { BACKUP_FULL_DIRS, TESTS_DIR, YAN_HOME_DIR, stableProjectId } from "./onedrive-projects.js";

describe("brain home mirror skip list", () => {
  // Reads the real folder constants, so renaming a folder without the skip
  // list, or the other way around, fails here.
  it("skips every home, fitness, backend, and tests folder by its name on disk", () => {
    assert.ok(BACKUP_FULL_DIRS.includes(YAN_HOME_DIR));
    for (const dir of [...BACKUP_FULL_DIRS, TESTS_DIR]) {
      const id = stableProjectId({}, basename(dir));
      assert.ok(SKIP_MIRROR.has(id), `${id} would be mirrored as a project`);
    }
  });

  it("skips the home folder under its old and new name", () => {
    assert.ok(SKIP_MIRROR.has("education"));
    assert.ok(SKIP_MIRROR.has("home"));
  });

  it("still mirrors a real project", () => {
    assert.equal(SKIP_MIRROR.has("sample-project"), false);
  });
});

const temps = [];
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function tempDir() {
  const dir = fs.mkdtempSync(join(tmpdir(), "home-mirror-"));
  temps.push(dir);
  return dir;
}

function put(file, value) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

/** Every file under a folder with its content, inode, and modification time. */
function snapshot(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isDirectory()) continue;
    const full = join(entry.parentPath, entry.name);
    const { ino, mtimeNs } = fs.statSync(full, { bigint: true });
    out[relative(root, full)] = `${ino} ${mtimeNs} ${fs.readFileSync(full, "utf8")}`;
  }
  return out;
}

function changed(before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return names.filter((name) => before[name] !== after[name]);
}

describe("brain home mirror run", () => {
  // A home with a class that has 2 todos, a project with a date, and 2 top-level todos.
  function fixture() {
    const base = tempDir();
    const home = join(base, "home");
    const drive = join(base, "drive");
    const projects = join(base, "projects");
    put(join(home, "meta.json"), { onedriveRoot: drive, gradeFolder: "Grade" });
    put(join(home, "todos/one/todo.json"), { name: "One" });
    put(join(home, "todos/two/todo.json"), { name: "Two" });
    put(join(drive, "Grade/Sample/.education/class.json"), { id: "sample", name: "Sample" });
    put(join(drive, "Grade/Sample/read/.todo.json"), { name: "Read" });
    put(join(drive, "Grade/Sample/write/.todo.json"), { name: "Write" });
    put(join(projects, "Garden/project.json"), { id: "garden", name: "Garden" });
    put(join(projects, "Garden/dates/plant/date.json"), { name: "Plant", date: "2030-04-01" });
    const mirror = join(base, "brain/home");
    const run = (nodeArgs = []) => {
      const script = fileURLToPath(new URL("./brain-home-mirror.js", import.meta.url));
      const env = { ...process.env, HOME_ROOT: home, BRAIN_ROOT: join(base, "brain"), MIRROR_PROJECT_ROOTS: projects };
      const { status, stdout, stderr } = spawnSync(process.execPath, [...nodeArgs, script], { env, encoding: "utf8" });
      return { status, text: stdout + stderr };
    };
    assert.match(run().text, /^7 home mirror stubs, 7 written, 0 deleted/);
    return { home, drive, projects, mirror, run, before: snapshot(mirror) };
  }

  it("touches nothing when nothing changed", () => {
    const { mirror, run, before } = fixture();
    assert.match(run().text, /^7 home mirror stubs, 0 written, 0 deleted/);
    assert.deepEqual(snapshot(mirror), before);
  });

  it("writes one file for one change", () => {
    const { home, mirror, run, before } = fixture();
    put(join(home, "todos/one/todo.json"), { name: "One", done: true });
    assert.match(run().text, /1 written, 0 deleted/);
    assert.deepEqual(changed(before, snapshot(mirror)), ["todos/one.md"]);
  });

  it("deletes one file for one removed source, and a folder left empty", () => {
    const { home, projects, mirror, run, before } = fixture();
    fs.rmSync(join(home, "todos/one"), { recursive: true });
    assert.match(run().text, /0 written, 1 deleted/);
    assert.deepEqual(changed(before, snapshot(mirror)), ["todos/one.md"]);
    fs.rmSync(join(projects, "Garden/dates"), { recursive: true });
    run();
    assert.equal(fs.existsSync(join(mirror, "dates")), false);
  });

  it("deletes nothing when a source folder is gone or empty", () => {
    for (const pick of ["home", "drive", "projects"]) {
      const fx = fixture();
      fs.rmSync(fx[pick], { recursive: true });
      assert.match(fx.run().text, /0 deleted/, `${pick} gone`);
      fs.mkdirSync(fx[pick]);
      assert.match(fx.run().text, /could not be read/, `${pick} empty`);
      assert.deepEqual(snapshot(fx.mirror), fx.before);
    }
  });

  it("deletes nothing when a class or meta.json is empty or broken", () => {
    for (const text of ["", "{"]) {
      const { home, drive, mirror, run, before } = fixture();
      put(join(drive, "Grade/Sample/.education/class.json"), text);
      assert.match(run().text, /left 3 old files in place/);
      put(join(home, "meta.json"), text);
      assert.match(run().text, /left 3 old files in place/);
      assert.deepEqual(snapshot(mirror), before);
    }
  });

  it("deletes nothing when OneDrive fails a read, and still writes the rest", () => {
    const { home, mirror, run, before } = fixture();
    put(join(home, "todos/two/todo.json"), { name: "Two again" });
    const preload = `
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const real = fsp.readFile;
      fsp.readFile = async (file, ...rest) => {
        if (String(file).endsWith("one/todo.json")) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        return real(file, ...rest);
      };
      syncBuiltinESMExports();`;
    const { text } = run(["--import", `data:text/javascript,${encodeURIComponent(preload)}`]);
    assert.match(text, /1 written, 0 deleted/);
    assert.match(text, /left 1 old files in place/);
    assert.deepEqual(changed(before, snapshot(mirror)), ["todos/two.md"]);
  });
});

describe("brain home mirror sync", () => {
  const stubsIn = (root, files) => Object.entries(files).map(([name, text]) => ({ outPath: join(root, name), text }));

  it("removes strays and links without writing through them", async () => {
    const base = tempDir();
    const root = join(base, "home");
    put(join(base, "outside/a.md"), "outside");
    put(join(root, "todos/stray.txt"), "stray");
    fs.mkdirSync(join(root, "classes/empty"), { recursive: true });
    fs.symlinkSync(join(base, "outside/a.md"), join(root, "todos/a.md"));
    fs.symlinkSync(join(base, "outside"), join(root, "dates"));
    await syncMirror(stubsIn(root, { "todos/a.md": "a", "dates/a.md": "date" }), { root });
    assert.equal(fs.readFileSync(join(base, "outside/a.md"), "utf8"), "outside");
    assert.deepEqual(fs.readdirSync(root).sort(), ["dates", "todos"]);
    assert.deepEqual(fs.readdirSync(join(root, "todos")), ["a.md"]);
    assert.ok(fs.lstatSync(join(root, "todos/a.md")).isFile());
    assert.equal(fs.readFileSync(join(root, "dates/a.md"), "utf8"), "date");
  });

  it("treats a new case as a rename and a new Unicode form as the same file", async () => {
    const root = join(tempDir(), "home");
    await syncMirror(stubsIn(root, { "todos/Essay.md": "x", "todos/caf\u00e9.md": "y" }), { root });
    const inode = fs.statSync(join(root, "todos/Essay.md")).ino;
    const result = await syncMirror(stubsIn(root, { "todos/essay.md": "x", "todos/cafe\u0301.md": "y" }), { root });
    assert.deepEqual(result, { written: 0, deleted: 0, kept: 0 });
    assert.deepEqual(fs.readdirSync(join(root, "todos")).map((n) => n.normalize("NFC")).sort(), ["caf\u00e9.md", "essay.md"]);
    assert.equal(fs.statSync(join(root, "todos/essay.md")).ino, inode);
  });

  it("spreads a big deletion over several runs", async () => {
    const root = join(tempDir(), "home");
    const files = Object.fromEntries(Array.from({ length: MAX_DELETES + 6 }, (_, i) => [`todos/${i}.md`, "x"]));
    await syncMirror(stubsIn(root, files), { root });
    const left = stubsIn(root, { "todos/0.md": "x" });
    assert.deepEqual(await syncMirror(left, { root }), { written: 0, deleted: MAX_DELETES, kept: 5 });
    assert.deepEqual(await syncMirror(left, { root }), { written: 0, deleted: 5, kept: 0 });
    assert.deepEqual(await syncMirror([], { root }), { written: 0, deleted: 0, kept: 1 });
  });
});
