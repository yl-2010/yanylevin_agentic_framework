import "./fake-senders.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createFutureAgentScheduler } from "./future-agent-scheduler.js";
import {
  cancelFutureAgent,
  formatScheduledSystemBlock,
  futureAgentsDir,
  listFutureAgentRecords,
  nextRepeatRun,
  readFutureAgent,
  scheduleFutureAgent,
  updateFutureAgent,
} from "./future-agents.js";
import { nextRepeatAt } from "./local-clock.js";

const EMAIL = "you@example.com";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 1440;
const WEEK = 7 * DAY;
const pacific = (iso) => new Date(iso).toLocaleString("sv-SE", { timeZone: "America/Los_Angeles" }).slice(0, 16);
/** When each run ends, in Pacific time, and the time that comes after it. */
const after = (runAt, repeatMinutes, ended, repeatFrom) => pacific(nextRepeatAt({ runAt, repeatMinutes, repeatFrom }, Date.parse(ended)));

describe("the next planned time of a repeat", () => {
  const daily = "2027-01-05T08:30:00-08:00";

  it("is the same after a quick run, a slow one, and one that started late", () => {
    for (const ended of ["2027-01-05T08:30:05-08:00", "2027-01-05T10:10:00-08:00", "2027-01-05T23:59:00-08:00"]) {
      assert.equal(after(daily, DAY, ended), "2027-01-06 08:30");
    }
  });

  it("skips the days that were missed, and never comes twice", () => {
    assert.equal(after(daily, DAY, "2027-01-08T09:00:00-08:00"), "2027-01-09 08:30");
    // On the minute, that time is used up or gone.
    assert.equal(after(daily, DAY, "2027-01-06T08:30:00-08:00"), "2027-01-07 08:30");
    assert.equal(after(daily, DAY, "2027-01-05T08:00:00-08:00"), "2027-01-06 08:30");
  });

  /** Runs that each end 3 minutes after they start. */
  const chain = (runAt, repeatMinutes, count) => {
    const times = [new Date(runAt).toISOString()];
    while (times.length < count) times.push(nextRepeatAt({ runAt: times.at(-1), repeatMinutes, repeatFrom: times[0] }, Date.parse(times.at(-1)) + 3 * MINUTE));
    return times.map(pacific);
  };

  it("keeps the clock time when the clocks go forward, and when they go back", () => {
    assert.deepEqual(chain("2027-03-13T08:30:00-08:00", DAY, 3), ["2027-03-13 08:30", "2027-03-14 08:30", "2027-03-15 08:30"]);
    assert.deepEqual(chain("2027-11-06T08:30:00-07:00", DAY, 3), ["2027-11-06 08:30", "2027-11-07 08:30", "2027-11-08 08:30"]);
    assert.deepEqual(chain("2027-03-07T17:00:00-08:00", WEEK, 3), ["2027-03-07 17:00", "2027-03-14 17:00", "2027-03-21 17:00"]);
    assert.deepEqual(chain("2027-10-31T17:00:00-07:00", WEEK, 3), ["2027-10-31 17:00", "2027-11-07 17:00", "2027-11-14 17:00"]);
    assert.deepEqual(chain("2027-03-12T23:45:00-08:00", 2 * DAY, 3), ["2027-03-12 23:45", "2027-03-14 23:45", "2027-03-16 23:45"]);
  });

  it("comes back to a clock time that one day did not have, and runs once in an hour that comes twice", () => {
    assert.deepEqual(chain("2027-03-13T02:30:00-08:00", DAY, 4), ["2027-03-13 02:30", "2027-03-14 03:30", "2027-03-15 02:30", "2027-03-16 02:30"]);
    assert.deepEqual(chain("2027-11-06T01:30:00-07:00", DAY, 3), ["2027-11-06 01:30", "2027-11-07 01:30", "2027-11-08 01:30"]);
  });

  it("stays on its own grid for a repeat shorter than a day", () => {
    const first = "2027-01-05T08:41:00-08:00";
    assert.equal(after(first, 60, "2027-01-05T08:44:00-08:00"), "2027-01-05 09:41");
    assert.equal(after(first, 60, "2027-01-05T11:50:00-08:00"), "2027-01-05 12:41");
    assert.equal(after(first, 5, "2027-01-05T08:53:20-08:00"), "2027-01-05 08:56");
    // An hourly one still comes every hour in the night of a change.
    const night = "2027-03-14T01:41:00-08:00";
    assert.equal(nextRepeatAt({ runAt: night, repeatMinutes: 60 }, Date.parse(night)), "2027-03-14T10:41:00.000Z");
  });
});

