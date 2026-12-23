/**
 * Links in a Write text box. The web viewer and the server both read this file.
 * The iPad has the same rules in WriteCanvasLogic.swift (`WriteTextLinks`).
 *
 * `[label](https://example.com)` shows only the label. A bare https:// or www.
 * address is a link too. Anything else stays the characters that were typed.
 */

const LABELED = /\[([^[\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)/g;
const BARE = /(?:https?:\/\/|www\.)[^\s<>"'[\]{}]+/gi;

/**
 * The address to open, or null when it is not http, https, or mailto.
 * @param {string} raw
 * @returns {string | null}
 */
export function safeHref(raw) {
  const text = String(raw ?? "").trim();
  let url;
  try {
    url = new URL(/^www\./i.test(text) ? `https://${text}` : text);
  } catch {
    return null;
  }
  if (url.protocol === "mailto:") return url.pathname ? url.href : null;
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
  return url.href;
}

function trimBare(token) {
  let s = token;
  while (s.length) {
    const last = s[s.length - 1];
    if (",.;:!?".includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const open = (s.match(/\(/g) || []).length;
      const close = (s.match(/\)/g) || []).length;
      if (close > open) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

/**
 * The words the page shows, and where the links are in them.
 * @param {unknown} source the saved `text`
 * @returns {{ text: string, links: { start: number, end: number, href: string }[] }}
 */
export function parseTextLinks(source) {
  const raw = String(source ?? "");
  const links = [];
  let text = "";
  const plain = (chunk) => {
    for (const match of chunk.matchAll(BARE)) {
      const shown = trimBare(match[0]);
      const href = shown && safeHref(shown);
      if (!href) continue;
      const start = text.length + match.index;
      links.push({ start, end: start + shown.length, href });
    }
    text += chunk;
  };
  let from = 0;
  for (const match of raw.matchAll(LABELED)) {
    const href = safeHref(match[2]);
    if (!href) continue;
    plain(raw.slice(from, match.index));
    links.push({ start: text.length, end: text.length + match[1].length, href });
    text += match[1];
    from = match.index + match[0].length;
  }
  plain(raw.slice(from));
  return { text, links };
}

/** The words the page shows. Use this to measure a text box. */
export function shownText(source) {
  return parseTextLinks(source).text;
}

/**
 * The shown text as drawn lines, each with its place in that text. `wrap` cuts
 * one paragraph into lines and may only drop spaces between them.
 * @param {string} text
 * @param {(paragraph: string) => string[]} wrap
 * @returns {{ text: string, start: number }[]}
 */
export function drawnLines(text, wrap) {
  const lines = [];
  let from = 0;
  for (const paragraph of text.split("\n")) {
    let at = 0;
    for (const line of wrap(paragraph)) {
      at = paragraph.indexOf(line, at);
      lines.push({ text: line, start: from + at });
      at += line.length;
    }
    from += paragraph.length + 1;
  }
  return lines;
}

/**
 * One drawn line, cut where links start and end.
 * @param {string} line
 * @param {number} start where the line starts in the shown text
 * @param {{ start: number, end: number, href: string }[]} links
 * @returns {{ text: string, href: string | null }[]}
 */
export function linkPieces(line, start, links) {
  const end = start + line.length;
  const cuts = new Set([start, end]);
  for (const link of links) {
    for (const at of [link.start, link.end]) if (at > start && at < end) cuts.add(at);
  }
  const points = [...cuts].sort((a, b) => a - b);
  const pieces = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const [a, b] = [points[i], points[i + 1]];
    pieces.push({
      text: line.slice(a - start, b - start),
      href: links.find((link) => a >= link.start && b <= link.end)?.href || null,
    });
  }
  return pieces;
}
