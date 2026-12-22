import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rename, rm } from "node:fs/promises";
import { brotliDecompressSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createBrainSnapshotHandler } from "./brain-site.js";

const response = () => ({
  headers: {}, statusCode: 200, body: undefined,
  setHeader(k, v) { this.headers[k] = v; },
  status(n) { this.statusCode = n; return this; },
  json(d) { this.body = d; },
  type(t) { this.contentType = t; return this; },
  send(t) { this.body = t; },
  end() {},
});
test("brain snapshot is Yan-only, private, and raw JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-brain-test-"));
  try {
    const p = join(dir, "brain.json"), body = '{"nodes":[{"id":"yan"}],"edges":[]}';
    await writeFile(p, body);
    const handler = createBrainSnapshotHandler({ snapshotPath: p });
    for (const email of ["you@example.com", "you@icloud.com"]) {
      const res = response(); await handler({ user: { email } }, res);
      assert.equal(res.statusCode, 200); assert.equal(String(res.body), body);
      assert.equal(res.headers["Cache-Control"], "private, no-cache");
      assert.equal(res.headers["Content-Encoding"], undefined);
      assert.equal(res.contentType, "application/json");
    }
    for (const email of ["you@example.com", "friend@example.com", "anyone@example.com", undefined]) {
      const res = response(); await handler({ user: { email } }, res);
      assert.equal(res.statusCode, 403); assert.equal(res.body.error, "forbidden");
      assert.equal(res.headers["Cache-Control"], "no-store"); assert.equal(res.headers.ETag, undefined);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("missing snapshot fails closed", async () => {
  const res = response();
  await createBrainSnapshotHandler({ snapshotPath: "/tmp/nonexistent-brain-snapshot-test.json" })({ user: { email: "you@example.com" } }, res);
  assert.equal(res.statusCode, 404); assert.equal(res.headers["Cache-Control"], "no-store");
});
test("snapshot is compressed, answers 304 only while unchanged, and shows a rewrite at once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-brain-test-"));
  try {
    const p = join(dir, "brain.json"), user = { email: "you@example.com" };
    const handler = createBrainSnapshotHandler({ snapshotPath: p });
    const get = async (headers, who = user) => { const res = response(); await handler({ user: who, headers }, res); return res; };
    await writeFile(p, '{"nodes":[1]}');
    const first = await get({ "accept-encoding": "gzip, br" });
    assert.equal(first.headers["Content-Encoding"], "br");
    assert.equal(brotliDecompressSync(first.body).toString(), '{"nodes":[1]}');
    const again = await get({ "accept-encoding": "br", "if-none-match": first.headers.ETag });
    assert.equal(again.statusCode, 304); assert.equal(again.body, undefined);
    const other = await get({ "if-none-match": first.headers.ETag }, { email: "you@example.com" });
    assert.equal(other.statusCode, 403);
    await writeFile(`${p}.tmp`, '{"nodes":[2]}'); await rename(`${p}.tmp`, p); // same size, as refresh.mjs does it
    const changed = await get({ "accept-encoding": "br", "if-none-match": first.headers.ETag });
    assert.equal(changed.statusCode, 200);
    assert.equal(brotliDecompressSync(changed.body).toString(), '{"nodes":[2]}');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
