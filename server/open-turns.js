/**
 * Messages typed in the web or app chat, and turns of an @agent mention's
 * thread, whose reply has not ended yet. The row
 * goes away when the turn does, however it ends, so a row the agent worker
 * finds when it starts belongs to a turn that a crash cut off.
 *
 * The file is on the local disk. The limits file in /tmp has the same turns,
 * but a reboot empties it.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IN_TEST } from "./in-test.js";

/** A test, or a second worker next to the live one, never reads the live file. */
const apart = IN_TEST || String(process.env.AGENT_WORKER_SCHEDULERS || "1") === "0";
const FILE =
  process.env.OPEN_TURNS_FILE ||
  (apart
    ? join(tmpdir(), `yanylevin-open-turns-${process.env.AGENT_WORKER_PORT || process.pid}.json`)
    : join(homedir(), "Library/Application Support/yanylevin/open-turns.json"));

/**
 * id: becomes the id of the error's Resume button, so nothing is reported twice.
 * email: whose folder the chat file is in. sender: who typed the message.
 * text, files: the message as the chat shows it.
 * queued: waiting behind another turn. ui: what a queued one needs to be sent.
 * thread, sentAt: where the model got it and when. Empty before that.
 * resumes: it goes on with a turn that was cut off. kind, since and threads are
 * the ones of its ResumeMark. resent: a crash caught it once before the model
 * had it, so it is not sent by itself a second time.
 * mention: a turn of a mention's thread, of a subagent, or a wake. It has no
 * sender, text, or files here, and never a Resume button. wake: the id of the
 * wake, see subagents.js.
 * @typedef {{
 *   id: string,
 *   sessionId: string,
 *   email: string,
 *   workspace: string,
 *   sender: string,
 *   text: string,
 *   files: { name: string, mimeType: string }[],
 *   chargeId?: string,
 *   choice?: import("./chat-models.js").ModelChoice|null,
 *   queued?: boolean,
 *   ui?: object|null,
 *   resumes?: boolean,
 *   resent?: boolean,
 *   mention?: boolean,
 *   wake?: string,
 *   kind?: "cut"|"background",
 *   since?: number,
 *   threads?: string[],
 *   thread?: string,
 *   sentAt?: number,
 *   root?: string,
 * }} OpenTurn
 */

/** @returns {OpenTurn[]} oldest first */
export function listOpenTurns() {
  try {
    const rows = JSON.parse(readFileSync(FILE, "utf8"));
    return Array.isArray(rows) ? rows.filter((row) => row?.id && row.sessionId && row.email) : [];
  } catch {
    return [];
  }
}

/** Whole or not at all. A crash can come in the middle of this too. @param {OpenTurn[]} rows */
function save(rows) {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
    renameSync(tmp, FILE);
  } catch (err) {
    console.error("[open-turns] save", err instanceof Error ? err.message : err);
  }
}

/** Add a turn, or change what is known about one. @param {Partial<OpenTurn> & { id: string }} row */
export function noteOpenTurn(row) {
  const rows = listOpenTurns();
  const at = rows.findIndex((have) => have.id === row.id);
  if (at >= 0) rows[at] = { ...rows[at], ...row };
  else if (row.sessionId) rows.push(/** @type {OpenTurn} */ (row));
  else return;
  save(rows);
}

/** The turn is over. @param {string|undefined} id */
export function closeOpenTurn(id) {
  if (!id) return;
  const rows = listOpenTurns();
  const left = rows.filter((row) => row.id !== id);
  if (left.length !== rows.length) save(left);
}
