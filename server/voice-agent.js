/**
 * Voice session on the agent worker.
 * One Personal Agent session per call. Scratch until the summary is written.
 * One device listens. Dormant is not the summary. The summary waits until the
 * session is dormant and every agent turn and spoken line is finished, then
 * one more minute.
 *
 * The live call is Composer 2.5 Fast. That model talks and does the work.
 * Nothing here asks a local model to stay or to start an agent, and nothing
 * here calls LM Studio on port 1234.
 *
 * The mouth is voice-speech-client.js, Haru on 127.0.0.1:3016.
 * Speak chunks the phone polls carry Haru's audio with an empty text
 * field, so the phone does not start a second voice. Composer's sentences
 * are the spoken text on `lines`.
 */

import { randomUUID } from "node:crypto";
import { closeMouth, mouthTurn } from "./voice-speech-client.js";
import { readdir, readFile, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { chatHistoryAbsDir, PRASHAM_EMAIL, YAN_EMAIL } from "./onedrive-projects.js";

export const VOICE_COOLDOWN_MS = 60_000;
export const VOICE_HEARTBEAT_MS = 5_000;
export const VOICE_HEARTBEAT_MISSES = 2;
export const VOICE_SPEAK_WORDS = 12;

export const VOICE_TURN_NOTE =
  "This request was spoken. You are the voice on this call, and you do the Personal Agent work in this same turn. Talk in short spoken sentences. The final text is what he hears. Do the lookup or the change here. If the task is really hard, start the hard subagent. A normal question stays on this turn.";

/** @type {Map<string, { text: string, sent: boolean, bag: any }>} */
const utteranceSlots = new Map();

/**
 * @param {unknown} raw
 * @returns {"phone"|"pad"|""}
 */
export function normalizeVoiceDevice(raw) {
  const d = String(raw || "")
    .trim()
    .toLowerCase();
  if (d === "phone" || d === "pad") return d;
  return "";
}

/**
 * Pull one speakable piece off the front of a streaming buffer.
 * A sentence if one is finished, otherwise about twelve words.
 * @param {string} buffer
 * @param {boolean} flush
 * @returns {{ piece: string, rest: string }|null}
 */
export function splitSpeakable(buffer, flush) {
  const text = String(buffer || "");
  const sentence = text.match(/^[\s\S]*?[.!?]+(?=\s|$)/);
  if (sentence && sentence[0].trim()) {
    return { piece: sentence[0].trim(), rest: text.slice(sentence[0].length) };
  }
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length >= VOICE_SPEAK_WORDS) {
    const piece = words.slice(0, VOICE_SPEAK_WORDS).join(" ");
    const at = text.indexOf(words[VOICE_SPEAK_WORDS - 1]);
    const rest = at >= 0 ? text.slice(at + words[VOICE_SPEAK_WORDS - 1].length) : "";
    return { piece, rest };
  }
  if (flush && text.trim()) return { piece: text.trim(), rest: "" };
  return null;
}

/**
 * @param {string} turn
 * @param {string} text
 */
export function replaceVoiceUserText(turn, text) {
  const marker = "\nUser:\n";
  const src = String(turn || "");
  const at = src.lastIndexOf(marker);
  if (at < 0) return src;
  return src.slice(0, at + marker.length) + text;
}

/**
 * @param {string} id
 * @param {string} text
 */
export function openUtteranceSlot(id, text) {
  const slot = { text: String(text || ""), sent: false, bag: null };
  utteranceSlots.set(id, slot);
  return slot;
}

/**
 * @param {string} id
 * @param {{ turnOpts?: object, userMessage?: object }} bag
 */
export function bindVoiceUtterance(id, bag) {
  const slot = utteranceSlots.get(id);
  if (!slot) return;
  slot.bag = bag || null;
}

/**
 * @param {string} id
 * @param {object} row
 */
export function attachVoiceUserMessage(id, row) {
  const slot = utteranceSlots.get(id);
  if (slot?.bag) slot.bag.userMessage = row;
}

/**
 * A later transcript may replace the line until agent.send.
 * @param {string} id
 * @param {string} text
 */
