/**
 * Retry a read when the socket dies before a response.
 * A send stays single-shot. A reset after the server accepted it would duplicate.
 */

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
]);

/**
 * @param {unknown} err
 */
export function isTransientNetworkError(err) {
  const cause = err && typeof err === "object" && "cause" in err ? err.cause : null;
  const code = String(
    (cause && typeof cause === "object" && "code" in cause && cause.code) ||
      (err && typeof err === "object" && "code" in err && err.code) ||
      ""
  );
  if (TRANSIENT_CODES.has(code)) return true;
  const message = `${err && typeof err === "object" && "message" in err ? err.message : ""} ${
    cause && typeof cause === "object" && "message" in cause ? cause.message : ""
  }`;
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(message);
}

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} [attempts]
 * @returns {Promise<T>}
 */
export async function withTransientRetry(fn, attempts = 3) {
  const tries = Math.max(1, Number(attempts) || 1);
  let last;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (i === tries - 1 || !isTransientNetworkError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * (i + 1)));
    }
  }
  throw last;
}
