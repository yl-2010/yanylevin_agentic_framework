import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearTikTokUserCache,
  lookupTikTokUser,
  recentMessages,
  threadMessages,
} from "./tiktok-read.js";
import {
  decodeProtobuf,
  encodeBytes,
  encodeString,
  encodeVarintField,
  fieldBytesList,
  fieldScalar,
} from "./tiktok-wire.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  uid: "111",
  deviceId: "222",
  msToken: "ms",
  verifyFp: "fp",
  cookie: "sessionid=sid; msToken=ms; s_v_web_id=fp",
  base: "https://im-api.tiktok.com",
};

const sinceMs = Date.parse("2026-12-17T20:00:00.000Z");

function us(ms) {
  return BigInt(ms) * 1000n;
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

function json(obj) {
  return {
    ok: true,
    status: 200,
    async json() {
      return obj;
    },
  };
}

function inboxEntry({ id, type, messageId, ms, sourceId, sender }) {
  return Buffer.concat([
    encodeString(1, id),
    encodeVarintField(2, type),
    encodeVarintField(3, messageId),
    encodeVarintField(4, us(ms)),
    encodeVarintField(5, sourceId),
    encodeVarintField(7, sender),
  ]);
}

function detail({ id, sourceId, type, members, title }) {
  const memberBuf = Buffer.concat(
    members.map((uid) => encodeBytes(1, encodeVarintField(1, uid)))
  );
  return Buffer.concat([
    encodeString(1, id),
    encodeVarintField(2, sourceId),
    encodeVarintField(3, type),
    encodeBytes(6, memberBuf),
    encodeBytes(50, encodeString(5, title)),
  ]);
}

function inboxResponse(entries, details) {
  return encodeBytes(
    6,
    encodeBytes(
      203,
      Buffer.concat([
        ...entries.map((row) => encodeBytes(1, row)),
        ...details.map((row) => encodeBytes(2, row)),
      ])
    )
  );
}

function threadEntry({ conversationId, id, ms, sender, text, aweType = 0, tags = [] }) {
  const parts = [
    encodeString(1, conversationId),
    encodeVarintField(3, id),
    encodeVarintField(4, us(ms)),
    encodeVarintField(7, sender),
    encodeBytes(8, Buffer.from(JSON.stringify({ aweType, text }))),
  ];
  for (const [key, value] of tags) {
    parts.push(
      encodeBytes(9, Buffer.concat([encodeString(1, key), encodeBytes(2, Buffer.from(value))]))
    );
  }
  return Buffer.concat(parts);
}

function threadResponse(entries) {
  return encodeBytes(
    6,
    encodeBytes(301, Buffer.concat(entries.map((row) => encodeBytes(1, row))))
  );
}

const directId = "0:1:111:222";
const profiles = {
  111: { user_id_str: "111", unique_id: "yan", nick_name: "Yan" },
  222: { user_id_str: "222", unique_id: "bee", nick_name: "Bee" },
  333: { user_id_str: "333", unique_id: "cee", nick_name: "Cee" },
};

function fixture() {
  const urls = [];
  const inboxSubs = [];
  const threadIds = [];
  const profileIds = [];
  const groupInbox = inboxResponse(
    [
      inboxEntry({
        id: "777",
        type: 2,
        messageId: 1,
        ms: sinceMs - 10_000,
        sourceId: 11,
        sender: 333,
      }),
      inboxEntry({
        id: "888",
        type: 2,
        messageId: 2,
        ms: sinceMs + 500,
        sourceId: 12,
        sender: 333,
      }),
    ],
    [detail({ id: "888", sourceId: 12, type: 2, members: [111, 333], title: "Team" })]
  );
  const directInbox = inboxResponse(
    [
      inboxEntry({
        id: directId,
        type: 1,
        messageId: 3,
        ms: sinceMs + 1000,
        sourceId: 10,
        sender: 111,
      }),
    ],
    [
      detail({
        id: directId,
        sourceId: 10,
        type: 1,
        members: [111, 222],
        title: "should-not-use",
      }),
    ]
  );
  const threads = {
    [directId]: threadResponse([
      threadEntry({
        conversationId: directId,
        id: 1,
        ms: sinceMs - 5000,
        sender: 222,
        text: "ancient",
      }),
      threadEntry({
        conversationId: directId,
        id: 2,
        ms: sinceMs,
        sender: 222,
        text: "hi",
      }),
      threadEntry({
        conversationId: directId,
        id: 3,
        ms: sinceMs + 1000,
        sender: 111,
        text: "yo",
      }),
      threadEntry({
        conversationId: directId,
        id: 4,
        ms: sinceMs + 800,
        sender: 222,
        text: "secret",
        tags: [["s:is_recalled", "1"]],
      }),
      threadEntry({
        conversationId: directId,
        id: 5,
        ms: sinceMs + 700,
        sender: 222,
        text: "ghost",
        tags: [["s:invisible", "1"]],
      }),
    ]),
    888: threadResponse([
      threadEntry({
        conversationId: "888",
        id: 9,
        ms: sinceMs + 500,
        sender: 333,
        text: "group hi",
        aweType: 703,
      }),
    ]),
  };

  const fetch = async (url, init) => {
    const parsed = new URL(url);
    urls.push(parsed.toString());
    if (parsed.pathname === "/v2/message/get_by_user_init") {
      const top = decodeProtobuf(Buffer.from(init.body));
      const sub = fieldScalar(top, 2);
      inboxSubs.push(sub);
      assert.equal(fieldScalar(top, 9), "222");
      assert.equal(fieldBytesList(top, 9).length, 1);
      if (sub === "10002") {
        assert.equal(fieldScalar(top, 6), "1");
        return pb(groupInbox);
      }
      assert.equal(sub, "10006");
      assert.equal(fieldScalar(top, 6), "0");
      return pb(directInbox);
    }
    if (parsed.pathname === "/v1/message/get_by_conversation") {
      const top = decodeProtobuf(Buffer.from(init.body));
      assert.equal(fieldBytesList(top, 9).length, 0);
      const query = decodeProtobuf(
        fieldBytesList(decodeProtobuf(fieldBytesList(top, 8)[0]), 301)[0]
      );
      const id = fieldScalar(query, 1);
      threadIds.push(id);
      assert.equal(fieldScalar(query, 2), "1");
      assert.equal(fieldScalar(query, 4), "1");
      assert.equal(fieldScalar(query, 5), "0");
      return pb(threads[id]);
    }
    if (parsed.pathname === "/tiktok/v1/im/user/profile/") {
      assert.equal(parsed.searchParams.get("aid"), "1988");
      assert.equal(init.headers.Cookie, session.cookie);
      const uid = JSON.parse(parsed.searchParams.get("user_ids"))[0];
      profileIds.push(uid);
      const profile = profiles[uid];
      return json({ users: profile ? [{ im_user_profile: profile }] : [] });
    }
    throw new Error(`unexpected ${parsed}`);
  };

  return { fetch, urls, inboxSubs, threadIds, profileIds };
}

describe("tiktok read", () => {
  /** @type {typeof fetch|undefined} */
  let previous;

  beforeEach(() => {
    clearTikTokUserCache();
    previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("live network");
    };
  });

  it("merges both inboxes and returns newest last", async () => {
    const { fetch, urls, inboxSubs, threadIds, profileIds } = fixture();
    try {
      const rows = await recentMessages({
        since: new Date(sinceMs + 1).toISOString(),
        session,
        fetch,
      });
      assert.deepEqual(inboxSubs, ["10002", "10006"]);
      assert.deepEqual(threadIds, ["888", directId]);
      assert.deepEqual(
        rows.map((row) => row.text),
        ["group hi", "yo"]
      );
      assert.equal(rows[0].id, "9");
      assert.equal(rows[0].group, true);
      assert.equal(rows[0].chat, "Team");
      assert.equal(rows[0].handle, "cee");
      assert.equal(rows[0].senderId, "333");
      assert.equal(rows[0].fromMe, false);
      assert.equal(rows[0].chatId, "888");
      assert.equal(rows[0].sourceId, "12");
      assert.equal(rows[0].conversationType, 2);
      assert.equal(rows[0].at, new Date(sinceMs + 500).toISOString());
      assert.equal(rows[1].fromMe, true);
      assert.equal(rows[1].handle, "yan");
      assert.equal(rows[1].chat, "bee");
      assert.equal(rows[1].chatId, directId);
      assert.equal(rows[1].sourceId, "10");
      assert.equal(rows[1].conversationType, 1);
      assert.equal(rows[1].group, false);
      assert.equal(rows[1].at, new Date(sinceMs + 1000).toISOString());

      const capped = await recentMessages({
        since: new Date(sinceMs + 1).toISOString(),
        limit: 1,
        session,
        fetch,
      });
      assert.deepEqual(
        capped.map((row) => row.text),
        ["yo"]
      );
      assert.deepEqual(profileIds, ["333", "111", "222"]);
      for (const url of urls) {
        assert.doesNotMatch(url, /mark_read/);
        assert.doesNotMatch(url, /input_status/);
        assert.doesNotMatch(url, /tiktok\.com\/messages(?:[/?#]|$)/);
      }
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("includes a message that lands exactly on since", async () => {
    const { fetch } = fixture();
    try {
      const rows = await recentMessages({
        since: sinceMs,
        limit: 10,
        session,
        fetch,
      });
      assert.deepEqual(
        rows.map((row) => row.text),
        ["hi", "group hi", "yo"]
      );
      assert.equal(rows[0].handle, "bee");
      assert.equal(rows[0].fromMe, false);
      assert.equal(rows[0].chat, "bee");
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("does not call the network for an empty limit or a bad session", async () => {
    let called = false;
    const fetch = () => {
      called = true;
      throw new Error("called");
    };
    try {
      assert.deepEqual(await recentMessages({ limit: 0, session, fetch }), []);
      assert.equal(called, false);
      await assert.rejects(
        () =>
          recentMessages({
            session: { ok: false, reason: "Missing TIKTOK_SESSIONID" },
            fetch,
          }),
        /TIKTOK_SESSIONID/
      );
      await assert.rejects(
        () => recentMessages({ since: "not-a-time", session, fetch }),
        /since is not a time/
      );
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("reads one thread page", async () => {
    const urls = [];
    const fetch = async (url, init) => {
      urls.push(String(url));
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/message/get_by_conversation") {
        return pb(
          threadResponse([
            threadEntry({
              conversationId: directId,
              id: 2,
              ms: sinceMs,
              sender: 222,
              text: "hi",
            }),
            threadEntry({
              conversationId: directId,
              id: 8,
              ms: sinceMs + 50,
              sender: 222,
              text: "later",
              tags: [["s:is_recalled", "1"]],
            }),
          ])
        );
      }
      if (parsed.pathname === "/tiktok/v1/im/user/profile/") {
        const uid = JSON.parse(parsed.searchParams.get("user_ids"))[0];
        return json({
          users: [{ im_user_profile: profiles[uid] }],
        });
      }
      throw new Error(`unexpected ${parsed} ${init?.method}`);
    };
    try {
      const rows = await threadMessages({
        conversationId: directId,
        sourceId: "10",
        session,
        fetch,
      });
      assert.deepEqual(
        rows.map((row) => [row.text, row.chat, row.group, row.sourceId]),
        [["hi", "bee", false, "10"]]
      );
      assert.equal(urls.some((url) => url.includes("/messages")), false);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("caches a profile for the process and retries a failed lookup", async () => {
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 500 };
      return json({
        users: [
          {
            im_user_profile: {
              user_id_str: "9",
              unique_id: "ada",
              nick_name: "Ada",
            },
          },
        ],
      });
    };
    try {
      assert.equal(await lookupTikTokUser("9", { session, fetch }), null);
      const user = await lookupTikTokUser("9", { session, fetch });
      assert.deepEqual(user, { id: "9", username: "ada", nickname: "Ada" });
      assert.equal(await lookupTikTokUser("9", { session, fetch }), user);
      assert.equal(calls, 2);
      clearTikTokUserCache();
      assert.equal((await lookupTikTokUser("9", { session, fetch })).username, "ada");
      assert.equal(calls, 3);
    } finally {
      globalThis.fetch = previous;
    }
  });
});
