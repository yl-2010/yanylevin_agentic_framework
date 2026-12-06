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
 * @param {{ date: string, root: string, voiceId: string, yesterday: string, packet: string, playlist: string, videoJson: string, work: string, keep: string, previousUrls: string[] }} p
 */
function buildVideoPrompt(p) {
  const yday = p.yesterday ? join(p.root, "days", p.yesterday) : "";
  const yPacket = yday ? join(yday, "packet.json") : "yesterday's packet.json";
  const yGrade = yday ? join(yday, "grade.json") : "yesterday's grade.json";
  const lines = [
    `You are the AP study video agent for ${p.date}. You are running on this Mac, the same way the 04:00 job starts you. Stay here. Do not start a cloud agent.`,
    `Before you write the script, the pictures, or the voice in this thread, fan out parallel local subagents. One for the script, one for the pictures, one for the voice. Grok 4.7 high, or another first-party Cursor model. Not fast. Not Claude, not Opus, not any third-party model. Not a cloud agent. Subagents that render, assemble, or upload stay on this Mac. Do not do those three jobs yourself in this one thread.`,
    `Opus already made today's PDF and graded yesterday. Do not redo the packet or the red notes. Do not explain what this video is, or why it exists. The first frame is the contents card. Then the review.`,
    `The video has two parts and nothing else. Part 1 reviews yesterday's packet completely, including the grading in ${yGrade}. The packet is ${yPacket}. The printed pages are ${yday}/pages/page-1.png and the rest, plus work.pdf. His writing is ${yday}/ink/ink-page-1.png and the rest. Show the problem as that page with his writing on it. Part 2 teaches the Learn section of today's packet. That is the learn cards in ${p.packet}. Teach them. Do not read the PDF aloud.`,
    `Title cards stay, and they are real text. Open with one that is a table of contents of what to expect. Put one between the review and the lesson, and one between each subject. The pictures sit with those cards. They do not replace the words. The voice stays a person talking. "Now let's pivot to history" is the shape of a turn, not a line to copy.`,
    `Speech. Talk to Yan, out loud. Write lines a person would say. "Now on question four, you got zero out of one." Not "Question four. Zero out of one." No labels. No score stubs. Read /Users/you/.cursor/skills/unslop/SKILL.md and follow it. Do not re-explain the video, the packet, or the channel. Cut anything that is not the review or the lesson. Leave a pause where a person would pause. After a score, before the correction. Between subjects. Between the review and the lesson. Render those as short silences. Not one pace from the first word to the last.`,
    `Colors. Read brand/palette.mjs in this repo, including ACTIVE_THEME and the personal brand after the theme merge. Use personal colors only. Not agent, not JYPE, not debate. Do not invent a palette. As of the last read, ACTIVE_THEME is fall and the personal accent is #d9620b in light and #f28c38 in dark. Read the file. It wins if those values moved.`,
    `Pictures. When you review one of yesterday's problems, show that page with his writing on it. On top of that, draw what explains the solution. Stock photos and real photos are for a real person or a real place, such as history, where a drawn person is worse than a picture of that person. You draw the rest. Never a full-screen stock image. Math and physics never use a stock image. Those are a graphic model on the screen. When an equation is being worked, show the equation, and show each step.`,
    `Voice. The id is ${p.voiceId}, exported as AP_STUDY_VIDEO_VOICE_ID from server/ap-study-video-voice.js. That file is the only place to change the speaker. Kokoro 82M, British, lang_code b. Weights at ~/Library/Application Support/yanylevin/voice-models/kokoro/kokoro-v1_0.pth and voices/${p.voiceId}.pt. Interpreter: ~/Library/Application Support/yanylevin/voice-speech-venv/bin/python. from kokoro import KPipeline. KPipeline(lang_code="b"), then pipeline(text, voice="${p.voiceId}"). Use that same id on every line. Do not use Orpheus. Orpheus skipped words and the accent changed between clips. After you render, spot-check several lines against the script. If a word is missing, render that line again.`,
    `Assemble the picture and the voice yourself. ffmpeg is at /opt/homebrew/bin/ffmpeg. Do not open a video editor. Do not drive one with computer use.`,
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
