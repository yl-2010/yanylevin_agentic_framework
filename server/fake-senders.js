/**
 * For tests only. Import it first in a test file whose code could post to a
 * chat. After that no real sender is behind it, whatever the code under test
 * decides:
 * - iMessage runs a stand-in `osascript`, which notes the send and says it worked.
 * - Teams, TikTok, and Instagram have no saved login, so a send throws.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "fake-senders-"));
const LOG = join(DIR, "imessages.txt");
const BODIES = join(DIR, "bodies.txt");
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));

// Any other script (Mail, Calendar) fails.
writeFileSync(
  join(DIR, "osascript"),
  `#!/bin/sh
case "$1" in */imessage-send.applescript) ;; *) exit 1 ;; esac
printf '%s\\n' "$2" >> "${LOG}"
cat "$3" >> "${BODIES}"
printf '\\0' >> "${BODIES}"
echo sent-chat
`,
  { mode: 0o755 }
);
process.env.PATH = `${DIR}:${process.env.PATH}`;

process.env.SCHOOL_TEAMS_DIR = join(DIR, "teams");
for (const app of ["TIKTOK", "INSTAGRAM"]) {
  process.env[`${app}_SESSION_FILE`] = join(DIR, `${app}.json`);
  process.env[`${app}_SESSIONID`] = "";
}

/** Who the stand-in was asked to text, in order. */
export function fakeIMessages() {
  return existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n") : [];
}

/** The text of each of those, in order. */
export function fakeIMessageBodies() {
  return existsSync(BODIES) ? readFileSync(BODIES, "utf8").split("\0").slice(0, -1) : [];
}
