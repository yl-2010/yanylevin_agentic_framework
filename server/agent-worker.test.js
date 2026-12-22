import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createAgentWorkerServer } from "./agent-worker.js";
import {
  callAgentWorker,
  drainSseBuffer,
  startAgentWorkerBridge,
} from "./agent-worker-client.js";
import { wavFromPcm } from "./voice-agent.js";

/** Fake worker: sessions live here, like personal-agent.js does in the real one. */
function fakeWorker() {
  /** @type {Set<Function>} */
  const taps = new Set();
  const sessions = new Map([["s1", { status: "running", workingLabel: "Working" }]]);
  const handlers = {
    getRunningAgents: async () => ({
      ok: true,
      sessions: [...sessions].map(([sessionId, s]) => ({ sessionId, ...s })),
    }),
    getAgentState: (sid) => {
      const s = sessions.get(sid);
      if (!s) {
        const err = new Error("session not found");
        err.status = 404;
        throw err;
      }
      return { ok: true, sessionId: sid, ...s };
    },
  };
  const notify = (email, event, data) => {
    for (const fn of taps) fn(email, event, data);
  };
  const { server } = createAgentWorkerServer({
    handlers,
    onNotify: (fn) => {
      taps.add(fn);
      return () => taps.delete(fn);
    },
    heartbeatMs: 50,
  });
  return { server, notify, sessions };
}

async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

describe("agent worker rpc", () => {
  it("returns results and keeps the handler's error status", async () => {
    const { server } = fakeWorker();
    const baseUrl = await listen(server);
    try {
      const running = await callAgentWorker("getRunningAgents", ["a@b.c"], {
        baseUrl,
        fetchImpl: fetch,
      });
      assert.equal(running.sessions[0].status, "running");
      await assert.rejects(
        callAgentWorker("getAgentState", ["nope", "a@b.c"], { baseUrl, fetchImpl: fetch }),
        (err) => err.status === 404 && /session not found/.test(err.message)
      );
    } finally {
      server.close();
    }
  });

  it("carries a model refusal to the client, and no other error code", async () => {
    const errors = {
      s1: { status: 429, code: "model_limit", model: "opus", resetAt: "2026-12-22T08:00:00.000Z", path: "/secret" },
      s2: { status: 500, code: "ENOENT", model: "opus" },
    };
    const { server } = createAgentWorkerServer({
      handlers: {
        messageAgent: async (sid) => {
          throw Object.assign(new Error("no"), errors[sid]);
        },
      },
      onNotify: () => () => {},
    });
    const baseUrl = await listen(server);
    const send = (sid) =>
      callAgentWorker("messageAgent", [sid], { baseUrl, fetchImpl: fetch }).then(assert.fail, (err) => ({
        status: err.status,
        code: err.code,
        model: err.model,
        resetAt: err.resetAt,
        path: err.path,
      }));
    try {
      const { path, ...shown } = errors.s1;
      assert.deepEqual(await send("s1"), { ...shown, path: undefined });
      assert.deepEqual(await send("s2"), {
        status: 500,
        code: undefined,
        model: undefined,
        resetAt: undefined,
        path: undefined,
      });
    } finally {
      server.close();
    }
  });

  it("answers 503, never 404, while the worker is down", async () => {
    await assert.rejects(
      callAgentWorker("getAgentState", ["s1", "a@b.c"], {
        baseUrl: "http://127.0.0.1:9",
        fetchImpl: fetch,
      }),
      (err) => err.status === 503
    );
  });

  it("rejects methods outside the allowlist", async () => {
    await assert.rejects(callAgentWorker("disposeSession", []), /not allowed/);
  });

  it("returns the 24 kHz voice wav as bytes the audio route can send", async () => {
    const pcm = Buffer.alloc(480);
    for (let i = 0; i < pcm.length; i += 2) {
      pcm.writeInt16LE((i * 17) % 2000 - 1000, i);
    }
    const wav = wavFromPcm(pcm, 24000);
    const { server } = createAgentWorkerServer({
      handlers: {
        voiceAudio: async () => ({
          ok: true,
          mime: "audio/wav",
          sampleRate: 24000,
          bytes: wav,
        }),
      },
      onNotify: () => () => {},
    });
    const baseUrl = await listen(server);
    try {
      const result = await callAgentWorker("voiceAudio", ["yan@x.com", "reply-1"], {
        baseUrl,
        fetchImpl: fetch,
      });
      assert.equal(Buffer.isBuffer(result.bytes), true);
      assert.equal(result.bytes.equals(wav), true);
      assert.equal(result.bytes.readUInt32LE(24), 24000);
      assert.equal(result.sampleRate, 24000);
      assert.equal(result.mime, "audio/wav");
      // Same check as sendVoiceAudio. A JSON Buffer shell has no length and 404s.
      assert.ok(result.bytes.length > 44);
    } finally {
      server.close();
    }
  });
});

