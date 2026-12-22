/**
 * Xcode run script. Hashes the app source, writes YanSourceHash into the
 * built Info.plist, and tells the local listener when the destination is a
 * real iPhone, iPad, or Watch. Port 3004 is the Studio API. Port 3016 is
 * the MacBook listener. Each machine publishes its own checkout.
 *
 *   node scripts/app-build-stamp.mjs --role ios
 *   node scripts/app-build-stamp.mjs --role watch
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  deviceNameFromRecord,
  deviceStrings,
  findDeviceObject,
  installSlot,
  repoRoot,
  sourceFingerprint,
} from "../server/app-build-stamp.js";

const execFileAsync = promisify(execFile);

function roleArg() {
  const index = process.argv.indexOf("--role");
  const role = index >= 0 ? process.argv[index + 1] : "";
  if (role !== "ios" && role !== "watch") {
    console.error("usage: app-build-stamp.mjs --role ios|watch");
    process.exit(1);
  }
  return role;
}

async function lookupDevice(identifier) {
  const dir = await mkdtemp(join(tmpdir(), "yl-devicectl-"));
  const file = join(dir, "devices.json");
  try {
    await execFileAsync(
      "xcrun",
      ["devicectl", "list", "devices", "--json-output", file],
      { timeout: 20_000 }
    );
    const json = JSON.parse(await readFile(file, "utf8"));
    return findDeviceObject(json, identifier);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeHash(hash) {
  const dir = process.env.BUILT_PRODUCTS_DIR || "";
  const rel = process.env.INFOPLIST_PATH || "";
  if (!dir || !rel) return;
  const plist = join(dir, rel);
  await execFileAsync("/usr/libexec/PlistBuddy", [
    "-c",
    "Delete :YanSourceHash",
    plist,
  ]).catch(() => {});
  await execFileAsync("/usr/libexec/PlistBuddy", [
    "-c",
    `Add :YanSourceHash string ${hash}`,
    plist,
  ]);
}

async function postInstall(body) {
  const targets = [
    "http://127.0.0.1:3004/api/home/app-build",
    "http://127.0.0.1:3016/app-build",
  ];
  let lastErr = new Error("no local app-build listener");
  for (const url of targets) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) return;
      const text = await res.text().catch(() => "");
      lastErr = new Error(`app-build ${res.status} ${text.slice(0, 180)}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

const role = roleArg();
const hash = await sourceFingerprint(repoRoot(), role);
await writeHash(hash);

const platform = process.env.PLATFORM_NAME || "";
const identifier = String(process.env.TARGET_DEVICE_IDENTIFIER || "").trim();
let slot = null;
let deviceName = "";
if (identifier && platform && !platform.includes("simulator")) {
  try {
    const record = await lookupDevice(identifier);
    deviceName = deviceNameFromRecord(record);
    slot = installSlot({
      platform,
      deviceStrings: deviceStrings(record),
    });
  } catch (err) {
    console.error(`[app-build-stamp] device lookup skipped: ${err.message}`);
    slot = installSlot({ platform, deviceStrings: [] });
  }
}

if (slot) {
  try {
    await postInstall({
      slot,
      hash,
      version: process.env.MARKETING_VERSION || "",
      build: process.env.CURRENT_PROJECT_VERSION || "",
      deviceName,
    });
    console.log(`[app-build-stamp] ${role} ${hash} installed on ${slot}`);
  } catch (err) {
    console.error(`[app-build-stamp] install post skipped: ${err.message}`);
    console.log(`[app-build-stamp] ${role} ${hash}`);
  }
} else {
  console.log(`[app-build-stamp] ${role} ${hash}`);
}
