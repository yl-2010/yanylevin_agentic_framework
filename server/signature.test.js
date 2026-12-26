import { fakeIMessageBodies } from "./fake-senders.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SIGNED = "hi\n\n// Sent by Yan's Personal Agent";

/** Each way to call a send command, and the text that has to go out. */
const CASES = [
  ["as typed, with no signature", ["--text", "hi"], "hi"],
  ["as typed, with one", ["--text", SIGNED], SIGNED],
  ["signed on an @agent reply", ["--text", "hi", "--reply"], SIGNED],
  ["signed once when it was typed too", ["--text", SIGNED, "--reply"], SIGNED],
];

describe("the signature", () => {
  it("imessage-send.js adds it only with --reply", async () => {
    const script = fileURLToPath(new URL("./imessage-send.js", import.meta.url));
    for (const [name, args, want] of CASES) {
      await run(process.execPath, [script, "--to", "+15555550123", ...args]);
      assert.equal(fakeIMessageBodies().at(-1), want, name);
    }
  });
});
