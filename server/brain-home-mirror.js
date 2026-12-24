// Regenerates brain/home/, the read-only mirror of Yan's classes, todos,
// dates, and projects, so the brain graph has a node for every home
// object. Source of truth stays in the home JSON files, which this
// script never touches. A run writes only the files whose content changed and
// deletes only the files it no longer produces. OneDrive asks Yan about a big
// deletion, so do not go back to wiping the folder.
//
//   node server/brain-home-mirror.js            regenerate
//   node server/brain-home-mirror.js --dry-run  print the stubs and what would change

import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HOME_ROOT, BRAIN_ROOT, serializeFrontmatter } from "./brain-lib.js";
import { PROJECT_ROOTS, listTopLevelProjects } from "./onedrive-projects.js";
import { withCloudRetry, isTransientCloudError, cloudFailureCount } from "./cloud-storage-io.js";
import { HOME_META_DIR, gradeDirFromMeta, objectDirId } from "./home-onedrive.js";

const MIRROR_ROOT = path.join(BRAIN_ROOT, "home");
// Env override for tests, like HOME_ROOT and BRAIN_ROOT.
const PROJECT_DIRS = process.env.MIRROR_PROJECT_ROOTS?.split(path.delimiter) || PROJECT_ROOTS;

// OneDrive warns at about 200 deletions in a short time. Past this many, the
// rest go on the next runs.
export const MAX_DELETES = 100;

// Folders under Projects that are not projects. A home folder missing here is
// mirrored as a project, and every todo and date in it is copied. The folders
// on disk are still named education, so keep both names.
export const SKIP_MIRROR = new Set([
  "education",
  "home",
  "fitness",
  "tests",
  "backend",
  "_example-dummy",
]);

const warnings = [];

// Set when part of the source could not be read. Its stubs are missing from
// this run, so the run deletes nothing.
let incomplete = false;

// Like fs.existsSync, but a failed look is not taken for a missing file.
function exists(target) {
  try {
    fs.statSync(target);
    return true;
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") incomplete = true;
    return false;
  }
}

