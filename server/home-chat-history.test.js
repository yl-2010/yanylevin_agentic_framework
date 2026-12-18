import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  chatHistoryDirRel,
  chatTitlesForSessions,
  chatHistoryFileRel,
  chatHistoryGroup,
  chatHistoryIsUnread,
  historySkipsDelegatedUnread,
  fallbackChatTitle,
  formatChatHistoryHint,
  formatChatHistoryMarkdown,
  groupChatHistory,
  listChatHistory,
  chatIndexPath,
  saveChatListIndex,
  listChatHistoryFiles,
  listRecentChatHistory,
  loadChatHistory,
  loadChatHistoryHint,
  loadChatLastReadMap,
  markChatHistoryRead,
  parseChatHistoryMessages,
  parseChatHistoryMeta,
  splitChatMessageFiles,
  stripVoiceRecordingNote,
  voiceRecordingLine,
  withVoiceRecordingNote,
  patchChatHistoryDeferHide,
  patchChatHistoryTitle,
  patchChatHistoryVisibility,
  persistChatHistory,
  applyChatTitleStarter,
  applyChatWorkingStatus,
  resolveChatStarter,
  reapplyChatTitleStarters,
  relativeChatAge,
  sanitizeChatTitle,
  sanitizeChatVisibility,
  ORCHESTRATOR_TITLE_PREFIX,
  SUBAGENT_TITLE_PREFIX,
  IMESSAGE_TITLE_PREFIX,
  TEAMS_TITLE_PREFIX,
  historyHidesOrchestratorThread,
  ORCHESTRATOR_GROK_MARK,
  orchestratorListTitle,
  orchestratorTitleOrigin,
  channelOriginIsGroup,
  withRoleTitlePrefix,
  withVoiceTitlePrefix,
  VOICE_TITLE_PREFIX,
  VOICE_ORCHESTRATOR_TITLE_PREFIX,
  sanitizeChatEphemeral,
  chatHistoryIsEphemeralHidden,
  EPHEMERAL_HIDE_MS,
  sanitizeSessionId,
} from "./home-chat-history.js";

const SID = "7f3a91c2-abcd-4ef0-8123-456789abcdef";
const EMAIL = "you@example.com";

describe("chat title starter", () => {
  it("skips Yan: on personal chats and keeps guest names", () => {
    assert.equal(resolveChatStarter({ email: EMAIL, starter: "Yan" }), "");
    assert.equal(
      resolveChatStarter({ email: EMAIL, starter: "Alex" }),
      "Alex"
    );
    assert.equal(
      resolveChatStarter({
        email: EMAIL,
        firstUserMessage: "From Example Friend on Teams:\n\n@agent hi",
      }),
      "Example Friend"
    );
    assert.equal(
      applyChatTitleStarter("API cost vs plan", { email: EMAIL, starter: "Yan" }),
      "API cost vs plan"
    );
    assert.equal(
      applyChatTitleStarter("Yan: API cost vs plan", { email: EMAIL }),
      "API cost vs plan"
    );
    assert.equal(
      applyChatTitleStarter("High school video grade F", {
        email: EMAIL,
        firstUserMessage: "From Example Friend on Teams:\n\n@agent the assignment",
      }),
      "Example Friend: High school video grade F"
    );
  });

  it("always prefixes JYPE with who started", () => {
    assert.equal(
      resolveChatStarter({
        workspace: "jype",
        email: EMAIL,
        starter: "Yan",
      }),
      "Yan"
    );
    assert.equal(
      applyChatTitleStarter("eBay SEO title", {
        workspace: "jype",
        email: EMAIL,
        starter: "Yan",
      }),
      "Yan: eBay SEO title"
    );
    assert.equal(
      applyChatTitleStarter("Alex: Alex English homework BS", {
        workspace: "jype",
        email: "you@example.com",
        starter: "Alex",
      }),
      "Alex: English homework BS"
    );
    assert.equal(
      applyChatTitleStarter("caber hard verb", {
        workspace: "jype",
        email: "neighbor@example.com",
      }),
      "Example Neighbor: caber hard verb"
    );
  });
});

describe("sanitizeSessionId", () => {
  it("keeps UUIDs and edu ids", () => {
    assert.equal(sanitizeSessionId(SID), SID);
    assert.equal(sanitizeSessionId("home-m5k2abc"), "home-m5k2abc");
  });

  it("rejects path junk", () => {
    assert.equal(sanitizeSessionId("../secret"), "");
    assert.equal(sanitizeSessionId("a/b"), "");
    assert.equal(sanitizeSessionId("short"), "");
  });
});

describe("paths", () => {
  it("aliases iCloud onto the Gmail folder", () => {
    assert.equal(
      chatHistoryDirRel("you@icloud.com"),
      `home/${EMAIL}/.chat-history`
    );
    assert.equal(
      chatHistoryFileRel("you@icloud.com", SID),
      `home/${EMAIL}/.chat-history/${SID}.md`
    );
  });
});

