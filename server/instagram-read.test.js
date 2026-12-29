import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertSafeInstagramPath,
  findInstagramMedia,
  INSTAGRAM_APP_ID,
  INSTAGRAM_USER_AGENT,
  recentMessages,
  threadMessages,
  instagramGroupName,
} from "./instagram-read.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  userId: "111",
  csrfToken: "csrf",
  cookie: "sessionid=sid; ds_user_id=111; csrftoken=csrf",
};

const since = "2026-12-17T20:00:00.000Z";
const sinceMs = Date.parse(since);

function us(ms) {
  return ms * 1000;
}

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body;
    },
  };
}

function image(url) {
  return { candidates: [{ url }] };
}

describe("instagram paths", () => {
  it("refuses seen urls and the inbox page", () => {
    assert.throws(() => assertSafeInstagramPath("/api/v1/direct_v2/threads/seen"), /seen/);
    assert.throws(
      () => assertSafeInstagramPath("https://i.instagram.com/api/v1/direct_v2/threads/1/items/2/seen/"),
      /seen/
    );
    assert.throws(() => assertSafeInstagramPath("/direct/inbox"), /inbox page/);
    assert.throws(() => assertSafeInstagramPath("https://www.instagram.com/direct/inbox/"), /inbox page/);
    assert.throws(() => assertSafeInstagramPath("https://www.instagram.com/direct/inbox/?hl=en"), /inbox page/);
    assert.throws(() => assertSafeInstagramPath("https://www.instagram.com/direct/t/123/"), /Instagram page/);
    assert.equal(assertSafeInstagramPath("/api/v1/direct_v2/inbox/"), "/api/v1/direct_v2/inbox/");
    assert.equal(
      assertSafeInstagramPath("https://i.instagram.com/api/v1/direct_v2/threads/55/?limit=20"),
      "/api/v1/direct_v2/threads/55/"
    );
    assert.equal(
      assertSafeInstagramPath("/api/v1/direct_v2/threads/broadcast/text/"),
      "/api/v1/direct_v2/threads/broadcast/text/"
    );
  });
});

