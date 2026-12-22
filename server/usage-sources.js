/**
 * Which pool of the Cursor plan a model bills. First party is Cursor's own
 * models (Composer, Grok 4.x, Auto). Third party is Claude, GPT, Gemini and the
 * other outside models. grok-bot-* shares the feed but is not on the plan.
 */

const THIRD_PARTY =
  /claude|opus|sonnet|haiku|fable|gpt|codex|(^|-)o[134](-|$)|gemini|argon|glm|kimi|muse|spark|wonder|deepseek|llama|mistral|qwen/;

/** @returns {"first"|"third"|"outside"} */
export function sourceOf(model) {
  const id = String(model || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  if (/^grok-bot(-|$)/.test(id)) return "outside";
  if (THIRD_PARTY.test(id.replace(/^cursor-/, ""))) return "third";
  return "first";
}