function dirHasEntries(dirPath) {
  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

// Empty leftover directories exist (e.g. a todo moved under a project). Skip
// those quietly. Warn only when the folder still has files but no properties json.
// A bad todo or date json costs one stub. A bad class.json or meta.json costs
// every stub under it, so that counts as an incomplete source.
async function readJson(filePath) {
  const hasChildren = !/^\.?(todo|date)\.json$/.test(path.basename(filePath));
  if (!exists(filePath)) {
    if (dirHasEntries(path.dirname(filePath))) {
      warnings.push(`missing ${path.relative(HOME_ROOT, filePath)}, skipped`);
      if (hasChildren) incomplete = true;
    }
    return null;
  }
  try {
    const text = await withCloudRetry(filePath, () => readFile(filePath, "utf8"));
    if (!String(text).trim()) {
      warnings.push(`empty ${path.relative(HOME_ROOT, filePath)}, skipped`);
      if (hasChildren) incomplete = true;
      return null;
    }
    return JSON.parse(text);
  } catch (err) {
    if (isTransientCloudError(err)) {
      warnings.push(`unreadable ${path.relative(HOME_ROOT, filePath)}, skipped`);
      incomplete = true;
      return null;
    }
    if (err instanceof SyntaxError) {
      warnings.push(`invalid json ${path.relative(HOME_ROOT, filePath)}, skipped`);
      if (hasChildren) incomplete = true;
      return null;
    }
    throw err;
  }
}

function listDirs(dir) {
  if (!exists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_example") && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
}

function listObjectDirs(dir) {
  if (!exists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && objectDirId(e.name) && !e.name.startsWith("_example"))
    .map((e) => e.name)
    .sort();
}

function stub({ outPath, name, kind, source, fields = {}, edges = [], description }) {
  const frontmatter = serializeFrontmatter({
    name,
    kind,
    ...fields,
    edges,
    source,
  });
  const body = [
    `# ${name}`,
    "",
    "GENERATED mirror of an home object (see brain/schema.md). Do not edit;",
    `source of truth is \`${source}\`.`,
  ];
  if (description) body.push("", description);
  return { outPath, text: frontmatter + "\n" + body.join("\n") + "\n" };
}

function objectJsonPath(dirPath, fileName) {
  const plain = String(fileName || "").replace(/^\.+/, "");
  const dotted = path.join(dirPath, `.${plain}`);
  if (exists(dotted)) return dotted;
  const visible = path.join(dirPath, plain);
  if (exists(visible)) return visible;
  return null;
}

async function readObjectJson(dirPath, fileName) {
  const filePath = objectJsonPath(dirPath, fileName);
  if (!filePath) return null;
  return readJson(filePath);
}

async function collectTodo({ slug, parentEdge, dirPath, sourceRel }) {
  const todo = await readObjectJson(dirPath, "todo.json");
  if (!todo) return null;
  return stub({
    outPath: path.join(MIRROR_ROOT, "todos", `${slug}.md`),
    name: todo.name,
    kind: "home-todo",
    source: sourceRel,
    fields: {
      tag: todo.tag ?? null,
      due_date: todo.dueDate ?? null,
      due_time: todo.dueTime ?? null,
      done: todo.done ?? false,
    },
    edges: parentEdge ? [parentEdge] : [],
    description: todo.description,
  });
}

async function collectDate({ slug, parentEdge, dirPath, sourceRel }) {
  const date = await readObjectJson(dirPath, "date.json");
  if (!date) return null;
  return stub({
    outPath: path.join(MIRROR_ROOT, "dates", `${slug}.md`),
    name: date.name,
    kind: "home-date",
    source: sourceRel,
    fields: {
      date: date.date ?? null,
      time: date.time ?? null,
    },
    edges: parentEdge ? [parentEdge] : [],
    description: date.description,
  });
}

// Todos/dates nested under a class or project get a `<parent>--<slug>` mirror
// slug so top-level and nested names cannot collide.
async function collectChildren(stubs, parentDir, parentId, parentSlug, classFolder) {
  const todoParents = [];
  if (classFolder && classFolder !== parentDir) todoParents.push(classFolder);
  todoParents.push(path.join(parentDir, "todos"));
  const dateParents = [];
  if (classFolder && classFolder !== parentDir) dateParents.push(classFolder);
  dateParents.push(path.join(parentDir, "dates"));
  const seenTodos = new Set();
  const seenDates = new Set();
  for (const dir of todoParents) {
    for (const child of listObjectDirs(dir)) {
      const id = objectDirId(child);
      if (!id || seenTodos.has(id)) continue;
      const todoPath = objectJsonPath(path.join(dir, child), "todo.json");
      if (!todoPath) continue;
      seenTodos.add(id);
      stubs.push(
        await collectTodo({
          slug: `${parentSlug}--${id}`,
          parentEdge: { type: "part_of", to: parentId },
          dirPath: path.join(dir, child),
          sourceRel: path.relative(HOME_ROOT, todoPath),
        }),
      );
    }
  }
  for (const dir of dateParents) {
    for (const child of listObjectDirs(dir)) {
      const id = objectDirId(child);
      if (!id || seenDates.has(id)) continue;
      const datePath = objectJsonPath(path.join(dir, child), "date.json");
      if (!datePath) continue;
      seenDates.add(id);
      stubs.push(
        await collectDate({
          slug: `${parentSlug}--${id}`,
          parentEdge: { type: "part_of", to: parentId },
          dirPath: path.join(dir, child),
          sourceRel: path.relative(HOME_ROOT, datePath),
        }),
      );
    }
  }
}

async function collect() {
  const stubs = [];
  /** @type {Map<string, { slug: string, dirPath: string, source: string, cls: object }>} */
  const classes = new Map();

  for (const slug of listDirs(path.join(HOME_ROOT, "classes"))) {
    const dirPath = path.join(HOME_ROOT, "classes", slug);
    const cls = await readJson(path.join(dirPath, "class.json"));
    if (!cls) continue;
    classes.set(slug, {
      slug,
      dirPath,
      classFolder: dirPath,
      source: `classes/${slug}/class.json`,
      cls,
    });
  }

  const meta = (await readJson(path.join(HOME_ROOT, "meta.json"))) || {};
  const gradeDir = gradeDirFromMeta(meta);
  // These folders are never empty when OneDrive is working.
  for (const root of [HOME_ROOT, ...(gradeDir ? [gradeDir] : []), ...PROJECT_DIRS]) {
    if (dirHasEntries(root)) continue;
    warnings.push(`nothing to read in ${root}`);
    incomplete = true;
  }
  if (gradeDir && exists(gradeDir)) {
    let names = [];
    try {
      names = fs.readdirSync(gradeDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name || name === ".Trash") continue;
      const metaDir = path.join(gradeDir, name, HOME_META_DIR);
      const objectDirs = [metaDir];
      if (exists(metaDir)) {
        for (const child of listDirs(metaDir)) {
          if (child === "todos" || child === "dates") continue;
          objectDirs.push(path.join(metaDir, child));
        }
      }
      for (const dirPath of objectDirs) {
        const cls = await readJson(path.join(dirPath, "class.json"));
        if (!cls) continue;
        const slug = String(cls.id || "").trim();
        if (!slug) continue;
        const rel = path.relative(path.join(gradeDir, name), dirPath);
        classes.set(slug, {
          slug,
          dirPath,
          classFolder: path.join(gradeDir, name),
          source: `onedrive:${name}/${rel}/class.json`,
          cls,
        });
      }
    }
  }

  for (const { slug, dirPath, classFolder, source, cls } of classes.values()) {
    const periodField =
      cls.period && typeof cls.period === "object"
        ? cls.period
        : cls.period ?? null;
    stubs.push(
      stub({
        outPath: path.join(MIRROR_ROOT, "classes", `${slug}.md`),
        name: cls.name,
        kind: "home-class",
        source,
        fields: { period: periodField, trimester: cls.trimester ?? null },
      }),
    );
    await collectChildren(stubs, dirPath, `home/classes/${slug}`, slug, classFolder);
  }

  for (const row of await listTopLevelProjects({ includeBackend: true, roots: PROJECT_DIRS })) {
    if (SKIP_MIRROR.has(row.id) || row.props?.fixture === true) continue;
    stubs.push(
      stub({
        outPath: path.join(MIRROR_ROOT, "projects", `${row.id}.md`),
        name: row.props.name,
        kind: "home-project",
        source: `${row.dir}/project.json`,
        fields: { order: row.props.order ?? null, tier: row.tier },
      }),
    );
    await collectChildren(stubs, row.dir, `home/projects/${row.id}`, row.id);
  }

  for (const slug of listDirs(path.join(HOME_ROOT, "todos"))) {
    stubs.push(
      await collectTodo({
        slug,
        parentEdge: null,
        dirPath: path.join(HOME_ROOT, "todos", slug),
        sourceRel: `todos/${slug}/todo.json`,
      }),
    );
  }

  for (const slug of listDirs(path.join(HOME_ROOT, "dates"))) {
    stubs.push(
      await collectDate({
        slug,
        parentEdge: null,
        dirPath: path.join(HOME_ROOT, "dates", slug),
        sourceRel: `dates/${slug}/date.json`,
      }),
    );
  }

  // listTopLevelProjects drops a project when OneDrive fails the read. This count shows it.
  if (cloudFailureCount() > 0) incomplete = true;
  return stubs.filter(Boolean);
}

// Two names that differ only in case or Unicode form are one file on this disk.
const diskName = (name) => name.normalize("NFC");
const diskKey = (filePath) => diskName(filePath).toLowerCase();

/**
 * Make the mirror folder hold exactly these stubs, and leave a file that is
 * already right untouched. Writes come before deletes, so a run that fails
 * partway has lost nothing.
 * @param {{ outPath: string, text: string }[]} stubs
 * @param {{ root?: string, keepOld?: boolean, dryRun?: boolean }} [opts]
 */
export async function syncMirror(stubs, { root = MIRROR_ROOT, keepOld = false, dryRun = false } = {}) {
  const wanted = new Map();
  for (const s of stubs) {
    const key = diskKey(s.outPath);
    wanted.set(key, { outPath: wanted.get(key)?.outPath ?? s.outPath, text: s.text });
  }

  const onDisk = new Map();
  const dirs = [];
  // A link, or a folder where a file belongs, is not ours. Take it out of the
  // way so that no write goes through it.
  const clear = (target) => {
    if (!dryRun) fs.rmSync(target, { recursive: true, force: true });
  };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile()) onDisk.set(diskKey(full), full);
      else if (entry.isDirectory() && !wanted.has(diskKey(full))) walk(full);
      else clear(full);
    }
    dirs.push(dir);
  };
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootStat?.isDirectory()) walk(root);
  else if (rootStat) clear(root);

  let written = 0;
  for (const [key, { outPath, text }] of wanted) {
    const old = onDisk.get(key);
    const same = old && (await withCloudRetry(old, () => readFile(old, "utf8"))) === text;
    if (!same) written += 1;
    if (dryRun) continue;
    if (old && diskName(path.basename(old)) !== diskName(path.basename(outPath))) fs.renameSync(old, outPath);
    if (same) continue;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text);
  }

  const stale = [...onDisk].filter(([key]) => !wanted.has(key)).map(([, full]) => full);
  const doomed = keepOld || !wanted.size ? [] : stale.slice(0, MAX_DELETES);
  const result = { written, deleted: doomed.length, kept: stale.length - doomed.length };
  if (dryRun) return result;
  for (const full of doomed) fs.rmSync(full, { force: true });
  // Children come before their parents in this list.
  for (const dir of dirs) {
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
  return result;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const stubs = await collect();
  for (const w of warnings) console.warn(`warning: ${w}`);

  const counts = {};
  for (const s of stubs) {
    const type = path.relative(MIRROR_ROOT, s.outPath).split(path.sep)[0];
    counts[type] = (counts[type] || 0) + 1;
  }

  if (dryRun) for (const s of stubs) console.log(path.relative(BRAIN_ROOT, s.outPath));

  const { written, deleted, kept } = await syncMirror(stubs, { keepOld: incomplete, dryRun });
  if (kept) {
    const why = incomplete || !stubs.length ? "part of the source could not be read" : `the limit is ${MAX_DELETES} a run`;
    console.warn(`warning: left ${kept} old files in place, ${why}`);
  }
  console.log(
    `${dryRun ? "dry run, " : ""}${stubs.length} home mirror stubs, ${written} written, ${deleted} deleted:`,
    counts,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