function inboxBody() {
  return {
    status: "ok",
    inbox: {
      threads: [
        {
          thread_id: "old",
          is_group: false,
          last_activity_at: us(sinceMs - 10000),
          users: [{ pk: 222, username: "bee" }],
          items: [
            {
              item_id: "stale",
              user_id: 222,
              timestamp: us(sinceMs - 10000),
              item_type: "text",
              text: "stale",
            },
          ],
        },
        {
          thread_id: "111222",
          is_group: false,
          thread_title: "Bee Name",
          last_activity_at: us(sinceMs + 12000),
          users: [{ pk: 222, username: "bee" }],
          items: [
            {
              item_id: "m12",
              user_id: 222,
              timestamp: us(sinceMs + 11000),
              item_type: "media",
              text: "placeholder",
              media: {
                id: "1212",
                media_type: 1,
                image_versions2: image("https://cdn.example/plain.jpg"),
              },
            },
            {
              item_id: "m11",
              user_id: 222,
              timestamp: us(sinceMs + 10000),
              item_type: "media_share",
              media_share: {
                pk: "3131",
                media_type: 1,
                user: { username: "still" },
                caption: { text: "one" },
                image_versions2: image("https://cdn.example/one.jpg"),
              },
            },
            {
              item_id: "m10",
              user_id: 222,
              timestamp: us(sinceMs + 9000),
              item_type: "xma_media_share",
              xma_media_share: {
                pk: "4242",
                header_title_text: "xmauser",
                title: "xma cap",
                preview_url: "https://cdn.example/xma.jpg",
                playable_url: "https://cdn.example/xma.mp4",
                target_url: "https://www.instagram.com/reel/ABC123/",
              },
            },
            {
              item_id: "m9",
              user_id: 222,
              timestamp: us(sinceMs + 8000),
              item_type: "text",
              text: "placeholder",
            },
            {
              item_id: "m8",
              user_id: 222,
              timestamp: us(sinceMs + 7000),
              item_type: "clip",
              clip: {
                clip: {
                  pk: "888",
                  media_type: 2,
                  product_type: "clips",
                  user: { username: "clipper" },
                  caption: { text: "clip cap" },
                  image_versions2: image("https://cdn.example/c.jpg"),
                  video_versions: [{ url: "https://cdn.example/c.mp4" }],
                },
              },
            },
            {
              item_id: "m7",
              user_id: 222,
              timestamp: us(sinceMs + 6000),
              item_type: "media_share",
              media_share: {
                pk: "777",
                media_type: 8,
                product_type: "carousel_container",
                user: { username: "album" },
                caption: { text: "trip" },
                image_versions2: image("https://cdn.example/a.jpg"),
                carousel_media: [
                  { media_type: 1, image_versions2: image("https://cdn.example/a.jpg") },
                  {
                    media_type: 2,
                    video_versions: [{ url: "https://cdn.example/b.mp4" }],
                    image_versions2: image("https://cdn.example/b.jpg"),
                  },
                ],
              },
            },
            {
              item_id: "m6",
              user_id: 222,
              timestamp: us(sinceMs + 5000),
              item_type: "media_share",
              media_share: {
                pk: "555",
                media_type: 2,
                product_type: "clips",
                user: { username: "reelguy" },
                caption: { text: "watch this" },
                image_versions2: image("https://cdn.example/cover.jpg"),
                video_versions: [{ url: "https://cdn.example/v.mp4" }],
              },
            },
            {
              item_id: "m5",
              user_id: 222,
              timestamp: us(sinceMs + 4000),
              item_type: "media",
              media: {
                id: "999",
                media_type: 1,
                image_versions2: image("https://cdn.example/pic.jpg"),
                caption: { text: "look" },
              },
            },
            {
              item_id: "m4",
              user_id: 222,
              timestamp: us(sinceMs + 3000),
              item_type: "raven_media",
              visual_media: {
                view_mode: "once",
                media: {
                  image_versions2: image("https://cdn.example/once-secret.jpg"),
                  video_versions: [{ url: "https://cdn.example/once-secret.mp4" }],
                },
              },
            },
            {
              item_id: "m3",
              user_id: 222,
              timestamp: us(sinceMs + 2000),
              item_type: "placeholder",
              text: "placeholder",
              placeholder: { message: "Photo" },
              media: {
                media_type: 1,
                image_versions2: image("https://cdn.example/not-a-photo.jpg"),
              },
            },
            {
              item_id: "m2",
              user_id: 111,
              timestamp: us(sinceMs + 1000),
              item_type: "text",
              text: "yo",
            },
            {
              item_id: "m1",
              user_id: 222,
              timestamp: us(sinceMs),
              item_type: "text",
              text: "hi",
            },
            {
              item_id: "ancient",
              user_id: 222,
              timestamp: us(sinceMs - 5000),
              item_type: "text",
              text: "ancient",
            },
          ],
        },
        {
          thread_id: "999",
          is_group: true,
          thread_title: "Team",
          last_activity_at: us(sinceMs + 12000),
          users: [
            { pk: 333, username: "cee" },
            { pk: 111, username: "yan" },
          ],
          items: [
            {
              item_id: "g1",
              user_id: 333,
              timestamp: us(sinceMs + 12000),
              item_type: "text",
              text: "room",
            },
          ],
        },
      ],
    },
  };
}