export function offerVoiceTranscript(id, text) {
  const slot = utteranceSlots.get(id);
  const next = String(text || "").trim();
  if (!slot || slot.sent || !next) return false;
  slot.text = next;
  if (slot.bag?.turnOpts) {
    slot.bag.turnOpts.bubble = next;
    if (slot.bag.turnOpts.promptPlan) {
      slot.bag.turnOpts.promptPlan.turn = replaceVoiceUserText(
        slot.bag.turnOpts.promptPlan.turn,
        next
      );
    }
  }
  if (slot.bag?.userMessage) slot.bag.userMessage.content = next;
  return true;
}

/**
 * Marks the send as gone. Returns the text Grok should hear.
 * @param {string} id
 */
export function takeVoiceTextBeforeSend(id) {
  const slot = utteranceSlots.get(id);
  if (!slot) return "";
  slot.sent = true;
  const text = String(slot.text || "");
  if (slot.bag?.userMessage && text) slot.bag.userMessage.content = text;
  return text;
}

/**
 * @param {string} raw
 * @param {{ role: string }[]} turns
 * @returns {{ role: "user"|"assistant", text: string }[]|null}
 */
export function parseSummaryBubbles(raw, turns) {
  const src = String(raw || "").trim();
  if (!src || !Array.isArray(turns) || !turns.length) return null;
  const stripped = src
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  let data;
  try {
    data = JSON.parse(stripped);
  } catch {
    return null;
  }
  const bubbles = data?.bubbles;
  if (!Array.isArray(bubbles) || bubbles.length !== turns.length) return null;
  /** @type {{ role: "user"|"assistant", text: string }[]} */
  const out = [];
  for (let i = 0; i < turns.length; i++) {
    const bubble = bubbles[i];
    const role = bubble?.role === "assistant" || bubble?.role === "user" ? bubble.role : "";
    const text = String(bubble?.text || bubble?.content || "").trim();
    if (!text || role !== turns[i].role) return null;
    out.push({ role, text });
  }
  return out;
}

/**
 * @param {{ role: string, text: string, spoken?: string, full?: string, at?: string }[]} turns
 */
export function summaryPrompt(turns) {
  const lines = [
    "Write the chat bubbles for a voice conversation that already happened.",
    "Return JSON only. No tools. Do not edit files. Do not call tools.",
    'Shape: {"bubbles":[{"role":"user"|"assistant","text":"..."}]}',
    `There are ${turns.length} turns. Return one bubble per turn, same order, same roles.`,
    "Each bubble is a short summary of that turn. Not a verbatim line. Not a transcript of the audio.",
    "A user bubble summarizes what he said. An assistant bubble summarizes what the agent answered, including the result.",
    "Do not paste the full tool answer. Do not keep only the short sentence that was spoken.",
    "",
    "Turns:",
  ];
  turns.forEach((turn, i) => {
    lines.push(`${i + 1}. ${turn.role} at ${turn.at || ""}`);
    lines.push(String(turn.text || ""));
    if (turn.role === "assistant" && turn.spoken && turn.spoken !== turn.text) {
      lines.push(`Spoken aloud: ${turn.spoken}`);
    }
    if (turn.role === "assistant" && turn.full && turn.full !== turn.text) {
      lines.push(`Full answer: ${turn.full}`);
    }
  });
  return lines.join("\n");
}

export function summaryRetryPrompt(turns) {
  return `${summaryPrompt(turns)}\n\nThe last reply was not one JSON bubble per turn. Return JSON only.`;
}

function httpError(status, message) {
  const err = new Error(message);
  /** @type {any} */ (err).status = status;
  return err;
}


/**
 * @param {object} deps
 */
