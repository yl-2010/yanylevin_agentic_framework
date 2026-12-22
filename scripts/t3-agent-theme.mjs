// T3 Code theme that keeps the stock palette. The composer send and stop
// circles follow brand/palette.mjs agent.accent. So does the yanylevin
// project mark, once T3 is pointed at brand/t3-project-icon.svg.
// Background fills get a light tint of personal.accent, the main site
// color. `npm run brand` rewrites the theme file, and T3 reloads that folder.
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

// Same path as favicon.svg. fill is none so the theme CSS can paint it.
// T3 shows the file as an <img>, often as a data URL, so the color cannot
// live in the SVG. The id is how the theme CSS finds that image.
const MARK_PATH =
  "M229.4,214.58c0,11.34-9.21,20.52-20.55,20.51l-117.33-.11c-2.66-.02-5.21-.49-7.64-1.48-9.37-3.58-14.91-14.5-12.23-24.2.17-.64.37-1.29.61-1.92,0,0,22.86-63.64,22.86-63.64L26.54,49.57c-6.68-9.17-4.66-22.01,4.51-28.69,9.17-6.67,22.01-4.65,28.68,4.51l52.17,71.64,23.93-66.63c3.8-10.58,15.47-16.08,26.05-12.28,10.59,3.81,16.09,15.47,12.28,26.05l-53.8,149.78,88.53.08c11.34.01,20.53,9.21,20.51,20.55Z";
const MARK_ID = "yanylevin-t3-mark";

export function t3ProjectIconSvg() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="252" height="252" viewBox="0 0 252 252" id="${MARK_ID}">
  <path fill="none" d="${MARK_PATH}"/>
</svg>
`;
}

function markMaskUri() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="252" height="252" viewBox="0 0 252 252"><path fill="#000" d="${MARK_PATH}"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

// A slice of the file's base64, aligned to the marker, plus the filename.
// T3 caches a small SVG as a data URL, so the filename is not always in src.
function projectIconSelectors(scope = "") {
  const bytes = Buffer.from(t3ProjectIconSvg(), "utf8");
  const b64 = bytes.toString("base64");
  const at = bytes.indexOf(MARK_ID);
  if (at < 0) throw new Error("t3 project icon is missing its marker");
  const token = b64.slice(Math.floor(at / 3) * 4, Math.floor(at / 3) * 4 + 24);
  if (token.length < 16 || /["\\\]]/.test(token)) {
    throw new Error("t3 project icon selector token is unusable");
  }
  const prefix = scope ? `${scope} ` : "";
  return [`${prefix}img[src*="t3-project-icon.svg"]`, `${prefix}img[src*="${token}"]`].join(",\n");
}

function projectIconCss(lightAccent, darkAccent) {
  const mask = `url("${markMaskUri()}")`;
  return `
${projectIconSelectors()} {
  -webkit-mask-image: ${mask} !important;
  mask-image: ${mask} !important;
  -webkit-mask-size: contain !important;
  mask-size: contain !important;
  -webkit-mask-repeat: no-repeat !important;
  mask-repeat: no-repeat !important;
  -webkit-mask-position: center !important;
  mask-position: center !important;
  border-radius: 0 !important;
}
${projectIconSelectors(":root:not(.dark)")} { background-color: ${lightAccent} !important; }
${projectIconSelectors(".dark")} { background-color: ${darkAccent} !important; }
`.trim();
}

// Fills only. Text, borders, and the stock blue accents stay put.
// One mix amount for every fill, so the sidebar stays darker than the
// chat surface by the same kind of step as the stock palette.
const BACKGROUND_ROLES = [
  "canvas",
  "chrome",
  "toolbar",
  "toolbarControl",
  "toolbarControlHover",
  "surface",
  "surfaceRaised",
  "surfaceOverlay",
  "secondary",
  "muted",
  "sidebar",
  "sidebarControlSurface",
  "sidebarRowHover",
  "sidebarRowActive",
  "sidebarRowSelected",
  "codeBackground",
  "messageSurface",
  "accentSurface",
  "terminalBackground",
  "input",
];

const LIGHT_TINT = 0.11;
const DARK_TINT = 0.14;

function tintBackgrounds(colors, accent, amount) {
  const next = { ...colors };
  for (const role of BACKGROUND_ROLES) {
    if (typeof next[role] === "string") next[role] = mixHex(next[role], accent, amount);
  }
  return next;
}

// Sidebar Working and Setting up use the info blue (text and the dot),
// which is not a theme role. Done uses the success green.
function workingStatusCss(lightAccent, darkAccent) {
  const text = [
    '[data-slot="sidebar"] .text-info-foreground',
    '[data-thread-item] .text-info-foreground',
  ];
  const fill = [
    '[data-slot="sidebar"] .bg-info',
    '[data-thread-item] .bg-info',
    '[data-slot="sidebar"] .border-info',
    '[data-thread-item] .border-info',
  ];
  const list = (scope, selectors) => selectors.map((selector) => `${scope} ${selector}`).join(",\n");
  const paint = (scope, accent) =>
    `${list(scope, text)} { color: ${accent} !important; }\n${list(scope, fill)} { background-color: ${accent} !important; border-color: ${accent} !important; }`;
  return `
