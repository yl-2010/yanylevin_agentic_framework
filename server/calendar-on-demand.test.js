import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyMailRow } from "./apple-mail-file.js";
import { promptWithAuthRetry } from "./cursor-sdk-auth.js";
import { createMemoryT3Client, setT3ClientForTests } from "./t3-runtime.js";
import {
  buildOnDemandPrompt,
  pacificWeekdayLines,
  calendarSignalYes,
  considerCalendarMessage,
  enqueueCalendarThread,
  ingestCalendarRows,
  loadActionTodoIndex,
  loadHandleNameMap,
  projectTodoTargets,
  pollSchoolMailCalendar,
  resetCalendarOnDemandForTests,
  rowEligible,
  isAgentInstruction,
  isStudentSurveySchoolMail,
  schoolMailFromAddress,
  CALENDAR_ON_DEMAND_MODEL_SPEC,
  CALENDAR_SIGNAL_QUESTION,
  CALENDAR_SIGNAL_THRESHOLD,
  LIMIT_RETRY_MS,
} from "./calendar-on-demand.js";

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("calendar signal", () => {
  it("uses a recall-biased threshold", () => {
    assert.equal(CALENDAR_SIGNAL_THRESHOLD, 0.35);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.instructions), /specific task the message assigns to him/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.true), /Count maybes/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.true), /direct question asked of him/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.true), /A suggestion, an FYI, or a maybe is not a task/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.false), /homework or Canvas/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.false), /question not asked of him/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.false), /@agent or @agentg/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.true), /@agent or @agentg is not a task/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.true), /student emailed to his school inbox is not a task/);
    assert.match(String(CALENDAR_SIGNAL_QUESTION.criteria.false), /survey, poll, or form a student sent to his school email/);
    assert.equal(calendarSignalYes({ noul: 0.35 }), true);
    assert.equal(calendarSignalYes({ noul: 0.34 }), false);
    assert.equal(calendarSignalYes({ probability: 0.9 }), true);
    assert.equal(CALENDAR_ON_DEMAND_MODEL_SPEC.id, "claude-sonnet-5-6");
    assert.equal(CALENDAR_ON_DEMAND_MODEL_SPEC.params.find((p) => p.id === "effort")?.value, "medium");
  });

  it("skips tapbacks, empty text, and the agent footer", () => {
    assert.equal(rowEligible("imessage", { tapback: true, text: "liked" }), false);
    assert.equal(rowEligible("imessage", { text: "" }), false);
    assert.equal(
      rowEligible("imessage", { text: "ok\nSent by Yan's Personal Agent" }),
      false
    );
    assert.equal(rowEligible("imessage", { text: "Saturday at 4", fromMe: true }), true);
    assert.equal(rowEligible("teams", { messageType: "message", text: "meet at 3" }), true);
    assert.equal(rowEligible("apple-mail", { subject: "Dinner", body: "" }), true);
    assert.equal(isAgentInstruction("@agent make a get well site"), true);
    assert.equal(isAgentInstruction("From Alex on Teams:\n\n@agentg make a chem site"), true);
    assert.equal(isAgentInstruction("@agent+ make a get well site"), true);
    assert.equal(isAgentInstruction("@agent! make a get well site"), true);
    assert.equal(isAgentInstruction("@agent$ make a get well site"), true);
    assert.equal(isAgentInstruction("@agentp make a get well site"), false);
    assert.equal(isAgentInstruction("send the form tonight"), false);
    assert.equal(rowEligible("teams", { text: "@agent make a get well site" }), false);
    assert.equal(
      rowEligible("imessage", { text: "@agentg make a chem site", fromMe: true }),
      false
    );
    assert.equal(rowEligible("teams", { text: "@agent+ make a get well site" }), false);
    assert.equal(
      rowEligible("imessage", { text: "@agent! make a chem site", fromMe: true }),
      false
    );
    assert.equal(
      rowEligible("imessage", { text: "@agent$ make a chem site", fromMe: true }),
      false
    );
    assert.equal(rowEligible("teams", { text: "send the form tonight" }), true);
  });

  it("skips classmate survey spam on school Outlook", () => {
    const spam = {
      from: "Sam Lee <slee28@school.example>",
      fromAddress: "slee28@school.example",
      subject: "Stats survey",
      body: "Hi Yan, for my stats project please fill out this Google Form: https://forms.gle/abc123",
    };
    assert.equal(isStudentSurveySchoolMail(spam), true);
    assert.equal(rowEligible("school-mail", spam), false);
    const studentNews = {
      from: "the student newsletter <news@school.example>",
      fromAddress: "news@school.example",
      subject: "the student newsletter poll: LPC snacks",
      body: "Fill out the poll by Friday.",
    };
    assert.equal(isStudentSurveySchoolMail(studentNews), true);
    const debate = {
      from: "Coach <coach@school.example>",
      subject: "Practice This Week",
      body: "Record a speech and share it with the captains",
    };
    assert.equal(isStudentSurveySchoolMail(debate), false);
    assert.equal(rowEligible("school-mail", debate), true);
    const teacher = {
      from: "Dr. Rivera <drivera@school.example>",
      fromAddress: "drivera@school.example",
      subject: "Advisory form",
      body: "Please fill out the school-assigned permission form by Friday.",
    };
    assert.equal(isStudentSurveySchoolMail(teacher), false);
    assert.equal(schoolMailFromAddress({ from: "A <a@b.com>" }), "a@b.com");
  });

  it("does not call Jev for student survey school mail", async () => {
    resetCalendarOnDemandForTests();
    let calls = 0;
    const deps = {
      systemOne: async () => {
        calls += 1;
        return { answers: { calendar: { noul: 0.99 } } };
      },
    };
    const out = await considerCalendarMessage(
      "school-mail",
      {
        fromAddress: "lcheng@school.example",
        subject: "sleep hours survey",
        body: "Can you take my stats survey?",
      },
      deps
    );
    assert.equal(out.skipped, "student-survey");
    assert.equal(calls, 0);
    resetCalendarOnDemandForTests();
  });
});

