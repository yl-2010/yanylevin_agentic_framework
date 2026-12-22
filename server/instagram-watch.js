/**
 * Save an Instagram video's frames or a photo post's pictures.
 * The poller does not call this. The agent does, when the mention
 * is about that media or it needs to see it.
 * Does not mark a chat seen and does not open a view-once photo.
 * Files go under the temp dir. Tests pass fetch and execFile so they
 * never call yt-dlp or the network.
 */

import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { findInstagramMedia, INSTAGRAM_USER_AGENT, assertSafeInstagramPath } from "./instagram-read.js";
import { loadInstagramSession } from "./instagram-session.js";

const execFileAsync = promisify(execFile);
const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const SHORTCODE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function argFrom(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? String(argv[i + 1] || "").trim() : "";
}

function safeId(raw) {
  const id = String(raw || "").replace(/[^\w.-]+/g, "").slice(0, 40);
  return id || "media";
}

function oneLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function mediaKind(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

/**
 * yt-dlp wants the public shortcode. A numeric media id converts with the
 * same alphabet yt-dlp uses.
 * @param {unknown} itemId
 */
function shortcodeFromItemId(itemId) {
  const raw = String(itemId || "").trim();
  if (!/^\d+(?:_\d+)?$/.test(raw)) return raw;
  let n = BigInt(raw.split("_")[0]);
  if (n === 0n) return SHORTCODE[0];
  let code = "";
  while (n > 0n) {
    code = SHORTCODE[Number(n % 64n)] + code;
    n /= 64n;
  }
  return code;
}

function publicVideoUrl(mediaOrId) {
  const media = mediaOrId && typeof mediaOrId === "object" ? mediaOrId : { itemId: mediaOrId };
  const page = oneLine(media.pageUrl);
  if (page) {
    const withScheme = /^https?:\/\//i.test(page) ? page : `https://${page}`;
    try {
      const url = new URL(withScheme);
      if (/(^|\.)instagram\.com$/i.test(url.hostname) && /\/(reel|tv)\//.test(url.pathname)) {
        url.search = "";
        url.hash = "";
        if (!url.pathname.endsWith("/")) url.pathname += "/";
        return url.toString();
      }
    } catch {
      // A bad page url falls through to the item id.
    }
  }
  const code = shortcodeFromItemId(media.itemId);
  if (!code) return "";
  return `https://www.instagram.com/reel/${encodeURIComponent(code)}/`;
}

/**
 * Picture files live on a CDN, which is not the DM API.
 * A seen path or the inbox page still throws.
 * @param {unknown} url
 */
function assertDownloadAllowed(url) {
  try {
    assertSafeInstagramPath(url);
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/seen/i.test(message) || /inbox page/i.test(message)) throw err;
    let host = "";
    try {
      host = new URL(String(url)).hostname;
    } catch {
      throw err;
    }
    if (/(^|\.)cdninstagram\.com$/i.test(host) || /(^|\.)fbcdn\.net$/i.test(host)) return;
    if (/(^|\.)instagram\.com$/i.test(host)) throw err;
  }
}

