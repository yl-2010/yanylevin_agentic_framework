import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { IMAGE_MAX_BYTES, ingestImage } from "./images.js";

describe("notebook image ingest", () => {
  it("stores a URL, a Projects path, and a chat attachment at the pixel aspect", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-img-"));
    const projects = join(dir, "Projects");
    const uploads = join(dir, "uploads");
    const pageDir = join(dir, "page");
    const server = await serve(await png(80, 40, "#2266cc"));
    try {
      await mkdir(join(projects, "charts"), { recursive: true });
      await mkdir(join(uploads, "sess-9"), { recursive: true });
      await mkdir(pageDir);
      const bytes = await png(80, 40, "#2266cc");
      await writeFile(join(projects, "charts", "plot.png"), bytes);
      await writeFile(join(uploads, "sess-9", "shot.png"), bytes);

      const fromUrl = await ingestImage({
        pageDir,
        source: { kind: "url", url: server.url },
        x: 12,
        y: 8,
      });
      const fromProjects = await ingestImage({
        pageDir,
        projectsRoot: projects,
        source: { kind: "projects", path: "charts/plot.png" },
        x: 12,
        y: 8,
      });
      const fromChat = await ingestImage({
        pageDir,
        chatUploadsRoot: uploads,
        source: { kind: "attachment", sessionId: "sess-9", name: "shot.png" },
        x: 12,
        y: 8,
      });

      for (const result of [fromUrl, fromProjects, fromChat]) {
        assert.equal(result.pixelWidth, 80);
        assert.equal(result.pixelHeight, 40);
        assert.equal(result.object.type, "image");
        assert.equal(result.object.w, 400);
        assert.equal(result.object.h, 200);
        assert.equal(result.object.x, 12);
        assert.equal(result.object.y, 8);
        assert.deepEqual(result.object.bbox, [12, 8, 412, 208]);
        const stored = await readFile(join(pageDir, result.file));
        assert.equal(stored[0], 0x89);
        assert.equal(stored[1], 0x50);
      }
      assert.equal(new Set([fromUrl.assetId, fromProjects.assetId, fromChat.assetId]).size, 3);
    } finally {
      await closeServer(server);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a 30 MB image and downsizes a long edge past 4096", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-img-cap-"));
    try {
      const huge = join(dir, "huge.png");
      await writeFile(huge, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(30 * 1024 * 1024)]));
      await assert.rejects(
        () => ingestImage({ pageDir: dir, source: { kind: "file", path: huge }, x: 0, y: 0 }),
        (err) => err.code === "too-large" && err.message.includes(String(IMAGE_MAX_BYTES))
      );

      const wide = await png(4200, 2100, "#118833");
      const file = join(dir, "wide.png");
      await writeFile(file, wide);
      const result = await ingestImage({
        pageDir: dir,
        source: { kind: "file", path: file },
      });
      assert.equal(result.pixelWidth, 4096);
      assert.equal(result.pixelHeight, 2048);
      assert.equal(result.object.w, 400);
      assert.equal(result.object.h, 200);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a Projects path that leaves the root, and HEIC off macOS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-img-path-"));
    const projects = join(dir, "Projects");
    try {
      await mkdir(projects);
      const outside = join(dir, "secret.png");
      await writeFile(outside, await png(4, 4, "#000000"));
      await symlink(outside, join(projects, "link.png"));
      await assert.rejects(
        () =>
          ingestImage({
            pageDir: dir,
            projectsRoot: projects,
            source: { kind: "projects", path: "link.png" },
          }),
        (err) => err.code === "path"
      );
      await assert.rejects(
        () =>
          ingestImage({
            pageDir: dir,
            projectsRoot: projects,
            source: { kind: "projects", path: "../secret.png" },
          }),
        (err) => err.code === "path"
      );
      const heic = Buffer.alloc(32);
      heic.write("ftyp", 4, "ascii");
      heic.write("heic", 8, "ascii");
      const heicPath = join(dir, "pic.heic");
      await writeFile(heicPath, heic);
      await assert.rejects(
        () => ingestImage({ pageDir: dir, source: { kind: "file", path: heicPath } }),
        (err) => err.code === "heic"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the first frame of a gif", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-img-gif-"));
    try {
      const gif = Buffer.from("R0lGODlhAQABAPAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
      const file = join(dir, "dot.gif");
      await writeFile(file, gif);
      const result = await ingestImage({ pageDir: dir, source: { kind: "file", path: file }, x: 1, y: 2 });
      assert.equal(result.pixelWidth, 1);
      assert.equal(result.pixelHeight, 1);
      assert.equal(result.object.w, 400);
      assert.equal(result.object.h, 400);
      assert.ok(result.file.endsWith(".png"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function png(width, height, color) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return Buffer.from(await canvas.encode("png"));
}

function serve(body) {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "image/png", "content-length": body.length });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${port}/plot.png`,
      });
    });
  });
}

function closeServer(handle) {
  return new Promise((resolve) => handle.server.close(() => resolve()));
}
