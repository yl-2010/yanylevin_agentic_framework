/**
 * Tap-to-stop voice. The phone posts one recording. Parakeet writes the
 * transcript. A router routes it and never answers.
 * The thread's words are spoken by speakText in voice-speech-client.js.
 *
 * The original file stays for 24 hours so that thread can open it.
 * This module does not take the website's open chat.
 */

import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { holdingRestart } from "./restart-hold.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const VOICE_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
export const VOICE_KEEP_MS = 24 * 60 * 60 * 1000;
const TRANSCRIBE_PORT = Number(process.env.VOICE_TRANSCRIBE_PORT) || 3017;

/** Leftover note for a live voice turn. The recording path does not use it. */
export const VOICE_TURN_NOTE =
  "This request was spoken. You are the voice on this call, and you do the Personal Agent work in this same turn. Talk in short spoken sentences. The final text is what he hears. Do the lookup or the change here. If the task is really hard, start a subagent on Opus, effort high. A normal question stays on this turn.";

const AUDIO_TYPES = new Set([
  "application/octet-stream",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/m4a",
  "audio/x-m4a",
  "audio/mp4",
  "audio/aac",
  "audio/x-caf",
  "audio/pcm",
  "audio/l16",
  "audio/x-pcm",
]);

/**
 * @param {unknown} header
 */
function multipartField(body, contentType, field) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ""));
  if (!match) return null;
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  let cursor = 0;
  while (cursor < body.length) {
    const at = body.indexOf(boundary, cursor);
    if (at < 0) break;
    let part = at + boundary.length;
    if (body.subarray(part, part + 2).toString() === "--") break;
    if (body.subarray(part, part + 2).toString() === "\r\n") part += 2;
    const headerEnd = body.indexOf("\r\n\r\n", part);
    if (headerEnd < 0) break;
    const headers = body.subarray(part, headerEnd).toString("utf8");
    const next = body.indexOf(boundary, headerEnd + 4);
    const dataEnd = next >= 0 ? next - 2 : body.length;
    const data = body.subarray(headerEnd + 4, Math.max(headerEnd + 4, dataEnd));
    const name = /name="([^"]+)"/.exec(headers)?.[1] || "";
    if (name === field) {
      const mime = /Content-Type:\s*([^\r\n;]+)/i.exec(headers)?.[1]?.trim() || "";
      return { body: data, mime };
    }
    cursor = next >= 0 ? next : body.length;
  }
  return null;
}

/**
 * The Voice tab's pick, the same `modelChoice` the chat sends, as JSON in a form
 * field. undefined when the form has none, as from the watch or an older app.
 * @param {{ body: Buffer }|null} part
 */
function choiceField(part) {
  const text = part ? part.body.toString("utf8").trim() : "";
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, "modelChoice is not JSON");
  }
}

/**
 * Audio bytes from a raw body or a multipart form, and the form's
 * `modelChoice` and `device`, which is phone, pad or watch.
 * @param {Buffer} body
 * @param {string} contentType
 */
export function recordingPayload(body, contentType) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || []);
  const type = String(contentType || "");
  if (/multipart\/form-data/i.test(type)) {
    const file = multipartField(buf, type, "audio");
    if (!file || file.body.length < 2) {
      const err = new Error("empty recording");
      err.status = 400;
      throw err;
    }
    return {
      bytes: file.body,
      mime: voiceRecordingType(file.mime) || "application/octet-stream",
      modelChoice: choiceField(multipartField(buf, type, "modelChoice")),
      device: multipartField(buf, type, "device")?.body.toString("utf8").trim() || "",
    };
  }
  const mime = voiceRecordingType(type);
  if (!mime) {
    const err = new Error("unsupported audio type");
    err.status = 415;
    throw err;
  }
  if (buf.length < 2) {
    const err = new Error("empty recording");
    err.status = 400;
    throw err;
  }
  return { bytes: buf, mime };
}

