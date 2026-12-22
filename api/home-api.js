/**
 * Single Hobby-plan-safe proxy for all /home Mac API calls.
 * Rewritten from /api/home/* via vercel.json (one Serverless Function).
 */

const { mintHs256Jwt } = require("./_jwt");
const { readSession, getAuthSecret } = require("./_auth");
const { sendNotesGate } = require("./_notes-gate");

const ISSUER = "yanylevin-next";
const AUDIENCE = "yanylevin-mac-api";
const DEFAULT_MAC_API = "https://api.yanylevin.com";

function macApiBase() {
  const raw =
    process.env.MAC_API_BASE || process.env.YANYLEVIN_API_BASE || DEFAULT_MAC_API;
  return String(raw).replace(/\/$/, "");
}

/** Max JSON body for Personal Agent messages with base64 attachments (~4.5MB Vercel limit). */
const MAX_JSON_BODY = 4_500_000;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      resolve(req.body);
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BODY) {
        reject(new Error("body too large (max ~4.5MB with attachments)"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {{ method: string, path: string, body?: object|null, timeoutMs?: number, sse?: boolean, binary?: boolean }} opts
 */
async function forwardHome(req, res, opts) {
  res.setHeader("Cache-Control", "no-store");

  const secret = getAuthSecret();
  if (!secret) {
    res.status(503).json({ ok: false, error: "AUTH_SECRET not configured" });
    return;
  }

  const session = readSession(req);
  if (!session) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return;
  }
  if (!opts.allowAnySession && session.access !== "full") {
    res.status(403).json({ ok: false, error: "forbidden" });
    return;
  }

  const token = mintHs256Jwt({
    secret,
    email: session.email,
    name: session.name || session.email,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresInSec: 120,
  });

  const url = `${macApiBase()}${opts.path}`;
  /** @type {Record<string, string>} */
  const headers = {
    Accept: opts.binary
      ? "*/*"
      : opts.sse
        ? "text/event-stream"
        : "application/json",
    Authorization: `Bearer ${token}`,
  };

  /** @type {RequestInit} */
  const init = {
    method: opts.method,
    headers,
    signal: AbortSignal.timeout(opts.timeoutMs || 120_000),
  };

  if (opts.body != null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }

  if (opts.binary) {
    const upstream = await fetch(url, init);
    if (!upstream.body) {
      const text = await upstream.text().catch(() => "");
      res.status(upstream.status || 502).json({
        ok: false,
        error: text.slice(0, 240) || `Mac file failed (${upstream.status})`,
      });
      return;
    }

    const type = upstream.headers.get("Content-Type");
    const disposition = upstream.headers.get("Content-Disposition");
    const length = upstream.headers.get("Content-Length");
    const cache = upstream.headers.get("Cache-Control");
    if (type) res.setHeader("Content-Type", type);
    if (disposition) res.setHeader("Content-Disposition", disposition);
    if (length) res.setHeader("Content-Length", length);
    if (cache) res.setHeader("Cache-Control", cache);
    res.status(upstream.status);

    const reader = upstream.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch (err) {
      console.error("[home-api file]", err);
    } finally {
      res.end();
    }
    return;
  }

  if (opts.sse) {
    const upstream = await fetch(url, init);
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => "");
      res.status(upstream.status || 502).json({
        ok: false,
        error: text.slice(0, 240) || `Mac SSE failed (${upstream.status})`,
      });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-store, no-cache");
    res.setHeader("Connection", "keep-alive");
    res.status(200);

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
    } catch (err) {
      console.error("[home-api sse]", err);
    } finally {
      res.end();
    }
    return;
  }

  const upstream = await fetch(url, init);
  const text = await upstream.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    res.status(502).json({
      ok: false,
      error: `Mac API returned non-JSON (${upstream.status}): ${text.slice(0, 180)}`,
    });
    return;
  }
  res.status(upstream.status).json(data);
}

/** Normalize rewrite path: "data", "events", "todo/done", "agent/start", … */
function routePath(req) {
  const raw = req.query?.p;
  if (Array.isArray(raw)) return String(raw[0] || "").replace(/^\/+|\/+$/g, "");
  if (typeof raw === "string") return raw.replace(/^\/+|\/+$/g, "");
  return "";
}

