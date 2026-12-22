import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { REPLY_STYLE_BLOCK, REPLY_STYLE_REMINDER, ensureReplyStyle } from "./reply-style.js";

describe("ensureReplyStyle", () => {
  it("gives a send without the rules the whole block", () => {
    assert.equal(ensureReplyStyle("ping"), `${REPLY_STYLE_BLOCK}\n\nping`);
    assert.match(REPLY_STYLE_BLOCK, /Never use em dashes/);
  });

  it("only reminds a thread that has them, and never repeats them", () => {
    assert.equal(ensureReplyStyle("ping", { known: true }), `${REPLY_STYLE_REMINDER}\n\nping`);
    const full = `system\n${REPLY_STYLE_BLOCK}\nUser:\nhi`;
    assert.equal(ensureReplyStyle(full), full);
    assert.equal(ensureReplyStyle(full, { known: true }), full);
  });

  it("gives a router nothing, because it never answers", () => {
    assert.equal(ensureReplyStyle("route this", { role: "router" }), "route this");
  });
});
