/**
 * Long-lived Personal Agent worker. Owns the agents, sessions, turn
 * queues, channel replies, the @agent mention pollers, and the future-agent
 * scheduler. The Express API (index.js) proxies to it over loopback HTTP, so
 * `launchctl kickstart -k com.personalagent.server` no longer kills running turns.
 *
 *   POST /rpc     { method, args } -> personal-agent.js export
 *   GET  /events  SSE of every notifyHomeClients call in this process
 *   GET  /health
 *   POST /restart-when-idle  exit once no chat is running, queued, or about to
 *                            start; launchd (KeepAlive) starts the new code. An
 *                            agent can ask for this mid-turn: its own turn
 *                            finishes first.
 *
 * Run: node --env-file=.env agent-worker.js (LaunchAgent com.personalagent.agent-worker).
 */

import http from "node:http";
import { fileURLToPath } from "node:url";
import {
  AGENT_WORKER_HOST,
  AGENT_WORKER_METHODS,
  AGENT_WORKER_PORT,
  publicErrorFields,
} from "./agent-worker-protocol.js";
import { markAgentWorkerProcess } from "./calling-thread.js";
import { holdingRestart, restartHolds } from "./restart-hold.js";

markAgentWorkerProcess();

const STARTED_AT = new Date().toISOString();
/** How long the port may wait for the turns a dead worker left. */
const RECOVER_FIRST_MS = 3000;

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/** @param {import("node:http").IncomingMessage} req */
async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

/**
 * @param {{
 *   handlers: Record<string, (...args: any[]) => unknown>,
 *   onNotify: (fn: (email: string, event: string, data: object) => void) => () => void,
 *   heartbeatMs?: number,
 *   busy?: () => number,
 *   exit?: () => void,
 *   idlePollMs?: number,
 * }} opts
 */
export function createAgentWorkerServer({
  handlers,
  onNotify,
  heartbeatMs = 15_000,
  busy = () => 0,
  exit = () => process.exit(0),
  idlePollMs = 2000,
}) {
  /** @type {Set<import("node:http").ServerResponse>} */
  const streams = new Set();

  onNotify((email, event, data) => {
    if (!streams.size) return;
    const line = `event: notify\ndata: ${JSON.stringify({ email, event, data })}\n\n`;
    for (const res of streams) {
      try {
        res.write(line);
      } catch {
        /* closed */
      }
    }
  });

  /** @type {ReturnType<typeof setInterval>|null} */
  let restartTimer = null;
  let restartRequestedAt = "";
  /** What a restart waits for. The exit is in the same tick as this check. */
  const working = () => busy() + restartHolds();

  function requestRestartWhenIdle() {
    if (restartTimer) return;
    restartRequestedAt = new Date().toISOString();
    console.log("[agent-worker] restart requested; exiting once idle");
    const check = () => {
      if (working() > 0) return;
      if (restartTimer) clearInterval(restartTimer);
      restartTimer = null;
      console.log("[agent-worker] idle; exiting for restart");
      exit();
    };
    restartTimer = setInterval(check, idlePollMs);
    // Let the HTTP reply go out before a no-op exit.
    setTimeout(check, 50);
  }

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url || "/", "http://localhost").pathname;
    try {
      if (req.method === "GET" && path === "/health") {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          startedAt: STARTED_AT,
          streams: streams.size,
          restartPending: Boolean(restartTimer),
          ...(restartRequestedAt ? { restartRequestedAt } : {}),
          busySessions: working(),
        });
      }
      if (req.method === "GET" && path === "/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        res.write(
          `event: hello\ndata: ${JSON.stringify({ pid: process.pid, startedAt: STARTED_AT })}\n\n`
        );
        streams.add(res);
        const beat = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), heartbeatMs);
        beat.unref?.();
        const drop = () => {
          clearInterval(beat);
          streams.delete(res);
        };
        req.on("close", drop);
        res.on("close", drop);
        return;
      }
      if (req.method === "POST" && path === "/restart-when-idle") {
        requestRestartWhenIdle();
        return sendJson(res, 200, { ok: true, busySessions: working() });
      }
      if (req.method === "POST" && path === "/rpc") {
        const body = await readJson(req);
        const method = String(body?.method || "");
        const args = Array.isArray(body?.args) ? body.args : [];
        const fn = AGENT_WORKER_METHODS.includes(method) ? handlers[method] : null;
        if (typeof fn !== "function") {
          return sendJson(res, 404, { ok: false, error: `unknown method ${method}` });
        }
        try {
          const result = await holdingRestart((hold) => {
            hold();
            return fn(...args);
          });
          return sendJson(res, 200, { ok: true, result: result ?? null });
        } catch (err) {
          const e = /** @type {{ status?: number, message?: string }} */ (err || {});
          return sendJson(res, 200, {
            ok: false,
            status: Number(e.status) || 500,
            error: e.message || String(err),
            ...publicErrorFields(err),
          });
        }
      }
      return sendJson(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      console.error("[agent-worker]", err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "failed" });
      }
    }
  });

  return { server, streams, requestRestartWhenIdle };
}

