/**
 * Poll Love / Watson fantasy plays every minute. Texts the iMessage chat when
 * new scoring plays appear. Exits when the game is final.
 *
 *   node server/nfl-fantasy-poll-daemon.js --event 401873122 --to +15555550100
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";

const execFileAsync = promisify(execFile);
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SOCKET = "/tmp/personal-agent-local.sock";
const INTERVAL_MS = 60_000;

function parseArgs(argv) {
  const out = {
    event: "401873122",
    to: "",
    state: join(ROOT, "tmp", "yan-prasham-gb-fantasy-state.json"),
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--event" && argv[i + 1]) out.event = argv[++i];
    else if (argv[i] === "--to" && argv[i + 1]) out.to = argv[++i];
    else if (argv[i] === "--state" && argv[i + 1]) out.state = argv[++i];
  }
  return out;
}

async function sendImessage(to, text) {
  await execFileAsync(
    "curl",
    [
      "-sS",
      "--unix-socket",
      SOCKET,
      "-H",
      "Content-Type: application/json",
      "-d",
      JSON.stringify({ to, text }),
      "http://localhost/imessage/send",
    ],
    { maxBuffer: 1024 * 1024 }
  );
}

async function pollOnce(event, state) {
  const { stdout } = await execFileAsync(
    "node",
    [
      join(ROOT, "server", "nfl-play-watch.js"),
      "--event",
      event,
      "--fantasy",
      "--state",
      state,
    ],
    { cwd: ROOT, maxBuffer: 4 * 1024 * 1024 }
  );
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  let gameState = "";
  const plays = [];
  for (const line of lines) {
    if (line.startsWith("GAME_STATUS")) {
      const parts = line.split(" ");
      gameState = parts[1] || "";
    } else plays.push(line);
  }
  return { gameState, plays };
}

async function main() {
  const { event, to, state } = parseArgs(process.argv);
  if (!to) {
    console.error("Usage: node server/nfl-fantasy-poll-daemon.js --to <phone> [--event id]");
    process.exit(2);
  }

  const tick = async () => {
    try {
      const { gameState, plays } = await pollOnce(event, state);
      for (const line of plays) {
        await sendImessage(to, line.replace(/^[^:]+: /, ""));
      }
      if (gameState === "post") {
        await sendImessage(to, "Packers game final. Fantasy watch off.");
        process.exit(0);
      }
    } catch (err) {
      console.error("[nfl-fantasy-poll]", err?.message || err);
    }
  };

  await tick();
  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
}

main();