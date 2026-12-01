import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = fileURLToPath(new URL("..", import.meta.url));

describe("notebook render dependencies", () => {
  it("pins the MIT and Apache packages and does not pull MuPDF", async () => {
    const pkg = JSON.parse(await readFile(join(serverDir, "package.json"), "utf8"));
    assert.equal(pkg.dependencies["pdfjs-dist"], "6.5.438");
    assert.equal(pkg.dependencies["@napi-rs/canvas"], "1.2.1");
    assert.equal(pkg.dependencies["perfect-freehand"], "1.2.3");
    const expected = {
      "pdfjs-dist": "Apache-2.0",
      "@napi-rs/canvas": "MIT",
      "perfect-freehand": "MIT",
    };
    for (const [name, license] of Object.entries(expected)) {
      const meta = JSON.parse(
        await readFile(join(serverDir, "node_modules", name, "package.json"), "utf8")
      );
      assert.equal(meta.license, license);
      assert.doesNotMatch(String(meta.license), /AGPL|GPL/i);
    }
    const lock = await readFile(join(serverDir, "package-lock.json"), "utf8");
    assert.doesNotMatch(lock, /mupdf/i);
    assert.doesNotMatch(lock, /AGPL/i);
  });
});