export function createVoiceBook(deps) {
  /** @type {Map<string, any>} */
  const bySession = new Map();
  /** @type {Map<string, string>} */
  const byEmail = new Map();
  const now = () => (typeof deps.now === "function" ? deps.now() : Date.now());
  const schedule =
    deps.schedule ||
    ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return () => clearTimeout(t);
    });

  function findEmailCall(email) {
    const sid = byEmail.get(email);
    return sid ? bySession.get(sid) : null;
  }

  async function save(call) {
    if (typeof deps.saveLedger !== "function") return;
    await deps.saveLedger(call.email, ledgerSnapshot(call)).catch(() => {});
  }

  function clearTimer(call) {
    if (call.cancelTimer) call.cancelTimer();
    call.cancelTimer = null;
  }

  async function idle(call) {
    if (call.pendingSpeak?.size > 0 || call.compressing || call.voicing) return false;
    const session = deps.session ? deps.session(call.sessionId) : null;
    if (session) {
      if (session.status === "running") return false;
      if ((session.turnQueue || []).length > 0) return false;
    }
    if (typeof deps.runningHas === "function") {
      const ids = await deps.runningHas(call.email);
      if (Array.isArray(ids) && ids.includes(call.sessionId)) return false;
    }
    return true;
  }

  async function arm(call) {
    if (call.summarized || call.summarizing) return;
    if (!call.dormant) return;
    const quiet = await idle(call);
    if (call.summaryHold) {
      if (quiet && (call.sawBusy || call.sawLive)) {
        call.summaryHold = false;
        call.sawBusy = false;
        call.sawLive = false;
      } else {
        if (!quiet) call.sawBusy = true;
        return;
      }
    }
    if (!quiet) {
      call.sawBusy = true;
      if (call.cooldownDeadline) {
        call.cooldownDeadline = null;
        clearTimer(call);
        await save(call);
      }
      return;
    }
    const t = now();
    if (!call.cooldownDeadline) {
      call.cooldownDeadline = t + VOICE_COOLDOWN_MS;
      await save(call);
    }
    clearTimer(call);
    const wait = Math.max(0, call.cooldownDeadline - t);
    call.cancelTimer = schedule(
      () => fireSummary(call).catch((err) => console.error("[voice] summary", err)),
      wait
    );
  }

  function markDormant(call) {
    if (call.summarized || call.dormant) return;
    call.dormant = true;
    call.activeDevice = null;
    call.dormantAt = now();
    call.mouthGen = (call.mouthGen || 0) + 1;
    if (call.mouthAbort) call.mouthAbort.abort();
    if (call.mouthOpen) {
      call.mouthOpen = false;
      void closeMouth().catch(() => {});
    }
    void save(call);
    void arm(call);
  }

  async function fireSummary(call) {
    if (call.summarized || call.summarizing || !call.dormant) return;
    if (call.cooldownDeadline && now() + 5 < call.cooldownDeadline) return;
    if (!(await idle(call))) {
      call.cooldownDeadline = null;
      await arm(call);
      return;
    }
    if (!call.turns.length) {
      call.cooldownDeadline = null;
      await save(call);
      return;
    }
    call.summarizing = true;
    call.cooldownDeadline = null;
    clearTimer(call);
    await save(call);
    let bubbles = null;
    try {
      const first = await deps.sendSummary(call, summaryPrompt(call.turns));
      bubbles = parseSummaryBubbles(first, call.turns);
      if (!bubbles) {
        const second = await deps.sendSummary(call, summaryRetryPrompt(call.turns));
        bubbles = parseSummaryBubbles(second, call.turns);
      }
    } catch (err) {
      console.error("[voice] summary send", err);
      bubbles = null;
    }
    if (!bubbles) {
      call.summarizing = false;
      call.summaryHold = true;
      call.sawBusy = false;
      call.sawLive = false;
      await save(call);
      return;
    }
    await deps.commitSummary(call, bubbles);
    call.summarizing = false;
    call.summarized = true;
    call.summarySaved = true;
    call.phaseNote = "saved";
    if (byEmail.get(call.email) === call.sessionId) byEmail.delete(call.email);
    await save(call);
    if (typeof deps.onSaved === "function") {
      try {
        deps.onSaved(call);
      } catch {
        /* phone haptic is not this process */
      }
    }
  }

  function requireCall(sessionId, email) {
    const call = bySession.get(sessionId);
    if (!call || call.email !== email) throw httpError(404, "voice session not found");
    return call;
  }

  function stateOf(call, session) {
    const phase = call.summarizing
      ? "working"
      : call.speaking
        ? "composing"
        : call.voicing || call.compressing
          ? "working"
          : session?.status === "running"
            ? "searching"
            : call.dormant || !call.activeDevice
              ? "breathing"
              : "listening";
    return {
      ok: true,
      sessionId: call.sessionId,
      phase,
      caption: call.speakingText || call.caption || "",
      agentStatus: session?.status || "idle",
      workingLabel: session?.status === "running" ? session.workingLabel || null : null,
      activeDevice: call.activeDevice,
      dormant: call.dormant,
      summarizing: call.summarizing,
      summarized: call.summarized,
      summarySaved: Boolean(call.summarySaved),
      mouthYielded: Boolean(call.mouthYielded),
      speak: call.speak,
    };
  }

  function pushSpeak(call, text, kind, utteranceId) {
    const row = { id: randomUUID(), text, kind, utteranceId: utteranceId || "" };
    if (!Array.isArray(call.lines)) call.lines = [];
    call.lines.push(row);
    if (call.lines.length > 40) call.lines.splice(0, call.lines.length - 40);
    return row;
  }

  function publishMouth(call, frame, utteranceId) {
    if (!frame?.pcm?.length) return;
    const audioId = randomUUID();
    call.audio.set(audioId, {
      mime: "audio/pcm",
      sampleRate: frame.sampleRate || 24000,
      bytes: frame.pcm,
    });
    call.speak.push({
      id: randomUUID(),
      text: "",
      kind: "voice",
      audioId,
      utteranceId: utteranceId || "",
    });
    if (call.speak.length > 40) call.speak.splice(0, call.speak.length - 40);
    if (frame.text) {
      call.mouthText = `${call.mouthText || ""}${frame.text}`;
      call.caption = call.mouthText.trim();
    }
  }

  async function runMouth(call, utteranceId, audioBase64) {
    if (!audioBase64) return;
    let pcm;
    try {
      pcm = Buffer.from(String(audioBase64), "base64");
    } catch {
      return;
    }
    if (pcm.length < 2 || pcm.length % 2 !== 0) return;
    const gen = (call.mouthGen || 0) + 1;
    call.mouthGen = gen;
    if (call.mouthAbort) call.mouthAbort.abort();
    const ac = new AbortController();
    call.mouthAbort = ac;
    call.mouthOpen = true;
    try {
      for await (const frame of mouthTurn(pcm, { sampleRate: 16000, signal: ac.signal })) {
        if (call.mouthGen !== gen) return;
        if (frame.speaking || frame.text) {
          call.mouthYielded = false;
          publishMouth(call, frame, utteranceId);
        }
        if (frame.cut) {
          call.mouthYielded = true;
          return;
        }
        if (frame.yielded && !frame.speaking) return;
      }
    } catch (error) {
      if (error?.name === "AbortError" || error?.code === "ABORT_ERR") return;
      const code = error?.code || "";
      if (code === "haru-not-loaded" || code === "voice-missing" || code === "haru-down" || code === "speech-url") {
        return;
      }
      console.error("[voice] mouth", code || error?.message || "down");
    }
  }

  return {
    bySession,
    async start({ email, device }) {
      const who = String(email || "").trim();
      const dev = normalizeVoiceDevice(device);
      if (!who) throw httpError(400, "email required");
      if (!dev) throw httpError(400, "device required");
      const existing = findEmailCall(who);
      if (existing && !existing.summarized) {
        if (existing.activeDevice && existing.activeDevice !== dev && !existing.dormant) {
          return {
            ok: true,
            sessionId: existing.sessionId,
            activeDevice: existing.activeDevice,
            claimed: false,
            dormant: false,
          };
        }
        existing.dormant = false;
        existing.activeDevice = dev;
        existing.lastHeartbeatAt = now();
        existing.sawLive = true;
        clearTimer(existing);
        existing.cooldownDeadline = null;
        existing.summaryHold = false;
        await save(existing);
        return {
          ok: true,
          sessionId: existing.sessionId,
          activeDevice: dev,
          claimed: true,
          dormant: false,
        };
      }
      const started = await deps.startAgent(who);
      const sessionId = started.sessionId;
      const call = {
        sessionId,
        email: who,
        activeDevice: dev,
        dormant: false,
        lastHeartbeatAt: now(),
        dormantAt: null,
        cooldownDeadline: null,
        summaryHold: false,
        summarizing: false,
        summarized: false,
        summarySaved: false,
        sawBusy: false,
        sawLive: false,
        pendingSpeak: new Set(),
        compressing: false,
        voicing: false,
        voiceFor: "",
        voiceAbort: null,
        voiceLineDone: null,
        voiceRoute: "",
        voiceMemory: [],
        speaking: false,
        speakingText: "",
        caption: "",
        mouthText: "",
        mouthYielded: false,
        mouthGen: 0,
        mouthAbort: null,
        mouthOpen: false,
        lines: [],
        turns: [],
        speak: [],
        audio: new Map(),
        seen: new Map(),
        cancelTimer: null,
      };
      bySession.set(sessionId, call);
      byEmail.set(who, sessionId);
      await save(call);
      return { ok: true, sessionId, activeDevice: dev, claimed: true, dormant: false };
    },

    async utterance({ email, sessionId, text, clientUtteranceId, interrupt, device, audioBase64 }) {
      const dev = normalizeVoiceDevice(device);
      if (!dev) throw httpError(400, "device required");
      const call = requireCall(String(sessionId || ""), String(email || ""));
      if (call.summarized) throw httpError(409, "voice session already saved");
      if (call.summarizing) throw httpError(409, "voice session is saving");
      if (!call.activeDevice || call.dormant || call.activeDevice !== dev) {
        throw httpError(409, "session is on the other device");
      }
      const id = String(clientUtteranceId || "").trim();
      const said = String(text || "").trim();
      if (!id || !said) throw httpError(400, "clientUtteranceId and text required");
      if (call.seen.has(id)) return { ...call.seen.get(id), duplicate: true };
      call.lastHeartbeatAt = now();
      const at = new Date(now()).toISOString();
      openUtteranceSlot(id, said);
      call.caption = said;
      call.turns.push({ role: "user", text: said, at, utteranceId: id });
      call.pendingSpeak.add(id);
      call.voicing = true;
      call.voiceRoute = "";
      void runMouth(call, id, audioBase64);
      const record = {
        ok: true,
        sessionId: call.sessionId,
        clientUtteranceId: id,
        text: said,
        activeDevice: call.activeDevice,
        route: "",
        speak: [],
      };
      call.seen.set(id, record);
      stopVoice(call);
      await runVoiceTurn(call, id, said, Boolean(interrupt), deps);
      await save(call);
      record.route = call.voiceRoute || "";
      record.lines = (call.lines || []).filter((row) => row.utteranceId === id);
      record.speak = call.speak.filter((chunk) => chunk.utteranceId === id);
      await save(call);
      return record;
    },

    async grokFinished({ sessionId, utteranceId, content, dropped }) {
      const call = bySession.get(sessionId);
      if (!call || call.summarized) return;
      // Composer's own text is the speech. Do not send it through another model.
      const turn = call.turns.find((row) => row.utteranceId && row.utteranceId === utteranceId);
      if (dropped) {
        if (turn) {
          const idx = call.turns.indexOf(turn);
          if (idx >= 0) call.turns.splice(idx, 1);
        }
        call.pendingSpeak.delete(utteranceId);
        if (call.voiceFor === utteranceId) {
          call.voicing = false;
          call.voiceFor = "";
        }
        await arm(call);
        return;
      }
      const full = String(content || "").trim();
      const user = [...call.turns].reverse().find((row) => row.utteranceId === utteranceId);
      if (user) user.fullHeard = takeVoiceTextBeforeSend(utteranceId) || user.text;
      if (user && user.fullHeard && user.fullHeard !== user.text) {
        user.text = user.fullHeard;
        call.caption = user.fullHeard;
      }
      if (full) {
        call.turns.push({
          role: "assistant",
          text: full,
          full,
          spoken: full,
          at: new Date(now()).toISOString(),
          utteranceId,
        });
        call.speaking = true;
        call.speakingText = full;
        let rest = full;
        while (rest) {
          const split = splitSpeakable(rest, true);
          if (!split) break;
          pushSpeak(call, split.piece, "voice", utteranceId);
          rest = split.rest;
        }
        call.speaking = false;
        call.speakingText = "";
      }
      if (call.voiceFor === utteranceId) {
        call.voicing = false;
        call.voiceFor = "";
      }
      call.pendingSpeak.delete(utteranceId);
      await save(call);
      await arm(call);
    },

    state({ email, sessionId, after }) {
      const call = requireCall(String(sessionId || ""), String(email || ""));
      const session = deps.session ? deps.session(call.sessionId) : null;
      const body = stateOf(call, session);
      const cursor = String(after || "");
      if (cursor) {
        const idx = body.speak.findIndex((chunk) => chunk.id === cursor);
        body.speak = idx >= 0 ? body.speak.slice(idx + 1) : body.speak;
      }
      return body;
    },

    audio({ email, sessionId, chunkId }) {
      const call = requireCall(String(sessionId || ""), String(email || ""));
      const id = String(chunkId || "");
      const hit = call.audio.get(id);
      if (!hit) return null;
      return {
        ok: true,
        mime: hit.mime || "audio/pcm",
        sampleRate: hit.sampleRate || 24000,
        audioBase64: Buffer.from(hit.bytes).toString("base64"),
      };
    },

    async dormant({ email, sessionId, device }) {
      const call = requireCall(String(sessionId || ""), String(email || ""));
      const dev = normalizeVoiceDevice(device);
      if (dev && call.activeDevice && call.activeDevice !== dev && !call.dormant) {
        return stateOf(call, deps.session ? deps.session(call.sessionId) : null);
      }
      markDormant(call);
      await save(call);
      return stateOf(call, deps.session ? deps.session(call.sessionId) : null);
    },

    async resume({ email, sessionId, device }) {
      const dev = normalizeVoiceDevice(device);
      if (!dev) throw httpError(400, "device required");
      const call = requireCall(String(sessionId || ""), String(email || ""));
      if (call.summarized) {
        return { ok: true, resumed: false, summarized: true, sessionId: call.sessionId };
      }
      if (call.summarizing) {
        return { ok: true, resumed: false, summarizing: true, sessionId: call.sessionId };
      }
      if (call.activeDevice && call.activeDevice !== dev && !call.dormant) {
        return {
          ok: true,
          resumed: false,
          activeDevice: call.activeDevice,
          onOtherDevice: true,
          sessionId: call.sessionId,
        };
      }
      call.dormant = false;
      call.activeDevice = dev;
      call.lastHeartbeatAt = now();
      call.sawLive = true;
      call.summaryHold = false;
      call.cooldownDeadline = null;
      clearTimer(call);
      await save(call);
      return {
        ok: true,
        resumed: true,
        activeDevice: dev,
        sessionId: call.sessionId,
        dormant: false,
      };
    },

    async heartbeat({ email, sessionId, device }) {
      const dev = normalizeVoiceDevice(device);
      const call = requireCall(String(sessionId || ""), String(email || ""));
      if (!dev || call.dormant || call.activeDevice !== dev) {
        return stateOf(call, deps.session ? deps.session(call.sessionId) : null);
      }
      call.lastHeartbeatAt = now();
      return stateOf(call, deps.session ? deps.session(call.sessionId) : null);
    },

    pulse(at) {
      const t = typeof at === "number" ? at : now();
      for (const call of bySession.values()) {
        if (call.summarized || call.dormant || !call.activeDevice) continue;
        const stale = t - call.lastHeartbeatAt;
        if (stale >= VOICE_HEARTBEAT_MS * VOICE_HEARTBEAT_MISSES) markDormant(call);
      }
    },

    restore(raw) {
      if (!raw || raw.summarized || !raw.sessionId || !raw.email) return;
      if (bySession.has(raw.sessionId)) return;
      const call = {
        sessionId: raw.sessionId,
        email: raw.email,
        activeDevice: null,
        dormant: true,
        lastHeartbeatAt: Number(raw.lastHeartbeatAt) || 0,
        dormantAt: Number(raw.dormantAt) || now(),
        cooldownDeadline: Number(raw.cooldownDeadline) || null,
        summaryHold: Boolean(raw.summaryHold),
        summarizing: false,
        summarized: false,
        summarySaved: false,
        sawBusy: false,
        sawLive: false,
        pendingSpeak: new Set(),
        compressing: false,
        voicing: false,
        voiceFor: "",
        voiceAbort: null,
        voiceLineDone: null,
        voiceRoute: "",
        voiceMemory: Array.isArray(raw.voiceMemory) ? raw.voiceMemory : [],
        speaking: false,
        speakingText: "",
        caption: raw.caption || "",
        mouthText: "",
        mouthYielded: false,
        mouthGen: 0,
        mouthAbort: null,
        mouthOpen: false,
        lines: [],
        turns: Array.isArray(raw.turns) ? raw.turns : [],
        speak: [],
        audio: new Map(),
        seen: new Map(),
        cancelTimer: null,
      };
      bySession.set(call.sessionId, call);
      if (!byEmail.has(call.email)) byEmail.set(call.email, call.sessionId);
      if (call.dormant) void arm(call);
    },

    async armCall(sessionId) {
      const call = bySession.get(sessionId);
      if (call) await arm(call);
    },

    /**
     * End the live call the same way dormant does, then open a new agent session.
     * A normal start keeps the unsummarized call. This one does not.
     */
    async reset({ email, sessionId, device }) {
      const who = String(email || "").trim();
      const dev = normalizeVoiceDevice(device);
      if (!who) throw httpError(400, "email required");
      if (!dev) throw httpError(400, "device required");
      const sid = String(sessionId || "").trim();
      /** @type {any[]} */
      const targets = [];
      if (sid) {
        const named = bySession.get(sid);
        if (named && named.email === who) targets.push(named);
      }
      const linked = findEmailCall(who);
      if (linked && !targets.includes(linked)) targets.push(linked);
      for (const call of targets) {
        if (call.summarized) continue;
        stopVoice(call);
        if (typeof deps.cancelTurn === "function") {
          try {
            await deps.cancelTurn(call.sessionId, who);
          } catch {
            /* the turn may already be gone */
          }
        }
        call.pendingSpeak?.clear();
        call.voicing = false;
        call.compressing = false;
        call.speaking = false;
        call.speakingText = "";
        const wasDormant = call.dormant === true;
        markDormant(call);
        if (wasDormant) void arm(call);
      }
      byEmail.delete(who);
      return this.start({ email: who, device: dev });
    },
  };
}

