/**
 * Morning AP video. Opus has already written today's PDF and graded yesterday.
 * This starts a Grok 4.7 high agent, Fast off, and returns without waiting.
 * createLocalCursorAgent turns computer use on. promptWithAuthRetry's
 * Agent.prompt does not pass that agent. There is no Auto, Claude, or Opus fallback.
 */

import { readFile } from "node:fs/promises";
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
async function studyPaths(date) {
  const { apPaths } = await import("./ap-study.js");
  const P = apPaths();
  const day = join(P.days, date);
  return {
    root: P.root,
    day,
    videoJson: join(day, "video.json"),
    playlist: join(P.root, "video-playlist.json"),
    work: join(day, "video"),
    keep: join(day, "keep-video-files"),
    packet: join(day, "packet.json"),
    yesterday: previousDate(date),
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
 * @param {{ date: string, root: string, voiceId: string, yesterday: string, packet: string, playlist: string, videoJson: string, work: string, keep: string }} p
 */
function buildVideoPrompt(p) {
  const yday = p.yesterday ? join(p.root, "days", p.yesterday) : "";
  const yPacket = yday ? join(yday, "packet.json") : "yesterday's packet.json";
  const yGrade = yday ? join(yday, "grade.json") : "yesterday's grade.json";
  return [
    `You are making the AP study video for ${p.date}.`,
    `Opus already made today's PDF and graded yesterday. Do not redo the packet or the red notes.`,
    `The video has two parts. First, review yesterday's packet completely, including the grading in ${yGrade}. The packet is ${yPacket}. Second, teach the Learn section of today's packet. That is the learn cards in ${p.packet}. Teach them. Do not read the PDF aloud.`,
    `The data root is ${p.root}, the ap-study folder from apPaths. Today's folder is ${join(p.root, "days", p.date)}.`,
    `Edit in Final Cut Pro on this Mac. Use the shell for files, the voice render, and exports. Use computer use when a command cannot drive the window.`,
    `The voiceover is local Orpheus, model orpheus-3b-0.1-ft, on this Mac. The voice id is ${p.voiceId}. That is British Orpheus Dan. It is the prompt prefix "${p.voiceId}: " before the text, and the JSON field voice. The id is exported as AP_STUDY_VIDEO_VOICE_ID from server/ap-study-video-voice.js. Use ${p.voiceId}. Do not hunt for a different voice.`,
    `You run on this Mac. Do not start a cloud agent. Parallel subagents are allowed. Use Grok 4.7 high, or another first-party Cursor model. Not fast mode. Not Claude, Opus, or any third-party model. Subagents that edit, speak, or upload run on this Mac too. A cloud subagent is only for a read that needs no Mac app.`,
    `Make it well edited. Voiceover plus visuals and animation.`,
    `The playlist id is in ${p.playlist}. Reuse it. Do not create a second playlist.`,
    `Upload with computer use as an unlisted video on Yan's YouTube channel @yanylevin, into that playlist.`,
    `Read .cursor/skills/personal-browser/SKILL.md before any browser. Logged-in pages start in Ardia. Do not use the IDE browser. Do not print or type passwords. On 2FA, wait about 30 seconds for a phone tap, otherwise use SMS or email. Never trigger password recovery.`,
    `Put working files under ${p.work} so a later delete is that one folder. Record the Final Cut library path in ${p.videoJson} as libraryPath, so the delete is not a guess.`,
    `After a successful upload, write youtubeUrl, playlistId, and videoId into ${p.videoJson} before you delete anything. Then delete the local Final Cut project, the exported video, downloaded images, and the other video working files.`,
    `If ${p.keep} exists, do not delete those files.`,
    `If ${p.videoJson} already has a youtubeUrl, stop.`,
  ].join("\n\n");
}

/**
 * @param {string} date
 */
async function launch(date) {
  let agent = null;
  /** @type {typeof import("./cursor-sdk-auth.js")|null} */
  let sdk = null;
  let held = false;
  try {
    const paths = await studyPaths(date);
    if (await uploadAlreadyDone(paths.videoJson, date)) return;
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
    if (status === "error") {
      console.error(`[ap-study-video] ${date} failed`, result?.error || result?.result || status);
    } else {
      console.log(`[ap-study-video] ${date} finished status=${result?.status || "unknown"}`);
    }
  } catch (err) {
    console.error(`[ap-study-video] ${date}`, err instanceof Error ? err.message : err);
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
 * Kick the video agent and return. A second call for the same date does nothing while the first is in flight.
 * Errors are logged. This does not throw into the scheduler.
 * @param {string} date
 */
export function startApStudyVideoAgent(date) {
  const key = String(date || "").trim();
  if (!key) return;
  if (inflight.has(key)) {
    console.log(`[ap-study-video] ${key} already in flight`);
    return;
  }
  inflight.add(key);
  void launch(key)
    .catch((err) => {
      console.error(`[ap-study-video] ${key}`, err instanceof Error ? err.message : err);
    })
    .finally(() => {
      inflight.delete(key);
    });
}