module.exports = async function handler(req, res) {
  try {
    const route = routePath(req);
    const method = req.method || "GET";


    if (route === "notes-gate") {
      await sendNotesGate(req, res);
      return;
    }
    if (route === "data") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      await forwardHome(req, res, {
        method: "GET",
        path: "/api/home/data",
        timeoutMs: 30_000,
      });
      return;
    }

    if (route === "events") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      await forwardHome(req, res, {
        method: "GET",
        path: "/api/home/events",
        timeoutMs: 290_000,
        sse: true,
      });
      return;
    }

    if (route === "file") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const q = new URLSearchParams();
      for (const key of ["scope", "name", "id", "classId", "projectId", "source", "path", "rel"]) {
        const raw = req.query?.[key];
        const val = Array.isArray(raw) ? raw[0] : raw;
        if (val != null && String(val).trim() !== "") q.set(key, String(val));
      }
      const qs = q.toString();
      await forwardHome(req, res, {
        method: "GET",
        path: `/api/home/file${qs ? `?${qs}` : ""}`,
        timeoutMs: 120_000,
        binary: true,
      });
      return;
    }

    const projectOpened = /^project\/([^/]+)\/opened$/.exec(route);
    if (projectOpened) {
      if (method !== "POST" && method !== "PATCH") {
        res.setHeader("Allow", "POST, PATCH");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      await forwardHome(req, res, {
        method: "POST",
        path: `/api/home/project/${encodeURIComponent(projectOpened[1])}/opened`,
        body: {},
        timeoutMs: 15_000,
      });
      return;
    }

    if (route === "todo/done") {
      if (method !== "PATCH" && method !== "POST") {
        res.setHeader("Allow", "PATCH, POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const id = String(req.query?.id || "").trim();
      if (!id) {
        res.status(400).json({ ok: false, error: "id required" });
        return;
      }
      const body = await readJsonBody(req);
      const classId = String(
        body?.classId || req.query?.classId || ""
      ).trim();
      const qs = classId
        ? `?classId=${encodeURIComponent(classId)}`
        : "";
      await forwardHome(req, res, {
        method: "PATCH",
        path: `/api/home/todo/${encodeURIComponent(id)}/done${qs}`,
        body: {
          done: Boolean(body?.done),
          ...(classId ? { classId } : {}),
        },
        timeoutMs: 30_000,
      });
      return;
    }

    if (route === "agent/file") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const q = new URLSearchParams();
      for (const key of ["sessionId", "name"]) {
        const raw = req.query?.[key];
        const val = Array.isArray(raw) ? raw[0] : raw;
        if (val != null && String(val).trim() !== "") q.set(key, String(val));
      }
      const qs = q.toString();
      await forwardHome(req, res, {
        method: "GET",
        path: `/api/home/agent/file${qs ? `?${qs}` : ""}`,
        timeoutMs: 120_000,
        binary: true,
      });
      return;
    }

    if (route === "agent/start") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/agent/start",
        body: body?.modelChoice ? { modelChoice: body.modelChoice } : {},
        timeoutMs: 120_000,
      });
      return;
    }

    if (route === "agent/message") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      /** @type {Record<string, unknown>} */
      const forwardBody = {
        sessionId: body?.sessionId,
        message: body?.message,
      };
      if (Array.isArray(body?.attachments)) {
        forwardBody.attachments = body.attachments;
      }
      if (body?.uiContext && typeof body.uiContext === "object") {
        forwardBody.uiContext = body.uiContext;
      }
      if (body?.interrupt === true || body?.interrupt === "true") {
        forwardBody.interrupt = true;
      }
      if (body?.modelChoice && typeof body.modelChoice === "object") {
        forwardBody.modelChoice = body.modelChoice;
      }
      if (body?.retry) forwardBody.retry = String(body.retry);
      // Agent run is async on Mac; this only stages + returns 202.
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/agent/message",
        body: forwardBody,
        timeoutMs: 120_000,
      });
      return;
    }

    if (route === "agent/interrupt-queued") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/agent/interrupt-queued",
        body: {
          sessionId: body?.sessionId,
          queueId: body?.queueId,
        },
        timeoutMs: 120_000,
      });
      return;
    }

    if (route === "agent/state") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const sessionId = String(req.query?.sessionId || "").trim();
      const qs = sessionId
        ? `?sessionId=${encodeURIComponent(sessionId)}`
        : "";
      await forwardHome(req, res, {
        method: "GET",
        path: `/api/home/agent/state${qs}`,
        timeoutMs: 15_000,
      });
      return;
    }

    if (route === "agent/model-options") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const sessionId = String(req.query?.sessionId || "").trim();
      const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
      await forwardHome(req, res, {
        method: "GET",
        path: `/api/home/agent/model-options${qs}`,
        timeoutMs: 15_000,
      });
      return;
    }

    if (route === "agent/active") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      await forwardHome(req, res, {
        method: "GET",
        path: "/api/home/agent/active",
        timeoutMs: 15_000,
      });
      return;
    }

    if (route === "agent/running") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      await forwardHome(req, res, {
        method: "GET",
        path: "/api/home/agent/running",
        timeoutMs: 15_000,
      });
      return;
    }

    if (route === "agent/chats") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      await forwardHome(req, res, {
        method: "GET",
        path: "/api/home/agent/chats",
        timeoutMs: 30_000,
      });
      return;
    }

    if (route === "agent/resume") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/agent/resume",
        body: { sessionId: body?.sessionId },
        timeoutMs: 120_000,
      });
      return;
    }

    if (route === "agent/read") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/agent/read",
        body: { sessionId: body?.sessionId },
        timeoutMs: 15_000,
      });
      return;
    }

    if (route === "quiz-attempt") {
      if (method !== "GET" && method !== "POST") {
        res.setHeader("Allow", "GET, POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      if (method === "GET") {
        const raw = req.query?.quiz;
        const quiz = Array.isArray(raw) ? raw[0] : raw;
        const id = String(quiz || "");
        await forwardHome(req, res, {
          method: "GET",
          path: `/api/home/quiz-attempt?quiz=${encodeURIComponent(id)}`,
          timeoutMs: 15_000,
          allowAnySession: true,
        });
        return;
      }
      const body = await readJsonBody(req);
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/quiz-attempt",
        body: {
          quizId: body?.quizId,
          answers: body?.answers,
          done: body?.done,
        },
        timeoutMs: 15_000,
        allowAnySession: true,
      });
      return;
    }

    if (route === "agent/stop") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      await forwardHome(req, res, {
        method: "POST",
        path: "/api/home/agent/stop",
        body: { sessionId: body?.sessionId },
        timeoutMs: 30_000,
      });
      return;
    }

    res.status(404).json({ ok: false, error: "not found" });
  } catch (err) {
    console.error("[api/home-api]", err);
    if (!res.headersSent) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : "home proxy failed",
      });
    }
  }
};

module.exports.config = {
  api: {
    responseLimit: false,
    bodyParser: false,
  },
  maxDuration: 300,
};