describe("calendar on-demand queue", () => {
  it("coalesces one thread and runs a second thread after", async () => {
    resetCalendarOnDemandForTests();
    let active = 0;
    let max = 0;
    /** @type {object[]} */
    const ran = [];
    const runJob = async (job) => {
      active += 1;
      max = Math.max(max, active);
      await wait(30);
      active -= 1;
      ran.push(job);
    };
    const deps = { debounceMs: 25, runJob };
    enqueueCalendarThread(
      { source: "imessage", message: { chatId: "c1", text: "sat?", id: 1 } },
      deps
    );
    enqueueCalendarThread(
      { source: "imessage", message: { chatId: "c1", text: "4pm at my house", id: 2 } },
      deps
    );
    enqueueCalendarThread(
      { source: "imessage", message: { chatId: "c2", text: "Sunday noon", id: 3 } },
      deps
    );
    await wait(120);
    assert.equal(ran.length, 2);
    assert.equal(max, 1);
    const first = ran.find((job) => job.key.endsWith("c1"));
    assert.equal(first.messages.length, 2);
    resetCalendarOnDemandForTests();
  });

  it("queues only when Jev says the message might be a plan", async () => {
    resetCalendarOnDemandForTests();
    /** @type {object[]} */
    const ran = [];
    const deps = {
      debounceMs: 20,
      runJob: async (job) => ran.push(job),
      systemOne: async (req) => ({
        answers: {
          calendar: { noul: String(req.state.text).includes("Saturday") ? 0.8 : 0.1 },
        },
      }),
    };
    const yes = await considerCalendarMessage(
      "imessage",
      { id: 1, chatId: "room", text: "Saturday at 4" },
      deps
    );
    const no = await considerCalendarMessage(
      "imessage",
      { id: 2, chatId: "room", text: "lol" },
      deps
    );
    assert.equal(yes.queued, true);
    assert.equal(no.skipped, "no-signal");
    await wait(50);
    assert.equal(ran.length, 1);
    assert.equal(ran[0].messages.length, 1);
    resetCalendarOnDemandForTests();
  });

  it("does not ask Jev twice for the same row", async () => {
    resetCalendarOnDemandForTests();
    const dir = await mkdtemp(join(tmpdir(), "cal-seen-"));
    const seenPath = join(dir, "seen.json");
    let calls = 0;
    const deps = {
      seenPath,
      debounceMs: 1000,
      runJob: async () => {},
      systemOne: async () => {
        calls += 1;
        return { answers: { calendar: { noul: 0.1 } } };
      },
    };
    const row = { id: "m1", chatId: "room", text: "maybe Friday" };
    try {
      await ingestCalendarRows("teams", [row], deps);
      await ingestCalendarRows("teams", [row], deps);
      assert.equal(calls, 1);
    } finally {
      resetCalendarOnDemandForTests();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** The rows T3 gives for a run that hit the limit. Its wait only says "failed". */
const LIMIT_ROWS = [
  { itemId: "u", type: "user_message", status: "completed", text: "prompt" },
  { itemId: "w", type: "command_execution", status: "completed", title: "Workspace ready", text: "$ Preparing workspace" },
  { itemId: "n", type: "system_notice", status: "completed", text: "Claude usage limit reached. This turn is paused until the 5-hour limit resets in 1h 9m." },
  { itemId: "a", type: "assistant_message", status: "completed", text: "You've hit your 5-hour limit · resets 1:40am (America/Los_Angeles)" },
  { itemId: "e", type: "error", status: "failed", title: "Usage limit reached", text: "Claude API rate limit reached. Try again later." },
];
const CLOSED_ROWS = [
  { itemId: "e", type: "error", status: "failed", title: "Provider error", text: "The provider event stream closed unexpectedly." },
];

describe("a run that fails", () => {
  /**
   * The real job on a fake T3. Nothing reaches a model, the calendar, or a todo.
   * @param {object[][]} failures the rows of each failed launch. Later launches finish.
   * @param {number[]} limitRetryMs
   */
  async function runOne(failures, limitRetryMs) {
    resetCalendarOnDemandForTests();
    const before = process.env.AGENT_RUNTIME;
    process.env.AGENT_RUNTIME = "t3";
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    const call = fake.call.bind(fake);
    /** @type {string[]} */
    const prompts = [];
    let prefetches = 0;
    fake.call = async (name, args) => {
      const out = await call(name, args);
      if (name === "t3_thread_send") {
        const items = failures[prompts.length];
        prompts.push(String(args.message));
        if (items) Object.assign(fake.threads.get(args.threadId), { status: "failed", result: "", items });
      }
      return out;
    };
    setT3ClientForTests(fake);
    try {
      enqueueCalendarThread(
        { source: "imessage", message: { chatId: "c1", text: "dinner Friday at 7", guid: "G1" } },
        {
          debounceMs: 1,
          limitRetryMs,
          limitGiveUpMs: 5000,
          prefetch: async () => {
            prefetches += 1;
            return { thread: [], events: [], tombstones: [], todos: [], projects: [] };
          },
          prompt: (opts) => promptWithAuthRetry({ ...opts, cwd: "/tmp", delaysMs: [0], usage: false }),
        }
      );
      await wait(400);
      return { prompts, prefetches };
    } finally {
      resetCalendarOnDemandForTests();
      setT3ClientForTests(null);
      if (before === undefined) delete process.env.AGENT_RUNTIME;
      else process.env.AGENT_RUNTIME = before;
    }
  }

  it("tries a usage limit again later, with the calendar read again", async () => {
    const { prompts, prefetches } = await runOne([LIMIT_ROWS, LIMIT_ROWS], [10, 10, 10]);
    assert.equal(prompts.length, 3);
    assert.equal(prefetches, 3);
    assert.doesNotMatch(prompts[0], /This run is late/);
    assert.match(prompts[1], /This run is late/);
  });

  it("stops after the last wait", async () => {
    const { prompts } = await runOne([LIMIT_ROWS, LIMIT_ROWS, LIMIT_ROWS, LIMIT_ROWS], [10, 10]);
    assert.equal(prompts.length, 3);
  });

  it("does not wait on a failure that is not a limit", async () => {
    const { prompts } = await runOne([CLOSED_ROWS], [10, 10]);
    assert.equal(prompts.length, 1);
  });

  it("waits longer than the plan's 5-hour window", () => {
    assert.ok(LIMIT_RETRY_MS.reduce((a, b) => a + b, 0) > 5 * 3600_000);
  });
});

describe("calendar on-demand prompt", () => {
  it("stays on the triggering plan and names the tombstone skip", () => {
    const prompt = buildOnDemandPrompt({
      source: "imessage",
      messages: [{ message: { text: "Saturday 4:30 location tbd", chat: "JYPE", fromMe: true } }],
      thread: [],
      events: [],
      tombstones: [],
      todos: [
        {
          name: "Reply to the form",
          dueDate: "2026-10-31",
          dueTime: "15:30",
          parent: "user-level",
          folder: "/tmp/todos/reply-to-the-form",
        },
      ],
      deletedTodos: "- deleted 2026-09-02 12:11 | todo | Old ask | on 2026-09-15 08:30 | user-level | was todos/old-ask",
    });
    assert.match(prompt, /Do not sweep the inbox/);
    assert.match(prompt, /deleted-identical/);
    assert.match(prompt, /Saturday 4:30/);
    assert.match(prompt, /create --via calendar-on-demand/);
    assert.match(prompt, /update --via calendar-on-demand --id/);
    assert.match(prompt, /all three: `--location`, `--url`, and one `--notes` line/);
    assert.match(prompt, /Create nothing when it is neither an event nor a task/);
    assert.match(prompt, /Pick one, event or todo\. Do both only when the message has two separate things/);
    assert.match(prompt, /fill out a form/);
    assert.match(prompt, /only when the message gives Yan a specific task/);
    assert.match(prompt, /a question asked of him/);
    assert.match(prompt, /If you cannot point at the sentence that tells him what to do, create nothing/);
    assert.match(prompt, /Any call to @agent, .*@agentg in the thread/);
    assert.match(prompt, /Do not invent a reply/);
    assert.match(prompt, /Never pass `--force` unless Yan explicitly asked/);
    assert.match(prompt, /Never create on Google/);
    assert.match(prompt, /Never run `tccutil reset`/);
    // The rules are in the prompt once. It does not send the model to a skill.
    assert.doesNotMatch(prompt, /SKILL\.md|<!--|oss-skip/);
    assert.equal(prompt.match(/deleted-identical/g).length, 1);
    assert.doesNotMatch(prompt, /Only when the action is his/);
    assert.match(prompt, /dueDate/);
    assert.match(prompt, /College Prep/);
    assert.match(prompt, /Open todos you may update/);
    assert.match(prompt, /Reply to the form/);
    assert.match(prompt, /college spam/i);
    assert.match(prompt, /survey, poll, or form from a student in his school email/);
    assert.match(prompt, /Never move an existing event to another calendar/);
    assert.match(prompt, /unless Yan said he signed up for that visit/);
    assert.match(prompt, /home todos/);
    assert.match(prompt, /Jev is not a person in the chat and not a guest/);
    assert.match(prompt, /Next Saturday is the second/);
    assert.match(prompt, /Look up the real start and end/);
    assert.doesNotMatch(prompt, /Do not invent a clock/);
    assert.match(prompt, /\d{4}-\d{2}-\d{2} (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/);
    assert.doesNotMatch(prompt, /Bias is add/);
  });

  it("sends events and deleted events as short rows in Pacific time", () => {
    const now = new Date("2026-10-01T19:00:00Z");
    const prompt = buildOnDemandPrompt({
      source: "imessage",
      now,
      messages: [{ message: { text: "moved to 5" } }],
      events: [
        {
          id: "EV-1",
          title: "Dinner",
          start: "2026-10-03T23:30:00Z",
          end: "2026-10-04T01:00:00Z",
          location: "Example Cafe",
          url: "https://example.com/book",
          calendar: "iCloud Personal",
        },
        { id: "EV-2", title: "No school", start: "2026-10-09T07:00:00Z", end: "2026-10-10T07:00:00Z", allDay: true },
      ],
      tombstones: [
        {
          id: "T-1",
          title: "Example event",
          start: "2026-10-05T23:00:00Z",
          end: "2026-10-06T00:00:00Z",
          location: "Room 1",
          url: "https://example.com/room",
        },
        { id: "T-old", title: "Last month", start: "2026-09-05T23:00:00Z", end: "2026-09-06T00:00:00Z" },
        ...Array.from({ length: 60 }, (_, i) => ({ id: `past-${i}`, title: `Past ${i}`, startStamp: "2026-08-01 09:00" })),
        // The same delete in deleted.md, without the end and the link.
        { id: "T-1", title: "Example event", startStamp: "2026-10-05 16:00", endStamp: "", location: "", url: "" },
        { id: "T-2", title: "Picnic", startStamp: "2026-10-04", allDay: true },
      ],
    });
    assert.match(
      prompt,
      /- 2026-10-03 16:30 to 18:00 \| Dinner \| iCloud Personal \| Example Cafe \| https:\/\/example\.com\/book \| id EV-1/
    );
    assert.match(prompt, /- 2026-10-09 all day \| No school \| id EV-2/);
    assert.match(prompt, /- 2026-10-05 16:00 to 17:00 \| Example event \| Room 1 \| https:\/\/example\.com\/room/);
    assert.equal(prompt.match(/Example event/g).length, 1);
    assert.match(prompt, /- 2026-10-04 all day \| Picnic/);
    assert.doesNotMatch(prompt, /Last month|Past \d/);
  });

  it("drops todos when every text is calendar only", () => {
    const prompt = buildOnDemandPrompt({
      source: "imessage",
      calendarOnly: true,
      messages: [
        {
          calendarOnly: true,
          message: { text: "Fill out the form tonight", chat: "Family", handle: "+15555550199" },
        },
      ],
      thread: [],
      events: [],
      tombstones: [],
      todos: [{ name: "Reply to the form", dueDate: "2026-10-31", folder: "/tmp/todos/reply" }],
      deletedTodos: "- deleted | todo | Old ask",
    });
    assert.match(prompt, /Do not create a todo/);
    assert.match(prompt, /Do not create a todo, update a todo, or write todo\.json/);
    assert.match(prompt, /Fill out the form tonight/);
    assert.match(prompt, /"calendarOnly":true/);
    assert.doesNotMatch(prompt, /User-level/);
    assert.doesNotMatch(prompt, /Open todos you may update/);
    assert.doesNotMatch(prompt, /Reply to the form/);
    assert.doesNotMatch(prompt, /Pick one/);
  });

  it("keeps todos for the other text in a mixed thread", () => {
    const prompt = buildOnDemandPrompt({
      source: "imessage",
      messages: [
        { calendarOnly: true, message: { text: "dinner saturday", chat: "Family" } },
        { message: { text: "send the form", chat: "Family" } },
      ],
      thread: [],
      events: [],
      tombstones: [],
      todos: [],
      deletedTodos: "",
    });
    assert.match(prompt, /calendarOnly true.* is a calendar event or nothing/);
    assert.match(prompt, /User-level, when no project matches/);
    assert.match(prompt, /Pick one/);
    assert.match(prompt, /folder of the project the message is about/);
    assert.match(prompt, /A debate task goes on Debate/);
  });

  it("names the project folder when the task belongs there", () => {
    const prompt = buildOnDemandPrompt({
      source: "school-mail",
      messages: [
        {
          message: {
            text: "Record a speech and share it with the captains",
            subject: "Practice This Week",
          },
        },
      ],
      thread: [],
      events: [],
      tombstones: [],
      todos: [],
      projects: [
        {
          id: "debate",
          name: "Debate",
          todosDir:
            "$HOME/Documents/Projects/Debate/todos",
        },
      ],
      deletedTodos: "",
    });
    assert.match(prompt, /`<folder>\/<slug>\/todo\.json`/);
    assert.match(prompt, /Debate \(debate\)/);
    assert.match(prompt, /Debate \(debate\): .*Projects\/Debate\/todos$/m);
    assert.match(prompt, /user-level folder only when no project matches/);
  });

  it("names the phone from the brain card, not a name in the text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "handle-names-"));
    try {
      await mkdir(join(dir, "alex-example"));
      await writeFile(
        join(dir, "alex-example", "person.md"),
        `---
name: Alex Example
phones: ["+14255550100"]
emails: ["you@example.com"]
---
`
      );
      const handleNames = await loadHandleNameMap(dir);
      const prompt = buildOnDemandPrompt({
        source: "imessage",
        messages: [
          {
            message: {
              text: "Alr I'll bring it tmmr",
              chat: "+14255550100",
              fromMe: true,
            },
          },
        ],
        thread: [
          {
            text: "The study group moved to Friday",
            chat: "Study group",
            from: "+14255550100",
          },
        ],
        events: [],
        tombstones: [],
        todos: [],
        deletedTodos: "",
        handleNames,
      });
      assert.match(prompt, /"chatName":"Alex Example"/);
      assert.match(prompt, /"fromName":"Alex Example"/);
      assert.match(prompt, /not who the chat is with/);
      assert.match(prompt, /The study group moved to Friday/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});


describe("calendar on-demand dates and mail", () => {
  it("lists next Saturday as Oct 10 when today is Wed Sep 30", () => {
    const lines = pacificWeekdayLines(new Date("2026-09-30T21:00:00.000Z"));
    assert.match(lines, /^2026-09-30 Wednesday/);
    assert.match(lines, /2026-10-03 Saturday/);
    assert.match(lines, /2026-10-10 Saturday/);
    assert.match(lines, /2026-10-11 Sunday/);
    const prompt = buildOnDemandPrompt({
      source: "imessage",
      messages: [{ message: { text: "next sat", at: "2026-09-30T20:56:59Z" } }],
      now: new Date("2026-09-30T21:00:00.000Z"),
    });
    assert.match(prompt, /2026-10-10 Saturday/);
    assert.doesNotMatch(prompt, /Count the weekday/);
  });

  it("asks the mail filer and the calendar gate in one Jev call", async () => {
    let questions;
    const answer = await classifyMailRow(
      { from: "a@b.com", subject: "Saturday", body: "4pm" },
      {
        systemOne: async (req) => {
          questions = req.questions;
          return {
            answers: {
              bucket: { choice: "other", confidence: 0.9 },
              calendar: { noul: 0.2 },
            },
          };
        },
      }
    );
    assert.equal(answer.choice, "other");
    assert.equal(answer.calendar.noul, 0.2);
    assert.ok(questions.bucket);
    assert.ok(questions.calendar);
  });
});

describe("action todo index", () => {
  it("keeps open action todos and drops briefings, fixtures, and done rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cal-todos-"));
    const userTodos = join(dir, "todos");
    const collegeTodos = join(dir, "college");
    await mkdir(join(userTodos, "reply-to-sam"), { recursive: true });
    await mkdir(join(userTodos, "2026-10-31-daily-briefing"), { recursive: true });
    await mkdir(join(userTodos, "_example-buy-binder"), { recursive: true });
    await mkdir(join(userTodos, "already-done"), { recursive: true });
    await mkdir(join(collegeTodos, "ask-advisor"), { recursive: true });
    await writeFile(
      join(userTodos, "reply-to-sam", "todo.json"),
      JSON.stringify({
        name: "Reply to Sam",
        dueDate: "2026-10-31",
        dueTime: "15:30",
        done: false,
      })
    );
    await writeFile(
      join(userTodos, "2026-10-31-daily-briefing", "todo.json"),
      JSON.stringify({ name: "October 31st Daily Briefing", kind: "dailyBriefing", done: false })
    );
    await writeFile(
      join(userTodos, "_example-buy-binder", "todo.json"),
      JSON.stringify({ name: "Todo #5", dueDate: "2026-09-10", done: false })
    );
    await writeFile(
      join(userTodos, "already-done", "todo.json"),
      JSON.stringify({ name: "Send the form", done: true, dueDate: "2026-10-01" })
    );
    await writeFile(
      join(collegeTodos, "ask-advisor", "todo.json"),
      JSON.stringify({
        name: "Ask the advisor about AP Physics tests",
        dueDate: "2026-11-02",
        dueTime: "15:00",
        done: false,
      })
    );
    await writeFile(
      join(dir, "deleted.md"),
      [
        "# Manually deleted",
        "- deleted 2026-09-02 12:11 | todo | Old ask | on 2026-09-15 | user-level | was todos/old-ask",
        "- deleted 2026-09-05 18:40 | calendar | Mariners | on 2026-09-05 | Home | was abc",
      ].join("\n")
    );
    try {
      const index = await loadActionTodoIndex({
        userTodosDir: userTodos,
        collegeTodosDir: collegeTodos,
        deletedDir: dir,
      });
      assert.deepEqual(
        index.todos.map((row) => row.name),
        ["Reply to Sam", "Ask the advisor about AP Physics tests"]
      );
      assert.equal(index.todos[0].parent, "user-level");
      assert.equal(index.todos[1].parent, "project:college-prep");
      assert.equal(index.projects[0].id, "college-prep");
      assert.match(index.deleted, /Old ask/);
      assert.doesNotMatch(index.deleted, /Mariners/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("includes a project todo and skips a backend project", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cal-projects-"));
    const userTodos = join(dir, "user-todos");
    const debateTodos = join(dir, "Debate", "todos", "record-speech");
    const roots = join(dir, "roots");
    const debateRoot = join(roots, "Debate");
    const backendRoot = join(roots, ".backend");
    await mkdir(debateTodos, { recursive: true });
    await mkdir(join(debateRoot), { recursive: true });
    await mkdir(join(backendRoot), { recursive: true });
    await writeFile(
      join(debateTodos, "todo.json"),
      JSON.stringify({
        name: "Record and share online-tournament speech video",
        dueDate: "2026-11-11",
        dueTime: "15:30",
        done: false,
      })
    );
    await writeFile(
      join(debateRoot, "project.json"),
      JSON.stringify({ name: "Debate", id: "debate", tier: "main" })
    );
    await writeFile(
      join(backendRoot, "project.json"),
      JSON.stringify({ name: "Backend", id: "backend", tier: "backend" })
    );
    try {
      const targets = await projectTodoTargets({ roots: [roots] });
      assert.deepEqual(
        targets.map((row) => row.id),
        ["debate"]
      );
      const index = await loadActionTodoIndex({
        userTodosDir: userTodos,
        projectDirs: targets.map((row) => ({
          ...row,
          todosDir: row.id === "debate" ? join(dir, "Debate", "todos") : row.todosDir,
        })),
        deletedDir: dir,
      });
      assert.equal(index.todos.length, 1);
      assert.equal(index.todos[0].parent, "project:debate");
      assert.equal(index.projects[0].name, "Debate");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("school mail calendar poll", () => {
  it("writes a watermark and does not classify history", async () => {
    resetCalendarOnDemandForTests();
    const dir = await mkdtemp(join(tmpdir(), "cal-school-"));
    const statePath = join(dir, "state.json");
    let fetched = 0;
    try {
      const out = await pollSchoolMailCalendar({
        statePath,
        now: () => new Date("2026-09-26T19:00:00.000Z"),
        systemOne: async () => {
          throw new Error("should not classify on watermark");
        },
        fetchSchoolMessages: async () => {
          fetched += 1;
          return [];
        },
      });
      assert.equal(out.skipped, "watermark");
      assert.equal(fetched, 0);
    } finally {
      resetCalendarOnDemandForTests();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("re-reads the last day and does not stamp wall-clock now", async () => {
    resetCalendarOnDemandForTests();
    const dir = await mkdtemp(join(tmpdir(), "cal-school-"));
    const statePath = join(dir, "state.json");
    await writeFile(statePath, JSON.stringify({ lastAt: "2026-11-13T16:00:00.000Z" }));
    let since = "";
    try {
      const out = await pollSchoolMailCalendar({
        statePath,
        now: () => new Date("2026-11-13T16:00:00.000Z"),
        fetchSchoolMessages: async (opts) => {
          since = opts.since;
          return [
            {
              id: "m-late",
              subject: "club meeting",
              body: "tomorrow at 3",
              received: "2026-11-12T18:00:00.000Z",
            },
          ];
        },
        systemOne: async () => ({
          answers: { calendar: { choice: "no", confidence: 0.2 } },
        }),
      });
      assert.equal(out.ok, true);
      const lag = Date.parse("2026-11-13T16:00:00.000Z") - Date.parse(since);
      assert.ok(lag >= 20 * 60 * 60 * 1000);
      const saved = JSON.parse(await readFile(statePath, "utf8"));
      assert.equal(saved.lastAt, "2026-11-13T16:00:00.000Z");
    } finally {
      resetCalendarOnDemandForTests();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
