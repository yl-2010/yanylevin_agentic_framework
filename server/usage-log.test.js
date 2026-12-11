import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentTypeLabel, billingSnapshotsToSend, buildClumps, filterClumps, hideWhatsAppAgentPrompt, isGrokBotCloudAgent, kindFromPrefix, packUsageEvents, personFromEmail, repoFromCloudAgent, scrubWhatsAppAgentTitles, summarizeClumps, threadLabelFromRows, tokensFromUsage, unpackUsageEvents, visibleKind } from "./usage-log.js";
import { classifyLocalPrompt, projectRepo } from "./usage-local.js";

describe("usage clumps", () => {
  it("names the account and maps nightly prefixes", () => {
    assert.equal(personFromEmail("you@example.com"), "Yan");
    const second = personFromEmail("you@icloud.com");
    if (second !== "Yan") assert.equal(second, "Alex");
    assert.equal(personFromEmail("friend@example.com"), "Example Friend");
    assert.equal(kindFromPrefix("location-history"), "location-compose");
    assert.equal(kindFromPrefix("daily-briefing-news"), "daily-briefing");
    assert.equal(kindFromPrefix("synthesis"), "context-synthesis");
    assert.equal(kindFromPrefix("test"), "unspecified");
  });

  it("keeps an SDK prompt and tags unmatched billing as Alex cursor desktop", () => {
    const clumps = buildClumps([
      {
        id: "sdk:req-1",
        source: "sdk",
        at: "2026-10-20T18:00:00.000Z",
        startedAt: "2026-10-20T17:59:00.000Z",
        endedAt: "2026-10-20T18:00:00.000Z",
        person: "Alex",
        repo: "yanylevin-agents",
        kind: "teams-agent",
        model: "grok-4.7-high",
        prompt: "what is due",
        threadId: "chat-1",
        requestId: "req-1",
        tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1 }),
      },
      {
        id: "bill:req-1",
        source: "billing",
        at: "2026-10-20T17:59:30.000Z",
        usageEventId: "req-1",
        conversationId: "conv",
        model: "grok-4.7-high",
        tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 9, cacheWriteTokens: 2 }),
      },
      {
        id: "bill:other",
        source: "billing",
        at: "2026-10-20T19:00:00.000Z",
        usageEventId: "other",
        conversationId: "laptop",
        model: "composer-2.5",
        tokens: tokensFromUsage({ inputTokens: 50, outputTokens: 10, cacheReadTokens: 3 }),
        chargedCents: 12.5,
      },
    ]);
    assert.equal(clumps.length, 2);
    const teams = clumps.find((row) => row.kind === "teams-agent");
    assert.equal(teams.person, "Alex");
    assert.equal(teams.repo, "yanylevin-agents");
    assert.equal(teams.tokens.cacheRead, 9);
    assert.equal(teams.tokens.cacheWrite, 2);
    const other = clumps.find((row) => row.repo === "Other");
    assert.equal(other.person, "Alex");
    assert.equal(other.kind, "cursor-desktop");
    assert.equal(other.prompt, "");
    assert.equal(other.tokens.input, 50);
    assert.equal(other.chargedCents, 12.5);
    assert.equal(summarizeClumps(clumps).cents, 12.5);
  });

  it("gives billing to a MacBook transcript, lets the Studio index win, and leaves the rest to Alex", () => {
    const transcript = (conv, person, repo) => ({
      id: `tx:macbook:${conv}`,
      source: "transcript",
      at: "2026-10-27T18:00:00.000Z",
      conversationId: conv,
      machine: "macbook",
      person,
      repo,
      kind: "cursor-desktop",
      prompt: `prompt ${conv}`,
    });
    const owned = (id, conv) => ({ ...bill(id, "2026-10-27T18:01:00.000Z", 30), conversationId: conv });
    const local = new Map([["both", { person: "Yan", repo: "studio-repo", kind: "cursor-desktop", prompt: "studio" }]]);
    const clumps = buildClumps(
      [
        transcript("laptop", "Yan", "laptop-repo"),
        transcript("both", "Yan", "laptop-repo"),
        owned("e-laptop", "laptop"),
        owned("e-both", "both"),
        owned("e-nobody", "unknown-conv"),
      ],
      local
    );
    assert.equal(clumps.length, 3);
    const laptop = clumps.find((row) => row.threadId === "laptop");
    assert.equal(laptop.person, "Yan");
    assert.equal(laptop.repo, "laptop-repo");
    assert.equal(laptop.machine, "macbook");
    assert.equal(clumps.find((row) => row.threadId === "both").repo, "studio-repo");
    const nobody = clumps.find((row) => row.threadId === "unknown-conv");
    assert.equal(nobody.person, "Alex");
    assert.equal(nobody.kind, "cursor-desktop");
  });

  it("gives Grok Bot cloud agents to Yan and leaves hand-started cloud agents alone", () => {
    const grokBotRun = "bc-df5b1fe4-6d79-5f3d-b589-520b4f60283c";
    const taggedRun = "bc-11111111-2222-4333-8444-555555555555";
    const handRun = "bc-abce2d6d-0f22-41a1-8198-572762cf7aae";
    assert.equal(isGrokBotCloudAgent(grokBotRun), true);
    assert.equal(isGrokBotCloudAgent(handRun), false);
    assert.equal(isGrokBotCloudAgent("df5b1fe4-6d79-5f3d-b589-520b4f60283c"), false);
    const cloudBill = (id, conv, at, cents) => ({
      id: `bill:${id}`,
      source: "billing",
      at,
      usageEventId: id,
      conversationId: conv,
      model: "claude-opus-5-5-low",
      tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20 }),
      chargedCents: cents,
    });
    const clumps = buildClumps([
      {
        id: "sdk:req-9",
        source: "sdk",
        at: "2026-11-13T01:45:30.000Z",
        startedAt: "2026-11-13T01:44:00.000Z",
        endedAt: "2026-11-13T01:45:30.000Z",
        person: "Yan",
        repo: "yanylevin-agents",
        kind: "future-agent",
        model: "claude-opus-5-5-low",
        prompt: "nightly",
        threadId: "chat-9",
        requestId: "req-9",
        tokens: tokensFromUsage({}),
      },
      cloudBill("g1", grokBotRun, "2026-11-13T01:45:13.000Z", 300),
      cloudBill("g2", grokBotRun, "2026-11-13T01:50:00.000Z", 20),
      {
        id: `tx:grokbot:${taggedRun}`,
        source: "transcript",
        at: "2026-11-13T01:00:00.000Z",
        conversationId: taggedRun,
        machine: "grokbot",
        person: "Alex",
        repo: "yanylevin",
        kind: "grok-bot-cloud-agent",
        prompt: "fix the harness",
      },
      cloudBill("t1", taggedRun, "2026-11-13T01:01:00.000Z", 5),
      cloudBill("h1", handRun, "2026-10-25T02:09:17.000Z", 7),
    ]);
    const grokBot = clumps.find((row) => row.threadId === grokBotRun);
    assert.equal(grokBot.person, "Yan");
    assert.equal(grokBot.kind, "cloud-agent");
    assert.equal(grokBot.repo, "Grok Bot");
    assert.equal(grokBot.chargedCents, 320);
    assert.equal(clumps.find((row) => row.kind === "future-agent").chargedCents, 0);
    const tagged = clumps.find((row) => row.threadId === taggedRun);
    assert.equal(tagged.person, "Yan");
    assert.equal(tagged.repo, "yanylevin");
    assert.equal(clumps.find((row) => row.threadId === handRun).person, "Alex");
  });

  it("names a cloud agent repo from its workspace or git url", () => {
    const names = ["sockethr", "yanylevin", "EPSynapse"];
    assert.equal(
      repoFromCloudAgent({ workspaceRootPath: "/Users/you/github/sockethr", repoUrl: "github.com/ExampleCo/ExampleCo" }, names),
      "sockethr"
    );
    assert.equal(repoFromCloudAgent({ repoUrl: "https://github.com/ExampleCo/ExampleCo.git" }, names), "sockethr");
    assert.equal(repoFromCloudAgent({ workspaceRootPath: "/agent/repos/yanylevin" }, names), "yanylevin");
    assert.equal(
      repoFromCloudAgent({ workspaceRootPath: "/workspace", repoUrl: "github.com/yl-2010/yanylevin" }, names),
      "yanylevin"
    );
    assert.equal(repoFromCloudAgent({ repoUrl: "origin.cursor.com/git/yanylevin/tmp-9da80f6801ebffac" }, names), "temp");
    assert.equal(repoFromCloudAgent({ workspaceRootPath: "/agent", repoUrl: "" }, names), "");
  });

  it("splits one desktop thread across prompts and can filter", () => {
    const clumps = buildClumps([
      desktop("a", 0, "2026-10-20T18:00:00.000Z"),
      desktop("b", 1, "2026-10-20T18:10:00.000Z"),
      bill("e1", "2026-10-20T18:01:00.000Z", 10),
      bill("e2", "2026-10-20T18:11:00.000Z", 40),
    ]);
    assert.equal(clumps.length, 2);
    const first = clumps.find((row) => row.id.endsWith(":a"));
    const second = clumps.find((row) => row.id.endsWith(":b"));
    assert.equal(first.tokens.input, 10);
    assert.equal(second.tokens.input, 40);
    assert.equal(first.prompt, "first");
    const filtered = filterClumps(clumps, { repo: "sockethr" });
    assert.equal(filtered.length, 2);
    const summary = summarizeClumps(filtered);
    assert.equal(summary.totals.input, 50);
    assert.equal(summary.byPerson[0].name, "Yan");
  });

  it("rolls a linked subagent into the parent prompt", () => {
    const clumps = buildClumps([
      desktop("a", 0, "2026-10-20T18:00:00.000Z"),
      {
        ...desktop("child", 0, "2026-10-20T18:01:00.000Z"),
        id: "desk:studio:child:c",
        composerId: "child",
        threadId: "child",
        kind: "subagent",
        parentComposerId: "comp",
        prompt: "hidden",
        tokens: tokensFromUsage({ inputTokens: 1, outputTokens: 1 }),
        usageUuids: ["sub"],
      },
      {
        id: "bill:sub",
        source: "billing",
        at: "2026-10-20T18:01:00.000Z",
        usageEventId: "sub",
        conversationId: "child",
        model: "grok-4.7-high",
        tokens: tokensFromUsage({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 1 }),
      },
      {
        ...desktop("orphan", 0, "2026-10-20T18:02:00.000Z"),
        id: "desk:studio:orphan:o",
        composerId: "orphan",
        threadId: "orphan",
        kind: "subagent",
        prompt: "still here",
      },
    ]);
    assert.equal(clumps.some((row) => row.id.endsWith(":c")), false);
    const parent = clumps.find((row) => row.id.endsWith(":a"));
    assert.equal(parent.tokens.input, 8);
    assert.equal(parent.tokens.cacheRead, 4);
    assert.equal(clumps.some((row) => row.prompt === "still here"), true);
  });

  it("sends a billing event again when Cursor fills in the totals", () => {
    const early = {
      usageEventId: "run-1",
      tokenUsage: { inputTokens: 80, outputTokens: 10, cacheReadTokens: 20 },
      chargedCents: 1.5,
    };
    const done = {
      usageEventId: "run-1",
      tokenUsage: { inputTokens: 200000, outputTokens: 60000, cacheReadTokens: 9000000 },
      chargedCents: 540,
    };
    const first = billingSnapshotsToSend([early], {});
    assert.equal(first.changed.length, 1);
    const again = billingSnapshotsToSend([early], first.seen);
    assert.equal(again.changed.length, 0);
    const grown = billingSnapshotsToSend([done], first.seen);
    assert.equal(grown.changed.length, 1);
    assert.equal(grown.changed[0].chargedCents, 540);
  });

  it("gives untraced billing from Nov 26 2026 Pacific to Yan and keeps a tagged Alex agent", () => {
    const clumps = buildClumps([
      {
        id: "sdk:req-today",
        source: "sdk",
        at: "2026-11-26T20:00:00.000Z",
        startedAt: "2026-11-26T19:59:00.000Z",
        endedAt: "2026-11-26T20:00:00.000Z",
        person: "Alex",
        repo: "yanylevin-agents",
        kind: "teams-agent",
        model: "grok-4.7-high",
        prompt: "From Alex on Teams:\n\n@agent what is due",
        threadId: "chat-today",
        requestId: "req-today",
        tokens: tokensFromUsage({ inputTokens: 40, outputTokens: 8 }),
      },
      {
        id: "bill:req-today",
        source: "billing",
        at: "2026-11-26T19:59:30.000Z",
        usageEventId: "req-today",
        conversationId: "agent-today",
        model: "grok-4.7-high",
        tokens: tokensFromUsage({ inputTokens: 40, outputTokens: 8 }),
        chargedCents: 6,
      },
      {
        id: "bill:cloud-today",
        source: "billing",
        at: "2026-11-26T18:00:00.000Z",
        usageEventId: "cloud-today",
        conversationId: "bc-abce2d6d-0f22-41a1-8198-572762cf7aae",
        model: "composer-2.5",
        tokens: tokensFromUsage({ inputTokens: 80, outputTokens: 10 }),
        chargedCents: 15,
      },
      {
        id: "bill:eve",
        source: "billing",
        at: "2026-11-26T07:30:00.000Z",
        usageEventId: "eve",
        conversationId: "still-prasham",
        model: "composer-2.5",
        tokens: tokensFromUsage({ inputTokens: 8, outputTokens: 1 }),
        chargedCents: 2,
      },
    ]);
    const teams = clumps.find((row) => row.kind === "teams-agent");
    assert.equal(teams.person, "Alex");
    assert.equal(teams.chargedCents, 6);
    const cloud = clumps.find((row) => row.threadId === "bc-abce2d6d-0f22-41a1-8198-572762cf7aae");
    assert.equal(cloud.person, "Yan");
    assert.equal(cloud.kind, "cloud-agent");
    assert.equal(cloud.repo, "Other");
    assert.equal(cloud.chargedCents, 15);
    const eve = clumps.find((row) => row.threadId === "still-prasham");
    assert.equal(eve.person, "Alex");
    assert.equal(eve.kind, "cursor-desktop");
  });

  it("gives a poller's bill to the scheduled log when the transcript still says Yan", () => {
    const index = new Map([
      ["agent-poll", { person: "Yan", repo: "yanylevin-agents", kind: "personal-agent", prompt: "Check Tee Higgins" }],
    ]);
    const clumps = buildClumps(
      [
        {
          id: "sdk:poll",
          source: "sdk",
          at: "2026-12-03T02:24:33.000Z",
          startedAt: "2026-12-03T02:24:02.000Z",
          endedAt: "2026-12-03T02:24:33.000Z",
          person: "Alex",
          repo: "yanylevin-agents",
          kind: "future-agent",
          prompt: "Check Tee Higgins",
          threadId: "chat-poll",
          conversationId: "agent-poll",
          requestId: "req-poll",
          tokens: tokensFromUsage({ inputTokens: 49000, outputTokens: 1800 }),
        },
        {
          id: "bill:poll",
          source: "billing",
          at: "2026-12-03T02:24:33.100Z",
          usageEventId: "bill-poll",
          conversationId: "agent-poll",
          model: "composer-2.5",
          chargedCents: 22,
          tokens: tokensFromUsage({ inputTokens: 17000, outputTokens: 900, cacheReadTokens: 41000 }),
        },
      ],
      index
    );
    const poll = clumps.find((row) => row.id === "sdk:poll");
    assert.equal(poll.person, "Alex");
    assert.equal(poll.kind, "future-agent");
    assert.equal(poll.chargedCents, 22);
    assert.equal(clumps.some((row) => row.person === "Yan" && row.chargedCents > 0), false);
  });

  it("tags a local transcript and attributes off-machine billing to Alex", () => {
    const index = new Map([
      ["agent-1", { person: "Alex", repo: "yanylevin-agents", kind: "jype-agent", prompt: "what is due" }],
    ]);
    const clumps = buildClumps(
      [
        {
          id: "bill:a",
          source: "billing",
          at: "2026-10-20T18:00:00.000Z",
          usageEventId: "a",
          conversationId: "agent-1",
          model: "grok-4.7-high",
          chargedCents: 4,
          tokens: tokensFromUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 }),
        },
        {
          id: "bill:b",
          source: "billing",
          at: "2026-10-20T18:00:20.000Z",
          usageEventId: "b",
          conversationId: "agent-1",
          model: "grok-4.7-high",
          chargedCents: 1,
          tokens: tokensFromUsage({ inputTokens: 5, outputTokens: 1, cacheReadTokens: 1 }),
        },
        {
          id: "bill:c",
          source: "billing",
          at: "2026-10-20T19:00:00.000Z",
          usageEventId: "c",
          conversationId: "laptop",
          model: "composer-2.5",
          chargedCents: 2,
          tokens: tokensFromUsage({ inputTokens: 8, outputTokens: 1 }),
        },
      ],
      index
    );
    assert.equal(clumps.length, 2);
    const jype = clumps.find((row) => row.kind === "jype-agent");
    assert.equal(jype.person, "Alex");
    assert.equal(jype.repo, "yanylevin-agents");
    assert.equal(jype.prompt, "what is due");
    assert.equal(jype.tokens.input, 15);
    assert.equal(jype.tokens.cacheRead, 4);
    assert.equal(jype.chargedCents, 5);
    const other = clumps.find((row) => row.repo === "Other");
    assert.equal(other.person, "Alex");
    assert.equal(other.kind, "cursor-desktop");
    assert.equal(other.prompt, "");
  });

  it("names a collapsed thread by agent type, not the prompt", () => {
    assert.equal(agentTypeLabel({ kind: "agent", prompt: "plan a site" }), "cursor desktop");
    assert.equal(agentTypeLabel({ kind: "chat", prompt: "what does this do" }), "cursor desktop");
    assert.equal(agentTypeLabel({ kind: "plan", prompt: "plan a site" }), "cursor desktop");
    assert.equal(agentTypeLabel({ kind: "cursor-desktop", prompt: "plan a site" }), "cursor desktop");
    assert.equal(agentTypeLabel({ kind: "personal-chat", prompt: "due friday" }), "personal chat");
    assert.equal(agentTypeLabel({ kind: "life-state", prompt: "Follow the life-state skill." }), "life state");
    assert.equal(agentTypeLabel({ kind: "cloud-agent", prompt: "" }), "cursor cloud");
    assert.equal(
      agentTypeLabel({
        kind: "canvas-hourly",
        prompt: "Called by Example Neighbor (not Yan) on Teams. personal-canvas sync.",
      }),
      "canvas hourly"
    );
    assert.equal(
      agentTypeLabel({
        kind: "jype-agent",
        prompt: "Called by Example Neighbor (not Yan) on Teams. This is a group.",
      }),
      "Example Neighbor teams"
    );
    assert.equal(
      threadLabelFromRows([
        {
          kind: "jype-agent",
          at: "2026-10-21T18:00:00.000Z",
          prompt: "Called by Example Neighbor (not Yan) on Teams. hello",
        },
        {
          kind: "jype-agent",
          at: "2026-10-21T18:05:00.000Z",
          prompt: "what about the second message",
        },
      ]),
      "Example Neighbor teams"
    );
    assert.equal(visibleKind("whatsapp-agent"), "personal-agent");
    assert.equal(
      agentTypeLabel({
        kind: "whatsapp-agent",
        prompt: "Called by Alex (not Yan) on WhatsApp. hello",
      }),
      "personal agent"
    );
    const shown = hideWhatsAppAgentPrompt("From Alex on WhatsApp:\n\n@agent hi\nCalled by Alex on WhatsApp.");
    assert.equal(shown, "@agent hi");
    assert.deepEqual(scrubWhatsAppAgentTitles({ a: "Yan: WhatsApp agent still talking", b: "calc homework" }), {
      b: "calc homework",
    });
  });

  it("packs clumps without changing the totals", () => {
    const clumps = buildClumps([
      desktop("a", 0, "2026-10-20T18:00:00.000Z"),
      desktop("b", 1, "2026-10-20T18:10:00.000Z"),
      bill("e1", "2026-10-20T18:01:00.000Z", 10),
      bill("e2", "2026-10-20T18:11:00.000Z", 40),
    ]);
    const back = unpackUsageEvents(packUsageEvents(clumps));
    const left = summarizeClumps(clumps);
    const right = summarizeClumps(back);
    assert.equal(right.totals.input, left.totals.input);
    assert.equal(right.totals.output, left.totals.output);
    assert.equal(right.cents, left.cents);
    assert.equal(right.byModel[0].name, left.byModel[0].name);
    assert.equal(back[0].label, agentTypeLabel(clumps[0]));
    assert.equal(back[0].threadId, "comp");
  });

  it("keeps each billed call on the day it ran", () => {
    const oldAt = "2026-11-30T20:00:00.000Z";
    const newAt = "2026-12-06T20:32:00.000Z";
    const clumps = buildClumps([
      {
        id: "tx:studio:write",
        source: "transcript",
        at: newAt,
        conversationId: "write",
        person: "Yan",
        repo: "Write",
        kind: "cursor-desktop",
        prompt: "keep going",
      },
      {
        id: "bill:old",
        source: "billing",
        at: oldAt,
        usageEventId: "old",
        conversationId: "write",
        model: "claude-opus-4-5",
        tokens: { input: 160, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        chargedCents: 20,
      },
      {
        id: "bill:new",
        source: "billing",
        at: newAt,
        usageEventId: "new",
        conversationId: "write",
        model: "claude-opus-4-5",
        tokens: { input: 40, output: 4, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        chargedCents: 5,
      },
    ]);
    assert.equal(clumps.length, 1);
    assert.equal(clumps[0].at, newAt);
    assert.equal(clumps[0].chargedCents, 25);
    const back = unpackUsageEvents(packUsageEvents(clumps));
    const old = back.find((row) => row.at.startsWith("2026-11-30"));
    const today = back.find((row) => row.at.startsWith("2026-12-06"));
    assert.equal(back.length, 2);
    assert.equal(old.chargedCents, 20);
    assert.equal(old.tokens.input, 160);
    assert.equal(today.chargedCents, 5);
    assert.equal(today.tokens.input, 40);
    assert.equal(old.threadId, "write");
    assert.equal(today.threadId, "write");
  });

  it("does not move an older call onto the day the thread was opened again", () => {
    const packed = packUsageEvents([
      {
        at: "2026-12-06T20:32:00.000Z",
        person: "Yan",
        repo: "Write",
        kind: "cursor-desktop",
        model: "claude-opus-4-5",
        threadId: "write",
        tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        chargedCents: 20,
        calls: [
          {
            at: "2026-11-30T20:00:00.000Z",
            model: "claude-opus-4-5",
            tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
            chargedCents: 20,
          },
        ],
      },
    ]);
    const back = unpackUsageEvents(packed);
    assert.equal(back.length, 1);
    assert.equal(back[0].at.startsWith("2026-11-30"), true);
    assert.equal(back[0].chargedCents, 20);
    assert.equal(back[0].tokens.input, 100);
  });

  it("keeps reasoning tokens in the packed index", () => {
    const packed = packUsageEvents([
      {
        at: "2026-10-20T18:00:00.000Z",
        person: "Yan",
        repo: "yanylevin",
        kind: "cursor-desktop",
        model: "grok-4.7-high",
        threadId: "t",
        tokens: { input: 10, output: 2, cacheRead: 4, cacheWrite: 1, reasoning: 3 },
        chargedCents: 1.25,
      },
    ]);
    const back = unpackUsageEvents(packed);
    assert.equal(back[0].tokens.reasoning, 3);
    assert.equal(back[0].tokens.input, 10);
    assert.equal(back[0].tokens.output, 2);
    assert.equal(back[0].chargedCents, 1.25);
  });

  it("keeps a poller-logged JYPE turn on jype agent, and leaves that bill off other jobs", () => {
    const index = new Map([
      ["agent-jype", { person: "Example Neighbor", repo: "yanylevin-agents", kind: "jype-agent", prompt: "You are the JYPE agent" }],
    ]);
    const clumps = buildClumps(
      [
        {
          id: "sdk:teams",
          source: "sdk",
          at: "2026-10-25T18:00:00.000Z",
          startedAt: "2026-10-25T17:59:00.000Z",
          endedAt: "2026-10-25T18:00:00.000Z",
          person: "Example Neighbor",
          repo: "yanylevin-agents",
          kind: "jype-agent",
          prompt: "From Example Neighbor on Teams:\n\n@agent hello",
          threadId: "chat-9",
          requestId: "req-j",
          tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20 }),
        },
        {
          id: "bill:j",
          source: "billing",
          at: "2026-10-25T17:59:30.000Z",
          usageEventId: "req-j",
          conversationId: "agent-jype",
          model: "composer-2.5",
          chargedCents: 40,
          tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 }),
        },
        {
          id: "bill:j2",
          source: "billing",
          at: "2026-10-25T17:59:40.000Z",
          usageEventId: "other-j",
          conversationId: "agent-jype",
          model: "composer-2.5",
          chargedCents: 15,
          tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 10 }),
        },
        {
          id: "sdk:cal",
          source: "sdk",
          at: "2026-10-25T18:00:10.000Z",
          startedAt: "2026-10-25T17:59:00.000Z",
          endedAt: "2026-10-25T18:00:10.000Z",
          person: "Yan",
          repo: "yanylevin-agents",
          kind: "calendar-on-demand",
          prompt: "calendar",
          threadId: "cal",
          requestId: "req-cal",
          tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 10 }),
        },
      ],
      index
    );
    const jypeCents = clumps
      .filter((row) => row.kind === "jype-agent")
      .reduce((sum, row) => sum + row.chargedCents, 0);
    const calendar = clumps.find((row) => row.kind === "calendar-on-demand");
    assert.equal(jypeCents, 55);
    assert.equal(calendar.chargedCents, 0);
    assert.equal(clumps.some((row) => row.kind === "teams-agent"), false);
    assert.equal(clumps.find((row) => row.id === "sdk:teams").person, "Example Neighbor");
  });

  it("does not relabel a logged Teams run from the JYPE transcript", () => {
    const index = new Map([
      ["agent-jype", { person: "Example Neighbor", repo: "yanylevin-agents", kind: "jype-agent", prompt: "You are the JYPE agent" }],
    ]);
    const clumps = buildClumps(
      [
        {
          id: "sdk:teams",
          source: "sdk",
          at: "2026-10-25T18:00:00.000Z",
          startedAt: "2026-10-25T17:59:00.000Z",
          endedAt: "2026-10-25T18:00:00.000Z",
          person: "Alex",
          repo: "yanylevin-agents",
          kind: "teams-agent",
          prompt: "From Alex on Teams:\n\n@agent hello",
          threadId: "chat-9",
          requestId: "req-j",
          tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20 }),
        },
        {
          id: "bill:j",
          source: "billing",
          at: "2026-10-25T17:59:30.000Z",
          usageEventId: "req-j",
          conversationId: "agent-jype",
          model: "composer-2.5",
          chargedCents: 40,
          tokens: tokensFromUsage({ inputTokens: 100, outputTokens: 20 }),
        },
      ],
      index
    );
    const logged = clumps.find((row) => row.id === "sdk:teams");
    assert.equal(logged.kind, "teams-agent");
    assert.equal(logged.person, "Alex");
    assert.equal(logged.chargedCents, 40);
  });

  it("keeps a Teams DM on teams agent when the transcript is the Personal Agent prompt", () => {
    const index = new Map([
      ["agent-dm", { person: "Alex", repo: "yanylevin-agents", kind: "personal-agent", prompt: "You are the Personal Agent" }],
    ]);
    const clumps = buildClumps(
      [
        {
          id: "sdk:dm",
          source: "sdk",
          at: "2026-10-25T20:00:00.000Z",
          startedAt: "2026-10-25T19:59:00.000Z",
          endedAt: "2026-10-25T20:00:00.000Z",
          person: "Alex",
          repo: "yanylevin-agents",
          kind: "teams-agent",
          prompt: "From Alex on Teams:\n\n@agent hello",
          threadId: "dm-1",
          requestId: "req-dm",
          tokens: tokensFromUsage({ inputTokens: 80, outputTokens: 10 }),
        },
        {
          id: "bill:dm",
          source: "billing",
          at: "2026-10-25T19:59:20.000Z",
          usageEventId: "req-dm",
          conversationId: "agent-dm",
          model: "grok-4.7-high",
          chargedCents: 12,
          tokens: tokensFromUsage({ inputTokens: 80, outputTokens: 10 }),
        },
      ],
      index
    );
    assert.equal(clumps.length, 1);
    assert.equal(clumps[0].kind, "teams-agent");
    assert.equal(clumps[0].person, "Alex");
    assert.equal(clumps[0].chargedCents, 12);
  });

  it("calls the nightly synthesis pass context synthesis", () => {
    const clumps = buildClumps([
      {
        id: "sdk:syn",
        source: "sdk",
        at: "2026-10-25T09:30:00.000Z",
        startedAt: "2026-10-25T09:00:00.000Z",
        endedAt: "2026-10-25T09:30:00.000Z",
        person: "Yan",
        repo: "yanylevin-agents",
        kind: "synthesis",
        prompt: "phase 3",
        threadId: "syn",
        requestId: "req-syn",
        tokens: tokensFromUsage({ inputTokens: 50, outputTokens: 10 }),
      },
    ]);
    assert.equal(clumps[0].kind, "context-synthesis");
  });

  it("reads agent kind, caller, and repo from a local prompt", () => {
    const life = classifyLocalPrompt(
      "<timestamp>x</timestamp>\n<user_query>Follow the life-state skill (.cursor/skills/life-state/SKILL.md).\nRun it.</user_query>",
      "yanylevin"
    );
    assert.equal(life.kind, "life-state");
    assert.equal(life.repo, "yanylevin-agents");
    assert.equal(life.person, "Yan");
    assert.match(life.prompt, /life-state skill/);
    const jype = classifyLocalPrompt("You are the JYPE agent for the group.\nFrom Alex in Teams.", "yanylevin");
    assert.equal(jype.person, "Alex");
    assert.equal(jype.kind, "jype-agent");
    assert.equal(jype.repo, "yanylevin-agents");
    const personal = classifyLocalPrompt(
      "You are the Personal Agent for yanylevin.com.\n- Canvas: .cursor/skills/personal-canvas/SKILL.md\nWhat is due",
      "yanylevin"
    );
    assert.equal(personal.kind, "personal-agent");
    assert.equal(personal.person, "Yan");
    const teams = classifyLocalPrompt(
      "You are the Personal Agent for yanylevin.com.\nFrom Alex on Teams:\nhello",
      "yanylevin"
    );
    assert.equal(teams.kind, "teams-agent");
    assert.equal(teams.person, "Alex");
    const hourly = classifyLocalPrompt(
      "Follow .cursor/skills/personal-canvas/SKILL.md (hourly pass). Sync Canvas todos into already mapped classes only.",
      "yanylevin"
    );
    assert.equal(hourly.kind, "canvas-hourly");
    assert.equal(hourly.person, "Yan");
    const nightly = classifyLocalPrompt(
      "Follow .cursor/skills/personal-canvas/SKILL.md. Sync Canvas into Yan's home dashboard.",
      "yanylevin"
    );
    assert.equal(nightly.kind, "canvas-nightly");
    assert.equal(nightly.person, "Yan");
    const assignment = classifyLocalPrompt(
      "Follow .cursor/skills/personal-canvas/SKILL.md (new assignment pass). Express already created the todo.",
      "yanylevin"
    );
    assert.equal(assignment.kind, "canvas-assignment");
    assert.equal(assignment.person, "Yan");
    const title = classifyLocalPrompt("Reply with only a short chat list title for this first user message.\nMessage:\nsend a sticker", "yanylevin");
    assert.equal(title.kind, "chat-title");
    assert.equal(title.prompt, "send a sticker");
    const caller = classifyLocalPrompt("Signed-in user: owner@example.com (Yan).\nFrom Example Friend on Teams:\nhello", "yanylevin");
    assert.equal(caller.person, "Example Friend");
    const poll = classifyLocalPrompt(
      [
        "Agent scheduled for Wed, Dec 2, 2026, 8:28 AM PT:",
        "Check Christian Watson (Packers WR).",
        "You are the Personal Agent for yanylevin.com.",
        "Signed-in user email: you@example.com",
        "Called by Alex (not Yan) on Teams.",
        "You are a scheduled agent.",
        "Alex asked in a private Teams DM.",
      ].join("\n"),
      "yanylevin"
    );
    assert.equal(poll.person, "Alex");
    assert.equal(poll.kind, "future-agent");
    assert.equal(poll.repo, "yanylevin-agents");
    const extract = classifyLocalPrompt(
      [
        "You are the post-turn brain extraction pass for Yan.",
        "Agent scheduled for Friday. Called by Alex (not Yan) on Teams.",
        "Signed-in user email: you@example.com",
      ].join("\n"),
      "yanylevin"
    );
    assert.equal(extract.kind, "brain-extract");
    assert.equal(extract.person, "Yan");
    const desk = classifyLocalPrompt("<user_query>plan a site</user_query>", "sockethr");
    assert.equal(desk.repo, "sockethr");
    assert.equal(desk.kind, "cursor-desktop");
    assert.equal(desk.prompt, "plan a site");
    const home = "/Users/yanlevin";
    const known = new Set([
      "/Users/you/github",
      "$HOME/yanylevin_agentic_framework",
      "$HOME/yanylevin_agentic_framework/.git",
      "$HOME/yanylevin_agentic_framework/data",
      "$HOME/yanylevin_agentic_framework/data/study",
    ]);
    assert.equal(
      projectRepo("Users-yanlevin-github-yanylevin-data-study-abcdefabcdefabcdefabcd", home, (path) => known.has(path)),
      "yanylevin"
    );
    assert.equal(projectRepo("var-folders-tmp", home, () => false), "temp");
  });
});

function desktop(bubbleId, index, at) {
  return {
    id: `desk:studio:comp:${bubbleId}`,
    source: "desktop",
    at,
    person: "Yan",
    repo: "sockethr",
    kind: "agent",
    model: "",
    prompt: index === 0 ? "first" : "second",
    threadId: "comp",
    composerId: "comp",
    bubbleId,
    index,
    usageUuids: [],
    tokens: tokensFromUsage({ inputTokens: 1, outputTokens: 1 }),
  };
}

function bill(id, at, input) {
  return {
    id: `bill:${id}`,
    source: "billing",
    at,
    usageEventId: id,
    conversationId: "comp",
    model: "composer-2.5",
    tokens: tokensFromUsage({ inputTokens: input, outputTokens: 2, cacheReadTokens: 4 }),
  };
}
