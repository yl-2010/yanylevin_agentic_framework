/**
 * What the chat and the agent are told when a reply did not finish. The person
 * gets one line with a Resume button. The agent gets a note that says what is
 * already done, so it goes on from there and does not start over.
 */

import { readT3Work } from "./t3-runtime.js";

export const CUT_REPLY = "The reply was cut off.";
export const BACKGROUND_CUT_REPLY = "The reply is done, but some background work was cut off.";
/** The turn was stopped from T3 or by an agent, before it said anything. */
export const STOPPED_REPLY = "Stopped.";

/** In a transcript for a later message, instead of the error the person sees. */
export function transcriptNote(mark) {
  const what =
    mark.kind === "background"
      ? "Some background work for the message above was cut off."
      : mark.kind === "cut"
        ? "The reply above was cut off. Some of its work may be done."
        : "No answer to the message above. Nothing ran.";
  return `(${what}${mark.closed ? "" : " The person can resume it."} Leave it alone unless the current message asks for it.)`;
}

/**
 * A new pick in the selector wins. Without one, the turn goes on with the
 * model it was cut off on, also when a later message used another.
 * @param {any} asked what the client sent
 * @param {any} saved the person's last pick in this chat
 * @param {any} ranOn
 */
export function resumeChoice(asked, saved, ranOn) {
  const same =
    !asked ||
    (asked.model === saved?.model && asked.effort === saved?.effort && Boolean(asked.fast) === Boolean(saved?.fast));
  return ranOn && same ? ranOn : asked;
}

/** The newest steps matter most, so the oldest go first when there are many. */
const MAX_STEPS = 80;
const MAX_RESULT = 4000;
const MAX_NOTES = 20;

/** @param {ReturnType<typeof readT3Work>["steps"]} steps @param {number} max */
function stepLines(steps, max) {
  const kept = steps.slice(-max);
  const lines = kept.map((step) =>
    `- ${step.done ? "" : "(cut off partway, may or may not have happened) "}${step.what}${
      step.said ? `\n  → ${step.said.replace(/\s*\n\s*/g, " ")}` : ""
    }`
  );
  if (kept.length < steps.length) lines.unshift(`- (${steps.length - kept.length} earlier steps are not listed)`);
  return lines;
}

/**
 * @param {{
 *   kind?: "cut"|"background",
 *   since?: number,
 *   threads: string[],
 *   current: string,
 *   message?: string,
 *   partial?: string,
 *   read?: typeof readT3Work,
 * }} opts current: the session this goes to. It has its own history, so only
 *   the work of the other ones is listed. Empty for a new session.
 */
export function resumeNote({ kind, since = 0, threads, current, message = "", partial = "", read = readT3Work }) {
  const works = threads.map((id) => ({ id, ...read(id, since) }));
  const elsewhere = works.filter((work) => work.id !== current);
  const steps = elsewhere.flatMap((work) => work.steps);
  const subagents = works.flatMap((work) => work.subagents);
  const lines = [
    kind === "background"
      ? "[Resume] Your reply to this message was finished, but a crash cut off background work it had started. Finish that work. This is not a new request."
      : current
        ? "[Resume] You were cut off by a crash while you worked on this message. Go on from where you stopped. This is not a new request."
        : "[Resume] An earlier agent was cut off by a crash while it worked on the message above. Take over from where it stopped. This is not a new request.",
    "Some of the work may already be done, also when you do not see its result. First check what is done: files changed, commits, messages sent, events or todos added, pages deployed. Then do only what is left. Never repeat something that cannot be undone, such as a message that was already sent. If you cannot tell whether it happened, look it up where it would show.",
  ];
  if (current && message) lines.splice(1, 0, `<message>\n${message.slice(0, 2000)}\n</message>`);
  lines.push(
    partial
      ? `The person still sees this part of the reply. Go on after it. Do not repeat it, and do not say that you were cut off.\n<already_shown>\n${partial}\n</already_shown>\nAnything else that was written before the cut was never shown. If it belongs in the answer, your final reply has to say it.`
      : "The person has not seen any of the reply, so your final reply has to hold all of it. Do not say that you were cut off."
  );
  const notes = elsewhere.flatMap((work) => work.notes || []).filter((text) => !partial.includes(text));
  if (notes.length) {
    lines.push(
      `What the earlier agent wrote on the way. The person did not see it:\n${notes
        .slice(-MAX_NOTES)
        .map((text) => `- ${text.slice(0, MAX_RESULT).replace(/\n/g, "\n  ")}`)
        .join("\n")}`
    );
  }
  if (steps.length) {
    lines.push(`Steps on record from before the cut, oldest first:\n${stepLines(steps, MAX_STEPS).join("\n")}`);
  } else if (!current) {
    lines.push("There is no record of its finished steps, so check with extra care.");
  }
  if (subagents.length) {
    const rows = subagents.map((row) => {
      if (row.status === "completed") {
        return `- "${row.title}" finished. Keep its result and do not run it again:\n  ${row.result.slice(0, MAX_RESULT) || "(it returned no text)"}`;
      }
      const did = stepLines(row.steps, 15);
      return [
        `- "${row.title}" ${
          row.status === "running" ? "was at work, and may still be" : `did not finish (${row.status})`
        }. Check what it already did before you start that work again.${
          row.thread ? ` Its thread is ${row.thread}.` : ""
        }${row.progress ? ` Last progress: ${row.progress}` : ""}`,
        ...did.map((line) => `  ${line.replace(/\n/g, "\n  ")}`),
      ].join("\n");
    });
    lines.push(`Subagents of the cut-off turn:\n${rows.join("\n")}`);
  }
  return lines.join("\n\n");
}
