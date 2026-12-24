/**
 * Repairs what broke overnight, before the Daily Briefing is written. Yan only.
 * What it could not repair is the only thing the recap shows under URGENT.
 *
 * The run is its own T3 thread, so it lives through an API restart, also one it
 * does itself. state.json keeps the thread, and the next start waits for it.
 * The agent writes <date>.json, the report the recap copies from.
 *
 *   node --env-file=server/.env server/urgent-fix-agent.js              tonight's run
 *   node --env-file=server/.env server/urgent-fix-agent.js --force      run it again
 *   node --env-file=server/.env server/urgent-fix-agent.js --about "What just broke"
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promptWithAuthRetry, sleep } from "./agent-turns.js";
import { jobModelSpec, OPUS_56_HIGH_SPEC } from "./claude-models.js";
import {
  addDaysToDateKey,
  BRIEFING_REPO_ROOT,
  briefingContext,
  briefingExists,
  briefingNow,
  clockHm,
  hmToMinutes,
  NIGHTLY_STATUS_PATH,
  prefetchNightlyStatus,
  readBriefingMeta,
  schedulerWait,
  zonedLocalToUtc,
} from "./daily-briefing-agent.js";
import { jobPrompt, skillPath } from "./job-prompt.js";
import { nextLocalHmAt } from "./location-history-agent.js";

export const URGENT_FIX_MODEL_SPEC = jobModelSpec(process.env.URGENT_FIX_MODEL, OPUS_56_HIGH_SPEC);

export const DEFAULT_URGENT_FIX_HM = "03:15";
const MINUTE = 60_000;
/** It stops this long before the briefing starts, so the report is final. */
const DONE_BEFORE_BRIEFING_MS = 5 * MINUTE;
/** A late run still gets this long. */
const SHORTEST_RUN_MS = 25 * MINUTE;
/** How long the start waits for a late fact-check, the last nightly job. */
const NIGHT_WAIT_MS = 25 * MINUTE;
/** Runs in one day. A night with no report gets two of them. */
export const MAX_RUNS = 5;

const fixDir = () => process.env.URGENT_FIX_DIR || join(homedir(), "Library/Application Support/yanylevin/urgent-fix");
const statePath = () => join(fixDir(), "state.json");
export const fixReportPath = (dateKey) => join(fixDir(), `${dateKey}.json`);
export const urgentFixHm = (meta) => clockHm(meta?.urgentFixLocalTime, DEFAULT_URGENT_FIX_HM);