describe("a repeat, from run to run", () => {
  let root = "";
  /** @type {ReturnType<typeof createFutureAgentScheduler>[]} */
  let open = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "future-agent-repeats-"));
    open = [];
  });
  afterEach(async () => {
    for (const one of open) one.stop();
    await rm(root, { recursive: true, force: true });
  });

  const asker = { name: "Alex", kind: "dm", chat: "Alex", account: "teams:alex" };
  const add = async (fields = {}) =>
    (await scheduleFutureAgent({ root, email: EMAIL, prompt: "Teach the next one", runAt: new Date(Date.now() + HOUR).toISOString(), repeatMinutes: DAY, ...fields })).sessionId;
  const read = (sid) => readFutureAgent(sid, { root });
  async function edit(sid, fields) {
    const path = join(futureAgentsDir(root), `${sid}.json`);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), ...fields }));
  }
  /** A repeat whose planned time is `ms` ago. */
  async function due(ms, fields) {
    const sid = await add(fields);
    const runAt = new Date(Date.now() - ms).toISOString();
    await edit(sid, { runAt, repeatFrom: runAt });
    return sid;
  }
  /** A worker. A good run schedules the next one, as in personal-agent.js. */
  function worker({ takes = 0, die = false } = {}) {
    const runs = [];
    const scheduler = createFutureAgentScheduler({
      root,
      retryMs: 20,
      checkMs: 20,
      log: () => {},
      start: async (record, claim) => {
        const claimed = await claim();
        if (!claimed) return null;
        runs.push(claimed.sessionId);
        if (die) return { done: new Promise(() => {}) };
        const done = sleep(takes).then(async () => {
          if ((await scheduler.finish(claimed.sessionId, "done")) !== "done") return;
          const next = await nextRepeatRun(claimed, { root });
          if (next) scheduler.arm((await scheduler.scheduleNext({ ...next, root })).record);
        });
        return { done };
      },
    });
    open.push(scheduler);
    return { scheduler, runs };
  }
  const rows = () => listFutureAgentRecords({ root });
  async function nextOf(sid) {
    for (let i = 0; i < 300; i += 1) {
      const row = (await rows()).find((one) => one.sessionId !== sid);
      if (row) return row;
      await sleep(10);
    }
    return assert.fail("no next run");
  }

  it("catches up once on a run that was missed, then goes back to its time", async () => {
    // Down for 3 days and 2 hours.
    const sid = await due(3 * 24 * HOUR + 2 * HOUR);
    const { repeatFrom } = await read(sid);
    const { scheduler, runs } = worker({ takes: 30 });
    await scheduler.startChecks();
    const next = await nextOf(sid);
    await sleep(80);
    assert.deepEqual(runs, [sid]);
    assert.equal((await rows()).length, 2);
    assert.equal(pacific(next.runAt).slice(11), pacific(repeatFrom).slice(11));
    assert.ok(Date.parse(next.runAt) > Date.now() && Date.parse(next.runAt) < Date.now() + 25 * HOUR, next.runAt);
    assert.equal(next.repeatFrom, repeatFrom);
  });

  it("moves nothing when a run takes long, and hands on everything else", async () => {
    const fields = { context: "why", modelLock: "haiku:low", person: "Alex", askedBy: asker, history: "hidden", origin: { kind: "teams", chatId: "19:x", to: "19:x", chat: "Alex" } };
    const sid = await add({ runAt: "2027-01-05T08:30:00-08:00", ...fields });
    const before = await read(sid);
    const next = await nextRepeatRun(before, { root, now: Date.parse("2027-01-05T11:00:00-08:00") });
    const saved = await read((await scheduleFutureAgent({ ...next, root })).sessionId);
    const same = ({ sessionId, createdAt, runAt, ...rest }) => rest;
    assert.deepEqual(same(saved), same(before));
    assert.equal(pacific(saved.runAt), "2027-01-06 08:30");
  });

  it("keeps who asked through an edit, a new try to save the next run, and a run that a dead worker left", async () => {
    const who = { ...asker, slug: "alex", place: "on Teams, in a DM", alongside: [{ name: "Jordan", kind: "", chat: "", account: "teams:jordan" }] };
    const sid = await due(HOUR, { askedBy: who });
    await updateFutureAgent(sid, { effort: "low", repeatMinutes: 60, history: "hidden" }, { root });
    assert.deepEqual((await read(sid)).askedBy, who);

    const dead = worker({ die: true });
    await dead.scheduler.startChecks();
    for (let i = 0; i < 300 && !dead.runs.length; i += 1) await sleep(10);
    dead.scheduler.stop();
    assert.deepEqual((await read(sid)).askedBy, who);
    const { scheduler } = worker();
    await scheduler.startChecks();
    assert.deepEqual((await nextOf(sid)).askedBy, who);

    let tries = 0;
    const input = await nextRepeatRun(await read(await due(HOUR, { askedBy: who, prompt: "Another" })), { root });
    await scheduler.scheduleNext({ ...input, root }, async (next) => {
      tries += 1;
      if (tries === 1) throw Object.assign(new Error("busy"), { code: "EDEADLK", retry: true });
      return scheduleFutureAgent(next);
    });
    for (let i = 0; i < 300 && !(await read(input.sessionId)); i += 1) await sleep(10);
    assert.equal(tries, 2);
    assert.deepEqual((await read(input.sessionId)).askedBy, who);
  });

  it("goes on after a restart between two runs", async () => {
    const sid = await due(HOUR);
    const one = worker();
    await one.scheduler.startChecks();
    const second = await nextOf(sid);
    one.scheduler.stop();
    // The second run comes due while no worker is up.
    await edit(second.sessionId, { runAt: new Date(Date.now() - MINUTE).toISOString() });
    const two = worker();
    await two.scheduler.startChecks();
    for (let i = 0; i < 300 && (await rows()).length < 3; i += 1) await sleep(10);
    await sleep(60);
    assert.deepEqual([one.runs, two.runs], [[sid], [second.sessionId]]);
    const third = (await rows()).find((row) => row.status === "pending");
    assert.equal(third.repeatFrom, second.repeatFrom);
    assert.equal(pacific(third.runAt).slice(11), pacific(second.repeatFrom).slice(11));
  });

  it("does not run a time again when only its status was not saved before a restart", async () => {
    const sid = await due(HOUR);
    const next = await nextRepeatRun(await read(sid), { root });
    await scheduleFutureAgent({ ...next, root });
    await edit(sid, { status: "running" });
    const { scheduler, runs } = worker();
    await scheduler.startChecks();
    for (let i = 0; i < 300 && (await read(sid)).status !== "done"; i += 1) await sleep(10);
    assert.deepEqual(runs, []);
    assert.equal((await read(sid)).status, "done");
    assert.equal(await nextRepeatRun(await read(sid), { root }), null, "no second copy");
    assert.equal((await rows()).length, 2);
  });

  it("still tries a run again that a dead worker did not finish", async () => {
    const sid = await due(HOUR);
    const dead = worker({ die: true });
    await dead.scheduler.startChecks();
    for (let i = 0; i < 300 && !dead.runs.length; i += 1) await sleep(10);
    dead.scheduler.stop();
    const { scheduler, runs } = worker();
    await scheduler.startChecks();
    await nextOf(sid);
    assert.deepEqual(runs, [sid]);
  });

  it("keeps two repeats with the same words apart", async () => {
    const morning = await add({ runAt: "2027-01-05T08:00:00-08:00" });
    const evening = await add({ runAt: "2027-01-05T20:00:00-08:00" });
    const now = Date.parse("2027-01-05T08:02:00-08:00");
    assert.equal(pacific((await nextRepeatRun(await read(morning), { root, now })).runAt), "2027-01-06 08:00");
    assert.equal(pacific((await nextRepeatRun(await read(evening), { root, now })).runAt), "2027-01-06 20:00");
  });

  it("counts a changed repeat from the run that has the change, and ends on 0", async () => {
    const sid = await add({ runAt: "2027-01-05T08:30:00-08:00" });
    const now = Date.parse("2027-01-05T08:40:00-08:00");
    await updateFutureAgent(sid, { effort: "low" }, { root });
    assert.equal(pacific((await nextRepeatRun(await read(sid), { root, now })).runAt), "2027-01-06 08:30");
    await edit(sid, { repeatFrom: "2027-01-01T16:10:00.000Z" });
    await updateFutureAgent(sid, { repeatMinutes: 60 }, { root });
    assert.equal(pacific((await nextRepeatRun(await read(sid), { root, now })).runAt), "2027-01-05 09:30");
    await updateFutureAgent(sid, { repeatMinutes: 0 }, { root });
    assert.equal(await nextRepeatRun(await read(sid), { root, now }), null);
    assert.equal((await read(sid)).repeatFrom, "");
  });

  it("does not start again after a cancel", async () => {
    const sid = await add();
    await cancelFutureAgent(sid, { root });
    const { scheduler, runs } = worker();
    await scheduler.startChecks();
    await sleep(80);
    assert.deepEqual(runs, []);
  });

  it("counts a record from before this field from its own planned time, and tells the run how it goes on", async () => {
    const sid = await add({ runAt: "2027-01-05T08:30:00-08:00" });
    await edit(sid, { repeatFrom: undefined });
    const record = await read(sid);
    assert.equal(record.repeatFrom, record.runAt);
    assert.match(formatScheduledSystemBlock(record), /schedules the next one for its planned time, however long this one takes/);
  });
});
