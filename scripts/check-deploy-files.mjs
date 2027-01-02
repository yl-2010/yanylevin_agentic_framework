#!/usr/bin/env node
/**
 * Stops `npm run deploy:web` when a private file would go up with it, when a
 * public page that git ignores would be left out and so go offline, or when the
 * checkout lacks a commit on main that changes the site. A deploy replaces the
 * whole site, so an old checkout would undo that commit.
 *
 * Vercel serves every uploaded file outside api/ to anyone, at its own path. So
 * this asks the Vercel CLI for the exact upload list (`vercel deploy --dry`, which
 * uploads nothing) and looks at what the files are, not only which folder they sit
 * in, so a renamed folder does not slip past .vercelignore. It fails closed: no
 * list, no deploy.
 *
 *   node scripts/check-deploy-files.mjs
 */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Root folders that hold Mac code, user data, or agent files. None is a page. */
const PRIVATE_ROOTS = new Set([
  "data", "deploy", "docs", "ios", "macos", "oss", "scripts", "server", "tmp",
]);

/** Under these, only the app's own files are public. Any other subfolder is a person's data. */
const APP_ROOTS = new Set(["education", "fitness", "home"]);
const APP_PUBLIC_DIRS = new Set(["file-icons"]);

/** Folder names that say the contents are not for the public. */
const PRIVATE_DIR = /^_?(private|secrets?|credentials|login-only)$/;

/** Folder names used inside a person's folder and in the brain. */
const PERSON_DIR = /^(journal|life-state|location-history|quiz-attempts|todos)$/;

/** File names the Home, brain, and chat stores write. They mean user data in any folder. */
const PERSON_FILE =
  /^(todo|date|project|schedule|brain|brain-text|brain-meta|rank)\.json$|^(identity|patterns|takeaways|history-patterns|(chat|login)-log)\.md$|^\d{4}-\d\d-\d\d\.(md|json)$/;

/** Logs, databases, and keys. No page loads one. */
const PRIVATE_TYPE = /\.(log|jsonl|ndjson|sqlite3?|db|env|pem|key|p8|p12|eml|mbox)$|^passwords\.csv$/;

const gatedDirs = typeof GATED === "undefined" ? [] : GATED;
const publicIgnored = typeof PUBLIC_IGNORED === "undefined" ? [] : PUBLIC_IGNORED;
const publicKeys = typeof PUBLIC_KEYS === "undefined" ? [] : PUBLIC_KEYS;

/** Why this path must not be uploaded, or "" when it is fine. */
export function privateReason(path) {
  const parts = path.toLowerCase().split("/");
  const name = parts.at(-1);
  const dirs = parts.slice(0, -1);
  if (parts.some((part) => part.includes("@"))) return "a folder named after a person's email";
  if (path !== ".vercelignore" && parts.some((part) => part.startsWith(".") && part !== ".well-known")) {
    return "a hidden file or folder";
  }
  if (PRIVATE_TYPE.test(name) && !publicKeys.includes(path)) return "a log, a database, or a key";
  // Vercel never serves a file under api/ as is. Only the code there runs.
  if (parts[0] === "api") return "";
  if (dirs.length && PRIVATE_ROOTS.has(parts[0])) return `${parts[0]}/ is not part of the site`;
  if (dirs.length > 1 && APP_ROOTS.has(parts[0]) && !APP_PUBLIC_DIRS.has(parts[1])) {
    return `a person's data under ${parts[0]}/`;
  }
  if (dirs.some((dir) => PRIVATE_DIR.test(dir))) {
    return "a private folder outside api/. A redirect does not hide it. Move it under api/_private/";
  }
  if (dirs.some((dir) => PERSON_DIR.test(dir)) || PERSON_FILE.test(name)) {
    return "a file from someone's Home, brain, or chat data";
  }
  return "";
}

/**
 * @param {{path: string, sha?: string}[]} files the upload list
 * @param {{ignored?: string[], gated?: string[], allowed?: string[]}} options
 *   ignored: uploaded paths that .gitignore covers
 * @returns {{path: string, reason: string}[]}
 */
export function findPrivate(files, { ignored = [], gated = gatedDirs, allowed = publicIgnored } = {}) {
  const isGated = (path) => gated.some((dir) => path.startsWith(dir));
  const gatedShas = new Set(files.filter((f) => f.sha && isGated(f.path)).map((f) => f.sha));
  const gitIgnored = new Set(ignored);
  const problems = [];
  for (const { path, sha } of files) {
    let reason = privateReason(path);
    if (!reason && gitIgnored.has(path) && !allowed.some((dir) => path.startsWith(dir))) {
      reason = "git ignores it, and .vercelignore does not";
    }
    if (!reason && sha && !path.startsWith("api/") && gatedShas.has(sha)) {
      reason = "a copy of a login-only file";
    }
    if (reason) problems.push({ path, reason });
  }
  for (const dir of gated) {
    if (!files.some((f) => f.path.startsWith(dir))) {
      problems.push({
        path: dir,
        reason: "login-only files are missing here. If the folder moved, keep it under api/ and update GATED in this script",
      });
    }
  }
  return problems;
}

