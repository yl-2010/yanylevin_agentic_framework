/**
 * Compression for whole responses. Cloudflare compresses toward the browser,
 * but the Mac's upload to Cloudflare was plain JSON without this.
 * Streams (SSE, file downloads) send their headers before `end`, so they are
 * never touched and never buffered.
 */

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Below this the headers and the thread hop cost more than the bytes saved. */
const MIN_BYTES = 1400;
const TEXT_TYPE = /^(?:application\/(?:json|javascript|xml)|image\/svg\+xml|text\/(?!event-stream))/i;

/** @param {Buffer} body @param {"br"|"gzip"} encoding */
export function compressBody(body, encoding) {
  if (encoding === "gzip") return gzipAsync(body, { level: 5 });
  return brotliAsync(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 4,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  });
}

/**
 * @param {import('express').Request} req
 * @returns {"br"|"gzip"|""}
 */
export function bodyEncoding(req) {
  if (!req.headers["accept-encoding"]) return "";
  // A client that ranks both the same gets Brotli.
  if (req.acceptsEncodings("br")) return "br";
  return req.acceptsEncodings("gzip") ? "gzip" : "";
}

/** Express middleware. Runs after res.send has set the ETag and handled a 304. */
export function compressResponses(req, res, next) {
  const end = res.end;
  res.end = function compressedEnd(chunk, encoding, callback) {
    res.end = end;
    const plain = () => end.call(res, chunk, encoding, callback);
    if (
      res.headersSent ||
      req.method === "HEAD" ||
      res.statusCode === 204 ||
      res.statusCode === 304 ||
      (typeof chunk !== "string" && !Buffer.isBuffer(chunk)) ||
      chunk.length < MIN_BYTES ||
      res.getHeader("Content-Encoding") ||
      /no-transform/i.test(String(res.getHeader("Cache-Control") || "")) ||
      !TEXT_TYPE.test(String(res.getHeader("Content-Type") || ""))
    ) {
      return plain();
    }
    res.vary("Accept-Encoding");
    const pick = bodyEncoding(req);
    if (!pick) return plain();
    const body = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk, typeof encoding === "string" ? /** @type {BufferEncoding} */ (encoding) : "utf8");
    const done = typeof encoding === "function" ? encoding : callback;
    const status = res.statusCode;
    // The answer is decided. Until the bytes are ready, a late error handler
    // must see it as sent, the way it would without compression.
    Object.defineProperty(res, "headersSent", { value: true, configurable: true });
    res.end = () => res;
    const finish = (/** @type {Buffer} */ out, /** @type {string} */ coding) => {
      delete res.headersSent;
      res.end = end;
      if (res.destroyed || res.writableEnded) return;
      res.statusCode = status;
      if (coding) {
        res.setHeader("Content-Encoding", coding);
        res.setHeader("Content-Length", out.length);
      }
      end.call(res, out, done);
    };
    compressBody(body, pick).then(
      (packed) => finish(packed, pick),
      () => finish(body, "")
    );
    return res;
  };
  next();
}

/** @param {string[]} parts */
export function weakEtag(parts) {
  const hash = createHash("sha1");
  for (const part of parts) hash.update(part);
  return `W/"${hash.digest("base64url")}"`;
}

/**
 * A JSON body kept between requests. Each encoding is made once, on demand.
 * @param {string} json
 * @param {string} etag
 */
export function packJson(json, etag) {
  const raw = Buffer.from(json, "utf8");
  /** @type {Map<string, Promise<Buffer>>} */
  const encoded = new Map();
  return {
    etag,
    raw,
    /** @param {"br"|"gzip"} encoding */
    as(encoding) {
      let job = encoded.get(encoding);
      if (!job) {
        job = compressBody(raw, encoding);
        job.catch(() => encoded.delete(encoding));
        encoded.set(encoding, job);
      }
      return job;
    },
  };
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {ReturnType<typeof packJson>} packed
 */
export async function sendPackedJson(req, res, packed) {
  res.vary("Accept-Encoding");
  res.setHeader("ETag", packed.etag);
  if (req.fresh) {
    res.status(304).end();
    return;
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  const pick = req.method === "HEAD" ? "" : bodyEncoding(req);
  let body = packed.raw;
  if (pick) {
    try {
      body = await packed.as(pick);
      res.setHeader("Content-Encoding", pick);
    } catch {
      body = packed.raw;
    }
  }
  res.send(body);
}
