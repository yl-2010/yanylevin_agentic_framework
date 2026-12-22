import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createFutureAgentScheduler } from "./future-agent-scheduler.js";
import {
  cancelFutureAgent,
  futureAgentsDir,
  listFutureAgentRecords,
  markFutureAgentStatus,
  readFutureAgent,
  scheduleFutureAgent,
} from "./future-agents.js";

const EMAIL = "you@example.com";
const HOUR = 60 * 60 * 1000;
const at = (ms) => new Date(Date.now() + ms).toISOString();

/** Everything runs in a temp folder, and `start` only counts. */
let root = "";
/** @type {ReturnType<typeof createFutureAgentScheduler>[]} */
let open = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "future-agent-scheduler-"));
  open = [];
});

afterEach(async () => {
  for (const scheduler of open) scheduler.stop();
  await chmod(futureAgentsDir(root), 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const file = (sid) => join(futureAgentsDir(root), `${sid}.json`);
/** The file is there and every read of it fails, for as long as this lasts. */
const blockRead = (sid) => chmod(file(sid), 0o000);
const allowRead = (sid) => chmod(file(sid), 0o644);
/** Reads work and every write fails, like a full disk. */
const blockWrites = () => chmod(futureAgentsDir(root), 0o555);
const allowWrites = () => chmod(futureAgentsDir(root), 0o755);
const status = async (sid) => (await readFutureAgent(sid, { root }))?.status;

async function edit(sid, fields) {
  const row = JSON.parse(await readFile(file(sid), "utf8"));
  await writeFile(file(sid), JSON.stringify({ ...row, ...fields }));
}

/** A saved record. An overdue one is moved into the past after it is saved. */
async function put(offsetMs, fields = {}) {
  const { sessionId } = await scheduleFutureAgent({
    root,
    email: EMAIL,
    prompt: "say hello",
    runAt: at(HOUR),
  });
  await edit(sessionId, { runAt: at(offsetMs), ...fields });
  return sessionId;
}

/** A scheduler with a fake turn. `end(sid)` finishes one that `hold` keeps going. */
function make(opts = {}) {
  /** @type {string[]} */
  const runs = [];
  /** @type {string[]} */
  const logs = [];
  const ends = new Map();
  const scheduler = createFutureAgentScheduler({
    root,
    retryMs: 20,
    checkMs: 20,
    log: (line) => logs.push(line),
    busy: opts.busy,
    start: async (record, claim) => {
      if (opts.beforeClaim) await opts.beforeClaim(record);
      if (!(await claim())) return null;
      const sid = record.sessionId;
      runs.push(sid);
      const work = opts.hold ? new Promise((resolve) => ends.set(sid, resolve)) : Promise.resolve();
      return { done: work.then(() => scheduler.finish(sid, "done")) };
    },
  });
  open.push(scheduler);
  return { scheduler, runs, logs, end: (sid) => ends.get(sid)() };
}

async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await sleep(10);
  }
  assert.fail(`never happened: ${what}`);
}

const isDone = (sid) => async () => (await status(sid).catch(() => "")) === "done";

describe("readFutureAgent", () => {
  it("returns null only when the file is gone", async () => {
    const sid = await put(HOUR);
    await blockRead(sid);
    await assert.rejects(readFutureAgent(sid, { root }), { code: "EACCES", status: 503 });
    await assert.rejects(cancelFutureAgent(sid, { root }), { status: 503 });
    await allowRead(sid);
    assert.equal(await status(sid), "pending");
    await rm(file(sid));
    assert.equal(await readFutureAgent(sid, { root }), null);
    await assert.rejects(cancelFutureAgent(sid, { root }), { status: 404 });
  });

  it("throws on a file that is empty, half written, or not a record", async () => {
    const sid = await put(HOUR);
    for (const text of ["", '{"sessionId":"', "{}"]) {
      await writeFile(file(sid), text);
      await assert.rejects(readFutureAgent(sid, { root }), /not a whole record/);
    }
  });

  it("leaves one bad file out of the list and names it", async () => {
    const good = await put(HOUR);
    const bad = await put(HOUR);
    await writeFile(file(bad), "{");
    /** @type {string[]} */
    const named = [];
    const rows = await listFutureAgentRecords({ root, onUnreadable: (sid) => named.push(sid) });
    assert.deepEqual(rows.map((row) => row.sessionId), [good]);
    assert.deepEqual(named, [bad]);
  });
});

describe("record writes", () => {
  it("keeps the old record whole when a write fails", async () => {
    const sid = await put(HOUR);
    await blockWrites();
    await assert.rejects(markFutureAgentStatus(sid, "running", { root }));
    assert.equal(await status(sid), "pending");
  });

  it("never turns a canceled agent back on", async () => {
    const sid = await put(-1000);
    await Promise.all([
      cancelFutureAgent(sid, { root }),
      markFutureAgentStatus(sid, "running", { root }),
    ]);
    assert.equal(await status(sid), "canceled");
  });
});

describe("future agent scheduler", () => {
  it("runs at its time and saves done", async () => {
    const sid = await put(60);
    const { scheduler, runs, logs } = make();
    scheduler.arm(await readFutureAgent(sid, { root }));
    await until(isDone(sid), "done");
    assert.deepEqual(runs, [sid]);
    assert.deepEqual(logs, []);
  });

  it("does not run a deleted or canceled agent, and says nothing", async () => {
    const gone = await put(-1000);
    const off = await put(-1000);
    await rm(file(gone));
    await cancelFutureAgent(off, { root });
    const { scheduler, runs, logs } = make();
    await scheduler.run(gone);
    await scheduler.run(off);
    await scheduler.check();
    await sleep(60);
    assert.deepEqual(runs, []);
    assert.deepEqual(logs, []);
  });

  it("tries a failed read again until it works, and logs it once", async () => {
    const sid = await put(-1000);
    await blockRead(sid);
    const { scheduler, runs, logs } = make();
    await scheduler.run(sid);
    await sleep(120);
    assert.deepEqual(runs, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], new RegExp(`${sid}.*EACCES`));
    await allowRead(sid);
    await until(isDone(sid), "done");
    await sleep(60);
    assert.deepEqual(runs, [sid]);
  });

  it("tries again when the file is half written, or the chat cannot be read", async () => {
    const sid = await put(-1000);
    const whole = await readFile(file(sid), "utf8");
    await writeFile(file(sid), whole.slice(0, 40));
    let chatReads = 0;
    const { scheduler, runs } = make({
      beforeClaim: async () => {
        chatReads += 1;
        if (chatReads < 3) throw Object.assign(new Error("read"), { code: "ETIMEDOUT", syscall: "read" });
      },
    });
    await scheduler.run(sid);
    await sleep(60);
    assert.equal(chatReads, 0);
    await writeFile(file(sid), whole);
    await until(isDone(sid), "done");
    assert.equal(chatReads, 3);
    assert.deepEqual(runs, [sid]);
  });

  it("marks an agent failed when it can never start", async () => {
    const sid = await put(-1000);
    const { scheduler, runs } = make({
      beforeClaim: async () => {
        throw new Error("the chat file is missing");
      },
    });
    await scheduler.run(sid);
    assert.equal(await status(sid), "failed");
    assert.deepEqual(runs, []);
  });

  it("does not run one that was canceled while its reads were failing", async () => {
    const sid = await put(-1000);
    await blockRead(sid);
    const { scheduler, runs } = make();
    await scheduler.run(sid);
    await assert.rejects(scheduler.cancel(sid), { status: 503 });
    await allowRead(sid);
    await scheduler.cancel(sid);
    await sleep(80);
    assert.deepEqual(runs, []);
    assert.equal(await status(sid), "canceled");
  });

  it("does not run one that is canceled between the read and the start", async () => {
    const sid = await put(-1000);
    const { scheduler, runs } = make({ beforeClaim: () => cancelFutureAgent(sid, { root }) });
    await scheduler.run(sid);
    assert.deepEqual(runs, []);
    assert.equal(await status(sid), "canceled");
  });

  it("finds an overdue agent that has no timer", async () => {
    const { scheduler, runs } = make();
    await scheduler.startChecks();
    const sid = await put(-5 * 60 * 1000);
    await until(isDone(sid), "done");
    await sleep(80);
    assert.deepEqual(runs, [sid]);
  });

  it("moves the timer when the record gets a new time", async () => {
    const sooner = await put(HOUR);
    const later = await put(500);
    const { scheduler, runs } = make();
    await scheduler.check();
    await edit(later, { runAt: at(HOUR) });
    await sleep(600);
    assert.deepEqual(runs, []);
    assert.equal(await status(later), "pending");
    await edit(sooner, { runAt: at(-1000) });
    await scheduler.check();
    await until(isDone(sooner), "done");
    assert.deepEqual(runs, [sooner]);
  });

  it("runs once when the timer, a retry, and checks all want it", async () => {
    const sid = await put(-1000);
    const { scheduler, runs, end } = make({ hold: true });
    scheduler.arm(await readFutureAgent(sid, { root }));
    await Promise.all([scheduler.startChecks(), scheduler.check(), sleep(5)]);
    void scheduler.run(sid);
    void scheduler.run(sid);
    await until(() => runs.length, "a start");
    // A long run. The checks keep going past it.
    await sleep(100);
    void scheduler.run(sid);
    assert.equal(await status(sid), "running");
    end(sid);
    await until(isDone(sid), "done");
    await sleep(60);
    assert.deepEqual(runs, [sid]);
  });

  it("does not start a run again when a stopped turn leaves it at running", async () => {
    const sid = await put(-1000);
    const { scheduler, runs } = make();
    await scheduler.run(sid);
    await edit(sid, { status: "running" });
    await scheduler.startChecks();
    await scheduler.run(sid);
    await edit(sid, { status: "pending" });
    await sleep(80);
    assert.deepEqual(runs, [sid]);
  });

  it("starts what a dead worker left running, at startup only", async () => {
    const left = await put(-1000, { status: "running" });
    const { scheduler, runs } = make();
    await scheduler.startChecks();
    await until(isDone(left), "done");
    const later = await put(-1000, { status: "running" });
    await sleep(100);
    assert.deepEqual(runs, [left]);
    assert.equal(await status(later), "running");
  });

  it("still does when that file could not be read at startup", async () => {
    const left = await put(-1000, { status: "running" });
    await blockRead(left);
    const { scheduler, runs } = make();
    await scheduler.startChecks();
    await sleep(60);
    assert.deepEqual(runs, []);
    await allowRead(left);
    await until(isDone(left), "done");
    assert.deepEqual(runs, [left]);
  });

  it("still does when the whole folder could not be read at startup", async () => {
    const left = await put(-1000, { status: "running" });
    await chmod(futureAgentsDir(root), 0o000);
    const { scheduler, runs, logs } = make();
    await scheduler.startChecks();
    await sleep(80);
    assert.equal(logs.length, 1);
    await allowWrites();
    await until(isDone(left), "done");
    assert.deepEqual(runs, [left]);
  });

  it("waits for a turn already going in that chat, and minds a cancel meanwhile", async () => {
    const sid = await put(-1000);
    const off = await put(-1000);
    let release = () => {};
    /** @type {Promise<void>|null} */
    let turn = new Promise((resolve) => {
      release = resolve;
    });
    const { scheduler, runs } = make({ busy: () => turn });
    const both = Promise.all([scheduler.run(sid), scheduler.run(off)]);
    await sleep(40);
    assert.deepEqual(runs, []);
    await scheduler.cancel(off);
    turn = null;
    release();
    await both;
    assert.deepEqual(runs, [sid]);
  });

  it("does not start while it cannot save running, then runs once", async () => {
    const sid = await put(-1000);
    await blockWrites();
    const { scheduler, runs } = make();
    await scheduler.startChecks();
    await sleep(100);
    assert.deepEqual(runs, []);
    assert.equal(await status(sid), "pending");
    await allowWrites();
    await until(isDone(sid), "done");
    assert.deepEqual(runs, [sid]);
  });

  it("saves done later when that write fails, and does not run again", async () => {
    const sid = await put(-1000);
    const { scheduler, runs, end } = make({ hold: true });
    await scheduler.startChecks();
    await until(() => runs.length, "a start");
    await blockWrites();
    end(sid);
    await sleep(100);
    assert.equal(await status(sid), "running");
    await allowWrites();
    await until(isDone(sid), "done");
    await sleep(60);
    assert.deepEqual(runs, [sid]);
  });

  it("reports a cancel that came during the run, even when the file cannot be read", async () => {
    const sid = await put(-1000);
    const { scheduler, runs } = make({ hold: true });
    void scheduler.run(sid);
    await until(() => runs.length, "a start");
    await scheduler.cancel(sid);
    await blockRead(sid);
    assert.equal(await scheduler.finish(sid, "done"), "canceled");
    await allowRead(sid);
    assert.equal(await status(sid), "canceled");
  });

  it("saves the next run of a repeat when the first write fails", async () => {
    await put(HOUR);
    await blockWrites();
    const { scheduler, logs } = make();
    const next = { root, email: EMAIL, prompt: "again", runAt: at(HOUR), sessionId: "00000000-0000-4000-8000-000000000001" };
    assert.equal(await scheduler.scheduleNext(next), null);
    await sleep(60);
    assert.equal(logs.length, 1);
    await allowWrites();
    await until(async () => (await readFutureAgent(next.sessionId, { root }))?.status === "pending", "the next run");
    assert.equal((await listFutureAgentRecords({ root })).length, 2);
    await assert.rejects(scheduler.scheduleNext({ ...next, prompt: "" }), { status: 400 });
  });
});