function stopVoice(call) {
  if (!call) return;
  if (call.voiceAbort) {
    call.voiceAbort.abort();
    call.voiceAbort = null;
  }
  call.voiceFor = "";
}

/**
 * Every live utterance is Composer 2.5 Fast. No local stay-or-agent step.
 * @param {any} call
 * @param {string} id
 * @param {string} said
 * @param {boolean} interrupt
 * @param {object} deps
 */
async function runVoiceTurn(call, id, said, interrupt, deps) {
  call.voiceFor = id;
  call.voicing = true;
  call.voiceRoute = "agent";
  if (typeof deps.messageAgent !== "function") {
    call.pendingSpeak.delete(id);
    call.voicing = false;
    call.voiceFor = "";
    return;
  }
  void Promise.resolve(
    deps.messageAgent(call.sessionId, call.email, said, id, interrupt)
  ).catch((err) => {
    console.error("[voice] agent", err);
    call.pendingSpeak.delete(id);
    if (call.voiceFor === id) call.voiceFor = "";
  });
  // The session status drives the orb while Composer runs.
  call.voicing = false;
}

function ledgerSnapshot(call) {
  return {
    sessionId: call.sessionId,
    email: call.email,
    dormant: call.dormant,
    dormantAt: call.dormantAt,
    lastHeartbeatAt: call.lastHeartbeatAt,
    cooldownDeadline: call.cooldownDeadline,
    summaryHold: call.summaryHold,
    summarized: call.summarized,
    caption: call.caption,
    turns: call.turns,
    voiceMemory: call.voiceMemory || [],
  };
}

