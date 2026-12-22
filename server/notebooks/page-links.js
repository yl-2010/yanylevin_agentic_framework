/**
 * Write page shortcuts on home objects.
 * Same `sites` list as a OneNote page. The chip title is refreshed from page.json.
 *
 * Stored site:
 *   { name, url, write: "page", pageId, notebookId?, sectionId? }
 * url is https://yanylevin.com/write/?page=<pageId>
 */

export const WRITE_PAGE_ORIGIN = "https://yanylevin.com/write/";

/**
 * @param {unknown} pageId
 * @returns {string}
 */
export function writePageHref(pageId) {
  const id = String(pageId || "").trim();
  if (!id || /[\u0000-\u001f]/.test(id)) return "";
  const url = new URL(WRITE_PAGE_ORIGIN);
  url.searchParams.set("page", id);
  return url.toString();
}

/**
 * @param {unknown} site
 * @returns {boolean}
 */
export function isWritePageSite(site) {
  return Boolean(site && typeof site === "object" && String(site.write || "") === "page" && String(site.pageId || "").trim());
}

/**
 * @param {{ pageId?: string, id?: string, title?: string, notebookId?: string|null, sectionId?: string|null }} meta
 */
export function writeSite(meta) {
  const pageId = String(meta?.pageId || meta?.id || "").trim();
  const href = writePageHref(pageId);
  if (!pageId || !href) return null;
  const name = String(meta?.title || "").trim() || "Untitled";
  /** @type {{ name: string, url: string, write: "page", pageId: string, notebookId?: string, sectionId?: string }} */
  const site = { name, url: href, write: "page", pageId };
  const notebookId = String(meta?.notebookId || "").trim();
  const sectionId = String(meta?.sectionId || "").trim();
  if (notebookId) site.notebookId = notebookId;
  if (sectionId) site.sectionId = sectionId;
  return site;
}

/**
 * Add or remove one Write page on `props.sites`. Other sites stay.
 * @param {object} props
 * @param {{ pageId: string, site?: object|null, detach?: boolean }} change
 * @returns {{ changed: boolean, site: object|null }}
 */
export function applyWriteSite(props, { pageId, site = null, detach = false } = {}) {
  const id = String(pageId || "").trim();
  const prev = Array.isArray(props?.sites) ? props.sites.filter((row) => row && typeof row === "object") : [];
  const before = JSON.stringify(prev);
  const kept = prev.filter((row) => !(isWritePageSite(row) && String(row.pageId) === id));
  /** @type {object|null} */
  let stored = null;
  /** @type {object[]} */
  let next = kept;
  if (!detach) {
    stored = site;
    if (stored) next = [...kept, stored];
  }
  if (next.length) props.sites = next;
  else delete props.sites;
  const after = JSON.stringify(Array.isArray(props.sites) ? props.sites : []);
  return { changed: before !== after, site: stored };
}

/**
 * File tile fields for a Write page site. Callers still set name, kind, and urls.
 * @param {object} obj
 * @param {object} tile
 */
export function attachWriteTileFields(obj, tile) {
  if (!obj || !tile || String(obj.write || "") !== "page") return tile;
  const pageId = String(obj.pageId || "").trim();
  const href = writePageHref(pageId);
  if (!pageId || !href) return tile;
  tile.url = href;
  tile.webUrl = href;
  tile.webViewUrl = href;
  tile.write = "page";
  tile.pageId = pageId;
  const notebookId = String(obj.notebookId || "").trim();
  const sectionId = String(obj.sectionId || "").trim();
  if (notebookId) tile.notebookId = notebookId;
  if (sectionId) tile.sectionId = sectionId;
  const title = String(obj.name || obj.title || "").trim();
  if (title) tile.name = title;
  return tile;
}

const FILE_LIST_KEYS = ["todos", "dates", "classes", "projects", "classOnlyTodos"];

function collectFiles(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node.files)) {
    for (const file of node.files) {
      if (!file || typeof file !== "object") continue;
      out.push(file);
      collectFiles(file, out);
    }
  }
  for (const key of FILE_LIST_KEYS) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const child of list) collectFiles(child, out);
  }
}

/**
 * Replace chip names with the current page.json title.
 * `lookup(pageId)` returns `{ title, notebookId, sectionId }` or null.
 * @param {object} tree
 * @param {(pageId: string) => Promise<{ title?: string, notebookId?: string|null, sectionId?: string|null }|null>} lookup
 */
export async function refreshWriteLinkNames(tree, lookup) {
  if (!tree || typeof lookup !== "function") return tree;
  /** @type {object[]} */
  const files = [];
  collectFiles(tree, files);
  const ids = [
    ...new Set(
      files
        .filter((file) => file.write === "page" && String(file.pageId || "").trim())
        .map((file) => String(file.pageId))
    ),
  ];
  if (!ids.length) return tree;
  /** @type {Map<string, { title: string, notebookId?: string|null, sectionId?: string|null }>} */
  const metas = new Map();
  for (const id of ids) {
    try {
      const meta = await lookup(id);
      const title = String(meta?.title || "").trim();
      if (title) metas.set(id, { ...meta, title });
    } catch {
      /* keep the stored name */
    }
  }
  for (const file of files) {
    if (file.write !== "page") continue;
    const meta = metas.get(String(file.pageId || ""));
    if (!meta) continue;
    file.name = meta.title;
    if (meta.notebookId) file.notebookId = meta.notebookId;
    if (meta.sectionId) file.sectionId = meta.sectionId;
    const href = writePageHref(file.pageId);
    if (!href) continue;
    file.url = href;
    file.webUrl = href;
    file.webViewUrl = href;
  }
  return tree;
}
