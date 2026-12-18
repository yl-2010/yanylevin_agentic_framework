import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_MAIL_RULE,
  ORCHESTRATOR_RULE,
  orchestratorThreadLines,
  agentMailInterrupts,
  canMailThread,
  filterMailThreads,
  formatAgentMailBubble,
  incomingMailEffects,
  mailFamilyIds,
  mailTurnNote,
  orchestratorToolAllowed,
  rolePrompt,
  unpinOrchestratorForMention,
} from "./agent-mail.js";

describe("formatAgentMailBubble", () => {
  it("puts the title on the first line, then a blank line, then the trimmed text", () => {
    assert.equal(
      formatAgentMailBubble("Calc homework", "  look at problem 4  "),
      'From "Calc homework":\n\nlook at problem 4'
    );
  });

  it("replaces double quotes in the title with single quotes", () => {
    assert.equal(
      formatAgentMailBubble('Say "hi" now', "yo"),
      `From "Say 'hi' now":\n\nyo`
    );
  });

  it("uses Chat when the title is empty", () => {
    assert.equal(formatAgentMailBubble("", "hello"), 'From "Chat":\n\nhello');
    assert.equal(formatAgentMailBubble("   ", "hello"), 'From "Chat":\n\nhello');
    assert.equal(formatAgentMailBubble(null, "hello"), 'From "Chat":\n\nhello');
  });
});

describe("agentMailInterrupts", () => {
  const sender = { role: "orchestrator", sessionId: "orch-1" };

  it("is true only for the orchestrator's own running subagent", () => {
    assert.equal(
      agentMailInterrupts(sender, {
        role: "subagent",
        sessionId: "sub-1",
        parentSessionId: "orch-1",
        status: "running",
      }),
      true
    );
    assert.equal(
      agentMailInterrupts(
        { role: "orchestrator", sessionId: 5 },
        {
          role: "subagent",
          parentSessionId: "5",
          status: "running",
        }
      ),
      true
    );
  });

  it("is false for a running orchestrator, an idle subagent, or someone else's subagent", () => {
    assert.equal(
      agentMailInterrupts(sender, {
        role: "orchestrator",
        sessionId: "orch-2",
        status: "running",
      }),
      false
    );
    assert.equal(
      agentMailInterrupts(sender, {
        role: "subagent",
        parentSessionId: "orch-1",
        status: "idle",
      }),
      false
    );
    assert.equal(
      agentMailInterrupts(sender, {
        role: "subagent",
        parentSessionId: "other",
        status: "running",
      }),
      false
    );
    assert.equal(
      agentMailInterrupts(
        {
          role: "subagent",
          sessionId: "sub-1",
          parentSessionId: "orch-1",
          status: "running",
        },
        { role: "orchestrator", sessionId: "orch-1", status: "running" }
      ),
      false
    );
    assert.equal(agentMailInterrupts(null, sender), false);
    assert.equal(agentMailInterrupts(sender, null), false);
  });
});

