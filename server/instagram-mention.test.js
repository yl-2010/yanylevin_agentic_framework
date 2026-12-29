import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatInstagramOriginBlock,
  formatInstagramThreadPreview,
  mediaPreviewLines,
  normalizeInstagramOrigin,
  shouldTriggerInstagramAgent,
  instagramMessageKey,
} from "./instagram-mention.js";
import { guestCallerLines, POSTED_TEXT_LINE } from "./imessage-mention.js";

describe("instagram-mention", () => {
  it("triggers on @agent and @agentg for fromMe and groups, and skips the footer", () => {
    assert.equal(
      shouldTriggerInstagramAgent({ text: "@agent what time", fromMe: true, group: true }),
      true
    );
    assert.equal(
      shouldTriggerInstagramAgent({ text: "hey @Agent do this", fromMe: false, group: false }),
      true
    );
    assert.equal(shouldTriggerInstagramAgent({ text: "@agentg now" }), true);
    assert.equal(shouldTriggerInstagramAgent({ text: "hello" }), false);
    assert.equal(shouldTriggerInstagramAgent({ text: "   " }), false);
    assert.equal(shouldTriggerInstagramAgent(null), false);
    assert.equal(shouldTriggerInstagramAgent({ text: "foo@agent.com" }), false);
    assert.equal(
      shouldTriggerInstagramAgent({
        text: "ok\n\nSent by Yan's Personal Agent",
        fromMe: true,
      }),
      false
    );
    assert.equal(
      shouldTriggerInstagramAgent({
        text: "@agent\n\n// Sent by Yan's Personal Agent",
      }),
      false
    );
  });

  it("keys a row by id and returns empty without one", () => {
    assert.equal(instagramMessageKey({ id: "m1" }), "id:m1");
    assert.equal(instagramMessageKey({ id: 12 }), "id:12");
    assert.equal(instagramMessageKey({ id: "" }), "");
    assert.equal(instagramMessageKey({ threadId: "th" }), "");
    assert.equal(instagramMessageKey(null), "");
  });

  it("normalizes a send origin from thread id and chat id", () => {
    const origin = normalizeInstagramOrigin({
      id: "m1",
      threadId: "th-1",
      chatId: "c1",
      chat: "Notes",
      handle: "ada",
      text: "  @agent hi  ",
      group: true,
    });
    assert.deepEqual(origin, {
      to: "th-1",
      chat: "Notes",
      chatId: "c1",
      handle: "ada",
      key: "th-1",
      text: "@agent hi",
      group: "1",
    });
    assert.equal(
      normalizeInstagramOrigin({ threadId: "th-2", chatId: "c1", group: false })?.group,
      "0"
    );
    const fromChat = normalizeInstagramOrigin({ chatId: "c9" });
    assert.equal(fromChat?.to, "c9");
    assert.equal(fromChat?.chatId, "c9");
    assert.equal(fromChat?.key, "c9");
    const fromThread = normalizeInstagramOrigin({ threadId: "th-9", group: 1 });
    assert.equal(fromThread?.to, "th-9");
    assert.equal(fromThread?.chatId, "th-9");
    assert.equal(fromThread?.key, "th-9");
    assert.equal(fromThread?.group, "1");
    assert.equal(normalizeInstagramOrigin({ text: "@agent", id: "1" }), null);
    assert.equal(normalizeInstagramOrigin({ to: "th-only" }), null);
    assert.equal(normalizeInstagramOrigin(null), null);
  });

  it("tells the thread how to send one Instagram DM or group message", () => {
    const dm = formatInstagramOriginBlock(
      normalizeInstagramOrigin({
        threadId: "th-dm",
        chatId: "dm-1",
        text: "@agent hi",
        group: false,
      })
    );
    assert.match(dm, /Instagram DM/);
    assert.match(
      dm,
      /node server\/instagram-send\.js --thread "th-dm" --text "<reply>"/
    );
    assert.doesNotMatch(dm, /--group/);
    assert.match(dm, /--reply adds the signature\. In a send without --reply, type it yourself/);
    assert.match(dm, /keep --reply and add --starting/);
    assert.match(dm, /Plain words, no markdown/);
    assert.match(dm, /Do not open instagram\.com\/direct/);
    assert.match(dm, /mark the chat seen/);
    assert.match(dm, /view-once photo/i);
    assert.match(dm, /node server\/instagram-watch\.js --item <id/);
    assert.match(dm, /--message <message id>/);
    assert.match(dm, /fits on a phone screen without scrolling/);
    assert.match(dm, /A short question is one message/);
    assert.match(dm, /Send another only when it says something new/);
    assert.match(dm, /first send one short line there/);
    assert.match(dm, /send_chat_message to "origin" or "both"/);
    assert.match(dm, /Send it with the command above before the turn ends/);

    const later = formatInstagramOriginBlock({ chatId: "dm-1", sourceId: "src-dm", threadId: "th-dm", text: "@agent hi" }, { deliverFinal: false });
    assert.match(later, /the reply stays there/);
    assert.match(later, /run instagram-send\.js/);
    assert.doesNotMatch(later, /before the turn ends/);

    const group = formatInstagramOriginBlock(
      normalizeInstagramOrigin({
        threadId: "th-g",
        chatId: "g-1",
        group: true,
        text: "@agent",
      })
    );
    assert.match(group, /Instagram group/);
    assert.match(
      group,
      /node server\/instagram-send\.js --thread "th-g" --text "<reply>"/
    );
    assert.equal(formatInstagramOriginBlock(null), "");
  });

  it("puts the shared guest rules above the same block, and none for the owner", () => {
    const origin = normalizeInstagramOrigin({
      threadId: "g-1",
      chatId: "g-1",
      sourceId: "src-g",
      group: true,
      text: "@agent hi",
    });
    const owner = formatInstagramOriginBlock(origin);
    assert.equal(formatInstagramOriginBlock(origin, { guestCaller: null }), owner);
    assert.doesNotMatch(owner, /Called by/);
    const shared = (text) => text.slice(text.indexOf("- Send there with"), text.lastIndexOf("\nYour reply\n"));
    for (const audience of [{ kind: "group", threadLabel: "Robotics" }, { kind: "dm" }]) {
      const guestCaller = { displayName: "Casey", slug: "", audience };
      const rules = guestCallerLines(guestCaller, "Instagram");
      assert.match(rules[0], /Called by Casey.*on Instagram/);
      const block = formatInstagramOriginBlock(origin, { guestCaller });
      assert.ok(block.startsWith(rules.join("\n")));
      assert.ok(block.includes(POSTED_TEXT_LINE));
      assert.equal(shared(block), shared(owner));
    }
  });

  it("formats a thread oldest first, Yan for fromMe, and caps at 40 lines", () => {
    const preview = formatInstagramThreadPreview([
      { fromMe: false, handle: "ada", text: "  hey   there " },
      { fromMe: true, handle: "ada", text: "@agent" },
      { fromMe: false, handle: "ada", text: "   " },
    ]);
    assert.equal(preview, "ada: hey there\nYan: @agent");

    const rows = Array.from({ length: 45 }, (_, i) => ({
      fromMe: i === 44,
      handle: `h${i}`,
      text: `m${i}`,
    }));
    const lines = formatInstagramThreadPreview(rows).split("\n");
    assert.equal(lines.length, 40);
    assert.equal(lines[0], "h5: m5");
    assert.equal(lines[39], "Yan: m44");
    assert.equal(formatInstagramThreadPreview(null), "");
  });

  it("keeps video, photo post, photo, and view once when text is empty", () => {
    assert.deepEqual(
      mediaPreviewLines({ kind: "view-once", author: "Poster", caption: "nope", itemId: "9" }),
      ["View once from Poster"]
    );
    assert.deepEqual(mediaPreviewLines({ kind: "view_once" }), ["View once"]);
    const preview = formatInstagramThreadPreview([
      {
        fromMe: false,
        handle: "ada",
        text: "",
        media: { kind: "video", author: "Poster", caption: "a   clip", itemId: "7123" },
      },
      {
        fromMe: true,
        handle: "ada",
        text: "   ",
        media: { kind: "photos", author: "Poster", caption: "", itemId: "88" },
      },
      {
        fromMe: false,
        handle: "ada",
        text: "",
        media: { kind: "carousel", author: "Poster", caption: "slides", itemId: "44" },
      },
      {
        fromMe: false,
        handle: "guest",
        text: "look",
        media: { kind: "photo", caption: "", author: "", itemId: "" },
      },
      {
        fromMe: false,
        handle: "guest",
        text: "placeholder",
        media: { kind: "photo", caption: "", itemId: "" },
      },
      { fromMe: false, handle: "guest", text: "placeholder" },
      {
        fromMe: false,
        handle: "guest",
        text: "secret",
        media: { kind: "view-once", author: "Poster", caption: "nope", itemId: "999" },
      },
      {
        fromMe: true,
        handle: "guest",
        text: "",
        media: { kind: "viewonce" },
      },
    ]);
    assert.equal(
      preview,
      [
        "ada: Video from Poster [item 7123]",
        "ada: a clip",
        "Yan: Photo post from Poster [item 88]",
        "Yan: No title",
        "ada: Photo post from Poster [item 44]",
        "ada: slides",
        "guest: Photo",
        "guest: look",
        "guest: Photo",
        "guest: placeholder",
        "guest: View once from Poster",
        "Yan: View once",
      ].join("\n")
    );
  });
});
