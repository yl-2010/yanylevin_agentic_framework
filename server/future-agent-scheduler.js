/**
 * Starts future agents when they are due. The records are files in OneDrive,
 * where a read or a write can fail for hours, so a failed one is tried again
 * and never taken for "nothing to run".
 *
 * Every way to start a record goes through `run`: its timer, a retry, the
 * check every minute, and the check at startup. `run` lets one through at a
 * time, and a record that started once here does not start again.
 */

import {
  cancelFutureAgent,
  claimFutureAgent,
  futureAgentWait,
  isFutureAgentDue,
  laterRepeatRun,
  markFutureAgentStatus,
  readFutureAgent,
  scheduleFutureAgent,
  sharedFutureAgentRecords,
} from "./future-agents.js";

/** How long to wait after a failed read or write. */
const RETRY_MS = 60_000;

/**
 * A backstop, since a timer or a retry covers the normal case. A minute keeps
 * a missed start about as late as a retry would. Unchanged records come from
 * memory, so a check is one folder listing and a stat sweep on another thread.
 */
const CHECK_MS = 60_000;

/** The same trouble with the same record is one line an hour. */
const LOG_EVERY_MS = 60 * 60 * 1000;

/** Later than this gets a line in the log. */
const LATE_MS = 2 * 60 * 1000;

/**
 * A failed file or network call, which can work the next time. A missing file
 * will still be missing.
 * @param {any} err
 */
function canRetry(err) {
  if (err?.retry === true) return true;
  return typeof err?.syscall === "string" && err.code !== "ENOENT";
}

/** @param {any} err */
function reason(err) {
  return String(err?.code || err?.message || err);
}

/**
 * @param {{
 *   start: (record: object, claim: () => Promise<object|null>) => Promise<{ done: Promise<unknown> }|null|undefined>,
 *   busy?: (sessionId: string) => Promise<unknown>|null|undefined,
 *   root?: string,
 *   retryMs?: number,
 *   checkMs?: number,
 *   log?: (line: string) => void,
 * }} opts
 * `start` calls `claim` right before it does anything that shows, and starts
 * nothing when that returns null. It returns `done` once the turn is under way.
 * A throw means no turn started. `busy` is a turn someone else has going in
 * that chat.
 */