/** @type {ReturnType<typeof createVoiceBook>|null} */
let live = null;
let restoreStarted = null;
/** @type {ReturnType<typeof setInterval>|null} */
let pulseTimer = null;

function productionDeps() {
  return {
    now: () => Date.now(),
    async startAgent(email) {
      const { startAgent } = await import("./personal-agent.js");
      return startAgent(email, { skipFocus: true, voice: true });
    },
    async messageAgent(sessionId, email, text, utteranceId, interrupt) {
      const { messageAgent } = await import("./personal-agent.js");
      return messageAgent(
        sessionId,
        email,
        text,
        [],
        {
          client: "ios",
          view: "voice",
          title: "Voice",
          voiceUtteranceId: utteranceId,
        },
        interrupt
      );
    },
    async cancelTurn(sessionId, email) {
      const { cancelVoiceAgentTurn } = await import("./personal-agent.js");
      return cancelVoiceAgentTurn(sessionId, email);
    },
    session(sessionId) {
      return liveSession(sessionId);
    },
    async runningHas(email) {
      const { getRunningAgents } = await import("./personal-agent.js");
      const result = await getRunningAgents(email);
      return (result?.agents || []).map((row) => row.sessionId);
    },
    async sendSummary(call, prompt) {
      const { sendVoiceSummaryTurn } = await import("./personal-agent.js");
      const result = await sendVoiceSummaryTurn(call.sessionId, call.email, prompt);
      return result?.text || "";
    },
    async commitSummary(call, bubbles) {
      const { commitVoiceSummary } = await import("./personal-agent.js");
      await commitVoiceSummary(call.sessionId, call.email, bubbles);
      await deleteLedger(call.email, call.sessionId);
    },
    async saveLedger(email, snapshot) {
      await writeLedger(email, snapshot);
    },
  };
}

