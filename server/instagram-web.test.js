import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyAgentSentFooter } from "./imessage-mention.js";
import { sendInstagram } from "./instagram-send.js";
import {
  assertInstagramWebUrl,
  INBOX_DOC_ID,
  rowsFromWebThread,
  SEND_DOC_ID,
  sendInstagramWeb,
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
});
