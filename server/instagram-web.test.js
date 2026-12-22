import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyAgentSentFooter } from "./imessage-mention.js";
import { sendInstagram } from "./instagram-send.js";
import {
  assertInstagramWebUrl,
  findWebInstagramMedia,
  INBOX_DOC_ID,
  INBOX_QUERY,
  recentWebMessages,
  resetInstagramThreadBackfill,
  rowsFromWebThread,
  SEND_DOC_ID,
  sendInstagramWeb,
  THREAD_DOC_ID,
  THREAD_QUERY,
} from "./instagram-web.js";

const session = {
  ok: true,
  reason: "",
  sessionId: "sid",
  userId: "111",
  csrfToken: "csrf",
  cookie: "sessionid=sid; ds_user_id=111; csrftoken=csrf",
};

const tokens = {
  at: Date.now(),
  lsd: "lsd",
  dtsg: "dtsg",
  rev: "1",
  hsi: "2",
  deviceId: "device",
  cookie: session.cookie,
  csrf: session.csrfToken,
};

describe("instagram web", () => {
  it("allows the homepage and the graphql api only", () => {
    assert.doesNotThrow(() => assertInstagramWebUrl("https://www.instagram.com/", "GET"));
    assert.doesNotThrow(() => assertInstagramWebUrl("https://www.instagram.com/api/graphql", "POST"));
    assert.throws(() => assertInstagramWebUrl("https://www.instagram.com/direct/inbox/", "GET"), /page/);
    assert.throws(() => assertInstagramWebUrl("https://i.instagram.com/api/v1/direct_v2/inbox/", "GET"), /host/);
    assert.throws(
      () => assertInstagramWebUrl("https://www.instagram.com/api/v1/direct_v2/threads/1/seen/", "POST"),
      /page/
    );
  });

  it("treats a You prefix as Yan and keeps the thread id", () => {
    const rows = rowsFromWebThread(
      {
        id: "1761403624810538",
        thread_id: "340282366841710301281153424568621000746",
        thread_title: "Room",
        is_group: true,
        users: [{ username: "one" }, { username: "two" }, { username: "three" }],
        slide_messages: {
          edges: [
            {
              node: {
                message_id: "m-agent",
                timestamp_ms: "1797580549216",
                text_body: "@agent hello there now",
                igd_snippet: "You: @agent hello there now",
              },
            },
            {
              node: {
                message_id: "m-other",
                timestamp_ms: "1797580540000",
                text_body: "hey",
                igd_snippet: "one: hey",
              },
            },
          ],
        },
      },
      session,
      null
    );
    assert.equal(rows.length, 2);
    const mine = rows.find((row) => row.id === "m-agent");
    assert.equal(mine.fromMe, true);
    assert.equal(mine.handle, "");
    assert.equal(mine.senderId, "111");
    assert.equal(mine.threadId, "1761403624810538");
    assert.equal(mine.group, true);
    assert.equal(mine.chat, "Room");
    const other = rows.find((row) => row.id === "m-other");
    assert.equal(other.fromMe, false);
    assert.equal(other.handle, "one");
  });

  it("uses the other person in a 1:1 when the inbox row has no sender", () => {
    const rows = rowsFromWebThread(
      {
        id: "dm-1",
        is_group: false,
        thread_title: "Ada",
        users: [{ username: "ada", id: "222" }],
        slide_messages: {
          edges: [
            {
              node: {
                message_id: "m-dm",
                timestamp_ms: "1797580540000",
                text_body: "@agent hi",
                igd_snippet: "@agent hi",
              },
            },
            {
              node: {
                message_id: "m-me",
                timestamp_ms: "1797580541000",
                text_body: "ok",
                igd_snippet: "You: ok",
              },
            },
          ],
        },
      },
      session,
      null
    );
    const theirs = rows.find((row) => row.id === "m-dm");
    assert.equal(theirs.fromMe, false);
    assert.equal(theirs.handle, "ada");
    assert.equal(theirs.senderId, "222");
    assert.equal(theirs.group, false);
    const mine = rows.find((row) => row.id === "m-me");
    assert.equal(mine.fromMe, true);
    assert.equal(mine.handle, "");
    assert.equal(mine.senderId, "111");
  });

  it("reads the thread when the inbox preview starts after since", async () => {
    resetInstagramThreadBackfill();
    /** @type {string[]} */
    const names = [];
    const dm = {
      id: "dm-9",
      is_group: false,
      thread_title: "Ada",
      users: [{ username: "ada", id: "222" }],
    };
    const fetchImpl = async (_url, init) => {
      const body = new URLSearchParams(String(init.body));
      const name = body.get("fb_api_req_friendly_name");
      names.push(name);
      if (name === INBOX_QUERY) {
        return {
          status: 200,
          async text() {
            return JSON.stringify({
              data: {
                get_slide_mailbox_for_iris_subscription: {
                  threads_by_folder: {
                    edges: [
                      {
                        node: {
                          as_ig_direct_thread: {
                            ...dm,
                            slide_messages: {
                              edges: [
                                {
                                  node: {
                                    message_id: "newer",
                                    timestamp_ms: String(Date.parse("2026-12-18T15:01:00.000Z")),
                                    text_body: "later",
                                    igd_snippet: "You: later",
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            });
          },
        };
      }
      if (name === THREAD_QUERY) {
        return {
          status: 200,
          async text() {
            return JSON.stringify({
              data: {
                get_slide_thread_nullable: {
                  as_ig_direct_thread: {
                    ...dm,
                    slide_messages: {
                      edges: [
                        {
                          node: {
                            message_id: "mention",
                            timestamp_ms: String(Date.parse("2026-12-18T14:24:15.000Z")),
                            text_body: "@agent hi",
                            igd_snippet: "@agent hi",
                          },
                        },
                        {
                          node: {
                            message_id: "newer",
                            timestamp_ms: String(Date.parse("2026-12-18T15:01:00.000Z")),
                            text_body: "later",
                            igd_snippet: "You: later",
                          },
                        },
                      ],
                    },
                  },
                },
              },
            });
          },
        };
      }
      throw new Error(`unexpected ${name}`);
    };
    const first = await recentWebMessages({
      since: "2026-12-18T14:00:00.000Z",
      limit: 20,
      session,
      tokens,
      fetch: fetchImpl,
    });
    assert.deepEqual(names, [INBOX_QUERY, THREAD_QUERY]);
    const mention = first.find((row) => row.id === "mention");
    assert.equal(mention.handle, "ada");
    assert.equal(mention.senderId, "222");
    assert.equal(mention.fromMe, false);
    const second = await recentWebMessages({
      since: "2026-12-18T14:10:00.000Z",
      limit: 20,
      session,
      tokens,
      fetch: fetchImpl,
    });
    assert.deepEqual(names, [INBOX_QUERY, THREAD_QUERY, INBOX_QUERY]);
    assert.equal(second.some((row) => row.id === "mention"), false);
    resetInstagramThreadBackfill();
  });

  it("posts text through the graphql send and not a seen url", async () => {
    /** @type {string[]} */
    const urls = [];
    const result = await sendInstagramWeb({
      threadId: "340282366841710301281153424568621000746",
      text: "hi",
      session,
      tokens,
      fetch: async (url, init) => {
        urls.push(String(url));
        assertInstagramWebUrl(String(url), init.method);
        const parsed = new URLSearchParams(init.body);
        assert.equal(parsed.get("doc_id"), SEND_DOC_ID);
        assert.equal(parsed.get("fb_api_req_friendly_name"), "IGDirectTextSendMutation");
        const variables = JSON.parse(parsed.get("variables"));
        assert.equal(variables.ig_thread_igid, "340282366841710301281153424568621000746");
        assert.equal(variables.text.sensitive_string_value, "hi");
        assert.equal(variables.send_attribution, "igd_web_chat_tab:in_thread");
        return {
          status: 200,
          async text() {
            return JSON.stringify({
              data: {
                xig_direct_text_send_with_slide_messaging_response: { message_id: "sent-1" },
              },
            });
          },
        };
      },
    });
    assert.equal(result.id, "sent-1");
    assert.equal(urls.length, 1);
    assert.match(urls[0], /\/api\/graphql$/);
    assert.doesNotMatch(urls[0], /seen|direct\/inbox/);
  });

  it("sendInstagram uses the web query for a live session", async () => {
    const sent = await sendInstagram({
      threadId: "42",
      text: "hi",
      session,
      web: true,
      tokens,
      fetch: async (_url, init) => {
        const variables = JSON.parse(new URLSearchParams(init.body).get("variables"));
        const expected = applyAgentSentFooter("hi", { platform: "instagram", chat: "42" });
        assert.equal(variables.text.sensitive_string_value, expected);
        assert.equal(new URLSearchParams(init.body).get("doc_id"), SEND_DOC_ID);
        return {
          status: 200,
          async text() {
            return JSON.stringify({
              data: { xig_direct_text_send_with_slide_messaging_response: { message_id: "sent-2" } },
            });
          },
        };
      },
    });
    assert.equal(sent.id, "sent-2");
    assert.equal(INBOX_DOC_ID, "27262915580045003");
  });

  it("keeps a reel, a photo post, and a chat picture, and leaves view-once closed", () => {
    const secret = "https://scontent.cdninstagram.com/v/once-secret.jpg";
    const rows = rowsFromWebThread(
      {
        id: "1761403624810538",
        thread_title: "Room",
        is_group: true,
        users: [{ username: "ada" }],
        slide_messages: {
          edges: [
            {
              node: {
                message_id: "reel-1",
                timestamp_ms: "1796884322376",
                text_body: "",
                content_type: "MESSAGE_INLINE_SHARE",
                sender: { igid: "222", user_dict: { id: "222", username: "ada" } },
                content: {
                  __typename: "SlideMessageXMAContent",
                  xma_text_body: "",
                  xma: {
                    __typename: "SlideMessagePortraitXMA",
                    header_title_text: "clipper",
                    header_subtitle_text: null,
                    target_id: "4001152955888343417",
                    target_url: "https://www.instagram.com/reel/DeG82oTupl5/",
                    preview_image: {
                      url: "https://scontent.cdninstagram.com/v/cover.jpg",
                      preview_image_decoration_type: "REEL",
                    },
                  },
                },
              },
            },
            {
              node: {
                message_id: "post-1",
                timestamp_ms: "1796884323000",
                text_body: "",
                content_type: "MESSAGE_INLINE_SHARE",
                sender: { igid: "222", user_dict: { id: "222", username: "ada" } },
                content: {
                  __typename: "SlideMessageXMAContent",
                  xma: {
                    __typename: "SlideMessageStandardXMA",
                    header_title_text: "still",
                    title_text: "still one sunny day",
                    target_id: "4045926678740389337",
                    target_url: "https://www.instagram.com/p/DgmBODJmM3Z/",
                    preview_image: {
                      url: "https://scontent.cdninstagram.com/v/post.jpg",
                      preview_image_decoration_type: "COLLAGE",
                    },
                    preview_extra_urls_info: ["https://scontent.cdninstagram.com/v/extra.jpg"],
                  },
                },
              },
            },
            {
              node: {
                message_id: "bare-post",
                timestamp_ms: "1796884324000",
                content_type: "MESSAGE_INLINE_SHARE",
                sender: { igid: "222", user_dict: { id: "222", username: "ada" } },
                content: {
                  xma: {
                    __typename: "SlideMessageStandardXMA",
                    header_title_text: "quiet",
                    title_text: null,
                    target_id: "3973076437568855042",
                    target_url: "www.instagram.com/p/DcjM_g-xBwC/",
                    preview_image: { url: "https://scontent.cdninstagram.com/v/quiet.jpg" },
                  },
                },
              },
            },
            {
              node: {
                message_id: "pic-1",
                timestamp_ms: "1796884325000",
                content_type: "IMAGES",
                sender: { igid: "111", user_dict: { id: "111", username: "yan" } },
                content: {
                  __typename: "SlideMessageImageContent",
                  attachments: [
                    {
                      attachment_cdn_url: "https://scontent.xx.fbcdn.net/v/pic.png?oh=full",
                      preview_cdn_url: "https://scontent.xx.fbcdn.net/v/pic.png?oh=preview",
                    },
                  ],
                },
              },
            },
            {
              node: {
                message_id: "gif-1",
                timestamp_ms: "1796884326000",
                content_type: "INSTAGRAM_MESSAGING_ANIMATED_IMAGE",
                sender: { igid: "222", user_dict: { id: "222", username: "ada" } },
                content: {
                  __typename: "SlideMessageAnimatedMediaContent",
                  animated_media: [{ preview_cdn_url: "https://external.xx.fbcdn.net/emg1/v/t13/gif" }],
                },
              },
            },
            {
              node: {
                message_id: "once-1",
                timestamp_ms: "1796884327000",
                content_type: "RAVEN_MEDIA",
                sender: { igid: "222", user_dict: { id: "222", username: "ada" } },
                content: {
                  __typename: "SlideMessageRavenContent",
                  view_mode: "once",
                  attachments: [{ attachment_cdn_url: secret }],
                },
              },
            },
            {
              node: {
                message_id: "gone-1",
                timestamp_ms: "1796884328000",
                content_type: "MESSAGE_INLINE_SHARE",
                content: {
                  xma: {
                    __typename: "SlideMessagePlaceholderXMA",
                    title_text: "Message unavailable",
                    caption_body_text: "This content may have been deleted.",
                  },
                },
              },
            },
            {
              node: {
                message_id: "react-1",
                timestamp_ms: "1796884329000",
                content_type: "REACTION_LOG_XMAT",
                content: { __typename: "SlideMessageAdminText", text_fragments: [{ plaintext: "reacted" }] },
              },
            },
          ],
        },
      },
      session,
      null
    );
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    assert.equal(byId["react-1"], undefined);
    const reel = byId["reel-1"];
    assert.equal(reel.media.kind, "video");
    assert.equal(reel.media.author, "clipper");
    assert.equal(reel.media.caption, "");
    assert.equal(reel.media.itemId, "4001152955888343417");
    assert.equal(reel.media.shortcode, "DeG82oTupl5");
    assert.equal(reel.media.pageUrl, "https://www.instagram.com/reel/DeG82oTupl5/");
    assert.equal(reel.media.coverUrl, "https://scontent.cdninstagram.com/v/cover.jpg");
    assert.deepEqual(reel.media.urls, []);
    assert.deepEqual(reel.mediaLines, ["Video from clipper [item 4001152955888343417]", "No title"]);
    assert.equal(reel.handle, "ada");
    const post = byId["post-1"];
    assert.equal(post.media.kind, "photos");
    assert.equal(post.media.caption, "one sunny day");
    assert.deepEqual(post.media.urls, [
      "https://scontent.cdninstagram.com/v/post.jpg",
      "https://scontent.cdninstagram.com/v/extra.jpg",
    ]);
    assert.deepEqual(post.mediaLines, ["Photo post from still [item 4045926678740389337]", "one sunny day"]);
    assert.deepEqual(byId["bare-post"].mediaLines, ["Photo post from quiet [item 3973076437568855042]", "No title"]);
    const pic = byId["pic-1"];
    assert.equal(pic.fromMe, true);
    assert.equal(pic.media.kind, "photo");
    assert.equal(pic.media.itemId, "");
    assert.deepEqual(pic.media.urls, ["https://scontent.xx.fbcdn.net/v/pic.png?oh=full"]);
    assert.equal(JSON.stringify(pic).includes("oh=preview"), false);
    assert.deepEqual(pic.mediaLines, ["Photo"]);
    assert.equal(byId["gif-1"].media.kind, "photo");
    assert.deepEqual(byId["gif-1"].mediaLines, ["Photo"]);
    const once = byId["once-1"];
    assert.equal(once.media.kind, "view-once");
    assert.deepEqual(once.media.urls, []);
    assert.equal(once.media.coverUrl, "");
    assert.deepEqual(once.mediaLines, ["View once"]);
    assert.equal(JSON.stringify(once).includes("once-secret"), false);
    assert.equal(byId["gone-1"].media, null);
    assert.equal(byId["gone-1"].text, "Message unavailable");
    assert.equal(JSON.stringify(rows).includes(secret), false);
  });

  it("finds a reel in the thread when the inbox snippet is only text", async () => {
    /** @type {string[]} */
    const urls = [];
    const reelThread = {
      id: "1761403624810538",
      thread_title: "Room",
      is_group: true,
      users: [{ username: "ada" }],
      slide_messages: {
        edges: [
          {
            node: {
              message_id: "reel-1",
              timestamp_ms: "1796884322376",
              content_type: "MESSAGE_INLINE_SHARE",
              sender: { igid: "222", user_dict: { id: "222", username: "ada" } },
              content: {
                xma: {
                  __typename: "SlideMessagePortraitXMA",
                  header_title_text: "clipper",
                  target_id: "4001152955888343417",
                  target_url: "https://www.instagram.com/reel/DeG82oTupl5/",
                  preview_image: {
                    url: "https://scontent.cdninstagram.com/v/cover.jpg",
                    preview_image_decoration_type: "REEL",
                  },
                },
              },
            },
          },
        ],
      },
    };
    const hit = await findWebInstagramMedia({
      itemId: "DeG82oTupl5",
      session,
      tokens,
      fetch: async (url, init) => {
        urls.push(String(url));
        assertInstagramWebUrl(String(url), init.method);
        const doc = new URLSearchParams(init.body).get("doc_id");
        const data =
          doc === INBOX_DOC_ID
            ? {
                get_slide_mailbox_for_iris_subscription: {
                  threads_by_folder: {
                    edges: [
                      {
                        node: {
                          as_ig_direct_thread: {
                            ...reelThread,
                            slide_messages: {
                              edges: [
                                {
                                  node: {
                                    message_id: "text-1",
                                    timestamp_ms: "1796884400000",
                                    text_body: "later",
                                    content_type: "TEXT",
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              }
            : { get_slide_thread_nullable: { as_ig_direct_thread: reelThread } };
        assert.equal(doc === THREAD_DOC_ID || doc === INBOX_DOC_ID, true);
        return {
          status: 200,
          async text() {
            return JSON.stringify({ data });
          },
        };
      },
    });
    assert.equal(hit.kind, "video");
    assert.equal(hit.messageId, "reel-1");
    assert.equal(hit.author, "clipper");
    assert.equal(urls.length, 2);
    assert.equal(urls.every((url) => url.endsWith("/api/graphql")), true);
    assert.equal(urls.some((url) => /seen|direct\/inbox/.test(url)), false);
  });
});