export function createFutureAgentScheduler(opts) {
  const { start, busy = () => null, root } = opts;
  const retryMs = opts.retryMs ?? RETRY_MS;
  const checkMs = opts.checkMs ?? CHECK_MS;
  const log = opts.log || ((line) => console.error(line));

  /** @type {Map<string, { handle: ReturnType<typeof setTimeout>, runAt: string, fireAt: number, retry: boolean }>} */
  const timers = new Map();
  /** In `run` now, from its first read to the end of its turn. */
  /** @type {Set<string>} */
  const live = new Set();
  /** Canceled while live. The file may not be readable when the turn ends. */
  /** @type {Set<string>} */
  const canceled = new Set();
  /** Started here, with the time it was due. */
  /** @type {Map<string, string>} */
  const started = new Map();
  /** Ended here, and the file does not say so yet. */
  /** @type {Map<string, string>} */
  const unsaved = new Map();
  /** Not readable at startup, so a `running` one may be a dead worker's. */
  /** @type {Set<string>} */
  const unread = new Set();
  /** @type {Map<string, number>} */
  const logged = new Map();
  let firstCheckDone = false;
  /** @type {Promise<void>|null} */
  let checking = null;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let checkTimer = null;
  let stopped = false;

  function logHourly(key, line) {
    const now = Date.now();
    if (now - (logged.get(key) ?? -Infinity) < LOG_EVERY_MS) return;
    logged.set(key, now);
    log(line);
  }

  function clear(sessionId) {
    const sid = String(sessionId || "").trim();
    clearTimeout(timers.get(sid)?.handle);
    timers.delete(sid);
  }

  /** One timer per record. Setting it again replaces the old one. */
  function setTimer(sid, wait, entry, fire) {
    clear(sid);
    if (stopped) return;
    const handle = setTimeout(() => {
      timers.delete(sid);
      fire();
    }, wait);
    handle.unref();
    timers.set(sid, { ...entry, handle });
  }

  /** @param {object} record */
  function arm(record) {
    const sid = String(record?.sessionId || "").trim();
    if (!sid) return;
    const plan = futureAgentWait(record);
    const fireAt = record.status === "running" ? Date.now() : Date.parse(record.runAt);
    setTimer(sid, plan.wait, { runAt: record.runAt, fireAt, retry: false }, () => {
      if (plan.rearm) arm(record);
      else void run(sid);
    });
  }

  function retryLater(sid, what, err) {
    logHourly(
      `${sid} ${what}`,
      `[future-agents] ${sid} ${what} failed (${reason(err)}). Trying again every ${Math.round(retryMs / 1000)}s.`
    );
    setTimer(sid, retryMs, { runAt: "", fireAt: Date.now() + retryMs, retry: true }, () => void run(sid));
  }

  /** @param {string} sid */
  async function run(sid) {
    clear(sid);
    // Its turn is over. Only the status is left to save.
    if (unsaved.has(sid)) {
      await saveStatus(sid);
      return;
    }
    if (live.has(sid)) return;
    live.add(sid);
    try {
      await runOnce(sid);
    } catch (err) {
      if (canRetry(err)) {
        retryLater(sid, "start", err);
      } else {
        log(`[future-agents] ${sid} could not start: ${err?.stack || err}`);
        await finish(sid, "failed");
      }
    } finally {
      live.delete(sid);
      canceled.delete(sid);
    }
  }

  async function runOnce(sid) {
    let record = null;
    for (;;) {
      record = await readFutureAgent(sid, { root });
      if (!record || started.get(sid) === record.runAt) return;
      if (!isFutureAgentDue(record)) {
        // Moved to a later time.
        if (record.status === "pending") arm(record);
        return;
      }
      // A repeat that has its next run already is over. Only its status did not get saved.
      if (record.status === "running" && (await laterRepeatRun(record, { root }))) {
        await finish(sid, "done");
        return;
      }
      const turn = busy(sid);
      if (!turn) break;
      await Promise.resolve(turn).catch(() => {});
    }
    const claim = () =>
      claimFutureAgent(sid, { root }).catch((err) => {
        // Nothing started. A run the file does not show could run twice.
        throw Object.assign(err, { retry: true });
      });
    const turn = await start(record, claim);
    if (!turn) return;
    started.set(sid, record.runAt);
    const late = Date.now() - Date.parse(record.runAt);
    if (late > LATE_MS) log(`[future-agents] ${sid} started ${Math.round(late / 60_000)} min late`);
    await turn.done.catch(() => {});
  }

  /**
   * The turn is over. Returns the status that stands, which is `canceled` when
   * someone canceled it meanwhile. A save that fails is tried again.
   * @param {string} sessionId
   * @param {"done"|"failed"} status
   */
  async function finish(sessionId, status) {
    const sid = String(sessionId || "").trim();
    if (canceled.has(sid)) return "canceled";
    unsaved.set(sid, status);
    return saveStatus(sid);
  }

  async function saveStatus(sid) {
    const status = unsaved.get(sid) || "";
    if (!status) return "";
    try {
      const record = await markFutureAgentStatus(sid, status, { root });
      unsaved.delete(sid);
      return record?.status || status;
    } catch (err) {
      if (unsaved.has(sid)) retryLater(sid, `saving "${status}"`, err);
      return canceled.has(sid) ? "canceled" : status;
    }
  }

  /** @param {string} sessionId */
  async function cancel(sessionId) {
    const sid = String(sessionId || "").trim();
    const result = await cancelFutureAgent(sid, { root });
    clear(sid);
    unsaved.delete(sid);
    if (live.has(sid)) canceled.add(sid);
    return result;
  }

  /**
   * Save the next run of a repeat, through `schedule`. A failed write would
   * end the repeat for good, so it is tried again. The id stays the same, so a
   * second try writes over the first.
   * @param {object} input
   * @param {(input: object) => Promise<any>} [schedule]
   */
  async function scheduleNext(input, schedule = scheduleFutureAgent) {
    const runAt = new Date(Math.max(Date.parse(input.runAt), Date.now())).toISOString();
    try {
      return await schedule({ ...input, runAt });
    } catch (err) {
      if (!canRetry(err)) throw err;
      const sid = input.sessionId;
      logHourly(
        `${sid} next`,
        `[future-agents] ${sid} saving the next run failed (${reason(err)}). Trying again every ${Math.round(retryMs / 1000)}s.`
      );
      if (stopped) return null;
      setTimeout(() => {
        scheduleNext(input, schedule).catch((next) => console.error("[future-agents] repeat", sid, next));
      }, retryMs).unref();
      return null;
    }
  }

  async function checkOnce() {
    /** @type {string[]} */
    const bad = [];
    let rows = [];
    let firstError = null;
    try {
      rows = await sharedFutureAgentRecords({
        root,
        onUnreadable: (sid, err) => {
          bad.push(sid);
          firstError ||= err;
        },
      });
    } catch (err) {
      logHourly("check", `[future-agents] check failed (${reason(err)}). Trying again every ${Math.round(checkMs / 1000)}s.`);
      return;
    }
    if (bad.length) {
      logHourly("unreadable", `[future-agents] ${bad.length} not readable, first ${bad[0]} (${reason(firstError)})`);
    }
    for (const row of rows) {
      const sid = row.sessionId;
      const fromDeadWorker = !firstCheckDone || unread.has(sid);
      unread.delete(sid);
      if (row.status !== "pending" && !(row.status === "running" && fromDeadWorker)) continue;
      if (live.has(sid) || unsaved.has(sid) || started.get(sid) === row.runAt) continue;
      const timer = timers.get(sid);
      // A timer whose time has passed did not fire, such as after a long sleep.
      if (timer && timer.fireAt > Date.now() && (timer.retry || timer.runAt === row.runAt)) continue;
      arm(row);
    }
    if (!firstCheckDone) for (const sid of bad) unread.add(sid);
    firstCheckDone = true;
  }

  /** Arms every pending record that has no timer. One at a time. Never rejects. */
  function check() {
    checking ||= checkOnce()
      .catch((err) => console.error("[future-agents] check", err))
      .finally(() => {
        checking = null;
      });
    return checking;
  }

  /** The first check picks up what a dead worker left. The next one starts after it ends. */
  async function startChecks() {
    await check();
    if (stopped) return;
    clearTimeout(checkTimer ?? undefined);
    checkTimer = setTimeout(() => void startChecks(), checkMs);
    checkTimer.unref();
  }

  function stop() {
    stopped = true;
    clearTimeout(checkTimer ?? undefined);
    for (const sid of [...timers.keys()]) clear(sid);
  }

  return { arm, run, finish, cancel, scheduleNext, check, startChecks, stop };
}
