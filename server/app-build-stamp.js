/**
 * Fingerprint of the Yan Levin iOS and watch source.
 * The Xcode marketing version stays at 1.0.0 (2), so the dashboard
 * compares this hash with the hash baked into each device install.
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([
  ".build",
  ".git",
  "DerivedData",
  "node_modules",
  "xcuserdata",
]);

const HASH_EXT = new Set([
  ".c",
  ".cpp",
  ".entitlements",
  ".h",
  ".icon",
  ".jpeg",
  ".jpg",
  ".json",
  ".m",
  ".metal",
  ".mm",
  ".otf",
  ".pdf",
  ".plist",
  ".png",
  ".storyboard",
  ".strings",
  ".svg",
  ".swift",
  ".ttf",
  ".woff",
  ".woff2",
  ".xcstrings",
  ".xib",
]);

export const FINGERPRINT_ROOTS = {
  ios: [
    "ios/YanLevin/YanLevin",
    "ios/YanLevin/YanLevinWidgets",
    "ios/YanLevin/ThinkingOrbsKit",
  ],
  watch: [
    "ios/YanLevin/YanLevinWatch",
    "ios/YanLevin/ThinkingOrbsKit",
  ],
};

const PBXPROJ = "ios/YanLevin/YanLevin.xcodeproj/project.pbxproj";

export function repoRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Version lines from the Xcode project. A bump changes both fingerprints.
 * @param {string} text
 */
export function versionStamp(text) {
  const lines = [];
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim().replace(/;$/, "");
    if (
      trimmed.startsWith("MARKETING_VERSION ") ||
      trimmed.startsWith("CURRENT_PROJECT_VERSION ")
    ) {
      lines.push(trimmed);
    }
  }
  lines.sort();
  return lines.join("\n");
}

/**
 * @param {string} dir
 * @param {string} repo
 * @param {string[]} out
 */
async function collectFiles(dir, repo, out) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await collectFiles(full, repo, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!HASH_EXT.has(ext)) continue;
    out.push(full);
  }
}

function posixRel(repo, file) {
  return relative(repo, file).split(sep).join("/");
}

/** The last fingerprint per checkout and role, with the file stats it was made from. */
const fingerprints = new Map();

/** Changes when any of these files is written, replaced, added, or removed. */
function statSignature(files) {
  return files
    .map((file) => {
      const info = statSync(file, { throwIfNoEntry: false });
      return info ? [file, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":") : `${file}:gone`;
    })
    .join("\n");
}

/**
 * The build loops ask every 5 seconds, so the files are read again only when
 * their stats move.
 * @param {string} root
 * @param {"ios"|"watch"} role
 */
export async function sourceFingerprint(root, role) {
  const roots = FINGERPRINT_ROOTS[role];
  if (!roots) {
    const err = new Error("role must be ios or watch");
    err.status = 400;
    throw err;
  }
  const files = [];
  for (const rel of roots) {
    await collectFiles(join(root, rel), root, files);
  }
  files.sort((a, b) => posixRel(root, a).localeCompare(posixRel(root, b)));
  const cacheKey = `${root}\0${role}`;
  // Taken before the read, so a write during it shows up next time.
  const signature = statSignature([...files, join(root, PBXPROJ)]);
  const cached = fingerprints.get(cacheKey);
  if (cached?.signature === signature) return cached.digest;
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(posixRel(root, file));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  let version = "";
  try {
    version = versionStamp(await readFile(join(root, PBXPROJ), "utf8"));
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  hash.update("\0version\0");
  hash.update(version);
  const digest = hash.digest("hex");
  fingerprints.set(cacheKey, { signature, digest });
  return digest;
}

/**
 * Real-device slot for an Xcode install. Simulators and a generic
 * destination return null. iPhone and iPad share a target, so the
 * device name has to say which one.
 * @param {{ platform?: string, deviceStrings?: string[] }} input
 */
export function installSlot({ platform = "", deviceStrings = [] } = {}) {
  const name = String(platform || "").toLowerCase();
  if (!name || name.includes("simulator") || name === "macosx") return null;
  if (name !== "iphoneos" && name !== "watchos") return null;
  const blob = deviceStrings.join("\n").toLowerCase();
  if (name === "watchos") return "watch";
  if (blob.includes("ipad")) return "ipad";
  if (blob.includes("iphone")) return "iphone";
  return null;
}

/**
 * Smallest object in a devicectl JSON tree that has this identifier.
 * @param {unknown} node
 * @param {string} identifier
 */
export function findDeviceObject(node, identifier) {
  const id = String(identifier || "").trim().toLowerCase();
  if (!id || !node || typeof node !== "object") return null;
  if (!Array.isArray(node)) {
    for (const value of Object.values(node)) {
      if (typeof value === "string" && value.toLowerCase() === id) return node;
    }
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === "object") {
      const hit = findDeviceObject(value, id);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * @param {unknown} record
 */
export function deviceStrings(record) {
  const out = [];
  const walk = (node) => {
    if (typeof node === "string") {
      out.push(node);
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const value of Object.values(node)) walk(value);
  };
  walk(record);
  return out;
}

/**
 * @param {unknown} record
 */
export function deviceNameFromRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "";
  const props = /** @type {Record<string, unknown>} */ (record).deviceProperties;
  if (props && typeof props === "object" && !Array.isArray(props)) {
    const name = /** @type {Record<string, unknown>} */ (props).name;
    if (typeof name === "string" && name.trim()) return name.trim().slice(0, 80);
  }
  return "";
}
