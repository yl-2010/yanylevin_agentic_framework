import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createVerify } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  TICKET_GUARD_KEYS,
  USER_AGENT,
  assertSafeTikTokPath,
  buildInboxRequest,
  buildSendRequest,
  buildThreadRequest,
  decodeProtobuf,
  encodeBytes,
  encodeString,
  encodeVarintField,
  fieldBytesList,
  fieldScalar,
  mediaFromParsed,
  metadataPairs,
  parseInboxResponse,
  parseSendResponse,
  parseThreadResponse,
  photoFromPrivateImage,
  tiktokPost,
} from "./tiktok-wire.js";

const session = {
  ok: true,
  sessionId: "sid",
  uid: "111",
  deviceId: "222",
  msToken: "ms",
  verifyFp: "fp",
  cookie: "sessionid=sid; msToken=ms; s_v_web_id=fp",
  base: "https://im-api.tiktok.com",
};

function metadataOf(body) {
  return fieldBytesList(decodeProtobuf(body), 15).map((raw) => {
    const kv = decodeProtobuf(raw);
    return [fieldScalar(kv, 1), fieldScalar(kv, 2)];
  });
}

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

describe("tiktok wire", () => {
  it("roundtrips varints, including the inbox command numbers", () => {
    for (const n of [0, 127, 128, 203, 10002, 10006, 2 ** 32]) {
      const fields = decodeProtobuf(encodeVarintField(1, n));
      assert.equal(fieldScalar(fields, 1), String(n));
    }
    assert.throws(() => decodeProtobuf(Buffer.from([0x80])), /truncated varint/);
  });

  it("refuses the messages page, mark_read, and typing", async () => {
    const blocked = [
      "/messages",
      "/messages/",
      "https://www.tiktok.com/messages",
      "https://www.tiktok.com/messages?lang=en",
      "/v3/conversation/mark_read",
      "https://im-api.tiktok.com/v1/conversation/mark_read",
      "/v1/client/input_status",
    ];
    for (const path of blocked) {
      assert.throws(() => assertSafeTikTokPath(path), /not allowed/);
    }
    assert.doesNotThrow(() => assertSafeTikTokPath("/v1/message/send"));
    assert.doesNotThrow(() => assertSafeTikTokPath("/v2/message/get_by_user_init"));
    assert.doesNotThrow(() =>
      assertSafeTikTokPath("https://www.tiktok.com/tiktok/v1/im/user/profile/?aid=1988")
    );

    let called = false;
    await assert.rejects(
      () =>
        tiktokPost(session, "/v1/conversation/mark_read", Buffer.alloc(0), {
          fetch: () => {
            called = true;
          },
        }),
      /not allowed/
    );
    await assert.rejects(
      () =>
        tiktokPost(session, "https://www.tiktok.com/messages", Buffer.alloc(0), {
          fetch: () => {
            called = true;
          },
        }),
      /not allowed/
    );
    assert.equal(called, false);
  });

  it("keeps read and send off those paths", async () => {
    const read = await readFile(new URL("./tiktok-read.js", import.meta.url), "utf8");
    const send = await readFile(new URL("./tiktok-send.js", import.meta.url), "utf8");
    for (const src of [read, send]) {
      assert.doesNotMatch(src, /mark_read/);
      assert.doesNotMatch(src, /input_status/);
      assert.doesNotMatch(src, /tiktok\.com\/messages/);
    }
  });

  it("retries a dropped inbox socket and does not retry a send", async () => {
    let reads = 0;
    const bytes = await tiktokPost(session, "/v2/message/get_by_user_init", Buffer.from([1]), {
      fetch: async () => {
        reads += 1;
        if (reads === 1) {
          const err = new TypeError("fetch failed");
          err.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
          throw err;
        }
        return pb(Buffer.from("ok"));
      },
    });
    assert.equal(reads, 2);
    assert.equal(bytes.toString(), "ok");

    let sends = 0;
    await assert.rejects(
      () =>
        tiktokPost(session, "/v1/message/send", Buffer.from([1]), {
          fetch: async () => {
            sends += 1;
            const err = new TypeError("fetch failed");
            err.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
            throw err;
          },
        }),
      /fetch failed/
    );
    assert.equal(sends, 1);
  });

  it("posts protobuf with the web query and a short X-Bogus", async () => {
    /** @type {{ url: string, init: RequestInit }[]} */
    const seen = [];
    await tiktokPost(session, "/v2/message/get_by_user_init", Buffer.from([1, 2, 3]), {
      fetch: async (url, init) => {
        seen.push({ url: String(url), init });
        return pb(Buffer.alloc(0));
      },
    });
    const url = new URL(seen[0].url);
    assert.equal(url.origin + url.pathname, "https://im-api.tiktok.com/v2/message/get_by_user_init");
    assert.deepEqual(
      [...url.searchParams.keys()],
      ["aid", "version_code", "app_name", "device_platform", "msToken", "X-Bogus"]
    );
    assert.equal(url.searchParams.get("aid"), "1988");
    assert.equal(url.searchParams.get("version_code"), "1.0.0");
    assert.equal(url.searchParams.get("app_name"), "tiktok_web");
    assert.equal(url.searchParams.get("device_platform"), "web_pc");
    assert.equal(url.searchParams.get("msToken"), "ms");
    assert.match(url.searchParams.get("X-Bogus") || "", /^[A-Za-z0-9\-_]{22,24}$/);
    assert.equal(seen[0].init.method, "POST");
    const headers = seen[0].init.headers;
    assert.equal(headers.Accept, "application/x-protobuf");
    assert.equal(headers["Content-Type"], "application/x-protobuf");
    assert.equal(headers.Origin, "https://www.tiktok.com");
    assert.equal(headers.Referer, "https://www.tiktok.com/");
    assert.equal(headers.Cookie, session.cookie);
    assert.equal(headers["User-Agent"], USER_AGENT);
  });

  it("writes inbox metadata in order, with the page hidden", () => {
    const pairs = metadataPairs(session);
    assert.deepEqual(
      pairs.map(([key]) => key),
      [
        "aid",
        "app_name",
        "channel",
        "device_platform",
        "device_id",
        "region",
        "priority_region",
        "os",
        "referer",
        "root_referer",
        "cookie_enabled",
        "screen_width",
        "screen_height",
        "browser_language",
        "browser_platform",
        "browser_name",
        "browser_version",
        "browser_online",
        "verifyFp",
        "app_language",
        "webcast_language",
        "tz_name",
        "is_page_visible",
        "focus_state",
        "is_fullscreen",
        "history_len",
        "user_is_login",
        "data_collection_enabled",
        "from_appID",
        "locale",
        "user_agent",
        "Web-Sdk-Ms-Token",
      ]
    );
    const value = Object.fromEntries(pairs);
    assert.equal(value.aid, "1988");
    assert.equal(value.device_id, "222");
    assert.equal(value.referer, "https://www.tiktok.com/");
    assert.equal(value.root_referer, "");
    assert.equal(value.screen_width, "1800");
    assert.equal(value.screen_height, "1169");
    assert.equal(value.browser_version, USER_AGENT);
    assert.equal(value.user_agent, USER_AGENT);
    assert.equal(value.is_page_visible, "false");
    assert.equal(value.focus_state, "false");
    assert.equal(value.verifyFp, "fp");
    assert.equal(value["Web-Sdk-Ms-Token"], "ms");
    assert.equal(value.tz_name, "America/Los_Angeles");

    const bare = metadataPairs({ deviceId: "222" });
    const bareKeys = bare.map(([key]) => key);
    assert.equal(bareKeys.includes("verifyFp"), false);
    assert.equal(bareKeys.includes("Web-Sdk-Ms-Token"), false);
    assert.equal(bareKeys.at(-1), "user_agent");
  });

  it("encodes both inbox lists and a thread page", () => {
    const group = buildInboxRequest(session, 10002);
    const direct = buildInboxRequest(session, 10006);
    assert.equal(group.path, "/v2/message/get_by_user_init");
    const groupTop = decodeProtobuf(group.body);
    const directTop = decodeProtobuf(direct.body);
    assert.equal(fieldScalar(groupTop, 1), "203");
    assert.equal(fieldScalar(groupTop, 2), "10002");
    assert.equal(fieldScalar(groupTop, 6), "1");
    assert.equal(fieldScalar(directTop, 2), "10006");
    assert.equal(fieldScalar(directTop, 6), "0");
    for (const top of [groupTop, directTop]) {
      assert.equal(fieldScalar(top, 3), "1.6.0");
      assert.equal(fieldBytesList(top, 4).length, 1);
      assert.equal(fieldBytesList(top, 4)[0].length, 0);
      assert.equal(fieldScalar(top, 5), "3");
      assert.equal(fieldScalar(top, 7), "");
      assert.equal(fieldScalar(top, 9), "222");
      assert.equal(fieldScalar(top, 11), "web");
      assert.equal(fieldScalar(top, 18), "1");
      const payload = decodeProtobuf(fieldBytesList(top, 8)[0]);
      const list = decodeProtobuf(fieldBytesList(payload, 203)[0]);
      assert.deepEqual([...list.keys()], [1]);
      assert.equal(fieldScalar(list, 1), "0");
    }
    const hidden = Object.fromEntries(metadataOf(group.body));
    assert.equal(hidden.is_page_visible, "false");
    assert.equal(hidden.focus_state, "false");

    const thread = buildThreadRequest(session, {
      conversationId: "0:1:111:222",
      sourceId: "10",
      limit: 40,
    });
    assert.equal(thread.path, "/v1/message/get_by_conversation");
    const top = decodeProtobuf(thread.body);
    assert.equal(fieldScalar(top, 1), "301");
    assert.equal(fieldScalar(top, 2), "1");
    assert.equal(fieldBytesList(top, 9).length, 0);
    assert.equal(fieldScalar(top, 11), "web");
    const query = decodeProtobuf(
      fieldBytesList(decodeProtobuf(fieldBytesList(top, 8)[0]), 301)[0]
    );
    assert.equal(fieldScalar(query, 1), "0:1:111:222");
    assert.equal(fieldScalar(query, 2), "1");
    assert.equal(fieldScalar(query, 3), "10");
    assert.equal(fieldScalar(query, 4), "1");
    assert.equal(fieldScalar(query, 5), "0");
    assert.equal(fieldScalar(query, 6), "40");
    assert.equal(Object.fromEntries(metadataOf(thread.body)).device_id, "222");
  });

  it("signs a send with a fresh P-256 DPoP key and five guard keys", () => {
    const built = buildSendRequest(session, {
      chatId: "0:1:111:222",
      sourceId: "10",
      text: "hello",
      group: false,
    });
    const group = buildSendRequest(session, {
      chatId: "888",
      sourceId: "12",
      text: "hello",
      group: true,
    });
    const top = decodeProtobuf(built.body);
    assert.equal(fieldScalar(top, 1), "100");
    assert.equal(fieldScalar(top, 2), "10009");
    assert.equal(fieldScalar(top, 6), "0");
    assert.equal(fieldScalar(decodeProtobuf(group.body), 2), "10014");
    assert.equal(fieldScalar(decodeProtobuf(group.body), 6), "1");

    const body = decodeProtobuf(fieldBytesList(decodeProtobuf(fieldBytesList(top, 8)[0]), 100)[0]);
    assert.equal(fieldScalar(body, 1), "0:1:111:222");
    assert.equal(fieldScalar(body, 2), "1");
    assert.equal(fieldScalar(body, 3), "10");
    assert.deepEqual(JSON.parse(fieldScalar(body, 4)), { aweType: 0, text: "hello" });
    assert.equal(fieldScalar(body, 6), "7");
    assert.equal(fieldBytesList(body, 7).length, 1);
    assert.equal(fieldScalar(body, 7), "");
    assert.equal(fieldScalar(body, 8), built.clientMessageId);
    const tags = fieldBytesList(body, 5).map((raw) => {
      const tag = decodeProtobuf(raw);
      return [fieldScalar(tag, 1), fieldScalar(tag, 2)];
    });
    assert.deepEqual(tags, [
      ["s:mentioned_users", ""],
      ["s:client_message_id", built.clientMessageId],
    ]);
    assert.equal(fieldScalar(decodeProtobuf(fieldBytesList(decodeProtobuf(fieldBytesList(decodeProtobuf(group.body), 8)[0]), 100)[0]), 2), "2");

    const pairs = metadataOf(built.body);
    const keys = pairs.map(([key]) => key);
    const guardKeys = keys.filter((key) => key.startsWith("tt-ticket-guard"));
    assert.deepEqual(guardKeys, TICKET_GUARD_KEYS);
    const at = keys.indexOf(TICKET_GUARD_KEYS[0]);
    assert.equal(keys[at + TICKET_GUARD_KEYS.length], keys.at(-1));
    assert.equal(keys.at(-1), "Web-Sdk-Ms-Token");
    const guardValues = Object.fromEntries(pairs);
    assert.equal(guardValues["tt-ticket-guard-iteration-version"], "0");
    assert.equal(guardValues["tt-ticket-guard-version"], "2");
    assert.equal(guardValues["tt-ticket-guard-web-version"], "1");
    assert.equal(guardValues["tt-ticket-guard-public-key"], built.publicKey);
    assert.equal(guardValues["tt-ticket-guard-client-data"], "");
    assert.equal(guardValues.is_page_visible, "false");
    assert.equal(guardValues.focus_state, "false");

    const bare = buildSendRequest({ ...session, msToken: "", verifyFp: "" }, {
      chatId: "1",
      sourceId: "2",
      text: "x",
    });
    const bareKeys = metadataOf(bare.body).map(([key]) => key);
    const bareAt = bareKeys.indexOf(TICKET_GUARD_KEYS[0]);
    assert.equal(bareKeys[bareAt + TICKET_GUARD_KEYS.length], "user_agent");
    assert.equal(bareKeys.at(-1), "user_agent");

    const [h, p, s] = built.dpop.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    assert.equal(header.alg, "ES256");
    assert.equal(header.typ, "dpop+jwt");
    assert.equal(header.jwk.crv, "P-256");
    assert.equal(header.jwk.kty, "EC");
    assert.equal(payload.htm, "POST");
    assert.equal(payload.htu, "https://im-api.tiktok.com/v1/message/send");
    assert.equal(typeof payload.iat, "number");
    assert.match(payload.jti, /^[0-9a-f-]{36}$/i);
    const sig = Buffer.from(s, "base64url");
    assert.equal(sig.length, 64);
    const key = createPublicKey({ key: header.jwk, format: "jwk" });
    const verifier = createVerify("SHA256");
    verifier.update(`${h}.${p}`);
    assert.equal(verifier.verify({ key, dsaEncoding: "ieee-p1363" }, sig), true);
    const point = Buffer.from(built.publicKey, "base64");
    assert.equal(point.length, 65);
    assert.equal(point[0], 4);
    assert.deepEqual(point.subarray(1, 33), Buffer.from(header.jwk.x, "base64url"));
    assert.deepEqual(point.subarray(33), Buffer.from(header.jwk.y, "base64url"));
    assert.equal(built.headers["tt-ticket-guard-public-key"], built.publicKey);
    assert.equal(built.headers["tt-ticket-guard-iteration-version"], "0");
    assert.equal(built.headers["tt-ticket-guard-version"], "2");
    assert.equal(built.headers["tt-ticket-guard-web-version"], "1");
    assert.deepEqual(built.query, [
      ["ztca-version", "1"],
      ["ztca-dpop", built.dpop],
    ]);
  });

  it("parses inbox rows, thread text, and the send id", () => {
    const entry = Buffer.concat([
      encodeString(1, "0:1:111:222"),
      encodeVarintField(2, 1),
      encodeVarintField(3, 50),
      encodeVarintField(4, 1700000000000000n),
      encodeVarintField(5, 10),
      encodeVarintField(7, 222),
    ]);
    const detail = Buffer.concat([
      encodeString(1, "0:1:111:222"),
      encodeVarintField(2, 10),
      encodeVarintField(3, 1),
      encodeBytes(6, encodeBytes(1, encodeVarintField(1, 222))),
      encodeBytes(50, encodeString(5, "Ignored")),
    ]);
    const inbox = encodeBytes(
      6,
      encodeBytes(203, Buffer.concat([encodeBytes(1, entry), encodeBytes(2, detail)]))
    );
    const parsed = parseInboxResponse(inbox);
    assert.equal(parsed.entries[0].conversationId, "0:1:111:222");
    assert.equal(parsed.entries[0].type, 1);
    assert.equal(parsed.entries[0].lastMessageId, "50");
    assert.equal(parsed.entries[0].lastTsUs, 1700000000000000n);
    assert.equal(parsed.entries[0].sourceId, "10");
    assert.equal(parsed.entries[0].senderUid, "222");
    assert.deepEqual(parsed.details[0].members, ["222"]);
    assert.equal(parsed.details[0].title, "Ignored");

    function threadEntry(id, text, aweType, tags = []) {
      const parts = [
        encodeString(1, "0:1:111:222"),
        encodeVarintField(3, id),
        encodeVarintField(4, 10),
        encodeVarintField(7, 222),
        encodeBytes(8, Buffer.from(JSON.stringify({ aweType, text }))),
      ];
      for (const [key, value] of tags) {
        parts.push(
          encodeBytes(9, Buffer.concat([encodeString(1, key), encodeBytes(2, Buffer.from(value))]))
        );
      }
      return Buffer.concat(parts);
    }
    const thread = encodeBytes(
      6,
      encodeBytes(
        301,
        Buffer.concat(
          [
            threadEntry(1, "keep", 0),
            threadEntry(2, "gone", 0, [["s:is_recalled", "1"]]),
            threadEntry(3, "hide", 0, [["s:invisible", "x"]]),
            threadEntry(4, "shown", 0, [["s:invisible", ""]]),
            threadEntry(5, "seven", 703),
            threadEntry(6, "share", 700),
            threadEntry(7, "sticker", 501),
          ].map((row) => encodeBytes(1, row))
        )
      )
    );
    const messages = parseThreadResponse(thread);
    assert.deepEqual(
      messages.map((row) => [row.id, row.text]),
      [
        ["1", "keep"],
        ["4", "shown"],
        ["5", "seven"],
        ["6", "share"],
        ["7", ""],
      ]
    );

    assert.equal(
      parseSendResponse(encodeBytes(6, encodeBytes(100, encodeVarintField(1, 99)))),
      "99"
    );
    assert.equal(
      parseSendResponse(encodeBytes(8, encodeBytes(100, encodeString(1, "from-8")))),
      "from-8"
    );
    assert.equal(
      parseSendResponse(
        Buffer.concat([
          encodeBytes(8, encodeBytes(100, encodeString(1, "from-8"))),
          encodeBytes(6, encodeBytes(100, encodeString(1, "from-6"))),
        ])
      ),
      "from-6"
    );
  });

  it("reads a shared video, a photo post, and a picture in the chat", () => {
    const video = {
      aweType: 800,
      subtype: "share_video",
      itemId: "7123",
      uid: "99",
      content_name: "Ada",
      content_title: "a caption",
      content_thumb: { url_list: ["placeholder", "https://cdn.example/cover.jpg"] },
      cover_url: { url_list: ["https://cdn.example/cover.jpg"] },
    };
    const photos = {
      aweType: 810,
      subtype: "share_video_photo",
      itemId: "88",
      content_name: "Bea",
      content_thumb: { url_list: ["https://cdn.example/tile.jpg"] },
      cover_url: { url_list: ["https://cdn.example/wide.jpg"] },
    };
    assert.equal(mediaFromParsed({ aweType: 4, text: "placeholder" }), null);
    assert.equal(mediaFromParsed({ aweType: 4, pic: "placeholder" }), null);
    assert.equal(mediaFromParsed({ aweType: 4, pic: "https://www.tiktok.com/messages" }), null);
    assert.equal(mediaFromParsed({ aweType: 0, text: "https://cdn.example/a.jpg" }), null);
    assert.equal(mediaFromParsed({ aweType: 700, text: "https://cdn.example/a.jpg" }), null);
    assert.equal(mediaFromParsed({ aweType: 703, text: "https://cdn.example/a.jpg" }), null);
    assert.deepEqual(mediaFromParsed({ aweType: 4, text: "placeholder", pic: "https://cdn.example/a.jpg" }), {
      kind: "photo",
      caption: "",
      author: "",
      itemId: "",
      uid: "",
      coverUrl: "https://cdn.example/a.jpg",
      urls: ["https://cdn.example/a.jpg"],
    });
    assert.equal(photoFromPrivateImage(Buffer.from("placeholder")), null);
    assert.equal(photoFromPrivateImage(encodeBytes(2, Buffer.from("placeholder"))), null);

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
    const shot = "https://cdn.example/shot.jpg";
    const thread = encodeBytes(
      6,
      encodeBytes(
        301,
        Buffer.concat(
          [
            message(1, video),
            message(2, photos),
            message(3, { aweType: 0, text: "look" }, encodeBytes(24, encodeBytes(2, encodeBytes(1, Buffer.from(shot))))),
            message(4, Buffer.from("placeholder")),
            message(5, { aweType: 0, text: "plain" }),
          ].map((row) => encodeBytes(1, row))
        )
      )
    );
    const messages = parseThreadResponse(thread);
    assert.equal(messages[0].text, "");
    assert.equal(messages[0].media.kind, "video");
    assert.equal(messages[0].media.author, "Ada");
    assert.equal(messages[0].media.caption, "a caption");
    assert.equal(messages[0].media.itemId, "7123");
    assert.equal(messages[0].media.coverUrl, "https://cdn.example/cover.jpg");
    assert.equal(messages[1].text, "");
    assert.equal(messages[1].media.kind, "photos");
    assert.equal(messages[1].media.caption, "");
    assert.equal(messages[1].media.itemId, "88");
    assert.deepEqual(messages[1].media.urls, ["https://cdn.example/tile.jpg", "https://cdn.example/wide.jpg"]);
    assert.equal(messages[2].text, "look");
    assert.equal(messages[2].media.kind, "photo");
    assert.equal(messages[2].media.caption, "look");
    assert.equal(messages[2].media.itemId, "");
    assert.equal(messages[2].media.coverUrl, shot);
    assert.equal(messages[3].text, "");
    assert.equal(messages[3].media, null);
    assert.equal(messages[4].text, "plain");
    assert.equal(messages[4].media, null);
  });
});
