import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTikTokMedia } from "./tiktok-read.js";
import { watchTikTok } from "./tiktok-watch.js";
import { encodeBytes, encodeString, encodeVarintField, decodeProtobuf, fieldScalar } from "./tiktok-wire.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  uid: "111",
  deviceId: "222",
  msToken: "ms",
  verifyFp: "fp",
  cookie: "sessionid=sid",
  base: "https://im-api.tiktok.com",
};

function pb(buf) {
  const bytes = Uint8Array.from(buf);
  return {
    ok: true,
    status: 200,
    async arrayBuffer() {
      return bytes.buffer;
    },
  };
}

function inbox(entries) {
  return encodeBytes(
    6,
    encodeBytes(203, Buffer.concat(entries.map((row) => encodeBytes(1, row))))
  );
}

function message(id, content, extra = Buffer.alloc(0)) {
  return Buffer.concat([
    encodeString(1, "0:1:111:222"),
    encodeVarintField(3, id),
    encodeVarintField(4, 10),
    encodeVarintField(7, 222),
    encodeBytes(8, Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content))),
    extra,
  ]);
}

async function offline(fn) {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("live network");
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = previous;
  }
}

describe("tiktok watch", () => {
  it("finds a video, a photo post, and a chat picture in the recent inbox", async () => {
    const shot = "https://cdn.example/shot.jpg";
    const thread = encodeBytes(
      6,
      encodeBytes(
        301,
        Buffer.concat(
          [
            message(50, {
              aweType: 800,
              itemId: "7123",
              content_name: "Ada",
              content_title: "cap",
              content_thumb: { url_list: ["https://cdn.example/cover.jpg"] },
            }),
            message(51, {
              aweType: 810,
              itemId: "88",
              content_name: "Bea",
              content_thumb: { url_list: ["https://cdn.example/tile.jpg"] },
            }),
            message(
              52,
              { aweType: 0, text: "look" },
              encodeBytes(24, encodeBytes(2, Buffer.from(shot)))
            ),
            message(53, Buffer.from("placeholder")),
          ].map((row) => encodeBytes(1, row))
        )
      )
    );
    const direct = inbox([
      Buffer.concat([
        encodeString(1, "0:1:111:222"),
        encodeVarintField(2, 1),
        encodeVarintField(3, 52),
        encodeVarintField(4, 10),
        encodeVarintField(5, 10),
        encodeVarintField(7, 222),
      ]),
    ]);
    const empty = inbox([]);
    /** @type {string[]} */
    const paths = [];
    const fetch = async (url, init) => {
      const parsed = new URL(url);
      paths.push(parsed.pathname);
      if (parsed.pathname === "/v2/message/get_by_user_init") {
        const sub = fieldScalar(decodeProtobuf(Buffer.from(init.body)), 2);
        return pb(sub === "10002" ? empty : direct);
      }
      if (parsed.pathname === "/v1/message/get_by_conversation") return pb(thread);
      throw new Error(`unexpected ${parsed.pathname}`);
    };
    await offline(async () => {
      const video = await findTikTokMedia({ itemId: "7123", session, fetch });
      const photos = await findTikTokMedia({ itemId: "88", session, fetch });
      const photo = await findTikTokMedia({ messageId: "52", session, fetch });
      const missing = await findTikTokMedia({ messageId: "53", session, fetch });
      assert.equal(video.kind, "video");
      assert.equal(video.author, "Ada");
      assert.equal(video.caption, "cap");
      assert.equal(video.itemId, "7123");
      assert.equal(video.coverUrl, "https://cdn.example/cover.jpg");
      assert.equal(video.messageId, "50");
      assert.equal(photos.kind, "photos");
      assert.equal(photos.caption, "");
      assert.equal(photos.itemId, "88");
      assert.equal(photo.kind, "photo");
      assert.equal(photo.caption, "look");
      assert.equal(photo.coverUrl, shot);
      assert.equal(photo.messageId, "52");
      assert.equal(missing, null);
      assert.equal(paths.some((path) => path.includes("mark_read") || path === "/messages"), false);
    });
  });

  it("saves a cover and frames for a video without calling the network itself", async () => {
    const root = await mkdtemp(join(tmpdir(), "tt-watch-"));
    const dir = join(root, "7123");
    /** @type {string[][]} */
    const calls = [];
    const fetched = [];
    try {
      await offline(async () => {
        const text = await watchTikTok(["node", "tiktok-watch.js", "--item", "7123"], {
          session,
          root,
          findTikTokMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId: "7123",
            coverUrl: "https://cdn.example/cover.jpg",
            urls: ["https://cdn.example/cover.jpg"],
            messageId: "50",
          }),
          fetch: async (url, init) => {
            fetched.push([String(url), init?.headers?.Cookie]);
            return {
              ok: true,
              status: 200,
              async arrayBuffer() {
                return Uint8Array.from([1, 2, 3]).buffer;
              },
            };
          },
          execFile: async (cmd, args) => {
            calls.push([cmd, args]);
            if (cmd === "yt-dlp") {
              await writeFile(join(dir, "media.mp4"), "vid");
              return;
            }
            if (cmd === "/opt/homebrew/bin/ffmpeg") {
              await writeFile(join(dir, "frame-01.jpg"), "a");
              await writeFile(join(dir, "frame-02.jpg"), "b");
              return;
            }
            throw new Error(`unexpected ${cmd}`);
          },
        });
        const lines = text.split("\n");
        assert.equal(lines[0], "Video from Ada");
        assert.equal(lines[1], "cap");
        assert.equal(lines[2], join(dir, "cover.jpg"));
        assert.equal(lines[3], join(dir, "frame-01.jpg"));
        assert.equal(lines[4], join(dir, "frame-02.jpg"));
        assert.equal(lines.some((line) => line.endsWith(".mp4")), false);
        assert.equal((await readFile(lines[2])).length > 0, true);
        assert.deepEqual(fetched, [["https://cdn.example/cover.jpg", "sessionid=sid"]]);
        assert.equal(calls[0][0], "yt-dlp");
        assert.ok(calls[0][1].includes("https://www.tiktok.com/video/7123"));
        assert.equal(calls[1][0], "/opt/homebrew/bin/ffmpeg");
        assert.ok(calls[1][1].includes("-frames:v"));
        assert.ok(calls[1][1].includes("6"));
        assert.equal(JSON.stringify(calls).includes("mark_read"), false);
        assert.equal(JSON.stringify(calls).includes("/messages"), false);
        assert.equal(dir.startsWith(tmpdir()), true);
        assert.equal(dir.includes("/github/yanylevin/"), false);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the cover when the video download fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "tt-watch-"));
    /** @type {string[]} */
    const calls = [];
    try {
      await offline(async () => {
        const text = await watchTikTok(["node", "tiktok-watch.js", "--item", "7123"], {
          session,
          root,
          findTikTokMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId: "7123",
            coverUrl: "https://cdn.example/cover.jpg",
            messageId: "50",
          }),
          fetch: async () => ({
            ok: true,
            status: 200,
            async arrayBuffer() {
              return Uint8Array.from([9]).buffer;
            },
          }),
          execFile: async (cmd) => {
            calls.push(cmd);
            throw new Error("yt-dlp failed");
          },
        });
        const lines = text.split("\n");
        assert.equal(lines[0], "Video from Ada");
        assert.equal(lines[1], "cap");
        assert.equal(lines[2].endsWith("cover.jpg"), true);
        assert.equal(lines.includes("No picture or frames were saved."), false);
        assert.deepEqual(calls, ["yt-dlp"]);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("says when no picture or frames were saved", async () => {
    const root = await mkdtemp(join(tmpdir(), "tt-watch-"));
    try {
      await offline(async () => {
        const text = await watchTikTok(["node", "tiktok-watch.js", "--item", "7123"], {
          session,
          root,
          findTikTokMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId: "7123",
            coverUrl: "https://cdn.example/cover.jpg",
            messageId: "50",
          }),
          fetch: async () => ({ ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } }),
          execFile: async () => {
            throw new Error("yt-dlp failed");
          },
        });
        assert.equal(text, "Video from Ada\ncap\nNo picture or frames were saved.");
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("saves photo-post pictures and a chat photo without yt-dlp", async () => {
    const root = await mkdtemp(join(tmpdir(), "tt-watch-"));
    /** @type {string[]} */
    const calls = [];
    /** @type {string[]} */
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return Uint8Array.from([4]).buffer;
        },
      };
    };
    const execFile = async (cmd) => {
      calls.push(cmd);
      throw new Error("yt-dlp should not run");
    };
    try {
      await offline(async () => {
        const post = await watchTikTok(["node", "tiktok-watch.js", "--item", "88"], {
          session,
          root,
          findTikTokMedia: async (opts) => {
            assert.equal(opts.itemId, "88");
            return {
              kind: "photos",
              author: "Bea",
              caption: "sunny",
              itemId: "88",
              coverUrl: "https://cdn.example/tile.jpg",
              urls: ["https://cdn.example/tile.jpg", "https://cdn.example/wide.jpg"],
              messageId: "51",
            };
          },
          fetch,
          execFile,
        });
        const photo = await watchTikTok(["node", "tiktok-watch.js", "--message", "52"], {
          session,
          root,
          findTikTokMedia: async (opts) => {
            assert.equal(opts.messageId, "52");
            return {
              kind: "photo",
              author: "",
              caption: "look",
              itemId: "",
              coverUrl: "https://cdn.example/shot.jpg",
              urls: ["https://cdn.example/shot.jpg"],
              messageId: "52",
            };
          },
          fetch,
          execFile,
        });
        const postLines = post.split("\n");
        assert.equal(postLines[0], "Photo post from Bea");
        assert.equal(postLines[1], "sunny");
        assert.equal(postLines[2].endsWith("cover.jpg"), true);
        assert.equal(postLines[3].endsWith("photo-1.jpg"), true);
        assert.equal(photo, `Photo\nlook\n${join(root, "52", "cover.jpg")}`);
        assert.deepEqual(urls, [
          "https://cdn.example/tile.jpg",
          "https://cdn.example/wide.jpg",
          "https://cdn.example/shot.jpg",
        ]);
        assert.deepEqual(calls, []);
        assert.equal(postLines.slice(2).every((line) => line.startsWith(root)), true);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires an id and a recent chat", async () => {
    await offline(async () => {
      await assert.rejects(
        () => watchTikTok(["node", "tiktok-watch.js"], { session, findTikTokMedia: async () => null }),
        /pass --item/
      );
      await assert.rejects(
        () =>
          watchTikTok(["node", "tiktok-watch.js", "--item", "nope"], {
            session,
            findTikTokMedia: async () => null,
            fetch: async () => {
              throw new Error("live network");
            },
            execFile: async () => {
              throw new Error("yt-dlp");
            },
          }),
        /not in the recent chats/
      );
    });
  });
});
