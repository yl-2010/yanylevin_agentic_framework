import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  generateAndStoreChatTitle,
  isStubChatTitle,
  TITLE_MODEL,
  TITLE_MAX_TOKENS,
  titleFromAgentReply,
  titleSeedFromUserMessage,
  TITLE_PROMPT,
} from "./chat-title.js";
import {
  applyChatTitleStarter,
  chatHistoryFileRel,
  fallbackChatTitle,
  formatChatHistoryMarkdown,
  loadChatHistory,
  persistChatHistory,
  withScheduledTitlePrefix,
} from "./home-chat-history.js";
import { setT3OneShotForTests } from "./t3-runtime.js";

describe("titleFromAgentReply", () => {
  it("keeps a short title", () => {
    assert.equal(titleFromAgentReply("Cafe hunt near Midtown"), "Cafe hunt near Midtown");
  });

  it("strips quotes and trailing punctuation", () => {
    assert.equal(titleFromAgentReply('"Friday calc homework."'), "Friday calc homework");
  });

  it("drops a cutoff harmony channel with no title", () => {
    assert.equal(titleFromAgentReply("<|channel|>final"), "");
    assert.equal(titleFromAgentReply("<|channel|>"), "");
  });

  it("keeps the final channel when the title is after the marker", () => {
    assert.equal(
      titleFromAgentReply("<|channel|>final<|message|>South Asian quiz"),
      "South Asian quiz"
    );
  });

  it("drops a Teams wrapper echo", () => {
    assert.equal(titleFromAgentReply("(Teams): what's south asian"), "");
    assert.equal(titleFromAgentReply("(no update)"), "");
    assert.equal(titleFromAgentReply("(no response)"), "");
  });

  it("leaves enough tokens for the reasoning channel", () => {
    assert.ok(TITLE_MAX_TOKENS >= 128);
  });

  it("titles the subject and outcome", () => {
    assert.match(TITLE_PROMPT, /first user message/);
    assert.match(TITLE_PROMPT, /3-8 words/);
    assert.match(TITLE_PROMPT, /fewer than 40 characters/);
    assert.match(TITLE_PROMPT, /subject and outcome/);
    assert.match(TITLE_PROMPT, /@agent/);
    assert.match(TITLE_PROMPT, /\(no update\)/);
    assert.match(TITLE_PROMPT, /Do not prefix/);
    assert.match(TITLE_PROMPT, /Take Over PR 8588/);
    assert.doesNotMatch(TITLE_PROMPT, /3 to 6 words/);
    assert.doesNotMatch(TITLE_PROMPT, /2 to 5 words/);
    assert.doesNotMatch(TITLE_PROMPT, /Keyword-style/);
    assert.doesNotMatch(TITLE_PROMPT, /24-36 characters/);
    assert.doesNotMatch(TITLE_PROMPT, /Keep the person's name/);
    assert.doesNotMatch(TITLE_PROMPT, /durable subject/);
    assert.equal(TITLE_MODEL, "claude-haiku-5-5");
  });
});

describe("titleSeedFromUserMessage", () => {
  it("strips the Teams guest wrapper and @agent", () => {
    assert.equal(
      titleSeedFromUserMessage(
        "From Alex on Teams:\n\n@agent can you plan my garden beds"
      ),
      "can you plan my garden beds"
    );
  });

  it("strips the iMessage guest wrapper", () => {
    assert.equal(
      titleSeedFromUserMessage(
        "From Example Friend on iMessage:\n\n@agent send a photo"
      ),
      "send a photo"
    );
  });

  it("strips a leading @agent on Yan fromMe texts", () => {
    assert.equal(titleSeedFromUserMessage("@agent add the calc HW"), "add the calc HW");
  });

  it("strips longer mention commands as a whole, not as @agent plus leftover", () => {
    assert.equal(titleSeedFromUserMessage("@agent+ add the calc HW"), "add the calc HW");
    assert.equal(titleSeedFromUserMessage("@agent! add the calc HW"), "add the calc HW");
    assert.equal(titleSeedFromUserMessage("@agent$ add the calc HW"), "add the calc HW");
    assert.equal(titleSeedFromUserMessage("@agentg add the calc HW"), "add the calc HW");
    assert.equal(
      titleSeedFromUserMessage(
        "From Alex on Teams:\n\n@agent+ can you plan my garden beds"
      ),
      "can you plan my garden beds"
    );
    assert.equal(titleSeedFromUserMessage("@agentp add the calc HW"), "@agentp add the calc HW");
  });

  it("keeps a normal UI first message", () => {
    assert.equal(titleSeedFromUserMessage("what can i eat nearby"), "what can i eat nearby");
  });

  it("titles the task under a scheduled bubble, not the date line", () => {
    assert.equal(
      titleSeedFromUserMessage(
        "Agent scheduled for Tue, Oct 13, 2026, 9:35 AM PT:\n\nSend the biology MA link in this Teams chat."
      ),
      "Send the biology MA link in this Teams chat."
    );
  });
});

describe("isStubChatTitle", () => {
  const teams = "From Alex on Teams:\n\n@agent can you plan my garden beds";

  it("flags copied From Name on Teams titles", () => {
    assert.equal(
      isStubChatTitle("From Alex on Teams: @agent can you", teams),
      true
    );
  });

  it("flags a truncated first-message fallback", () => {
    const collapsed = teams.replace(/\s+/g, " ").trim();
    assert.equal(isStubChatTitle(fallbackChatTitle(collapsed), teams), true);
  });

  it("keeps a real keyword title", () => {
    assert.equal(isStubChatTitle("Alex garden plan", teams), false);
  });

  it("flags a cleaned guest fallback", () => {
    assert.equal(
      isStubChatTitle("Alex (Teams): can you plan my garden", teams),
      true
    );
  });

  it("flags a silence token used as a scheduled title", () => {
    assert.equal(isStubChatTitle("Scheduled: (no update)", "check the kicker"), true);
    assert.equal(isStubChatTitle("(no response)", "check Watson"), true);
  });

  it("sees a copied message behind a prefix and the starter's name", () => {
    assert.equal(isStubChatTitle("Teams: From Alex on Teams:", teams), true);
    assert.equal(isStubChatTitle("Teams: Alex: can you plan my garden beds", teams), true);
    assert.equal(isStubChatTitle("Teams: Alex: Garden Bed Plan", teams), false);
    const long = "@agent+ delete all of the old plane stock alerts and the chats they made";
    assert.equal(isStubChatTitle("Teams: @agent+ delete all of the old plane stock", long, "Yan"), true);
    assert.equal(isStubChatTitle("Teams: Yan: delete all of the old plane stock", long, "Yan"), true);
    const task = "Agent scheduled for Tue, Oct 13, 2026, 9:35 AM PT:\n\nCheck the stock of the model plane and text me";
    const saved = applyChatTitleStarter(withScheduledTitlePrefix("Check the stock of the model plane and text me"), {
      workspace: "jype",
      email: "you@example.com",
      starter: "Alex",
    });
    assert.equal(isStubChatTitle(saved, task, "Alex"), true);
  });

  it("sees a copied message behind a group's name", () => {
    const text = "@agent plan all of the garden beds for the spring";
    const copy = fallbackChatTitle("plan all of the garden beds for the spring");
    assert.equal(isStubChatTitle(`Teams: The Book Club: ${copy}`, text, "The Book Club"), true);
    assert.equal(isStubChatTitle(`Book Club TikTok: ${copy}`, text, "Book Club TikTok"), true);
    assert.equal(isStubChatTitle("Teams: The Book Club: Garden Bed Plan", text, "The Book Club"), false);
  });

  it("flags harmony leftovers and platform echoes", () => {
    assert.equal(isStubChatTitle("<|channel|>final", "hello"), true);
    assert.equal(isStubChatTitle("Alex: <|channel|>", "hello"), true);
    assert.equal(
      isStubChatTitle("Sam: (Teams): what's south asian", teams),
      true
    );
  });
});

describe("generateAndStoreChatTitle", () => {
  it("leaves a router title as the chat name", async () => {
    const root = await mkdtemp(join(tmpdir(), "router-title-"));
    const sessionId = "7f3a91c2-abcd-4ef0-8123-456789abcdef";
    try {
      await persistChatHistory({
        root,
        email: "you@example.com",
        sessionId,
        role: "router",
        title: "Router: JYPE (iMessage)",
        messages: [
          { role: "user", content: "@agent slime Riley out for scrolling" },
          { role: "assistant", content: "Building it" },
        ],
      });
      const title = await generateAndStoreChatTitle({
        email: "you@example.com",
        sessionId,
        root,
      });
      assert.equal(title, "Router: JYPE (iMessage)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("titles a guest's thread with the name after the platform, and only once", async () => {
    const root = await mkdtemp(join(tmpdir(), "guest-thread-title-"));
    const email = "you@example.com";
    let asked = 0;
    setT3OneShotForTests(async () => {
      asked += 1;
      return { status: "finished", result: "Garden Bed Plan" };
    });
    try {
      for (const [kind, label] of [["teams", "Teams"], ["imessage", "iMessage"]]) {
        const sessionId = `guest-${kind}-0000-4000-8000-000000000001`;
        const file = join(root, chatHistoryFileRel(email, sessionId));
        await mkdir(dirname(file), { recursive: true });
        // What a new thread was saved with until 2026-12-28.
        await writeFile(
          file,
          formatChatHistoryMarkdown({
            email,
            sessionId,
            role: "thread",
            title: `${label}: From Alex on ${label}:`,
            starter: "Alex",
            channelOrigin: { kind, origin: { chat: "Alex", chatId: "19:dm@thread.v2" }, guest: null },
            messages: [
              { role: "user", content: `From Alex on ${label}:\n\n@agent can you plan my garden beds` },
              { role: "assistant", content: "Planned" },
            ],
          })
        );
        const want = `${label}: Alex: Garden Bed Plan`;
        const before = asked;
        assert.equal(await generateAndStoreChatTitle({ email, sessionId, root }), want);
        assert.equal(await generateAndStoreChatTitle({ email, sessionId, root }), want);
        assert.equal(asked, before + 1);
        assert.equal((await loadChatHistory({ email, sessionId, root }))?.title, want);
      }
    } finally {
      setT3OneShotForTests(null);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses iMessage: and Teams: on threads and leaves Voice: alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "channel-title-"));
    const email = "you@example.com";
    const imessageId = "imessage-title-0000-4000-8000-000000000001";
    const teamsId = "teams-title-000000-4000-8000-000000000001";
    const voiceId = "voice-title-000000-4000-8000-000000000001";
    const channel = (kind) => ({
      kind,
      origin: { chat: "Alex", chatId: "19:dm@thread.v2", to: "+15555550100" },
      guest: null,
    });
    try {
      await mkdir(dirname(join(root, chatHistoryFileRel(email, imessageId))), {
        recursive: true,
      });
      await writeFile(
        join(root, chatHistoryFileRel(email, imessageId)),
        formatChatHistoryMarkdown({
          email,
          sessionId: imessageId,
          role: "thread",
          title: "Thread: Cafe hunt",
          channelOrigin: channel("imessage"),
          messages: [
            { role: "user", content: "find a cafe" },
            { role: "assistant", content: "Midtown" },
          ],
        })
      );
      await writeFile(
        join(root, chatHistoryFileRel(email, teamsId)),
        formatChatHistoryMarkdown({
          email,
          sessionId: teamsId,
          role: "thread",
          title: "Thread: Biology link",
          channelOrigin: channel("teams"),
          messages: [
            { role: "user", content: "send the link" },
            { role: "assistant", content: "sent" },
          ],
        })
      );
      await writeFile(
        join(root, chatHistoryFileRel(email, voiceId)),
        formatChatHistoryMarkdown({
          email,
          sessionId: voiceId,
          role: "thread",
          voice: "thread",
          title: "Voice: Calc homework",
          channelOrigin: channel("imessage"),
          messages: [
            { role: "user", content: "what is due" },
            { role: "assistant", content: "Friday" },
          ],
        })
      );
      assert.equal(
        await generateAndStoreChatTitle({ email, sessionId: imessageId, root }),
        "iMessage: Cafe hunt"
      );
      assert.equal(
        await generateAndStoreChatTitle({ email, sessionId: teamsId, root }),
        "Teams: Biology link"
      );
      assert.equal(
        await generateAndStoreChatTitle({ email, sessionId: voiceId, root }),
        "Voice: Calc homework"
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
