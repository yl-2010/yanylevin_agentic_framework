// The date ranges of the /usage page. Days are Pacific. server/usage-range.js reads typed ones with the same clock.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.usageRange = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const ZONE = "America/Los_Angeles";

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function validDay(y, m, d) {
    if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1)) return false;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return d <= last;
  }

  const PARTS = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  function partsOf(ms) {
    const got = {};
    for (const part of PARTS.formatToParts(new Date(ms))) got[part.type] = part.value;
    return got;
  }

  // Offset of America/Los_Angeles from UTC at an instant, in ms.
  function zoneOffset(ms) {
    const got = partsOf(ms);
    const wall = Date.UTC(Number(got.year), Number(got.month) - 1, Number(got.day), Number(got.hour) % 24, Number(got.minute), Number(got.second));
    return wall - Math.floor(ms / 1000) * 1000;
  }

  // A Pacific wall clock, given as if it were UTC, as epoch ms.
  function fromWall(wall) {
    let guess = wall - zoneOffset(wall);
    guess = wall - zoneOffset(guess);
    return guess;
  }

  // Midnight Pacific on a YYYY-MM-DD day, as epoch ms.
  function pacificDayStart(key) {
    const bits = String(key).split("-").map(Number);
    return fromWall(Date.UTC(bits[0], bits[1] - 1, bits[2]));
  }

  // The Pacific day of an instant, as YYYY-MM-DD.
  function pacificDay(ms) {
    const got = partsOf(ms);
    return got.year + "-" + got.month + "-" + got.day;
  }

  // The Pacific clock at an instant, as YYYY-MM-DDTHH:MM.
  function pacificClock(ms) {
    const got = partsOf(ms);
    return pacificDay(ms) + "T" + got.hour + ":" + got.minute;
  }

  // "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM", Pacific, as epoch ms. A day alone is its midnight. NaN for anything else.
  function parseClock(text) {
    const hit = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](?:([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?|(24):00(?::00)?))?$/.exec(String(text).trim());
    if (!hit) return NaN;
    const y = Number(hit[1]);
    const m = Number(hit[2]);
    const d = Number(hit[3]);
    if (!validDay(y, m, d)) return NaN;
    return fromWall(Date.UTC(y, m - 1, d, Number(hit[4] || hit[6] || 0), Number(hit[5] || 0)));
  }

  function addDay(key, days) {
    const bits = String(key).split("-").map(Number);
    const dt = new Date(Date.UTC(bits[0], bits[1] - 1, bits[2] + days));
    return dt.getUTCFullYear() + "-" + pad(dt.getUTCMonth() + 1) + "-" + pad(dt.getUTCDate());
  }

  // Midnight at the start of the last `count` Pacific days, today included.
  function lastDaysStart(count, now) {
    return pacificDayStart(addDay(pacificDay(now), 1 - count));
  }

  // A typed range is { text, from, until }. `until` is exclusive, and null for one that runs to now.
  function openAt(range, now) {
    return range.until == null || range.until > now;
  }

  // The saved copy of a typed range, or null when it is not one.
  function savedRange(raw, now) {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!row || typeof row.text !== "string" || !Number.isFinite(row.from) || !(row.from < now)) return null;
    if (row.until !== null && !(Number.isFinite(row.until) && row.until > row.from)) return null;
    return { text: row.text, from: row.from, until: row.until };
  }

  // "Nov 26 to now", "Dec 22", "Dec 27, 2 PM to Dec 28". A year shows when it is not this one, a time when it is not midnight.
  function rangeLabel(range, now) {
    const year = pacificDay(now).slice(0, 4);
    const midnight = function (ms) {
      return pacificDayStart(pacificDay(ms)) === ms;
    };
    const show = function (ms, clock) {
      const options = { timeZone: ZONE, month: "short", day: "numeric" };
      if (pacificDay(ms).slice(0, 4) !== year) options.year = "numeric";
      const day = new Intl.DateTimeFormat("en-US", options).format(ms);
      if (!clock) return day;
      return day + ", " + new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" }).format(ms).replace(":00", "");
    };
    const start = show(range.from, !midnight(range.from));
    if (openAt(range, now)) return midnight(range.from) && pacificDay(range.from) === pacificDay(now) ? start : start + " to now";
    const whole = midnight(range.until);
    const end = show(whole ? range.until - 1 : range.until, !whole);
    return start === end ? start : start + " to " + end;
  }

  return {
    ZONE: ZONE,
    pacificDayStart: pacificDayStart,
    pacificDay: pacificDay,
    pacificClock: pacificClock,
    parseClock: parseClock,
    addDay: addDay,
    lastDaysStart: lastDaysStart,
    openAt: openAt,
    savedRange: savedRange,
    rangeLabel: rangeLabel,
  };
});