function watchFetch(routes) {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = [];
  const fetchImpl = async (url, init) => {
    const href = String(url);
    calls.push({ url: href, init });
    assertSafeInstagramPath(href);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers["X-IG-App-ID"], INSTAGRAM_APP_ID);
    assert.equal(init.headers["X-CSRFToken"], session.csrfToken);
    assert.equal(init.headers.Cookie, session.cookie);
    assert.equal(init.headers["User-Agent"], INSTAGRAM_USER_AGENT);
    const path = new URL(href).pathname;
    if (!routes[path]) throw new Error(`unexpected ${href}`);
    return jsonResponse(routes[path]);
  };
  return {
    calls,
    fetch: fetchImpl,
    check() {
      assert.ok(calls.length > 0);
      for (const call of calls) {
        const url = new URL(call.url);
        assert.equal(url.hostname, "i.instagram.com");
        assert.doesNotThrow(() => assertSafeInstagramPath(call.url));
        assert.equal(/\/seen(?:\/|$)/i.test(url.pathname), false);
        assert.equal(/\/direct\/inbox(?:\/|$)/i.test(url.pathname), false);
        assert.doesNotMatch(call.url, /cdn\.example/);
        assert.doesNotMatch(call.url, /once-secret/);
        const limit = Number(url.searchParams.get("limit") || url.searchParams.get("thread_message_limit"));
        if (url.pathname.endsWith("/inbox/")) {
          const threadLimit = Number(url.searchParams.get("thread_message_limit"));
          const inboxLimit = Number(url.searchParams.get("limit"));
          assert.ok(inboxLimit > 0 && inboxLimit <= 20);
          assert.ok(threadLimit > 0 && threadLimit <= 20);
        } else {
          assert.ok(limit > 0 && limit <= 20);
        }
      }
    },
  };
}

function assertRow(row) {
  for (const key of [
    "id",
    "at",
    "text",
    "fromMe",
    "handle",
    "senderId",
    "chatId",
    "chat",
    "group",
    "threadId",
    "media",
    "mediaLines",
  ]) {
    assert.equal(Object.hasOwn(row, key), true);
  }
  assert.match(row.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof row.fromMe, "boolean");
  assert.equal(typeof row.group, "boolean");
  assert.ok(Array.isArray(row.mediaLines));
  assert.ok(row.mediaLines.length <= 2);
  if (row.media) {
    assert.ok(["video", "photos", "photo", "view-once"].includes(row.media.kind));
    assert.equal(typeof row.media.caption, "string");
    assert.equal(typeof row.media.author, "string");
    assert.equal(typeof row.media.itemId, "string");
    assert.equal(typeof row.media.coverUrl, "string");
    assert.ok(Array.isArray(row.media.urls));
    assert.ok(row.mediaLines.length === 1 || row.mediaLines.length === 2);
  } else {
    assert.equal(row.media, null);
    assert.deepEqual(row.mediaLines, []);
  }
}

describe("instagram group names", () => {
  it("does not take the members for a name", () => {
    const users = [{ username: "alex.runs", full_name: "Alex Example" }, { username: "jordan" }];
    const name = (thread_title, extra) => instagramGroupName({ thread_title, users, ...extra });
    assert.equal(name("Book Club"), "Book Club");
    assert.equal(name("Food, Friends"), "Food, Friends");
    assert.equal(name(""), "");
    assert.equal(name("alex.runs, jordan"), "");
    assert.equal(name("Alex, Jordan and 3 others"), "");
    assert.equal(name("Someone", { named: false }), "");
  });
});