async function readJson(path) {
  try {
    const data = JSON.parse(await readFile(path, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

async function saveState(state) {
  await mkdir(fixDir(), { recursive: true });
  await writeFile(statePath(), `${JSON.stringify(state, null, 2)}\n`);
}

/** The day's report, or null when there is none that can be read. */
export async function readFixReport(dateKey) {
  const report = await readJson(fixReportPath(dateKey));
  if (!report || !Array.isArray(report.fixed) || !Array.isArray(report.open)) return null;
  return report;
}

/**
 * When a run that starts now has to be done: five minutes before the briefing,
 * or `minutes` from now if that is later.
 */
export function fixDeadline({ meta, dateKey, timezone, now = Date.now(), minutes = 0 }) {
  const briefing = zonedLocalToUtc(dateKey, clockHm(meta?.compileLocalTime, "06:00"), timezone).getTime();
  return Math.max(briefing - DONE_BEFORE_BRIEFING_MS, now + Math.max(SHORTEST_RUN_MS, minutes * MINUTE));
}

/**
 * @param {{ dateKey?: string, threadId?: string, status?: string, deadline?: string, runs?: number }|null} state
 * @param {{ dateKey: string, reported: boolean, force?: boolean, about?: string, now?: number }} day
 * @returns {"resume"|"start"|"done"}
 */
export function nextFixStep(state, { dateKey, reported, force = false, about = "", now = Date.now() }) {
  const mine = state?.dateKey === dateKey ? state : null;
  if (mine?.status === "running" && mine.threadId && now < Date.parse(mine.deadline || "")) return "resume";
  if (force) return "start";
  const runs = mine?.runs || 0;
  if (about) return runs < MAX_RUNS ? "start" : "done";
  return reported || runs >= 2 ? "done" : "start";
}

export function buildUrgentFixPrompt({ dateKey, timezone, stopAt, about = "", again = false }) {
  return jobPrompt([
    `Follow ${skillPath("urgent-fix")}.`,
    `Today: ${dateKey} (${timezone}). Stop by ${stopAt}. The run is cut off then.`,
    `Nightly status: ${NIGHTLY_STATUS_PATH}`,
    `Write the report to ${fixReportPath(dateKey)}`,
    `Last night's report: ${fixReportPath(addDaysToDateKey(dateKey, -1))}`,
    about && `This run is only about what just broke: ${about}`,
    again && "The report for today already exists. Keep what is in it, and change only what you check now.",
  ]);
}

/** One at a time. A call during a run waits for it, then finds the day done. */
let queue = Promise.resolve();

/**
 * @param {{ dateKey?: string, force?: boolean, about?: string, minutes?: number }} [opts]
 *   about: something that broke after the nightly run. minutes: how long its repair can take.
 */
export function runUrgentFix(opts = {}) {
  const job = queue.then(() => runOnce(opts));
  queue = job.catch(() => {});
  return job;
}

/** The nightly jobs write what this run checks, so let a late one finish. */
async function waitForNight(dateKey) {
  const { factCheckRanOn } = await import("./fact-check-agent.js");
  const until = Date.now() + NIGHT_WAIT_MS;
  while (Date.now() < until && !(await factCheckRanOn(dateKey))) await sleep(20_000);
}

async function runOnce({ dateKey: day, force = false, about = "", minutes = 0, wait = false } = {}) {
  const { meta, dateKey, timezone } = await briefingContext({ dateKey: day });
  const log = (text) => console.log(`[urgent-fix] ${dateKey} ${text}`);
  let state = await readJson(statePath());
  let step = nextFixStep(state, { dateKey, force, about, reported: Boolean(await readFixReport(dateKey)) });
  if (step === "done") {
    log("skip: already ran");
    return { ok: true, skipped: true, dateKey };
  }

  const { interruptT3Thread, t3OneShotResume } = await import("./t3-runtime.js");
  /** Stops the thread at the deadline, so nothing is still changing when the recap is written. */
  const withDeadline = async (work) => {
    const timer = setTimeout(() => {
      log("stopping it, out of time");
      if (state.threadId) interruptT3Thread(state.threadId);
    }, Math.max(1000, Date.parse(state.deadline) - Date.now()));
    try {
      return await work();
    } finally {
      clearTimeout(timer);
    }
  };

  let status = "";
  if (step === "resume") {
    log("waiting for the run that is going");
    const result = await withDeadline(() => t3OneShotResume(state.threadId));
    status = String(result?.status || "");
    if (!status) step = "start"; // the thread is gone
  } else if (state?.status === "running" && state.threadId) {
    await interruptT3Thread(state.threadId); // out of time while the API was down
  }
  if (step === "start") {
    if (wait) await waitForNight(dateKey);
    await prefetchNightlyStatus(dateKey, timezone);
    const deadline = fixDeadline({ meta, dateKey, timezone, minutes });
    const again = Boolean(await readFixReport(dateKey));
    state = {
      dateKey,
      status: "running",
      startedAt: new Date().toISOString(),
      deadline: new Date(deadline).toISOString(),
      runs: (state?.dateKey === dateKey ? state.runs || 0 : 0) + 1,
      ...(about ? { about } : {}),
    };
    await saveState(state);
    const stopAt = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" }).format(deadline - 3 * MINUTE);
    log(`run ${state.runs} on ${URGENT_FIX_MODEL_SPEC.id}, until ${stopAt}`);
    const outcome = await withDeadline(() =>
      promptWithAuthRetry({
        prefix: "urgent-fix",
        laterDelaysMs: [], // a retry hours from now would run past the deadline
        prompt: buildUrgentFixPrompt({ dateKey, timezone, stopAt, about, again }),
        model: URGENT_FIX_MODEL_SPEC,
        cwd: BRIEFING_REPO_ROOT,
        onThread: (threadId) => {
          state.threadId = threadId;
          saveState(state).catch((err) => console.error("[urgent-fix] state", err));
        },
      })
    ).catch((err) => {
      console.error("[urgent-fix]", err);
      return null;
    });
    status = String(outcome?.result?.status || "error");
  }

  const report = await readFixReport(dateKey);
  await saveState({ ...state, status: report ? "done" : "failed", endedAt: new Date().toISOString() });
  log(`run ${status}, ${report ? `${report.fixed.length} fixed, ${report.open.length} open` : "no report"}`);
  return { ok: Boolean(report), dateKey, status, fixed: report?.fixed.length || 0, open: report?.open.length || 0 };
}

/**
 * For the briefing: let tonight's run finish, or do one that was missed. It
 * never throws. After 30 minutes the recap goes on without a report. With one,
 * it waits 10, because the repair of a late job can take hours.
 */
export async function settleUrgentFix(dateKey) {
  const forMs = ((await readFixReport(dateKey)) ? 10 : 30) * MINUTE;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, forMs, { ok: false, late: true, dateKey }); });
  const run = runUrgentFix({ dateKey }).catch((err) => {
    console.error("[urgent-fix] failed", err);
    return { ok: false, dateKey };
  });
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

/** After an API start: wait for a run that is going, or do one the night missed. */
async function recoverUrgentFix() {
  const meta = await readBriefingMeta();
  const now = briefingNow(meta);
  const state = await readJson(statePath());
  const going = state?.status === "running" && state.dateKey === now.dateKey;
  if (!going && (now.minutes < hmToMinutes(urgentFixHm(meta)) || (await briefingExists(now.dateKey)))) return null;
  return runUrgentFix({ dateKey: now.dateKey, wait: true });
}

/** @type {ReturnType<typeof setTimeout>|null} */
let timer = null;

async function armTimer() {
  const meta = await readBriefingMeta();
  const when = nextLocalHmAt(meta, urgentFixHm(meta));
  const wait = schedulerWait(when);
  console.log(`[urgent-fix] next run ${when.toISOString()} (in ${Math.round(wait.delay / MINUTE)} min)${wait.fire ? "" : " recheck"}`);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (wait.fire) runUrgentFix({ wait: true }).catch((err) => console.error("[urgent-fix] scheduled run failed", err));
    startTimer();
  }, wait.delay);
}

function startTimer() {
  armTimer().catch((err) => {
    console.error("[urgent-fix] schedule failed", err);
    timer = setTimeout(startTimer, 60 * MINUTE);
  });
}

export function startUrgentFixScheduler() {
  startTimer();
  // Before the briefing's own recovery, which waits for this run.
  setTimeout(() => recoverUrgentFix().catch((err) => console.error("[urgent-fix] recovery failed", err)), 4000);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const about = args.includes("--about") ? String(args[args.indexOf("--about") + 1] || "") : "";
  runUrgentFix({ force: args.includes("--force"), about })
    .then((result) => {
      console.log("[urgent-fix]", result);
      process.exit(result.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error("[urgent-fix] failed", err);
      process.exit(1);
    });
}
