import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  considerCalendarMessage,
  CUT_OFF_MAX,
  enqueueCalendarThread,
  LIMIT_GIVE_UP_MS,
  resetCalendarOnDemandForTests,
  resumeCalendarJobs,
} from "./calendar-on-demand.js";
import { openCalendarQueue } from "./calendar-queue.js";
import { dispatchAgentTool } from "./t3-agent-tools.js";
import { personFromEmail } from "./usage-log.js";
import { createMemoryT3Client, setT3ClientForTests, t3OneShotPrompt, t3OneShotResume } from "./t3-runtime.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MIN = 60_000;
const LIMIT = { result: { status: "error", error: "5-hour limit" }, capacityFailed: true };
const YES = { calendarAnswer: { noul: 0.9 } };

let dir = "";
let path = "";
beforeEach(() => {
  resetCalendarOnDemandForTests();
  dir = mkdtempSync(join(tmpdir(), "cal-queue-"));
  path = join(dir, "private", "queue.sqlite");
});
afterEach(() => {
  resetCalendarOnDemandForTests();
  setT3ClientForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

const text = (n, more = {}) => ({ guid: `G${n}`, chatId: `c${n}`, text: `dinner Friday at ${n}`, ...more });

/** This process under another name. The one before it is gone. */
function restartAs(owner, deps = {}) {
  resetCalendarOnDemandForTests();
  resumeCalendarJobs(["imessage"], { queuePath: path, queueOwner: owner, isAlive: () => false, ...deps });
}

/** A job as a dead process left it. */
function leave(job) {
  const at = new Date(Date.now() - 5 * MIN);
  const full = {
    id: "J1", key: "imessage:c7", source: "imessage", state: "queued", arrivedAt: at,
    limitTries: 0, nextAt: 0, giveUpAt: 0, t3Thread: "", cutOffs: 0,
    messages: [{ key: "imessage|guid:G7", message: text(7), calendarOnly: false }],
    ...job,
  };
  assert.equal(openCalendarQueue({ path, owner: "dead" }).save(full), true);
  return full;
}

function rows() {
  const saved = openCalendarQueue({ path, owner: "reader", isAlive: () => false });
  return saved.claim(["imessage", "school-mail", "apple-mail"]);
}

/** The real job, with the calendar, the model, and T3 stubbed. */
function realJob(prompts, more = {}) {
  return {
    skillText: "",
    prefetch: async () => ({ thread: [], events: [], tombstones: [], todos: [], projects: [] }),
    prompt: async (opts) => {
      prompts.push(opts.prompt);
      return { result: { status: "finished" }, capacityFailed: false };
    },
    ...more,
  };
}

describe("the calendar queue after a restart", () => {
  it("runs a message that was still in its 45-second wait, once", async () => {
    restartAs("a");
    enqueueCalendarThread({ source: "imessage", message: text(1), calendarOnly: true }, { debounceMs: 60_000 });
    const ran = [];
    restartAs("b", { runJob: async (job) => void ran.push(job) });
    await wait(20);
    assert.equal(ran.length, 1);
    assert.equal(ran[0].messages[0].message.text, "dinner Friday at 1");
    assert.equal(ran[0].calendarOnly, true);
    restartAs("c", { runJob: async (job) => void ran.push(job) });
    await wait(20);
    assert.equal(ran.length, 1, "a finished message does not come back");
  });

  it("keeps two messages of one thread in one run", async () => {
    restartAs("a");
    enqueueCalendarThread({ source: "imessage", message: text(1) }, { debounceMs: 60_000 });
    enqueueCalendarThread({ source: "imessage", message: text(2, { chatId: "c1" }) }, { debounceMs: 60_000 });
    const ran = [];
    restartAs("b", { runJob: async (job) => void ran.push(job) });
    await wait(20);
    assert.deepEqual(ran.map((job) => job.messages.length), [2]);
  });

  it("starts over a run that was cut off before T3 had it", async () => {
    leave({ state: "running" });
    const prompts = [];
    restartAs("b", realJob(prompts));
    await wait(30);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /This run is late/);
    assert.doesNotMatch(prompts[0], /was cut off/);
  });

  it("takes the answer of a run T3 finished, and does not run it again", async () => {
    leave({ state: "running", t3Thread: "T1" });
    const prompts = [];
    const asked = [];
    restartAs("b", realJob(prompts, {
      resumeRun: async (id) => {
        asked.push(id);
        return { status: "finished", t3Status: "completed", result: "added" };
      },
    }));
    await wait(30);
    assert.deepEqual(asked, ["T1"]);
    assert.equal(prompts.length, 0);
    assert.deepEqual(rows(), []);
  });

  it("waits for a run T3 still has going before it starts another", async () => {
    leave({ state: "running", t3Thread: "T1" });
    const prompts = [];
    let end;
    restartAs("b", realJob(prompts, { resumeRun: () => new Promise((resolve) => (end = resolve)) }));
    await wait(30);
    assert.equal(prompts.length, 0);
    end({ status: "error", t3Status: "cancelled", result: "" });
    await wait(30);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /earlier run on this message was cut off/);
    assert.match(prompts[0], /may already have written the event or the todo\. .*If it is there, stop/);
  });

  it("puts a run that hit the limit while nobody watched back in line", async () => {
    leave({ state: "running", t3Thread: "T1" });
    const prompts = [];
    restartAs("b", realJob(prompts, {
      resumeRun: async () => ({ status: "error", t3Status: "capacity", error: "5-hour limit" }),
    }));
    await wait(30);
    assert.equal(prompts.length, 0);
    const [job] = rows();
    assert.equal(job.state, "waiting");
    assert.equal(job.limitTries, 1);
    assert.equal(job.t3Thread, "");
  });

  it("drops a run that keeps getting cut off", async () => {
    leave({ state: "running", t3Thread: "T1", cutOffs: CUT_OFF_MAX });
    const prompts = [];
    restartAs("b", realJob(prompts, { resumeRun: async () => ({ status: "error", t3Status: "cancelled" }) }));
    await wait(30);
    assert.equal(prompts.length, 0);
    assert.deepEqual(rows(), []);
  });

  it("keeps a run when T3 is not up yet", async () => {
    leave({ state: "running", t3Thread: "T1" });
    restartAs("b", realJob([], {
      resumeRun: async () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      },
    }));
    await wait(30);
    const [job] = rows();
    assert.equal(job.state, "waiting");
    assert.equal(job.t3Thread, "T1");
  });
});