/** The pages of `required` that are not in the upload. A deploy replaces the whole site, so it would remove them. */
export function findMissing(files, required = publicIgnored) {
  return required.filter((dir) => !files.some((f) => f.path.startsWith(dir) && /(^|\/)index\.html$/.test(f.path)));
}

/** The checkout all worktrees share. It has the files git ignores. */
function mainCheckout(root) {
  try {
    const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    return dirname(execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim());
  } catch {
    return "";
  }
}

/**
 * Files the site uploads that changed on origin/main after this checkout left it.
 * Commits that touch only files .vercelignore covers, such as the data sync, do
 * not count. Commits not pushed yet are fine. Throws when it cannot fetch.
 * @param {string} root
 * @returns {string[]}
 */
export function changedOnMain(root) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
  const paths = (out) => out.split("\0").filter(Boolean);
  git("fetch", "--quiet", "origin", "main");
  // No renames, so a page that moved out of the site still shows under its old path.
  const changed = paths(git("diff", "--name-only", "--no-renames", "-z", "HEAD...origin/main"));
  if (!changed.length) return [];
  const ignored = new Set(
    paths(git("ls-files", "-z", "--cached", "--ignored", "--exclude-from=.vercelignore", "--with-tree=origin/main"))
  );
  return changed.filter((path) => !ignored.has(path));
}

/** The files `vercel deploy` would send from root, without sending them. */
function uploadList(root) {
  const out = execFileSync("npx", ["vercel", "deploy", "--prod", "--dry"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  const { files } = JSON.parse(out);
  if (!Array.isArray(files) || !files.length) throw new Error("the Vercel CLI listed no files");
  // The list also names ignored folders as empty entries. Keep the files.
  return files.filter((f) => (f.mode & 0o170000) !== 0o040000);
}

/** Which of these paths .gitignore covers. A tracked file never counts. */
function gitIgnoredPaths(root, paths) {
  try {
    return execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: root,
      encoding: "utf8",
      input: paths.join("\0"),
      maxBuffer: 64 * 1024 * 1024,
    }).split("\0").filter(Boolean);
  } catch (err) {
    if (err.status === 1) return []; // git's way to say none matched
    throw err;
  }
}

function main() {
  let behind;
  try {
    behind = changedOnMain(ROOT);
  } catch (err) {
    console.error(`Deploy stopped. Could not compare this checkout with main: ${err.stderr || err.message}`);
    console.error("Check the network and `git fetch origin main`, then deploy again.");
    process.exit(1);
  }
  if (behind.length) {
    console.error(`Deploy stopped. This checkout is behind main. A deploy would undo changes to ${behind.length} site file(s):\n`);
    for (const path of behind.slice(0, 10)) console.error(`  ${path}`);
    if (behind.length > 10) console.error(`  and ${behind.length - 10} more`);
    console.error(`\nCommit your files, get main, then deploy again:\n\n  git -C "${ROOT}" pull --no-rebase --no-edit origin main`);
    process.exit(1);
  }
  let files;
  let problems;
  try {
    files = uploadList(ROOT);
    problems = findPrivate(files, { ignored: gitIgnoredPaths(ROOT, files.map((f) => f.path)) });
  } catch (err) {
    console.error(`Deploy stopped. Could not check the upload list: ${err.stderr || err.message}`);
    process.exit(1);
  }
  const missing = findMissing(files);
  if (missing.length) {
    const main = mainCheckout(ROOT);
    console.error(`Deploy stopped. ${missing.length} live page(s) are not in this upload, so the deploy would take them offline:\n`);
    for (const dir of missing) console.error(`  ${dir}`);
    console.error("\nGit ignores them, so a new checkout or worktree does not have them.");
    if (main && main !== realpathSync(ROOT)) {
      console.error("Copy them from the main checkout, then deploy again:\n");
      for (const dir of missing) {
        const name = dir.replace(/\/$/, "");
        console.error(`  cp -R "${join(main, name)}" "${join(ROOT, name)}"`);
      }
    }
    console.error("\nIf a page was taken down on purpose, remove it from PUBLIC_IGNORED in scripts/check-deploy-files.mjs.\n");
  }
  if (!problems.length) {
    if (missing.length) process.exit(1);
    console.log(`Checked ${files.length} files. No private ones, and no page missing.`);
    return;
  }
  console.error(`Deploy stopped. ${problems.length} private path(s) would be public on the site:\n`);
  for (const { path, reason } of problems.slice(0, 25)) console.error(`  ${path}\n    ${reason}`);
  if (problems.length > 25) console.error(`  and ${problems.length - 25} more`);
  console.error(
    "\nAdd each one to .vercelignore, or move login-only pages under api/_private/." +
      "\nIf a file is meant to be public, change the rule in scripts/check-deploy-files.mjs." +
      "\nDo not run `vercel deploy` directly to get around this."
  );
  process.exit(1);
}

// realpath, so a run through a symlinked folder still checks.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
