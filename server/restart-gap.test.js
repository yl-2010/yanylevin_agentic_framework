/**
 * An idle restart never lands between the moment work is accepted and the
 * moment a chat shows it as running. On December 29, 2026 it did: a mention
 * was saved as seen, the worker exited, and nobody answered it.
 */

import "./fake-senders.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

// Before any import: nothing this file writes reaches live data.
const ROOT = await mkdtemp(join(tmpdir(), "restart-gap-"));
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");
process.env.BRAIN_ROOT = join(ROOT, "brain");
process.env.T3_AGENT_HOME = join(ROOT, "t3");
process.env.VAULT_ACCESS_DIR = join(ROOT, "vault-access");

const { createAgentWorkerServer } = await import("./agent-worker.js");
const imessage = await import("./imessage-agent-mentions.js");
const tiktok = await import("./tiktok-agent-mentions.js");
const instagram = await import("./instagram-agent-mentions.js");
const { createVoiceDesk, wavFromPcm } = await import("./voice-agent.js");
const { setLocalAgentFactoryForTests } = await import("./agent-turns.js");
const { busySessionCount, discardAgentSessionForTests, installAgentSessionForTests, messageAgent } = await import("./personal-agent.js");

after(() => rm(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const YAN = "you@example.com";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Many idle checks fit in this. */
const A_WHILE = 120;

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(fn, what) {
  for (let i = 0; i < 300; i++) {
    if (fn()) return;
    await wait(10);
  }
  throw new Error(`timed out: ${what}`);
}

/** The worker's own server, with an exit that is only counted. */
async function worker({ busy = () => 0, handlers = {} } = {}) {
  const w = { exits: 0 };
  const { server } = createAgentWorkerServer({
    handlers,
    onNotify: () => () => {},
    busy,
    exit: () => (w.exits += 1),
    idlePollMs: 5,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  w.post = async (path, body) =>
    (await fetch(`${url}${path}`, { method: "POST", body: body && JSON.stringify(body) })).json();
  w.restart = () => w.post("/restart-when-idle");
  w.health = async () => (await fetch(`${url}/health`)).json();
  w.close = () => {
    server.closeAllConnections?.();
    server.close();
  };
  return w;
}

const AT = "2026-12-17T20:01:00.000Z";
const NOW = () => new Date("2026-12-17T20:02:00.000Z");
const WATERMARK = "2026-12-17T20:00:00.000Z";
const session = async () => ({ ok: true });
/** @type {{ name: string, mod: any, poll: (deps: object) => Promise<any>, read: string, row: (id: string) => object, more?: object }[]} */
const PLATFORMS = [
  {
    name: "iMessage",
    mod: imessage,
    poll: imessage.pollIMessageAgentMentions,
    read: "recentMessages",
    row: (id) => ({ guid: id, at: AT, text: `@agent hi ${id}`, fromMe: true, chat: "Example", chatId: "chat1", chatGuid: "iMessage;+;chat1", service: "iMessage" }),
  },
  {
    name: "TikTok",
    mod: tiktok,
    poll: tiktok.pollTikTokAgentMentions,
    read: "recentMessages",
    row: (id) => ({ id, at: AT, text: "@agent hi", fromMe: true, chatId: "dm-1", sourceId: "s-1", group: false }),
    more: { loadTikTokSession: session },
  },
  {
    name: "Instagram",
    mod: instagram,
    poll: instagram.pollInstagramAgentMentions,
    read: "recentMessages",
    row: (id) => ({ id, at: AT, text: "@agent hi", fromMe: true, chatId: "dm-1", threadId: "t-1", group: false }),
    more: { loadInstagramSession: session },
  },
];

/** A state file, and a poll of it. Every call is what a fresh worker would do. */
async function chatWith(platform, ids) {
  const statePath = join(await mkdtemp(join(ROOT, "state-")), "state.json");
  await platform.mod.saveMentionState({ lastAt: WATERMARK, seenIds: [] }, statePath);
  const rows = ids.map(platform.row);
  return {
    seen: async () => (await platform.mod.loadMentionState(statePath)).seenIds,
    poll: (deps = {}) =>
      platform.poll({ statePath, now: NOW, [platform.read]: async () => rows, ...platform.more, ...deps }),
  };
}

for (const platform of PLATFORMS) {
  describe(`${platform.name} mention and an idle restart`, () => {
    it("waits from the pickup until the agent runs, and starts it once", async () => {
      const chat = await chatWith(platform, ["m1", "m2"]);
      let running = 0;
      const w = await worker({ busy: () => running });
      const gates = [deferred(), deferred()];
      let starts = 0;
      const poll = chat.poll({
        startFromMessage: async () => {
          await gates[starts++].promise;
          running += 1;
        },
      });
      try {
        await until(() => starts === 1, "the first start");
        assert.ok((await chat.seen()).length, "saved as seen, so no later poll finds it");
        await w.restart();
        assert.ok((await w.health()).busySessions > 0);
        await wait(A_WHILE);
        assert.equal(w.exits, 0, "exited while the first mention was starting");
        gates[0].resolve();
        await until(() => starts === 2, "the second start");
        // The first answer is out before the second agent runs.
        running = 0;
        await wait(A_WHILE);
        assert.equal(w.exits, 0, "exited while the second mention was starting");
        gates[1].resolve();
        await poll;
        await wait(A_WHILE);
        assert.equal(w.exits, 0, "exited while an agent was running");
        running = 0;
        await until(() => w.exits === 1, "the restart");
        // The next worker reads the same messages.
        await chat.poll({ startFromMessage: async () => (starts += 1) });
        assert.equal(starts, 2);
      } finally {
        for (const gate of gates) gate.resolve();
        await poll;
        w.close();
      }
    });

    it("leaves one it has not picked up to the next worker, which starts it once", async () => {
      const chat = await chatWith(platform, ["m1"]);
      const w = await worker();
      const read = deferred();
      // This read never comes back. The worker is gone by then.
      void chat.poll({ [platform.read]: () => read.promise, startFromMessage: async () => assert.fail("old worker") });
      try {
        await w.restart();
        await until(() => w.exits === 1, "the restart");
        assert.deepEqual(await chat.seen(), []);
        let starts = 0;
        for (let i = 0; i < 2; i++) await chat.poll({ startFromMessage: async () => (starts += 1) });
        assert.equal(starts, 1);
      } finally {
        read.resolve([]);
        w.close();
      }
    });

    it("lets the restart go on after a start that failed", async () => {
      const chat = await chatWith(platform, ["m1"]);
      const w = await worker();
      try {
        await chat.poll({
          startFromMessage: async () => {
            throw new Error("no agent");
          },
        });
        await w.restart();
        await until(() => w.exits === 1, "the restart");
        let starts = 0;
        await chat.poll({ startFromMessage: async () => (starts += 1) });
        assert.equal(starts, 1);
      } finally {
        w.close();
      }
    });
  });
}

describe("other work and an idle restart", () => {
  it("waits for a message from the app that no chat has yet", async () => {
    const gate = deferred();
    let called = 0;
    const w = await worker({
      handlers: {
        messageAgent: async () => {
          called += 1;
          await gate.promise;
          return { ok: true };
        },
      },
    });
    try {
      const sent = w.post("/rpc", { method: "messageAgent", args: ["s1"] });
      await until(() => called === 1, "the message");
      await w.restart();
      await wait(A_WHILE);
      assert.equal(w.exits, 0);
      gate.resolve();
      assert.deepEqual(await sent, { ok: true, result: { ok: true } });
      await until(() => w.exits === 1, "the restart");
    } finally {
      gate.resolve();
      w.close();
    }
  });

  it("waits for a recording that is still being written down", async () => {
    const gate = deferred();
    let routed = 0;
    const desk = createVoiceDesk({
      now: () => Date.now(),
      transcribe: async () => {
        await gate.promise;
        return "what is due tomorrow";
      },
      route: async () => {
        routed += 1;
        return {};
      },
    });
    const w = await worker();
    try {
      await desk.recording({ email: "restart-voice@example.com", bytes: wavFromPcm(Buffer.alloc(3200, 1), 16000), mime: "audio/wav" });
      await w.restart();
      await wait(A_WHILE);
      assert.equal(w.exits, 0);
      gate.resolve();
      await until(() => w.exits === 1, "the restart");
      assert.equal(routed, 1);
    } finally {
      gate.resolve();
      w.close();
    }
  });

  it("waits for a thread that starts after its router's turn is over", async () => {
    const threadAgent = deferred();
    const answer = deferred();
    let creating = 0;
    let threadRuns = 0;
    const agent = () => ({
      agentId: `fake-${Math.random()}`,
      async send(_payload, opts) {
        if (opts.role === "router") {
          // The model's turn breaks off while the server still starts the thread.
          void opts.local.customTools.start_thread.execute({});
        } else {
          threadRuns += 1;
          await answer.promise;
        }
        return { cancel: async () => {}, async *stream() {}, wait: async () => { throw Object.assign(new Error("agent runtime unavailable"), { isRetryable: false }); } };
      },
      close() {},
      async [Symbol.asyncDispose]() {},
    });
    setLocalAgentFactoryForTests(async () => {
      creating += 1;
      await threadAgent.promise;
      return agent();
    });
    const id = "restart-gap-router";
    const router = {
      agent: agent(), email: YAN, workspace: "", status: "idle", createdAt: Date.now(), lastUsedAt: Date.now(), messages: [],
      turnQueue: [], uploads: [], uploadDirRel: join(ROOT, "uploads", id), historyRoot: ROOT, ephemeralPinned: false,
      role: "router", modelLock: "agent", threadSessionIds: [], teamsOrigin: { chat: "Example", chatId: "x", threadPreview: "- hi" },
    };
    installAgentSessionForTests(id, /** @type {any} */ (router));
    const w = await worker({ busy: busySessionCount });
    try {
      await messageAgent(id, YAN, "hi", [], { client: "teams" }, false, { person: "Yan" });
      await router.runPromise;
      assert.equal(creating, 1);
      assert.equal(busySessionCount(), 0, "no chat shows the work now");
      await w.restart();
      await wait(A_WHILE);
      assert.equal(w.exits, 0);
      threadAgent.resolve();
      await until(() => threadRuns === 1, "the thread");
      await wait(A_WHILE);
      assert.equal(w.exits, 0, "the thread is running");
      answer.resolve();
      await until(() => w.exits === 1, "the restart");
      assert.equal(threadRuns, 1);
    } finally {
      threadAgent.resolve();
      answer.resolve();
      w.close();
      setLocalAgentFactoryForTests(null);
      for (const sid of [id, ...router.threadSessionIds]) discardAgentSessionForTests(sid);
    }
  });
});