describe("a message waiting on a usage limit", () => {
  it("keeps its next try and its give-up time through restarts", async () => {
    const nextAt = Date.now() + 25 * MIN;
    const giveUpAt = Date.now() + 200 * MIN;
    leave({ state: "waiting", limitTries: 2, nextAt, giveUpAt });
    const ran = [];
    for (const owner of ["b", "c", "d"]) restartAs(owner, { runJob: async (job) => void ran.push(job) });
    await wait(20);
    assert.equal(ran.length, 0, "a restart does not use up a try");
    const [job] = rows();
    assert.deepEqual([job.limitTries, job.nextAt, job.giveUpAt], [2, nextAt, giveUpAt]);
  });

  it("runs when its wait is over", async () => {
    leave({ state: "waiting", limitTries: 1, nextAt: Date.now() + 40, giveUpAt: Date.now() + MIN });
    const ran = [];
    restartAs("b", { runJob: async (job) => void ran.push(job) });
    assert.equal(ran.length, 0);
    await wait(90);
    assert.equal(ran.length, 1);
  });

  it("gets one last try after the give-up time, not six more hours", async () => {
    leave({ state: "waiting", limitTries: 1, nextAt: Date.now() - 60 * MIN, giveUpAt: Date.now() - MIN });
    let ran = 0;
    restartAs("b", { runJob: async () => (ran++, LIMIT) });
    await wait(30);
    assert.equal(ran, 1);
    assert.deepEqual(rows(), []);
  });

  it("does not schedule a try past the give-up time", async () => {
    const giveUpAt = Date.now() + 12 * MIN;
    leave({ state: "waiting", limitTries: 4, nextAt: Date.now() - 1, giveUpAt });
    restartAs("b", { runJob: async () => LIMIT });
    await wait(30);
    const [job] = rows();
    assert.deepEqual([job.nextAt, job.giveUpAt, job.limitTries], [giveUpAt, giveUpAt, 5]);
  });

  it("sets the give-up time once, six hours after the first limit", async () => {
    leave({ state: "running" });
    const before = Date.now();
    restartAs("b", { runJob: async () => LIMIT });
    await wait(30);
    const [job] = rows();
    assert.equal(LIMIT_GIVE_UP_MS, 6 * 60 * MIN);
    assert.ok(job.giveUpAt >= before + LIMIT_GIVE_UP_MS && job.giveUpAt <= Date.now() + LIMIT_GIVE_UP_MS);
    assert.ok(job.nextAt <= Date.now() + 10 * MIN);
  });
});