describe("format/parse markdown", () => {
  it("round-trips transcript text", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      startedAt: "2026-08-15T18:00:00.000Z",
      updatedAt: "2026-08-15T18:05:00.000Z",
      messages: [
        { role: "user", content: "add the calc HW", at: "2026-08-15T18:00:00.000Z" },
        { role: "assistant", content: "Added HW due Fri.", at: "2026-08-15T18:00:12.000Z" },
      ],
    });
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.session, SID);
    assert.equal(meta.email, EMAIL);
    assert.equal(meta.started, "2026-08-15T18:00:00.000Z");
    assert.equal(meta.preview, "add the calc HW");
    assert.equal(meta.visibility, "showing");
    assert.equal(meta.ephemeral, false);
    assert.match(md, /^visibility: showing$/m);
    assert.doesNotMatch(md, /^ephemeral:/m);
    assert.match(md, /## User — 2026-08-15T18:00:00.000Z/);
    assert.match(md, /Added HW due Fri\./);
  });

  it("keeps the recording path out of the chat file and the preview", () => {
    const path = "/tmp/voice/clip.wav";
    const line = voiceRecordingLine(path);
    const spoken = `what is due tomorrow\n\n${line}`;
    assert.match(line, /The recording is at \/tmp\/voice\/clip\.wav\./);
    assert.equal(stripVoiceRecordingNote(spoken), "what is due tomorrow");
    assert.equal(
      withVoiceRecordingNote("what is due tomorrow", spoken),
      spoken
    );
    assert.equal(withVoiceRecordingNote("From Yan on Teams:\n\nhello", "hello"), "From Yan on Teams:\n\nhello");
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      startedAt: "2026-08-15T18:00:00.000Z",
      updatedAt: "2026-08-15T18:05:00.000Z",
      messages: [
        { role: "user", content: spoken, at: "2026-08-15T18:00:00.000Z" },
        { role: "assistant", content: `Heard.\n\n${line}`, at: "2026-08-15T18:00:12.000Z" },
      ],
    });
    assert.equal(md.includes(path), false);
    assert.equal(md.includes("listen to that file"), false);
    assert.match(md, /what is due tomorrow/);
    assert.match(md, /Heard\./);
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.preview, "what is due tomorrow");
    const stale = parseChatHistoryMeta(
      `# Personal Agent chat\nsession: ${SID}\nemail: ${EMAIL}\nstarted: 2026-08-15T18:00:00.000Z\nupdated: 2026-08-15T18:05:00.000Z\nvisibility: showing\n\n## User — 2026-08-15T18:00:00.000Z\n${spoken}\n`
    );
    assert.equal(stale.preview, "what is due tomorrow");
    assert.equal(stale.preview.includes(path), false);
    const parsed = parseChatHistoryMessages(
      `## User — 2026-08-15T18:00:00.000Z\n${spoken}\n\n## Assistant — 2026-08-15T18:00:12.000Z\nHeard.\n\n${line}\n`
    );
    assert.equal(parsed[0].content, "what is due tomorrow");
    assert.equal(parsed[1].content, "Heard.");
    assert.equal(parsed.some((row) => row.content.includes(path)), false);
  });

  it("stores attached files as tiles data, not inline text", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [
        {
          role: "user",
          content: "look at this",
          at: "2026-08-15T18:00:00.000Z",
          files: [{ name: "notes.pdf", mimeType: "application/pdf" }],
        },
      ],
    });
    assert.match(md, /```chat-files/);
    assert.doesNotMatch(md, /\[1 file:/);
    const messages = parseChatHistoryMessages(md);
    assert.equal(messages[0].content, "look at this");
    assert.deepEqual(messages[0].files, [{ name: "notes.pdf", mimeType: "application/pdf" }]);
    const legacy = splitChatMessageFiles("look at this\n[2 files: a.pdf, b.png]");
    assert.equal(legacy.content, "look at this");
    assert.deepEqual(legacy.files.map((f) => f.name), ["a.pdf", "b.png"]);
    const only = splitChatMessageFiles("[1 file: scan.pdf]");
    assert.equal(only.content, "");
    assert.equal(only.files[0].name, "scan.pdf");
    const meta = parseChatHistoryMeta(
      [
        "# Personal Agent chat",
        `session: ${SID}`,
        `email: ${EMAIL}`,
        "started: 2026-08-15T18:00:00.000Z",
        "updated: 2026-08-15T18:00:00.000Z",
        "",
        "## User — 2026-08-15T18:00:00.000Z",
        "[1 file: scan.pdf]",
        "",
      ].join("\n")
    );
    assert.equal(meta.preview, "scan.pdf");
  });

  it("treats a missing visibility line as showing", () => {
    const meta = parseChatHistoryMeta(
      [
        "# Personal Agent chat",
        `session: ${SID}`,
        `email: ${EMAIL}`,
        "started: 2026-08-15T18:00:00.000Z",
        "updated: 2026-08-15T18:05:00.000Z",
        "title: Old thread",
        "",
        "## User — 2026-08-15T18:00:00.000Z",
        "hello",
        "",
      ].join("\n")
    );
    assert.equal(meta.visibility, "showing");
    assert.equal(meta.title, "Old thread");
  });

  it("round-trips hidden visibility", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      visibility: "hidden",
      messages: [{ role: "user", content: "secret" }],
    });
    assert.match(md, /^visibility: hidden$/m);
    assert.equal(parseChatHistoryMeta(md).visibility, "hidden");
  });

  it("round-trips ephemeral @agent threads", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      ephemeral: true,
      messages: [{ role: "user", content: "@agent ping" }],
    });
    assert.match(md, /^ephemeral: true$/m);
    assert.equal(parseChatHistoryMeta(md).ephemeral, true);
  });

  it("treats a missing ephemeral line as permanent", () => {
    const meta = parseChatHistoryMeta(
      [
        "# Personal Agent chat",
        `session: ${SID}`,
        `email: ${EMAIL}`,
        "started: 2026-08-15T18:00:00.000Z",
        "updated: 2026-08-15T18:05:00.000Z",
        "visibility: showing",
        "",
        "## User — 2026-08-15T18:00:00.000Z",
        "@agent ping",
        "",
      ].join("\n")
    );
    assert.equal(meta.ephemeral, false);
  });

  it("round-trips a title with spaces", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      title: "Calc homework due Friday",
      messages: [{ role: "user", content: "add the calc HW" }],
    });
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.title, "Calc homework due Friday");
    assert.match(md, /^title: Calc homework due Friday$/m);
  });

  it("round-trips starter and workspace", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      title: "Yan: eBay SEO title",
      workspace: "jype",
      starter: "Yan",
      messages: [{ role: "user", content: "@agent ebay" }],
    });
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.workspace, "jype");
    assert.equal(meta.starter, "Yan");
    assert.match(md, /^workspace: jype$/m);
    assert.match(md, /^starter: Yan$/m);
  });

  it("parses messages and widget fences", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [
        { role: "user", content: "cafes nearby", at: "2026-08-15T18:00:00.000Z" },
        {
          role: "assistant",
          content: "Cafes nearby.",
          at: "2026-08-15T18:00:12.000Z",
          widgets: [
            {
              type: "map",
              pins: [{ id: "a", lat: 47.6, lng: -122.3, title: "A" }],
            },
          ],
        },
      ],
    });
    const messages = parseChatHistoryMessages(md);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].content, "cafes nearby");
    assert.equal(messages[1].role, "assistant");
    assert.equal(messages[1].content, "Cafes nearby.");
    assert.equal(messages[1].widgets?.[0]?.type, "map");
    assert.equal(messages[1].widgets?.[0]?.pins?.[0]?.id, "a");
  });

  it("keeps consecutive assistant bubbles as separate messages", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [
        { role: "user", content: "add essay to English", at: "2026-08-16T01:00:00.000Z" },
        { role: "assistant", content: "Adding essay to English, due Fri", at: "2026-08-16T01:00:01.000Z" },
        { role: "assistant", content: "Done", at: "2026-08-16T01:00:08.000Z", endOfTurn: true },
      ],
    });
    assert.doesNotMatch(md, /end of turn/i);
    assert.doesNotMatch(md, /endOfTurn/);
    const messages = parseChatHistoryMessages(md);
    assert.equal(messages.length, 3);
    assert.equal(messages[1].content, "Adding essay to English, due Fri");
    assert.equal(messages[2].content, "Done");
    assert.equal(messages[2].role, "assistant");
  });

  it("strips a trailing agent footer from stored assistant bubbles", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [
        { role: "user", content: "@agent answer this", at: "2026-09-08T17:53:00.000Z" },
        {
          role: "assistant",
          content: "Nothing after Spanish.\n\nSent by Yan's Personal Agent",
          at: "2026-09-08T17:53:59.000Z",
        },
      ],
    });
    const messages = parseChatHistoryMessages(md);
    assert.equal(messages[1].content, "Nothing after Spanish.");
    assert.doesNotMatch(messages[1].content, /Sent by Yan's Personal Agent/);
  });

  it("appends widget fences on assistant turns", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [
        {
          role: "assistant",
          content: "Cafes nearby.",
          widgets: [
            {
              type: "map",
              pins: [{ id: "a", lat: 47.6, lng: -122.3, title: "A" }],
            },
          ],
        },
      ],
    });
    assert.match(md, /```widget map/);
    assert.match(md, /Cafes nearby\./);
  });
});

