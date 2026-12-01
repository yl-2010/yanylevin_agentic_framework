/**
 * Attach or detach a Write page on a home object's sites list.
 * The API is the writer. Agent tools call POST /api/home/write/links.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withCloudRetry } from "../cloud-storage-io.js";
import { gitAddCommitPush } from "../git-publish.js";
import { isFixture, readHomeObjectFile } from "../home-data.js";
import { resolveBookkeepingFile } from "../home-onedrive.js";
import { readOnedriveSnapshot, writeOnedriveSnapshot } from "../home-onedrive-snapshot.js";
import { isSafeId } from "./paths.js";
import { applyWriteSite, writeSite } from "./page-links.js";

const KINDS = new Set(["todo", "date", "project", "class"]);
const FILE_NAME = {
  todo: "todo.json",
  date: "date.json",
  project: "project.json",
  class: "class.json",
};

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function safeObjectId(id) {
  const s = String(id || "").trim();
  if (!s || s.includes("..") || s.includes("/") || s.includes("\\") || s.includes("\0")) return null;
  if (s.startsWith(".")) return null;
  return s;
}

/**
 * Fixture tree used by tests. Live calls use readHomeObjectFile.
 * @param {string} root
 * @param {{ kind: string, id: string, classId?: string|null, projectId?: string|null }} target
 */
async function readFixtureObject(root, target) {
  const { kind, id } = target;
  const classId = target.classId || null;
  const projectId = target.projectId || null;
  /** @type {string[]} */
  const dirs = [];
  if (kind === "class") dirs.push(join(root, "classes", id));
  else if (kind === "project") dirs.push(join(root, "projects", id));
  else if (kind === "todo") {
    if (projectId) dirs.push(join(root, "projects", projectId, "todos", id));
    else if (classId) {
      dirs.push(join(root, "classes", classId, "todos", id));
      dirs.push(join(root, "classes", classId, id));
    } else dirs.push(join(root, "todos", id));
  } else if (kind === "date") {
    if (projectId) dirs.push(join(root, "projects", projectId, "dates", id));
    else if (classId) dirs.push(join(root, "classes", classId, "dates", id));
    else dirs.push(join(root, "dates", id));
  }
  for (const dir of dirs) {
    const path = await resolveBookkeepingFile(dir, FILE_NAME[kind]);
    if (!path) continue;
    let props;
    try {
      props = JSON.parse(await readFile(path, "utf8"));
    } catch {
      continue;
    }
    if (!props || typeof props !== "object" || Array.isArray(props)) continue;
    return { path, props, classId, projectId };
  }
  throw httpError(404, "not found");
}

function retile(files, pageId, tile, detach) {
  const list = (Array.isArray(files) ? files : []).filter(
    (file) => !(file && file.write === "page" && String(file.pageId || "") === pageId)
  );
  if (!detach && tile) list.unshift(tile);
  return list;
}

function tileFromSite(site) {
  if (!site) return null;
  return {
    name: site.name,
    kind: "url",
    source: "site",
    url: site.url,
    webUrl: site.url,
    webViewUrl: site.url,
    write: "page",
    pageId: site.pageId,
    ...(site.notebookId ? { notebookId: site.notebookId } : {}),
    ...(site.sectionId ? { sectionId: site.sectionId } : {}),
  };
}

/**
 * Keep the dashboard copy in step with the json we just wrote.
 * The home page reads class rows from this snapshot, files included.
 * @param {string} email
 */
async function patchSnapshotLink(email, { kind, id, classId, props, tile, pageId, detach }) {
  const snap = await readOnedriveSnapshot(email);
  if (!snap?.rows) return;
  let hit = false;
  for (const row of snap.rows) {
    if (!row || typeof row !== "object") continue;
    if (kind === "class" && String(row.id) === id) {
      row.props = props;
      row.files = retile(row.files, pageId, tile, detach);
      hit = true;
      continue;
    }
    if (classId && String(row.id) !== String(classId)) continue;
    const list = kind === "todo" ? row.todos : kind === "date" ? row.dates : null;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || String(item.id) !== id) continue;
      item._raw = props;
      item.files = retile(item.files, pageId, tile, detach);
      if (Array.isArray(props.sites)) item.sites = props.sites;
      else delete item.sites;
      hit = true;
    }
  }
  if (!hit) return;
  snap.at = Date.now();
  await writeOnedriveSnapshot(email, snap);
}

/**
 * @param {{
 *   email: string,
 *   store: { pageLinkMeta: (id: string) => Promise<object|null> },
 *   body: object,
 *   homeRoot?: string|null,
 *   notify?: (email: string, event: string, data: object) => void,
 * }} opts
 */
export async function linkWritePage({ email, store, body, homeRoot = null, notify = null }) {
  if (!email) throw httpError(403, "Write page links stay on Yan's home.");
  const kind = String(body?.kind || body?.object || "").trim().toLowerCase();
  if (!KINDS.has(kind)) throw httpError(400, "kind must be todo, date, project, or class");
  const id = safeObjectId(body?.id);
  const pageId = String(body?.pageId || "").trim();
  if (!id || !isSafeId(pageId)) throw httpError(400, "pageId and id are required");
  const detach = body?.detach === true;
  const classId = body?.classId ? safeObjectId(body.classId) : null;
  const projectId = body?.projectId ? safeObjectId(body.projectId) : null;
  if (body?.classId && !classId) throw httpError(400, "bad classId");
  if (body?.projectId && !projectId) throw httpError(400, "bad projectId");

  const meta = await store.pageLinkMeta(pageId);
  if (!meta && !detach) throw httpError(404, "page not found");
  const site = meta ? writeSite(meta) : null;
  if (!detach && !site) throw httpError(400, "bad pageId");

  const found = homeRoot
    ? await readFixtureObject(homeRoot, { kind, id, classId, projectId })
    : await readHomeObjectFile(email, { scope: kind, id, classId, projectId });
  if (isFixture({ id, ...found.props })) throw httpError(403, "fixture objects are read-only");

  const applied = applyWriteSite(found.props, { pageId, site, detach });
  if (applied.changed) {
    await withCloudRetry(found.path, () =>
      writeFile(found.path, `${JSON.stringify(found.props, null, 2)}\n`, "utf8")
    );
    if (!homeRoot) {
      await patchSnapshotLink(email, {
        kind,
        id,
        classId: found.classId || classId,
        props: found.props,
        tile: tileFromSite(applied.site),
        pageId,
        detach,
      }).catch((err) => console.error("[write-link] snapshot", err));
      gitAddCommitPush({
        paths: [found.path],
        message: `home: ${detach ? "unlink" : "link"} write page ${pageId} on ${kind} ${id}`,
      }).catch((err) => console.error("[write-link] git", err));
      try {
        notify?.(email, "change", { type: "change", writePage: pageId });
      } catch (err) {
        console.error("[write-link] notify", err);
      }
    }
  }
  return {
    ok: true,
    attached: !detach,
    detached: detach,
    changed: applied.changed,
    kind,
    id,
    classId: found.classId || classId || null,
    projectId: found.projectId || projectId || null,
    site: detach ? null : applied.site,
  };
}
