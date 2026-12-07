/**
 * Morning AP video. Opus has already written today's PDF and graded yesterday.
 * This starts a Grok 4.7 high agent, Fast off, and returns without waiting.
 * createLocalCursorAgent turns computer use on. promptWithAuthRetry's
 * Agent.prompt does not pass that agent. There is no Auto, Claude, or Opus fallback.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AP_STUDY_VIDEO_VOICE_ID } from "./ap-study-video-voice.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const AP_STUDY_VIDEO_MODEL = {
  id: "grok-4.7",
  params: [
    { id: "context", value: "256k" },
    { id: "reasoning_effort", value: "high" },
    { id: "fast", value: "false" },
  ],
};

/** @type {Set<string>} */
const inflight = new Set();

const require = createRequire(import.meta.url);
let shellCwdGuardInstalled = false;

/**
 * Node reports a missing cwd as `spawn /bin/zsh ENOENT`. The shell tool turns
 * that into an unhandled rejection, and Node's default is to exit. Sunday's
 * upload deleted its working directory and the next command took the API down.
 * Point that spawn at a directory that exists.
 */
export function installShellCwdGuard() {
  if (shellCwdGuardInstalled) return;
  shellCwdGuardInstalled = true;
  const childProcess = require("node:child_process");
  const orig = childProcess.spawn;
  childProcess.spawn = function spawn(file, args, opts) {
    let argv = args;
    let options = opts;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      options = args;
      argv = undefined;
    }
    const fileStr = String(file || "");
    const zsh = fileStr === "/bin/zsh" || fileStr.endsWith("/zsh");
    if (zsh && options && typeof options.cwd === "string" && options.cwd && !existsSync(options.cwd)) {
      const fallback = [REPO_ROOT, process.cwd(), "/"].find((dir) => dir && existsSync(dir));
      console.error(`[ap-study-video] shell cwd does not exist (${options.cwd}), using ${fallback}`);
      options = { ...options, cwd: fallback };
      if (argv === undefined) return orig.call(this, file, options);
      return orig.call(this, file, argv, options);
    }
    return orig.apply(this, arguments);
  };
}

/**
 * True only after a packet run that has a page to teach.
 * Paused, before the season, in-flight, a missing result, and an empty plan stay false.
 * @param {any} result
 */
export function shouldStartApStudyVideo(result) {
  return Boolean(result?.ok && result?.date && (result.url || result.reason === "published"));
}

/**
 * Calendar day before `date`. Empty when `date` is not YYYY-MM-DD.
 * @param {string} date
 */
function previousDate(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ""));
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * @param {string} date
 */
async function studyPaths(date, opts = {}) {
  const { apPaths } = await import("./ap-study.js");
  const P = apPaths();
  const day = join(P.days, date);
  let work = join(day, "video");
  /** @type {string[]} */
  let previousUrls = [];
  if (opts.force) {
    try {
      const prev = JSON.parse(await readFile(join(day, "video.json"), "utf8"));
      const urls = [
        prev?.youtubeUrl,
        prev?.previousYoutubeUrl,
        ...(Array.isArray(prev?.earlierYoutubeUrls) ? prev.earlierYoutubeUrls : []),
      ]
        .map((url) => String(url || "").trim())
        .filter(Boolean);
      previousUrls = [...new Set(urls)];
      if (previousUrls.length) {
        let n = 1;
        work = join(day, "video", "recut");
        while (existsSync(work)) {
          n += 1;
          work = join(day, "video", `recut-${n}`);
        }
      }
    } catch {
      /* first cut */
    }
  }
  return {
    root: P.root,
    day,
    videoJson: join(day, "video.json"),
    playlist: join(P.root, "video-playlist.json"),
    work,
    keep: join(day, "keep-video-files"),
    packet: join(day, "packet.json"),
    plan: join(day, "video-plan.json"),
    yesterday: previousDate(date),
    previousUrls,
  };
}

/**
 * @param {string} videoJson
 * @param {string} date
 * @returns {Promise<boolean>} true when an upload already happened, or the record cannot be trusted
 */
async function uploadAlreadyDone(videoJson, date) {
  let raw = "";
  try {
    raw = await readFile(videoJson, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && /** @type {{ code?: string }} */ (err).code === "ENOENT") return false;
    console.error(`[ap-study-video] ${date} video.json`, err instanceof Error ? err.message : err);
    return true;
  }
  try {
    const record = JSON.parse(raw);
    if (record?.youtubeUrl) {
      console.log(`[ap-study-video] ${date} already has youtubeUrl`);
      return true;
    }
    return false;
  } catch (err) {
    console.error(`[ap-study-video] ${date} video.json`, err instanceof Error ? err.message : err);
    return true;
  }
}

/**
 * @param {{ date: string, root: string, voiceId: string, yesterday: string, packet: string, plan: string, playlist: string, videoJson: string, work: string, keep: string, previousUrls: string[] }} p
 */
