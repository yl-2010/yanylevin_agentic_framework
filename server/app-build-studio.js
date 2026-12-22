/**
 * Studio Xcode installs already hit the API on 127.0.0.1:3004. This loop
 * publishes the Studio checkout the same way the MacBook listener publishes
 * the laptop checkout, so the dashboard can tell which machine moved.
 * A local install bumps that device's role even when the hash was already
 * on file, which is the Run button on this Mac.
 */

import { hostname } from "node:os";
import { parseDeviceReport, recordAppSource } from "./app-devices.js";
import { repoRoot, sourceFingerprint } from "./app-build-stamp.js";

export function isStudioHost(name = hostname()) {
  return /mac-?studio/i.test(String(name || ""));
}

export function studioHost() {
  const name = hostname().replace(/\.local$/, "");
  return /studio/i.test(name) ? name : "Mac-Studio";
}

let last = { ios: "", watch: "", sentAt: 0 };

export async function publishStudioSource({ force = false, root = repoRoot(), path } = {}) {
  const [ios, watch] = await Promise.all([
    sourceFingerprint(root, "ios"),
    sourceFingerprint(root, "watch"),
  ]);
  const changed = ios !== last.ios || watch !== last.watch;
  if (!force && !changed && Date.now() - last.sentAt < 60_000) return false;
  await recordAppSource({ ios, watch, host: studioHost() }, { path });
  last = { ios, watch, sentAt: Date.now() };
  if (changed) console.log("[app-build] studio source updated");
  return true;
}

/**
 * Xcode on this Mac just installed a build. Mark that role current as of now.
 * @param {unknown} raw
 * @param {{ path?: string, root?: string }} [opts]
 */
export async function noteStudioInstall(raw, opts = {}) {
  if (!opts.force && !isStudioHost()) return null;
  const report = parseDeviceReport(raw);
  const root = opts.root || repoRoot();
  const [iosTree, watchTree] = await Promise.all([
    sourceFingerprint(root, "ios"),
    sourceFingerprint(root, "watch"),
  ]);
  const touch = report.slot === "watch" ? "watch" : "ios";
  return recordAppSource(
    {
      ios: touch === "ios" ? report.hash : iosTree,
      watch: touch === "watch" ? report.hash : watchTree,
      host: opts.host || studioHost(),
    },
    { path: opts.path, touch }
  );
}

export function startStudioSourceLoop() {
  if (!isStudioHost()) return null;
  const tick = () => {
    publishStudioSource().catch((err) => {
      console.error("[app-build] studio source", err instanceof Error ? err.message : err);
    });
  };
  tick();
  const timer = setInterval(tick, 5000);
  timer.unref?.();
  return timer;
}
