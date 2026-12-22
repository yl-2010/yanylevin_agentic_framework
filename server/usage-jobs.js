/**
 * The agents and jobs a call on the Claude plan can be for, as the usage page
 * lists them. Each one is listed before its first run, so it can be picked, and
 * says zero until then. A kind that is not here still shows once it is used.
 *
 * `kind` is what a run is logged as, see kindFromPrefix in usage-log.js. A new
 * job needs a line here. Its label is the kind with spaces unless it has its own.
 * @type {{ kind: string, label?: string, note?: string }[]}
 */
const JOB_KINDS = [
  { kind: "personal-chat" },
  { kind: "imessage-agent" },
  { kind: "tiktok-agent" },
  { kind: "instagram-agent" },
  { kind: "future-agent" },
  { kind: "fitness-agent" },
  { kind: "site-chat" },
  { kind: "chat-title" },
  { kind: "chat-title-refresh" },
  { kind: "brain-extract" },
  { kind: "calendar-on-demand" },
  { kind: "daily-briefing" },
  { kind: "location-compose" },
  { kind: "triage", label: "nightly triage" },
  { kind: "entities", label: "nightly entities" },
  { kind: "synthesis", label: "nightly synthesis" },
  { kind: "actions", label: "nightly actions" },
  { kind: "lint", label: "nightly lint" },
  { kind: "fact-check" },
];

/** Work someone did in Claude Code themselves, in T3 Code, a terminal or an editor. */
export const CODING = "coding chats";
/** Runs no log says the job of. */
export const OTHER_JOB = "other";

const labels = new Map(JOB_KINDS.map((job) => [job.kind, job.label || job.kind.replace(/-/g, " ")]));

/**
 * The fixed first line of prompts whose runs were not logged, from before a run
 * said its job when it started, in December 2026. Runs since then need no line here.
 */
const FIRST_LINES = [
  ["chat-title", "Reply with only a short chat list title for this first user message."],
];

/** A run with custom tools has its ticket above that line, and every ticket is different. */
const TICKET = /^Custom tool ticket \S+\n/;

export function kindFromFirstLine(text) {
  const start = text.replace(TICKET, "");
  return FIRST_LINES.find(([, line]) => start.startsWith(`${line}\n`))?.[0] || "";
}
export const jobLabel = (kind) => labels.get(kind) || String(kind || "").replace(/-/g, " ") || OTHER_JOB;
/** Every label the page lists, used or not. */
export const JOB_LABELS = [...new Set([...labels.values(), CODING, OTHER_JOB])];
/** Why a filter can stay at zero, by label. */
export const JOB_NOTES = Object.fromEntries(JOB_KINDS.filter((job) => job.note).map((job) => [jobLabel(job.kind), job.note]));
