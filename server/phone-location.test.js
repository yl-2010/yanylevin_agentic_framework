import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseLocationPayload,
  formatPhoneLocationLine,
  writePhoneLocation,
  readPhoneLocation,
  isYanLocationUser,
  isNearDuplicateLocation,
  appendLocationHistory,
  readLastHistoryEntry,
  hasUnprocessedLocationPoints,
  locationLogMonthKey,
  locationIdiomAllowed,
} from "./phone-location.js";

describe("parseLocationPayload", () => {
  it("requires finite lat/lon in range", () => {
    assert.equal(parseLocationPayload(null), null);
    assert.equal(parseLocationPayload({ latitude: 47, longitude: "x" }), null);
    assert.equal(parseLocationPayload({ latitude: 91, longitude: -122 }), null);
  });

  it("keeps place fields and clips junk", () => {
    const loc = parseLocationPayload({
      latitude: 47.1234,
      longitude: -122.1234,
      accuracyMeters: 12.4,
      placeName: "Example School",
      locality: "Sample City",
      source: "ios",
      timestamp: "2026-08-15T17:00:00.000Z",
    });
    assert.equal(loc.latitude, 47.1234);
    assert.equal(loc.longitude, -122.1234);
    assert.equal(loc.accuracyMeters, 12);
    assert.equal(loc.placeName, "Example School");
    assert.equal(loc.source, "ios");
  });

  it("keeps motion fields and visit kind", () => {
    const loc = parseLocationPayload({
      latitude: 10.1234,
      longitude: -20.1234,
      speedMps: 12.34,
      courseDegrees: 181.26,
      altitudeMeters: 149.6,
      visitKind: "arrival",
      source: "visit",
    });
    assert.equal(loc.speedMps, 12.34);
    assert.equal(loc.courseDegrees, 181.3);
    assert.equal(loc.altitudeMeters, 150);
    assert.equal(loc.visitKind, "arrival");
    assert.equal(loc.source, "visit");
  });

  it("keeps periodic heartbeat source", () => {
    const loc = parseLocationPayload({
      latitude: 47.1234,
      longitude: -122.1234,
      source: "periodic",
    });
    assert.equal(loc.source, "periodic");
  });

  it("keeps a device bundle and ignores unknown keys", () => {
    const loc = parseLocationPayload({
      latitude: 47.1234,
      longitude: -122.1234,
      junk: true,
      device: {
        batteryLevel: 64,
        charging: true,
        lowPowerMode: false,
        network: "wifi",
        audio: "headphones",
        ssid: "Example Wi-Fi",
      },
    });
    assert.equal(loc.junk, undefined);
    assert.equal(loc.device.batteryLevel, 64);
    assert.equal(loc.device.audio, "headphones");
    assert.equal(loc.device.ssid, "Example Wi-Fi");
  });

  it("keeps iPhone idiom and rejects iPad posts", async () => {
    assert.equal(locationIdiomAllowed({ latitude: 47, longitude: -122 }), true);
    assert.equal(locationIdiomAllowed({ idiom: "phone" }), true);
    assert.equal(locationIdiomAllowed({ idiom: "pad" }), false);
    const loc = parseLocationPayload({
      latitude: 47.1234,
      longitude: -122.1234,
      idiom: "phone",
    });
    assert.equal(loc.idiom, "phone");
    const dir = await mkdtemp(join(tmpdir(), "phone-pad-"));
    try {
      await assert.rejects(
        () =>
          writePhoneLocation(
            { latitude: 47.6, longitude: -122.2, idiom: "pad" },
            { path: join(dir, ".location.json") }
          ),
        /iPhone location only/
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drops invalid speed and visit kind", () => {
    const loc = parseLocationPayload({
      latitude: 10.1234,
      longitude: -20.1234,
      speedMps: -1,
      visitKind: "hover",
    });
    assert.equal(loc.speedMps, undefined);
    assert.equal(loc.visitKind, undefined);
  });
});

describe("formatPhoneLocationLine", () => {
  it("returns null without a fix", () => {
    assert.equal(formatPhoneLocationLine(null), null);
  });

  it("includes place and coordinates", () => {
    const line = formatPhoneLocationLine({
      latitude: 47.1234,
      longitude: -122.1234,
      accuracyMeters: 15,
      locality: "Sample City",
      administrativeArea: "WA",
      timestamp: new Date().toISOString(),
    });
    assert.match(line, /Phone location:/);
    assert.match(line, /Sample City/);
    assert.match(line, /47\.1234/);
    assert.match(line, /±15 m/);
  });
});

describe("isYanLocationUser", () => {
  it("aliases iCloud onto Gmail", () => {
    assert.equal(isYanLocationUser("you@example.com"), true);
    assert.equal(isYanLocationUser("you@icloud.com"), true);
    assert.equal(isYanLocationUser("stranger@example.com"), false);
  });
});

describe("write/readPhoneLocation", () => {
  it("round-trips a fix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "phone-loc-"));
    const path = join(dir, ".location.json");
    try {
      const saved = await writePhoneLocation(
        { latitude: 47.6, longitude: -122.2, source: "shortcut" },
        { source: "shortcut", path }
      );
      assert.equal(saved.latitude, 47.6);
      const read = await readPhoneLocation(path);
      assert.equal(read.longitude, -122.2);
      assert.equal(read.source, "shortcut");
      assert.ok(read.receivedAt);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("appends JSONL and skips near-duplicates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "phone-hist-"));
    const path = join(dir, ".location.json");
    const historyDir = join(dir, "location");
    try {
      const ts = "2026-08-16T18:00:00.000Z";
      await writePhoneLocation(
        { latitude: 47.6, longitude: -122.2, timestamp: ts, source: "ios" },
        { path, historyDir }
      );
      const skipped = await appendLocationHistory(
        {
          latitude: 47.6,
          longitude: -122.2,
          timestamp: ts,
          receivedAt: "2026-08-16T18:00:10.000Z",
          source: "ios",
        },
        { historyDir }
      );
      assert.equal(skipped, false);
      await writePhoneLocation(
        {
          latitude: 47.1234,
          longitude: -122.1234,
          timestamp: "2026-08-16T18:10:00.000Z",
          source: "ios",
        },
        { path, historyDir }
      );
      const last = await readLastHistoryEntry(historyDir);
      assert.equal(last.latitude, 47.1234);
      assert.equal(await hasUnprocessedLocationPoints(historyDir), true);
      await writeFile(
        join(historyDir, "state.json"),
        `${JSON.stringify({ lastProcessedReceivedAt: last.receivedAt }, null, 2)}\n`,
        "utf8"
      );
      assert.equal(await hasUnprocessedLocationPoints(historyDir), false);
      const month = locationLogMonthKey("2026-08-16T18:10:00.000Z");
      assert.equal(month, "2026-08");
      assert.equal(locationLogMonthKey("2026-11-01T06:30:00.000Z"), "2026-10");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("reports that waited on the phone", () => {
  const at = (min) => new Date(Date.now() + min * 60_000).toISOString();

  it("keeps when the GPS measured the fix", () => {
    const loc = parseLocationPayload({
      latitude: 47.1234, longitude: -122.1234, source: "geofence", visitKind: "departure", fixAt: "2026-11-10T16:00:00Z",
    });
    assert.equal(loc.fixAt, "2026-11-10T16:00:00.000Z");
    assert.equal(loc.source, "geofence");
    assert.equal(parseLocationPayload({ latitude: 47, longitude: -122, fixAt: "soon" }).fixAt, undefined);
  });

  it("go in the history and do not move the pin back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "late-location-"));
    const path = join(dir, ".location.json");
    try {
      await writePhoneLocation({ latitude: 47.2, longitude: -122.2, timestamp: at(-1), fixAt: at(-1) }, { path });
      await writePhoneLocation({ latitude: 47.1, longitude: -122.1, timestamp: at(-60), fixAt: at(-60) }, { path });
      assert.equal((await readPhoneLocation(path)).latitude, 47.2);
      assert.equal((await readLastHistoryEntry(join(dir, "location"))).latitude, 47.1);
      // An older app version sends the same pin again with the time of the post.
      await writePhoneLocation({ latitude: 47.1, longitude: -122.1, timestamp: at(0) }, { path });
      assert.equal((await readPhoneLocation(path)).latitude, 47.1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("log the old fix again when the app opens hours later, with its permission", async () => {
    const dir = await mkdtemp(join(tmpdir(), "old-fix-"));
    const path = join(dir, ".location.json");
    const old = { latitude: 47.1, longitude: -122.1, timestamp: at(-600), fixAt: at(-600) };
    try {
      await writePhoneLocation({ ...old, device: { postedAt: at(-600) } }, { path });
      await writePhoneLocation({ ...old, device: { postedAt: at(0), locationAccess: "always", watchesHome: true } }, { path });
      const last = await readLastHistoryEntry(join(dir, "location"));
      assert.equal(last.device.locationAccess, "always");
      assert.equal(last.device.watchesHome, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("are two events when he leaves and is back within a minute", () => {
    const event = { latitude: 47.1, longitude: -122.1, timestamp: at(0) };
    assert.equal(
      isNearDuplicateLocation({ ...event, visitKind: "departure" }, { ...event, visitKind: "arrival" }),
      false
    );
  });
});

describe("isNearDuplicateLocation", () => {
  it("requires same coords and close timestamps", () => {
    const a = {
      latitude: 47.6,
      longitude: -122.2,
      timestamp: "2026-08-16T18:00:00.000Z",
    };
    assert.equal(
      isNearDuplicateLocation(a, {
        ...a,
        timestamp: "2026-08-16T18:00:30.000Z",
      }),
      true
    );
    assert.equal(
      isNearDuplicateLocation(a, {
        ...a,
        timestamp: "2026-08-16T18:02:00.000Z",
      }),
      false
    );
    assert.equal(
      isNearDuplicateLocation(a, {
        latitude: 47.1234,
        longitude: -122.2,
        timestamp: a.timestamp,
      }),
      false
    );
  });
});
