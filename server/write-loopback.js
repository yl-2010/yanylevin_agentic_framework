/**
 * Shared secret for Write agent tools. The worker calls the API on
 * loopback so the API stays the only writer of notebook files.
 * WRITE_LOOPBACK_TOKEN wins. Otherwise both processes share
 * ~/.yanylevin/write-loopback-token, created on first use.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const TOKEN_FILE = join(homedir(), ".yanylevin", "write-loopback-token");

let cached = "";

export function tokenFilePath() {
  return TOKEN_FILE;
}

export async function writeLoopbackToken() {
  const fromEnv = String(process.env.WRITE_LOOPBACK_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  if (cached) return cached;
  try {
    const existing = (await readFile(TOKEN_FILE, "utf8")).trim();
    if (existing.length >= 32) {
      cached = existing;
      return existing;
    }
  } catch {
    /* create it below */
  }
  const fresh = randomBytes(32).toString("hex");
  await mkdir(dirname(TOKEN_FILE), { recursive: true });
  try {
    await writeFile(TOKEN_FILE, `${fresh}\n`, { flag: "wx", mode: 0o600 });
    cached = fresh;
    return fresh;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    const existing = (await readFile(TOKEN_FILE, "utf8")).trim();
    cached = existing;
    return existing;
  }
}

export async function ensureLoopbackTokenFile() {
  const token = await writeLoopbackToken();
  if (!process.env.WRITE_LOOPBACK_TOKEN) {
    await chmod(TOKEN_FILE, 0o600).catch(() => {});
  }
  return token;
}

export function bearerToken(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || "";
  const match = String(header).match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

export function tokensEqual(got, expected) {
  const a = Buffer.from(String(got || ""));
  const b = Buffer.from(String(expected || ""));
  if (!a.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isLoopbackAddress(req) {
  const ip = String(req.socket?.remoteAddress || req.ip || "");
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}
