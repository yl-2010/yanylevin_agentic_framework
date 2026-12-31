// The Claude plan's limits, their windows, and pace, for the /usage page.
// The rows come from Anthropic through Claude Code. Each one names its group and its next
// reset. How long a group runs is in Anthropic's docs: a session is five hours from its
// first message, and a weekly limit is seven days that end at the same time each week.
// https://support.claude.com/en/articles/11647753
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.usagePace = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const WEEK = 7 * DAY;
  /** A group that is not here has no known length, so it gets no pace. */
  const LENGTH = { session: 5 * HOUR, weekly: WEEK };
  /** A reading comes every 3 minutes. Past this it is shown as an old one. */
  const STALE = 12 * MINUTE;
  /** How far back a limit's pace looks, and how far ahead its warning does. */
  const LOOK = { session: HOUR, weekly: DAY };
  /** A reading is kept at least every half hour. Use between two further apart has no known time. */
  const GAP = 40 * MINUTE;

  function time(value) {
    if (value == null || value === "") return NaN;
    return typeof value === "number" ? value : Date.parse(value);
  }

  /** { start, end } of the window a row is about. Null when it has no reset or no known length. */
  function windowOf(limit) {
    const end = time(limit?.resetsAt);
    const length = LENGTH[limit?.group];
    return Number.isFinite(end) && length ? { start: end - length, end: end } : null;
  }

  /**
   * What the number can be used for right now.
   * idle: no window is open. ended: it was for a window that has since reset.
   * stale: same window, but read a while ago. live: current.
   * @returns {"idle"|"ended"|"stale"|"live"}
   */
  function stateOf(limit, readAt, now) {
    const end = time(limit?.resetsAt);
    if (!Number.isFinite(end)) return "idle";
    if (now >= end) return "ended";
    return now - time(readAt) <= STALE ? "live" : "stale"; // an unknown time is stale
  }

  function nameOf(limit) {
    if (limit.group === "session") return { name: "Session", detail: "5 hours" };
    if (limit.group === "weekly") return { name: limit.scope ? "Week, " + limit.scope : "Week", detail: limit.scope ? limit.scope + " models only" : "all models" };
    const words = String(limit.kind || "limit").replace(/_/g, " ");
    return { name: words.charAt(0).toUpperCase() + words.slice(1), detail: limit.scope || "" };
  }

  /**
   * The plan's week in progress, { from, to }, `to` exclusive. The reset keeps its time from
   * week to week, so an old reading still says when this one started.
   */
  function weekOf(limits, now) {
    const row = (limits || []).find((limit) => limit.kind === "weekly_all") || (limits || []).find((limit) => limit.group === "weekly");
    let to = time(row?.resetsAt);
    if (!Number.isFinite(to)) return null;
    if (to <= now) to += Math.ceil((now - to + 1) / WEEK) * WEEK;
    return { from: to - WEEK, to: to };
  }

  /** Elapsed time over window length as a percent, held to 0..100. */
  function paceOf(win, now) {
    if (!win || !Number.isFinite(now) || !(win.end > win.start)) return null;
    return Math.min(100, Math.max(0, ((now - win.start) / (win.end - win.start)) * 100));
  }

  /**
   * Where the fill of a limit's card changes color, in percent of its width. It is one color to `near` and another
   * to `far`, and `over` says that the second part is use past pace. The card is the whole limit, or all of the use
   * when that is more, so both parts keep their true size next to each other.
   */
  function barOf(used, pace) {
    const use = Math.max(0, used || 0);
    const goal = pace == null ? use : Math.min(100, Math.max(0, pace));
    const share = 100 / Math.max(100, use);
    return { near: Math.min(use, goal) * share, far: Math.max(use, goal) * share, over: use > goal };
  }

  /**
   * Readings of one limit inside a window, as [time, percent, tenths]. Each row is
   * [time, key, percent, reset, tenths].
   * A row for another window can land a little inside this one, so its reset has to match too.
   */
  function readingsIn(history, key, win) {
    return (history || [])
      .filter((row) => row[1] === key && row[0] >= win.from && row[0] < win.to && Math.abs(row[3] - win.to) < HOUR)
      .map((row) => [row[0], row[2], !!row[4]]);
  }

  /** The key the server gives a limit in its history. */
  function keyOf(limit) {
    return limit.scope ? limit.kind + ":" + limit.scope : limit.kind;
  }

  /** What a row's percent may be off by, since Claude rounds it to a tenth or to a whole number. */
  function slack(row) {
    return row[2] ? 0.05 : 0.5;
  }

  /** Percent surely used from `from` to the last row. Rows are [time, percent, tenths], and the first is not after `from`. */
  function riseOf(rows, from) {
    const before = rows.filter((row) => row[0] <= from).at(-1);
    const next = rows.find((row) => row[0] > from);
    const last = rows.at(-1);
    const base = !next || before[0] === from || next[0] - before[0] <= GAP ? before : next;
    return Math.max(0, last[1] - slack(last) - base[1] - (base[1] ? slack(base) : 0));
  }

  /**
   * When the limit is reached at the pace of the last day, or of the last hour for a session. Null
   * unless that comes within the next day, or hour, and before the reset. Only use since the reset
   * counts, and always over the whole day or hour, so a short history makes the pace slower, never
   * faster. Use from a gap in the readings is left out when it may be older than that.
   * @param {string|number} [since] when the plan began
   * @returns {number|null}
   */
  function runsOutAt(limit, readAt, history, now, since) {
    const win = windowOf(limit);
    const look = LOOK[limit?.group];
    const at = time(readAt);
    if (!win || !look || !(limit.percent > 0 && limit.percent < 100) || !(at >= win.start) || now >= win.end) return null;
    const began = time(since);
    const start = Math.max(win.start, began || 0);
    const rows = readingsIn(history, keyOf(limit), { from: start, to: win.end }).filter((row) => row[0] < at);
    // Every window starts at zero, and a new plan does too.
    const rise = riseOf([[start, 0, true], ...rows, [at, limit.percent, !!limit.tenths]], Math.max(now - look, start));
    const left = 100 - limit.percent;
    if (!(rise >= left)) return null;
    const out = now + (left / rise) * look;
    return out < win.end ? out : null;
  }

  /**
   * What Claude last said about one limit in the window { from, to }. The newest reading counts
   * when it is for that window. A past week keeps the last one from before its reset.
   * @returns {{ percent: number, tenths: boolean, at: number }|null} null when that window was never read
   */
  function usedIn(reading, history, key, win) {
    const row = (reading?.limits || []).find((limit) => keyOf(limit) === key);
    const at = time(reading?.at);
    if (row && at >= win.from && at < win.to && Math.abs(time(row.resetsAt) - win.to) < HOUR) return { percent: row.percent, tenths: !!row.tenths, at: at };
    const last = readingsIn(history, key, win).at(-1);
    return last ? { percent: last[1], tenths: last[2], at: last[0] } : null;
  }

  /** A percent Claude reported. One it only gave as a whole number gets no made-up decimal. */
  function reportedText(used) {
    return (used.tenths ? used.percent.toFixed(1) : used.percent) + "%";
  }

  /**
   * Percent of the limit per unit of weight, so that everything logged in the window adds up to
   * what Claude reported. Claude gives one number per limit and no split, so a share is an estimate.
   */
  function rateOf(percent, weight) {
    return Number.isFinite(percent) && weight > 0 ? percent / weight : null;
  }

  /**
   * A share in as few marks as it takes: "~" is an estimate, "\u2265" one with use left out because
   * nothing was read for it, "-" no reading at all. Use under a reported 0% is under a percent.
   * @param {{ pct: number, unread?: boolean, cost?: number }|null} row
   */
  function shareText(row) {
    if (!row || (row.unread && !row.pct)) return "-";
    if (!row.pct) return row.cost > 0 ? "<1%" : "0%";
    if (row.pct < 0.1) return "<0.1%";
    return (row.unread ? "\u2265" : "~") + (Math.round(row.pct * 10) / 10).toFixed(1) + "%";
  }

  /** The weekly window that holds t, stepping whole weeks from a known one. */
  function weekAt(week, t) {
    const from = week.from + Math.floor((t - week.from) / WEEK) * WEEK;
    return { from: from, to: from + WEEK };
  }

  return {
    MINUTE: MINUTE,
    HOUR: HOUR,
    DAY: DAY,
    WEEK: WEEK,
    STALE: STALE,
    windowOf: windowOf,
    stateOf: stateOf,
    nameOf: nameOf,
    weekOf: weekOf,
    paceOf: paceOf,
    barOf: barOf,
    runsOutAt: runsOutAt,
    readingsIn: readingsIn,
    keyOf: keyOf,
    usedIn: usedIn,
    reportedText: reportedText,
    rateOf: rateOf,
    weekAt: weekAt,
    shareText: shareText,
  };
});
