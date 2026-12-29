import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatTikTokOriginBlock,
  formatTikTokThreadPreview,
  normalizeTikTokOrigin,
  shouldTriggerTikTokAgent,
  tiktokMessageKey,
} from "./tiktok-mention.js";
import { guestCallerLines, POSTED_TEXT_LINE } from "./imessage-mention.js";

describe("tiktok-mention", () => {
  it("triggers on @agent and @agentg for fromMe and groups, and skips the footer", () => {
    assert.equal(
      shouldTriggerTikTokAgent({ text: "@agent what time", fromMe: true, group: true }),
      true
    );
    assert.equal(
      shouldTriggerTikTokAgent({ text: "hey @Agent do this", fromMe: false, group: false }),
      true
    );
    assert.equal(shouldTriggerTikTokAgent({ text: "@agentg now" }), true);
    assert.equal(shouldTriggerTikTokAgent({ text: "hello" }), false);
    assert.equal(shouldTriggerTikTokAgent({ text: "   " }), false);
    assert.equal(shouldTriggerTikTokAgent(null), false);
    assert.equal(shouldTriggerTikTokAgent({ text: "foo@agent.com" }), false);
    assert.equal(
      shouldTriggerTikTokAgent({
        text: "ok\n\nSent by Yan's Personal Agent",
        fromMe: true,
      }),
      false
    );
    assert.equal(
      shouldTriggerTikTokAgent({
        text: "@agent\n\n// Sent by Yan's Personal Agent",
      }),
      false
    );
  });

  it("keys a row by id and returns empty without one", () => {
    assert.equal(tiktokMessageKey({ id: "m1" }), "id:m1");
    assert.equal(tiktokMessageKey({ id: 12 }), "id:12");
    assert.equal(tiktokMessageKey({ id: "" }), "");
    assert.equal(tiktokMessageKey({ sourceId: "src" }), "");
    assert.equal(tiktokMessageKey(null), "");
  });

  it("normalizes a send origin from chat id and source id", () => {
    const origin = normalizeTikTokOrigin({
      id: "m1",
      chatId: "c1",
      chat: "Study",
      handle: "casey",
      sourceId: "src-9",
      text: "  @agent hi  ",
      group: true,
    });
    assert.deepEqual(origin, {
      to: "c1",
      chat: "Study",
      chatId: "c1",
      handle: "casey",
      key: "src-9",
      text: "@agent hi",
      group: "1",
    });
    assert.equal(
      normalizeTikTokOrigin({ chatId: "c1", group: false, sourceId: "s" })?.group,
      "0"
    );
    const fromTo = normalizeTikTokOrigin({ to: "c9", sourceId: "s2" });
    assert.equal(fromTo?.to, "c9");
    assert.equal(fromTo?.chatId, "c9");
    assert.equal(fromTo?.key, "s2");
    assert.equal(normalizeTikTokOrigin({ text: "@agent", id: "1" }), null);
    assert.equal(normalizeTikTokOrigin(null), null);
  });

  it("tells the thread how to send one TikTok DM or group message", () => {
    const dm = formatTikTokOriginBlock(
      normalizeTikTokOrigin({
        chatId: "dm-1",
        sourceId: "src-dm",
        text: "@agent hi",
        group: false,
      })
    );
    assert.match(dm, /TikTok DM/);
    assert.match(
      dm,
      /node server\/tiktok-send\.js --chat "dm-1" --source "src-dm" --text "<reply>"/
    );
    assert.doesNotMatch(dm, /--group/);
    assert.match(dm, /--reply adds the signature\. In a send without --reply, type it yourself/);
    assert.match(dm, /keep --reply and add --starting/);
    assert.match(dm, /Plain words, no markdown/);
    assert.match(dm, /Do not open tiktok\.com\/messages, and do not mark the chat read/);
    assert.match(dm, /node server\/tiktok-watch\.js --item <id/);
    assert.match(dm, /fits on a phone screen without scrolling/);
    assert.match(dm, /A short question is one message/);
    assert.match(dm, /Send another only when it says something new/);
    assert.match(dm, /first send one short line there/);
    assert.match(dm, /send_chat_message to "origin" or "both"/);
    assert.match(dm, /Send it with the command above before the turn ends/);

    const later = formatTikTokOriginBlock({ chatId: "dm-1", sourceId: "src-dm", threadId: "th-dm", text: "@agent hi" }, { deliverFinal: false });
    assert.match(later, /the reply stays there/);
    assert.match(later, /run tiktok-send\.js/);
    assert.doesNotMatch(later, /before the turn ends/);

    const group = formatTikTokOriginBlock(
      normalizeTikTokOrigin({
        chatId: "g-1",
        sourceId: "src-g",
        group: true,
        text: "@agent",
      })
    );
    assert.match(group, /TikTok group/);
    assert.match(
      group,
      /node server\/tiktok-send\.js --chat "g-1" --source "src-g" --text "<reply>" --group/
    );
    assert.equal(formatTikTokOriginBlock(null), "");
  });

  it("puts the shared guest rules above the same block, and none for the owner", () => {
    const origin = normalizeTikTokOrigin({
      threadId: "g-1",
      chatId: "g-1",
      sourceId: "src-g",
      group: true,
      text: "@agent hi",
    });
    const owner = formatTikTokOriginBlock(origin);
    assert.equal(formatTikTokOriginBlock(origin, { guestCaller: null }), owner);
    assert.doesNotMatch(owner, /Called by/);
    const shared = (text) => text.slice(text.indexOf("- Send there with"), text.lastIndexOf("\nYour reply\n"));
    for (const audience of [{ kind: "group", threadLabel: "Robotics" }, { kind: "dm" }]) {
      const guestCaller = { displayName: "Casey", slug: "", audience };
      const rules = guestCallerLines(guestCaller, "TikTok");
      assert.match(rules[0], /Called by Casey.*on TikTok/);
      const block = formatTikTokOriginBlock(origin, { guestCaller });
      assert.ok(block.startsWith(rules.join("\n")));
      assert.ok(block.includes(POSTED_TEXT_LINE));
      assert.equal(shared(block), shared(owner));
    }
  });

  it("formats a thread oldest first, Yan for fromMe, and caps at 40 lines", () => {
    const preview = formatTikTokThreadPreview([
      { fromMe: false, handle: "casey", text: "  hey   there " },
      { fromMe: true, handle: "casey", text: "@agent" },
      { fromMe: false, handle: "casey", text: "   " },
    ]);
    assert.equal(preview, "casey: hey there\nYan: @agent");

    const rows = Array.from({ length: 45 }, (_, i) => ({
      fromMe: i === 44,
      handle: `h${i}`,
      text: `m${i}`,
    }));
    const lines = formatTikTokThreadPreview(rows).split("\n");
    assert.equal(lines.length, 40);
    assert.equal(lines[0], "h5: m5");
    assert.equal(lines[39], "Yan: m44");
    assert.equal(formatTikTokThreadPreview(null), "");
  });

  it("keeps video, photo post, and photo lines when text is empty", () => {
    const preview = formatTikTokThreadPreview([
      {
        fromMe: false,
        handle: "ada",
        text: "",
        media: { kind: "video", author: "Ada", caption: "a   clip", itemId: "7123" },
      },
      {
        fromMe: true,
        handle: "ada",
        text: "   ",
        media: { kind: "photos", author: "Bea", caption: "", itemId: "88" },
      },
      {
        fromMe: false,
        handle: "cee",
        text: "look",
        media: { kind: "photo", caption: "", author: "", itemId: "" },
      },
      {
        fromMe: false,
        handle: "cee",
        text: "placeholder",
        media: { kind: "photo", caption: "", itemId: "" },
      },
      { fromMe: false, handle: "cee", text: "placeholder" },
    ]);
    assert.equal(
      preview,
      [
        "ada: Video from Ada [item 7123]",
        "ada: a clip",
        "Yan: Photo post from Bea [item 88]",
        "cee: Photo",
        "cee: look",
        "cee: Photo",
        "cee: placeholder",
      ].join("\n")
    );
  });
});

describe("a scheduled TikTok run", () => {
  it("leaves the final text to the server", () => {
    const origin = { chatId: "7001", key: "src1", chat: "Alex", text: "@agent hi" };
    const scheduled = formatTikTokOriginBlock(origin, { serverSends: true });
    assert.match(scheduled, /The server sends your final text to TikTok/);
    assert.doesNotMatch(scheduled, /before the turn ends/);
    const live = formatTikTokOriginBlock(origin);
    assert.match(live, /Send it with the command above before the turn ends/);
    assert.doesNotMatch(live, /The server sends/);
  });
});