describe("canMailThread", () => {
  const rows = [
    { sessionId: "orch-1", parentSession: "", workspace: "" },
    { sessionId: "sub-1", parentSession: "orch-1", workspace: "" },
    { sessionId: "mailer-1", parentSession: "", workspace: "" },
    { sessionId: "random-1", parentSession: "stranger", workspace: "" },
    { sessionId: "jype-1", parentSession: "", workspace: "jype" },
  ];

  const guest = {
    role: "orchestrator",
    sessionId: "orch-1",
    workspace: "",
    mailScope: "family",
    childSessionIds: ["sub-1"],
    lastMailFromSessionId: "mailer-1",
  };

  it("lets a guest orchestrator mail its subagent and the thread that just mailed it", () => {
    const family = mailFamilyIds(guest, rows);
    assert.equal(family.has("orch-1"), true);
    assert.equal(family.has("sub-1"), true);
    assert.equal(family.has("mailer-1"), true);
    assert.equal(family.has("random-1"), false);

    assert.equal(
      canMailThread(guest, { sessionId: "sub-1", workspace: "" }, rows),
      true
    );
    assert.equal(
      canMailThread(guest, { sessionId: "mailer-1", workspace: "" }, rows),
      true
    );
    assert.equal(
      canMailThread(guest, { sessionId: "random-1", workspace: "" }, rows),
      false
    );
  });

  it("picks up a subagent from the row list when childSessionIds is empty", () => {
    const sender = { ...guest, childSessionIds: [] };
    assert.equal(
      canMailThread(sender, { sessionId: "sub-1", workspace: "" }, rows),
      true
    );
  });

  it("lets open scope mail any same-workspace thread, and blocks a different workspace", () => {
    const open = {
      role: "orchestrator",
      sessionId: "orch-1",
      workspace: "",
      mailScope: "open",
    };
    assert.equal(
      canMailThread(open, { sessionId: "random-1", workspace: "" }, rows),
      true
    );
    assert.equal(
      canMailThread(open, { sessionId: "jype-1", workspace: "jype" }, rows),
      false
    );
    assert.equal(
      canMailThread(
        { ...open, workspace: "jype" },
        { sessionId: "home-thread", workspace: "" },
        rows
      ),
      false
    );
    assert.equal(canMailThread(null, { sessionId: "random-1" }, rows), false);
    assert.equal(canMailThread(open, null, rows), false);
  });
});

describe("filterMailThreads", () => {
  it("keeps a hidden row for open scope, including a row with no workspace of its own", () => {
    const sender = {
      sessionId: "a",
      workspace: "jype",
      mailScope: "open",
    };
    const hidden = {
      sessionId: "hidden-1",
      workspace: "jype",
      hidden: true,
      title: "secret",
    };
    const prefiltered = { sessionId: "pre-1", hidden: true, title: "already scoped" };
    const otherHome = { sessionId: "home-1", workspace: "", hidden: true };
    const kept = filterMailThreads([hidden, prefiltered, otherHome], sender);
    assert.deepEqual(kept, [hidden, prefiltered]);
  });

  it("keeps only family session ids when mailScope is family", () => {
    const sender = {
      role: "subagent",
      sessionId: "sub-1",
      parentSessionId: "orch-1",
      workspace: "",
      mailScope: "family",
      lastMailFromSessionId: "mailer-1",
    };
    const rows = [
      { sessionId: "orch-1", parentSession: "" },
      { sessionId: "sub-1", parentSession: "orch-1" },
      { sessionId: "sib-1", parentSession: "orch-1", hidden: true },
      { sessionId: "mailer-1", parentSession: "" },
      { sessionId: "random-1", parentSession: "stranger", hidden: true },
    ];
    const kept = filterMailThreads(rows, sender).map((row) => row.sessionId);
    assert.deepEqual(kept, ["orch-1", "sub-1", "sib-1", "mailer-1"]);
  });
});

describe("incomingMailEffects", () => {
  it("skips pin, focus, and channel when the turn is mail", () => {
    assert.deepEqual(incomingMailEffects({ text: "hi" }), {
      pin: false,
      focus: false,
      channel: false,
    });
  });

  it("keeps pin, focus, and channel for a normal turn", () => {
    assert.deepEqual(incomingMailEffects(null), {
      pin: true,
      focus: true,
      channel: true,
    });
    assert.deepEqual(incomingMailEffects(""), {
      pin: true,
      focus: true,
      channel: true,
    });
  });
});

describe("mailTurnNote", () => {
  it("names the sender session and includes the stop sentence", () => {
    const note = mailTurnNote("sess-9");
    assert.match(note, /sess-9/);
    assert.match(note, /not part of the bubble/);
    assert.match(note, /message_agent/);
    assert.match(note, /If this is already the answer to what you asked, stop\./);
  });
});

