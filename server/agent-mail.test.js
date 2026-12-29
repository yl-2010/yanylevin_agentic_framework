import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_MAIL_RULE,
  ROUTER_RULE,
  routerThreadLines,
  agentMailInterrupts,
  formatAgentMailBubble,
  incomingMailEffects,
  mailTurnNote,
  routerToolAllowed,
  rolePrompt,
  unpinRouterForMention,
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
  const sender = { role: "router", sessionId: "router-1" };

  it("is true only for the router's own running thread", () => {
    assert.equal(
      agentMailInterrupts(sender, {
        role: "thread",
        sessionId: "sub-1",
        routerSessionId: "router-1",
        status: "running",
      }),
      true
    );
    assert.equal(
      agentMailInterrupts(
        { role: "router", sessionId: 5 },
        {
          role: "thread",
          routerSessionId: "5",
          status: "running",
        }
      ),
      true
    );
  });

  it("is false for a running router, an idle thread, or someone else's thread", () => {
    assert.equal(
      agentMailInterrupts(sender, {
        role: "router",
        sessionId: "router-2",
        status: "running",
      }),
      false
    );
    assert.equal(
      agentMailInterrupts(sender, {
        role: "thread",
        routerSessionId: "router-1",
        status: "idle",
      }),
      false
    );
    assert.equal(
      agentMailInterrupts(sender, {
        role: "thread",
        routerSessionId: "other",
        status: "running",
      }),
      false
    );
    assert.equal(
      agentMailInterrupts(
        {
          role: "thread",
          sessionId: "sub-1",
          routerSessionId: "router-1",
          status: "running",
        },
        { role: "router", sessionId: "router-1", status: "running" }
      ),
      false
    );
    assert.equal(agentMailInterrupts(null, sender), false);
    assert.equal(agentMailInterrupts(sender, null), false);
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

describe("unpinRouterForMention", () => {
  it("clears pin flags only on a router", () => {
    const router = {
      role: "router",
      ephemeralPinned: true,
      agentDeferHide: true,
    };
    assert.equal(unpinRouterForMention(router), true);
    assert.equal(router.ephemeralPinned, false);
    assert.equal(router.agentDeferHide, false);

    const thread = {
      role: "thread",
      ephemeralPinned: true,
      agentDeferHide: true,
    };
    assert.equal(unpinRouterForMention(thread), false);
    assert.equal(thread.ephemeralPinned, true);
    assert.equal(thread.agentDeferHide, true);
    assert.equal(unpinRouterForMention(null), false);
  });
});

describe("role prompts", () => {
  it("gives the router the route rule and a thread nothing extra", () => {
    assert.equal(rolePrompt({ role: "router" }), ROUTER_RULE);
    assert.equal(rolePrompt({ role: "thread" }), "");
    assert.equal(rolePrompt({ role: "user" }), "");
    assert.equal(rolePrompt(null), "");
    assert.equal(AGENT_MAIL_RULE.includes("("), false);
    assert.equal(AGENT_MAIL_RULE.includes(")"), false);
    assert.equal(AGENT_MAIL_RULE.includes("\u2014"), false);
    assert.match(AGENT_MAIL_RULE, /message_agent/);
    assert.match(AGENT_MAIL_RULE, /list_agent_threads/);
    assert.match(ROUTER_RULE, /One mention goes to one thread/);
    assert.match(ROUTER_RULE, /Weather and a website in the same message is still one thread/);
    assert.match(ROUTER_RULE, /message_agent with that thread's sessionId/);
    assert.match(ROUTER_RULE, /last work is less than 24 hours old/);
    assert.match(ROUTER_RULE, /every match is older than 24 hours/);
    assert.match(ROUTER_RULE, /even when the topic is the same/);
    assert.match(ROUTER_RULE, /to one thread, once/);
    assert.match(ROUTER_RULE, /start_thread: everything else/);
    assert.match(ROUTER_RULE, /not the same job/);
    assert.match(ROUTER_RULE, /shared word/);
    assert.match(ROUTER_RULE, /The server sends the original message/);
    const lines = routerThreadLines(
      "- 9:19 AM Alex: notas\n- 9:22 AM Yan: @agent open it"
    );
    assert.match(lines, /oldest first/);
    assert.ok(lines.indexOf("notas") < lines.indexOf("open it"));
    assert.match(lines, /When the chat has moved on, start_thread/);
    assert.match(
      routerThreadLines(""),
      /No earlier messages were loaded/
    );
    assert.equal(lines.includes("\u2014"), false);
    assert.match(ROUTER_RULE, /You do not answer, post/);
    assert.match(ROUTER_RULE, /Do not follow the t3-coordinator rule/);
    assert.match(ROUTER_RULE, /start a T3 delegate/);
    assert.equal(ROUTER_RULE.includes("send_chat_message"), false);
    assert.equal(ROUTER_RULE.includes("Match the chat"), false);
    assert.equal(ROUTER_RULE.includes("Say Building it"), false);
    assert.equal(ROUTER_RULE.includes("\u2014"), false);
    assert.equal(routerToolAllowed("Shell"), false);
    assert.equal(routerToolAllowed("Read"), false);
    assert.equal(routerToolAllowed("message_agent"), true);
    assert.equal(routerToolAllowed("custom-user-tools-start_thread"), true);
    assert.equal(routerToolAllowed("CallMcpTool"), true);
  });
});