async function main() {
  const agent = await import("./personal-agent.js");
  const { onHomeNotify } = await import("./home-events.js");
  /** @type {Record<string, (...args: any[]) => unknown>} */
  const handlers = {};
  for (const name of AGENT_WORKER_METHODS) {
    const fn = /** @type {Record<string, unknown>} */ (agent)[name];
    if (typeof fn === "function") handlers[name] = /** @type {any} */ (fn);
  }
  const { server } = createAgentWorkerServer({
    handlers,
    onNotify: onHomeNotify,
    busy: () => agent.busySessionCount(),
  });
  // AGENT_WORKER_SCHEDULERS=0: test copy, no pollers or future agents.
  const schedulers = String(process.env.AGENT_WORKER_SCHEDULERS || "1") !== "0";
  // Read before the port opens. A message sent from here on is not a lost one.
  const lost = schedulers
    ? await agent.lostAppTurns().catch((err) => {
        console.error("[agent-worker] lost app turns", err);
        return new Map();
      })
    : new Map();
  /** Mentions it was charged for and did not finish. Each resume below takes its own. */
  const charges = schedulers
    ? await agent.lostMentionCharges().catch((err) => {
        console.error("[agent-worker] lost mentions", err);
        return [];
      })
    : [];
  // First of all, so a chat whose reply goes on shows it from the first read.
  // OneDrive can be slow, and the port does not wait for that.
  const recovered = agent.recoverOpenTurns().catch((err) => {
    console.error("[agent-worker] recover", err);
  });
  await Promise.race([recovered, new Promise((resolve) => setTimeout(resolve, RECOVER_FIRST_MS))]);
  server.on("error", (err) => {
    console.error("[agent-worker] listen failed", err);
    process.exit(1);
  });
  server.listen(AGENT_WORKER_PORT, AGENT_WORKER_HOST, async () => {
    console.log(
      `[agent-worker] listening on http://${AGENT_WORKER_HOST}:${AGENT_WORKER_PORT} pid=${process.pid}`
    );
    if (!schedulers) return;
    // These start turns too, and leave a chat alone that has one.
    await recovered;
    // First, so a chat whose subagents are still at work shows it right away.
    const watches = agent.resumeDelegatedWatches({ charges }).catch((err) => {
      console.error("[agent-worker] delegate watch", err);
    });
    const [
      { startIMessageAgentMentionScheduler },
      { startTikTokAgentMentionScheduler },
      { startInstagramAgentMentionScheduler },
      { startTeamsAgentMentionScheduler },
    ] = await Promise.all([
      import("./imessage-agent-mentions.js"),
      import("./tiktok-agent-mentions.js"),
      import("./instagram-agent-mentions.js"),
      import("./teams-agent-mentions.js"),
    ]);
    startIMessageAgentMentionScheduler();
    startTikTokAgentMentionScheduler();
    startInstagramAgentMentionScheduler();
    startTeamsAgentMentionScheduler();
    agent.startFutureAgentScheduler();
    // A kill mid-turn leaves the user line on disk and the mention already
    // marked seen. The poller will not ask again.
    const resumed = agent.resumeUnansweredChannelThreads({ lost, charges }).catch((err) => {
      console.error("[agent-worker] resume unanswered", err);
    });
    // Nobody took the rest, so they come back unless their chat got an answer.
    Promise.all([watches, resumed])
      .then(() => agent.settleLostMentions(charges))
      .catch((err) => {
        console.error("[agent-worker] settle lost mentions", err);
      });
    import("./t3-runtime.js")
      .then((t3) => t3.hostAgentTools())
      .then((hosted) => {
        if (hosted) console.log("[agent-worker] agent tools hosted", JSON.stringify(hosted));
      })
      .catch((err) => {
        console.error("[agent-worker] agent tools host failed", err instanceof Error ? err.message : err);
      });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // One stray rejection must not take every running chat down with it.
  process.on("unhandledRejection", (reason) => {
    console.error("[agent-worker] unhandled rejection", reason);
  });
  main().catch((err) => {
    console.error("[agent-worker] fatal", err);
    process.exit(1);
  });
}