describe("formatChatHistoryHint", () => {
  it("always names the folder and current thread", () => {
    const hint = formatChatHistoryHint({
      email: EMAIL,
      currentSessionId: SID,
      recent: [],
    });
    assert.match(hint, /Projects\/\.education\/\.chat-history\//);
    assert.match(hint, new RegExp(`${SID}\\.md`));
    assert.match(hint, /Older threads: none yet/);
    assert.match(hint, /Grep\/Read/);
    assert.match(hint, /visibility: hidden/);
  });

  it("marks hidden older threads in the hint", () => {
    const hint = formatChatHistoryHint({
      email: EMAIL,
      currentSessionId: SID,
      recent: [
        {
          sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          updated: "2026-08-14T09:00:00.000Z",
          preview: "where is my phone",
          visibility: "hidden",
        },
      ],
    });
    assert.match(hint, /where is my phone  \(hidden\)/);
  });

  it("lists other threads and skips the current one", () => {
    const hint = formatChatHistoryHint({
      email: EMAIL,
      currentSessionId: SID,
      recent: [
        { sessionId: SID, updated: "2026-08-15T18:00:00.000Z", preview: "current" },
        {
          sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          updated: "2026-08-14T09:00:00.000Z",
          preview: "where is my phone",
        },
      ],
    });
    assert.match(hint, /where is my phone/);
    assert.doesNotMatch(hint, /  current$/m);
  });
});

describe("persist/list", () => {
  it("writes indefinitely and lists older sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      const older = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: older,
        messages: [{ role: "user", content: "old thread about calc" }],
      });
      const rel = await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: "new chat" },
          { role: "assistant", content: "Hi." },
        ],
      });
      assert.equal(rel, `home/${EMAIL}/.chat-history/${SID}.md`);
      const text = await readFile(join(root, rel), "utf8");
      assert.match(text, /new chat/);

      const recent = await listRecentChatHistory({
        root,
        email: EMAIL,
        excludeSessionId: SID,
      });
      assert.equal(recent.length, 1);
      assert.equal(recent[0].sessionId, older);
      assert.match(recent[0].preview, /old thread about calc/);

      const hint = await loadChatHistoryHint({
        root,
        email: EMAIL,
        currentSessionId: SID,
      });
      assert.match(hint, /old thread about calc/);
      assert.match(hint, new RegExp(`${SID}\\.md`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps original started timestamp on rewrite", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [{ role: "user", content: "first", at: "2026-08-01T00:00:00.000Z" }],
      });
      const first = await readFile(
        join(root, chatHistoryFileRel(EMAIL, SID)),
        "utf8"
      );
      const started = parseChatHistoryMeta(first).started;
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
        ],
      });
      const second = await readFile(
        join(root, chatHistoryFileRel(EMAIL, SID)),
        "utf8"
      );
      assert.equal(parseChatHistoryMeta(second).started, started);
      assert.match(second, /## Assistant/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps title across rewrites and hydrates messages", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        title: "Calc homework",
        messages: [
          { role: "user", content: "add the calc HW" },
          {
            role: "assistant",
            content: "Added.",
            widgets: [
              {
                type: "map",
                pins: [{ id: "a", lat: 47.6, lng: -122.3, title: "A" }],
              },
            ],
          },
        ],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: "add the calc HW" },
          { role: "assistant", content: "Added, due Friday." },
        ],
      });
      const loaded = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(loaded?.title, "Calc homework");
      assert.equal(loaded?.messages.length, 2);
      assert.equal(loaded?.messages[1].content, "Added, due Friday.");

      const patched = await patchChatHistoryTitle({
        root,
        email: EMAIL,
        sessionId: SID,
        title: "Friday calc HW",
      });
      assert.equal(patched, "Friday calc HW");
      const again = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(again?.title, "Friday calc HW");

      const all = await listChatHistory({ root, email: EMAIL });
      assert.equal(all.length, 1);
      assert.equal(all[0].title, "Friday calc HW");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("strips Yan: on personal persist and prefixes guest @agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-starter-"));
    const guestSid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        title: "Yan: API cost vs plan",
        starter: "Yan",
        messages: [{ role: "user", content: "what does the API cost" }],
      });
      const yan = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(yan?.title, "API cost vs plan");
      assert.equal(yan?.starter, "");

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: guestSid,
        title: "High school video grade F",
        starter: "Yan",
        messages: [
          {
            role: "user",
            content: "From Example Friend on Teams:\n\n@agent high school",
          },
        ],
      });
      const guest = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: guestSid,
      });
      assert.equal(guest?.title, "Example Friend: High school video grade F");
      assert.equal(guest?.starter, "Example Friend");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Name: on JYPE persist and nightly reapply", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-jype-starter-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        workspace: "jype",
        starter: "Yan",
        title: "eBay SEO title",
        messages: [{ role: "user", content: "@agent ebay title" }],
      });
      const loaded = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        workspace: "jype",
      });
      assert.equal(loaded?.title, "Yan: eBay SEO title");
      assert.equal(loaded?.starter, "Yan");

      await patchChatHistoryTitle({
        root,
        email: EMAIL,
        sessionId: SID,
        workspace: "jype",
        title: "battery steps redo",
      });
      const wiped = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        workspace: "jype",
      });
      assert.equal(wiped?.title, "battery steps redo");

      const changed = await reapplyChatTitleStarters(
        [
          {
            email: EMAIL,
            sessionId: SID,
            workspace: "jype",
            starter: "Yan",
          },
        ],
        root
      );
      assert.equal(changed, 1);
      const restored = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        workspace: "jype",
      });
      assert.equal(restored?.title, "Yan: battery steps redo");
      assert.equal(restored?.starter, "Yan");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits hidden threads from the UI list but keeps the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    const hiddenSid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [{ role: "user", content: "visible thread" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: hiddenSid,
        visibility: "hidden",
        messages: [{ role: "user", content: "hidden thread about calc" }],
      });
      const listed = await listChatHistory({ root, email: EMAIL });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].sessionId, SID);

      const recent = await listRecentChatHistory({ root, email: EMAIL });
      assert.equal(recent.length, 2);
      assert.ok(recent.some((row) => row.sessionId === hiddenSid && row.visibility === "hidden"));

      const loaded = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: hiddenSid,
      });
      assert.equal(loaded?.visibility, "hidden");
      assert.equal(loaded?.messages[0].content, "hidden thread about calc");

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: hiddenSid,
        messages: [
          { role: "user", content: "hidden thread about calc" },
          { role: "assistant", content: "still here" },
        ],
      });
      const again = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: hiddenSid,
      });
      assert.equal(again?.visibility, "hidden");
      assert.equal(again?.messages[1].content, "still here");
      assert.equal((await listChatHistory({ root, email: EMAIL })).length, 1);

      const shown = await patchChatHistoryVisibility({
        root,
        email: EMAIL,
        sessionId: hiddenSid,
        visibility: "showing",
      });
      assert.equal(shown, "showing");
      const restored = await listChatHistory({ root, email: EMAIL });
      assert.equal(restored.length, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits idle ephemeral @agent threads after 10 minutes", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    const keepSid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const finished = "2026-08-15T18:00:00.000Z";
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        ephemeral: true,
        messages: [
          { role: "user", content: "@agent ping", at: finished },
          { role: "assistant", content: "pong", at: finished },
        ],
      });
      const rel = chatHistoryFileRel(EMAIL, SID);
      const abs = join(root, rel);
      const text = await readFile(abs, "utf8");
      await writeFile(
        abs,
        text.replace(/^updated: .+$/m, `updated: ${finished}`),
        "utf8"
      );

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: keepSid,
        messages: [{ role: "user", content: "typed in the app" }],
      });

      const stillFresh = await listChatHistory({
        root,
        email: EMAIL,
        now: new Date("2026-08-15T18:09:00.000Z"),
      });
      assert.equal(stillFresh.length, 2);
      assert.ok(stillFresh.some((row) => row.sessionId === SID));

      const expired = await listChatHistory({
        root,
        email: EMAIL,
        now: new Date("2026-08-15T18:10:00.000Z"),
      });
      assert.equal(expired.length, 1);
      assert.equal(expired[0].sessionId, keepSid);

      const working = await listChatHistory({
        root,
        email: EMAIL,
        now: new Date("2026-08-15T18:30:00.000Z"),
        workingIds: new Set([SID]),
      });
      assert.equal(working.length, 2);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        ephemeral: false,
        messages: [
          { role: "user", content: "@agent ping" },
          { role: "assistant", content: "pong" },
          { role: "user", content: "keep this" },
        ],
      });
      const pinned = await listChatHistory({
        root,
        email: EMAIL,
        now: new Date("2026-08-15T19:00:00.000Z"),
      });
      assert.equal(pinned.length, 2);
      assert.ok(pinned.some((row) => row.sessionId === SID));
      const loaded = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
      });
      assert.equal(loaded?.ephemeral, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps ephemeral on later persists unless cleared", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        ephemeral: true,
        messages: [{ role: "user", content: "@agent ping" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: "@agent ping" },
          { role: "assistant", content: "pong" },
        ],
      });
      const loaded = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
      });
      assert.equal(loaded?.ephemeral, true);
      const kept = await readFile(join(root, chatHistoryFileRel(EMAIL, SID)), "utf8");
      assert.doesNotMatch(kept, /^ephemeralAt:/m);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stamps ephemeralAt for a defer hide and drops both when cleared", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        ephemeral: true,
        messages: [{ role: "user", content: "move the due date" }],
      });
      const abs = join(root, chatHistoryFileRel(EMAIL, SID));
      const teams = await readFile(abs, "utf8");
      assert.match(teams, /^ephemeral: true$/m);
      assert.doesNotMatch(teams, /^ephemeralAt:/m);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        ephemeral: true,
        stampEphemeralClock: true,
        messages: [
          { role: "user", content: "move the due date" },
          { role: "assistant", content: "done" },
        ],
      });
      const stamped = parseChatHistoryMeta(await readFile(abs, "utf8"));
      assert.equal(stamped.ephemeral, true);
      assert.equal(stamped.ephemeralAt, stamped.updated);

      const oldUpdated = "2026-08-15T18:00:00.000Z";
      let text = await readFile(abs, "utf8");
      text = text
        .replace(/^updated: .+$/m, `updated: ${oldUpdated}`)
        .replace(/^ephemeralAt: .+$/m, "ephemeralAt: 2026-08-15T18:01:00.000Z");
      await writeFile(abs, text, "utf8");
      const now = new Date("2026-08-15T18:10:00.000Z");
      const listed = await listChatHistory({ root, email: EMAIL, now });
      assert.ok(listed.some((row) => row.sessionId === SID));

      text = (await readFile(abs, "utf8")).replace(
        /^ephemeralAt: .+$/m,
        `ephemeralAt: ${oldUpdated}`
      );
      await writeFile(abs, text, "utf8");
      const dropped = await listChatHistory({ root, email: EMAIL, now });
      assert.equal(
        dropped.some((row) => row.sessionId === SID),
        false
      );
      const working = await listChatHistory({
        root,
        email: EMAIL,
        now,
        workingIds: new Set([SID]),
      });
      assert.ok(working.some((row) => row.sessionId === SID));

      assert.equal(
        await patchChatHistoryDeferHide({
          root,
          email: EMAIL,
          sessionId: SID,
          at: "2026-08-15T18:05:00.000Z",
        }),
        true
      );
      const afterPatch = parseChatHistoryMeta(await readFile(abs, "utf8"));
      assert.equal(afterPatch.updated, oldUpdated);
      assert.equal(afterPatch.ephemeralAt, "2026-08-15T18:05:00.000Z");

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        ephemeral: false,
        messages: [
          { role: "user", content: "move the due date" },
          { role: "assistant", content: "done" },
          { role: "user", content: "also the time" },
        ],
      });
      const cleared = await readFile(abs, "utf8");
      assert.doesNotMatch(cleared, /^ephemeral:/m);
      assert.doesNotMatch(cleared, /^ephemeralAt:/m);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats missing lastRead as read until a later persist snapshots it", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    const older = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    try {
      const rel = chatHistoryFileRel(EMAIL, older);
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(
        abs,
        formatChatHistoryMarkdown({
          email: EMAIL,
          sessionId: older,
          startedAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
          messages: [{ role: "user", content: "legacy thread" }],
        }),
        "utf8"
      );
      const listed = await listChatHistory({ root, email: EMAIL });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].unread, false);
      assert.equal((await loadChatLastReadMap({ root, email: EMAIL }))[older], undefined);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: older,
        messages: [
          { role: "user", content: "legacy thread" },
          { role: "assistant", content: "done in background" },
        ],
      });
      const after = await listChatHistory({ root, email: EMAIL });
      assert.equal(after[0].unread, true);

      const at = await markChatHistoryRead({
        root,
        email: EMAIL,
        sessionId: older,
      });
      assert.ok(at);
      const read = await listChatHistory({ root, email: EMAIL });
      assert.equal(read[0].unread, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a brand-new thread read until later bubbles land", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [{ role: "user", content: "just started" }],
      });
      const first = await listChatHistory({ root, email: EMAIL });
      assert.equal(first[0].unread, false);
      const map = await loadChatLastReadMap({ root, email: EMAIL });
      assert.ok(map[SID]);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: "just started" },
          { role: "assistant", content: "working on it" },
        ],
      });
      const second = await listChatHistory({ root, email: EMAIL });
      assert.equal(second[0].unread, true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not rewind lastRead to an older timestamp", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      const newer = await markChatHistoryRead({
        root,
        email: EMAIL,
        sessionId: SID,
        at: "2026-09-13T20:00:00.000Z",
      });
      const older = await markChatHistoryRead({
        root,
        email: EMAIL,
        sessionId: SID,
        at: "2026-09-13T19:00:00.000Z",
      });
      assert.equal(newer, "2026-09-13T20:00:00.000Z");
      assert.equal(older, "2026-09-13T20:00:00.000Z");
      const map = await loadChatLastReadMap({ root, email: EMAIL });
      assert.equal(map[SID], "2026-09-13T20:00:00.000Z");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stays read when persist asks to markRead", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-hist-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [{ role: "user", content: "@agent ping" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        markRead: true,
        messages: [
          { role: "user", content: "@agent ping" },
          { role: "assistant", content: "done" },
        ],
      });
      const listed = await listChatHistory({ root, email: EMAIL });
      assert.equal(listed[0].unread, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps channel-only orchestrators and subagents read", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-delegated-read-"));
    const subId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    try {
      const orchPath = join(root, chatHistoryFileRel(EMAIL, SID));
      await mkdir(dirname(orchPath), { recursive: true });
      await writeFile(
        orchPath,
        formatChatHistoryMarkdown({
          email: EMAIL,
          sessionId: SID,
          role: "orchestrator",
          ephemeral: true,
          updatedAt: "2026-08-24T20:00:00.000Z",
          messages: [
            { role: "user", content: "@agent one", at: "2026-08-24T19:00:00.000Z" },
            { role: "user", content: "@agent two", at: "2026-08-24T20:00:00.000Z" },
          ],
        }),
        "utf8"
      );
      await markChatHistoryRead({
        root,
        email: EMAIL,
        sessionId: SID,
        at: "2026-08-24T19:00:00.000Z",
      });
      const hidden = await listChatHistory({
        root,
        email: EMAIL,
        now: new Date("2026-08-24T20:01:00.000Z"),
      });
      assert.equal(hidden.some((row) => row.sessionId === SID), false);
      const kept = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(kept?.role, "orchestrator");
      assert.equal(kept?.messages.length, 2);
      assert.equal(
        historySkipsDelegatedUnread({ role: "orchestrator", ephemeral: true }),
        true
      );

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "orchestrator",
        ephemeral: true,
        appSpoke: true,
        messages: [
          { role: "user", content: "@agent one" },
          { role: "user", content: "typed in the app" },
          { role: "assistant", content: "on it" },
        ],
      });
      const spoke = await listChatHistory({ root, email: EMAIL });
      assert.equal(spoke.some((row) => row.sessionId === SID), false);
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: SID }))?.appSpoke,
        true
      );

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "orchestrator",
        ephemeral: true,
        appSpoke: false,
        messages: [
          { role: "user", content: "@agent one" },
          { role: "user", content: "typed in the app" },
          { role: "assistant", content: "still here" },
        ],
      });
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: SID }))?.appSpoke,
        true
      );

      await writeFile(
        join(root, chatHistoryFileRel(EMAIL, subId)),
        formatChatHistoryMarkdown({
          email: EMAIL,
          sessionId: subId,
          role: "subagent",
          ephemeral: false,
          updatedAt: "2026-08-24T21:00:00.000Z",
          messages: [{ role: "user", content: "from the app before the flag" }],
        }),
        "utf8"
      );
      await markChatHistoryRead({
        root,
        email: EMAIL,
        sessionId: subId,
        at: "2026-08-24T18:00:00.000Z",
      });
      const pinned = await listChatHistory({ root, email: EMAIL });
      const sub = pinned.find((row) => row.sessionId === subId);
      assert.equal(sub.unread, true);
      assert.equal(historySkipsDelegatedUnread({ role: "subagent", ephemeral: false }), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits orchestrators from the chat list and retitles channel workers", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-orch-hide-"));
    const voiceId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const teamsOrch = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const imessageWorker = "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa";
    const teamsWorker = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb";
    const voiceWorker = "eeeeeeee-ffff-4aaa-8bbb-cccccccccccc";
    const staleWorker = "aaaabbbb-cccc-4ddd-8eee-ffffaaaabbbb";
    const homeId = "ffffffff-aaaa-4bbb-8ccc-dddddddddddd";
    const channel = (kind, chat) => ({
      kind,
      origin: {
        chat,
        chatId: kind === "teams" ? "19:dm@thread.v2" : chat,
        to: chat,
      },
      guest: null,
    });
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "orchestrator",
        ephemeral: false,
        title: "Orchestrator: Alex (iMessage)",
        messages: [{ role: "user", content: "@agent hi" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: voiceId,
        voice: "orchestrator",
        ephemeral: false,
        title: "Voice orchestrator: Calc homework",
        messages: [{ role: "user", content: "what is due" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: teamsOrch,
        role: "orchestrator",
        title: "Orchestrator: LYPS (Teams)",
        messages: [{ role: "user", content: "@agent hi" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: imessageWorker,
        role: "subagent",
        title: "Subagent: Cafe hunt",
        channelOrigin: channel("imessage", "+15555550100"),
        messages: [{ role: "user", content: "find a cafe" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: teamsWorker,
        role: "subagent",
        title: "Subagent: Spanish link",
        channelOrigin: channel("teams", "Alex Rivera"),
        messages: [{ role: "user", content: "send the link" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: voiceWorker,
        role: "subagent",
        voice: "subagent",
        title: "Voice: Calc homework",
        channelOrigin: channel("imessage", "Alex"),
        messages: [{ role: "user", content: "what is due" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: homeId,
        title: "Battery steps",
        messages: [{ role: "user", content: "redo the steps" }],
      });
      await writeFile(
        join(root, chatHistoryFileRel(EMAIL, staleWorker)),
        formatChatHistoryMarkdown({
          email: EMAIL,
          sessionId: staleWorker,
          role: "subagent",
          title: "Subagent: Old cafe",
          channelOrigin: channel("imessage", "Alex"),
          messages: [{ role: "user", content: "old cafe" }],
        }),
        "utf8"
      );

      const listed = await listChatHistory({
        root,
        email: EMAIL,
        workingIds: new Set([SID, voiceId, teamsOrch]),
      });
      const ids = listed.map((row) => row.sessionId);
      assert.equal(ids.includes(SID), false);
      assert.equal(ids.includes(voiceId), false);
      assert.equal(ids.includes(teamsOrch), false);
      assert.equal(ids.includes(homeId), true);
      assert.equal(ids.includes(imessageWorker), true);
      assert.equal(ids.includes(teamsWorker), true);
      assert.equal(ids.includes(voiceWorker), true);
      assert.equal(ids.includes(staleWorker), true);
      assert.equal(
        listed.find((row) => row.sessionId === imessageWorker).title,
        "iMessage: Cafe hunt"
      );
      assert.equal(
        listed.find((row) => row.sessionId === teamsWorker).title,
        "Teams: Spanish link"
      );
      assert.equal(
        listed.find((row) => row.sessionId === voiceWorker).title,
        "Voice: Calc homework"
      );
      assert.equal(
        listed.find((row) => row.sessionId === staleWorker).title,
        "iMessage: Old cafe"
      );
      assert.equal(listed.find((row) => row.sessionId === homeId).title, "Battery steps");

      const kept = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(kept?.role, "orchestrator");
      assert.equal(kept?.title, "Orchestrator: Alex (iMessage)");
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: imessageWorker }))?.title,
        "iMessage: Cafe hunt"
      );
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: teamsWorker }))?.title,
        "Teams: Spanish link"
      );
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: staleWorker }))?.title,
        "Subagent: Old cafe"
      );
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: voiceWorker }))?.title,
        "Voice: Calc homework"
      );

      const withOrch = await listChatHistory({
        root,
        email: EMAIL,
        includeOrchestrators: true,
      });
      assert.equal(withOrch.some((row) => row.sessionId === SID), true);
      assert.equal(historyHidesOrchestratorThread({ role: "orchestrator" }), true);
      assert.equal(historyHidesOrchestratorThread({ voice: "transcript" }), true);
      assert.equal(
        historyHidesOrchestratorThread({ title: "Voice orchestrator: Hi" }),
        true
      );
      assert.equal(
        historyHidesOrchestratorThread({ title: "Orchestrator: JYPE (iMessage)" }),
        true
      );
      assert.equal(
        historyHidesOrchestratorThread({ role: "subagent", title: "iMessage: Cafe hunt" }),
        false
      );
      assert.equal(
        historyHidesOrchestratorThread({
          role: "subagent",
          voice: "subagent",
          title: "Voice: Hi",
        }),
        false
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears unread when working", () => {
    const rows = applyChatWorkingStatus(
      [
        { sessionId: SID, unread: true },
        { sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", unread: true },
      ],
      new Set([SID])
    );
    assert.equal(rows[0].working, true);
    assert.equal(rows[0].unread, false);
    assert.equal(rows[1].working, false);
    assert.equal(rows[1].unread, true);
    assert.equal(chatHistoryIsUnread("2026-08-24T20:00:00.000Z", "2026-08-24T19:00:00.000Z"), true);
    assert.equal(chatHistoryIsUnread("2026-08-24T19:00:00.000Z", "2026-08-24T19:00:00.000Z"), false);
    assert.equal(chatHistoryIsUnread("2026-08-24T20:00:00.000Z", ""), false);
  });
});