function buildVideoPrompt(p) {
  const yday = p.yesterday ? join(p.root, "days", p.yesterday) : "";
  const yPacket = yday ? join(yday, "packet.json") : "yesterday's packet.json";
  const yGrade = yday ? join(yday, "grade.json") : "yesterday's grade.json";
  const lines = [
    `You are the AP study video agent for ${p.date}. You are running on this Mac, the same way the 04:00 job starts you. Stay here. Do not start a cloud agent.`,
    `Opus already wrote the spoken script and the outline in ${p.plan}. Read that file. Say the script lines, in order. Do not rewrite them. Follow the outline for what is on screen. Do not redo the packet or the red notes.`,
    `Before you make the pictures or the voice in this thread, fan out parallel local subagents. One for the pictures, one for the voice. Grok 4.7 high, or another first-party Cursor model. Not fast. Not Claude, not Opus, not any third-party model. Not a cloud agent. Subagents that render, assemble, or upload stay on this Mac. Do not do those jobs yourself in this one thread. Do not start a subagent to rewrite the script.`,
    `The video has two parts and nothing else. Part 1 reviews yesterday, including the grade in ${yGrade}. The packet is ${yPacket}. The printed pages are ${yday}/pages. His writing is ${yday}/ink. Show the problem as that page with his writing on it. Part 2 teaches the Learn section of today's packet, ${p.packet}. Teach it. Do not read the PDF aloud. Do not explain what this video is.`,
    `Text. Every word on screen goes through draw_text or text_block in server/ap_study_video_draw.py. One string, one call, one baseline. Do not draw one character at a time. Do not line letters up by their tops. The last cut did that, and the periods sat up at the cap height and looked like apostrophes. A rule goes under the text box, with a gap, and never through the letters. Orange type uses that module too, so the stroke survives the encode.`,
    `Pictures. Title cards and the words stay. Pictures sit with them. They do not replace the words. When you review a problem, show the page with his writing, and draw the solution on top of that. Stock photos and real photos are for a real person or a real place, such as history, where a drawn person is worse than a picture of that person. You draw the rest. Never a full-screen stock image. Math and physics never use a stock image. Those are a graphic model on the screen. When an equation is being worked, show the equation, and show each step.`,
    `Colors. Read brand/palette.mjs in this repo, including ACTIVE_THEME and the personal brand after the theme merge. Use personal colors only. Not agent, not JYPE, not debate. Do not invent a palette. As of the last read, ACTIVE_THEME is holiday and the personal accent is #0f52ba in light and #4a90ea in dark. Read the file. It wins if those values moved.`,
    `Voice. Render every spoken line with server/ap_study_video_speak.py. It reads AP_STUDY_VIDEO_VOICE_ID from server/ap-study-video-voice.js and refuses any other voice. Right now that id is ${p.voiceId}. Do not load a second speaker. Do not call Kokoro yourself. The interpreter is ~/Library/Application Support/yanylevin/voice-speech-venv/bin/python. After you render, spot-check several lines against the script. If a word is missing, render that line again with the same script.`,
    `Assemble with encode_clip and concat_clips in server/ap_study_video_draw.py. Do not write your own ffmpeg line. Do not open a video editor. Do not drive one with computer use. ffmpeg is at /opt/homebrew/bin/ffmpeg.`,
    `The data root is ${p.root}. Today's folder is ${join(p.root, "days", p.date)}.`,
    `The playlist id is in ${p.playlist}. Reuse it. Do not create a second playlist.`,
    `Upload with computer use as an unlisted video on Yan's YouTube channel @yanylevin, into that playlist. Read .cursor/skills/personal-browser/SKILL.md before any browser. Logged-in pages start in Ardia. Do not use the IDE browser. Do not print or type passwords. On 2FA, wait about 30 seconds for a phone tap, otherwise use SMS or email. Never trigger password recovery.`,
    `Put this cut's working files under ${p.work}. Do not overwrite or delete files outside that folder.`,
    `After a successful upload, write youtubeUrl, playlistId, and videoId into ${p.videoJson}. Also write exportPath for the file you uploaded.`,
    `If ${p.keep} exists, do not delete those files. Otherwise delete only ${p.work}.`,
  ];
  if (p.previousUrls?.length) {
    const latest = p.previousUrls[0];
    const older = JSON.stringify(p.previousUrls.slice(1));
    lines.push(
      `Videos already on YouTube. Leave every one up. Do not delete, unlist, or replace any of them. ${p.previousUrls.join(" ")} Upload a new unlisted video. In ${p.videoJson}, set youtubeUrl to the new url, previousYoutubeUrl to ${latest}, and earlierYoutubeUrls to ${older}.`
    );
  }
  return lines.join("\n\n");
}

/**
 * @param {string} date
 */