describe("agent worker event bridge", () => {
  it("parses SSE blocks and keeps the partial tail", () => {
    const seen = [];
    const rest = drainSseBuffer(
      'event: notify\ndata: {"a":1}\n\n: ping\n\nevent: notify\ndata: {"b"',
      (e, d) => seen.push([e, d])
    );
    assert.deepEqual(seen, [["notify", '{"a":1}']]);
    assert.equal(rest, 'event: notify\ndata: {"b"');
  });

  it("forwards status events and re-attaches after an API restart", async () => {
    const worker = fakeWorker();
    const baseUrl = await listen(worker.server);
    const got = [];
    const notify = (email, event, data) => got.push({ email, event, data });

    let bridge = startAgentWorkerBridge({ baseUrl, notify, retryMs: 50 });
    try {
      await waitFor(() => bridge.connected());
      worker.notify("yan@x.com", "change", { source: "agent", sessionId: "s1", status: "running" });
      await waitFor(() => got.length === 1);
      assert.equal(got[0].data.status, "running");

      // API process dies; the run keeps going in the worker.
      bridge.close();
      worker.notify("yan@x.com", "change", { source: "agent", sessionId: "s1", workingLabel: "Reading" });

      // New API process: state is still there and new events flow.
      bridge = startAgentWorkerBridge({ baseUrl, notify, retryMs: 50 });
      await waitFor(() => bridge.connected());
      const running = await callAgentWorker("getRunningAgents", ["yan@x.com"], {
        baseUrl,
        fetchImpl: fetch,
      });
      assert.deepEqual(running.sessions, [
        { sessionId: "s1", status: "running", workingLabel: "Working" },
      ]);
      worker.sessions.get("s1").status = "idle";
      worker.notify("yan@x.com", "change", { source: "agent", sessionId: "s1", status: "idle" });
      await waitFor(() => got.some((g) => g.data.status === "idle"));
    } finally {
      bridge.close();
      worker.server.closeAllConnections?.();
      worker.server.close();
    }
  });

  it("reconnects when the worker itself restarts", async () => {
    let worker = fakeWorker();
    const baseUrl = await listen(worker.server);
    const port = Number(new URL(baseUrl).port);
    const got = [];
    const bridge = startAgentWorkerBridge({
      baseUrl,
      notify: (email, event, data) => got.push(data),
      retryMs: 50,
    });
    try {
      await waitFor(() => bridge.connected());
      worker.server.closeAllConnections();
      worker.server.close();
      await waitFor(() => !bridge.connected());
      worker = fakeWorker();
      await listen(worker.server, port);
      await waitFor(() => bridge.connected());
      worker.notify("yan@x.com", "change", { status: "running" });
      await waitFor(() => got.length === 1);
    } finally {
      bridge.close();
      worker.server.closeAllConnections?.();
      worker.server.close();
    }
  });
});

describe("agent worker restart-when-idle", () => {
  it("waits for running chats to finish, then exits", async () => {
    let busy = 1;
    let exited = 0;
    const { server } = createAgentWorkerServer({
      handlers: {},
      onNotify: () => () => {},
      busy: () => busy,
      exit: () => {
        exited += 1;
      },
      idlePollMs: 20,
    });
    const baseUrl = await listen(server);
    try {
      const res = await fetch(`${baseUrl}/restart-when-idle`, { method: "POST" });
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.busySessions, 1);
      const health = await (await fetch(`${baseUrl}/health`)).json();
      assert.equal(health.restartPending, true);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(exited, 0);
      busy = 0;
      await waitFor(() => exited === 1);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(exited, 1);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});