async function saveUrl(url, dest, session, fetchImpl) {
  assertDownloadAllowed(url);
  const headers = {
    "User-Agent": INSTAGRAM_USER_AGENT,
    Referer: "https://www.instagram.com/",
  };
  if (session?.cookie) headers.Cookie = session.cookie;
  const res = await fetchImpl(url, { headers });
  if (!res?.ok) throw new Error(`download failed (${res?.status || 0})`);
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

async function run(exec, cmd, args, timeout) {
  try {
    await exec(cmd, args, { timeout });
    return true;
  } catch {
    return false;
  }
}

function report(media, files) {
  const kind = mediaKind(media.kind);
  const label = kind === "photos" ? "Photo post" : kind === "photo" ? "Photo" : "Video";
  const author = oneLine(media.author);
  const caption = oneLine(media.caption);
  const lines = [author ? `${label} from ${author}` : label];
  if (caption) lines.push(caption);
  if (!files.length) lines.push("No picture or frames were saved.");
  for (const file of files) lines.push(file);
  return lines.join("\n");
}

/**
 * @param {string[]} argv
 * @param {{
 *   session?: object,
 *   loadInstagramSession?: () => object,
 *   findInstagramMedia?: typeof findInstagramMedia,
 *   inboxFetch?: typeof fetch,
 *   fetch?: typeof fetch,
 *   execFile?: typeof execFileAsync,
 *   ffmpeg?: string,
 *   ytdlp?: string,
 *   root?: string,
 * }} [deps]
 */
export async function watchInstagram(argv = process.argv, deps = {}) {
  const itemId = argFrom(argv, "--item");
  const messageId = argFrom(argv, "--message");
  if (!itemId && !messageId) throw new Error("pass --item <id> or --message <id>");
  const session = deps.session || (deps.loadInstagramSession || loadInstagramSession)();
  if (!session?.ok) throw new Error(session?.reason || "Instagram session is not configured");
  const find = deps.findInstagramMedia || findInstagramMedia;
  const media = await find({ itemId, messageId, session, fetch: deps.inboxFetch });
  if (!media) throw new Error("that video or photo is not in the recent chats");
  const kind = mediaKind(media.kind);
  if (kind === "view-once" || kind === "viewonce") {
    const author = oneLine(media.author);
    return author ? `View once from ${author} was not opened.` : "View once was not opened.";
  }
  const fetchImpl = deps.fetch || globalThis.fetch;
  const exec = deps.execFile || execFileAsync;
  const ffmpeg = deps.ffmpeg || FFMPEG;
  const ytdlp = deps.ytdlp || "yt-dlp";
  const root = deps.root || join(tmpdir(), "yanylevin-instagram-watch");
  const dir = join(root, safeId(media.itemId || media.messageId || itemId || messageId));
  await mkdir(dir, { recursive: true });
  /** @type {string[]} */
  const files = [];
  const saved = new Set();

  async function trySave(url, dest) {
    if (!url || saved.has(url) || files.length >= 10) return;
    try {
      await saveUrl(url, dest, session, fetchImpl);
      saved.add(url);
      files.push(dest);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("Refusing to")) throw err;
    }
  }

  if (media.coverUrl) await trySave(media.coverUrl, join(dir, "cover.jpg"));

  if (kind === "video" && (media.itemId || media.pageUrl)) {
    const page = publicVideoUrl(media);
    const downloaded = page
      ? await run(
          exec,
          ytdlp,
          ["--no-playlist", "--no-warnings", "-o", join(dir, "media.%(ext)s"), page],
          90_000
        )
      : false;
    if (downloaded) {
      const names = await readdir(dir);
      const video = names.find((name) => /\.(mp4|webm|mkv)$/i.test(name));
      if (video) {
        const framed = await run(
          exec,
          ffmpeg,
          ["-y", "-i", join(dir, video), "-vf", "fps=1", "-frames:v", "6", join(dir, "frame-%02d.jpg")],
          60_000
        );
        if (framed) {
          const frames = (await readdir(dir)).filter((name) => /^frame-\d+\.jpg$/i.test(name)).sort();
          for (const name of frames) files.push(join(dir, name));
        }
      }
    }
  }

  if (kind === "photo" || kind === "photos") {
    let n = 0;
    for (const url of media.urls || []) {
      if (!url || saved.has(url) || files.length >= 10) continue;
      n += 1;
      await trySave(url, join(dir, `photo-${n}.jpg`));
    }
  }

  return report(media, files);
}

const isMain = process.argv[1] && process.argv[1].endsWith("instagram-watch.js");
if (isMain) {
  watchInstagram(process.argv)
    .then((text) => {
      process.stdout.write(`${text}\n`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
