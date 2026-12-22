import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { basename } from "node:path";
import { SKIP_MIRROR } from "./brain-home-mirror.js";
import { BACKUP_FULL_DIRS, TESTS_DIR, YAN_HOME_DIR, stableProjectId } from "./onedrive-projects.js";

describe("brain home mirror skip list", () => {
  // Reads the real folder constants, so renaming a folder without the skip
  // list, or the other way around, fails here.
  it("skips every home, fitness, backend, and tests folder by its name on disk", () => {
    assert.ok(BACKUP_FULL_DIRS.includes(YAN_HOME_DIR));
    for (const dir of [...BACKUP_FULL_DIRS, TESTS_DIR]) {
      const id = stableProjectId({}, basename(dir));
      assert.ok(SKIP_MIRROR.has(id), `${id} would be mirrored as a project`);
    }
  });

  it("skips the home folder under its old and new name", () => {
    assert.ok(SKIP_MIRROR.has("education"));
    assert.ok(SKIP_MIRROR.has("home"));
  });

  it("still mirrors a real project", () => {
    assert.equal(SKIP_MIRROR.has("sample-project"), false);
  });
});
