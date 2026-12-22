/**
 * Single Hobby-plan-safe proxy for /dashboard Mac API calls.
 * Rewritten from /api/dashboard/* via vercel.json (one Serverless Function).
 */

const http = require("http");
const https = require("https");
const { mintHs256Jwt } = require("./_jwt");
const { readSession, getAuthSecret } = require("./_auth");

const ISSUER = "yanylevin-next";
const AUDIENCE = "yanylevin-mac-api";
const DEFAULT_MAC_API = "https://api.yanylevin.com";

const ALLOWED = new Set([
  "chat-log",
  "app-devices",
  "login-log",
  "agent-actions",
  "future-agents",
  "password-access",
  "brain",
  "brain-text",
  "brain-meta",
  "brain-rank",
]);

const BRAIN_PATHS = new Set(["brain", "brain-text", "brain-meta", "brain-rank"]);

/** /brain/ data is for the operator only. */
const BRAIN_EMAIL = "you@example.com";

function macApiBase() {
  const raw =
    process.env.MAC_API_BASE || process.env.YANYLEVIN_API_BASE || DEFAULT_MAC_API;
  return String(raw).replace(/\/$/, "");
}

function mintMacToken(secret, session) {
  return mintHs256Jwt({
    secret,
    email: session.email,
    name: session.name || session.email,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresInSec: 120,
  });
}

async function proxyMac(path, method, token) {
  const upstream = await fetch(`${macApiBase()}/api/${path}`, {
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: method === "POST" ? "{}" : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await upstream.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      status: 502,
      data: {
        ok: false,
        error: `Mac API returned non-JSON (${upstream.status}): ${text.slice(0, 180)}`,
      },
    };
  }
  return { status: upstream.status, data };
}

/**
 * Brain snapshots are megabytes, so they pass through as the Mac sent them: already compressed, never parsed here.
 * fetch() would unpack the body, so this uses http(s) directly. The browser may keep its own copy but must ask before
 * using it, and Vary: Cookie keeps that copy from answering once the sign-in is gone.
 */
function relayBrain(path, token, req, res) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${macApiBase()}/api/${path}`);
    const br = /\bbr\b/.test(String(req.headers["accept-encoding"] || ""));
    const headers = {
      Accept: "application/json",
      "Accept-Encoding": br ? "br" : "identity",
      Authorization: `Bearer ${token}`,
    };
    if (req.headers["if-none-match"]) headers["If-None-Match"] = req.headers["if-none-match"];
    const upstream = (url.protocol === "http:" ? http : https).request(
      url,
      { headers, signal: AbortSignal.timeout(30_000) },
      (mac) => {
        const type = String(mac.headers["content-type"] || "");
        if (mac.statusCode !== 304 && !type.includes("application/json")) {
          mac.resume();
          reject(new Error(`Mac API returned non-JSON (${mac.statusCode})`));
          return;
        }
        res.status(mac.statusCode);
        if (mac.statusCode === 200 || mac.statusCode === 304) {
          res.setHeader("Cache-Control", "private, no-cache");
          res.setHeader("Vary", "Cookie, Accept-Encoding");
          if (mac.headers.etag) res.setHeader("ETag", mac.headers.etag);
        }
        if (type) res.setHeader("Content-Type", type);
        if (mac.headers["content-encoding"]) res.setHeader("Content-Encoding", mac.headers["content-encoding"]);
        mac.on("error", (err) => { res.destroy(err); resolve(); });
        res.on("close", resolve);
        mac.pipe(res);
      },
    );
    upstream.on("error", reject);
    upstream.end();
  });
}

module.exports = async function handler(req, res) {
  try {
    const path = String(req.query.p || "")
      .replace(/^\/+|\/+$/g, "")
      .split("/")[0];

    if (!ALLOWED.has(path)) {
      res.status(404).json({ ok: false, error: "not found" });
      return;
    }

    if (
      path === "chat-log" ||
      path === "app-devices" ||
      path === "agent-actions" ||
      path === "future-agents" ||
      path === "password-access" ||
      BRAIN_PATHS.has(path)
    ) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        res.status(405).json({ ok: false, error: "method not allowed" });
        return;
      }
    } else if (req.method !== "GET" && req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      res.status(405).json({ ok: false, error: "method not allowed" });
      return;
    }

    res.setHeader("Cache-Control", "no-store");

    const secret = getAuthSecret();
    if (!secret) {
      res.status(503).json({
        ok: false,
        error: "AUTH_SECRET not configured",
      });
      return;
    }

    const session = readSession(req);
    if (!session) {
      res.status(401).json({ ok: false, error: "unauthorized" });
      return;
    }

    if (
      (path === "chat-log" || req.method === "GET") &&
      session.access !== "full"
    ) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }

    if ((BRAIN_PATHS.has(path) || path === "password-access") && String(session.email || "").toLowerCase() !== BRAIN_EMAIL) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }

    const token = mintMacToken(secret, session);
    if (BRAIN_PATHS.has(path)) {
      await relayBrain(path, token, req, res);
      return;
    }
    const { status, data } = await proxyMac(path, req.method, token);
    res.status(status).json(data);
  } catch (err) {
    console.error("[api/dashboard-api]", err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : "dashboard proxy failed",
    });
  }
};