/** @type {Map<string, any>|null} */
let sessionPeek = null;

function liveSession(sessionId) {
  if (!sessionPeek) return null;
  return sessionPeek.get(sessionId) || null;
}

export function registerVoiceSessions(map) {
  sessionPeek = map;
}

function liveBook() {
  if (!live) {
    live = createVoiceBook(productionDeps());
    if (!pulseTimer) {
      pulseTimer = setInterval(() => live?.pulse(), 2000);
      pulseTimer.unref?.();
    }
    restoreStarted = restoreLedgers(live);
  }
  return live;
}

async function restoreLedgers(book) {
  for (const email of [YAN_EMAIL, PRASHAM_EMAIL]) {
    const dir = chatHistoryAbsDir(email);
    if (!dir) continue;
    let names = [];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".voice.json")) continue;
      try {
        const raw = JSON.parse(await readFile(join(dir, name), "utf8"));
        book.restore(raw);
      } catch {
        /* skip a bad sidecar */
      }
    }
  }
}

function ledgerPath(email, sessionId) {
  const dir = chatHistoryAbsDir(email);
  if (!dir || !sessionId) return "";
  return join(dir, `${sessionId}.voice.json`);
}

async function writeLedger(email, snapshot) {
  const path = ledgerPath(email, snapshot.sessionId);
  if (!path) return;
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(snapshot), "utf8");
}

