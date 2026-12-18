/**
 * Save a TikTok video's frames, a photo post's pictures, or a photo
 * someone sent in the chat. The poller does not call this. The agent does,
 * when the mention is about that media or it needs to see it.
 * Does not mark a chat read and does not open tiktok.com/messages.
 * Files go under the temp dir. Tests pass fetch and execFile so they
 * never call yt-dlp or the network.
 */

import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { findTikTokMedia } from "./tiktok-read.js";
import { loadTikTokSession } from "./tiktok-session.js";
import { USER_AGENT, assertSafeTikTokPath } from "./tiktok-wire.js";

const execFileAsync = promisify(execFile);
const FFMPEG = "/opt/homebrew/bin/ffmpeg";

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

async function saveUrl(url, dest, session, fetchImpl) {
  assertSafeTikTokPath(url);
  const headers = {
    "User-Agent": USER_AGENT,
    Referer: "https://www.tiktok.com/",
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
  const label = media.kind === "photos" ? "Photo post" : media.kind === "photo" ? "Photo" : "Video";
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
 *   loadTikTokSession?: () => object,
 *   findTikTokMedia?: typeof findTikTokMedia,
 *   inboxFetch?: typeof fetch,
 *   fetch?: typeof fetch,
 *   execFile?: typeof execFileAsync,
 *   ffmpeg?: string,
 *   ytdlp?: string,
 *   root?: string,
 * }} [deps]
 */
export async function watchTikTok(argv = process.argv, deps = {}) {
  const itemId = argFrom(argv, "--item");
  const messageId = argFrom(argv, "--message");
  if (!itemId && !messageId) throw new Error("pass --item <id> or --message <id>");
  const session = deps.session || (deps.loadTikTokSession || loadTikTokSession)();
  if (!session?.ok) throw new Error(session?.reason || "TikTok session is not configured");
  const find = deps.findTikTokMedia || findTikTokMedia;
  const media = await find({ itemId, messageId, session, fetch: deps.inboxFetch });
  if (!media) throw new Error("that video or photo is not in the recent chats");
  const fetchImpl = deps.fetch || globalThis.fetch;
  const exec = deps.execFile || execFileAsync;
  const ffmpeg = deps.ffmpeg || FFMPEG;
  const ytdlp = deps.ytdlp || "yt-dlp";
  const root = deps.root || join(tmpdir(), "yanylevin-tiktok-watch");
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
    } catch {
      // An expired tile still leaves the rest of the watch.
    }
  }

  await trySave(media.coverUrl, join(dir, "cover.jpg"));

  if (media.kind === "video" && media.itemId) {
    const page = `https://www.tiktok.com/video/${media.itemId}`;
    const downloaded = await run(
      exec,
      ytdlp,
      ["--no-playlist", "--no-warnings", "-o", join(dir, "media.%(ext)s"), page],
      90_000
    );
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

  if (media.kind === "photo" || media.kind === "photos") {
    let n = 0;
    for (const url of media.urls || []) {
      if (!url || saved.has(url) || files.length >= 10) continue;
      n += 1;
      await trySave(url, join(dir, `photo-${n}.jpg`));
    }
  }

  return report(media, files);
}

const isMain = process.argv[1] && process.argv[1].endsWith("tiktok-watch.js");
if (isMain) {
  watchTikTok(process.argv)
    .then((text) => {
      process.stdout.write(`${text}\n`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
