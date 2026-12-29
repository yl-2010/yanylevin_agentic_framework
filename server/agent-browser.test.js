import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  browserCustomTools,
  browserStatus,
  closeAgentBrowser,
  formatSnapshotLines,
  isLoginUrl,
  parseArgs,
  setChromeForTests,
} from "./agent-browser.js";

describe("agent-browser parseArgs", () => {
  it("parses goto url", () => {
    const a = parseArgs(["goto", "https://example.com"]);
    assert.equal(a.cmd, "goto");
    assert.equal(a.url, "https://example.com");
  });

  it("parses click ref", () => {
    const a = parseArgs(["click", "4"]);
    assert.equal(a.cmd, "click");
    assert.equal(a.ref, 4);
  });

  it("parses fill text", () => {
    const a = parseArgs(["fill", "2", "--text", "secret"]);
    assert.equal(a.ref, 2);
    assert.equal(a.text, "secret");
  });
});

describe("agent-browser logins", () => {
  it("detects IdP login urls", () => {
    assert.equal(isLoginUrl("https://login.microsoftonline.com/common/oauth2"), true);
    assert.equal(isLoginUrl("https://example.com/calendar"), false);
  });
});

describe("agent-browser snapshot text", () => {
  it("formats refs for the model", () => {
    const text = formatSnapshotLines(
      [
        { ref: 1, role: "textbox", name: "Password", href: "" },
        { ref: 2, role: "button", name: "Sign in", href: "" },
      ],
      { url: "https://portal.example.com/", title: "Family" }
    );
    assert.match(text, /Family/);
    assert.match(text, /https:\/\/portal\.example\.com\//);
    assert.match(text, /\[1\] textbox Password/);
    assert.match(text, /\[2\] button Sign in/);
  });
});

describe("agent-browser tabs", () => {
  /** A Chrome with no window. Each launch and each close is noted in `log`. */
  function fakeChrome(log) {
    const newPage = () => {
      let url = "about:blank";
      let closed = false;
      return {
        goto: async (to) => { url = to; },
        url: () => url,
        title: async () => "",
        evaluate: async () => [],
        waitForTimeout: async () => {},
        isClosed: () => closed,
        close: async () => { closed = true; log.push(`closed ${url}`); },
      };
    };
    setChromeForTests(async ({ headed }) => {
      log.push(headed ? "headed" : "launch");
      return { pages: () => [newPage()], newPage: async () => newPage(), close: async () => { log.push("quit"); } };
    });
  }

  it("keeps a job's page apart from the chats', and quits with the last tab", async () => {
    const log = [];
    fakeChrome(log);
    try {
      const chat = browserCustomTools();
      const job = browserCustomTools("ticket-1");
      await job.browser_navigate.execute({ url: "https://example.com/job" });
      await chat.browser_navigate.execute({ url: "https://example.com/chat" });
      assert.match(await job.browser_snapshot.execute({}), /example\.com\/job/);
      assert.match(await chat.browser_snapshot.execute({}), /example\.com\/chat/);
      // The end of a chat's turn.
      await closeAgentBrowser();
      assert.deepEqual(log, ["launch", "closed https://example.com/chat"]);
      assert.match(await job.browser_snapshot.execute({}), /example\.com\/job/);
      await job.browser_close.execute({});
      assert.deepEqual(log, ["launch", "closed https://example.com/chat", "quit"]);
      assert.equal(browserStatus().open, false);
    } finally {
      await closeAgentBrowser();
      setChromeForTests(null);
    }
  });

  it("goes on after a login in a visible window", { timeout: 5000 }, async () => {
    const log = [];
    fakeChrome(log);
    try {
      const chat = browserCustomTools();
      await chat.browser_login.execute({ url: "https://example.com/home" });
      await chat.browser_snapshot.execute({});
      assert.deepEqual(log, ["headed", "quit", "launch"]);
    } finally {
      await closeAgentBrowser();
      setChromeForTests(null);
    }
  });
});
