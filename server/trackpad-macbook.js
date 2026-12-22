/**
 * Runs on the MacBook. Heartbeats the Studio, pulls a file, plays it on the
 * built-in trackpad. LaunchAgent keeps this up across restarts.
 */

import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";

const RELAY = (process.env.TRACKPAD_RELAY_URL || "https://api.yanylevin.com").replace(/\/$/, "");
const HOME = path.join(homedir(), ".yanylevin", "trackpad-speak");
const TOKEN_FILE = path.join(HOME, "relay", "token");
const BINARY = path.join(HOME, "trackpad-speak");
const INBOX = path.join(HOME, "inbox");

function refuseStudio() {
  if (/studio/i.test(hostname())) {
    console.error("This listener runs on the MacBook, not the Studio.");
    process.exit(1);
  }
}

async function token() {
  return (await readFile(TOKEN_FILE, "utf8")).trim();
}

async function authed(pathname, opts = {}) {
  const headers = { authorization: `Bearer ${await token()}`, ...(opts.headers || {}) };
  return fetch(`${RELAY}${pathname}`, { ...opts, headers });
}

async function heartbeat() {
  const res = await authed("/api/trackpad-relay/heartbeat", { method: "POST" });
  if (!res.ok) throw new Error(`heartbeat ${res.status}`);
}

function play(args) {
  return new Promise((resolve) => {
    const child = spawn(BINARY, ["--device", "builtin", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (buf) => {
      stdout += buf;
    });
    child.stderr.on("data", (buf) => {
      stderr += buf;
    });
    child.on("error", (err) => resolve({ code: 1, stdout: "", stderr: err.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseTone(header) {
  const parts = String(header || "").split(",");
  if (parts.length !== 3) return null;
  const hz = Number(parts[0]);
  const ms = Number(parts[1]);
  const level = Number(parts[2]);
  if (![hz, ms, level].every((n) => Number.isFinite(n))) return null;
  if (hz < 20 || hz > 20000 || ms < 1 || ms > 600000 || level < 0 || level > 1) return null;
  return { hz: String(hz), ms: String(ms), level: String(level) };
}

function maxSec(header) {
  const n = Number(header);
  if (!Number.isFinite(n) || n <= 0 || n > 600) return "";
  return String(n);
}

async function ack(id, ok, error, result) {
  await authed("/api/trackpad-relay/ack", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id,
      ok,
      error: String(error || "").slice(0, 300),
      result: String(result || "").slice(0, 500),
    }),
  });
}

async function take() {
  const res = await authed("/api/trackpad-relay/next");
  if (res.status === 204) return;
  if (!res.ok) throw new Error(`next ${res.status}`);
  const id = res.headers.get("x-trackpad-job") || "";
  const cap = maxSec(res.headers.get("x-trackpad-max-sec"));
  if (!/^[a-f0-9]{16}$/.test(id) || !cap) {
    if (id) await ack(id, false, "Bad job from the Studio.", "");
    return;
  }
  const tone = parseTone(res.headers.get("x-trackpad-tone"));
  let result;
  if (res.headers.get("x-trackpad-tone")) {
    if (!tone) {
      await ack(id, false, "Bad tone from the Studio.", "");
      return;
    }
    result = await play(["--max-sec", cap, "tone", "--hz", tone.hz, "--ms", tone.ms, "--level", tone.level]);
  } else {
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) {
      await ack(id, false, "Empty or oversized audio.", "");
      return;
    }
    await mkdir(INBOX, { recursive: true, mode: 0o700 });
    const dest = path.join(INBOX, `${id}.wav`);
    await writeFile(dest, bytes, { mode: 0o600 });
    result = await play(["--max-sec", cap, "file", dest]);
  }
  const line = String(result.stdout || "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  await ack(id, result.code === 0, result.stderr, line || "");
}

export async function macbookLoop({ once = false } = {}) {
  refuseStudio();
  const beat = setInterval(() => {
    heartbeat().catch(() => {});
  }, 4000);
  if (typeof beat.unref === "function") beat.unref();
  try {
    do {
      try {
        await heartbeat();
        await take();
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
      }
      if (!once) await new Promise((resolve) => setTimeout(resolve, 4000));
    } while (!once);
  } finally {
    clearInterval(beat);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  macbookLoop().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
