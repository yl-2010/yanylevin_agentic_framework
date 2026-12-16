// T3 Code theme that matches the stock T3 Code palette, with the accent
// following brand/palette.mjs agent.accent. `npm run brand` rewrites the
// theme file. T3 watches that folder, so an open app picks up the new accent
// without a separate theme edit.
//
// scripts/t3-code-stock.json is the built-in T3 Code palette (light and dark).
// The roles that are the stock blue move to the agent accent. Neutrals stay.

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

function inkOn(fill, surface) {
  if (contrast(fill, surface) >= 4.5) return fill;
  return foreground(surface);
}

// Stock T3 Code uses the same blue for the accent, focus ring, update mark,
// and primary action. Hover is that blue nudged toward the canvas. The update
// wash is a small mix of the accent into the canvas.
function paintAccent(colors, accent, mode) {
  const next = {
    ...colors,
    accent,
    focus: accent,
    update: accent,
    messageAction: accent,
  };
  const ink = foreground(accent);
  next.accentForeground = ink;
  next.messageActionForeground = ink;
  next.messageActionHover = mixHex(accent, colors.canvas, 0.1);
  next.updateSurface = mixHex(colors.canvas, accent, mode === "dark" ? 0.18 : 0.13);
  next.updateForeground = inkOn(accent, next.updateSurface);
  return next;
}

// The composer stop control is a filled circle on the error red
// (bg-destructive), with white text. The send button next to it uses
// message-action. This paints the stop circle with that same pair.
const STOP_BUTTON_CSS = `
[data-chat-composer-transition-actions] button,
button[aria-label="Stop generation"],
button[aria-label="Stopping"] {
  background-color: var(--message-action) !important;
  color: var(--message-action-foreground) !important;
  --tw-shadow-color: color-mix(in oklab, var(--message-action) 24%, transparent) !important;
}
[data-chat-composer-transition-actions] button:hover,
button[aria-label="Stop generation"]:hover,
button[aria-label="Stopping"]:hover {
  background-color: var(--message-action-hover) !important;
}
[data-chat-composer-transition-actions] button:disabled,
[data-chat-composer-transition-actions] button:disabled:hover,
button[aria-label="Stop generation"]:disabled,
button[aria-label="Stop generation"]:disabled:hover,
button[aria-label="Stopping"]:disabled,
button[aria-label="Stopping"]:disabled:hover {
  background-color: var(--message-action) !important;
}
`.trim();

export function t3AgentTheme(source = palette) {
  const lightAccent = source.agent?.accent?.light;
  const darkAccent = source.agent?.accent?.dark;
  if (!HEX.test(lightAccent ?? "") || !HEX.test(darkAccent ?? "")) {
    throw new Error("agent.accent light and dark must be lowercase #rrggbb");
  }
  const light = paintAccent(STOCK.light, lightAccent, "light");
  const dark = paintAccent(STOCK.dark, darkAccent, "dark");
  return {
    version: 1,
    name: THEME_NAME,
    appearance: "light",
    canvas: light.canvas,
    accent: lightAccent,
    colors: light,
    variants: { dark },
    css: STOP_BUTTON_CSS,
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
    `${file}\nlight ${theme.accent} on ${theme.colors.accentForeground}\ndark ${theme.variants.dark.accent} on ${theme.variants.dark.accentForeground}`,
  );
}
