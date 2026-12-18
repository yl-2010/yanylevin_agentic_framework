/**
 * TikTok web session from the environment, or from a session file.
 * The poll uses this cookie. It does not open the messages page.
 * A cookie with quotes does not survive server/.env, so the real login
 * is stored in TIKTOK_SESSION_FILE.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_BASE = "https://im-api.tiktok.com";
export const DEFAULT_SESSION_FILE = join(homedir(), ".yanylevin", "tiktok-session.json");

function clean(value) {
  return String(value ?? "").trim();
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
/**
 * @param {NodeJS.ProcessEnv} source
 * @param {boolean} envWasDefault
 */
function sessionFilePath(source, envWasDefault) {
  const named = clean(source.TIKTOK_SESSION_FILE);
  if (named) return named;
  if (!envWasDefault) return "";
  return DEFAULT_SESSION_FILE;
}

/**
 * @param {string} path
 */
function readSessionFile(path) {
  if (!path) return null;
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * File values replace env values. The env cookie is often cut off.
 * @param {NodeJS.ProcessEnv} source
 * @param {Record<string, unknown>|null} file
 */
function applySessionFile(source, file) {
  if (!file) return source;
  const next = { ...source };
  const pairs = [
    ["sessionId", "TIKTOK_SESSIONID"],
    ["uid", "TIKTOK_UID"],
    ["deviceId", "TIKTOK_DEVICE_ID"],
    ["msToken", "TIKTOK_MS_TOKEN"],
    ["verifyFp", "TIKTOK_VERIFY_FP"],
    ["cookie", "TIKTOK_COOKIE"],
    ["base", "TIKTOK_IM_BASE"],
  ];
  for (const [from, to] of pairs) {
    const value = clean(file[from]);
    if (value) next[to] = value;
  }
  return next;
}

export function loadTikTokSession(env = process.env) {
  const envWasDefault = env === process.env;
  const source = applySessionFile(env || {}, readSessionFile(sessionFilePath(env || {}, envWasDefault)));
  const sessionId = clean(source.TIKTOK_SESSIONID);
  const uid = clean(source.TIKTOK_UID);
  const deviceId = clean(source.TIKTOK_DEVICE_ID);
  const msToken = clean(source.TIKTOK_MS_TOKEN);
  const verifyFp = clean(source.TIKTOK_VERIFY_FP);
  const cookieOverride = clean(source.TIKTOK_COOKIE);
  const base = clean(source.TIKTOK_IM_BASE).replace(/\/+$/, "") || DEFAULT_BASE;

  /** @type {string[]} */
  const missing = [];
  if (!sessionId) missing.push("TIKTOK_SESSIONID");
  if (!uid) missing.push("TIKTOK_UID");
  if (!deviceId) missing.push("TIKTOK_DEVICE_ID");
  const ok = missing.length === 0;
  const reason = ok ? "" : `Missing ${missing.join(", ")}`;

  let cookie = cookieOverride;
  if (!cookie && sessionId) {
    const parts = [`sessionid=${sessionId}`];
    if (msToken) parts.push(`msToken=${msToken}`);
    if (verifyFp) parts.push(`s_v_web_id=${verifyFp}`);
    cookie = parts.join("; ");
  }

  return { ok, reason, sessionId, uid, deviceId, msToken, verifyFp, cookie, base };
}

/**
 * @param {ReturnType<typeof loadTikTokSession>|null|undefined} session
 */
export function requireTikTokSession(session) {
  const loaded = session || loadTikTokSession();
  if (!loaded?.ok) {
    throw new Error(loaded?.reason || "TikTok session is not configured");
  }
  return loaded;
}
