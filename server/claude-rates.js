/**
 * Claude API list prices in USD per million tokens, from
 * https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-21).
 * A Claude plan is a flat price, so these only say what the same tokens would
 * cost on the API. Web searches are left out.
 */

/** input, 5-minute cache write, 1-hour cache write, cache read, output */
const rate = (input, w5, w1, read, output, more = {}) => ({ input, w5, w1, read, output, ...more });

const RATES = {
  "fable-5-2": rate(8, 10, 16, 0.2, 40, { fast: 2 }),
  "fable-5-1": rate(10, 12.5, 20, 0.25, 50),
  "fable-5": rate(10, 12.5, 20, 1, 50),
  "opus-5-6": rate(4, 5, 8, 0.2, 20, { fast: 2 }),
  "opus-5-5": rate(4, 5, 8, 0.2, 20, { fast: 2 }),
  "opus-5": rate(5, 6.25, 10, 0.5, 25, { fast: 2 }),
  "opus-4-8": rate(5, 6.25, 10, 0.5, 25),
  "opus-4-7": rate(5, 6.25, 10, 0.5, 25),
  "opus-4-6": rate(5, 6.25, 10, 0.5, 25),
  "opus-4-5": rate(5, 6.25, 10, 0.5, 25),
  "sonnet-5-6": rate(2, 2.5, 4, 0.1, 10),
  "sonnet-5-5": rate(2, 2.5, 4, 0.1, 10),
  "sonnet-5": rate(2, 2.5, 4, 0.2, 10),
  "sonnet-4-6": rate(3, 3.75, 6, 0.3, 15),
  "sonnet-4-5": rate(3, 3.75, 6, 0.3, 15),
  // A prompt over 100,000 tokens costs five times as much.
  "haiku-5-5": rate(0.1, 0.125, 0.2, 0.01, 0.5, { long: { over: 100_000, times: 5 } }),
  "haiku-4-5": rate(1, 1.25, 2, 0.1, 5),
};

const NEWEST = { fable: "fable-5-2", opus: "opus-5-6", sonnet: "sonnet-5-6", haiku: "haiku-5-5" };

/** @param {string} model such as "claude-opus-5-6" or "claude-haiku-4-5-20251001" */
export function claudeModelKey(model) {
  return String(model || "")
    .toLowerCase()
    .replace(/^claude-/, "")
    .replace(/\[.*\]$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/\./g, "-");
}

/** "claude-opus-5-6" is "Opus 5.6". A name this does not follow stays as it is. */
export function claudeModelName(model) {
  const found = claudeModelKey(model).match(/^([a-z]+)-(\d+(?:-\d+)*)$/);
  if (!found) return String(model || "unknown");
  return `${found[1][0].toUpperCase()}${found[1].slice(1)} ${found[2].replace(/-/g, ".")}`;
}

/**
 * List price of one API message.
 * @param {string} model
 * @param {{ input?: number, output?: number, read?: number, w5?: number, w1?: number, fast?: boolean }} use
 * @returns {{ dollars: number|null, estimated: boolean }} null when nothing here is close to the model
 */
export function claudeCost(model, use) {
  const key = claudeModelKey(model);
  const family = Object.keys(NEWEST).find((name) => key.includes(name));
  const found = RATES[key] || (family ? RATES[NEWEST[family]] : null);
  if (!found) return { dollars: null, estimated: true };
  const n = (value) => (Number(value) > 0 ? Number(value) : 0);
  const prompt = n(use.input) + n(use.read) + n(use.w5) + n(use.w1);
  const times = (use.fast && found.fast ? found.fast : 1) * (found.long && prompt > found.long.over ? found.long.times : 1);
  const dollars =
    (n(use.input) * found.input +
      n(use.w5) * found.w5 +
      n(use.w1) * found.w1 +
      n(use.read) * found.read +
      n(use.output) * found.output) /
    1e6;
  return { dollars: dollars * times, estimated: !RATES[key] };
}
