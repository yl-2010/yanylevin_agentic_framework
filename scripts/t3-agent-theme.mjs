// T3 Code theme that keeps the stock palette. Only the composer send and
// stop circles follow brand/palette.mjs agent.accent. `npm run brand`
// rewrites the theme file, and T3 reloads that folder.
//
// scripts/t3-code-stock.json is the built-in T3 Code palette.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import palette from "../brand/palette.mjs";

export const T3_AGENT_THEME_ID = "yanylevin-agent";
const THEME_NAME = "Yanylevin agent";
const HEX = /^#[0-9a-f]{6}$/;

const STOCK = JSON.parse(
  readFileSync(new URL("./t3-code-stock.json", import.meta.url), "utf8"),
);

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex({ r, g, b }) {
  const byte = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function mixHex(from, to, amount) {
  const a = hexToRgb(from);
  const b = hexToRgb(to);
  return rgbToHex({
    r: a.r + (b.r - a.r) * amount,
    g: a.g + (b.g - a.g) * amount,
    b: a.b + (b.b - a.b) * amount,
  });
}

function channel(c) {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function luminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function foreground(fill) {
  const options = ["#18181b", "#000000", "#ffffff"];
  for (const ink of options) {
    if (contrast(fill, ink) >= 4.5) return ink;
  }
  return options.toSorted((a, b) => contrast(fill, b) - contrast(fill, a))[0];
}

// Send and stop only. The composer footer also carries
// data-chat-composer-transition-actions, and the model chip lives in there,
// so a descendant selector paints that chip too.
const SEND_STOP_SELECTORS = [
  "button[data-chat-composer-transition-actions]",
  "[data-chat-composer-compact-send] > :last-child button",
  "[data-chat-composer-collapsed-controls] button",
  'button[aria-label="Send message"]',
  'button[aria-label="Sending when ready"]',
  'button[aria-label="Resume thread"]',
  'button[aria-label="Open composer to compact and send"]',
  'button[aria-label="Update queued message"]',
  'button[aria-label="Compact and send"]',
  'button[aria-label="Queue message"]',
  'button[aria-label="Steer message"]',
  'button[aria-label="Submit message"]',
  'button[aria-label="Stop generation"]',
  'button[aria-label="Stopping"]',
];

function scopeSelectors(scope, extra = "") {
  return SEND_STOP_SELECTORS.map((selector) => `${scope} ${selector}${extra}`).join(",\n");
}

function sendStopCss(lightAccent, darkAccent) {
  const lightInk = foreground(lightAccent);
  const darkInk = foreground(darkAccent);
  const lightHover = mixHex(lightAccent, STOCK.light.canvas, 0.1);
  const darkHover = mixHex(darkAccent, STOCK.dark.canvas, 0.1);
  const paint = (accent, ink) =>
    `background-color: ${accent} !important; color: ${ink} !important; --tw-shadow-color: color-mix(in oklab, ${accent} 24%, transparent) !important;`;
  return `
${scopeSelectors(":root:not(.dark)")} { ${paint(lightAccent, lightInk)} }
${scopeSelectors(":root:not(.dark)", ":hover:not(:disabled)")} { background-color: ${lightHover} !important; }
${scopeSelectors(".dark")} { ${paint(darkAccent, darkInk)} }
${scopeSelectors(".dark", ":hover:not(:disabled)")} { background-color: ${darkHover} !important; }
`.trim();
}

export function t3AgentTheme(source = palette) {
  const lightAccent = source.agent?.accent?.light;
  const darkAccent = source.agent?.accent?.dark;
  if (!HEX.test(lightAccent ?? "") || !HEX.test(darkAccent ?? "")) {
    throw new Error("agent.accent light and dark must be lowercase #rrggbb");
  }
  const light = STOCK.light;
  const dark = STOCK.dark;
  return {
    version: 1,
    name: THEME_NAME,
    appearance: "light",
    canvas: light.canvas,
    accent: light.accent,
    colors: light,
    variants: { dark },
    css: sendStopCss(lightAccent, darkAccent),
  };
}

export function t3AgentThemePath() {
  return join(homedir(), ".t3", "userdata", "themes", `${T3_AGENT_THEME_ID}.json`);
}

// Returns the theme file path when it wrote, or null when T3 is not installed
// or the file already matches.
export function syncT3AgentTheme() {
  const userdata = join(homedir(), ".t3", "userdata");
  if (!existsSync(userdata)) return null;
  const file = t3AgentThemePath();
  mkdirSync(join(userdata, "themes"), { recursive: true });
  const text = `${JSON.stringify(t3AgentTheme(), null, 2)}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === text) return null;
  writeFileSync(file, text);
  return file;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const theme = t3AgentTheme();
  const file = syncT3AgentTheme() ?? t3AgentThemePath();
  console.log(
    `${file}\ntheme accent ${theme.colors.accent} / ${theme.variants.dark.accent}\nsend ${palette.agent.accent.light} / ${palette.agent.accent.dark}`,
  );
}
