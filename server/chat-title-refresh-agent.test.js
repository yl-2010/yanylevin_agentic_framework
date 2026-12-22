import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_TITLE_LOOKBACK_MS,
  CHAT_TITLE_REFRESH_BATCH_SIZE,
  CHAT_TITLE_REFRESH_EMAILS,
  CHAT_TITLE_REFRESH_MODEL_SPEC,
  buildChatTitleRefreshPrompt,
  chatTitleRefreshModelSpec,
  chunkArray,
  localStartOfTodayMs,
  nextChatTitleRefreshAt,
  selectChatTitleRefreshTargets,
  chatTitleRefreshGitPaths,
} from "./chat-title-refresh-agent.js";
import { TITLE_PROMPT } from "./chat-title.js";
import { formatChatHistoryMarkdown } from "./home-chat-history.js";

const META = {
  timezone: "America/Chicago",
  timezoneAfter: {
    on: "2026-08-27",
    timezone: "America/Los_Angeles",
  },
  nightlyAgentsLocalTime: "01:00",
  chatTitleRefreshLocalTime: "01:30",
  contextSynthesisLocalTime: "02:30",
};

describe("chat title refresh model", () => {
  it("uses claude-haiku-5-5 with Fast off", () => {
    assert.equal(CHAT_TITLE_REFRESH_MODEL_SPEC.id, "claude-haiku-5-5");
    const spec = chatTitleRefreshModelSpec();
    assert.equal(spec.id, "claude-haiku-5-5");
    assert.deepEqual(spec.params, [
      { id: "context", value: "300k" },
      { id: "effort", value: "medium" },
    ]);
    assert.doesNotMatch(spec.id, /fast/);
  });
});

describe("chat title refresh prompt", () => {
  it("carries the title rules once and the listed paths", () => {
    const prompt = buildChatTitleRefreshPrompt({
      dateKey: "2026-08-18",
      timezone: "America/Chicago",
      chats: [
        {
          path: "home/you@example.com/.chat-history/aaaa1111-bbbb-4ccc-8ddd-eeeeffff0001.md",
          email: "you@example.com",
          updated: "2026-08-17T20:00:00.000Z",
          title: "Nearby Places to Eat",
        },
      ],
    });
    assert.doesNotMatch(prompt, /SKILL\.md/);
    assert.match(prompt, /Never start with Yan/);
    assert.match(prompt, /change only the title: line/);
    assert.match(prompt, /every message as it is/);
    assert.match(prompt, /Do not git commit/);
    assert.match(prompt, /\.chat-history\/aaaa1111-bbbb-4ccc-8ddd-eeeeffff0001\.md/);
    assert.match(prompt, /Nearby Places to Eat/);
    assert.match(prompt, /3-8 words/);
    assert.match(prompt, /fewer than 40 characters/);
    assert.match(prompt, /subject and outcome/);
    assert.match(prompt, /durable subject/);
    assert.match(prompt, /Keep the current title/);
    assert.match(prompt, /Do not glob/);
    assert.doesNotMatch(prompt, /Backfill:/);
    assert.doesNotMatch(prompt, /Keyword-style/);
    assert.doesNotMatch(prompt, /24-36 characters/);
    assert.doesNotMatch(prompt, /2 to 5 words/);
  });

  it("marks backfill vs nightly window", () => {
    const prompt = buildChatTitleRefreshPrompt({
      dateKey: "2026-08-18",
      timezone: "America/Chicago",
      backfill: true,
      chats: [],
    });
    assert.match(prompt, /Backfill:/);
    assert.doesNotMatch(prompt, /last 24 hours/);
  });

  it("uses the JYPE skill and keeps starter", () => {
    const prompt = buildChatTitleRefreshPrompt({
      dateKey: "2026-08-18",
      timezone: "America/Chicago",
      kind: "jype",
      chats: [
        {
          path: "home/projects/jype/.chat-history/aaaa1111-bbbb-4ccc-8ddd-eeeeffff0001.md",
          email: "you@example.com",
          starter: "Alex",
          updated: "2026-08-17T20:00:00.000Z",
          title: "Alex: Garden watering plan",
        },
      ],
    });
    assert.doesNotMatch(prompt, /SKILL\.md/);
    assert.match(prompt, /Retitle JYPE chats/);
    assert.match(prompt, /Do not write Name: yourself/);
    assert.match(prompt, /Keep every other header line \(.*starter/);
    assert.match(prompt, /starter=Alex/);
    assert.doesNotMatch(prompt, /Never start with Yan/);
  });
});

describe("chat title refresh schedule", () => {
  it("schedules 01:30 in the briefing timezone", () => {
    const now = new Date("2026-08-16T20:00:00-05:00");
    const when = nextChatTitleRefreshAt(META, now);
    assert.equal(when.toISOString(), "2026-08-17T06:30:00.000Z");
  });
});

describe("selectChatTitleRefreshTargets", () => {
  const now = new Date("2026-08-18T22:00:00.000Z");
  const sinceMs = now.getTime() - CHAT_TITLE_LOOKBACK_MS;
  const beforeMs = Date.parse("2026-08-18T05:00:00.000Z");
  const rows = [
    {
      sessionId: "today1111-bbbb-4ccc-8ddd-eeeeffff0001",
      updated: "2026-08-18T18:00:00.000Z",
      path: "today.md",
    },
    {
      sessionId: "yest2222-bbbb-4ccc-8ddd-eeeeffff0002",
      updated: "2026-08-17T23:00:00.000Z",
      path: "yesterday.md",
    },
    {
      sessionId: "old33333-bbbb-4ccc-8ddd-eeeeffff0003",
      updated: "2026-08-01T18:00:00.000Z",
      path: "old.md",
    },
    {
      sessionId: "orch4444-bbbb-4ccc-8ddd-eeeeffff0004",
      updated: "2026-08-18T18:00:00.000Z",
      path: "router.md",
      role: "router",
    },
  ];

  it("nightly keeps the last 24 hours", () => {
    const picked = selectChatTitleRefreshTargets(rows, { sinceMs });
    assert.deepEqual(
      picked.map((r) => r.path),
      ["today.md", "yesterday.md"]
    );
  });

  it("leaves router titles alone", () => {
    const picked = selectChatTitleRefreshTargets(rows, { sinceMs });
    assert.equal(
      picked.some((row) => row.role === "router"),
      false
    );
  });

  it("backfill keeps chats before local today", () => {
    const picked = selectChatTitleRefreshTargets(rows, {
      backfill: true,
      beforeMs,
    });
    assert.deepEqual(
      picked.map((r) => r.path),
      ["yesterday.md", "old.md"]
    );
  });
});

describe("localStartOfTodayMs", () => {
  it("uses briefing midnight", () => {
    const now = new Date("2026-08-18T22:00:00.000Z");
    const ms = localStartOfTodayMs(META, now);
    assert.equal(new Date(ms).toISOString(), "2026-08-18T05:00:00.000Z");
  });
});

describe("chunkArray", () => {
  it("splits at the batch size", () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    const batches = chunkArray(items, CHAT_TITLE_REFRESH_BATCH_SIZE);
    assert.equal(batches.length, 2);
    assert.equal(batches[0].length, CHAT_TITLE_REFRESH_BATCH_SIZE);
    assert.equal(batches[1].length, 4);
  });
});