export function voiceRecordingType(header) {
  const type = String(header || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return AUDIO_TYPES.has(type) ? type : "";
}

/**
 * The words to say for a reply: no markdown, a link by its site, and a
 * full stop after each list item so the voice pauses there.
 * @param {string} raw
 */
export function speakableText(raw) {
  return String(raw || "")
    .replace(/```[\s\S]*?(?:```|$)/g, "\nThe code is in the chat.\n")
    .replace(/!?\[(.*?)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/(?:www\.)?([^\s/?#<>)"']+[^\s/?#<>)"'.,;:!?])[^\s<>)"']*?(?=[.,;:!?]*(?:[\s<>)"']|$))/gi, "$1")
    .split("\n")
    .map(speakableLine)
    .join(" ")
    .replace(/[*_`]/g, "")
    .replace(/<\s*(?=[$\d])/g, "less than ")
    .replace(/>\s*(?=[$\d])/g, "more than ")
    .replace(/~\s*(?=[$\d])/g, "about ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A heading, a list item, or a table row as a sentence. Other lines stay as they are. */
function speakableLine(line) {
  if (/^[\s|:-]*-{3,}[\s|:-]*$/.test(line)) return "";
  const row = /^\s*\|(.*)\|\s*$/.exec(line);
  const item = row || /^\s*(?:[-*+•]|\d{1,2}[.)]|#{1,6})\s+(.*)$/.exec(line);
  if (!item) return line;
  const words = row
    ? row[1].split("|").map((cell) => cell.trim()).filter(Boolean).join(", ")
    : item[1].trim();
  return !words || /[.!?:;,…][*_`"')]*$/.test(words) ? words : `${words}.`;
}

/**
 * @param {string} raw
 */
export function voiceSummaryLine(raw) {
  const text = speakableText(raw);
  const sentence = text.split(/(?<=[.!?])\s/)[0] || text;
  return sentence.replace(/\s+/g, " ").trim().slice(0, 140);
}

function httpError(status, message) {
  const err = new Error(message);
  /** @type {any} */ (err).status = status;
  return err;
}

function recordingsRoot() {
  const override = String(process.env.VOICE_RECORDINGS_DIR || "").trim();
  if (override) return override;
  return join(homedir(), "Library", "Application Support", "yanylevin", "voice-recordings");
}

/**
 * @param {string} email
 */
function userDir(email) {
  const safe = String(email || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.@+-]/g, "_");
  return join(recordingsRoot(), safe || "unknown");
}

/**
 * @param {Buffer} bytes
 * @param {string} mime
 */
export function sniffRecording(bytes, mime) {
  const head = bytes.subarray(0, 12);
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WAVE") {
    return "wav";
  }
  if (head.subarray(0, 4).toString("latin1") === "caff") return "caf";
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return "m4a";
  const type = String(mime || "").toLowerCase();
  if (type.includes("wav")) return "wav";
  if (type.includes("m4a") || type.includes("mp4") || type.includes("aac")) return "m4a";
  if (type.includes("caf")) return "caf";
  return "pcm";
}

/**
 * @param {Buffer} pcm
 * @param {number} rate
 */
export function wavFromPcm(pcm, rate) {
  const sampleRate = Number(rate) > 0 ? Number(rate) : 16000;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function runFile(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, stdout, stderr) => {
      if (err) {
        const wrapped = new Error(String(stderr || err.message || "convert failed"));
        reject(wrapped);
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

/**
 * @param {string} src
 * @param {string} dest
 */
async function toWav16k(src, dest) {
  await runFile("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", src, dest]);
}

/**
 * Sync check for a voice router or thread that is still in a turn.
 * personal-agent registers the live one. Tests can replace it.
 * @type {(email: string) => boolean}
 */
let voiceThreadsBusy = () => false;

/** @param {(email: string) => boolean} fn */
export function setVoiceThreadsProbe(fn) {
  voiceThreadsBusy = typeof fn === "function" ? fn : () => false;
}

/** Stubs so the old utterance hooks in personal-agent.js stay callable. */
export function registerVoiceSessions() {}
export function attachVoiceUserMessage() {}
export function bindVoiceUtterance() {}
export function replaceVoiceUserText(turn) {
  return String(turn || "");
}
export function takeVoiceTextBeforeSend() {
  return "";
}
export function onVoiceTurnFinished() {}
export function onVoiceUtteranceDropped() {}

let transcribeChild = null;
let transcribeReady = null;

function transcribePython() {
  const venv = join(
    homedir(),
    "Library",
    "Application Support",
    "yanylevin",
    "voice-speech-venv",
    "bin",
    "python3"
  );
  return venv;
}

async function transcribeHealth() {
  const res = await fetch(`http://127.0.0.1:${TRANSCRIBE_PORT}/health`, {
    signal: AbortSignal.timeout(1500),
  });
  if (!res.ok) throw new Error("transcribe down");
  return res.json();
}

function startTranscriber() {
  if (transcribeChild && transcribeChild.exitCode == null) return;
  const py = transcribePython();
  transcribeChild = spawn(py, [join(repoRoot, "server", "voice-transcribe.py"), "--port", String(TRANSCRIBE_PORT)], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HF_HUB_OFFLINE: "1" },
  });
  transcribeChild.stdout?.on("data", (chunk) => {
    process.stderr.write(String(chunk));
  });
  transcribeChild.stderr?.on("data", (chunk) => {
    process.stderr.write(String(chunk));
  });
  transcribeChild.on("exit", () => {
    transcribeReady = null;
  });
}

function waitUntilTranscriberReady() {
  return (async () => {
    for (let i = 0; i < 120; i += 1) {
      try {
        const health = await transcribeHealth();
        if (health?.ready) return;
        if (health?.reason === "parakeet-missing") throw new Error("parakeet-missing");
      } catch (err) {
        if (String(err?.message || err) === "parakeet-missing") throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error("parakeet-not-loaded");
  })();
}

async function ensureTranscriber() {
  try {
    const health = await transcribeHealth();
    if (health?.ready) return;
  } catch {
    if (!transcribeChild || transcribeChild.exitCode != null) startTranscriber();
  }
  if (!transcribeReady) transcribeReady = waitUntilTranscriberReady();
  await transcribeReady;
}

/**
 * @param {Buffer} wav
 */
export async function transcribeWav(wav) {
  await ensureTranscriber();
  const res = await fetch(`http://127.0.0.1:${TRANSCRIBE_PORT}/transcribe`, {
    method: "POST",
    headers: {
      "Content-Type": "audio/wav",
      "Content-Length": String(wav.length),
    },
    body: wav,
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "transcribe-failed");
  return String(data.text || "").trim();
}

/**
 * The watch has no selector. It uses the last pick its person made in the
 * Voice tab, and this until there is one.
 */
const WATCH_START = { model: "opus", effort: "medium" };

/** The router of a recording with no pick, and of a desk from before 2026-12-29. */
const UNPICKED_MODEL = "sonnet";

/**
 * One desk per person. It has one router for each model, and the reply cards
 * of all of them.
 * @param {object} deps
 */
export function createVoiceDesk(deps) {
  const now = () => (typeof deps.now === "function" ? deps.now() : Date.now());
  /** @type {Map<string, number>} */
  const busy = new Map();
  /** Reply wavs still being spoken. Separate from `busy`, which is the recording only. */
  /** @type {Map<string, number>} */
  const speaking = new Map();
  /** @type {Map<string, Promise<void>>} */
  const tails = new Map();
  /** @type {Map<string, Promise<void>>} */
  const deskLocks = new Map();

  /**
   * One desk.json writer at a time. A progress card must not be dropped
   * when the recording's final save lands later.
   * @param {string} email
   * @param {() => Promise<any>} fn
   */
  function withDesk(email, fn) {
    const prev = deskLocks.get(email) || Promise.resolve();
    const run = prev.then(fn, fn);
    deskLocks.set(
      email,
      run.then(
        () => {},
        () => {}
      )
    );
    return run;
  }

  async function loadDesk(email) {
    const dir = userDir(email);
    try {
      const raw = JSON.parse(await readFile(join(dir, "desk.json"), "utf8"));
      // Before 2026-12-29 a desk had one router, and it ran on Sonnet.
      // It was orchestratorId before 2026-12-22.
      const only = String(raw.routerId || raw.orchestratorId || "");
      return {
        /** @type {Record<string, string>} session id by model key */
        routers: { ...(only ? { [UNPICKED_MODEL]: only } : {}), ...raw.routers },
        /** The last `modelChoice` this person sent. */
        lastPick: raw.lastPick || null,
        replies: Array.isArray(raw.replies) ? raw.replies : [],
      };
    } catch {
      return { routers: {}, lastPick: null, replies: [] };
    }
  }

  async function saveDesk(email, desk) {
    const dir = userDir(email);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "desk.json"), JSON.stringify(desk));
  }

  async function purge(email) {
    const dir = userDir(email);
    const t = now();
    let names = [];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "desk.json") continue;
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) continue;
      if (t - info.mtimeMs > VOICE_KEEP_MS) await rm(path, { force: true }).catch(() => {});
    }
    await withDesk(email, async () => {
      const current = await loadDesk(email);
      const kept = [];
      for (const row of current.replies) {
        const path = join(dir, `${row.id}.reply.wav`);
        const info = await stat(path).catch(() => null);
        if (!info) continue;
        if (t - info.mtimeMs > VOICE_KEEP_MS) {
          await rm(path, { force: true }).catch(() => {});
          continue;
        }
        kept.push(row);
      }
      if (kept.length !== current.replies.length) {
        current.replies = kept;
        await saveDesk(email, current);
      }
    });
  }

  /**
   * Recording desk, a voice thread still in a turn, or a reply wav still
   * being spoken. The phone and the watch both read this.
   * @param {string} email
   */
  function agentsBusy(email) {
    if ((busy.get(email) || 0) > 0) return true;
    if ((speaking.get(email) || 0) > 0) return true;
    const probe = typeof deps.threadsBusy === "function" ? deps.threadsBusy : voiceThreadsBusy;
    try {
      return probe(email) === true;
    } catch (err) {
      console.error("[voice] threads", err);
      return false;
    }
  }

  function publicState(email, desk) {
    return {
      ok: true,
      // Recording desk only. The phone and the watch also read `agents`.
      status: (busy.get(email) || 0) > 0 ? "busy" : "idle",
      agents: agentsBusy(email) ? "busy" : "idle",
      replies: (desk.replies || []).map((row) => ({
        id: row.id,
        summary: row.summary,
        audioUrl: `api/home/agent/voice/audio/${encodeURIComponent(row.id)}`,
        played: Boolean(row.played),
      })),
    };
  }

  /**
   * Write one spoken reply and add its card. A repeat of a line already
   * on the desk does not add a second card.
   * @param {string} email
   * @param {string} spoken
   * @param {string} summary
   */
  async function writeReply(email, spoken, summary) {
    speaking.set(email, (speaking.get(email) || 0) + 1);
    try {
      const said = speakableText(spoken);
      const line = voiceSummaryLine(summary || said);
      if (!said || !line) return { error: "empty" };
      const prior = await loadDesk(email);
      if (prior.replies.some((row) => speakableText(row.spoken) === said)) {
        return { duplicate: true, spoken: said, summary: line };
      }
      let audio;
      try {
        audio = await deps.speak(said);
      } catch (err) {
        return { error: err instanceof Error ? err.message : "speak failed" };
      }
      const pcm = audio?.pcm;
      if (!pcm?.length) return { error: "no audio" };
      const replyId = randomUUID();
      const dir = userDir(email);
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${replyId}.reply.wav`);
      await writeFile(path, wavFromPcm(pcm, audio.sampleRate || 24000));
      const saved = await withDesk(email, async () => {
        const current = await loadDesk(email);
        if (current.replies.some((row) => speakableText(row.spoken) === said)) return false;
        current.replies.push({
          id: replyId,
          summary: line,
          spoken: said,
          played: false,
          at: now(),
        });
        await saveDesk(email, current);
        return true;
      });
      if (!saved) {
        await rm(path, { force: true }).catch(() => {});
        return { duplicate: true, spoken: said, summary: line };
      }
      return { id: replyId, spoken: said, summary: line };
    } finally {
      speaking.set(email, Math.max(0, (speaking.get(email) || 1) - 1));
    }
  }

  /**
   * @param {string} email
   * @param {string} model
   * @param {string} routerId
   */
  function rememberRouter(email, model, routerId) {
    const id = String(routerId || "").trim();
    if (!id) return Promise.resolve();
    return withDesk(email, async () => {
      const current = await loadDesk(email);
      current.routers[model] = id;
      await saveDesk(email, current);
    });
  }

  /** @param {string} email @param {object} choice */
  function rememberPick(email, choice) {
    return withDesk(email, async () => {
      const current = await loadDesk(email);
      current.lastPick = choice;
      await saveDesk(email, current);
    });
  }

  /** The watch's model. A saved pick can name a model that is gone since. @param {string} email */
  async function watchChoice(email) {
    const { lastPick } = await loadDesk(email);
    const kept = lastPick ? await Promise.resolve(deps.choose(email, lastPick)).catch(() => null) : null;
    return kept || WATCH_START;
  }

  async function handle(email, id, bytes, mime, sampleRate, choice) {
    const dir = userDir(email);
    await mkdir(dir, { recursive: true });
    await purge(email);
    const kind = sniffRecording(bytes, mime);
    const original = join(dir, `${id}.${kind}`);
    let stored = bytes;
    if (kind === "pcm") {
      const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 16000;
      stored = wavFromPcm(bytes, rate);
      await writeFile(join(dir, `${id}.wav`), stored);
    } else {
      await writeFile(original, bytes);
    }
    const audioPath = kind === "pcm" ? join(dir, `${id}.wav`) : original;
    const wavPath = join(dir, `${id}.16k.wav`);
    try {
      if (kind === "pcm") {
        await toWav16k(audioPath, wavPath);
      } else {
        await toWav16k(original, wavPath);
      }
    } catch (err) {
      console.error("[voice] convert", err);
      return;
    }
    let transcript = "";
    try {
      const wav = await readFile(wavPath);
      transcript = String(await deps.transcribe(wav)).trim();
    } catch (err) {
      console.error("[voice] transcribe", err);
      return;
    } finally {
      await rm(wavPath, { force: true }).catch(() => {});
    }
    if (!transcript) return;
    const desk = await loadDesk(email);
    const model = choice?.model || UNPICKED_MODEL;
    let routed;
    try {
      routed = await deps.route({
        email,
        transcript,
        audioPath,
        routerId: desk.routers[model] || "",
        choice,
      });
    } catch (err) {
      console.error("[voice] route", err);
      return;
    }
    await rememberRouter(email, model, routed?.routerId);
    const spoken = speakableText(routed?.spoken || "");
    const summary = voiceSummaryLine(routed?.summary || spoken);
    const published = new Set(
      (Array.isArray(routed?.published) ? routed.published : []).map((line) => speakableText(line))
    );
    if (!spoken || !summary || published.has(spoken)) return;
    const added = await writeReply(email, spoken, summary);
    if (added?.error) console.error("[voice] speak", added.error);
  }

  return {
    async recording({ email, bytes, mime, sampleRate, modelChoice, device }) {
      const who = String(email || "").trim();
      if (!who) throw httpError(400, "email required");
      if (!Buffer.isBuffer(bytes) || bytes.length < 2) throw httpError(400, "audio required");
      if (bytes.length > VOICE_AUDIO_MAX_BYTES) throw httpError(413, "audio too large");
      // A pick this person may not make is refused here, before anything starts.
      let choice = modelChoice == null ? null : await deps.choose(who, modelChoice);
      if (choice) await rememberPick(who, choice);
      else if (device === "watch") choice = await watchChoice(who);
      const id = randomUUID();
      busy.set(who, (busy.get(who) || 0) + 1);
      deps.warm?.();
      const run = async () => {
        try {
          await handle(who, id, bytes, mime, sampleRate, choice);
        } catch (err) {
          console.error("[voice] recording", err);
        } finally {
          busy.set(who, Math.max(0, (busy.get(who) || 1) - 1));
        }
      };
      // Orders transcription and the router handoff for this email.
      // route() returns when the clip is handed off, not when the thread
      // finishes, so the next recording is not stuck behind that turn.
      const prev = tails.get(who) || Promise.resolve();
      // The phone already has its answer, so a restart waits for this one.
      const next = holdingRestart((hold) => {
        hold();
        return prev.then(run, run);
      });
      tails.set(who, next);
      return { ok: true, id, status: "busy" };
    },

    async state({ email }) {
      const who = String(email || "").trim();
      await purge(who);
      const desk = await loadDesk(who);
      return publicState(who, desk);
    },

    async publish({ email, spoken, summary }) {
      const who = String(email || "").trim();
      if (!who) throw httpError(400, "email required");
      return writeReply(who, spoken, summary);
    },

    async audio({ email, id }) {
      const who = String(email || "").trim();
      const replyId = String(id || "").trim();
      const desk = await loadDesk(who);
      const row = desk.replies.find((item) => item.id === replyId);
      const path = join(userDir(who), `${replyId}.reply.wav`);
      const bytes = row ? await readFile(path).catch(() => null) : null;
      if (!row || !bytes?.length) {
        if ((busy.get(who) || 0) > 0) throw httpError(409, "busy");
        return null;
      }
      return { ok: true, mime: "audio/wav", sampleRate: 24000, bytes };
    },

    async played({ email, id }) {
      const who = String(email || "").trim();
      if ((busy.get(who) || 0) > 0) throw httpError(409, "busy");
      const replyId = String(id || "").trim();
      const marked = await withDesk(who, async () => {
        const current = await loadDesk(who);
        const row = current.replies.find((item) => item.id === replyId);
        if (!row) return false;
        row.played = true;
        await saveDesk(who, current);
        return true;
      });
      if (!marked) throw httpError(404, "reply not found");
      return { ok: true, id: replyId, played: true };
    },

    async dismiss({ email, id }) {
      const who = String(email || "").trim();
      const replyId = String(id || "").trim();
      const removed = await withDesk(who, async () => {
        const current = await loadDesk(who);
        const row = current.replies.find((item) => item.id === replyId);
        if (!row) return false;
        current.replies = current.replies.filter((item) => item.id !== replyId);
        await saveDesk(who, current);
        return true;
      });
      if (!removed) throw httpError(404, "reply not found");
      await rm(join(userDir(who), `${replyId}.reply.wav`), { force: true }).catch(() => {});
      return { ok: true, id: replyId, dismissed: true };
    },
  };
}

/** @type {ReturnType<typeof createVoiceDesk>|null} */
let live = null;

function productionDeps() {
  return {
    now: () => Date.now(),
    choose: async (email, asked) => {
      const { resolveChoice } = await import("./chat-models.js");
      return resolveChoice({ email, asked })?.picked || null;
    },
    transcribe: (wav) => transcribeWav(wav),
    warm: () => void import("./voice-speech-client.js").then((m) => m.warmNarrator()),
    speak: async (text) => {
      const { speakText } = await import("./voice-speech-client.js");
      return speakText(text);
    },
    route: async (info) => {
      const { speakVoiceTranscript } = await import("./personal-agent.js");
      return speakVoiceTranscript(info.email, info);
    },
  };
}

function desk() {
  if (!live) live = createVoiceDesk(productionDeps());
  return live;
}

/**
 * @param {string} email
 * @param {string} audioBase64
 * @param {string} [mime]
 * @param {unknown} [sampleRate]
 * @param {unknown} [modelChoice]
 * @param {string} [device] phone, pad or watch
 */
export async function postVoiceRecording(email, audioBase64, mime, sampleRate, modelChoice, device) {
  const bytes = Buffer.from(String(audioBase64 || ""), "base64");
  return desk().recording({
    email,
    bytes,
    mime,
    sampleRate: Number(sampleRate) || 0,
    modelChoice,
    device,
  });
}

export async function voiceState(email) {
  return desk().state({ email });
}

/**
 * Speak one line now and add its card. A voice thread calls this before
 * the turn ends. The phone and watch pick the card up on the next poll.
 * @param {string} email
 * @param {string} spoken
 * @param {string} summary
 */
export async function publishVoiceReply(email, spoken, summary) {
  return desk().publish({ email, spoken, summary });
}

export async function voiceAudio(email, id) {
  return desk().audio({ email, id });
}

export async function voicePlayed(email, id) {
  return desk().played({ email, id });
}

export async function voiceDismiss(email, id) {
  return desk().dismiss({ email, id });
}