async function launch(date, opts = {}) {
  installShellCwdGuard();
  let agent = null;
  /** @type {typeof import("./cursor-sdk-auth.js")|null} */
  let sdk = null;
  let held = false;
  try {
    const paths = await studyPaths(date, opts);
    if (!opts.force && (await uploadAlreadyDone(paths.videoJson, date))) {
      await linkUploadedVideo(date, paths.videoJson);
      return { ok: true, skipped: true };
    }
    const { videoPlanOk } = await import("./ap-study.js");
    let plan = null;
    try {
      plan = JSON.parse(await readFile(paths.plan, "utf8"));
    } catch {
      plan = null;
    }
    if (!videoPlanOk(plan)) {
      console.error(`[ap-study-video] ${date} missing a usable video-plan.json`);
      return { ok: false, date, error: "missing video plan" };
    }
    sdk = await import("./cursor-sdk-auth.js");
    sdk.beginScheduledCursorWork();
    held = true;
    console.log(`[ap-study-video] ${date} starting ${AP_STUDY_VIDEO_MODEL.id}`);
    agent = await sdk.createLocalCursorAgent({
      model: AP_STUDY_VIDEO_MODEL,
      cwd: REPO_ROOT,
    });
    const run = await sdk.sendLocalAgentTurn({
      agent,
      payload: buildVideoPrompt({
        date,
        root: paths.root,
        voiceId: AP_STUDY_VIDEO_VOICE_ID,
        yesterday: paths.yesterday,
        packet: paths.packet,
        plan: paths.plan,
        playlist: paths.playlist,
        videoJson: paths.videoJson,
        work: paths.work,
        keep: paths.keep,
        previousUrls: paths.previousUrls,
      }),
      sendOpts: { model: AP_STUDY_VIDEO_MODEL },
      agentId: String(agent?.agentId || ""),
      cwd: REPO_ROOT,
    });
    try {
      if (typeof run?.stream === "function") {
        for await (const event of run.stream()) {
          void event;
        }
      }
    } catch (err) {
      console.error(`[ap-study-video] ${date} stream`, err instanceof Error ? err.message : err);
    }
    const result = typeof run?.wait === "function" ? await run.wait() : null;
    const status = String(result?.status || "").toLowerCase();
    await linkUploadedVideo(date, paths.videoJson);
    if (status === "error") {
      console.error(`[ap-study-video] ${date} failed`, result?.error || result?.result || status);
      return { ok: false, date };
    }
    console.log(`[ap-study-video] ${date} finished status=${result?.status || "unknown"}`);
    return { ok: true, date };
  } catch (err) {
    console.error(`[ap-study-video] ${date}`, err instanceof Error ? err.message : err);
    return { ok: false, date, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (agent && sdk) {
      await sdk.disposeCursorAgent(agent).catch((err) => {
        console.error(`[ap-study-video] ${date} dispose`, err instanceof Error ? err.message : err);
      });
    }
    if (held && sdk) sdk.endScheduledCursorWork();
  }
}

/**
 * After an upload, put that watch url on the day's College Prep todo.
 * @param {string} date
 * @param {string} videoJson
 */
async function linkUploadedVideo(date, videoJson) {
  let record = null;
  try {
    record = JSON.parse(await readFile(videoJson, "utf8"));
  } catch {
    return;
  }
  if (!record?.youtubeUrl) return;
  try {
    const { attachStudyVideo } = await import("./ap-study.js");
    const linked = await attachStudyVideo(date, record.youtubeUrl);
    if (linked?.ok && !linked.skipped) console.log(`[ap-study-video] ${date} todo ${record.youtubeUrl}`);
  } catch (err) {
    console.error(`[ap-study-video] ${date} todo`, err instanceof Error ? err.message : err);
  }
}

/**
 * Kick the video agent and return. A second call for the same date does nothing while the first is in flight.
 * Errors are logged. This does not throw into the scheduler.
 * @param {string} date
 * @param {{ force?: boolean }} [opts]
 */
export function startApStudyVideoAgent(date, opts = {}) {
  const key = String(date || "").trim();
  if (!key) return;
  if (inflight.has(key)) {
    console.log(`[ap-study-video] ${key} already in flight`);
    return;
  }
  inflight.add(key);
  void launch(key, opts)
    .catch((err) => {
      console.error(`[ap-study-video] ${key}`, err instanceof Error ? err.message : err);
    })
    .finally(() => {
      inflight.delete(key);
    });
}

/**
 * Same launch the morning job uses, but this waits until the agent finishes.
 * Pass force to make another cut when a youtubeUrl is already stored.
 * @param {string} date
 * @param {{ force?: boolean }} [opts]
 */
export async function runApStudyVideo(date, opts = {}) {
  const result = await launch(date, opts);
  const paths = await studyPaths(date, opts);
  let record = null;
  try {
    record = JSON.parse(await readFile(paths.videoJson, "utf8"));
  } catch {
    record = null;
  }
  return {
    ok: Boolean(record?.youtubeUrl) && result?.ok !== false,
    date,
    skipped: Boolean(result?.skipped),
    youtubeUrl: record?.youtubeUrl || "",
    previousYoutubeUrl: record?.previousYoutubeUrl || "",
    exportPath: record?.exportPath || "",
  };
}
