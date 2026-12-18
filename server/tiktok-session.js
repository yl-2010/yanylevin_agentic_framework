/**
 * TikTok web session from the environment.
 * The poll uses this cookie. It does not open the messages page.
 */

const DEFAULT_BASE = "https://im-api.tiktok.com";

function clean(value) {
  return String(value ?? "").trim();
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadTikTokSession(env = process.env) {
  const source = env || {};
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