describe("chat title refresh emails", () => {
  it("covers both home users", () => {
    assert.ok(CHAT_TITLE_REFRESH_EMAILS.includes("you@example.com"));
    assert.ok(CHAT_TITLE_REFRESH_EMAILS.includes("you@example.com"));
  });
});

describe("live title prompt style", () => {
  it("asks for a subject and outcome title", () => {
    assert.match(TITLE_PROMPT, /3-8 words/);
    assert.match(TITLE_PROMPT, /fewer than 40 characters/);
    assert.match(TITLE_PROMPT, /subject and outcome/);
    assert.match(TITLE_PROMPT, /first user message/);
    assert.match(TITLE_PROMPT, /@agent/);
    assert.match(TITLE_PROMPT, /Do not prefix/);
    assert.match(TITLE_PROMPT, /\(no update\)/);
    assert.doesNotMatch(TITLE_PROMPT, /3 to 6 words/);
    assert.doesNotMatch(TITLE_PROMPT, /Keep the person's name/);
    assert.doesNotMatch(TITLE_PROMPT, /durable subject/);
  });
});

describe("chatTitleRefreshGitPaths", () => {
  it("omits a user folder that does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chat-title-git-paths-"));
    try {
      await mkdir(
        join(dir, "home/you@example.com/.chat-history"),
        { recursive: true }
      );
      const paths = await chatTitleRefreshGitPaths(dir);
      assert.ok(paths.includes("home/you@example.com/.chat-history"));
      assert.ok(
        !paths.includes("home/you@example.com/.chat-history")
      );
      assert.ok(
        paths.includes(
          "home/you@example.com/daily-briefing/chat-title-refresh-state.json"
        )
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("formatChatHistoryMarkdown still stores titles", () => {
  it("keeps a short title line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chat-title-refresh-"));
    try {
      await mkdir(join(dir, "home/you@example.com/.chat-history"), {
        recursive: true,
      });
      const md = formatChatHistoryMarkdown({
        email: "you@example.com",
        sessionId: "7f3a91c2-abcd-4ef0-8123-456789abcdef",
        title: "Example spelling",
        messages: [{ role: "user", content: "grey not gray" }],
      });
      await writeFile(join(dir, "x.md"), md);
      assert.match(md, /title: Example spelling/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
