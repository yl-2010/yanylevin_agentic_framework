import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ROUTER_INDEX_PATH,
  loadRouterIndex,
  routerKey,
  readRouter,
  removeRouter,
  writeRouter,
} from "./agent-routers.js";

/** @type {string} */
let root;
/** @type {string} */
let indexPath;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-routers-"));
  indexPath = join(root, "agent-mentions", "routers.json");
  await mkdir(dirname(indexPath), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("routerKey", () => {
  it("keys a teams chat for agent and agentg, and an imessage chat", () => {
    assert.equal(
      routerKey("teams", "19:chat:id", "agent"),
      "teams:19:chat:id:agent"
    );
    assert.equal(
      routerKey("teams", "19:chat:id", "agentg"),
      "teams:19:chat:id:agentg"
    );
    assert.equal(
      routerKey("teams", " 19:chat:id ", "grok"),
      "teams:19:chat:id:agentg"
    );
    assert.equal(
      routerKey("imessage", "+15551212", "note"),
      "imessage:+15551212:agent"
    );
    assert.equal(routerKey("slack", "abc", "agent"), "imessage:abc:agent");
    assert.equal(routerKey("Teams", "abc", "agentg"), "imessage:abc:agentg");
    assert.equal(routerKey("tiktok", "chat", "agent"), "tiktok:chat:agent");
    assert.equal(routerKey("tiktok", "chat", "agentg"), "tiktok:chat:agentg");
    assert.equal(routerKey("tiktok", "chat", "grok"), "tiktok:chat:agentg");
    assert.equal(routerKey("instagram", "thread", "agent"), "instagram:thread:agent");
    assert.equal(routerKey("instagram", "thread", "agentg"), "instagram:thread:agentg");
    assert.equal(routerKey("instagram", "thread", "grok"), "instagram:thread:agentg");
  });

  it("returns an empty string when the chat id is blank", () => {
    assert.equal(routerKey("teams", "", "agent"), "");
    assert.equal(routerKey("teams", "   ", "agentg"), "");
    assert.equal(routerKey("imessage", null, "grok"), "");
    assert.equal(routerKey("teams", undefined, "agent"), "");
  });
});

describe("router index", () => {
  it("points the default path at data/agent-mentions/routers.json", () => {
    assert.ok(
      ROUTER_INDEX_PATH.endsWith(
        join("data", "agent-mentions", "routers.json")
      )
    );
  });

  it("loads a missing file as {}", async () => {
    assert.deepEqual(await loadRouterIndex(indexPath), {});
    assert.equal(await readRouter("teams:19:chat:id:agent", indexPath), null);
  });

  it("loads corrupt JSON as {}", async () => {
    await writeFile(indexPath, "{not json", "utf8");
    assert.deepEqual(await loadRouterIndex(indexPath), {});
    await writeFile(indexPath, "[]", "utf8");
    assert.deepEqual(await loadRouterIndex(indexPath), {});
  });

  it("writes then reads a row, and a second write keeps the first key", async () => {
    const teamsKey = routerKey("teams", "19:chat:id", "agent");
    const grokKey = routerKey("imessage", "+15551212", "grok");

    const first = await writeRouter(
      teamsKey,
      {
        sessionId: "sess-1",
        cursorAgentId: "agent-1",
        workspace: "jype",
        email: "yan@example.com",
        extra: "drop me",
      },
      indexPath
    );
    assert.deepEqual(first, {
      sessionId: "sess-1",
      cursorAgentId: "agent-1",
      workspace: "jype",
      email: "yan@example.com",
    });

    await writeRouter(
      grokKey,
      {
        sessionId: "sess-2",
        cursorAgentId: "agent-2",
        workspace: "home",
        email: "alex@example.com",
      },
      indexPath
    );

    assert.deepEqual(await readRouter(teamsKey, indexPath), {
      sessionId: "sess-1",
      cursorAgentId: "agent-1",
      workspace: "jype",
      email: "yan@example.com",
    });
    assert.deepEqual(await readRouter(grokKey, indexPath), {
      sessionId: "sess-2",
      cursorAgentId: "agent-2",
      workspace: "",
      email: "alex@example.com",
    });

    const stored = JSON.parse(await readFile(indexPath, "utf8"));
    assert.deepEqual(Object.keys(stored).sort(), [grokKey, teamsKey].sort());
    assert.equal(stored[teamsKey].sessionId, "sess-1");

    const names = await readdir(dirname(indexPath));
    assert.deepEqual(
      names.filter((name) => name.endsWith(".tmp")),
      []
    );
  });

  it("keeps the chat target and drops the message body", async () => {
    const key = routerKey("imessage", "chat:with:colons", "agent");
    const written = await writeRouter(
      key,
      {
        sessionId: "sess-origin",
        cursorAgentId: "agent-origin",
        workspace: "",
        email: "yan@example.com",
        platform: "imessage",
        origin: {
          to: "+15551212",
          chatId: "chat:with:colons",
          chat: "Alex",
          text: "this body should not be stored",
          chatGuid: "any;-;+15551212",
        },
      },
      indexPath
    );
    assert.equal(written.origin.text, undefined);
    assert.equal(written.origin.to, "+15551212");
    assert.equal(written.origin.chatId, "chat:with:colons");
    assert.equal(written.platform, "imessage");
    const read = await readRouter(key, indexPath);
    assert.equal(read.origin.chatGuid, "any;-;+15551212");
    assert.equal(read.origin.text, undefined);
  });

  it("keeps tiktok and the group flag on the stored origin", async () => {
    const key = routerKey("tiktok", "conv-1", "agent");
    const written = await writeRouter(
      key,
      {
        sessionId: "sess-tt",
        cursorAgentId: "agent-tt",
        workspace: "",
        email: "yan@example.com",
        platform: "tiktok",
        origin: {
          to: "conv-1",
          chatId: "conv-1",
          key: "src-1",
          chat: "Yan",
          group: "1",
          text: "this body should not be stored",
        },
      },
      indexPath
    );
    assert.equal(written.platform, "tiktok");
    assert.equal(written.origin.group, "1");
    assert.equal(written.origin.key, "src-1");
    assert.equal(written.origin.text, undefined);
    const dmKey = routerKey("tiktok", "conv-dm", "agentg");
    await writeRouter(
      dmKey,
      {
        sessionId: "sess-dm",
        cursorAgentId: "agent-dm",
        workspace: "",
        email: "yan@example.com",
        platform: "tiktok",
        origin: { to: "conv-dm", chatId: "conv-dm", key: "src-dm", group: "0" },
      },
      indexPath
    );
    const dm = await readRouter(dmKey, indexPath);
    assert.equal(dm.platform, "tiktok");
    assert.equal(dm.origin.group, "0");
    assert.equal(dm.origin.key, "src-dm");
  });

  it("keeps instagram and the group flag on the stored origin", async () => {
    const key = routerKey("instagram", "thread", "agent");
    const written = await writeRouter(
      key,
      {
        sessionId: "sess-ig",
        cursorAgentId: "agent-ig",
        workspace: "",
        email: "yan@example.com",
        platform: "instagram",
        origin: {
          to: "thread",
          chatId: "thread",
          chat: "Yan",
          group: "1",
          text: "this body should not be stored",
        },
      },
      indexPath
    );
    assert.equal(written.platform, "instagram");
    assert.equal(written.origin.group, "1");
    assert.equal(written.origin.chatId, "thread");
    assert.equal(written.origin.text, undefined);
    const dmKey = routerKey("instagram", "thread-dm", "agentg");
    await writeRouter(
      dmKey,
      {
        sessionId: "sess-ig-dm",
        cursorAgentId: "agent-ig-dm",
        workspace: "",
        email: "yan@example.com",
        platform: "instagram",
        origin: { to: "thread-dm", chatId: "thread-dm", group: "0" },
      },
      indexPath
    );
    const dm = await readRouter(dmKey, indexPath);
    assert.equal(dm.platform, "instagram");
    assert.equal(dm.origin.group, "0");
  });

  it("drops a stored row that has no sessionId", async () => {
    const key = routerKey("teams", "19:bare", "agent");
    await writeFile(
      indexPath,
      `${JSON.stringify({
        [key]: { cursorAgentId: "c", workspace: "jype", email: "a@b.c" },
      })}\n`,
      "utf8"
    );
    assert.equal(await readRouter(key, indexPath), null);
  });

  it("ignores an empty key and can remove one row", async () => {
    const key = routerKey("teams", "19:keep", "agent");
    assert.equal(await writeRouter("", { sessionId: "nope" }, indexPath), null);
    await assert.rejects(stat(indexPath));

    await writeRouter(
      key,
      { sessionId: "sess-9", cursorAgentId: "c9", workspace: "", email: "" },
      indexPath
    );
    assert.equal(await removeRouter("", indexPath), false);
    assert.equal(await removeRouter("teams:missing:agent", indexPath), false);
    const kept = await readRouter(key, indexPath);
    assert.equal(kept && kept.sessionId, "sess-9");
    assert.equal(await removeRouter(key, indexPath), true);
    assert.equal(await readRouter(key, indexPath), null);
    assert.deepEqual(await loadRouterIndex(indexPath), {});
  });
});