describe("what stays in the calendar queue", () => {
  it("removes the text after a run, and logs a message it gives up on", async () => {
    const logged = [];
    const error = console.error;
    console.error = (...args) => logged.push(args.join(" "));
    try {
      restartAs("a");
      enqueueCalendarThread({ source: "imessage", message: text(1, { text: "SECRETGOOD" }) }, { debounceMs: 1, runJob: async () => {} });
      enqueueCalendarThread(
        { source: "imessage", message: text(2, { text: "SECRETBAD" }) },
        { debounceMs: 1, runJob: async () => ({ result: { status: "error", error: "stream closed" } }) }
      );
      assert.match(readFileSync(path, "latin1"), /SECRETGOOD/);
      await wait(60);
    } finally {
      console.error = error;
    }
    assert.deepEqual(rows(), []);
    assert.doesNotMatch(readFileSync(path, "latin1"), /SECRET/);
    assert.ok(logged.some((line) => /dropped imessage:c2 guid:G2: stream closed/.test(line)));
  });

  it("does not queue a message again that is waiting or over", async () => {
    restartAs("a", {});
    let ran = 0;
    let end;
    const mail = { messageId: "<m1>", from: "a@b.edu", subject: "Visit", body: "Friday at 3", receivedNoise: "x" };
    const deps = { ...YES, debounceMs: 1, runJob: () => (ran++, new Promise((resolve) => (end = resolve))) };
    assert.equal((await considerCalendarMessage("apple-mail", mail, deps)).queued, true);
    for (let i = 0; i < 50; i++) {
      assert.equal((await considerCalendarMessage("apple-mail", mail, deps)).skipped, "already-queued");
      if (i === 25) {
        await wait(20);
        end();
        await wait(5);
      }
    }
    await wait(20);
    assert.equal(ran, 1);
  });

  it("does not ask about a school email again after a restart", async () => {
    const mail = { id: "S1", from: "x@school.example", subject: "Meeting", body: "Friday at 3" };
    restartAs("a");
    await considerCalendarMessage("school-mail", mail, { ...YES, debounceMs: 1, runJob: async () => {} });
    await wait(30);
    restartAs("b");
    const again = await considerCalendarMessage("school-mail", mail, {
      systemOne: async () => assert.fail("asked again"),
    });
    assert.equal(again.skipped, "already-queued");
  });

  it("is readable by this user only and saves no other fields", () => {
    restartAs("a");
    enqueueCalendarThread({ source: "imessage", message: text(1, { attachments: ["UNNEEDED"] }) }, { debounceMs: 60_000 });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "private")).mode & 0o777, 0o700);
    assert.doesNotMatch(readFileSync(path, "latin1"), /UNNEEDED/);
  });

  it("writes nothing before a scheduler has started", async () => {
    let ran = 0;
    enqueueCalendarThread({ source: "imessage", message: text(1) }, { debounceMs: 1, runJob: async () => void ran++ });
    await wait(20);
    assert.equal(ran, 1);
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe("a damaged calendar queue file", () => {
  /** @param {() => void} damage */
  async function survives(damage) {
    const errors = [];
    const error = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    const ran = [];
    try {
      restartAs("a");
      enqueueCalendarThread({ source: "imessage", message: text(1) }, { debounceMs: 60_000 });
      damage();
      restartAs("b", { runJob: async (job) => void ran.push(job) });
      enqueueCalendarThread({ source: "imessage", message: text(2) }, { debounceMs: 1, runJob: async (job) => void ran.push(job) });
      await wait(30);
    } finally {
      console.error = error;
    }
    assert.deepEqual(ran.map((job) => job.key), ["imessage:c2"]);
    assert.ok(errors.some((line) => /was damaged/.test(line)));
    assert.equal(readdirSync(join(dir, "private")).filter((name) => /damaged-\d+$/.test(name)).length, 1);
  }

  it("is set aside when it is not a database", () => survives(() => writeFileSync(path, "{\"half\": ")));
  it("is set aside when it was cut short", () => survives(() => truncateSync(path, 5000)));

  it("saves the jobs in memory again to the new file", async () => {
    restartAs("a");
    enqueueCalendarThread({ source: "imessage", message: text(1) }, { debounceMs: 60_000 });
    writeFileSync(path, "garbage".repeat(500));
    enqueueCalendarThread({ source: "imessage", message: text(2) }, { debounceMs: 60_000 });
    assert.deepEqual(rows().map((job) => job.key).sort(), ["imessage:c1", "imessage:c2"]);
  });

  it("still runs messages when the file cannot be opened", async () => {
    writeFileSync(join(dir, "file"), "");
    let ran = 0;
    resumeCalendarJobs(["imessage"], { queuePath: join(dir, "file", "queue.sqlite"), queueOwner: "a" });
    enqueueCalendarThread({ source: "imessage", message: text(1) }, { debounceMs: 1, runJob: async () => void ran++ });
    await wait(20);
    assert.equal(ran, 1);
  });
});

describe("two processes on one calendar queue", () => {
  it("leaves a job with a process that is alive, and with one that polls its source", () => {
    leave({});
    assert.deepEqual(openCalendarQueue({ path, owner: "b", isAlive: () => true }).claim(["imessage"]), []);
    assert.deepEqual(openCalendarQueue({ path, owner: "b", isAlive: () => false }).claim(["teams"]), []);
    assert.equal(openCalendarQueue({ path, owner: "b", isAlive: () => false }).claim(["imessage"]).length, 1);
  });

  it("does not let the old owner save or finish a job another one took", () => {
    const job = leave({});
    const next = openCalendarQueue({ path, owner: "b", isAlive: () => false });
    assert.equal(next.claim(["imessage"]).length, 1);
    assert.equal(openCalendarQueue({ path, owner: "dead" }).save(job), false);
    assert.equal(next.save({ ...job, state: "running" }), true);
  });

  /** A real process on the same file. It prints what it did, one JSON line each. */
  function start(code) {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", `
        import { openCalendarQueue } from ${JSON.stringify(new URL("./calendar-queue.js", import.meta.url).href)};
        const queue = openCalendarQueue({ path: ${JSON.stringify(path)} });
        const job = (id) => ({ id, key: "imessage:" + id, source: "imessage", state: "queued", arrivedAt: new Date(), messages: [] });
        const item = (key) => ({ key, message: { text: key }, calendarOnly: false });
        const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
        ${code}`],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    return {
      child,
      line: async () => {
        for (let i = 0; i < 500 && !out.includes("\n"); i++) await wait(10);
        return JSON.parse(out.split("\n")[0]);
      },
      exit: new Promise((resolve) => child.once("exit", resolve)),
    };
  }

  it("takes a job only after the real process that had it was killed", async () => {
    const old = start(`queue.add(job("k1"), item("k1")); say(true); setInterval(() => {}, 1000);`);
    await old.line();
    const mine = openCalendarQueue({ path });
    assert.deepEqual(mine.claim(["imessage"]), []);
    old.child.kill("SIGKILL");
    await old.exit;
    assert.deepEqual(mine.claim(["imessage"]).map((job) => job.id), ["k1"]);
  });

  it("gives each message and each left job to one process, and loses none", async () => {
    const dead = openCalendarQueue({ path, owner: "0@gone" });
    for (let i = 0; i < 20; i++) {
      dead.add(
        { id: `d${i}`, key: `imessage:d${i}`, source: "imessage", state: "queued", arrivedAt: new Date(), messages: [] },
        { key: `d${i}`, message: {}, calendarOnly: false }
      );
    }
    const code = `
      const claimed = queue.claim(["imessage"]).map((row) => row.id);
      const added = [];
      for (let i = 0; i < 40; i++) if (queue.add(job(process.pid + "-" + i), item("same" + i))) added.push(i);
      say({ claimed, added });
      setInterval(() => {}, 1000);`;
    const both = [start(code), start(code)];
    const [a, b] = await Promise.all(both.map((one) => one.line()));
    for (const one of both) one.child.kill("SIGKILL");
    await Promise.all(both.map((one) => one.exit));
    assert.equal(a.claimed.length + b.claimed.length, 20);
    assert.equal(new Set([...a.claimed, ...b.claimed]).size, 20);
    assert.equal(new Set([...a.added, ...b.added]).size, 40);
    assert.equal(a.added.length + b.added.length, 40);
    assert.equal(openCalendarQueue({ path }).claim(["imessage"]).length, 60);
  });
});

describe("a one-shot T3 run that outlives its caller", () => {
  const MODEL = { id: "claude-sonnet-5-6" };

  it("names its thread before the prompt is sent", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    const sentBefore = [];
    const result = await t3OneShotPrompt("add it", {
      model: MODEL,
      cwd: "/tmp",
      person: "",
      onThread: (id) => sentBefore.push([id, fake.calls.some((call) => call.name === "t3_thread_send")]),
    });
    assert.equal(result.status, "finished");
    assert.deepEqual(sentBefore, [["thread-1", false]]);
    assert.equal(fake.calls.find((call) => call.name === "t3_thread_launch").args.message, undefined);
    assert.equal(fake.threads.get("thread-1").lastMessage, "add it");
  });

  it("gives a job the Mac app and Chrome tools until it ends, whoever it is for", async () => {
    const lastMessage = async (person) => {
      const fake = createMemoryT3Client({ cwd: "/tmp" });
      setT3ClientForTests(fake);
      await t3OneShotPrompt("add it", { model: MODEL, cwd: "/tmp", person, onThread: () => {} });
      return fake.threads.get("thread-1").lastMessage;
    };
    for (const person of [personFromEmail(""), "Someone else"]) {
      const text = await lastMessage(person);
      assert.match(text, /^add it\n\nCustom tool ticket \S+\.\n.*cua_snapshot.*browser_navigate.*\n.*you may use one: Ardia/);
      const [, ticket] = text.match(/ticket ([0-9a-f-]+)/);
      for (const tool of ["cua_snapshot", "browser_navigate"]) {
        assert.match((await dispatchAgentTool(tool, { ticket })).error, /wrong ticket/);
      }
    }
  });

  it("is waited for, and is null when it is gone or never got a prompt", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    await fake.call("t3_thread_launch", {});
    assert.equal(await t3OneShotResume("thread-1"), null);
    assert.equal(await t3OneShotResume("nope"), null);
    const items = [{ itemId: "u", type: "user_message", status: "completed", text: "add it" }];
    Object.assign(fake.threads.get("thread-1"), { items, running: true, result: "added" });
    // The real wait holds the request open. This stub answers at once.
    const call = fake.call.bind(fake);
    fake.call = async (name, args) => {
      if (name === "t3_thread_wait") await wait(2);
      return call(name, args);
    };
    let result;
    const done = t3OneShotResume("thread-1").then((r) => (result = r));
    await wait(20);
    assert.equal(result, undefined);
    fake.threads.get("thread-1").running = false;
    await done;
    assert.equal(result.status, "finished");
    assert.equal(fake.calls.some((call) => call.name === "t3_thread_send"), false);
  });
});