async function deleteLedger(email, sessionId) {
  const path = ledgerPath(email, sessionId);
  if (!path) return;
  await rm(path, { force: true }).catch(() => {});
}

async function ready() {
  const book = liveBook();
  if (restoreStarted) await restoreStarted;
  return book;
}

export async function startVoiceSession(email, opts = {}) {
  const book = await ready();
  return book.start({ email, device: opts?.device });
}

export async function voiceUtterance(email, opts = {}) {
  const book = await ready();
  return book.utterance({
    email,
    sessionId: opts?.sessionId,
    text: opts?.text,
    clientUtteranceId: opts?.clientUtteranceId,
    interrupt: opts?.interrupt,
    device: opts?.device,
    audioBase64: opts?.audioBase64,
  });
}

export async function voiceState(email, opts = {}) {
  const book = await ready();
  return book.state({
    email,
    sessionId: opts?.sessionId,
    after: opts?.after,
  });
}

export async function voiceAudio(email, opts = {}) {
  const book = await ready();
  return book.audio({
    email,
    sessionId: opts?.sessionId,
    chunkId: opts?.chunkId,
  });
}

export async function voiceDormant(email, opts = {}) {
  const book = await ready();
  return book.dormant({
    email,
    sessionId: opts?.sessionId,
    device: opts?.device,
  });
}

export async function voiceReset(email, opts = {}) {
  const book = await ready();
  return book.reset({
    email,
    sessionId: opts?.sessionId,
    device: opts?.device,
  });
}

export async function voiceResume(email, opts = {}) {
  const book = await ready();
  return book.resume({
    email,
    sessionId: opts?.sessionId,
    device: opts?.device,
  });
}

export async function voiceHeartbeat(email, opts = {}) {
  const book = await ready();
  return book.heartbeat({
    email,
    sessionId: opts?.sessionId,
    device: opts?.device,
  });
}

/**
 * @param {{ sessionId: string, utteranceId: string, content: string }} info
 */
export function onVoiceGrokFinished(info) {
  const book = liveBook();
  void book.grokFinished({
    sessionId: info.sessionId,
    utteranceId: info.utteranceId,
    content: info.content,
    dropped: false,
  });
}

/**
 * @param {string} sessionId
 * @param {string} utteranceId
 */
export function onVoiceUtteranceDropped(sessionId, utteranceId) {
  const book = liveBook();
  void book.grokFinished({
    sessionId,
    utteranceId,
    content: "",
    dropped: true,
  });
}
