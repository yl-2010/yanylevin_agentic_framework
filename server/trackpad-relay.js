/**
 * The MacBook is often not on the Studio's network. It heartbeats here and
 * pulls the next audio file. Enqueue stays on local disk. A request from
 * the internet cannot add a sound, only take one with the relay token.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";

export const ONLINE_MS = 20_000;
const STALE_CLAIM_MS = 3 * 60 * 1000;
const MAX_WAV_BYTES = 20 * 1024 * 1024;

export function relayDir() {
  return process.env.TRACKPAD_RELAY_DIR || path.join(homedir(), ".yanylevin", "trackpad-speak", "relay");
}

function jobsDir() {
  return path.join(relayDir(), "jobs");
}

async function withLock(fn) {
  const dir = relayDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, "lock");
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        return await fn();
      } finally {
        await handle.close();
        await rm(lockPath, { force: true });
      }
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 10_000) await rm(lockPath, { force: true });
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error("Trackpad relay is busy.");
}

export async function ensureToken() {
  const dir = relayDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "token");
  try {
    const existing = (await readFile(file, "utf8")).trim();
    if (existing.length >= 32) return existing;
  } catch {
    // First run. Write a token the MacBook installer will copy.
  }
  const token = randomBytes(32).toString("hex");
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return token;
}

export function bearerOk(header, token) {
  const got = String(header || "")
    .replace(/^Bearer\s+/i, "")
    .trim();
  const a = Buffer.from(got);
  const b = Buffer.from(String(token || ""));
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function recordHeartbeat(at = Date.now()) {
  await mkdir(relayDir(), { recursive: true, mode: 0o700 });
  await writeFile(path.join(relayDir(), "heartbeat"), String(at));
}

export async function macbookOnline(now = Date.now()) {
  try {
    const at = Number(await readFile(path.join(relayDir(), "heartbeat"), "utf8"));
    return Number.isFinite(at) && now - at >= 0 && now - at < ONLINE_MS;
  } catch {
    return false;
  }
}

function toneHeader(tone) {
  if (!tone) return "";
  const hz = Number(tone.hz);
  const ms = Number(tone.ms);
  const level = Number(tone.level);
  if (!Number.isFinite(hz) || !Number.isFinite(ms) || !Number.isFinite(level)) return "";
  if (hz < 20 || hz > 20000 || ms < 1 || ms > 600000) return "";
  const clamped = Math.min(1, Math.max(0, level));
  return `${hz},${ms},${clamped}`;
}

async function readJob(id) {
  return JSON.parse(await readFile(path.join(jobsDir(), `${id}.json`), "utf8"));
}

async function writeJob(job) {
  const dest = path.join(jobsDir(), `${job.id}.json`);
  const tmp = `${dest}.tmp`;
  await writeFile(tmp, JSON.stringify(job));
  const { rename } = await import("node:fs/promises");
  await rename(tmp, dest);
}

export async function enqueueJob({ wavPath = "", maxSec = 0, who = "", tone = null }) {
  return withLock(async () => {
    const id = randomBytes(8).toString("hex");
    await mkdir(jobsDir(), { recursive: true, mode: 0o700 });
    let hasWav = false;
    if (wavPath) {
      const info = await stat(wavPath);
      if (info.size > MAX_WAV_BYTES) throw new Error("That audio file is too big for the MacBook trackpad.");
      await copyFile(wavPath, path.join(jobsDir(), `${id}.wav`));
      hasWav = true;
    }
    const job = {
      id,
      who: String(who || ""),
      maxSec: Number(maxSec) || 0,
      created: Date.now(),
      state: "queued",
      hasWav,
      tone: tone || null,
      error: "",
      result: "",
    };
    await writeJob(job);
    return job;
  });
}

export async function jobState(id) {
  try {
    return await readJob(id);
  } catch {
    return null;
  }
}

export async function claimNext() {
  return withLock(async () => {
    await mkdir(jobsDir(), { recursive: true, mode: 0o700 });
    const names = (await readdir(jobsDir())).filter((name) => name.endsWith(".json") && !name.endsWith(".tmp"));
    const jobs = [];
    for (const name of names) {
      try {
        jobs.push(JSON.parse(await readFile(path.join(jobsDir(), name), "utf8")));
      } catch {
        // A reader lost the race with a replace. The next poll sees it.
      }
    }
    const now = Date.now();
    for (const job of jobs) {
      if (job.state === "claimed" && now - Number(job.claimedAt) > STALE_CLAIM_MS) {
        job.state = "failed";
        job.error = "The MacBook claimed this and did not finish.";
        await writeJob(job);
        await rm(path.join(jobsDir(), `${job.id}.wav`), { force: true });
      }
    }
    const queued = jobs.filter((job) => job.state === "queued").sort((a, b) => a.created - b.created);
    const job = queued[0];
    if (!job) return null;
    job.state = "claimed";
    job.claimedAt = now;
    await writeJob(job);
    return job;
  });
}

export function jobWavPath(id) {
  return path.join(jobsDir(), `${id}.wav`);
}

export async function finishJob(id, ok, error = "", result = "") {
  return withLock(async () => {
    const job = await readJob(id);
    job.state = ok ? "done" : "failed";
    job.error = ok ? "" : String(error || "The MacBook did not play it.").slice(0, 300);
    job.result = String(result || "").slice(0, 500);
    job.finishedAt = Date.now();
    await writeJob(job);
    await rm(path.join(jobsDir(), `${id}.wav`), { force: true });
    return job;
  });
}

export async function waitForJob(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await jobState(id);
    if (!job) throw new Error("The MacBook job disappeared.");
    if (job.state === "done") return job;
    if (job.state === "failed") throw new Error(job.error || "The MacBook did not play it.");
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  try {
    await finishJob(id, false, "The MacBook did not play it in time.");
  } catch {
    // The job file is already gone.
  }
  throw new Error("The MacBook did not play it in time.");
}

export function attachTrackpadRelay(app) {
  app.post("/api/trackpad-relay/heartbeat", async (req, res) => {
    const token = await ensureToken();
    if (!bearerOk(req.get("authorization"), token)) {
      res.status(401).json({ ok: false });
      return;
    }
    await recordHeartbeat();
    res.json({ ok: true });
  });

  app.get("/api/trackpad-relay/next", async (req, res) => {
    const token = await ensureToken();
    if (!bearerOk(req.get("authorization"), token)) {
      res.status(401).end();
      return;
    }
    const job = await claimNext();
    if (!job) {
      res.status(204).end();
      return;
    }
    res.setHeader("X-Trackpad-Job", job.id);
    res.setHeader("X-Trackpad-Max-Sec", String(job.maxSec));
    res.setHeader("Cache-Control", "no-store");
    const tone = toneHeader(job.tone);
    if (tone) {
      res.setHeader("X-Trackpad-Tone", tone);
      res.status(200).end();
      return;
    }
    res.setHeader("Content-Type", "audio/wav");
    const stream = createReadStream(jobWavPath(job.id));
    stream.on("error", () => {
      if (!res.headersSent) res.status(404).end();
      else res.destroy();
    });
    stream.pipe(res);
  });

  app.post("/api/trackpad-relay/ack", async (req, res) => {
    const token = await ensureToken();
    if (!bearerOk(req.get("authorization"), token)) {
      res.status(401).json({ ok: false });
      return;
    }
    const id = String(req.body?.id || "");
    if (!/^[a-f0-9]{16}$/.test(id)) {
      res.status(400).json({ ok: false });
      return;
    }
    try {
      const job = await finishJob(id, req.body?.ok !== false, req.body?.error || "", req.body?.result || "");
      res.json({ ok: true, state: job.state });
    } catch {
      res.status(404).json({ ok: false });
    }
  });
}