describe("instagram read", () => {
  it("reads inbox rows and leaves view-once media closed", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("live network");
    };
    const watcher = watchFetch({
      "/api/v1/direct_v2/inbox/": inboxBody(),
    });
    try {
      const rows = await recentMessages({
        since,
        limit: 20,
        session,
        fetch: watcher.fetch,
      });
      watcher.check();
      assert.equal(watcher.calls.length, 1);
      assert.deepEqual(
        rows.map((row) => row.id),
        ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11", "m12", "g1"]
      );
      for (const row of rows) assertRow(row);

      const hi = rows[0];
      assert.equal(hi.at, since);
      assert.equal(hi.text, "hi");
      assert.equal(hi.fromMe, false);
      assert.equal(hi.handle, "bee");
      assert.equal(hi.senderId, "222");
      assert.equal(hi.chatId, "111222");
      assert.equal(hi.threadId, "111222");
      assert.equal(hi.chat, "bee");
      assert.equal(hi.group, false);

      const mine = rows[1];
      assert.equal(mine.text, "yo");
      assert.equal(mine.fromMe, true);
      assert.equal(mine.senderId, "111");
      assert.equal(mine.handle, "");

      const placeholder = rows[2];
      assert.equal(placeholder.text, "Photo");
      assert.equal(placeholder.media, null);
      assert.equal(JSON.stringify(placeholder).includes("not-a-photo"), false);

      const once = rows[3];
      assert.equal(once.media.kind, "view-once");
      assert.deepEqual(once.media.urls, []);
      assert.equal(once.media.coverUrl, "");
      assert.deepEqual(once.mediaLines, ["View once"]);
      assert.equal(JSON.stringify(once).includes("once-secret"), false);

      const photo = rows[4];
      assert.equal(photo.media.kind, "photo");
      assert.equal(photo.media.caption, "look");
      assert.equal(photo.media.itemId, "999");
      assert.deepEqual(photo.media.urls, ["https://cdn.example/pic.jpg"]);
      assert.equal(photo.media.coverUrl, "https://cdn.example/pic.jpg");
      assert.deepEqual(photo.mediaLines, ["Photo", "look"]);

      const video = rows[5];
      assert.equal(video.media.kind, "video");
      assert.equal(video.media.author, "reelguy");
      assert.equal(video.media.itemId, "555");
      assert.equal(video.media.coverUrl, "https://cdn.example/cover.jpg");
      assert.deepEqual(video.media.urls, ["https://cdn.example/v.mp4"]);
      assert.deepEqual(video.mediaLines, ["Video from reelguy [item 555]", "watch this"]);

      const album = rows[6];
      assert.equal(album.media.kind, "photos");
      assert.deepEqual(album.media.urls, ["https://cdn.example/a.jpg", "https://cdn.example/b.mp4"]);
      assert.deepEqual(album.mediaLines, ["Photo post from album [item 777]", "trip"]);

      const clip = rows[7];
      assert.equal(clip.media.kind, "video");
      assert.deepEqual(clip.mediaLines, ["Video from clipper [item 888]", "clip cap"]);

      const word = rows[8];
      assert.equal(word.text, "placeholder");
      assert.equal(word.media, null);

      const xma = rows[9];
      assert.equal(xma.media.kind, "video");
      assert.equal(xma.media.author, "xmauser");
      assert.equal(xma.media.itemId, "4242");
      assert.deepEqual(xma.mediaLines, ["Video from xmauser [item 4242]", "xma cap"]);

      const still = rows[10];
      assert.equal(still.media.kind, "photos");
      assert.deepEqual(still.mediaLines, ["Photo post from still [item 3131]", "one"]);

      const plain = rows[11];
      assert.equal(plain.media.kind, "photo");
      assert.equal(plain.media.caption, "");
      assert.deepEqual(plain.mediaLines, ["Photo"]);
      assert.equal(plain.text, "");

      const room = rows[12];
      assert.equal(room.text, "room");
      assert.equal(room.chat, "Team");
      assert.equal(room.group, true);
      assert.equal(room.handle, "cee");
      assert.equal(room.fromMe, false);
      assert.equal(room.chatId, "999");
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("rejects a bad since and skips the network when limit is zero", async () => {
    let called = false;
    const fetchImpl = () => {
      called = true;
      throw new Error("called");
    };
    await assert.rejects(
      () => recentMessages({ since: "nope", session, fetch: fetchImpl }),
      /since is not a time/
    );
    assert.equal(called, false);
    const none = await recentMessages({ limit: 0, session, fetch: fetchImpl });
    assert.deepEqual(none, []);
    assert.equal(called, false);
  });

  it("loads one thread", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("live network");
    };
    const watcher = watchFetch({
      "/api/v1/direct_v2/threads/111222/": {
        status: "ok",
        thread: {
          thread_id: "111222",
          is_group: false,
          users: [{ pk: 222, username: "bee" }],
          items: [
            {
              item_id: "t1",
              user_id: 222,
              timestamp: us(sinceMs),
              item_type: "text",
              text: "thread",
            },
            {
              item_id: "t2",
              user_id: 222,
              timestamp: us(sinceMs + 1000),
              item_type: "reel_share",
              reel_share: {
                media: {
                  pk: "654",
                  media_type: 2,
                  user: { username: "reel" },
                  caption: { text: "shared reel" },
                  video_versions: [{ url: "https://cdn.example/reel.mp4" }],
                  image_versions2: image("https://cdn.example/reel.jpg"),
                },
              },
            },
          ],
        },
      },
    });
    try {
      const rows = await threadMessages({
        threadId: "111222",
        limit: 10,
        session,
        fetch: watcher.fetch,
      });
      watcher.check();
      assert.equal(watcher.calls.length, 1);
      assert.equal(new URL(watcher.calls[0].url).pathname, "/api/v1/direct_v2/threads/111222/");
      assert.deepEqual(
        rows.map((row) => row.id),
        ["t1", "t2"]
      );
      assert.equal(rows[0].text, "thread");
      assert.equal(rows[0].chat, "bee");
      assert.equal(rows[1].media.kind, "video");
      assert.deepEqual(rows[1].mediaLines, ["Video from reel [item 654]", "shared reel"]);
      await assert.rejects(
        () => threadMessages({ threadId: "", session, fetch: watcher.fetch }),
        /threadId is required/
      );
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("finds media in the recent inbox", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("live network");
    };
    const body = {
      status: "ok",
      inbox: {
        threads: [
          {
            thread_id: "111222",
            is_group: false,
            users: [{ pk: 222, username: "bee" }],
            items: [
              {
                item_id: "text-1",
                user_id: 222,
                timestamp: us(sinceMs),
                item_type: "text",
                text: "hi",
              },
              {
                item_id: "media-1",
                user_id: 222,
                timestamp: us(sinceMs + 1000),
                item_type: "media_share",
                media_share: {
                  pk: "555",
                  media_type: 2,
                  user: { username: "reelguy" },
                  caption: { text: "watch this" },
                  video_versions: [{ url: "https://cdn.example/v.mp4" }],
                  image_versions2: image("https://cdn.example/cover.jpg"),
                },
              },
              {
                item_id: "once-1",
                user_id: 222,
                timestamp: us(sinceMs + 2000),
                item_type: "media",
                view_once: true,
                media: {
                  id: "hide",
                  media_type: 1,
                  image_versions2: image("https://cdn.example/once-secret.jpg"),
                },
              },
            ],
          },
        ],
      },
    };
    try {
      let calls = 0;
      const idle = await findInstagramMedia({
        session,
        fetch: () => {
          calls += 1;
        },
      });
      assert.equal(idle, null);
      assert.equal(calls, 0);

      const watcher = watchFetch({
        "/api/v1/direct_v2/inbox/": body,
      });
      const byItem = await findInstagramMedia({
        itemId: "555",
        session,
        fetch: watcher.fetch,
      });
      assert.equal(byItem.messageId, "media-1");
      assert.equal(byItem.kind, "video");
      assert.equal(byItem.author, "reelguy");
      assert.deepEqual(byItem.urls, ["https://cdn.example/v.mp4"]);

      const byMessage = await findInstagramMedia({
        messageId: "media-1",
        session,
        fetch: watcher.fetch,
      });
      assert.equal(byMessage.itemId, "555");
      assert.equal(byMessage.messageId, "media-1");

      const once = await findInstagramMedia({
        messageId: "once-1",
        session,
        fetch: watcher.fetch,
      });
      assert.equal(once.kind, "view-once");
      assert.deepEqual(once.urls, []);
      assert.equal(once.coverUrl, "");
      assert.equal(JSON.stringify(once).includes("once-secret"), false);

      const missing = await findInstagramMedia({
        itemId: "nope",
        session,
        fetch: watcher.fetch,
      });
      assert.equal(missing, null);
      const textHit = await findInstagramMedia({
        messageId: "text-1",
        session,
        fetch: watcher.fetch,
      });
      assert.equal(textHit, null);
      watcher.check();
      for (const call of watcher.calls) {
        assert.equal(new URL(call.url).pathname, "/api/v1/direct_v2/inbox/");
      }
    } finally {
      globalThis.fetch = previous;
    }
  });
});
