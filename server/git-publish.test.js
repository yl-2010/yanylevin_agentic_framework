import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitAddMissReason, repoGitPaths } from "./git-publish.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("repoGitPaths", () => {
  it("keeps repo-relative paths and drops OneDrive", () => {
    const kept = repoGitPaths([
      "home/you@example.com/meta.json",
      "$HOME/Documents/School Year/A. Biology/.education/class.json",
      "../outside.txt",
      "--force",
      "",
    ]);
    assert.deepEqual(kept, ["home/you@example.com/meta.json"]);
  });

  it("treats a missing pathspec as nothing to publish", () => {
    const err = new Error("Command failed: git add -- home/neighbor@example.com");
    err.stderr = "fatal: pathspec 'home/neighbor@example.com' did not match any files\n";
    assert.equal(gitAddMissReason(err), "no paths");
    assert.equal(gitAddMissReason(new Error("fatal: not a git repository")), "");
  });

  it("accepts an absolute path that is still in the repo", () => {
    const abs = join(REPO, "server/git-publish.js");
    assert.deepEqual(repoGitPaths([abs]), ["server/git-publish.js"]);
  });
});
