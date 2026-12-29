import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  chatHistoryDirRel,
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
  ROUTER_TITLE_PREFIX,
  THREAD_TITLE_PREFIX,
  IMESSAGE_TITLE_PREFIX,
  TEAMS_TITLE_PREFIX,
  historyHidesRouterThread,
  ROUTER_GROK_MARK,
  routerListTitle,
  routerTitleOrigin,
  channelOriginIsGroup,
  withRoleTitlePrefix,
  withVoiceTitlePrefix,
  VOICE_TITLE_PREFIX,
  VOICE_ROUTER_TITLE_PREFIX,
  sanitizeChatEphemeral,
  chatHistoryIsEphemeralHidden,
  EPHEMERAL_HIDE_MS,
  sanitizeSessionId,
  replaceFile,
  moveChatHistory,
} from "./home-chat-history.js";
import { JYPE_DIR } from "./onedrive-projects.js";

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
      applyChatTitleStarter("Library book renewal", {
        email: EMAIL,
        firstUserMessage: "From Example Friend on Teams:\n\n@agent the assignment",
      }),
      "Example Friend: Library book renewal"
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
      applyChatTitleStarter("Shop page title", {
        workspace: "jype",
        email: EMAIL,
        starter: "Yan",
      }),
      "Yan: Shop page title"
    );
    assert.equal(
      applyChatTitleStarter("Alex: Alex Reading list ideas", {
        workspace: "jype",
        email: "you@example.com",
        starter: "Alex",
      }),
      "Alex: Reading list ideas"
    );
    assert.equal(
      applyChatTitleStarter("Garden watering plan", {
        workspace: "jype",
        email: "neighbor@example.com",
      }),
      "Example Neighbor: Garden watering plan"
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

/** None of these folders is there, so nothing is written even without the check. */
describe("a test without its own folder", () => {
  it("cannot write a chat to the real one", async () => {
    const file = join(JYPE_DIR, "a-test", "a.md");
    await assert.rejects(replaceFile(file, "test"), /a test may not write/);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  });

  it("cannot move a chat out of it or into it, or make a folder there", async () => {
    const chat = { email: "you@example.com", sessionId: "a-test-chat-0001", workspace: "" };
    await assert.rejects(moveChatHistory(chat, { ...chat, workspace: "jype" }), /a test may not write/);
    const dir = join(JYPE_DIR, "a-test", ".chat-history");
    await assert.rejects(replaceFile(join(dir, "a.md"), "test"), /a test may not write/);
    assert.equal(existsSync(join(JYPE_DIR, "a-test")), false);
  });

  it("is a test also when it runs with plain node", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plain-node-"));
    const file = join(dir, "a.test.mjs");
    const from = (name) => JSON.stringify(new URL(name, import.meta.url).href);
    await writeFile(file, `import { replaceFile } from ${from("./home-chat-history.js")};
import { listDelegateWatches, rememberDelegateWatch } from ${from("./delegate-watch.js")};
await replaceFile(${JSON.stringify(join(JYPE_DIR, "a-test", "a.md"))}, "test").then(() => console.log("wrote"), (err) => console.log(err.message));
const before = listDelegateWatches().length;
rememberDelegateWatch({ sessionId: "a", email: "you@example.com" });
console.log("watches", before, listDelegateWatches().length);
`);
    const env = { ...process.env, NODE_TEST_CONTEXT: "", DELEGATE_WATCH_FILE: "", HOME: dir };
    const out = execFileSync(process.execPath, [file], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    assert.equal(out, "a test may not write to the real project folders\nwatches 0 1\n");
    await rm(dir, { recursive: true });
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
      title: "Yan: Shop page title",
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
        title: "Library book renewal",
        starter: "Yan",
        messages: [
          {
            role: "user",
            content: "From Example Friend on Teams:\n\n@agent library book",
          },
        ],
      });
      const guest = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: guestSid,
      });
      assert.equal(guest?.title, "Example Friend: Library book renewal");
      assert.equal(guest?.starter, "Example Friend");

      // The apps style a leading "Name: " as a modifier only because the row names the starter.
      const rows = new Map(
        (await listChatHistory({ root, email: EMAIL })).map((row) => [row.sessionId, row])
      );
      assert.equal(rows.get(guestSid)?.starter, guest?.starter);
      assert.equal("starter" in rows.get(SID), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the other person's name on the owner's DM thread through a nightly retitle and a move", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-dm-starter-"));
    const row = { root, email: EMAIL, sessionId: SID };
    const load = () => loadChatHistory(row);
    const save = (starter) =>
      persistChatHistory({
        ...row,
        role: "thread",
        starter,
        channelOrigin: { kind: "teams", origin: { chat: "Alex Example", chatId: "19:a_b@unq.gbl.spaces" }, guest: null },
        messages: [{ role: "user", content: "@agent plan the garden" }],
      });
    try {
      await persistChatHistory({ ...row, title: "Garden Plan", messages: [{ role: "user", content: "@agent plan the garden" }] });
      await save("Alex");
      assert.equal((await load())?.title, "Teams: Alex: Garden Plan");
      // The nightly job writes a title with no name and no prefix.
      await patchChatHistoryTitle({ ...row, title: "Garden Bed Plan" });
      assert.equal(await reapplyChatTitleStarters([{ email: EMAIL, sessionId: SID }], root), 1);
      assert.equal((await load())?.title, "Alex: Garden Bed Plan");
      const [listed] = await listChatHistory({ root, email: EMAIL });
      assert.deepEqual([listed.title, listed.starter], ["Teams: Alex: Garden Bed Plan", "Alex"]);
      await save("Jordan");
      assert.equal((await load())?.title, "Teams: Jordan: Garden Bed Plan");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists the owner's own group threads under the group's name, and a guest's under theirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-group-name-"));
    const teams = (groupName, chat = groupName) => ({ kind: "teams", origin: { chat, chatId: "19:x@thread.v2", groupName } });
    const text = (chat) => ({ kind: "imessage", origin: { chat, chatId: "chat1", to: chat, chatGuid: "any;+;chat1" } });
    const tiktok = (chat) => ({ kind: "tiktok", origin: { chat, chatId: "1", to: "1", group: "1" } });
    const TITLE = "Garden Bed Plan: Part 2";
    const cases = [
      [teams("Book Club"), "", "Book Club Teams", "Book Club"],
      [teams("Book Club"), "Alex", "Alex Teams", "Alex"],
      [teams("Build: Bot 🤖"), "", "Build: Bot 🤖 Teams", "Build: Bot 🤖"],
      [teams("Teams: Night"), "", "Teams: Night Teams", "Teams: Night"],
      [teams("Food, Friends"), "", "Food, Friends Teams", "Food, Friends"],
      [teams("The Neighborhood Garden and Composting Group"), "", "The Neighborhood Garden… Teams", "The Neighborhood Garden…"],
      [teams("🌱".repeat(30)), "", `${"🌱".repeat(23)}… Teams`, `${"🌱".repeat(23)}…`],
      [text("Book Club"), "", "Book Club iMessage", "Book Club"],
      [tiktok("Book Club"), "", "Book Club TikTok", "Book Club TikTok"],
      // No name of its own. Its members are not one.
      [teams("", "Alex Example, Jordan Example"), "", "Teams", undefined],
      [teams(undefined, "Alex Example, Jordan Example"), "", "Teams", undefined],
      [text("chat1"), "", "iMessage", undefined],
      [tiktok("\u2068Alex\u2069, \u2068Jordan\u2069"), "", "TikTok", "TikTok"],
      [tiktok("\u2068Alex\u2069, \u2068Jordan\u2069"), "Alex", "Alex Thread", "Alex"],
    ];
    const source = await readFile(new URL("../home/chatbot.js", import.meta.url), "utf8");
    const block = source.match(/const TITLE_MODIFIERS = [\s\S]*?\n {2}}\n/)?.[0];
    const split = new Function(`${block}\nreturn splitChatTitle;`)();
    const id = (i) => `group-thread-${String(i).padStart(4, "0")}`;
    try {
      for (const [i, [channelOrigin, starter]] of cases.entries()) {
        const row = { root, email: EMAIL, sessionId: id(i) };
        await persistChatHistory({
          ...row, role: "thread", starter, channelOrigin, title: withRoleTitlePrefix("thread", "Garden", channelOrigin.kind),
          messages: [{ role: "user", content: "@agent plan the garden beds for the spring" }],
        });
        // The nightly job writes over the title line, and nothing there has the group.
        await patchChatHistoryTitle({ ...row, title: channelOrigin.kind === "tiktok" && !starter ? `Thread: ${TITLE}` : TITLE });
        await reapplyChatTitleStarters([row], root);
        if (channelOrigin.kind === "tiktok" && starter) await patchChatHistoryTitle({ ...row, title: `Thread: ${starter}: ${TITLE}` });
        const saved = await loadChatHistory(row);
        assert.equal(saved.starter, starter);
      }
      const rows = new Map((await listChatHistory({ root, email: EMAIL })).map((row) => [row.sessionId, row]));
      for (const [i, [, , label, starter]] of cases.entries()) {
        const row = rows.get(id(i));
        assert.equal(row.starter, starter, label);
        assert.deepEqual(split(row.title, row.starter), { label, rest: TITLE });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists a JYPE chat under the saved sender of its first message, and the nightly job changes nothing there", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-jype-names-"));
    const channelOrigin = { kind: "teams", origin: { chat: "JYPE", chatId: "19:x@thread.v2" } };
    const cases = [
      // role, starter, sender, first message, row
      ["thread", "Yan", { name: "Yan", owner: true }, "hi", "Teams: Yan: Garden Bed Plan", "Yan"],
      // A scheduled run can have the router's starter.
      ["", "Alex", { name: "Jordan Example", owner: false, via: "schedule", agent: true }, "hi", "Teams: Jordan: Garden Bed Plan", "Jordan"],
      ["thread", "Yan", { name: "someone", owner: false }, "hi", "Teams: Unknown: Garden Bed Plan", "Unknown"],
      // The text never names the sender.
      ["thread", "Alex", { name: "Alex", owner: false }, "From Jordan on Teams:\nhi", "Teams: Alex: Garden Bed Plan", "Alex"],
      // Saved before senders were.
      ["thread", "Alex", undefined, "hi", "Teams: Alex: Garden Bed Plan", "Alex"],
    ];
    const id = (i) => `jype-names-${String(i).padStart(4, "0")}`;
    const list = async () => {
      const rows = new Map((await listChatHistory({ root, email: EMAIL, workspace: "jype" })).map((row) => [row.sessionId, row]));
      return cases.map((_, i) => [rows.get(id(i))?.title, rows.get(id(i))?.starter]);
    };
    const wanted = cases.map(([, , , , title, starter]) => [title, starter]);
    try {
      for (const [i, [role, starter, from, content]] of cases.entries()) {
        await persistChatHistory({
          root, email: EMAIL, workspace: "jype", sessionId: id(i), role, starter, channelOrigin, title: "Garden Bed Plan",
          messages: [{ role: "user", content, from }, { role: "user", content: "later", from: { name: "Casey", owner: false } }],
        });
      }
      assert.deepEqual(await list(), wanted);
      const rows = cases.map((_, i) => ({ root, email: EMAIL, workspace: "jype", sessionId: id(i) }));
      for (const row of rows) await patchChatHistoryTitle({ ...row, title: "Garden Bed Plan" });
      await reapplyChatTitleStarters(rows, root);
      assert.deepEqual(await list(), wanted);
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
        title: "Shop page title",
        messages: [{ role: "user", content: "@agent ebay title" }],
      });
      const loaded = await loadChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        workspace: "jype",
      });
      assert.equal(loaded?.title, "Yan: Shop page title");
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

      // A turn that ended after the stamp has its own 10 minutes.
      const later = { sessionId: SID, ephemeral: true, ephemeralAt: oldUpdated, updated: "2026-08-15T18:05:00.000Z" };
      assert.equal(chatHistoryIsEphemeralHidden(later, now), false);
      assert.equal(chatHistoryIsEphemeralHidden(later, new Date("2026-08-15T18:15:00.000Z")), true);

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

  it("keeps channel-only routers and threads read", async () => {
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
          role: "router",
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
      assert.equal(kept?.role, "router");
      assert.equal(kept?.messages.length, 2);
      assert.equal(
        historySkipsDelegatedUnread({ role: "router", ephemeral: true }),
        true
      );

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "router",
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
        role: "router",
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
          role: "thread",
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
      assert.equal(historySkipsDelegatedUnread({ role: "thread", ephemeral: false }), false);
      // Every JYPE thread is pinned, so there only the flag counts.
      assert.equal(historySkipsDelegatedUnread({ role: "thread", ephemeral: false, workspace: "jype" }), true);
      assert.equal(historySkipsDelegatedUnread({ role: "thread", ephemeral: false, workspace: "jype", appSpoke: true }), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits routers from the chat list and retitles channel threads", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-router-hide-"));
    const voiceId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const teamsRouter = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const imessageThread = "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa";
    const teamsThread = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb";
    const voiceThread = "eeeeeeee-ffff-4aaa-8bbb-cccccccccccc";
    const staleThread = "aaaabbbb-cccc-4ddd-8eee-ffffaaaabbbb";
    const homeId = "ffffffff-aaaa-4bbb-8ccc-dddddddddddd";
    const channel = (kind, chat) => ({
      kind,
      origin: {
        chat,
        chatId: kind === "teams" ? "19:dm@unq.gbl.spaces" : chat,
        to: chat,
      },
      guest: null,
    });
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "router",
        ephemeral: false,
        title: "Router: Alex (iMessage)",
        messages: [{ role: "user", content: "@agent hi" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: voiceId,
        voice: "router",
        ephemeral: false,
        title: "Voice router: Calc homework",
        messages: [{ role: "user", content: "what is due" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: teamsRouter,
        role: "router",
        title: "Router: Ski club (Teams)",
        messages: [{ role: "user", content: "@agent hi" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: imessageThread,
        role: "thread",
        title: "Thread: Cafe hunt",
        channelOrigin: channel("imessage", "+15555550100"),
        messages: [{ role: "user", content: "find a cafe" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: teamsThread,
        role: "thread",
        title: "Thread: Spanish link",
        channelOrigin: channel("teams", "Alex Rivera"),
        messages: [{ role: "user", content: "send the link" }],
      });
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: voiceThread,
        role: "thread",
        voice: "thread",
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
        join(root, chatHistoryFileRel(EMAIL, staleThread)),
        formatChatHistoryMarkdown({
          email: EMAIL,
          sessionId: staleThread,
          role: "thread",
          title: "Thread: Old cafe",
          channelOrigin: channel("imessage", "Alex"),
          messages: [{ role: "user", content: "old cafe" }],
        }),
        "utf8"
      );

      const listed = await listChatHistory({
        root,
        email: EMAIL,
        workingIds: new Set([SID, voiceId, teamsRouter]),
      });
      const ids = listed.map((row) => row.sessionId);
      assert.equal(ids.includes(SID), false);
      assert.equal(ids.includes(voiceId), false);
      assert.equal(ids.includes(teamsRouter), false);
      assert.equal(ids.includes(homeId), true);
      assert.equal(ids.includes(imessageThread), true);
      assert.equal(ids.includes(teamsThread), true);
      assert.equal(ids.includes(voiceThread), true);
      assert.equal(ids.includes(staleThread), true);
      assert.equal(
        listed.find((row) => row.sessionId === imessageThread).title,
        "iMessage: Cafe hunt"
      );
      assert.equal(
        listed.find((row) => row.sessionId === teamsThread).title,
        "Teams: Spanish link"
      );
      assert.equal(
        listed.find((row) => row.sessionId === voiceThread).title,
        "Voice: Calc homework"
      );
      assert.equal(
        listed.find((row) => row.sessionId === staleThread).title,
        "iMessage: Old cafe"
      );
      assert.equal(listed.find((row) => row.sessionId === homeId).title, "Battery steps");

      const kept = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(kept?.role, "router");
      assert.equal(kept?.title, "Router: Alex (iMessage)");
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: imessageThread }))?.title,
        "iMessage: Cafe hunt"
      );
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: teamsThread }))?.title,
        "Teams: Spanish link"
      );
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: staleThread }))?.title,
        "Thread: Old cafe"
      );
      assert.equal(
        (await loadChatHistory({ root, email: EMAIL, sessionId: voiceThread }))?.title,
        "Voice: Calc homework"
      );

      const anyList = await listChatHistory({ root, email: EMAIL, anyList: true });
      assert.equal(anyList.some((row) => row.sessionId === SID), false);
      assert.equal(historyHidesRouterThread({ role: "router" }), true);
      assert.equal(historyHidesRouterThread({ voice: "transcript" }), true);
      assert.equal(
        historyHidesRouterThread({ title: "Voice router: Hi" }),
        true
      );
      assert.equal(
        historyHidesRouterThread({ title: "Router: JYPE (iMessage)" }),
        true
      );
      assert.equal(
        historyHidesRouterThread({ role: "thread", title: "iMessage: Cafe hunt" }),
        false
      );
      assert.equal(
        historyHidesRouterThread({
          role: "thread",
          voice: "thread",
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
    assert.equal(sanitizeChatTitle('"Cafe hunt near Midtown"'), "Cafe hunt near Midtown");
    assert.equal(sanitizeChatTitle("Calc homework."), "Calc homework");
    assert.equal(sanitizeChatTitle("Hello — world"), "Hello - world");
    assert.equal(
      sanitizeChatTitle(
        "assuming the train is late on saturday, is there a bus before the show starts"
      ),
      "assuming the train is late on saturday,"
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

  it("keeps Scheduled: outside the 40 character cap and puts the name after it", () => {
    const long = "spanish mastery assessment link for the group chat";
    const titled = sanitizeChatTitle(`Scheduled: ${long} extra words that should fall off the end`);
    assert.ok(titled.startsWith("Scheduled: "));
    assert.ok(titled.length > 40);
    assert.ok(titled.slice("Scheduled: ".length).length <= 40);
    const opts = { email: EMAIL, workspace: "jype", starter: "Alex" };
    const named = applyChatTitleStarter(titled, opts);
    assert.equal(named, titled.replace("Scheduled: ", "Scheduled: Alex: "));
    assert.equal(sanitizeChatTitle(named), named);
    assert.equal(applyChatTitleStarter(named, opts), named);
  });

  it("keeps Router: and Thread: outside the 40 character cap", () => {
    assert.equal(sanitizeChatTitle("Router: Cafe hunt"), "Router: Cafe hunt");
    assert.equal(sanitizeChatTitle("Thread: Spanish link"), "Thread: Spanish link");
    assert.equal(sanitizeChatTitle("Router:"), "");
    assert.equal(sanitizeChatTitle("Thread:"), "");
    assert.equal(ROUTER_TITLE_PREFIX, "Router: ");
    assert.equal(THREAD_TITLE_PREFIX, "Thread: ");
    const long = "spanish mastery assessment link for the group chat";
    const titled = sanitizeChatTitle(
      `Router: ${long} extra words that should fall off the end`
    );
    assert.ok(titled.startsWith(ROUTER_TITLE_PREFIX));
    assert.ok(titled.length > 40);
    assert.ok(titled.slice(ROUTER_TITLE_PREFIX.length).length <= 40);
    const sub = sanitizeChatTitle(
      `Thread: ${long} extra words that should fall off the end`
    );
    assert.ok(sub.startsWith(THREAD_TITLE_PREFIX));
    assert.ok(sub.slice(THREAD_TITLE_PREFIX.length).length <= 40);
    assert.equal(
      applyChatTitleStarter("Router: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Yan",
      }),
      "Router: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Thread: Spanish link", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Thread: Alex: Spanish link"
    );
  });

  it("prefixes a role title without stacking Scheduled or the other role", () => {
    assert.equal(withRoleTitlePrefix("thread", "Cafe hunt"), "Thread: Cafe hunt");
    assert.equal(withRoleTitlePrefix("thread", "Cafe hunt", "imessage"), "iMessage: Cafe hunt");
    assert.equal(withRoleTitlePrefix("thread", "Thread: Cafe hunt", "teams"), "Teams: Cafe hunt");
    assert.equal(withRoleTitlePrefix("thread", "iMessage: Cafe hunt", "teams"), "Teams: Cafe hunt");
    assert.equal(withRoleTitlePrefix("router", "Cafe hunt", "imessage"), "Router: Cafe hunt");
    assert.equal(withRoleTitlePrefix("router", "Cafe hunt"), "Router: Cafe hunt");
    assert.equal(
      withRoleTitlePrefix("router", "Thread: Cafe hunt"),
      "Router: Cafe hunt"
    );
    assert.equal(
      withRoleTitlePrefix("thread", "Scheduled: Router: Cafe hunt"),
      "Thread: Cafe hunt"
    );
    assert.equal(withRoleTitlePrefix("router", "Scheduled:"), "Router: Chat");
    assert.equal(withRoleTitlePrefix("other", ""), "Router: Chat");
  });

  it("prefixes a voice title and drops Thread", () => {
    assert.equal(VOICE_TITLE_PREFIX, "Voice: ");
    assert.equal(VOICE_ROUTER_TITLE_PREFIX, "Voice router: ");
    assert.equal(withVoiceTitlePrefix("Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Thread: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Router: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Voice: Thread: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("iMessage: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(withVoiceTitlePrefix("Teams: Cafe hunt"), "Voice: Cafe hunt");
    assert.equal(
      withVoiceTitlePrefix("Cafe hunt", "router"),
      "Voice router: Cafe hunt"
    );
    assert.equal(
      withVoiceTitlePrefix("Voice: Cafe hunt", "router"),
      "Voice router: Cafe hunt"
    );
    assert.equal(
      withVoiceTitlePrefix("Voice router: Cafe hunt"),
      "Voice: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Voice: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Voice: Alex: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Voice router: Cafe hunt", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Voice router: Cafe hunt"
    );
    const long = "spanish mastery assessment link for the group chat";
    const titled = sanitizeChatTitle(
      `Voice router: ${long} extra words that should fall off the end`
    );
    assert.ok(titled.startsWith(VOICE_ROUTER_TITLE_PREFIX));
    assert.ok(titled.slice(VOICE_ROUTER_TITLE_PREFIX.length).length <= 40);
    assert.equal(withRoleTitlePrefix("thread", "Cafe hunt"), "Thread: Cafe hunt");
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
      "iMessage: Alex: Cafe hunt"
    );
    assert.equal(
      applyChatTitleStarter("Teams: Spanish link", {
        email: EMAIL,
        workspace: "jype",
        starter: "Alex",
      }),
      "Teams: Alex: Spanish link"
    );
    const full = "Teams: Alex: Spanish Mastery Assessment Link Friday";
    assert.equal(withRoleTitlePrefix("thread", full, "teams"), full);
    // Yan's own chats in the personal list have no name.
    assert.equal(
      applyChatTitleStarter("Teams: Spanish link", { email: EMAIL, starter: "Yan" }),
      "Teams: Spanish link"
    );
  });

  it("names a router from the chat and the platform", () => {
    assert.equal(
      routerListTitle("teams", {
        chat: "Alex Rivera",
        chatId:
          "19:11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222@unq.gbl.spaces",
      }),
      "Router: Alex (Teams)"
    );
    assert.equal(
      routerListTitle("imessage", {
        chat: "JYPE",
        chatId: "chat123456",
        chatGuid: "any;+;chat123456",
      }),
      "Router: JYPE (iMessage)"
    );
    assert.equal(
      routerListTitle("imessage", {
        chat: "Jordan",
        chatGuid: "any;-;+12065550100",
      }),
      "Router: Jordan (iMessage)"
    );
    assert.equal(
      routerListTitle("teams", {
        chat: "Ski club",
        chatId: "19:abc@thread.v2",
      }),
      "Router: Ski club (Teams)"
    );
    assert.equal(
      routerListTitle("teams", {
        chat: "Book club",
        chatId: "19:class@thread.v2",
      }),
      "Router: Book club (Teams)"
    );
    const long = routerListTitle("imessage", {
      chat: "The International Society of Very Long Group Names Indeed",
      chatGuid: "any;+;chat1",
    });
    assert.ok(long.startsWith("Router: "));
    assert.ok(long.endsWith(" (iMessage)"));
    assert.ok(long.slice("Router: ".length).length <= 40);
    assert.equal(
      routerListTitle(
        "teams",
        {
          chat: "Alex Rivera",
          chatId:
            "19:11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222@unq.gbl.spaces",
        },
        "agentg"
      ),
      "Router: [grok] Alex (Teams)"
    );
    assert.equal(
      routerListTitle(
        "imessage",
        {
          chat: "JYPE",
          chatId: "chat123456",
          chatGuid: "any;+;chat123456",
        },
        "grok"
      ),
      "Router: [grok] JYPE (iMessage)"
    );
    assert.equal(channelOriginIsGroup("tiktok", { group: "1" }), true);
    assert.equal(channelOriginIsGroup("tiktok", { group: "0" }), false);
    assert.equal(channelOriginIsGroup("tiktok", {}), null);
    assert.equal(channelOriginIsGroup("tiktok", { group: "yes" }), null);
    assert.equal(
      routerListTitle("tiktok", { chat: "Yan", group: "0" }),
      "Router: Yan (TikTok)"
    );
    assert.equal(
      routerListTitle("tiktok", { chat: "JYPE", group: "1" }, "agentg"),
      "Router: [grok] JYPE (TikTok)"
    );
    assert.equal(channelOriginIsGroup("instagram", { group: "1" }), true);
    assert.equal(channelOriginIsGroup("instagram", { group: "0" }), false);
    assert.equal(channelOriginIsGroup("instagram", {}), null);
    assert.equal(channelOriginIsGroup("instagram", { group: "yes" }), null);
    assert.equal(
      routerListTitle("instagram", { chat: "Yan", group: "0" }),
      "Router: Yan (Instagram)"
    );
    assert.equal(
      routerListTitle("instagram", { chat: "JYPE", group: "1" }, "agentg"),
      "Router: [grok] JYPE (Instagram)"
    );
    assert.equal(ROUTER_GROK_MARK, "[grok] ");
    const grokLong = routerListTitle(
      "imessage",
      {
        chat: "The International Society of Very Long Group Names Indeed",
        chatGuid: "any;+;chat1",
      },
      "agentg"
    );
    assert.ok(grokLong.startsWith("Router: [grok] "));
    assert.ok(grokLong.endsWith(" (iMessage)"));
    assert.ok(grokLong.slice("Router: ".length).length <= 40);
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
    const titled = routerTitleOrigin("imessage", phone, "Alex");
    assert.equal(titled.chat, "+15555550100");
    assert.equal(titled.to, "+15555550100");
    assert.equal(titled.titleName, "Alex");
    assert.equal(
      routerListTitle("imessage", titled),
      "Router: Alex (iMessage)"
    );
    assert.equal(
      routerListTitle(
        "imessage",
        routerTitleOrigin("imessage", phone, "Book Club"),
        "agentg"
      ),
      "Router: [grok] Book Club (iMessage)"
    );
    assert.equal(routerTitleOrigin("imessage", phone, ""), phone);
    assert.equal(
      routerListTitle("imessage", phone),
      "Router: +15555550100 (iMessage)"
    );
    const group = { chat: "+15555550100", chatGuid: "any;+;chat1" };
    assert.equal(routerTitleOrigin("imessage", group, "Alex"), group);
    const named = { chat: "Jordan", chatGuid: "any;-;+12065550100" };
    assert.equal(routerTitleOrigin("imessage", named, "Jordan"), named);
    const teams = {
      chat: "Alex Rivera",
      chatId:
        "19:11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222@unq.gbl.spaces",
    };
    assert.equal(routerTitleOrigin("teams", teams, "Alex"), teams);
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

  it("keeps a Pacific morning chat in Today after UTC midnight", () => {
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

describe("router mail metadata", () => {
  const routerId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const threadA = "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa";
  const threadB = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb";
  const agent = "bc-aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee";
  const key = "team:family:yan:home";
  const bubble = 'From "Cafe hunt": send the link';

  it("round-trips role, agent, router, lock, key, and threads", () => {
    const md = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      title: "Router: Cafe hunt",
      role: "router",
      cursorAgent: agent,
      routerSession: routerId,
      modelLock: "composer",
      routerKey: key,
      threads: [threadA, threadB],
      messages: [{ role: "user", content: "start" }],
    });
    const meta = parseChatHistoryMeta(md);
    assert.equal(meta.role, "router");
    assert.equal(meta.cursorAgent, agent);
    assert.equal(meta.routerSession, routerId);
    assert.equal(meta.modelLock, "sonnet");
    assert.equal(meta.routerKey, key);
    assert.deepEqual(meta.threads, [threadA, threadB]);
    assert.match(md, /^role: router$/m);
    assert.match(md, new RegExp(`^routerKey: ${key}$`, "m"));
    assert.match(md, new RegExp(`^threads: ${threadA},${threadB}$`, "m"));

    const omitted = formatChatHistoryMarkdown({
      email: EMAIL,
      sessionId: SID,
      role: "",
      modelLock: "",
      messages: [{ role: "user", content: "start" }],
    });
    assert.doesNotMatch(omitted, /^role:/m);
    assert.doesNotMatch(omitted, /^modelLock:/m);
  });

  it("round-trips the thread channel and guest", () => {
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
      role: "thread",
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
          mailFrom: routerId,
          at: "2026-08-15T18:00:00.000Z",
        },
      ],
    });
    assert.match(md, new RegExp(`^mail-from: ${routerId}$`, "m"));
    assert.match(md, new RegExp(`mail-from: ${routerId}\\n\\nFrom "Cafe hunt"`));
    const messages = parseChatHistoryMessages(md);
    assert.equal(messages[0].mailFrom, routerId);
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

  it("keeps header fields on later persists and lists role with router", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-chat-mail-"));
    try {
      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        title: "Router: Cafe hunt",
        role: "router",
        cursorAgent: agent,
        routerSession: routerId,
        modelLock: "composer",
        routerKey: key,
        threads: [threadA, threadB],
        messages: [{ role: "user", content: bubble, mailFrom: routerId }],
      });
      const first = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(first?.role, "router");
      assert.equal(first?.cursorAgent, agent);
      assert.equal(first?.routerSession, routerId);
      assert.equal(first?.modelLock, "sonnet");
      assert.equal(first?.routerKey, key);
      assert.deepEqual(first?.threads, [threadA, threadB]);
      assert.equal(first?.messages[0].mailFrom, routerId);
      assert.equal(first?.messages[0].content, bubble);

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        messages: [
          { role: "user", content: bubble, mailFrom: routerId },
          { role: "assistant", content: "sent" },
        ],
      });
      const kept = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(kept?.role, "router");
      assert.equal(kept?.cursorAgent, agent);
      assert.equal(kept?.routerSession, routerId);
      assert.equal(kept?.modelLock, "sonnet");
      assert.equal(kept?.routerKey, key);
      assert.deepEqual(kept?.threads, [threadA, threadB]);
      assert.equal(kept?.title, "Router: Cafe hunt");

      await persistChatHistory({
        root,
        email: EMAIL,
        sessionId: SID,
        role: "thread",
        modelLock: "grok",
        messages: [
          { role: "user", content: bubble, mailFrom: routerId },
          { role: "assistant", content: "sent" },
        ],
      });
      const next = await loadChatHistory({ root, email: EMAIL, sessionId: SID });
      assert.equal(next?.role, "thread");
      assert.equal(next?.modelLock, "opus");
      assert.equal(next?.cursorAgent, agent);
      assert.equal(next?.routerKey, key);

      const files = await listChatHistoryFiles({ root, email: EMAIL });
      const row = files.find((item) => item.sessionId === SID);
      assert.equal(row?.role, "thread");
      assert.equal(row?.routerSession, routerId);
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
    const row = { role: "", routerSession: "", origin: "", sessionId: "abc" };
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
