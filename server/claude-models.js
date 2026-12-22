/**
 * Claude model specs used by the personal agent and the Cursor SDK.
 * Fable 5.2 keeps effort, context 300k, Fast off.
 * Haiku 5.5, Sonnet 5.6, and Opus 5.6 use reasoning_effort and have no Fast.
 * A stored Grok or Composer id is remapped on read so a live path does
 * not request those models. An older Claude id moves to the current version
 * of its family the same way.
 */

/**
 * The version of each family this repo runs. When a newer one ships, change
 * it here and in the specs below.
 */
const CURRENT_CLAUDE = {
  opus: [5, 6],
  sonnet: [5, 6],
  haiku: [5, 5],
  fable: [5, 2],
};

/**
 * An outdated Claude id becomes the current id of its family. A current,
 * newer, or unrecognized id is returned unchanged.
 * @param {unknown} id
 */
export function currentClaudeModelId(id) {
  const raw = String(id || "").trim();
  const m =
    raw.match(/^claude-(?<family>[a-z]+)-(?<major>\d+)(?:-(?<minor>\d{1,2}))?(?:-\d{8})?$/) ||
    raw.match(/^claude-(?<major>\d+)(?:[.-](?<minor>\d{1,2}))?-(?<family>[a-z]+)$/);
  const current = m && CURRENT_CLAUDE[m.groups.family];
  if (!current) return raw;
  const major = Number(m.groups.major);
  const minor = Number(m.groups.minor || 0);
  const older = major < current[0] || (major === current[0] && minor < current[1]);
  return older ? `claude-${m.groups.family}-${current.join("-")}` : raw;
}

/** Catalog ids whose effort setting is reasoning_effort, with no Fast flag. */
const REASONING_EFFORT_IDS = new Set([
  "claude-haiku-5-5",
  "claude-sonnet-5-6",
  "claude-opus-5-6",
]);

/**
 * @param {unknown} id
 */
export function claudeUsesReasoningEffort(id) {
  return REASONING_EFFORT_IDS.has(String(id || "").trim());
}

/**
 * @param {unknown} id
 */
export function claudeHasFastParam(id) {
  const s = String(id || "").trim();
  if (!s.startsWith("claude-")) return true;
  return !claudeUsesReasoningEffort(s);
}

/**
 * @param {{ id: string, value: string }[]|null|undefined} params
 */
export function claudeEffortFromParams(params) {
  const list = params || [];
  return (
    list.find((p) => p.id === "reasoning_effort")?.value ||
    list.find((p) => p.id === "effort")?.value ||
    ""
  );
}

/**
 * @param {string} id
 * @param {"low"|"medium"|"high"|string} effort
 */
export function claudeModelSpec(id, effort) {
  const modelId = String(id);
  const value = String(effort);
  if (claudeUsesReasoningEffort(modelId)) {
    return {
      id: modelId,
      params: [
        { id: "context", value: "300k" },
        { id: "reasoning_effort", value },
      ],
    };
  }
  return {
    id: modelId,
    params: [
      { id: "cyber", value: "false" },
      { id: "context", value: "300k" },
      { id: "effort", value },
      { id: "fast", value: "false" },
    ],
  };
}

/**
 * Rewrite a Claude spec onto the current model of its family and the setting
 * names that model accepts.
 * A leftover effort or fast param is dropped or renamed. Other ids pass through.
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} spec
 */
export function normalizeClaudeModelSpec(spec) {
  if (!spec || typeof spec !== "object") return spec;
  const id = currentClaudeModelId(spec.id);
  if (!id.startsWith("claude-")) return spec;
  const params = spec.params || [];
  const effort =
    claudeEffortFromParams(params) ||
    (id.includes("haiku") || id.includes("sonnet") ? "medium" : "high");
  const next = claudeModelSpec(id, effort);
  const context = params.find((p) => p.id === "context" || p.id === "contextWindow");
  if (context?.value) {
    next.params = next.params.map((p) =>
      p.id === "context" ? { id: "context", value: String(context.value) } : p
    );
  }
  if (claudeHasFastParam(id)) {
    const fast = params.find((p) => p.id === "fast" || p.id === "fastMode");
    if (fast) {
      const on = fast.value === true || fast.value === "true";
      next.params = next.params.map((p) =>
        p.id === "fast" ? { id: "fast", value: on ? "true" : "false" } : p
      );
    }
  }
  return next;
}

/** @agent. Haiku 5.5, effort medium. */
export const HAIKU_MEDIUM_SPEC = claudeModelSpec("claude-haiku-5-5", "medium");

