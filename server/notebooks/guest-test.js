/**
 * TODO(remove-after-notebooks)
 * Temporary simulator access while Google sign-in is down.
 * Off unless WRITE_GUEST_TEST=1. The guest store is a different folder
 * from Yan's notebooks and from AP Study. Delete this file and the call
 * sites marked with the same TODO when sign-in works again.
 */

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { NotebookStore } from "./store.js";
import { ulid } from "./paths.js";
import {
  AP_STUDY_DIR,
  NOTEBOOKS_DIR,
  STUDY_DIR,
  YAN_BACKEND_DIR,
  YAN_HOME_DIR,
} from "../onedrive-projects.js";

const REAL_NOTEBOOKS = join(YAN_BACKEND_DIR, "Notebooks");

export function writeGuestTestEnabled() {
  // TODO(remove-after-notebooks)
  return process.env.WRITE_GUEST_TEST === "1";
}

function sameOrInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Guest root. Default is the sibling folder Notebooks-test next to
 * NOTEBOOKS_DIR. WRITE_GUEST_TEST_DIR overrides it. Never the real
 * Notebooks directory and never AP Study.
 * TODO(remove-after-notebooks)
 */
export function resolveGuestNotebookRoot(opts = {}) {
  const notebooksDir = resolve(opts.notebooksDir || NOTEBOOKS_DIR);
  const realNotebooks = resolve(opts.realNotebooks || REAL_NOTEBOOKS);
  const apStudy = resolve(opts.apStudyDir || AP_STUDY_DIR);
  const study = resolve(opts.studyDir || STUDY_DIR);
  const backend = resolve(opts.backendDir || YAN_BACKEND_DIR);
  const home = resolve(opts.homeDir || YAN_HOME_DIR);
  const requested = opts.requested !== undefined ? opts.requested : process.env.WRITE_GUEST_TEST_DIR;
  const fallback = join(backend, "Notebooks-test");
  const beside = join(resolve(notebooksDir, ".."), "Notebooks-test");
  const root = resolve(requested || (notebooksDir === realNotebooks ? fallback : beside));
  const bannedTrees = [notebooksDir, realNotebooks, apStudy, study];
  for (const dir of bannedTrees) {
    if (sameOrInside(dir, root)) {
      const err = new Error(`Guest notebooks cannot use ${root}`);
      err.status = 500;
      err.code = "guest_root";
      throw err;
    }
  }
  if (root === backend || root === home) {
    const err = new Error(`Guest notebooks cannot use ${root}`);
    err.status = 500;
    err.code = "guest_root";
    throw err;
  }
  if (sameOrInside(backend, root) && root !== fallback) {
    const err = new Error(`Guest notebooks cannot use ${root}`);
    err.status = 500;
    err.code = "guest_root";
    throw err;
  }
  return root;
}

let guestStore = null;
let seeding = null;

export function resetGuestTestState() {
  // TODO(remove-after-notebooks)
  guestStore = null;
  seeding = null;
}

export function guestNotebookStore() {
  // TODO(remove-after-notebooks)
  if (!guestStore) guestStore = new NotebookStore({ root: resolveGuestNotebookRoot() });
  return guestStore;
}

async function doSeed(store) {
  const tree = await store.listTree();
  if (tree.length) return tree;
  const physics = await store.createNotebook({ title: "Physics", color: "#3D5A80" });
  const mechanics = await store.createSection({
    notebookId: physics.id,
    title: "Mechanics",
    color: "#98C1D9",
  });
  const torque = await store.createPage({
    sectionId: mechanics.id,
    title: "Torque problems",
    background: "#FDFCF8",
  });
  await store.applyOps(torque.id, {
    by: "ipad",
    call: `ipad:${ulid()}`,
    ops: [
      {
        op: "put",
        object: {
          id: ulid(),
          type: "stroke",
          ink: "pen",
          color: "#1C1C1C",
          width: 2.5,
          seed: 184920331,
          pts: [
            [48, 64, 0.4],
            [96, 88, 0.55],
            [140, 60, 0.3],
          ],
        },
      },
      {
        op: "put",
        object: {
          id: ulid(),
          type: "text",
          x: 48,
          y: 140,
          w: 320,
          h: 36,
          text: "Test page. Draw on this.",
          font: "SF Pro",
          size: 18,
          color: "#1C1C1C",
          align: "left",
        },
      },
    ],
  });
  const scratch = await store.createNotebook({ title: "Scratch", color: "#EE6C4D" });
  const notes = await store.createSection({
    notebookId: scratch.id,
    title: "Notes",
    color: "#E0FBFC",
  });
  await store.createPage({ sectionId: notes.id, title: "Blank" });
  return store.listTree();
}

/** Create Physics and Scratch the first time a guest store is empty. */
export function seedGuestNotebooks(store = guestNotebookStore()) {
  // TODO(remove-after-notebooks)
  if (!seeding || seeding.store !== store) {
    const promise = doSeed(store).catch((err) => {
      if (seeding?.promise === promise) seeding = null;
      throw err;
    });
    seeding = { store, promise };
  }
  return seeding.promise;
}
