import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  IMESSAGE_SEND_SCRIPT,
  findChatGuid,
  findNamedChat,
  isMessagesChatGuid,
  normalizeHandle,
  normalizeSendFiles,
  queueIMessageReplyFiles,
  resetIMessageReplyFiles,
  logIMessageIfAlreadyInThread,
  resolveHandle,
  sendIMessage,
  takeIMessageReplyFiles,
} from "./imessage-send.js";

/** For a call that has to be refused before it gets this far. */
const neverSend = { execFile: async () => assert.fail("this would have been sent") };

describe("imessage-send", () => {
  it("normalizes US phones and leaves emails", () => {
    assert.equal(normalizeHandle("4255550143"), "+14255550143");
    assert.equal(normalizeHandle("(425) 555-0143"), "+14255550143");
    assert.equal(normalizeHandle("+1 425 555 0143"), "+14255550143");
    assert.equal(normalizeHandle("sam@example.com"), "sam@example.com");
    assert.equal(normalizeHandle("Jordan"), "Jordan");
  });

  it("resolves a unique contact name to a phone", async () => {
    const handle = await resolveHandle("Jordan", {
      listContacts: async () => [
        { name: "Jordan Lee", first: "Jordan", last: "Lee", phones: "+1 (425) 555-0143" },
        { name: "Alex Rivera", first: "Alex", phones: "+1 (425) 555-0100" },
      ],
    });
    assert.equal(handle, "+14255550143");
  });

  it("rejects missing fields without calling osascript", async () => {
    await assert.rejects(() => sendIMessage({ to: "", text: "hi" }, neverSend), /to is required/);
    await assert.rejects(
      () => sendIMessage({ to: "+14255550143", text: "   " }, neverSend),
      /text is required/
    );
  });

  it("writes the body file and invokes osascript", async () => {
    /** @type {string[]|null} */
    let args = null;
    const result = await sendIMessage(
      { to: "+14255550143", text: "hello from test" },
      {
        resolveHandle: async () => "+14255550143",
        findChatGuid: async () => "iMessage;-;+14255550143",
        execFile: async (cmd, argv) => {
          assert.equal(cmd, "osascript");
          args = argv;
          const written = await readFile(argv[2], "utf8");
          assert.equal(written, "hello from test");
          return { stdout: "sent-chat\n", stderr: "" };
        },
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.to, "+14255550143");
    assert.equal(result.via, "sent-chat");
    assert.equal(args?.[0], IMESSAGE_SEND_SCRIPT);
    assert.equal(args?.[1], "+14255550143");
    assert.equal(args?.[3], "iMessage;-;+14255550143");
    const body = await readFile(args[2], "utf8").catch(() => "");
    assert.equal(body, "", "temp body file should be removed");
  });

  it("returns chat guid from injected query", async () => {
    const guid = await findChatGuid("+14255550143", {
      queryMessages: async () => [{ guid: "iMessage;-;+14255550143" }],
    });
    assert.equal(guid, "iMessage;-;+14255550143");
  });

  it("matches an existing group by display name", async () => {
    const named = await findNamedChat("JYPE", {
      queryMessages: async () => [
        { guid: "iMessage;+;chat123", name: "JYPE", ident: "chat123" },
      ],
    });
    assert.equal(named?.guid, "iMessage;+;chat123");
    assert.equal(named?.name, "JYPE");
  });

  it("sends to a named group when Contacts has no match", async () => {
    /** @type {string[]|null} */
    let args = null;
    const result = await sendIMessage(
      { to: "JYPE", text: "OOOOOOOOOOOOOOO" },
      {
        resolveHandle: async () => {
          const err = new Error("no iMessage handle for JYPE");
          err.status = 400;
          throw err;
        },
        findNamedChat: async () => ({
          guid: "iMessage;+;chat123",
          name: "JYPE",
          ident: "chat123",
        }),
        execFile: async (cmd, argv) => {
          assert.equal(cmd, "osascript");
          args = argv;
          return { stdout: "sent-chat\n", stderr: "" };
        },
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.to, "JYPE");
    assert.equal(result.chatGuid, "iMessage;+;chat123");
    assert.equal(args?.[3], "iMessage;+;chat123");
  });

  it("treats only Messages service ids as chat guids", () => {
    assert.equal(isMessagesChatGuid("iMessage;+;chat123"), true);
    assert.equal(isMessagesChatGuid("SMS;-;+14255550100"), true);
    assert.equal(isMessagesChatGuid("any;-;+12065550188"), true);
    assert.equal(isMessagesChatGuid("any;+;chat123"), true);
    assert.equal(isMessagesChatGuid("1eb74a7864eb4e95a3c4d6420027ab19"), false);
    assert.equal(isMessagesChatGuid("Rivera Family"), false);
    assert.equal(isMessagesChatGuid("+12065550188"), false);
  });

  it("resolves a chat_identifier passed as chatGuid before sending", async () => {
    /** @type {string[]|null} */
    let args = null;
    const result = await sendIMessage(
      {
        to: "Rivera Family",
        text: "hi",
        chatGuid: "1eb74a7864eb4e95a3c4d6420027ab19",
      },
      {
        resolveHandle: async () => {
          throw new Error("should not resolve");
        },
        findChatGuid: async (q) =>
          q === "1eb74a7864eb4e95a3c4d6420027ab19" ? "iMessage;+;chatfamily" : "",
        execFile: async (_cmd, argv) => {
          args = argv;
          return { stdout: "sent-chat\n", stderr: "" };
        },
      }
    );
    assert.equal(result.chatGuid, "iMessage;+;chatfamily");
    assert.equal(args?.[1], "Rivera Family");
    assert.equal(args?.[3], "iMessage;+;chatfamily");
  });

  it("uses the group name when a passed chat id does not resolve", async () => {
    const result = await sendIMessage(
      { to: "Rivera Family", text: "hi", chatGuid: "not-a-guid" },
      {
        resolveHandle: async () => {
          const err = new Error("no iMessage handle");
          err.status = 400;
          throw err;
        },
        findChatGuid: async () => "",
        findNamedChat: async () => ({
          guid: "iMessage;+;chatfamily",
          name: "Rivera Family",
          ident: "1eb74a",
        }),
        execFile: async (_cmd, argv) => {
          assert.equal(argv[3], "iMessage;+;chatfamily");
          return { stdout: "sent-chat\n", stderr: "" };
        },
      }
    );
    assert.equal(result.chatGuid, "iMessage;+;chatfamily");
  });

  it("refuses a bad chat id instead of texting a person with the group name", async () => {
    let called = false;
    await assert.rejects(
      () =>
        sendIMessage(
          {
            to: "Rivera Family",
            text: "hi",
            chatGuid: "1eb74a7864eb4e95a3c4d6420027ab19",
          },
          {
            resolveHandle: async () => {
              const err = new Error("no iMessage handle");
              err.status = 400;
              throw err;
            },
            findNamedChat: async () => null,
            findChatGuid: async () => "",
            execFile: async () => {
              called = true;
              return { stdout: "sent-buddy\n", stderr: "" };
            },
          }
        ),
      /Refusing to text a person with that name/
    );
    assert.equal(called, false);
  });

  it("sends to an any-service 1:1 without treating the guid as a name", async () => {
    /** @type {string[]|null} */
    let args = null;
    const result = await sendIMessage(
      {
        to: "+12065550188",
        text: "moved it to Saturday",
        chatGuid: "any;-;+12065550188",
      },
      {
        resolveHandle: async () => {
          throw new Error("should not resolve");
        },
        findChatGuid: async () => {
          throw new Error("should not look up");
        },
        execFile: async (_cmd, argv) => {
          args = argv;
          return { stdout: "sent-chat\n", stderr: "" };
        },
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.chatGuid, "any;-;+12065550188");
    assert.equal(args?.[1], "+12065550188");
    assert.equal(args?.[3], "any;-;+12065550188");
  });

  it("sends with an explicit chatGuid without Contacts", async () => {
    /** @type {string[]|null} */
    let args = null;
    const result = await sendIMessage(
      { to: "JYPE", text: "hi", chatGuid: "iMessage;+;chat123" },
      {
        resolveHandle: async () => {
          throw new Error("should not resolve");
        },
        execFile: async (cmd, argv) => {
          args = argv;
          return { stdout: "sent-chat\n", stderr: "" };
        },
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.to, "JYPE");
    assert.equal(args?.[3], "iMessage;+;chat123");
  });

  it("falls back to chat_identifier when the name is not a contact", async () => {
    const result = await sendIMessage(
      { to: "chat123", text: "hi" },
      {
        resolveHandle: async () => {
          const err = new Error("no iMessage handle for chat123");
          err.status = 400;
          throw err;
        },
        findNamedChat: async () => null,
        findChatGuid: async (q) => (q === "chat123" ? "iMessage;+;chat123" : ""),
        execFile: async () => ({ stdout: "sent-chat\n", stderr: "" }),
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.chatGuid, "iMessage;+;chat123");
  });

  it("normalizes file lists and queues @agent reply files", () => {
    assert.deepEqual(normalizeSendFiles([" /a.jpg ", "", "/b.pdf"]), [
      "/a.jpg",
      "/b.pdf",
    ]);
    resetIMessageReplyFiles();
    queueIMessageReplyFiles({ to: "JYPE", chatGuid: "iMessage;+;chat123" }, [
      "/tmp/a.jpg",
    ]);
    assert.deepEqual(takeIMessageReplyFiles({ to: "jype" }), ["/tmp/a.jpg"]);
    assert.deepEqual(takeIMessageReplyFiles({ to: "jype" }), []);
  });

  it("refuses file attachments without calling osascript", async () => {
    let called = false;
    await assert.rejects(
      () =>
        sendIMessage(
          { to: "+14255550143", text: "caption", files: ["/tmp/pic.jpg"] },
          {
            execFile: async () => {
              called = true;
              return { stdout: "sent-chat\n", stderr: "" };
            },
          }
        ),
      /cannot attach files/
    );
    assert.equal(called, false);
    await assert.rejects(
      () => sendIMessage({ to: "+14255550143", files: ["/tmp/pic.jpg"] }, neverSend),
      /cannot attach files/
    );
    await assert.rejects(
      () =>
        sendIMessage(
          { to: "+14255550143", text: "caption", attachments: ["/tmp/a.pdf"] },
          neverSend
        ),
      /yanylevin.com/
    );
  });

  it("treats a timed-out osascript as sent when the text is already in the thread", async () => {
    const body = "keeping this one quiet";
    /** @type {string[]} */
    const queries = [];
    /** @type {object[]} */
    const logged = [];
    let sends = 0;
    const result = await sendIMessage(
      {
        to: "+14255550100",
        text: body,
        chatGuid: "iMessage;-;+14255550100",
      },
      {
        execFile: async () => {
          sends += 1;
          const err = new Error(
            "Command failed: osascript imessage-send.applescript +14255550100 /tmp/body.txt iMessage;-;+14255550100"
          );
          err.killed = true;
          err.signal = "SIGTERM";
          err.code = null;
          err.stdout = "";
          err.stderr = "";
          throw err;
        },
        queryMessages: async (sql) => {
          queries.push(sql);
          return [{ text: `${body}\n\n// Sent by Yan's Personal Agent` }];
        },
        recordChannelSend: async (entry) => {
          logged.push(entry);
          return true;
        },
      }
    );
    assert.equal(sends, 1);
    assert.equal(queries.length, 1);
    assert.equal(queries[0].includes("is_from_me = 1"), true);
    assert.equal(queries[0].includes("iMessage;-;+14255550100"), true);
    assert.equal(result.ok, true);
    assert.equal(result.via, "already-in-chat");
    assert.equal(result.to, "+14255550100");
    assert.equal(logged.length, 1);
    assert.equal(logged[0].kind, "imessage");
    assert.equal(logged[0].ids.includes("+14255550100"), true);
    assert.equal(logged[0].ids.includes("iMessage;-;+14255550100"), true);
  });

  it("still fails a timeout when the thread does not have that text", async () => {
    /** @type {object[]} */
    const logged = [];
    await assert.rejects(
      () =>
        sendIMessage(
          {
            to: "+14255550100",
            text: "keeping this one quiet",
            chatGuid: "iMessage;-;+14255550100",
          },
          {
            execFile: async () => {
              const err = new Error(
                "Command failed: osascript imessage-send.applescript +14255550100 /tmp/body.txt iMessage;-;+14255550100"
              );
              err.killed = true;
              err.signal = "SIGTERM";
              throw err;
            },
            queryMessages: async () => [{ text: "keeping this one quiet later" }],
            recordChannelSend: async (entry) => {
              logged.push(entry);
              return true;
            },
          }
        ),
      /Messages send timed out/
    );
    assert.equal(logged.length, 0);
  });

  it("does not treat an Automation denial as delivered", async () => {
    let queries = 0;
    await assert.rejects(
      () =>
        sendIMessage(
          {
            to: "+14255550100",
            text: "keeping this one quiet",
            chatGuid: "iMessage;-;+14255550100",
          },
          {
            execFile: async () => {
              throw new Error("osascript is not allowed to send keystrokes (-1743)");
            },
            queryMessages: async () => {
              queries += 1;
              return [{ text: "keeping this one quiet" }];
            },
            recordChannelSend: async () => {
              throw new Error("should not log");
            },
          }
        ),
      /Automation denied.*turn it on in System Settings/
    );
    assert.equal(queries, 0);
  });

  it("logs one channel row when the reply is already in the thread", async () => {
    /** @type {object[]} */
    const logged = [];
    const ok = await logIMessageIfAlreadyInThread(
      {
        text: "keeping this one quiet",
        to: "+14255550100",
        chatGuid: "iMessage;-;+14255550100",
        ids: ["+14255550100", "iMessage;-;+14255550100"],
      },
      {
        queryMessages: async () => [
          { text: "keeping this one quiet\n\n// Sent by Yan's Personal Agent" },
        ],
        recordChannelSend: async (entry) => {
          logged.push(entry);
          return true;
        },
      }
    );
    assert.equal(ok, true);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].kind, "imessage");
    const missing = await logIMessageIfAlreadyInThread(
      {
        text: "keeping this one quiet",
        to: "+14255550100",
        chatGuid: "iMessage;-;+14255550100",
        ids: ["+14255550100"],
      },
      {
        queryMessages: async () => [{ text: "a different line" }],
        recordChannelSend: async (entry) => {
          logged.push(entry);
          return true;
        },
      }
    );
    assert.equal(missing, false);
    assert.equal(logged.length, 1);
  });
});
