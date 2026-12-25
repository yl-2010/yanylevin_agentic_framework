/**
 * Client for server/voice-speech.py on 127.0.0.1.
 * A frame of caller audio goes in. A frame of model audio and text comes
 * out. It does not wait on a silence timer or a route word.
 *
 * Spoken replies come from the narrator service on port 3018 when there is
 * one. If it is down or fails, Orpheus Dan says the reply through /speak.
 * Do not point it at a public host. There is no hosted speech API.
 */

export const SPEECH_HOST = "127.0.0.1";
export const SPEECH_PORT = 3016;
export const NARRATOR_PORT = 3018;
export const MOUTH_RATE = 24000;
export const FRAME_SAMPLES = 3200;
const STEP_MS = 60_000;
const OPEN_MS = 120_000;
/** Silence frames after a clip, so the model can finish a reply. Not a pause detector. */
const REPLY_FRAMES = 120;

let mouthOpen = false;

/** Drop the remembered session. The next turn calls open again. */
export function forgetMouth() {
  mouthOpen = false;
}

export function assertLocalSpeechUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw speechError("speech-url", "voice speech URL is not a URL");
  }
  if (url.protocol !== "http:" || url.hostname !== SPEECH_HOST) {
    throw speechError("speech-url", "voice speech stays on http://127.0.0.1");
  }
  if (url.username || url.password) {
    throw speechError("speech-url", "voice speech URL does not take credentials");
  }
  return url.origin;
}

export function speechUrl() {
  const raw =
    process.env.VOICE_SPEECH_URL ||
    `http://${SPEECH_HOST}:${process.env.VOICE_SPEECH_PORT || SPEECH_PORT}`;
  return assertLocalSpeechUrl(raw);
}

export function narratorUrl() {
  return assertLocalSpeechUrl(process.env.VOICE_NARRATOR_URL || `http://${SPEECH_HOST}:${NARRATOR_PORT}`);
}

function speechError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function asMouthError(error) {
  if (error?.code === "speech-url") return error;
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return error;
  if (error?.code && error.code !== "ABORT_ERR") return error;
  return speechError("haru-down");
}

function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readJson(res) {
  const raw = await res.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function framesFrom(data) {
  const rows = Array.isArray(data?.frames) ? data.frames : [];
  return rows.map((frame) => ({
    index: frame.index,
    text: typeof frame.text === "string" ? frame.text : "",
    sampleRate: frame.sampleRate || MOUTH_RATE,
    speaking: Boolean(frame.speaking),
    yielded: Boolean(frame.yielded),
    cut: Boolean(frame.cut),
    pcm: frame.audio ? Buffer.from(frame.audio, "base64") : Buffer.alloc(0),
  }));
}

export async function openMouth({ signal } = {}) {
  const res = await fetch(`${speechUrl()}/mouth/open`, {
    method: "POST",
    headers: { "Content-Length": "0" },
    signal: withTimeout(signal, OPEN_MS),
  }).catch((error) => {
    throw asMouthError(error);
  });
  const data = await readJson(res);
  if (!res.ok) {
    mouthOpen = false;
    throw speechError(data.error || "haru-not-loaded");
  }
  mouthOpen = true;
  return framesFrom(data);
}

export async function stepMouth(audio, { sampleRate = 16000, signal } = {}) {
  if (!audio || typeof audio.byteLength !== "number" || audio.byteLength < 2) {
    throw speechError("empty-audio");
  }
  if (audio.byteLength % 2 !== 0) {
    throw speechError("odd-pcm");
  }
  const body = Buffer.isBuffer(audio) ? audio : Buffer.from(audio);
  const res = await fetch(`${speechUrl()}/mouth/step`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Sample-Rate": String(sampleRate),
      "Content-Length": String(body.length),
    },
    body,
    signal: withTimeout(signal, STEP_MS),
  }).catch((error) => {
    throw asMouthError(error);
  });
  const data = await readJson(res);
  if (res.status === 409 && data.error === "no-session") {
    mouthOpen = false;
    throw speechError("no-session");
  }
  if (!res.ok) {
    throw speechError(data.error || "haru-down");
  }
  return framesFrom(data);
}

export async function closeMouth({ signal } = {}) {
  mouthOpen = false;
  const res = await fetch(`${speechUrl()}/mouth/close`, {
    method: "POST",
    headers: { "Content-Length": "0" },
    signal: withTimeout(signal, 1500),
  }).catch((error) => {
    throw asMouthError(error);
  });
  if (res.status !== 204 && !res.ok) {
    throw speechError("close-failed");
  }
}

/** Load the narrator while the agent is still working. Never throws. */
export async function warmNarrator() {
  await fetch(`${narratorUrl()}/warm`, { method: "POST", signal: AbortSignal.timeout(1500) }).catch(() => {});
}

async function speakAt(base, words, signal) {
  const body = Buffer.from(JSON.stringify({ text: words }));
  const res = await fetch(`${base}/speak`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": String(body.length) },
    body,
    // A long reply takes longer than STEP_MS to say.
    signal: withTimeout(signal, STEP_MS + words.length * 100),
  }).catch((error) => {
    throw asMouthError(error);
  });
  const data = await readJson(res);
  if (!res.ok || !data.audio) throw speechError(data.error || "haru-down");
  return { pcm: Buffer.from(data.audio, "base64"), sampleRate: data.sampleRate || MOUTH_RATE };
}

/**
 * Say one finished line. Returns 24 kHz mono s16le.
 * The narrator service speaks. Orpheus Dan steps in when it cannot.
 * @param {string} text
 */
export async function speakText(text, { signal } = {}) {
  const words = String(text || "").trim();
  if (!words) throw speechError("empty-text");
  try {
    return await speakAt(narratorUrl(), words, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error("[voice] narrator", error?.code || error?.name || error);
  }
  return speakAt(speechUrl(), words, signal);
}

export async function speechHealth({ signal } = {}) {
  const res = await fetch(`${speechUrl()}/health`, {
    signal: withTimeout(signal, 1500),
  }).catch((error) => {
    throw asMouthError(error);
  });
  if (!res.ok) throw speechError("haru-down");
  return res.json();
}

function turnStopped(frames) {
  return frames.some((frame) => frame.cut || (frame.yielded && !frame.speaking));
}

/**
 * Feed one clip, then silence frames, until the model yields.
 * `cut` means the model stopped on a frame that contained the caller.
 * A quiet yield means the reply ended. Neither one is a timer.
 */
export async function* mouthTurn(audio, { sampleRate = 16000, signal, silenceFrames = REPLY_FRAMES } = {}) {
  if (!mouthOpen) {
    for (const frame of await openMouth({ signal })) yield frame;
  }
  let frames;
  try {
    frames = await stepMouth(audio, { sampleRate, signal });
  } catch (error) {
    if (error?.code !== "no-session") throw error;
    for (const frame of await openMouth({ signal })) yield frame;
    frames = await stepMouth(audio, { sampleRate, signal });
  }
  for (const frame of frames) yield frame;
  if (turnStopped(frames)) return;
  const samples = Math.round((FRAME_SAMPLES * sampleRate) / MOUTH_RATE);
  const count = Math.max(2, samples + (samples % 2));
  const silence = Buffer.alloc(count * 2);
  for (let i = 0; i < silenceFrames; i += 1) {
    if (signal?.aborted) return;
    const more = await stepMouth(silence, { sampleRate, signal });
    for (const frame of more) yield frame;
    if (turnStopped(more)) return;
  }
}
