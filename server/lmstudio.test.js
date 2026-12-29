import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LOCAL_MODEL,
  chatCompletions,
  lmStudioModelLoaded,
} from "./lmstudio.js";

describe("lmStudioModelLoaded", () => {
  const { id } = LOCAL_MODEL;

  it("matches the exact id", () => {
    assert.equal(lmStudioModelLoaded(["orpheus-3b-0.1-ft", id], id), true);
  });

  it("is false for a missing model or one with a similar name", () => {
    assert.equal(lmStudioModelLoaded(["orpheus-3b-0.1-ft"], id), false);
    assert.equal(lmStudioModelLoaded([`${id}:2`, `${id}-5bit`, id.split("/").pop()], id), false);
    assert.equal(lmStudioModelLoaded([], id), false);
    assert.equal(lmStudioModelLoaded([""], ""), false);
  });
});

describe("chatCompletions", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const answerAs = (model) => {
    const sent = [];
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ model, choices: [{ message: { content: "hello" } }] }) };
    };
    return sent;
  };

  it("asks for the model in local-model.json, with thinking off", async () => {
    const sent = answerAs(LOCAL_MODEL.id);
    const reply = await chatCompletions({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(reply.model, LOCAL_MODEL.id);
    assert.equal(sent[0].model, LOCAL_MODEL.id);
    assert.equal(sent[0].reasoning_effort, "none");
  });

  it("refuses an answer from another model", async () => {
    answerAs("orpheus-3b-0.1-ft");
    await assert.rejects(chatCompletions({ messages: [] }), /answered with orpheus-3b-0\.1-ft/);
  });
});


