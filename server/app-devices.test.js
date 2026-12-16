import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findDeviceObject,
  installSlot,
  sourceFingerprint,
  versionStamp,
} from "./app-build-stamp.js";
import {
  appBuildAllowed,
  appDeviceCards,
  deviceCard,
  isLocalAppBuild,
  isLoopbackAddress,
  parseDeviceReport,
  recordAppEvent,
  recordAppSource,
} from "./app-devices.js";
import { noteStudioInstall } from "./app-build-studio.js";

const HASH = "a".repeat(64);
const OTHER = "b".repeat(64);

function slotState(built, opened) {
  return { built, opened };
}

function report(hash, at) {
  return {
    hash,
    version: "1.0.0",
    build: "2",
    deviceName: "Yan",
    at,
  };
}

describe("versionStamp", () => {
  it("keeps the marketing version and build number", () => {
    const text = versionStamp(`
      MARKETING_VERSION = 1.0.0;
      CURRENT_PROJECT_VERSION = 2;
      OTHER = 1;
    `);
    assert.equal(
      text,
      "CURRENT_PROJECT_VERSION = 2\nMARKETING_VERSION = 1.0.0"
    );
  });
});

describe("sourceFingerprint", () => {
  it("is stable, ignores the test targets, and splits watch from iOS", async () => {
    const root = await mkdtemp(join(tmpdir(), "yl-stamp-"));
    const files = {
      "ios/YanLevin/YanLevin/App/A.swift": "phone",
      "ios/YanLevin/YanLevinWidgets/W.swift": "widget",
      "ios/YanLevin/YanLevinWatch/Watch.swift": "watch",
      "ios/YanLevin/ThinkingOrbsKit/Sources/T.swift": "shared",
      "ios/YanLevin/YanLevinTests/Skip.swift": "test",
      "ios/YanLevin/YanLevinUITests/Skip.swift": "uitest",
      "ios/YanLevin/YanLevin/Notes.md": "not hashed",
      "ios/YanLevin/YanLevin.xcodeproj/project.pbxproj":
        "MARKETING_VERSION = 1.0.0;\nCURRENT_PROJECT_VERSION = 2;\n",
    };
    for (const [rel, body] of Object.entries(files)) {
      const full = join(root, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }

    const iosA = await sourceFingerprint(root, "ios");
    const iosB = await sourceFingerprint(root, "ios");
    const watchA = await sourceFingerprint(root, "watch");
    assert.equal(iosA, iosB);
    assert.notEqual(iosA, watchA);
    assert.match(iosA, /^[a-f0-9]{64}$/);

    await writeFile(join(root, "ios/YanLevin/YanLevinTests/Skip.swift"), "changed");
    await writeFile(join(root, "ios/YanLevin/YanLevin/Notes.md"), "still skipped");
    assert.equal(await sourceFingerprint(root, "ios"), iosA);
    assert.equal(await sourceFingerprint(root, "watch"), watchA);

    await writeFile(join(root, "ios/YanLevin/YanLevin/App/A.swift"), "phone2");
    const iosNext = await sourceFingerprint(root, "ios");
    assert.notEqual(iosNext, iosA);
    assert.equal(await sourceFingerprint(root, "watch"), watchA);

    await writeFile(join(root, "ios/YanLevin/YanLevinWatch/Watch.swift"), "watch2");
    assert.equal(await sourceFingerprint(root, "ios"), iosNext);
    assert.notEqual(await sourceFingerprint(root, "watch"), watchA);

    await writeFile(join(root, "ios/YanLevin/ThinkingOrbsKit/Sources/T.swift"), "shared2");
    assert.notEqual(await sourceFingerprint(root, "ios"), iosNext);
    assert.notEqual(await sourceFingerprint(root, "watch"), watchA);

    await writeFile(join(root, "ios/YanLevin/YanLevinWidgets/W.swift"), "widget2");
    const afterWidget = await sourceFingerprint(root, "ios");
    const watchAfterShared = await sourceFingerprint(root, "watch");
    assert.notEqual(afterWidget, iosNext);
    await writeFile(join(root, "ios/YanLevin/YanLevinWidgets/W.swift"), "widget3");
    assert.notEqual(await sourceFingerprint(root, "ios"), afterWidget);
    assert.equal(await sourceFingerprint(root, "watch"), watchAfterShared);
  });
});

describe("installSlot", () => {
  it("maps a real iPhone, iPad, or Watch and skips simulators", () => {
    assert.equal(
      installSlot({ platform: "iphoneos", deviceStrings: ["Yan's iPhone"] }),
      "iphone"
    );
    assert.equal(
      installSlot({ platform: "iphoneos", deviceStrings: ["Yan iPad"] }),
      "ipad"
    );
    assert.equal(
      installSlot({ platform: "watchos", deviceStrings: ["Apple Watch"] }),
      "watch"
    );
    assert.equal(installSlot({ platform: "iphonesimulator", deviceStrings: ["iPhone"] }), null);
    assert.equal(installSlot({ platform: "iphoneos", deviceStrings: [] }), null);
    assert.equal(installSlot({ platform: "watchos", deviceStrings: [] }), "watch");
  });

  it("finds the device object that owns the identifier", () => {
    const tree = {
      result: {
        devices: [
          {
            identifier: "PHONE-ID",
            deviceProperties: { name: "Yan iPhone" },
            hardwareProperties: { udid: "PHONE-ID" },
          },
          {
            identifier: "PAD-ID",
            deviceProperties: { name: "Yan iPad" },
          },
        ],
      },
    };
    const phone = findDeviceObject(tree, "PHONE-ID");
    assert.equal(phone.deviceProperties.name, "Yan iPhone");
    assert.equal(findDeviceObject(tree, "missing"), null);
  });
});

describe("deviceCard", () => {
  it("covers the four device states", () => {
    const at = "2026-12-11T09:14:00.000Z";
    assert.equal(deviceCard("iphone", slotState(null, null), HASH).status, "missing");
    assert.equal(
      deviceCard("iphone", slotState(null, null), HASH).statusLabel,
      "Not installed"
    );
    assert.match(deviceCard("iphone", slotState(null, null), HASH).detail, /No build/);

    const current = deviceCard(
      "iphone",
      slotState(report(HASH, at), report(HASH, at)),
      HASH
    );
    assert.equal(current.status, "current");
    assert.equal(current.statusLabel, "Current");
    assert.match(current.detail, /1\.0\.0 \(2\)/);
    assert.match(current.detail, /Opened/);

    const built = deviceCard(
      "ipad",
      slotState(report(HASH, at), report(OTHER, at)),
      HASH
    );
    assert.equal(built.status, "built");
    assert.equal(built.statusLabel, "Built, not opened");
    assert.match(built.detail, /Not opened since/);

    const rebuild = deviceCard(
      "watch",
      slotState(report(OTHER, at), report(OTHER, at)),
      HASH
    );
    assert.equal(rebuild.status, "rebuild");
    assert.equal(rebuild.statusLabel, "Rebuild in Xcode");
    assert.match(rebuild.detail, /Last opened 1\.0\.0 \(2\)/);
    const macbook = deviceCard(
      "watch",
      slotState(report(OTHER, at), report(OTHER, at)),
      HASH,
      "Yans-MacBook-Pro"
    );
    assert.match(macbook.detail, /MacBook Xcode is ahead/);
    const studio = deviceCard(
      "iphone",
      slotState(report(OTHER, at), report(OTHER, at)),
      HASH,
      "Yans-Mac-Studio"
    );
    assert.match(studio.detail, /Studio Xcode is ahead/);

    const openedOnly = deviceCard("iphone", slotState(null, report(HASH, at)), HASH);
    assert.equal(openedOnly.status, "current");
  });
});

describe("app device store", () => {
  it("rejects a bad report and records a build the cards can read", async () => {
    assert.throws(() => parseDeviceReport({ slot: "mac", hash: HASH }), /slot/);
    assert.throws(() => parseDeviceReport({ slot: "iphone", hash: "nope" }), /hash/);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("8.8.8.8"), false);
    assert.equal(
      isLocalAppBuild({
        socket: { remoteAddress: "127.0.0.1" },
        headers: {},
      }),
      true
    );
    assert.equal(
      isLocalAppBuild({
        socket: { remoteAddress: "127.0.0.1" },
        headers: { "cf-connecting-ip": "203.0.113.5" },
      }),
      false
    );

    const root = await mkdtemp(join(tmpdir(), "yl-devices-"));
    const swift = join(root, "ios/YanLevin/YanLevin/App/A.swift");
    await mkdir(join(swift, ".."), { recursive: true });
    await writeFile(swift, "let x = 1\n");
    await mkdir(join(root, "ios/YanLevin/YanLevinWidgets"), { recursive: true });
    await mkdir(join(root, "ios/YanLevin/YanLevinWatch"), { recursive: true });
    await mkdir(join(root, "ios/YanLevin/ThinkingOrbsKit"), { recursive: true });
    const storePath = join(root, "app-devices.json");
    const hash = await sourceFingerprint(root, "ios");

    await recordAppEvent(
      "built",
      { slot: "iphone", hash, version: "1.0.0", build: "2", deviceName: "Yan iPhone" },
      { path: storePath }
    );
    let cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    assert.equal(cards.find((card) => card.slot === "iphone").status, "built");
    assert.equal(cards.find((card) => card.slot === "ipad").status, "missing");

    await recordAppEvent(
      "opened",
      { slot: "iphone", hash, version: "1.0.0", build: "2", deviceName: "Yan iPhone" },
      { path: storePath }
    );
    cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    assert.equal(cards.find((card) => card.slot === "iphone").status, "current");

    await writeFile(swift, "let x = 2\n");
    cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    assert.equal(cards.find((card) => card.slot === "iphone").status, "rebuild");
  });

  it("trusts a MacBook source report over the Studio checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "yl-source-"));
    const swift = join(root, "ios/YanLevin/YanLevin/App/A.swift");
    await mkdir(join(swift, ".."), { recursive: true });
    await writeFile(swift, "let x = 1\n");
    await mkdir(join(root, "ios/YanLevin/YanLevinWidgets"), { recursive: true });
    await mkdir(join(root, "ios/YanLevin/YanLevinWatch"), { recursive: true });
    await mkdir(join(root, "ios/YanLevin/ThinkingOrbsKit"), { recursive: true });
    const storePath = join(root, "app-devices.json");
    const hash = await sourceFingerprint(root, "ios");
    const watch = await sourceFingerprint(root, "watch");
    await recordAppSource(
      { ios: hash, watch, host: "Yans-MacBook-Pro" },
      { path: storePath }
    );
    await recordAppEvent(
      "opened",
      { slot: "iphone", hash, version: "1.0.0", build: "2", deviceName: "Yan iPhone" },
      { path: storePath }
    );
    await writeFile(swift, "studio only\n");
    let cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    assert.equal(cards.find((card) => card.slot === "iphone").status, "current");

    await recordAppSource(
      { ios: OTHER, watch: OTHER, host: "Yans-MacBook-Pro" },
      { path: storePath }
    );
    cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    const iphone = cards.find((card) => card.slot === "iphone");
    assert.equal(iphone.status, "rebuild");
    assert.match(iphone.detail, /MacBook Xcode is ahead/);
  });

  it("follows the Mac that last changed each role, and a Studio install counts", async () => {
    const root = await mkdtemp(join(tmpdir(), "yl-studio-"));
    const swift = join(root, "ios/YanLevin/YanLevin/App/A.swift");
    await mkdir(join(swift, ".."), { recursive: true });
    await writeFile(swift, "let x = 1\n");
    await mkdir(join(root, "ios/YanLevin/YanLevinWidgets"), { recursive: true });
    await mkdir(join(root, "ios/YanLevin/YanLevinWatch"), { recursive: true });
    await mkdir(join(root, "ios/YanLevin/ThinkingOrbsKit"), { recursive: true });
    const storePath = join(root, "app-devices.json");
    const hash = await sourceFingerprint(root, "ios");
    const watch = await sourceFingerprint(root, "watch");
    const macbookAt = "2026-12-15T18:00:00.000Z";
    await recordAppSource(
      { ios: hash, watch, host: "Yans-MacBook-Pro", iosAt: macbookAt, watchAt: macbookAt },
      { path: storePath }
    );
    await recordAppEvent(
      "opened",
      { slot: "iphone", hash, version: "1.0.0", build: "2", deviceName: "Yan iPhone" },
      { path: storePath }
    );

    await recordAppSource(
      { ios: OTHER, watch: OTHER, host: "Yans-Mac-Studio" },
      { path: storePath }
    );
    let cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    assert.equal(cards.find((card) => card.slot === "iphone").status, "current");

    const newer = "c".repeat(64);
    await recordAppSource(
      {
        ios: newer,
        watch,
        host: "Yans-Mac-Studio",
        iosAt: "2026-12-15T19:00:00.000Z",
        watchAt: "2026-12-15T17:00:00.000Z",
      },
      { path: storePath }
    );
    cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    const behind = cards.find((card) => card.slot === "iphone");
    assert.equal(behind.status, "rebuild");
    assert.match(behind.detail, /Studio Xcode is ahead/);

    await recordAppEvent(
      "built",
      { slot: "iphone", hash, version: "1.0.0", build: "2", deviceName: "Yan iPhone" },
      { path: storePath }
    );
    await noteStudioInstall(
      { slot: "iphone", hash, version: "1.0.0", build: "2", deviceName: "Yan iPhone" },
      { path: storePath, root, force: true, host: "Yans-Mac-Studio" }
    );
    cards = await appDeviceCards({ root, path: storePath, ttlMs: 0 });
    const installed = cards.find((card) => card.slot === "iphone");
    assert.equal(installed.status, "current");
    assert.doesNotMatch(installed.detail, /ahead/);
  });

  it("accepts the MacBook token and rejects a tunnel request without it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-token-"));
    const tokenPath = join(dir, "token");
    const token = "c".repeat(64);
    await writeFile(tokenPath, `${token}\n`);
    const tunneled = {
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "cf-connecting-ip": "203.0.113.5" },
    };
    assert.equal(await appBuildAllowed(tunneled, { tokenPath }), false);
    assert.equal(
      await appBuildAllowed(
        { ...tunneled, headers: { ...tunneled.headers, authorization: "Bearer nope" } },
        { tokenPath }
      ),
      false
    );
    assert.equal(
      await appBuildAllowed(
        {
          ...tunneled,
          headers: { ...tunneled.headers, authorization: `Bearer ${token}` },
        },
        { tokenPath }
      ),
      true
    );
    assert.equal(
      await appBuildAllowed({ socket: { remoteAddress: "127.0.0.1" }, headers: {} }, { tokenPath }),
      true
    );
  });
});
