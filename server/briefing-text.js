/**
 * How a news story of the Daily Briefing is built. The writer (skill daily-news)
 * gives each story `parts`, so every page shows the same emphasis and none has
 * to guess what matters. `body` is the same
 * story as plain lines. Code writes it, for the places that show only text.
 * home/briefing-parts.js turns `parts` into HTML.
 *
 *   node server/briefing-text.js <todo.json or draft.json>   fill in `body` and print what is off
 */

import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

/** A key phrase stands between two pairs of stars. */
const KEY = /\*\*([^*]+)\*\*/g;
const bare = (text) => String(text || "").replace(KEY, "$1").trim();
const count = (text) => bare(text).split(/\s+/).filter(Boolean).length;

/** The most words that still read at a glance. */
const WORDS = { lead: 30, point: 32, quote: 32, before: 30, next: 30 };
const MOST = { lead: 1, figures: 1, quote: 1, before: 1, next: 1, point: 4 };

/** The parts of a story that can be shown, or null for a plain `body`. */
export function partsOf(capsule) {
  const parts = (Array.isArray(capsule?.parts) ? capsule.parts : []).flatMap((part) => {
    if (part?.kind === "figures") {
      const items = (Array.isArray(part.items) ? part.items : []).filter((item) => bare(item?.value));
      return items.length ? [{ kind: "figures", items: items.map(({ value, label }) => ({ value: bare(value), label: bare(label) })) }] : [];
    }
    if (!WORDS[part?.kind] || !bare(part.text)) return [];
    return [{ kind: part.kind, text: String(part.text).trim(), ...(bare(part.by) ? { by: bare(part.by) } : {}) }];
  });
  return parts.length ? parts : null;
}

/** Every piece of text in a part, in order, with no marks. */
export const piecesOf = (part) =>
  part.kind === "figures" ? part.items.flatMap(({ value, label }) => [value, label]).filter(Boolean) : [bare(part.text), part.by].filter(Boolean);

export const keysOf = (parts) => parts.flatMap((part) => [...String(part.text || "").matchAll(KEY)].map((m) => m[1].trim()));

/** The story as lines of plain text. */
export function plainBody(parts) {
  const lines = parts.map((part) => {
    if (part.kind === "figures") return part.items.map(({ value, label }) => (label ? `${value}: ${label}` : value)).join("\n");
    const text = bare(part.text);
    if (part.kind === "quote") return part.by ? `${text}\n${part.by}` : text;
    if (part.kind === "before") return `Before: ${text}`;
    if (part.kind === "next") return `Next: ${text}`;
    return part.kind === "point" ? `- ${text}` : text;
  });
  return lines.reduce((all, line, i) => all + (i && !(parts[i].kind === "point" && parts[i - 1].kind === "point") ? "\n\n" : i ? "\n" : "") + line, "");
}

/** What makes a story slow to read, as lines for the agent that wrote it. */
export function textProblems(capsules) {
  const problems = [];
  let shape = "";
  let alike = 0;
  for (const capsule of (capsules || []).filter((c) => c?.noVote !== true)) {
    const say = (text) => problems.push(`${capsule.id}: ${text}`);
    const raw = Array.isArray(capsule.parts) ? capsule.parts : [];
    const parts = partsOf(capsule);
    if (!parts) { say("has no parts, so it shows as one block"); continue; }
    if (parts.length !== raw.length) say("has a part with no text or with a kind nobody shows");
    if (parts[0].kind !== "lead") say("does not start with its lead");
    for (const [kind, most] of Object.entries(MOST)) {
      const n = parts.filter((part) => part.kind === kind).length;
      if (n > most) say(`has ${n} ${kind} parts, and ${most} is the most`);
    }
    for (const part of parts) {
      if (part.kind === "figures") {
        if (part.items.length > 3) say("has over 3 figures");
        for (const { value, label } of part.items) {
          if (!/\d/.test(value) || value.length > 16) say(`"${value}" is not a short number`);
          if (!label || count(label) > 9) say(`"${value}" needs a label of 1 to 9 words`);
        }
        continue;
      }
      if (count(part.text) > WORDS[part.kind]) say(`its ${part.kind} has ${count(part.text)} words, and ${WORDS[part.kind]} is the most: "${bare(part.text).slice(0, 50)}"`);
      const keys = keysOf([part]);
      if (keys.length > 1) say(`has ${keys.length} key phrases in one ${part.kind}`);
      if (keys.some((key) => count(key) > 5)) say(`"${keys.find((key) => count(key) > 5)}" is long for a key phrase`);
      if (/\*/.test(bare(part.text))) say("has a star that marks nothing");
      if (part.kind === "quote" && !part.by) say("has a quote with nobody's name");
    }
    if (keysOf(parts).length > 3) say(`has ${keysOf(parts).length} key phrases, and 3 is the most`);
    const now = parts.map((part) => part.kind).join(" ");
    alike = now === shape ? alike + 1 : 1;
    shape = now;
    if (alike === 3) say(`is the third story in a row built as "${now}"`);
  }
  return problems;
}

/**
 * Write `body` from `parts`. A story that lost its parts on the way from the
 * draft gets them back. Changes the capsules it is given.
 */
export function fillBodies(capsules, draft = []) {
  for (const capsule of capsules || []) {
    if (!capsule || capsule.noVote === true) continue;
    if (!partsOf(capsule)) capsule.parts = draft.find((c) => c?.id === capsule.id)?.parts;
    const parts = partsOf(capsule);
    if (parts) capsule.body = plainBody(parts);
    else delete capsule.parts;
  }
  return capsules;
}

/** Fill in the bodies of a file that has `capsules`. @returns what is off in them */
export async function finishFile(path, draftPath = "") {
  const data = JSON.parse(await readFile(path, "utf8"));
  const draft = draftPath ? await readFile(draftPath, "utf8").then((raw) => JSON.parse(raw).capsules).catch(() => []) : [];
  const before = JSON.stringify(data);
  fillBodies(data.capsules, Array.isArray(draft) ? draft : []);
  if (JSON.stringify(data) !== before) await writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
  return textProblems(data.capsules);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.argv[2]) {
    console.error("usage: node server/briefing-text.js <todo.json or draft.json>");
    process.exit(2);
  }
  const problems = await finishFile(process.argv[2]);
  for (const line of problems) console.log(`FIX ${line}`);
  if (!problems.length) console.log("Every story has its parts, and the bodies are filled in.");
  process.exitCode = problems.length ? 1 : 0;
}
