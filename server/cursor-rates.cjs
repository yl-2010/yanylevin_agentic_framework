// List prices are USD per million tokens, from Cursor's models and pricing table.
// Effort levels share the base model's price. Fast is its own price when one is published.
// Long-context surcharges are not applied. Compaction keeps a request in the base
// window even when a thread's token total is in the millions.
// A model with no published price uses the nearest listed model. A version that is not
// listed keeps its own name next to that model's, so it never shows as an older one.
// Auto, default, and unknown use Composer 2.5.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.usageRates = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function row(input, read, write, output, fast) {
    const rate = { input: input, read: read, write: write, output: output };
    if (fast) rate.fast = fast;
    return rate;
  }

  function doubled(rate) {
    return {
      input: rate.input * 2,
      read: rate.read * 2,
      write: rate.write == null ? null : rate.write * 2,
      output: rate.output * 2,
    };
  }

  const RATES = {
    "composer-2-5": row(0.5, 0.2, null, 2.5, { input: 3, read: 0.5, write: null, output: 15 }),
    "grok-4-7": row(2, 0.5, null, 6, { input: 4, read: 1, write: null, output: 12 }),
    "grok-4-6": row(2, 0.5, null, 6, { input: 4, read: 1, write: null, output: 12 }),
    "grok-4-5": row(2, 0.5, null, 6, { input: 4, read: 1, write: null, output: 18 }),
    "claude-4-sonnet": row(3, 0.3, 3.75, 15),
    "claude-4-5-haiku": row(1, 0.1, 1.25, 5),
    "claude-4-5-opus": row(5, 0.5, 6.25, 25),
    "claude-4-5-sonnet": row(3, 0.3, 3.75, 15),
    "claude-4-6-opus": row(5, 0.5, 6.25, 25),
    "claude-4-6-sonnet": row(3, 0.3, 3.75, 15),
    "claude-4-7-opus": row(5, 0.5, 6.25, 25, { input: 30, read: 3, write: 37.5, output: 150 }),
    "claude-fable-5": row(10, 1, 12.5, 50),
    "claude-fable-5-1": row(10, 0.25, 12.5, 50),
    "claude-fable-5-2": row(8, 0.2, 10, 40),
    "claude-haiku-5-5": row(0.1, 0.01, 0.125, 0.5),
    "claude-opus-4-8": row(5, 0.5, 6.25, 25, { input: 10, read: 1, write: 12.5, output: 50 }),
    "claude-opus-5": row(5, 0.5, 6.25, 25),
    "claude-opus-5-5": row(4, 0.2, 5, 20),
    "claude-opus-5-6": row(4, 0.2, 5, 20),
    "claude-sonnet-5": row(2, 0.2, 2.5, 10),
    "claude-sonnet-5-5": row(2, 0.1, 2.5, 10),
    "claude-sonnet-5-6": row(2, 0.1, 2.5, 10),
    "gemini-2-5-flash": row(0.3, 0.03, null, 2.5),
    "gemini-3-flash": row(0.5, 0.05, null, 3),
    "gemini-3-pro": row(2, 0.2, null, 12),
    "gemini-3-1-pro": row(2, 0.2, null, 12),
    "gemini-3-5-flash": row(1.5, 0.15, null, 9),
    "gemini-3-5-flash-lite": row(0.3, 0.03, null, 2.5),
    "gemini-3-6-flash": row(1.5, 0.15, null, 7.5),
    "gemini-3-7-flash": row(0.75, 0.075, null, 3.75),
    "gemini-3-8-flash": row(0.75, 0.075, null, 3.75),
    "gemini-4-argon": row(2, 0.1, null, 10),
    "glm-5-2": row(1.4, 0.26, null, 4.4),
    "glm-5-3": row(1.4, 0.26, null, 4.4),
    "glm-5-3-flash": row(0.15, 0.029, null, 0.5),
    "gpt-5": row(1.25, 0.125, null, 10, { input: 2.5, read: 0.25, write: null, output: 20 }),
    "gpt-5-mini": row(0.25, 0.025, null, 2),
    "gpt-5-codex": row(1.25, 0.125, null, 10),
    "gpt-5-1-codex": row(1.25, 0.125, null, 10),
    "gpt-5-1-codex-max": row(1.25, 0.125, null, 10),
    "gpt-5-1-codex-mini": row(0.25, 0.025, null, 2),
    "gpt-5-2": row(1.75, 0.175, null, 14),
    "gpt-5-2-codex": row(1.75, 0.175, null, 14),
    "gpt-5-3-codex": row(1.75, 0.175, null, 14),
    "gpt-5-4": row(2.5, 0.25, null, 15),
    "gpt-5-4-mini": row(0.75, 0.075, null, 4.5),
    "gpt-5-4-nano": row(0.2, 0.02, null, 1.25),
    "gpt-5-5": row(5, 0.5, null, 30),
    "gpt-5-6-luna": row(0.2, 0.02, 0.25, 1.2),
    "gpt-5-6-sol": row(4, 0.4, 5, 20),
    "gpt-5-6-terra": row(2, 0.2, 2.5, 12),
    "kimi-k2-7-code": row(0.95, 0.19, null, 4),
    "kimi-k3": row(3, 0.3, null, 15),
    "muse-spark-1-3": row(1.25, 0.15, null, 4.25),
    "muse-wonder": row(4, 0.2, null, 20),
  };

  RATES["gpt-5-4"].fast = doubled(RATES["gpt-5-4"]);
  RATES["gpt-5-6-luna"].fast = doubled(RATES["gpt-5-6-luna"]);
  RATES["gpt-5-6-sol"].fast = doubled(RATES["gpt-5-6-sol"]);
  RATES["gpt-5-6-terra"].fast = doubled(RATES["gpt-5-6-terra"]);

  const ALIAS = {
    "claude-opus-4-5": "claude-4-5-opus",
    "claude-opus-4-6": "claude-4-6-opus",
    "claude-opus-4-7": "claude-4-7-opus",
    "claude-sonnet-4": "claude-4-sonnet",
    "claude-sonnet-4-5": "claude-4-5-sonnet",
    "claude-sonnet-4-6": "claude-4-6-sonnet",
    "claude-haiku-4-5": "claude-4-5-haiku",
    "claude-4-sonnet-1m": "claude-4-sonnet",
    "grok-4-7-500k": "grok-4-7",
  };

  const NAMES = {
    "composer-2-5": "Composer 2.5",
    "grok-4-7": "Grok 4.7",
    "grok-4-6": "Grok 4.6",
    "grok-4-5": "Grok 4.5",
    "claude-4-sonnet": "Claude 4 Sonnet",
    "claude-4-5-haiku": "Claude 4.5 Haiku",
    "claude-4-5-opus": "Claude 4.5 Opus",
    "claude-4-5-sonnet": "Claude 4.5 Sonnet",
    "claude-4-6-opus": "Claude 4.6 Opus",
    "claude-4-6-sonnet": "Claude 4.6 Sonnet",
    "claude-4-7-opus": "Claude 4.7 Opus",
    "claude-fable-5": "Claude Fable 5",
    "claude-fable-5-1": "Claude Fable 5.1",
    "claude-fable-5-2": "Claude Fable 5.2",
    "claude-haiku-5-5": "Claude Haiku 5.5",
    "claude-opus-4-8": "Claude Opus 4.8",
    "claude-opus-5": "Claude Opus 5",
    "claude-opus-5-5": "Claude Opus 5.5",
    "claude-opus-5-6": "Claude Opus 5.6",
    "claude-sonnet-5": "Claude Sonnet 5",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
    "claude-sonnet-5-6": "Claude Sonnet 5.6",
    "gemini-2-5-flash": "Gemini 2.5 Flash",
    "gemini-3-flash": "Gemini 3 Flash",
    "gemini-3-pro": "Gemini 3 Pro",
    "gemini-3-1-pro": "Gemini 3.1 Pro",
    "gemini-3-5-flash": "Gemini 3.5 Flash",
    "gemini-3-5-flash-lite": "Gemini 3.5 Flash Lite",
    "gemini-3-6-flash": "Gemini 3.6 Flash",
    "gemini-3-7-flash": "Gemini 3.7 Flash",
    "gemini-3-8-flash": "Gemini 3.8 Flash",
    "gemini-4-argon": "Gemini 4 Argon",
    "glm-5-2": "GLM 5.2",
    "glm-5-3": "GLM 5.3",
    "glm-5-3-flash": "GLM 5.3 Flash",
    "gpt-5": "GPT-5",
    "gpt-5-mini": "GPT-5 Mini",
    "gpt-5-codex": "GPT-5 Codex",
    "gpt-5-1-codex": "GPT-5.1 Codex",
    "gpt-5-1-codex-max": "GPT-5.1 Codex Max",
    "gpt-5-1-codex-mini": "GPT-5.1 Codex Mini",
    "gpt-5-2": "GPT-5.2",
    "gpt-5-2-codex": "GPT-5.2 Codex",
    "gpt-5-3-codex": "GPT-5.3 Codex",
    "gpt-5-4": "GPT-5.4",
    "gpt-5-4-mini": "GPT-5.4 Mini",
    "gpt-5-4-nano": "GPT-5.4 Nano",
    "gpt-5-5": "GPT-5.5",
    "gpt-5-6-luna": "GPT-5.6 Luna",
    "gpt-5-6-sol": "GPT-5.6 Sol",
    "gpt-5-6-terra": "GPT-5.6 Terra",
    "kimi-k2-7-code": "Kimi K2.7 Code",
    "kimi-k3": "Kimi K3",
    "muse-spark-1-3": "Muse Spark 1.3",
    "muse-wonder": "Muse Wonder",
  };

  // Listed versions match exactly in RATES. An unlisted Claude version uses the newest
  // listed model of its family, except the old 3.x and 4.x price tiers.
  const FALLBACK = [
    [/grok-4-5/, "grok-4-5"],
    [/grok/, "grok-4-7"],
    [/composer/, "composer-2-5"],
    [/fable/, "claude-fable-5-2"],
    [/haiku-[34]|[34](-\d)?-haiku/, "claude-4-5-haiku"],
    [/haiku/, "claude-haiku-5-5"],
    [/opus-4|4(-\d)?-opus/, "claude-opus-4-8"],
    [/opus/, "claude-opus-5-6"],
    [/sonnet-[34]|[34](-\d)?-sonnet/, "claude-4-5-sonnet"],
    [/sonnet/, "claude-sonnet-5-6"],
    [/gpt-5-6-luna|luna/, "gpt-5-6-luna"],
    [/gpt-5-6-sol|(^|-)sol($|-)/, "gpt-5-6-sol"],
    [/gpt-5-6-terra|terra/, "gpt-5-6-terra"],
    [/gpt-5-4-nano|(^|-)nano($|-)/, "gpt-5-4-nano"],
    [/gpt-5-4-mini/, "gpt-5-4-mini"],
    [/gpt-5-5/, "gpt-5-5"],
    [/gpt-5-4/, "gpt-5-4"],
    [/gpt-5-3/, "gpt-5-3-codex"],
    [/codex-max/, "gpt-5-1-codex-max"],
    [/codex-mini/, "gpt-5-1-codex-mini"],
    [/codex/, "gpt-5-3-codex"],
    [/gpt-5-2/, "gpt-5-2"],
    [/gpt-5-1/, "gpt-5-1-codex"],
    [/gpt-5/, "gpt-5"],
    [/gemini-4|argon/, "gemini-4-argon"],
    [/flash-lite/, "gemini-3-5-flash-lite"],
    [/flash/, "gemini-3-8-flash"],
    [/gemini/, "gemini-3-1-pro"],
    [/glm-5-3-flash|glm.*flash/, "glm-5-3-flash"],
    [/glm/, "glm-5-3"],
    [/kimi-k3|(^|-)k3($|-)/, "kimi-k3"],
    [/kimi|k2-7/, "kimi-k2-7-code"],
    [/wonder/, "muse-wonder"],
    [/muse|spark/, "muse-spark-1-3"],
  ];

  function canonicalModel(model) {
    let id = String(model || "")
      .trim()
      .toLowerCase()
      .replace(/^cursor-/, "")
      .replace(/\s+/g, "-");
    let fast = false;
    for (let i = 0; i < 6; i++) {
      const next = id
        .replace(/-fast$/, () => {
          fast = true;
          return "";
        })
        .replace(/-thinking$/, "")
        .replace(/-(?:xhigh|high|medium|low|minimal)$/, "")
        .replace(/-(?:500k|1m|long|long-context)$/, "");
      if (next === id) break;
      id = next;
    }
    id = id.replace(/\./g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
    if (ALIAS[id]) id = ALIAS[id];
    return { id: id, fast: fast };
  }

  function lookup(id) {
    if (RATES[id]) return { key: id, estimated: false };
    for (const pair of FALLBACK) {
      if (pair[0].test(id)) return { key: pair[1], estimated: true };
    }
    return { key: "composer-2-5", estimated: true };
  }

  // claude-opus-5-7 is Claude Opus 5.7.
  function realName(id) {
    return id
      .replace(/(^|-)(\d{1,2})-(?=\d{1,2}(-|$))/g, "$1$2.")
      .split("-")
      .map((word) => (/^(gpt|glm)$/.test(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)))
      .join(" ")
      .replace(/^GPT /, "GPT-");
  }

  function tok(n) {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  function apiCost(model, tokens) {
    const parsed = canonicalModel(model);
    const found = lookup(parsed.id);
    const listed = RATES[found.key];
    let estimated = found.estimated;
    let rate = listed;
    if (parsed.fast) {
      if (listed.fast) rate = listed.fast;
      else {
        rate = doubled(listed);
        estimated = true;
      }
    }
    const t = tokens || {};
    const input = tok(t.input);
    const output = tok(t.output) + tok(t.reasoning);
    const read = tok(t.cacheRead);
    const write = tok(t.cacheWrite);
    const writeRate = rate.write == null ? rate.input : rate.write;
    const dollars = (input * rate.input + output * rate.output + read * rate.read + write * writeRate) / 1e6;
    const listedName = (NAMES[found.key] || "Composer 2.5") + (parsed.fast ? " Fast" : "");
    const unlistedVersion = found.estimated && /\d/.test(parsed.id);
    return {
      dollars: dollars,
      estimated: estimated,
      asName: unlistedVersion
        ? realName(parsed.id) + (parsed.fast ? " Fast" : "") + " at " + listedName + " rates"
        : listedName,
    };
  }

  return { apiCost: apiCost, canonicalModel: canonicalModel };
});
