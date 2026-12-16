/**
 * Poll ESPN play-by-play for Jordan Love throws and Christian Watson catches.
 * Used by scheduled agents for Alex fantasy updates. Prints new plays on stdout.
 *
 *   node server/nfl-play-watch.js --event 401873122
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DEFAULT_STATE = join(ROOT, "tmp", "prasham-gb-playwatch-state.json");

function parseArgs(argv) {
  const out = { event: "", state: DEFAULT_STATE, fantasy: false, bootstrap: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--event" && argv[i + 1]) out.event = argv[++i];
    else if (argv[i] === "--state" && argv[i + 1]) out.state = argv[++i];
    else if (argv[i] === "--fantasy") out.fantasy = true;
    else if (argv[i] === "--bootstrap") out.bootstrap = true;
  }
  return out;
}

async function fetchJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

function loveThrow(text) {
  const t = String(text || "");
  return /\bJ\.Love\b/i.test(t) && /\bpass\b/i.test(t);
}

function watsonCatch(text) {
  const t = String(text || "");
  if (!/\bC\.Watson\b/i.test(t)) return false;
  return /\bpass\b/i.test(t) || /\breception\b/i.test(t);
}

/** Completions, TDs, and Love runs. Skips incompletions. */
function loveFantasyGood(text) {
  const t = String(text || "");
  if (!/\bJ\.Love\b/i.test(t)) return false;
  if (/pass incomplete/i.test(t)) return false;
  if (/\bpass\b/i.test(t) && !/No Play/i.test(t)) return true;
  if (/(?:rush|scramble|run|right end|left end|up the middle)/i.test(t)) return true;
  return false;
}

/** Watson catches and TDs only. */
function watsonFantasyGood(text) {
  const t = String(text || "");
  if (!/\bC\.Watson\b/i.test(t)) return false;
  if (/pass incomplete/i.test(t)) return false;
  return watsonCatch(t);
}

function playLine(text, fantasy) {
  if (fantasy) {
    if (watsonFantasyGood(text)) return `Watson fantasy: ${text}`;
    if (loveFantasyGood(text)) return `Love fantasy: ${text}`;
    return "";
  }
  if (loveThrow(text)) return `Love: ${text}`;
  if (watsonCatch(text)) return `Watson: ${text}`;
  return "";
}

async function loadState(path) {
  try {
    const raw = await readFile(path, "utf8");
    const j = JSON.parse(raw);
    return {
      seenIds: new Set(Array.isArray(j.seenIds) ? j.seenIds : []),
      gameState: String(j.gameState || ""),
    };
  } catch {
    return { seenIds: new Set(), gameState: "" };
  }
}

async function saveState(path, seenIds, gameState) {
  const body = JSON.stringify(
    { seenIds: [...seenIds].sort(), gameState, updatedAt: new Date().toISOString() },
    null,
    2
  );
  await writeFile(path, body, "utf8");
}

async function gameStatus(eventId) {
  const board = await fetchJson(
    "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"
  );
  const ev = (board.events || []).find((e) => String(e.id) === String(eventId));
  if (!ev) return { state: "unknown", detail: "" };
  const st = ev.status?.type || {};
  return {
    state: st.state || "unknown",
    detail: st.shortDetail || st.description || "",
  };
}

async function allPlayRefs(eventId) {
  const base = `https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/events/${eventId}/competitions/${eventId}/plays`;
  const refs = [];
  let page = 1;
  let pageCount = 1;
  while (page <= pageCount) {
    const j = await fetchJson(`${base}?limit=200&page=${page}`);
    pageCount = Number(j.pageCount) || 1;
    for (const it of j.items || []) {
      const ref = it.$ref;
      if (ref) refs.push({ ref, id: String(ref).split("/plays/")[1]?.split("?")[0] || ref });
    }
    page++;
  }
  return refs;
}

async function main() {
  const { event, state: statePath, fantasy, bootstrap } = parseArgs(process.argv);
  if (!event) {
    console.error(
      "Usage: node server/nfl-play-watch.js --event <espnEventId> [--fantasy] [--bootstrap] [--state path]"
    );
    process.exit(2);
  }

  const status = await gameStatus(event);
  console.log(`GAME_STATUS ${status.state} ${status.detail}`.trim());

  const state = await loadState(statePath);
  const refs = await allPlayRefs(event);
  const newLines = [];

  for (const { ref, id } of refs) {
    if (!id) continue;
    let play;
    try {
      play = await fetchJson(ref);
    } catch {
      continue;
    }
    const text = play.text || "";
    const pid = String(play.id || id);
    if (state.seenIds.has(pid)) continue;
    state.seenIds.add(pid);
    if (bootstrap) continue;
    const line = playLine(text, fantasy);
    if (line) newLines.push(line);
  }

  if (status.state !== state.gameState) state.gameState = status.state;
  await saveState(statePath, state.seenIds, state.gameState);

  for (const line of newLines) console.log(line);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});