/** @agent+ and ordinary scheduled work. Sonnet 5.6, effort medium. */
export const SONNET_MEDIUM_SPEC = claudeModelSpec("claude-sonnet-5-6", "medium");

/** Web, iOS, and Write chat, @agent!, and the heaviest scheduled work. Opus 5.6, effort high. */
export const OPUS_56_HIGH_SPEC = claudeModelSpec("claude-opus-5-6", "high");

/** @agent$. Fable 5.2, effort high. */
export const FABLE_HIGH_SPEC = claudeModelSpec("claude-fable-5-2", "high");

/**
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} spec
 */
export function copyClaudeModelSpec(spec) {
  return {
    id: String(spec?.id || ""),
    params: (spec?.params || []).map((p) => ({
      id: String(p.id),
      value: String(p.value),
    })),
  };
}

/**
 * @param {unknown} id
 */
export function isGrokModelId(id) {
  const s = String(id || "")
    .trim()
    .toLowerCase();
  return s.startsWith("grok") || s.startsWith("cursor-grok");
}

/**
 * @param {unknown} id
 */
export function isComposerModelId(id) {
  return String(id || "")
    .trim()
    .toLowerCase()
    .startsWith("composer");
}

/**
 * Cheap Grok ids become Sonnet 5.6 medium. Strong Grok ids, including
 * grok-4.7, become Opus 5.6 high. A Claude id is returned unchanged.
 * @param {unknown} id
 */
export function remapGrokModelId(id) {
  const raw = String(id || "").trim();
  if (!isGrokModelId(raw)) return raw;
  const lower = raw.toLowerCase();
  const strong = lower.includes("grok-4.7") || lower === "grok";
  const cheap = !strong && /mini|flash|fast|low|cheap/.test(lower);
  return cheap ? "claude-sonnet-5-6" : "claude-opus-5-6";
}

/**
 * A stored Composer id or lock is the old cheap default. It becomes
 * Sonnet 5.6 medium. A Claude id is returned unchanged.
 * @param {unknown} id
 */
export function remapComposerModelId(id) {
  const raw = String(id || "").trim();
  if (!isComposerModelId(raw) && raw.toLowerCase() !== "composer") return raw;
  return "claude-sonnet-5-6";
}

/**
 * Remap a stored Grok, Composer, or outdated Claude id the same way on read.
 * @param {unknown} id
 */
export function remapStoredModelId(id) {
  return currentClaudeModelId(remapComposerModelId(remapGrokModelId(id)));
}

/**
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} spec
 */
export function remapGrokModelSpec(spec) {
  if (!spec || typeof spec !== "object") return spec;
  const id = remapGrokModelId(spec.id);
  if (id === String(spec.id || "").trim()) return spec;
  const effort = id === "claude-sonnet-5-6" ? "medium" : "high";
  return claudeModelSpec(id, effort);
}

/**
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} spec
 */
export function remapStoredModelSpec(spec) {
  if (!spec || typeof spec !== "object") return spec;
  const grok = remapGrokModelSpec(spec);
  const id = remapComposerModelId(grok?.id);
  if (id === String(grok?.id || "").trim()) return normalizeClaudeModelSpec(grok);
  return claudeModelSpec(id, "medium");
}

/**
 * Env override. A Grok or Composer id falls back to the Claude id for this job.
 * An outdated Claude id moves to the current version of its family.
 * @param {unknown} envId
 * @param {string} fallbackId
 */
export function claudeIdFromEnv(envId, fallbackId) {
  const raw = String(envId || "").trim();
  if (!raw || isGrokModelId(raw) || isComposerModelId(raw)) return fallbackId;
  return currentClaudeModelId(raw);
}

/**
 * Job ModelSelection. Env Grok or Composer ids use the fallback spec.
 * @param {unknown} envId
 * @param {{ id: string, params: { id: string, value: string }[] }} fallbackSpec
 */
export function jobModelSpec(envId, fallbackSpec) {
  const fallback = copyClaudeModelSpec(fallbackSpec);
  const id = claudeIdFromEnv(envId, fallback.id);
  if (id === fallback.id) return fallback;
  if (String(id).startsWith("claude-")) {
    const effort =
      claudeEffortFromParams(fallback.params) ||
      (String(id).includes("haiku") || String(id).includes("sonnet")
        ? "medium"
        : "high");
    return claudeModelSpec(id, effort);
  }
  return remapStoredModelSpec({ id, params: fallback.params }) || fallback;
}
