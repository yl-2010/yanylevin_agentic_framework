import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  zonedParts,
  addLocalDays,
  jevTitleRefusal,
  fullDayTimedRefusal,
  calendarCommandError,
  askCalendarApi,
  runCalendar,
} from "./calendar-cli.js";
import { logCalendarCommand, splitVia } from "./agent-actions.js";
import {
  eventsAreIdentical,
  findCreateBlock,
  loadAgentCreated,
  reconcileAgentCalendar,
  recordAgentEvent,
  tombstoneAgentEvent,
  tombstonesFromDeletedMarkdown,
} from "./calendar-memory.js";

describe("calendar-cli date helpers", () => {
  it("formats zoned date keys", () => {
    const p = zonedParts(new Date("2026-08-17T02:00:00.000Z"), "America/Chicago");
    assert.match(p.dateKey, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(p.hm, /^\d{2}:\d{2}$/);
  });

  it("adds calendar days on the UTC date key", () => {
    assert.equal(addLocalDays("2026-08-16", 1), "2026-08-17");
    assert.equal(addLocalDays("2026-08-31", 1), "2026-09-01");
  });

  it("refuses a calendar-on-demand title that names Jev", () => {
    const blocked = jevTitleRefusal(
      "calendar-on-demand",
      "create",
      "ExampleCo: meet Jev (competition prep)",
      ""
    );
    assert.equal(blocked?.skipped, "jev-title");
    assert.equal(
      jevTitleRefusal("calendar-on-demand", "update", "Coffee", "with Jev")?.skipped,
      "jev-title"
    );
    assert.equal(jevTitleRefusal("chat", "create", "ExampleCo: meet Jev", ""), null);
    assert.equal(
      jevTitleRefusal("calendar-on-demand", "create", "ExampleCo: meet Jordan", ""),
      null
    );
  });

  it("refuses a timed event that lasts most of a day", () => {
    const blocked = fullDayTimedRefusal({
      allDay: false,
      start: "2026-09-27T07:00:00Z",
      end: "2026-09-28T06:59:59Z",
    });
    assert.equal(blocked?.skipped, "full-day-timed");
    assert.equal(
      fullDayTimedRefusal({
        allDay: true,
        start: "2026-09-27T07:00:00Z",
        end: "2026-09-28T07:00:00Z",
      }),
      null
    );
    assert.equal(
      fullDayTimedRefusal({
        allDay: false,
        start: "2026-09-27T23:40:00Z",
        end: "2026-09-28T02:40:00Z",
      }),
      null
    );
  });
});

const dinner = {
  title: "Dinner with Sam",
  allDay: false,
  start: "2026-09-14T18:00:00.000Z",
  end: "2026-09-14T19:00:00.000Z",
  location: "Home",
  url: "https://meet.example/abc",
};

describe("calendar delete memory", () => {
  it("refuses an identical tombstone and allows a new time or link", () => {
    const block = findCreateBlock({
      candidate: dinner,
      tombstones: [{ ...dinner, id: "gone" }],
      liveEvents: [],
    });
    assert.equal(block.skipped, "deleted-identical");

    const moved = findCreateBlock({
      candidate: { ...dinner, start: "2026-09-14T20:00:00.000Z", end: "2026-09-14T21:00:00.000Z" },
      tombstones: [{ ...dinner, id: "gone" }],
      liveEvents: [],
    });
    assert.equal(moved, null);

    const linked = findCreateBlock({
      candidate: { ...dinner, url: "https://meet.example/new", location: "https://meet.example/new" },
      tombstones: [{ ...dinner, id: "gone" }],
      liveEvents: [],
    });
    assert.equal(linked, null);

    assert.equal(eventsAreIdentical(dinner, { ...dinner, title: "Dinner with Sam 2026" }), true);
  });

  it("refuses a live event at the same start and lets --force through", () => {
    const live = findCreateBlock({
      candidate: dinner,
      tombstones: [],
      liveEvents: [{ ...dinner, id: "live" }],
    });
    assert.equal(live.skipped, "already-on-calendar");
    const forced = findCreateBlock({
      candidate: dinner,
      tombstones: [{ ...dinner, id: "gone" }],
      liveEvents: [{ ...dinner, id: "live" }],
      force: true,
    });
    assert.equal(forced, null);
  });

  it("reads a deleted.md calendar row as a fingerprint", () => {
    const tombs = tombstonesFromDeletedMarkdown(
      "- deleted 2026-09-09 06:34 | calendar | Fall Media Day | on 2026-09-14 11:00 | Home | was ABC\n"
    );
    const block = findCreateBlock({
      candidate: {
        title: "Fall Media Day",
        allDay: false,
        start: "2026-09-14T18:00:00.000Z",
        end: "2026-09-14T19:00:00.000Z",
        location: "",
        url: "",
      },
      tombstones: tombs,
      liveEvents: [],
    });
    assert.equal(block.skipped, "deleted-identical");
    const later = findCreateBlock({
      candidate: {
        title: "Fall Media Day",
        allDay: false,
        start: "2026-09-14T20:00:00.000Z",
        end: "2026-09-14T21:00:00.000Z",
        location: "",
        url: "",
      },
      tombstones: tombs,
      liveEvents: [],
    });
    assert.equal(later, null);
  });

  it("tombstones a missing event only on the second miss", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cal-mem-"));
    const createdPath = join(dir, "created.jsonl");
    const tombstonePath = join(dir, "deleted.jsonl");
    const deletedMdPath = join(dir, "deleted.md");
    const statePath = join(dir, "state.json");
    try {
      await recordAgentEvent({ ...dinner, id: "ev-1", calendar: "Home" }, { createdPath });
      const paths = { createdPath, tombstonePath, deletedMdPath, statePath };
      const now = new Date("2026-09-14T17:00:00.000Z");
      const first = await reconcileAgentCalendar({
        ...paths,
        now,
        getEvent: async () => ({ ok: true, found: false }),
      });
      assert.equal(first.tombstoned, 0);
      const second = await reconcileAgentCalendar({
        ...paths,
        now,
        getEvent: async () => ({ ok: true, found: false }),
      });
      assert.equal(second.tombstoned, 1);
      const md = await readFile(deletedMdPath, "utf8");
      assert.match(md, /Dinner with Sam/);
      assert.match(md, /was ev-1/);
      const third = await reconcileAgentCalendar({
        ...paths,
        now,
        getEvent: async () => ({ ok: true, found: false }),
      });
      assert.equal(third.tombstoned, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refreshes a live edit and ignores a lookup error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cal-mem-"));
    const createdPath = join(dir, "created.jsonl");
    const tombstonePath = join(dir, "deleted.jsonl");
    const deletedMdPath = join(dir, "deleted.md");
    const statePath = join(dir, "state.json");
    try {
      await recordAgentEvent({ ...dinner, id: "ev-2", calendar: "Home" }, { createdPath });
      const edited = { ...dinner, id: "ev-2", start: "2026-09-14T21:00:00.000Z", calendar: "Home" };
      const now = new Date("2026-09-14T17:00:00.000Z");
      await reconcileAgentCalendar({
        createdPath,
        tombstonePath,
        deletedMdPath,
        statePath,
        now,
        getEvent: async () => ({ ok: true, found: true, event: edited }),
      });
      const rows = await loadAgentCreated({ createdPath });
      assert.equal(rows.find((row) => row.id === "ev-2").start, edited.start);
      await reconcileAgentCalendar({
        createdPath,
        tombstonePath,
        deletedMdPath,
        statePath,
        now,
        getEvent: async () => {
          throw new Error("calendar down");
        },
      });
      const md = await readFile(deletedMdPath, "utf8").catch(() => "");
      assert.equal(md.includes("ev-2"), false);
      await tombstoneAgentEvent({ ...dinner, id: "ev-9" }, "cli-delete", {
        tombstonePath,
        deletedMdPath,
      });
      await tombstoneAgentEvent({ ...dinner, id: "ev-9" }, "cli-delete", {
        tombstonePath,
        deletedMdPath,
      });
      const text = await readFile(deletedMdPath, "utf8");
      assert.equal(text.split("ev-9").length - 1, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("calendar --via action log", () => {
  it("strips --via and skips calendar cards", async () => {
    const split = splitVia([
      "create",
      "--title",
      "Dinner",
      "--via",
      "nightly-actions",
      "--calendar",
      "Home",
    ]);
    assert.equal(split.via, "nightly-actions");
    assert.deepEqual(split.args, ["create", "--title", "Dinner", "--calendar", "Home"]);

    const quiet = splitVia(["events", "--from", "2026-09-01"]);
    assert.equal(quiet.via, "");
    assert.deepEqual(quiet.args, ["events", "--from", "2026-09-01"]);

    const dir = await mkdtemp(join(tmpdir(), "calendar-via-"));
    const path = join(dir, "actions.jsonl");
    try {
      const dropped = await logCalendarCommand({
        via: "calendar-on-demand",
        cmd: "create",
        event: { title: "Dinner Friday", calendar: "Home", id: "ev-1" },
        path,
      });
      assert.equal(dropped, null);
      const nightly = await logCalendarCommand({
        via: "nightly-actions",
        cmd: "create",
        event: { title: "Dinner Friday", calendar: "Home", id: "ev-1" },
        path,
      });
      assert.equal(nightly, null);
      const skipped = await logCalendarCommand({
        via: "",
        cmd: "create",
        event: { title: "Nope", calendar: "Home" },
        path,
      });
      assert.equal(skipped, null);
      const updated = await logCalendarCommand({
        via: "nightly-actions",
        cmd: "update",
        event: { title: "Dinner Friday", calendar: "Home", id: "ev-1" },
        path,
      });
      assert.equal(updated, null);
      await assert.rejects(readFile(path, "utf8"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("calendar reconcile without calendar access", () => {
  it("stops the pass and keeps every event when macOS refuses the calendar", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-cal-denied-"));
    try {
      const createdPath = join(dir, "created.jsonl");
      const statePath = join(dir, "state.json");
      const start = "2026-12-28T20:00:00.000Z";
      await writeFile(
        createdPath,
        ["a", "b", "c"].map((id) => `${JSON.stringify({ id, title: id, start, end: start })}\n`).join("")
      );
      await writeFile(statePath, JSON.stringify({ misses: { b: 1 } }));
      let calls = 0;
      const out = await reconcileAgentCalendar({
        createdPath,
        statePath,
        tombstonePath: join(dir, "deleted.jsonl"),
        deletedMdPath: join(dir, "deleted.md"),
        now: new Date("2026-12-21T20:00:00.000Z"),
        getEvent: async () => {
          calls += 1;
          throw Object.assign(new Error("Command failed: yl-calendar get"), {
            stdout: '{"error":"Calendar access denied. Grant Calendar to yl-calendar","ok":false}',
          });
        },
      });
      assert.equal(calls, 1);
      assert.equal(out.tombstoned, 0);
      assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")).misses, { b: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a program macOS refuses the calendar", () => {
  const refused = () => calendarCommandError("create", { code: 1, stdout: '{"error":"Calendar access denied.","ok":false}' });

  it("gets it from the API", async () => {
    const asked = [];
    const out = await runCalendar(["create", "--title", "Dentist"], {
      here: async () => { throw refused(); },
      askApi: async (path, body) => { asked.push([path, body]); return { ok: true }; },
    });
    assert.deepEqual(out, { ok: true });
    assert.deepEqual(asked, [["/calendar/run", { args: ["create", "--title", "Dentist"] }]]);
  });

  it("uses its own access when it has it, and never repeats a command that failed for another reason", async () => {
    const askApi = async () => assert.fail("the API was asked");
    assert.deepEqual(await runCalendar(["list"], { here: async () => ({ ok: true }), askApi }), { ok: true });
    const late = calendarCommandError("create", { killed: true, signal: "SIGTERM", stdout: "", stderr: "slow" });
    await assert.rejects(runCalendar(["create"], { here: async () => { throw late; }, askApi }), /slow/);
  });

  it("waits for an API that restarts, and sends the command once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yl-cal-"));
    const socketPath = join(dir, "s");
    let runs = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      runs += 1;
      if (runs === 1) res.end('{"ok":true}');
      else req.socket.destroy();
    });
    try {
      await assert.rejects(askCalendarApi("/calendar/run", {}, { socketPath, waitMs: 0 }), /not running/);
      const waiting = askCalendarApi("/calendar/run", {}, { socketPath });
      setTimeout(() => server.listen(socketPath), 100);
      assert.deepEqual(await waiting, { ok: true });
      await assert.rejects(askCalendarApi("/calendar/run", {}, { socketPath }), /may still have run/);
      assert.equal(runs, 2);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("calendar command errors", () => {
  it("gives the exit code and the reason, and leaves the command line out", () => {
    const err = calendarCommandError(
      "create",
      Object.assign(new Error("Command failed: yl-calendar create --notes private"), {
        code: 1,
        cmd: "yl-calendar create --notes private",
        stdout: '{"error":"Calendar access denied. Grant Calendar to yl-calendar","ok":false}\n',
        stderr: "",
      })
    );
    assert.match(err.message, /^yl-calendar create failed \(exit 1\): Calendar access denied/);
    assert.match(err.message, /node for the API/);
    assert.doesNotMatch(err.message, /private/);
    assert.equal(err.cmd, undefined);
  });

  it("names the signal on a timeout and falls back to stderr", () => {
    const err = calendarCommandError("events", {
      code: null,
      killed: true,
      signal: "SIGTERM",
      stdout: "",
      stderr: "slow\nstore",
    });
    assert.equal(
      err.message,
      "yl-calendar events failed (stopped after a timeout or too much output, signal SIGTERM): slow store"
    );
  });
});
