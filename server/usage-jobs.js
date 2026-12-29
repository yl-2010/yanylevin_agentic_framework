import agentTree from "../dashboard/agents.js";
import { JOB_DOES_ITS_WORK } from "./job-prompt.js";

/**
 * The agents and jobs a call on the Claude plan can be for, as the usage page
 * lists them. Each one is listed before its first run, so it can be picked, and
 * says zero until then. A kind that is not here still shows once it is used.
 *
 * `kind` is what a run is logged as, see kindFromPrefix in usage-log.js. A new
 * job needs a line here. An agent in the dashboard's tree has its name from
 * there, and one that is a part of another counts under that one. Any other has
 * the `label` here, or its kind with spaces.
 * @type {{ kind: string, label?: string, note?: string }[]}
 */
const JOB_KINDS = [
  { kind: "personal-chat" },
  { kind: "imessage-agent" },
  { kind: "tiktok-agent" },
  { kind: "instagram-agent" },
  { kind: "future-agent" },
  { kind: "fitness-agent" },
  { kind: "chat-title" },
  { kind: "chat-title-refresh" },
  { kind: "brain-extract" },
  { kind: "calendar-on-demand" },
  { kind: "urgent-fix" },
  { kind: "daily-briefing-news" },
  { kind: "daily-briefing-agent-recap" },
  { kind: "daily-briefing-unslop" },
  { kind: "location-compose" },
  { kind: "usage-range", label: "Usage page dates" },
  { kind: "triage" },
  { kind: "entities" },
  { kind: "synthesis" },
  { kind: "actions" },
  { kind: "lint" },
  { kind: "fact-check" },
];

/** Work someone did in Claude Code themselves, in T3 Code, a terminal or an editor. */
export const CODING = "Coding chats";
/** Runs no log says the job of. */
export const OTHER_JOB = "Other";
/** What t3-runtime.js calls every thread it starts. These say nothing, so /usage shows the agent's name for them. */
export const GENERIC_TITLES = new Set(["Personal Agent", "Scheduled agent"]);

/** What each kind counts under: its agent in the tree. */
const treeNames = new Map(agentTree.agents.flatMap(({ name, runs }) => runs.filter((run) => run.job).map((run) => [run.job, name])));
const inWords = (kind) => kind.charAt(0).toUpperCase() + kind.slice(1).replace(/-/g, " ");
const labels = new Map(JOB_KINDS.map(({ kind, label }) => [kind, treeNames.get(kind) || label || inWords(kind)]));
labels.set("context-synthesis", labels.get("synthesis")); // the same pipeline, run by hand for people or before it had steps

/**
 * The fixed first line of prompts whose runs were not logged, from before a run
 * said its job when it started, in December 2026. Runs since then need no line here.
 */
const FIRST_LINES = [
  ["chat-title", "Reply with only a short chat list title for this first user message."],
];

/** A run with custom tools has its ticket above that line, and every ticket is different. */
const TICKET = /^Custom tool ticket \S+\n/;

/** What a run said when that does not name one agent. Its prompt can. */
export const VAGUE_KINDS = new Set(["daily-briefing", "unspecified"]);

export function kindFromFirstLine(text) {
  const start = text.replace(TICKET, "").replace(JOB_DOES_ITS_WORK, "").trimStart();
  return FIRST_LINES.find(([, line]) => start.startsWith(`${line}\n`))?.[0] || "";
}
export const jobLabel = (kind) => labels.get(kind) || treeNames.get(kind) || inWords(String(kind || "")) || OTHER_JOB;
/** Every label the page lists, used or not. */
export const JOB_LABELS = [...new Set([...labels.values(), CODING, OTHER_JOB])];
/** Why a filter can stay at zero, by label. */
export const JOB_NOTES = Object.fromEntries(JOB_KINDS.filter((job) => job.note).map((job) => [jobLabel(job.kind), job.note]));