describe("titles", () => {
  it("sanitizes agent replies", () => {
    assert.equal(sanitizeChatTitle('"Cafe hunt near Juanita"'), "Cafe hunt near Juanita");
    assert.equal(sanitizeChatTitle("Calc homework."), "Calc homework");
    assert.equal(sanitizeChatTitle("Hello — world"), "Hello - world");
    assert.equal(
      sanitizeChatTitle(
        "assuming prasham's gone until saturday, is there a day before school starts"
      ),
      "assuming prasham's gone until saturday,"
    );
  });

  it("falls back to the first prompt", () => {
    assert.equal(fallbackChatTitle("add the calc HW"), "add the calc HW");
  });

  it("defaults visibility to showing", () => {
    assert.equal(sanitizeChatVisibility(""), "showing");
    assert.equal(sanitizeChatVisibility("SHOWING"), "showing");
    assert.equal(sanitizeChatVisibility("hidden"), "hidden");
    assert.equal(sanitizeChatVisibility("nope"), "showing");
  });

  it("keeps Scheduled: outside the 40 character cap and skips the name prefix", () => {
    const long = "spanish mastery assessment link for the group chat";
    const titled = sanitizeChatTitle(`Scheduled: ${long} extra words that should fall off the end`);
    assert.ok(titled.startsWith("Scheduled: "));
    assert.ok(titled.length > 40);
    assert.ok(titled.slice("Scheduled: ".length).length <= 40);
    assert.equal(
      applyChatTitleStarter(titled, {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      titled
    );
  });

  it("keeps Orchestrator: and Subagent: outside the 40 character cap", () => {
    assert.equal(sanitizeChatTitle("Orchestrator: Cafe hunt"), "Orchestrator: Cafe hunt");
    assert.equal(sanitizeChatTitle("Subagent: Spanish link"), "Subagent: Spanish link");
    assert.equal(sanitizeChatTitle("Orchestrator:"), "");
    assert.equal(sanitizeChatTitle("Subagent:"), "");
    assert.equal(ORCHESTRATOR_TITLE_PREFIX, "Orchestrator: ");
    assert.equal(SUBAGENT_TITLE_PREFIX, "Subagent: ");
    const long = "spanish mastery assessment link for the group chat";
    const titled = sanitizeChatTitle(
      `Orchestrator: ${long} extra words that should fall off the end`
    );
    assert.ok(titled.startsWith(ORCHESTRATOR_TITLE_PREFIX));
    assert.ok(titled.length > 40);
    assert.ok(titled.slice(ORCHESTRATOR_TITLE_PREFIX.length).length <= 40);
    const sub = sanitizeChatTitle(
      `Subagent: ${long} extra words that should fall off the end`
    );
    assert.ok(sub.startsWith(SUBAGENT_TITLE_PREFIX));
    assert.ok(sub.slice(SUBAGENT_TITLE_PREFIX.length).length <= 40);
    assert.equal(
      applyChatTitleStarter("Orchestrator: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Yan",
      }),
      "Orchestrator: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Subagent: Spanish link", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Subagent: Spanish link"
    );
  });

  it("prefixes a role title without stacking Scheduled or the other role", () => {
    assert.equal(withRoleTitlePrefix("subagent", "Cafe hunt"), "Subagent: Cafe hunt");
    assert.equal(withRoleTitlePrefix("subagent", "Cafe hunt", "imessage"), "iMessage: Cafe hunt");
    assert.equal(withRoleTitlePrefix("subagent", "Subagent: Cafe hunt", "teams"), "Teams: Cafe hunt");
    assert.equal(withRoleTitlePrefix("subagent", "iMessage: Cafe hunt", "teams"), "Teams: Cafe hunt");
    assert.equal(withRoleTitlePrefix("orchestrator", "Cafe hunt", "imessage"), "Orchestrator: Cafe hunt");
    assert.equal(withRoleTitlePrefix("orchestrator", "Cafe hunt"), "Orchestrator: Cafe hunt");
    assert.equal(
      withRoleTitlePrefix("orchestrator", "Subagent: Cafe hunt"),
      "Orchestrator: Cafe hunt"
    );
    assert.equal(
      withRoleTitlePrefix("subagent", "Scheduled: Orchestrator: Cafe hunt"),
      "Subagent: Cafe hunt"
    );
    assert.equal(withRoleTitlePrefix("orchestrator", "Scheduled:"), "Orchestrator: Chat");
    assert.equal(withRoleTitlePrefix("other", ""), "Orchestrator: Chat");
  });

  it("prefixes a voice title and drops Subagent", () => {
    assert.equal(VOICE_TITLE_PREFIX, "Voice: ");
    assert.equal(VOICE_ORCHESTRATOR_TITLE_PREFIX, "Voice orchestrator: ");
    assert.equal(withVoiceTitlePrefix("Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Subagent: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Orchestrator: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Voice: Subagent: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("iMessage: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Teams: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(
      withVoiceTitlePrefix("Cafe hunt", "orchestrator"),
      "Voice orchestrator: Cafe hunt"
    );
    assert.equal(
      withVoiceTitlePrefix("Voice: Cafe hunt", "orchestrator"),
      "Voice orchestrator: Cafe hunt"
    );
    assert.equal(
      withVoiceTitlePrefix("Voice orchestrator: Cafe hunt"),
      "Voice: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Voice: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Voice: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Voice orchestrator: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Voice orchestrator: Cafe hunt"
    );
    const long = "spanish mastery assessment link for the group chat";
    const titled = sanitizeChatTitle(
      `Voice orchestrator: ${long} extra words that should fall off the end`
    );
    assert.ok(titled.startsWith(VOICE_ORCHESTRATOR_TITLE_PREFIX));
    assert.ok(titled.slice(VOICE_ORCHESTRATOR_TITLE_PREFIX.length).length <= 40);
    assert.equal(withRoleTitlePrefix("subagent", "Cafe hunt"), "Subagent: Cafe hunt");
    assert.equal(IMESSAGE_TITLE_PREFIX, "iMessage: ");
    assert.equal(TEAMS_TITLE_PREFIX, "Teams: ");
    assert.equal(sanitizeChatTitle("iMessage: Cafe hunt"), "iMessage: Cafe hunt");
    assert.equal(sanitizeChatTitle("Teams:"), "");
    assert.equal(
      applyChatTitleStarter("iMessage: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "iMessage: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Teams: Spanish link", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Teams: Spanish link"
    );
  });

  it("names an orchestrator from the chat and the platform", () => {
    assert.equal(
      orchestratorListTitle("teams", {
        chat: "Alex Rivera",
        chatId:
          "19:1a7f4ac6-5273-47eb-8101-1a26d6d3a236_4e03777e-4fc0-4313-bbd4-158aff3fbcee@unq.gbl.spaces",
      }),
      "Orchestrator: Alex (Teams)"
    );
    assert.equal(
      orchestratorListTitle("imessage", {
        chat: "JYPE",
        chatId: "chat959093724978724799",
        chatGuid: "any;+;chat959093724978724799",
      }),
      "Orchestrator: JYPE (iMessage)"
    );
    assert.equal(
      orchestratorListTitle("imessage", {
        chat: "Nikita",
        chatGuid: "any;-;+12065550100",
      }),
      "Orchestrator: Nikita (iMessage)"
    );
    assert.equal(
      orchestratorListTitle("teams", {
        chat: "LYPS",
        chatId: "19:abc@thread.v2",
      }),
      "Orchestrator: LYPS (Teams)"
    );
    assert.equal(
      orchestratorListTitle("teams", {
        chat: "Class of 2028",
        chatId: "19:class@thread.v2",
      }),
      "Orchestrator: Class of 2028 (Teams)"
    );
    const long = orchestratorListTitle("imessage", {
      chat: "The International Society of Very Long Group Names Indeed",
      chatGuid: "any;+;chat1",
    });
    assert.ok(long.startsWith("Orchestrator: "));
    assert.ok(long.endsWith(" (iMessage)"));
    assert.ok(long.slice("Orchestrator: ".length).length <= 40);
    assert.equal(
      orchestratorListTitle(
        "teams",
        {
          chat: "Alex Rivera",
          chatId:
            "19:1a7f4ac6-5273-47eb-8101-1a26d6d3a236_4e03777e-4fc0-4313-bbd4-158aff3fbcee@unq.gbl.spaces",
        },
        "agentg"
      ),
      "Orchestrator: [grok] Alex (Teams)"
    );
    assert.equal(
      orchestratorListTitle(
        "imessage",
        {
          chat: "JYPE",
          chatId: "chat959093724978724799",
          chatGuid: "any;+;chat959093724978724799",
        },
        "grok"
      ),
      "Orchestrator: [grok] JYPE (iMessage)"
    );
    assert.equal(channelOriginIsGroup("tiktok", { group: "1" }), true);
    assert.equal(channelOriginIsGroup("tiktok", { group: "0" }), false);
    assert.equal(channelOriginIsGroup("tiktok", {}), null);
    assert.equal(channelOriginIsGroup("tiktok", { group: "yes" }), null);
    assert.equal(
      orchestratorListTitle("tiktok", { chat: "Yan", group: "0" }),
      "Orchestrator: Yan (TikTok)"
    );
    assert.equal(
      orchestratorListTitle("tiktok", { chat: "JYPE", group: "1" }, "agentg"),
      "Orchestrator: [grok] JYPE (TikTok)"
    );
    assert.equal(channelOriginIsGroup("instagram", { group: "1" }), true);
    assert.equal(channelOriginIsGroup("instagram", { group: "0" }), false);
    assert.equal(channelOriginIsGroup("instagram", {}), null);
    assert.equal(channelOriginIsGroup("instagram", { group: "yes" }), null);
    assert.equal(
      orchestratorListTitle("instagram", { chat: "Yan", group: "0" }),
      "Orchestrator: Yan (Instagram)"
    );
    assert.equal(
      orchestratorListTitle("instagram", { chat: "JYPE", group: "1" }, "agentg"),
      "Orchestrator: [grok] JYPE (Instagram)"
    );
    assert.equal(ORCHESTRATOR_GROK_MARK, "[grok] ");
    const grokLong = orchestratorListTitle(
      "imessage",
      {
        chat: "The International Society of Very Long Group Names Indeed",
        chatGuid: "any;+;chat1",
      },
      "agentg"
    );
    assert.ok(grokLong.startsWith("Orchestrator: [grok] "));
    assert.ok(grokLong.endsWith(" (iMessage)"));
    assert.ok(grokLong.slice("Orchestrator: ".length).length <= 40);
    assert.equal(sanitizeChatTitle(grokLong), grokLong);
  });

  it("replaces a DM phone number with a person label", () => {
    const phone = {
      chat: "+15555550100",
      chatId: "+15555550100",
      to: "+15555550100",
      handle: "+15555550100",
      chatGuid: "any;-;+15555550100",
    };
    const titled = orchestratorTitleOrigin("imessage", phone, "Alex");
    assert.equal(titled.chat, "+15555550100");
    assert.equal(titled.to, "+15555550100");
    assert.equal(titled.titleName, "Alex");
    assert.equal(
      orchestratorListTitle("imessage", titled),
      "Orchestrator: Alex (iMessage)"
    );
    assert.equal(
      orchestratorListTitle(
        "imessage",
        orchestratorTitleOrigin("imessage", phone, "Some Oracle"),
        "agentg"
      ),
      "Orchestrator: [grok] Some Oracle (iMessage)"
    );
    assert.equal(orchestratorTitleOrigin("imessage", phone, ""), phone);
    assert.equal(
      orchestratorListTitle("imessage", phone),
      "Orchestrator: +15555550100 (iMessage)"
    );
    const group = { chat: "+15555550100", chatGuid: "any;+;chat1" };
    assert.equal(orchestratorTitleOrigin("imessage", group, "Alex"), group);
    const named = { chat: "Nikita", chatGuid: "any;-;+12065550100" };
    assert.equal(orchestratorTitleOrigin("imessage", named, "Nikita"), named);
    const teams = {
      chat: "Alex Rivera",
      chatId:
        "19:1a7f4ac6-5273-47eb-8101-1a26d6d3a236_4e03777e-4fc0-4313-bbd4-158aff3fbcee@unq.gbl.spaces",
    };
    assert.equal(orchestratorTitleOrigin("teams", teams, "Alex"), teams);
  });

  it("treats only explicit true as ephemeral", () => {
    assert.equal(sanitizeChatEphemeral(""), false);
    assert.equal(sanitizeChatEphemeral("true"), true);
    assert.equal(sanitizeChatEphemeral("TRUE"), true);
    assert.equal(sanitizeChatEphemeral("false"), false);
    assert.equal(EPHEMERAL_HIDE_MS, 10 * 60 * 1000);
    assert.equal(
      chatHistoryIsEphemeralHidden(
        { sessionId: SID, ephemeral: true, updated: "2026-08-15T18:00:00.000Z" },
        new Date("2026-08-15T18:09:59.000Z")
      ),
      false
    );
    assert.equal(
      chatHistoryIsEphemeralHidden(
        { sessionId: SID, ephemeral: true, updated: "2026-08-15T18:00:00.000Z" },
        new Date("2026-08-15T18:10:00.000Z")
      ),
      true
    );
    const stamped = {
      sessionId: SID,
      ephemeral: true,
      updated: "2020-01-01T00:00:00.000Z",
      ephemeralAt: "2026-08-15T18:00:00.000Z",
    };
    assert.equal(
      chatHistoryIsEphemeralHidden(stamped, new Date("2026-08-15T18:09:00.000Z")),
      false
    );
    assert.equal(
      chatHistoryIsEphemeralHidden(stamped, new Date("2026-08-15T18:10:00.000Z")),
      true
    );
    assert.equal(
      chatHistoryIsEphemeralHidden(
        stamped,
        new Date("2026-08-15T18:10:00.000Z"),
        new Set([SID])
      ),
      false
    );
  });
});

describe("grouping", () => {
  const tz = "America/Los_Angeles";
  const now = new Date("2026-08-15T20:00:00.000Z");

  it("uses compact relative time", () => {
    assert.equal(relativeChatAge("2026-08-15T19:59:30.000Z", now), "now");
    assert.equal(relativeChatAge("2026-08-15T19:44:00.000Z", now), "16m");
    assert.equal(relativeChatAge("2026-08-15T18:00:00.000Z", now), "2h");
  });

  it("groups today, weekdays, and older", () => {
    const chats = [
      { sessionId: "a", updated: "2026-08-15T19:00:00.000Z" },
      { sessionId: "b", updated: "2026-08-14T19:00:00.000Z" },
      { sessionId: "c", updated: "2026-08-12T19:00:00.000Z" },
      { sessionId: "d", updated: "2026-07-01T19:00:00.000Z" },
    ];
    const sections = groupChatHistory(chats, now, tz);
    assert.equal(sections[0].label, "Today");
    assert.equal(sections[0].showAge, true);
    assert.equal(sections[1].label, "Yesterday");
    assert.equal(chatHistoryGroup("2026-08-12T19:00:00.000Z", now, tz).label, "Wednesday");
    assert.equal(sections.at(-1)?.label, "Older");
    assert.equal(sections.at(-1)?.chats[0].sessionId, "d");
  });

  it("keeps a Seattle morning chat in Today after UTC midnight", () => {
    const evening = new Date("2026-09-16T04:01:00.000Z");
    assert.equal(
      chatHistoryGroup("2026-09-15T15:00:00.000Z", evening, tz).label,
      "Today"
    );
    assert.equal(
      chatHistoryGroup("2026-09-15T06:30:00.000Z", evening, tz).label,
      "Yesterday"
    );
  });
});

describe("chat titles for usage threads", () => {
  it("returns stored titles for the requested sessions only", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-titles-"));
    const personal = join(root, "home/preview@example.com/.chat-history");
    const jype = join(root, "home/projects/jype/.chat-history");
    await mkdir(personal, { recursive: true });
    await mkdir(jype, { recursive: true });
    const personalId = "session-abc1";
    const jypeId = "jype-session1";
    const skippedId = "session-skip";
    await writeFile(
      join(personal, `${personalId}.md`),
      formatChatHistoryMarkdown({
        email: "preview@example.com",
        sessionId: personalId,
        title: "Cafe hunt near Juanita",
        messages: [{ role: "user", content: "coffee nearby", at: "2026-10-26T07:16:00.000Z" }],
      })
    );
    await writeFile(
      join(personal, `${skippedId}.md`),
      formatChatHistoryMarkdown({
        email: "preview@example.com",
        sessionId: skippedId,
        title: "Should stay out",
        messages: [{ role: "user", content: "nope", at: "2026-10-26T07:16:00.000Z" }],
      })
    );
    await writeFile(
      join(jype, `${jypeId}.md`),
      formatChatHistoryMarkdown({
        email: "preview@example.com",
        sessionId: jypeId,
        workspace: "jype",
        title: "Rugby flight",
        messages: [{ role: "user", content: "book it", at: "2026-10-26T07:16:00.000Z" }],
      })
    );
    await writeFile(join(personal, "session-empty.md"), "session: session-empty\n");
    try {
      const titles = await chatTitlesForSessions([personalId, jypeId, "session-empty", "missing12"], root);
      assert.deepEqual(titles, {
        [personalId]: "Cafe hunt near Juanita",
        [jypeId]: "Rugby flight",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("orchestrator mail metadata", () => {
  const parent = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const childA = "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa";
  const childB = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb";
  const agent = "bc-df5b1fe4-6d79-5f3d-b589-520b4f60283c";
  const key = "team:family:yan:home";
  const bubble = 'From "Cafe hunt": send the link';

  it("round-trips role, agent, parent, scope, lock, key, and children", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      title: "Orchestrator: Cafe hunt",
      role: "orchestrator",
      cursorAgent: agent,
      parentSession: parent,
      mailScope: "family",
      modelLock: "composer",
      orchestratorKey: key,
      children: [childA, childB],
      messages: [{ role: "user", content: "start" }],
    });
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.role, "orchestrator");
    assert.equal(meta.cursorAgent, agent);
    assert.equal(meta.parentSession, parent);
    assert.equal(meta.mailScope, "family");
    assert.equal(meta.modelLock, "composer");
    assert.equal(meta.orchestratorKey, key);
    assert.deepEqual(meta.children, [childA, childB]);
    assert.match(md, /^role: orchestrator$/m);
    assert.match(md, new RegExp(`^orchestratorKey: ${key}$`, "m"));
    assert.match(md, new RegExp(`^children: ${childA},${childB}$`, "m"));
    assert.doesNotMatch(md, /^mailScope: $/m);

    const omitted = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      role: "",
      mailScope: "nope",
      modelLock: "",
      messages: [{ role: "user", content: "start" }],
    });
    assert.doesNotMatch(omitted, /^role:/m);
    assert.doesNotMatch(omitted, /^mailScope:/m);
    assert.doesNotMatch(omitted, /^modelLock:/m);
  });

  it("round-trips the worker channel and guest", () => {
    const channelOrigin = {
      kind: "teams",
      origin: { chat: "Alex", chatId: "19:dm@thread.v2", to: "19:dm@thread.v2", text: "@agent hi" },
      guest: {
        displayName: "Alex",
        slug: "alex-rivera",
        audience: { kind: "dm", threadLabel: "", gradeWide: false, viewers: [] },
      },
    };
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      role: "subagent",
      channelOrigin,
      messages: [{ role: "user", content: "From Alex on Teams:\n\n@agent hi" }],
    });
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.channelOrigin.kind, "teams");
    assert.equal(meta.channelOrigin.origin.chat, "Alex");
    assert.equal(meta.channelOrigin.guest.displayName, "Alex");
    assert.equal(meta.channelOrigin.guest.audience.kind, "dm");
  });

  it("keeps mail-from off the bubble text", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [
        {
          role: "user",
          content: bubble,
          mailFrom: parent,
          at: "2026-08-15T18:00:00.000Z",
        },
      ],
    });
    assert.match(md, new RegExp(`^mail-from: ${parent}$`, "m"));
    assert.match(md, new RegExp(`mail-from: ${parent}\\n\\nFrom "Cafe hunt"`));
    const messages = parseChatHistoryMessages(md);
    assert.equal(messages[0].mailFrom, parent);
    assert.equal(messages[0].content, bubble);
    assert.doesNotMatch(messages[0].content, /mail-from/);
    assert.equal(parseChatHistoryMeta(md).preview, bubble);

    const unsafe = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      messages: [{ role: "user", content: bubble, mailFrom: "nope" }],
    });
    assert.doesNotMatch(unsafe, /mail-from/);
    assert.equal(parseChatHistoryMessages(unsafe)[0].content, bubble);
    assert.equal(parseChatHistoryMessages(unsafe)[0].mailFrom, undefined);
  });

  it("keeps header fields on later persists and lists role with parent", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-mail-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        title: "Orchestrator: Cafe hunt",
        role: "orchestrator",
        cursorAgent: agent,
        parentSession: parent,
        mailScope: "family",
        modelLock: "composer",
        orchestratorKey: key,
        children: [childA, childB],
        messages: [{ role: "user", content: bubble, mailFrom: parent }],
      });
      const first = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(first?.role, "orchestrator");
      assert.equal(first?.cursorAgent, agent);
      assert.equal(first?.parentSession, parent);
      assert.equal(first?.mailScope, "family");
      assert.equal(first?.modelLock, "composer");
      assert.equal(first?.orchestratorKey, key);
      assert.deepEqual(first?.children, [childA, childB]);
      assert.equal(first?.messages[0].mailFrom, parent);
      assert.equal(first?.messages[0].content, bubble);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: bubble, mailFrom: parent },
          { role: "assistant", content: "sent" },
        ],
      });
      const kept = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(kept?.role, "orchestrator");
      assert.equal(kept?.cursorAgent, agent);
      assert.equal(kept?.parentSession, parent);
      assert.equal(kept?.mailScope, "family");
      assert.equal(kept?.modelLock, "composer");
      assert.equal(kept?.orchestratorKey, key);
      assert.deepEqual(kept?.children, [childA, childB]);
      assert.equal(kept?.title, "Orchestrator: Cafe hunt");

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "subagent",
        modelLock: "grok",
        mailScope: "open",
        messages: [
          { role: "user", content: bubble, mailFrom: parent },
          { role: "assistant", content: "sent" },
        ],
      });
      const next = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(next?.role, "subagent");
      assert.equal(next?.modelLock, "grok");
      assert.equal(next?.mailScope, "open");
      assert.equal(next?.cursorAgent, agent);
      assert.equal(next?.orchestratorKey, key);

      const files = await listChatHistoryFiles({ root, email: EMAIL });
      const row = files.find((item) => item.sessionId === SID);
      assert.equal(row?.role, "subagent");
      assert.equal(row?.parentSession, parent);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("write chat headers", () => {
  const pageId = "01JNK7Q8F3A2M6Y4C9D1E5B7H0";
  const batchId = "01JNK8BATCH000000000000000";
  const writeId = "write-session-0001-4000-8000-000000000001";
  const homeId = "home-session-00001-4000-8000-000000000001";

  it("keeps origin, page, batch, and grok-fast on rewrite", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-write-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: writeId,
        title: "Torque diagram",
        origin: "write",
        writePage: pageId,
        writeBatch: batchId,
        modelLock: "grok-fast",
        messages: [{ role: "user", content: "circle the force", at: "2026-11-30T18:00:00.000Z" }],
      });
      const text = await readFile(join(root, chatHistoryFileRel(EMAIL, writeId)), "utf8");
      assert.match(text, /^origin: write$/m);
      assert.match(text, new RegExp(`^writePage: ${pageId}$`, "m"));
      assert.match(text, new RegExp(`^writeBatch: ${batchId}$`, "m"));
      assert.match(text, /^modelLock: grok-fast$/m);
      assert.match(text, /^visibility: hidden$/m);
      assert.match(text, /^writeVisibility: showing$/m);
      assert.doesNotMatch(text, /^workspace:/m);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: writeId,
        messages: [
          { role: "user", content: "circle the force", at: "2026-11-30T18:00:00.000Z" },
          { role: "assistant", content: "typed next to the arrow", at: "2026-11-30T18:01:00.000Z" },
        ],
      });
      const kept = await loadChatHistory({ root, email: EMAIL, sessionId: writeId });
      assert.equal(kept?.origin, "write");
      assert.equal(kept?.writePage, pageId);
      assert.equal(kept?.writeBatch, batchId);
      assert.equal(kept?.modelLock, "grok-fast");
      assert.equal(kept?.visibility, "hidden");
      assert.equal(kept?.writeVisibility, "showing");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("filters origin=write and leaves the unfiltered list intact", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-write-list-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: writeId,
        title: "Torque diagram",
        origin: "write",
        writePage: pageId,
        writeBatch: batchId,
        modelLock: "grok-fast",
        messages: [{ role: "user", content: "circle the force", at: "2026-11-30T18:00:00.000Z" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: homeId,
        title: "Calc homework",
        messages: [{ role: "user", content: "due Friday", at: "2026-11-30T17:00:00.000Z" }],
      });
      const filtered = await listChatHistory({ root, email: EMAIL, origin: "write" });
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].sessionId, writeId);
      assert.equal(filtered[0].origin, "write");
      assert.equal(filtered[0].writePage, pageId);
      assert.equal(filtered[0].writeBatch, batchId);
      const all = await listChatHistory({ root, email: EMAIL });
      assert.deepEqual(
        all.map((row) => row.sessionId),
        [homeId]
      );
      const home = all.find((row) => row.sessionId === homeId);
      assert.equal(home.origin, undefined);
      assert.equal(home.writePage, undefined);
      const ignored = await listChatHistory({ root, email: EMAIL, origin: "nope" });
      assert.deepEqual(
        ignored.map((row) => row.sessionId),
        [homeId]
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("splits Chat tab and Write visibility, and leaves an old file where it is listed today", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-split-"));
    const oldWrite = "old-write-0000001-4000-8000-000000000001";
    const oldHome = "old-home-00000001-4000-8000-000000000001";
    const shownHome = "show-home-0000001-4000-8000-000000000001";
    try {
      const oldWriteMd = formatChatHistoryMarkdown({
        email: EMAIL,
        sessionId: oldWrite,
        origin: "write",
        visibility: "showing",
        title: "Old torque",
        messages: [{ role: "user", content: "old write", at: "2026-11-01T18:00:00.000Z" }],
      });
      const oldHomeMd = formatChatHistoryMarkdown({
        email: EMAIL,
        sessionId: oldHome,
        visibility: "showing",
        title: "Old calc",
        messages: [{ role: "user", content: "old home", at: "2026-11-01T17:00:00.000Z" }],
      });
      assert.doesNotMatch(oldWriteMd, /^writeVisibility:/m);
      assert.doesNotMatch(oldHomeMd, /^writeVisibility:/m);
      const dir = join(root, chatHistoryDirRel(EMAIL));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${oldWrite}.md`), oldWriteMd);
      await writeFile(join(dir, `${oldHome}.md`), oldHomeMd);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: writeId,
        origin: "write",
        messages: [{ role: "user", content: "new write", at: "2026-11-30T18:00:00.000Z" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: homeId,
        messages: [{ role: "user", content: "new home", at: "2026-11-30T17:00:00.000Z" }],
      });

      const main = async () => listChatHistory({ root, email: EMAIL });
      const write = async () => listChatHistory({ root, email: EMAIL, origin: "write" });
      const ids = (rows) => rows.map((row) => row.sessionId).sort();
      assert.deepEqual(ids(await main()), [oldHome, oldWrite, homeId].sort());
      assert.deepEqual(ids(await write()), [oldWrite, writeId].sort());

      assert.equal(
        await patchChatHistoryVisibility({
          root,
          email: EMAIL,
          sessionId: writeId,
          list: "main",
          visibility: "showing",
        }),
        "showing"
      );
      assert.deepEqual(ids(await main()), [oldHome, oldWrite, homeId, writeId].sort());
      assert.deepEqual(ids(await write()), [oldWrite, writeId].sort());

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: writeId,
        messages: [
          { role: "user", content: "new write", at: "2026-11-30T18:00:00.000Z" },
          { role: "assistant", content: "kept on the Chat tab", at: "2026-11-30T18:02:00.000Z" },
        ],
      });
      const stuck = await loadChatHistory({ root, email: EMAIL, sessionId: writeId });
      assert.equal(stuck?.visibility, "showing");
      assert.equal(stuck?.writeVisibility, "showing");
      assert.ok(ids(await main()).includes(writeId));

      assert.equal(
        await patchChatHistoryVisibility({
          root,
          email: EMAIL,
          sessionId: writeId,
          list: "write",
          visibility: "hidden",
        }),
        "hidden"
      );
      assert.ok(ids(await main()).includes(writeId));
      assert.equal(ids(await write()).includes(writeId), false);

      assert.equal(
        await patchChatHistoryVisibility({
          root,
          email: EMAIL,
          sessionId: homeId,
          list: "write",
          visibility: "showing",
        }),
        "showing"
      );
      assert.ok(ids(await write()).includes(homeId));
      assert.ok(ids(await main()).includes(homeId));
      assert.equal(
        await patchChatHistoryVisibility({
          root,
          email: EMAIL,
          sessionId: homeId,
          visibility: "hidden",
        }),
        "hidden"
      );
      assert.equal(ids(await main()).includes(homeId), false);
      assert.ok(ids(await write()).includes(homeId));

      assert.equal(
        await patchChatHistoryVisibility({
          root,
          email: EMAIL,
          sessionId: oldWrite,
          visibility: "hidden",
        }),
        "hidden"
      );
      const pinned = await loadChatHistory({ root, email: EMAIL, sessionId: oldWrite });
      assert.equal(pinned?.visibility, "hidden");
      assert.equal(pinned?.writeVisibility, "showing");
      assert.equal(ids(await main()).includes(oldWrite), false);
      assert.ok(ids(await write()).includes(oldWrite));

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: shownHome,
        messages: [{ role: "user", content: "plain", at: "2026-11-30T16:00:00.000Z" }],
      });
      const plain = await loadChatHistory({ root, email: EMAIL, sessionId: shownHome });
      assert.equal(plain?.visibility, "showing");
      assert.equal(plain?.writeVisibility, "hidden");
      assert.equal(ids(await write()).includes(shownHome), false);
      assert.ok(ids(await main()).includes(oldHome));
      assert.equal(ids(await write()).includes(oldHome), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("parallel history index writes keep the file", async () => {
    const dir = join(tmpdir(), `yl-chat-index-${process.pid}`, "Library", "CloudStorage", "fake");
    const row = { role: "", parentSession: "", origin: "", sessionId: "abc" };
    const map = new Map([["abc", { mtimeMs: 1, size: 2, row }]]);
    try {
      await Promise.all(Array.from({ length: 12 }, () => saveChatListIndex(dir, map)));
      const parsed = JSON.parse(await readFile(chatIndexPath(dir), "utf8"));
      assert.equal(parsed.files.abc.size, 2);
    } finally {
      await unlink(chatIndexPath(dir)).catch(() => {});
    }
  });
});
