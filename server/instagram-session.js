/**
 * Instagram web session from the environment, or from a session file.
 * The poll uses this cookie. It does not open the inbox page.
 * A cookie with quotes does not survive server/.env, so the real login
 * is stored in INSTAGRAM_SESSION_FILE.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_SESSION_FILE = join(homedir(), ".yanylevin", "instagram-session.json");

const FILE_FIELDS = [
  ["sessionId", "INSTAGRAM_SESSIONID"],
  ["userId", "INSTAGRAM_USER_ID"],
  ["csrfToken", "INSTAGRAM_CSRF_TOKEN"],
  ["cookie", "INSTAGRAM_COOKIE"],
];

function clean(value) {
  return String(value ?? "").trim();
}

/**
 * @param {NodeJS.ProcessEnv} source
 * @param {boolean} envWasDefault
 */
function sessionFilePath(source, envWasDefault) {
  const named = clean(source.INSTAGRAM_SESSION_FILE);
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
  for (const [from, to] of FILE_FIELDS) {
    const value = clean(file[from]);
    if (value) next[to] = value;
  }
  return next;
}

function buildCookie(sessionId, userId, csrfToken) {
  /** @type {string[]} */
  const parts = [];
  if (sessionId) parts.push(`sessionid=${sessionId}`);
  if (userId) parts.push(`ds_user_id=${userId}`);
  if (csrfToken) parts.push(`csrftoken=${csrfToken}`);
  return parts.join("; ");
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadInstagramSession(env = process.env) {
  const envWasDefault = env === process.env;
  const source = applySessionFile(env || {}, readSessionFile(sessionFilePath(env || {}, envWasDefault)));
  const sessionId = clean(source.INSTAGRAM_SESSIONID);
  const userId = clean(source.INSTAGRAM_USER_ID);
  const csrfToken = clean(source.INSTAGRAM_CSRF_TOKEN);
  const cookieOverride = clean(source.INSTAGRAM_COOKIE);

  /** @type {string[]} */
  const missing = [];
  if (!sessionId) missing.push("INSTAGRAM_SESSIONID");
  if (!userId) missing.push("INSTAGRAM_USER_ID");
  if (!csrfToken) missing.push("INSTAGRAM_CSRF_TOKEN");
  const ok = missing.length === 0;
  const reason = ok ? "" : `Missing ${missing.join(", ")}`;
  const cookie = cookieOverride || buildCookie(sessionId, userId, csrfToken);

  return { ok, reason, sessionId, userId, csrfToken, cookie };
}

/**
 * @param {ReturnType<typeof loadInstagramSession>|null|undefined} session
 */
export function requireInstagramSession(session) {
  const loaded = session || loadInstagramSession();
  if (!loaded?.ok) {
    throw new Error(loaded?.reason || "Instagram session is not configured");
  }
  return loaded;
}