${paint(":root:not(.dark)", lightAccent)}
${paint(".dark", darkAccent)}
`.trim();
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

// The usage-limit banner sets data-chat-composer-collapsed-controls, so the
// gold overlay paints Resume at reset and Snooze until reset. Those two are
// stock inline buttons. Later rules undo the gold fill, ink, hover, and shadow.
const USAGE_LIMIT_RESET_SELECTOR =
  '[data-slot="composer-banner"][data-variant="warning"] [data-slot="composer-banner-actions"] button[data-slot="inline-button"]';

function usageLimitResetCss() {
  const stock =
    "background-color: transparent !important; background-image: none !important; color: var(--foreground) !important; box-shadow: none !important; --tw-shadow-color: transparent !important; text-decoration-line: none !important;";
  const hover =
    "background-color: transparent !important; color: var(--foreground) !important; box-shadow: none !important; --tw-shadow-color: transparent !important; text-decoration-line: underline !important;";
  return `
:root:not(.dark) ${USAGE_LIMIT_RESET_SELECTOR} { ${stock} }
:root:not(.dark) ${USAGE_LIMIT_RESET_SELECTOR}:hover:not(:disabled) { ${hover} }
.dark ${USAGE_LIMIT_RESET_SELECTOR} { ${stock} }
.dark ${USAGE_LIMIT_RESET_SELECTOR}:hover:not(:disabled) { ${hover} }
`.trim();
}

export function t3AgentTheme(source = palette) {
  const lightAccent = source.agent?.accent?.light;
  const darkAccent = source.agent?.accent?.dark;
  const mainLight = source.personal?.accent?.light;
  const mainDark = source.personal?.accent?.dark;
  if (!HEX.test(lightAccent ?? "") || !HEX.test(darkAccent ?? "")) {
    throw new Error("agent.accent light and dark must be lowercase #rrggbb");
  }
  if (!HEX.test(mainLight ?? "") || !HEX.test(mainDark ?? "")) {
    throw new Error("personal.accent light and dark must be lowercase #rrggbb");
  }
  const light = tintBackgrounds(STOCK.light, mainLight, LIGHT_TINT);
  const dark = tintBackgrounds(STOCK.dark, mainDark, DARK_TINT);
  return {
    version: 1,
    name: THEME_NAME,
    appearance: "light",
    canvas: light.canvas,
    accent: light.accent,
    colors: light,
    variants: { dark },
    css: `${sendStopCss(lightAccent, darkAccent)}\n${workingStatusCss(lightAccent, darkAccent)}\n${projectIconCss(lightAccent, darkAccent)}\n${usageLimitResetCss()}`,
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
    `${file}\nlight canvas ${theme.colors.canvas} sidebar ${theme.colors.sidebar} surface ${theme.colors.surface}\ndark canvas ${theme.variants.dark.canvas} sidebar ${theme.variants.dark.sidebar} surface ${theme.variants.dark.surface}`,
  );
}
