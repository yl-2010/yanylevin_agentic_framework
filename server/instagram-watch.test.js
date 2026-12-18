import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchInstagram } from "./instagram-watch.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  userId: "111",
  csrfToken: "csrf",
  cookie: "sessionid=sid",
};

const bytes = (list) => ({
  ok: true,
  status: 200,
  async arrayBuffer() {
    return Uint8Array.from(list).buffer;
  },
});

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

describe("instagram watch", () => {
  it("saves a cover and frames for a video without calling the network itself", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    const itemId = "482584233761418119";
    const dir = join(root, itemId);
    /** @type {string[][]} */
    const calls = [];
    const fetched = [];
    try {
      await offline(async () => {
        const text = await watchInstagram(["node", "instagram-watch.js", "--item", itemId], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId,
            coverUrl: "https://cdn.example/cover.jpg",
            urls: ["https://cdn.example/cover.jpg"],
            messageId: "50",
          }),
          fetch: async (url, init) => {
            fetched.push([String(url), init?.headers?.Cookie]);
            return bytes([1, 2, 3]);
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
        assert.equal(calls[0][1].at(-1), "https://www.instagram.com/reel/aye83DjauH/");
        assert.equal(calls[1][0], "/opt/homebrew/bin/ffmpeg");
        assert.ok(calls[1][1].includes("-frames:v"));
        assert.ok(calls[1][1].includes("6"));
        assert.equal(JSON.stringify(calls).includes("seen"), false);
        assert.equal(dir.startsWith(tmpdir()), true);
        assert.equal(dir.includes("/github/yanylevin/"), false);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the reel page url from the graphql share", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    /** @type {string[][]} */
    const calls = [];
    try {
      await offline(async () => {
        await watchInstagram(["node", "instagram-watch.js", "--item", "4001152955888343417"], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "video",
            author: "clipper",
            caption: "",
            itemId: "4001152955888343417",
            pageUrl: "https://www.instagram.com/reel/DeG82oTupl5",
            coverUrl: "https://scontent.cdninstagram.com/v/cover.jpg",
            urls: [],
            messageId: "reel-1",
          }),
          fetch: async (url) => {
            assert.equal(String(url), "https://scontent.cdninstagram.com/v/cover.jpg");
            return bytes([9]);
          },
          execFile: async (cmd, args) => {
            calls.push([cmd, args]);
            if (cmd === "yt-dlp") return;
            throw new Error(`unexpected ${cmd}`);
          },
        });
        assert.equal(calls[0][1].at(-1), "https://www.instagram.com/reel/DeG82oTupl5/");
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses a shortcode item id as the public reel url", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    /** @type {string[][]} */
    const calls = [];
    try {
      await offline(async () => {
        await watchInstagram(["node", "instagram-watch.js", "--item", "Chunk8-jurw"], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId: "Chunk8-jurw",
            coverUrl: "",
            urls: [],
            messageId: "50",
          }),
          fetch: async () => {
            throw new Error("no cover");
          },
          execFile: async (cmd, args) => {
            calls.push([cmd, args]);
            throw new Error("yt-dlp failed");
          },
        });
        assert.equal(calls[0][0], "yt-dlp");
        assert.ok(calls[0][1].includes("https://www.instagram.com/reel/Chunk8-jurw/"));
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the cover when the video download fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    /** @type {string[]} */
    const calls = [];
    try {
      await offline(async () => {
        const text = await watchInstagram(["node", "instagram-watch.js", "--item", "7123"], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId: "7123",
            coverUrl: "https://cdn.example/cover.jpg",
            messageId: "50",
          }),
          fetch: async () => bytes([9]),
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
        assert.equal((await readFile(lines[2])).length > 0, true);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("says when no picture or frames were saved", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    try {
      await offline(async () => {
        const text = await watchInstagram(["node", "instagram-watch.js", "--item", "7123"], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "video",
            author: "Ada",
            caption: "cap",
            itemId: "7123",
            coverUrl: "https://cdn.example/cover.jpg",
            messageId: "50",
          }),
          fetch: async () => ({
            ok: false,
            status: 404,
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          }),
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
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    /** @type {string[]} */
    const calls = [];
    /** @type {string[]} */
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      return bytes([4]);
    };
    const execFile = async (cmd) => {
      calls.push(cmd);
      throw new Error("yt-dlp should not run");
    };
    try {
      await offline(async () => {
        const post = await watchInstagram(["node", "instagram-watch.js", "--item", "88"], {
          session,
          root,
          findInstagramMedia: async (opts) => {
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
        const photo = await watchInstagram(["node", "instagram-watch.js", "--message", "52"], {
          session,
          root,
          findInstagramMedia: async (opts) => {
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
        assert.equal(root.startsWith(tmpdir()), true);
        assert.equal(root.includes("/github/yanylevin/"), false);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not open a view-once photo", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    const fetched = [];
    const calls = [];
    const fetch = async (url) => {
      fetched.push(String(url));
      throw new Error("should not fetch");
    };
    const execFile = async (cmd) => {
      calls.push(cmd);
      throw new Error("should not run");
    };
    try {
      await offline(async () => {
        const named = await watchInstagram(["node", "instagram-watch.js", "--message", "once-1"], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "view-once",
            author: "Ada",
            caption: "secret",
            itemId: "9",
            coverUrl: "https://cdn.example/once.jpg",
            urls: ["https://cdn.example/once.jpg"],
            messageId: "once-1",
          }),
          fetch,
          execFile,
        });
        const plain = await watchInstagram(["node", "instagram-watch.js", "--message", "once-2"], {
          session,
          root,
          findInstagramMedia: async () => ({
            kind: "view_once",
            author: "",
            caption: "",
            itemId: "",
            coverUrl: "https://cdn.example/once.jpg",
            urls: ["https://cdn.example/once.jpg"],
            messageId: "once-2",
          }),
          fetch,
          execFile,
        });
        assert.equal(named, "View once from Ada was not opened.");
        assert.equal(plain, "View once was not opened.");
        assert.equal(named.includes("\n"), false);
        assert.deepEqual(fetched, []);
        assert.deepEqual(calls, []);
        assert.deepEqual(await readdir(root), []);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a seen url before any download", async () => {
    const root = await mkdtemp(join(tmpdir(), "ig-watch-"));
    const fetched = [];
    const calls = [];
    try {
      await offline(async () => {
        await assert.rejects(
          () =>
            watchInstagram(["node", "instagram-watch.js", "--item", "555"], {
              session,
              root,
              findInstagramMedia: async () => ({
                kind: "photo",
                author: "Ada",
                caption: "nope",
                itemId: "555",
                coverUrl: "https://cdn.example/api/v1/direct_v2/threads/%73een/pic.jpg",
                urls: ["https://i.instagram.com/api/v1/direct_v2/threads/1/items/2/seen/"],
                messageId: "9",
              }),
              fetch: async (url) => {
                fetched.push(String(url));
                throw new Error("should not fetch");
              },
              execFile: async (cmd) => {
                calls.push(cmd);
                throw new Error("should not run");
              },
            }),
          /seen/
        );
        await assert.rejects(
          () =>
            watchInstagram(["node", "instagram-watch.js", "--message", "9"], {
              session,
              root,
              findInstagramMedia: async () => ({
                kind: "photo",
                author: "",
                caption: "",
                itemId: "",
                coverUrl: "https://www.instagram.com/direct/inbox/",
                urls: ["https://cdn.example/ok.jpg"],
                messageId: "9",
              }),
              fetch: async (url) => {
                fetched.push(String(url));
                return bytes([1]);
              },
              execFile: async () => {
                throw new Error("yt-dlp should not run");
              },
            }),
          /inbox page/
        );
        assert.deepEqual(fetched, []);
        assert.deepEqual(calls, []);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires an id and a recent chat", async () => {
    await offline(async () => {
      await assert.rejects(
        () => watchInstagram(["node", "instagram-watch.js"], { session, findInstagramMedia: async () => null }),
        /pass --item/
      );
      await assert.rejects(
        () =>
          watchInstagram(["node", "instagram-watch.js", "--item", "nope"], {
            session,
            findInstagramMedia: async () => null,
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
