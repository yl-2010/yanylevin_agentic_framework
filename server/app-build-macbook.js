/**
 * Runs on the MacBook. Xcode there posts installs to this process, and this
 * process tells the Studio which source fingerprint that Xcode is building.
 * LaunchAgent keeps it up across restarts and sleep.
 */

import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { appBuildTokenPath } from "./app-devices.js";
import { repoRoot, sourceFingerprint } from "./app-build-stamp.js";

const PORT = 3016;
const API = (process.env.APP_BUILD_API || "https://api.yanylevin.com").replace(/\/$/, "");
const HOST = hostname().replace(/\.local$/, "");

function refuseStudio() {
  if (/studio/i.test(hostname())) {
    console.error("This listener runs on the MacBook, not the Studio.");
    process.exit(1);
  }
}

function isLoopback(addr) {
  const raw = String(addr || "").trim().toLowerCase();
  return raw === "127.0.0.1" || raw === "::1" || raw === "::ffff:127.0.0.1";
}

async function token() {
  const text = (await readFile(appBuildTokenPath(), "utf8")).trim();
  if (text.length < 32) throw new Error("app build token is missing");
  return text;
}

async function post(pathname, body) {
  const res = await fetch(`${API}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${await token()}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${pathname} ${res.status} ${text.slice(0, 160)}`);
  }
}

let last = { ios: "", watch: "", sentAt: 0 };

export async function publishSource({ force = false, root = repoRoot() } = {}) {
  const [ios, watch] = await Promise.all([
    sourceFingerprint(root, "ios"),
    sourceFingerprint(root, "watch"),
  ]);
  const changed = ios !== last.ios || watch !== last.watch;
  if (!force && !changed && Date.now() - last.sentAt < 60_000) return false;
  await post("/api/home/app-source", { ios, watch, host: HOST });
  last = { ios, watch, sentAt: Date.now() };
  if (changed) console.log("[app-build] source updated");
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function startInstallServer() {
  const server = http.createServer(async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST" || req.url !== "/app-build") {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readBody(req);
      await post("/api/home/app-build", body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[app-build] ${message}`);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    }
  });
  server.listen(PORT, "127.0.0.1");
  return server;
}

export async function macbookLoop({ once = false } = {}) {
  refuseStudio();
  const server = startInstallServer();
  try {
    do {
      try {
        await publishSource();
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
      }
      if (!once) await new Promise((resolve) => setTimeout(resolve, 5000));
    } while (!once);
  } finally {
    if (once) server.close();
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  macbookLoop().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
