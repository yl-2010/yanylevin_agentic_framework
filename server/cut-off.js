/**
 * What the chat and the agent are told when a reply did not finish. The person
 * gets one line with a Resume button. The agent gets a note that says what is
 * already done, so it goes on from there and does not start over.
 */

import { AFTER_BLOCK_CHOICE, fullName } from "./chat-models.js";
import { blockIsOpen } from "./home-chat-history.js";
import { readT3Work } from "./t3-runtime.js";

export const CUT_REPLY = "The reply was cut off.";
export const BACKGROUND_CUT_REPLY = "The reply is done, but some background work was cut off.";
/** The turn was stopped from T3 or by an agent, before it said anything. */
export const STOPPED_REPLY = "Stopped.";
export const QUESTION_REPLY =
  "The agent asked a question that this app cannot show, so it was stopped. Send your message again to go on.";

/**
 * What the chat says about a turn that ended at a safeguard or at a question
 * nobody can see. Such a turn is never sent again by itself.
 * @param {string} [t3Status]
 * @param {string} [model] the key of the model it ran on
 * @returns {string} empty for any other end
 */
export function stopReply(t3Status, model) {
  if (t3Status === "refused") return `${modelName(model)}'s safeguard stopped this request.`;
  return t3Status === "needs_input" ? QUESTION_REPLY : "";
}

/** @param {string} [model] */
function modelName(model) {
  return model ? fullName(/** @type {any} */ (model)) : "Claude";
}

/** Only a larger model has Sonnet after it. Nothing comes after Sonnet. @param {string} [model] @returns {("continue"|"stop")[]} */
export function blockChoices(model) {
  return model === "opus" || model === "fable" ? ["continue", "stop"] : [];
}

const CHOICE_LABELS = { continue: `Continue on ${fullName(AFTER_BLOCK_CHOICE.model).split(" ")[0]}`, stop: "Stop" };

/**
 * What every client gets of a BlockMark.
 * @param {import("./home-chat-history.js").BlockMark} mark
 */
export function wireBlock({ id, by, model, choices, answer }) {
  return {
    id,
    by,
    reason: "safeguard",
    model,
    choices: choices.map((one) => ({ id: one, label: CHOICE_LABELS[one], ...(one === "continue" ? { modelChoice: AFTER_BLOCK_CHOICE } : {}) })),
    answer: answer || null,
  };
}

/**
 * The same for a chat app, where nobody has buttons. The pollers only read
 * messages that call the agent, and @agent+ counts as a Sonnet message.
 * @param {string} said what the chat shows
 * @param {import("./home-chat-history.js").BlockMark} mark
 */
export function blockNotice(said, mark) {
  return blockIsOpen(mark)
    ? `${said} Reply "@agent+ continue" to go on with Sonnet, or "@agent+ stop" to leave it.`
    : said;
}

/** For the agent a stopped subagent reports to. @param {import("./home-chat-history.js").BlockMark} mark */
export function blockReport(mark) {
  return `A safeguard stopped this. Tell the person, and do not send the task again, reword it, or give it to another model on your own.${
    blockIsOpen(mark)
      ? " They can choose: go on with Sonnet at high effort, or leave it. They can press that in the subagent's chat, or tell you. Only when they choose Sonnet, give the subagent the same task again in the same words, on Sonnet."
      : ""
  }`;
}

const ANSWER_WORDS = {
  yes: new Set("continue sonnet yes yeah yep yup sure proceed go resume ok okay".split(" ")),
  no: new Set("stop no nope nah cancel ignore leave nevermind never forget drop".split(" ")),
  not: new Set("dont don't not".split(" ")),
  rest: new Set("please pls plz with on it to the using use at high effort ahead just then that this do run switch try model thanks thank you and keep going mind request".split(" ")),
};

/**
 * What a short message in a chat app says to the two choices. Anything with
 * another word in it is a message of its own.
 * @param {string} text
 * @returns {"continue"|"stop"|""}
 */
export function blockAnswer(text) {
  const words = String(text || "")
    .toLowerCase()
    .replace(/\u2019/g, "'")
    .replace(/@agent[+!$g]?(?![\w])/g, " ")
    .match(/[^\s.,!?:;"()]+/g) || [];
  const has = (/** @type {keyof typeof ANSWER_WORDS} */ kind) => words.some((word) => ANSWER_WORDS[kind].has(word));
  if (!words.every((word) => Object.values(ANSWER_WORDS).some((set) => set.has(word)))) return "";
  if (has("no")) return has("not") ? "" : "stop";
  if (!has("yes")) return "";
  return has("not") ? "stop" : "continue";
}

/** In a transcript for a later message, in place of the line the person sees. @param {import("./home-chat-history.js").BlockMark} mark */
export function blockedNote(mark) {
  return `(A safeguard of ${modelName(mark.model)} stopped the message above.${
    mark.answer === "continue" ? " The person chose to go on with Sonnet." : ""
  }${blockIsOpen(mark) ? " The person can still choose to go on with Sonnet." : ""} Leave it alone unless the current message asks for it.)`;
}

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
  const same = !asked || (asked.model === saved?.model && asked.effort === saved?.effort);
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
 *   blockedOn?: string,
 *   read?: typeof readT3Work,
 * }} opts current: the session this goes to. It has its own history, so only
 *   the work of the other ones is listed. Empty for a new session.
 *   blockedOn: the model whose safeguard stopped it, when that was the cut. The
 *   person chose to go on, and the message is above in full.
 */
export function resumeNote({ kind, since = 0, threads, current, message = "", partial = "", blockedOn = "", read = readT3Work }) {
  const works = threads.map((id) => ({ id, ...read(id, since) }));
  const elsewhere = works.filter((work) => work.id !== current);
  const steps = elsewhere.flatMap((work) => work.steps);
  const subagents = works.flatMap((work) => work.subagents);
  const lines = [
    blockedOn
      ? `[Resume] ${modelName(blockedOn)} worked on the message above until its safeguard stopped it. The person was asked, and chose to go on with you. This is the same request.`
      : kind === "background"
      ? "[Resume] Your reply to this message was finished, but a crash cut off background work it had started. Finish that work. This is not a new request."
      : current
        ? "[Resume] You were cut off by a crash while you worked on this message. Go on from where you stopped. This is not a new request."
        : "[Resume] An earlier agent was cut off by a crash while it worked on the message above. Take over from where it stopped. This is not a new request.",
    "Some of the work may already be done, also when you do not see its result. First check what is done: files changed, commits, messages sent, events or todos added, pages deployed. Then do only what is left. Never repeat something that cannot be undone, such as a message that was already sent. If you cannot tell whether it happened, look it up where it would show.",
  ];
  if (current && message && !blockedOn) lines.splice(1, 0, `<message>\n${message.slice(0, 2000)}\n</message>`);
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