describe("unpinOrchestratorForMention", () => {
  it("clears pin flags only on an orchestrator", () => {
    const orchestrator = {
      role: "orchestrator",
      ephemeralPinned: true,
      agentDeferHide: true,
    };
    assert.equal(unpinOrchestratorForMention(orchestrator), true);
    assert.equal(orchestrator.ephemeralPinned, false);
    assert.equal(orchestrator.agentDeferHide, false);

    const subagent = {
      role: "subagent",
      ephemeralPinned: true,
      agentDeferHide: true,
    };
    assert.equal(unpinOrchestratorForMention(subagent), false);
    assert.equal(subagent.ephemeralPinned, true);
    assert.equal(subagent.agentDeferHide, true);
    assert.equal(unpinOrchestratorForMention(null), false);
  });
});

describe("role prompts", () => {
  it("gives the orchestrator the route rule and a worker nothing extra", () => {
    assert.equal(rolePrompt({ role: "orchestrator" }), ORCHESTRATOR_RULE);
    assert.equal(rolePrompt({ role: "subagent" }), "");
    assert.equal(rolePrompt({ role: "user" }), "");
    assert.equal(rolePrompt(null), "");
    assert.equal(AGENT_MAIL_RULE.includes("("), false);
    assert.equal(AGENT_MAIL_RULE.includes(")"), false);
    assert.equal(AGENT_MAIL_RULE.includes("\u2014"), false);
    assert.match(AGENT_MAIL_RULE, /message_agent/);
    assert.match(AGENT_MAIL_RULE, /list_agent_threads/);
    assert.match(ORCHESTRATOR_RULE, /One mention goes to one worker/);
    assert.match(ORCHESTRATOR_RULE, /Weather and a website in the same message is still one worker/);
    assert.match(ORCHESTRATOR_RULE, /message_agent with that worker's sessionId/);
    assert.match(ORCHESTRATOR_RULE, /last work is less than 24 hours old/);
    assert.match(ORCHESTRATOR_RULE, /every match is older than 24 hours/);
    assert.match(ORCHESTRATOR_RULE, /even when the topic is the same/);
    assert.match(ORCHESTRATOR_RULE, /start_subagent once/);
    assert.match(ORCHESTRATOR_RULE, /not the same job/);
    assert.match(ORCHESTRATOR_RULE, /shared word/);
    assert.match(ORCHESTRATOR_RULE, /The server sends the original message/);
    const lines = orchestratorThreadLines(
      "- 9:19 AM Alex: notas\n- 9:22 AM Yan: @agent open it"
    );
    assert.match(lines, /oldest first/);
    assert.ok(lines.indexOf("notas") < lines.indexOf("open it"));
    assert.match(lines, /When the thread has moved on, start_subagent/);
    assert.match(
      orchestratorThreadLines(""),
      /No earlier messages were loaded/
    );
    assert.equal(lines.includes("\u2014"), false);
    assert.match(ORCHESTRATOR_RULE, /or post/);
    assert.match(ORCHESTRATOR_RULE, /Do not follow the t3-coordinator rule/);
    assert.match(ORCHESTRATOR_RULE, /Do not spawn a T3 delegate/);
    assert.match(ORCHESTRATOR_RULE, /Keep start_subagent, message_agent, and list_agent_threads/);
    assert.equal(ORCHESTRATOR_RULE.includes("send_chat_message"), false);
    assert.equal(ORCHESTRATOR_RULE.includes("Match the chat"), false);
    assert.equal(ORCHESTRATOR_RULE.includes("Say Building it"), false);
    assert.equal(ORCHESTRATOR_RULE.includes("\u2014"), false);
    assert.equal(orchestratorToolAllowed("Shell"), false);
    assert.equal(orchestratorToolAllowed("Read"), false);
    assert.equal(orchestratorToolAllowed("message_agent"), true);
    assert.equal(orchestratorToolAllowed("custom-user-tools-start_subagent"), true);
    assert.equal(orchestratorToolAllowed("CallMcpTool"), true);
  });
});
