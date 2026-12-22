/** Yan-only brain snapshot reader. The caller must also use requireAuth. */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { canonicalizeEmail } from "./identity.js";
import { YAN_BACKEND_DIR } from "./onedrive-projects.js";
import { allCreditBalances } from "./usage-credits.js";

/**
 * Live snapshot folder, written every few minutes by scripts/brain-data/refresh.mjs (LaunchAgent
 * com.yanylevin.brain-data). Local disk, not OneDrive, so the frequent rewrites never sync anywhere.
 * The old OneDrive copy (.backend/brain-site) is only a fallback while the live one is missing.
 */
export const BRAIN_SITE_DIR = process.env.BRAIN_SITE_DIR || join(homedir(), "Library", "Application Support", "yanylevin", "brain-site");
export const LEGACY_BRAIN_SITE_DIR = join(YAN_BACKEND_DIR, "brain-site");

const brotli = promisify(brotliCompress);
const packed = new Map(); // path -> { stamp, ready }: one compressed copy per file, replaced when the file changes

/** The file's ETag and Brotli bytes. Stats on every call, so a rewritten snapshot shows at once. */
async function packedFile(path) {
  const s = await stat(path, { bigint: true });
  const stamp = `${s.ino}:${s.size}:${s.mtimeNs}`;
  const hit = packed.get(path);
  if (hit?.stamp === stamp) return hit.ready;
  const ready = (async () => {
    const raw = await readFile(path);
    const etag = `W/"${createHash("sha256").update(raw).digest("base64url").slice(0, 27)}"`;
    const br = await brotli(raw, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
    });
    return { etag, br };
  })();
  packed.set(path, { stamp, ready });
  ready.catch(() => { if (packed.get(path)?.ready === ready) packed.delete(path); });
  return ready;
}

const listed = (header, value) =>
  String(header || "").split(",").some((part) => part.trim().split(";")[0] === value);

export function createBrainSnapshotHandler({ file = "brain.json", snapshotPath, fallbackPath } = {}) {
  const paths = snapshotPath ? [snapshotPath, fallbackPath].filter(Boolean) : [join(BRAIN_SITE_DIR, file), join(LEGACY_BRAIN_SITE_DIR, file)];
  return async function brainSnapshotHandler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (canonicalizeEmail(req.user?.email) !== "you@example.com") {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    let lastErr = null;
    for (const p of paths) {
      try {
        const { etag, br } = await packedFile(p);
        const plain = listed(req.headers?.["accept-encoding"], "br") ? null : await readFile(p);
        // Yan's own browser may keep a copy, but has to ask before using it. No shared cache may keep one.
        res.setHeader("Cache-Control", "private, no-cache");
        // cors() has already put Origin in Vary.
        res.setHeader("Vary", [res.getHeader?.("Vary"), "Authorization, Accept-Encoding"].filter(Boolean).join(", "));
        // The page reads this to know whether Content-Length can drive its progress number.
        res.setHeader("Access-Control-Expose-Headers", "Content-Encoding");
        res.setHeader("ETag", etag);
        if (listed(req.headers?.["if-none-match"], etag)) {
          res.status(304).end();
          return;
        }
        if (!plain) res.setHeader("Content-Encoding", "br");
        res.type("application/json").send(plain || br);
        return;
      } catch (err) {
        lastErr = err;
        if (err.code !== "ENOENT") break;
      }
    }
    console.error("[/api/brain]", lastErr?.code || lastErr?.message);
    res.status(lastErr?.code === "ENOENT" ? 404 : 500).json({
      ok: false,
      error: lastErr?.code === "ENOENT" ? "brain snapshot missing" : "brain read failed",
    });
  };
}

/** Usage credits for the person cards, by node id. Read per request, so a card shows what is left now. */
export function createBrainCreditsHandler() {
  return async function brainCreditsHandler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (canonicalizeEmail(req.user?.email) !== "you@example.com") {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    try {
      const balances = Object.fromEntries(Object.entries(allCreditBalances()).map(([slug, row]) => [`people/${slug}`, row]));
      res.json({ ok: true, balances });
    } catch (err) {
      console.error("[/api/brain-credits]", err);
      res.status(500).json({ ok: false, error: "credits read failed" });
    }
  };
}
