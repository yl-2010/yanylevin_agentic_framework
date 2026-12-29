/**
 * Thin OpenAI-compatible client for LM Studio on the Mac Studio.
 * The model is the one in local-model.json. The login loader reads it there too.
 */

import { readFileSync } from "node:fs";

const DEFAULT_BASE = "http://127.0.0.1:1234/v1";

/** @type {{ id: string, label: string, contextLength: number, parallel: number }} */
export const LOCAL_MODEL = JSON.parse(readFileSync(new URL("./local-model.json", import.meta.url), "utf8"));

/** Gemma answers without thinking first. Thinking would use up max_tokens. */
export const NO_THINKING = { reasoning_effort: "none" };


export function getLmStudioConfig() {
  return {
    baseUrl: (process.env.LM_STUDIO_BASE_URL || DEFAULT_BASE).replace(/\/$/, ""),
    model: LOCAL_MODEL.id,
  };
}

/**
 * Only the exact id counts. Another build of the same model is not this one.
 * @param {string[]} ids
 * @param {string} model
 */
export function lmStudioModelLoaded(ids, model) {
  const list = Array.isArray(ids) ? ids.filter(Boolean).map(String) : [];
  const want = String(model || "").trim();
  return list.includes(want);
}

/**
 * @param {object} opts
 * @param {Array<{role: string, content: string}>} opts.messages
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxTokens]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ content: string, model: string, usage: object|null, raw: object }>}
 */
export async function chatCompletions({
  messages,
  temperature = 0.4,
  maxTokens = 2048,
  signal,
} = {}) {
  const { baseUrl, model } = getLmStudioConfig();
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    ...NO_THINKING,
  };

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `LM Studio returned non-JSON (${res.status}): ${text.slice(0, 240)}`
    );
  }

  if (!res.ok) {
    const msg =
      data?.error?.message || data?.error || text.slice(0, 240) || res.statusText;
    throw new Error(`LM Studio error ${res.status}: ${msg}`);
  }

  // LM Studio can answer a name it has not loaded with whatever model it has.
  if (data?.model !== model) {
    throw new Error(`LM Studio answered with ${data?.model || "an unnamed model"}, not ${model}. Is ${model} loaded?`);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error("LM Studio response missing choices[0].message.content");
  }

  return {
    content,
    model: data.model,
    usage: data.usage ?? null,
    raw: data,
  };
}

/**
 * Stream a short completion. Yields text deltas.
 * The voice session uses this for the spoken answer, with a small max_tokens.
 * @param {object} opts
 * @param {Array<{role: string, content: string}>} opts.messages
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxTokens]
 * @param {AbortSignal} [opts.signal]
 * @returns {AsyncGenerator<string>}
 */
export async function* streamChatCompletions({
  messages,
  temperature = 0.3,
  maxTokens = 80,
  signal,
} = {}) {
  const { baseUrl, model } = getLmStudioConfig();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      ...NO_THINKING,
      stream: true,
    }),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `LM Studio stream error ${res.status}: ${text.slice(0, 240) || res.statusText}`
    );
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        const delta = json?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) yield delta;
      }
    }
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * Lightweight reachability check for /health.
 * @param {{ baseUrl?: string, model?: string }} [opts]
 */
export async function probeLmStudio(opts = {}) {
  const defaults = getLmStudioConfig();
  const baseUrl = String(opts.baseUrl || defaults.baseUrl).replace(/\/$/, "");
  const model = opts.model || defaults.model;
  try {
    const res = await fetch(`${baseUrl}/models`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return { ok: false, baseUrl, model, status: res.status };
    }
    const data = await res.json();
    const ids = Array.isArray(data?.data)
      ? data.data.map((m) => m.id).filter(Boolean)
      : [];
    return {
      ok: true,
      baseUrl,
      model,
      models: ids,
      modelLoaded: lmStudioModelLoaded(ids, model),
    };
  } catch (err) {
    return {
      ok: false,
      baseUrl,
      model,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

