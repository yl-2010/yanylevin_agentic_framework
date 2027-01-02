import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  isAuthFailure,
  isCapacityFailure,
  isRetryableFailure,
  isAgentBusyError,
  sendLocalAgentTurn,
  promptWithAuthRetry,
  createLaterAuthRetry,
  CAPACITY_LATER_RETRY_MS,
  INTERACTIVE_MODEL_DELAYS_MS,
  INTERACTIVE_FALLBACK_DELAYS_MS,
  WORKING_LABEL_FALLBACK,
  WORKING_LABEL_DEFAULT,
  WORKING_LABEL_RETRY,
  workingLabelForAttempt,
  formatLogValue,
  runWithModelFallback,
  BRIEFING_AUTH_DELAYS_MS,
  createLocalAgent,
  recreateLocalAgent,
  resumeLocalAgent,
  setLocalAgentFactoryForTests,
} from "./agent-turns.js";
import {
  createMemoryT3Client,
  createT3LocalAgent,
  delegateContinuationPrompt,
  isDisabledCursorProviderError,
  isLegacyCursorAgentId,
  setT3ClientForTests,
  setT3DelegatePollForTests,
  t3ModelSelection,
  t3ThreadNeedsClaudeMigration,
} from "./t3-runtime.js";
import { dispatchAgentTool, openToolTurn, resetAgentToolsForTests } from "./t3-agent-tools.js";

describe("isAuthFailure", () => {
  it("matches the logout-and-back-in error_code", () => {
    assert.equal(
      isAuthFailure(null, {
        status: "error",
        error_code:
          "Authentication error If you are logged in, try logging out and back in.",
      }),
      true
    );
  });

  it("matches AuthenticationError by name", () => {
    const err = new Error("nope");
    err.name = "AuthenticationError";
    assert.equal(isAuthFailure(err), true);
  });

  it("treats a fast empty status=error as auth (wait() omits error_code)", () => {
    assert.equal(
      isAuthFailure(null, { status: "ERROR", result: "" }, 267),
      true
    );
  });

  it("does not treat a long failed run with no text as auth", () => {
    assert.equal(
      isAuthFailure(null, { status: "error", result: "" }, 60_000),
      false
    );
  });

  it("does not treat a finished run as auth", () => {
    assert.equal(
      isAuthFailure(null, { status: "finished", result: "ok" }, 200),
      false
    );
  });

  it("does not treat a high-load error as auth", () => {
    const err = new Error(
      "High Load. We're experiencing high demand for Claude Opus 5.6 right now. Please switch to another model, or try again in a few moments."
    );
    err.status = 429;
    assert.equal(isAuthFailure(err), false);
  });
});

describe("isCapacityFailure", () => {
  it("matches high-load copy that names the model", () => {
    const err = new Error(
      "High Load. We're experiencing high demand for Claude Opus 5.6 right now. Please switch to another model, or try again in a few moments. Request ID: 11111111-2222-4333-8444-555555555555"
    );
    assert.equal(isCapacityFailure(err), true);
  });

  it("matches high-load copy without a model name", () => {
    const err = new Error(
      "High Load. We're experiencing high demand right now. Please try again in a few moments. Request ID: 11111111-2222-4333-8444-555555555555"
    );
    assert.equal(isCapacityFailure(err), true);
    assert.equal(isAuthFailure(err), false);
  });
});

describe("retry schedules", () => {
  it("gives interactive agents a first send plus two reconnects", () => {
    assert.deepEqual(INTERACTIVE_MODEL_DELAYS_MS, [0, 2000, 2000]);
    assert.equal(INTERACTIVE_FALLBACK_DELAYS_MS.length, 2);
  });

  it("gives scheduled jobs four attempts in the process", () => {
    assert.deepEqual(BRIEFING_AUTH_DELAYS_MS, [0, 3000, 15000, 45000]);
  });

  it("waits 5 minutes three times before escalating nightly high-load retries", () => {
    const five = 5 * 60 * 1000;
    assert.deepEqual(CAPACITY_LATER_RETRY_MS.slice(0, 3), [five, five, five]);
    assert.ok(CAPACITY_LATER_RETRY_MS[3] > five);
  });
});

describe("workingLabelForAttempt", () => {
  it("says Working on the first attempt", () => {
    assert.equal(workingLabelForAttempt({ isFallback: false, recreate: false }), WORKING_LABEL_DEFAULT);
  });

  it("says Reconnecting on a retry of the same model", () => {
    assert.equal(workingLabelForAttempt({ isFallback: false, recreate: true }), WORKING_LABEL_RETRY);
  });

  it("says another model on the fallback", () => {
    assert.equal(workingLabelForAttempt({ isFallback: true, recreate: true }), WORKING_LABEL_FALLBACK);
  });
});

describe("promptWithAuthRetry", () => {
  it("retries on AuthenticationError then succeeds", async () => {
    let n = 0;
    const { result, authFailed } = await promptWithAuthRetry({
      prefix: "test",
      delaysMs: [0, 1, 1],
      laterDelaysMs: [],
      fallbackModel: null,
      promptFn: async () => {
        n += 1;
        if (n === 1) {
          const err = new Error("nope");
          err.name = "AuthenticationError";
          throw err;
        }
        return { status: "finished", result: "ok" };
      },
    });
    assert.equal(n, 2);
    assert.equal(authFailed, false);
    assert.equal(result.status, "finished");
  });

  it("returns authFailed after exhausting retries", async () => {
    const { authFailed, result } = await promptWithAuthRetry({
      prefix: "test",
      delaysMs: [0, 1],
      laterDelaysMs: [],
      fallbackModel: null,
      promptFn: async () => ({ status: "error", result: "" }),
    });
    assert.equal(authFailed, true);
    assert.equal(String(result?.status).toLowerCase(), "error");
  });

  it("stays on the preferred model after high-load failures", async () => {
    /** @type {string[]} */
    const ids = [];
    await assert.rejects(
      () =>
        promptWithAuthRetry({
          prefix: "test",
          model: { id: "claude-opus-5-6", params: [] },
          delaysMs: [0, 1],
          fallbackDelaysMs: [0],
          laterDelaysMs: [],
          promptFn: async (model) => {
            ids.push(model.id);
            const err = new Error(
              "High Load. We're experiencing high demand right now. Please try again in a few moments."
            );
            err.status = 429;
            throw err;
          },
        }),
      /high demand/
    );
    assert.deepEqual(ids, ["claude-opus-5-6", "claude-opus-5-6"]);
  });

  it("waits then retries the preferred model after high-load", async () => {
    let n = 0;
    const t0 = Date.now();
    const { result, usedFallback } = await promptWithAuthRetry({
      prefix: "test",
      model: { id: "claude-opus-5-6", params: [] },
      delaysMs: [0, 0],
      fallbackDelaysMs: [0, 0],
      laterDelaysMs: [25],
      promptFn: async () => {
        n += 1;
        if (n < 3) {
          const err = new Error(
            "High Load. We're experiencing high demand right now. Please try again in a few moments."
          );
          err.status = 429;
          throw err;
        }
        return { status: "finished", result: "ok" };
      },
    });
    assert.equal(n, 3);
    assert.equal(usedFallback, false);
    assert.equal(result.status, "finished");
    assert.ok(Date.now() - t0 >= 20);
  });
});

describe("createLaterAuthRetry", () => {
  it("schedules then clears same-day follow-ups", async () => {
    let runs = 0;
    const later = createLaterAuthRetry({
      prefix: "test",
      delaysMs: [20],
      run: async () => {
        runs += 1;
      },
    });
    later.schedule("2026-08-16");
    assert.equal(later.attempt, 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(runs, 1);
    later.clear();
    assert.equal(later.attempt, 0);
  });
});

describe("formatLogValue", () => {
  it("json-stringifies error objects instead of [object Object]", () => {
    assert.equal(formatLogValue({ code: "unauthenticated" }), '{"code":"unauthenticated"}');
    assert.equal(formatLogValue("plain"), "plain");
  });
});

describe("runWithModelFallback interactive ladder", () => {
  it("reconnects the preferred model and does not switch to another model", async () => {
    /** @type {{ id: string, recreate: boolean, isFallback: boolean }[]} */
    const calls = [];
    await runWithModelFallback({
      prefix: "test",
      preferredModel: { id: "claude-opus-5-6", params: [] },
      delaysMs: [0, 0, 0],
      fallbackDelaysMs: [0, 0],
      laterDelaysMs: [],
      onBeforeAttempt: async ({ model, recreate, isFallback }) => {
        calls.push({
          id: String(model.id),
          recreate: Boolean(recreate),
          isFallback: Boolean(isFallback),
        });
      },
      run: async () => ({ status: "error", result: "" }),
    });
    assert.deepEqual(calls, [
      { id: "claude-opus-5-6", recreate: false, isFallback: false },
      { id: "claude-opus-5-6", recreate: true, isFallback: false },
      { id: "claude-opus-5-6", recreate: true, isFallback: false },
    ]);
  });
});

describe("sendLocalAgentTurn", () => {
  it("treats a leftover active run as busy, including the cause", () => {
    const err = new Error("wrapper");
    err.cause = new Error("Agent agent-1 already has active run");
    assert.equal(isAgentBusyError(err), true);
    assert.equal(isAgentBusyError(new Error("network")), false);
    const named = new Error("nope");
    named.name = "AgentBusyError";
    assert.equal(isAgentBusyError(named), true);
  });

  it("cancels the stale run and sends again", async () => {
    const sends = [];
    const agent = {
      async send(payload) {
        sends.push(payload);
        if (sends.length === 1) {
          throw new Error("Agent agent-1 already has active run");
        }
        return { id: "run-2", status: "running" };
      },
    };
    /** @type {string[]} */
    const cancelled = [];
    const run = await sendLocalAgentTurn({
      agent,
      payload: "hello",
      sendOpts: {},
      agentId: "agent-1",
      cwd: "/tmp",
      cancelRuns: async (agentId) => {
        cancelled.push(agentId);
        return 1;
      },
    });
    assert.equal(run.id, "run-2");
    assert.deepEqual(sends, ["hello", "hello"]);
    assert.deepEqual(cancelled, ["agent-1"]);
  });

  it("does not cancel on a normal send failure", async () => {
    let cancels = 0;
    const agent = {
      async send() {
        throw new Error("network down");
      },
    };
    await assert.rejects(
      () =>
        sendLocalAgentTurn({
          agent,
          payload: "hello",
          sendOpts: {},
          agentId: "agent-1",
          cwd: "/tmp",
          cancelRuns: async () => {
            cancels += 1;
            return 0;
          },
        }),
      /network down/
    );
    assert.equal(cancels, 0);
  });
});

describe("recreateLocalAgent", () => {
  it("replaces only the failing chat's agent", async () => {
    let n = 0;
    /** @type {number[]} */
    const disposed = [];
    setLocalAgentFactoryForTests(async () => {
      const id = (n += 1);
      return { id, async [Symbol.asyncDispose]() { disposed.push(id); } };
    });
    try {
      const model = { id: "claude-sonnet-5-6", params: [] };
      const a = await createLocalAgent({ model, cwd: "/tmp" });
      const b = await createLocalAgent({ model, cwd: "/tmp" });
      let attached = null;
      const fresh = await recreateLocalAgent({
        model,
        cwd: "/tmp",
        previous: a,
        attach: (agent) => {
          attached = agent;
        },
      });
      assert.equal(attached, fresh);
      assert.deepEqual(disposed, [a.id]);
      assert.notEqual(fresh.id, b.id);
    } finally {
      setLocalAgentFactoryForTests(null);
    }
  });

  it("archives the previous T3 thread", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      const model = { id: "claude-opus-5-6", params: [] };
      const first = await createLocalAgent({ model, cwd: "/tmp" });
      const next = await recreateLocalAgent({ model, cwd: "/tmp", previous: first });
      assert.notEqual(next.agentId, first.agentId);
      assert.ok(
        fake.calls.some(
          (call) =>
            call.name === "t3_thread_organize" &&
            call.args.action === "archive" &&
            call.args.threadId === first.agentId
        )
      );
    } finally {
      setT3ClientForTests(null);
    }
  });
});

describe("T3 projects", () => {
  it("finds a folder on the second page of the list", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    const base = fake.call;
    fake.call = async (name, args) => {
      if (name === "t3_project_list") {
        return args.cursor === 25
          ? { projects: [{ id: "old", workspaceRoot: "/tmp/paged-folder" }], nextCursor: null }
          : { projects: [{ id: "first", workspaceRoot: "/tmp/other" }], nextCursor: 25 };
      }
      if (name === "t3_project_create") throw new Error("The workspace is already registered to a project.");
      return base.call(fake, name, args);
    };
    setT3ClientForTests(fake);
    try {
      await createLocalAgent({ model: { id: "claude-opus-5-6", params: [] }, cwd: "/tmp/paged-folder" });
      assert.equal(fake.calls.find((call) => call.name === "t3_thread_launch").args.projectId, "old");
    } finally {
      setT3ClientForTests(null);
    }
  });
});

describe("old model ids", () => {
  it("remaps an old Grok id on create, resume, and one-shot", async () => {
    /** @type {string[]} */
    const created = [];
    setLocalAgentFactoryForTests(async ({ model }) => {
      created.push(String(model.id));
      return { agentId: `fake-${created.length}` };
    });
    try {
      await createLocalAgent({
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
      });
      await createLocalAgent({
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
      });
      await createLocalAgent({
        model: { id: "grok-mini", params: [] },
        cwd: "/tmp",
      });
      await resumeLocalAgent({
        agentId: "fake-resume",
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
      });
      await resumeLocalAgent({
        agentId: "fake-resume-cursor",
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
      });
      assert.deepEqual(created, [
        "claude-opus-5-6",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
        "claude-opus-5-6",
        "claude-opus-5-6",
      ]);

      /** @type {string[]} */
      const prompted = [];
      await promptWithAuthRetry({
        prefix: "test",
        prompt: "one-shot",
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
        delaysMs: [0],
        laterDelaysMs: [],
        fallbackModel: null,
        promptFn: async (model) => {
          prompted.push(String(model.id));
          return { status: "finished", result: "ok" };
        },
      });
      await promptWithAuthRetry({
        prefix: "test",
        prompt: "one-shot-cursor",
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
        delaysMs: [0],
        laterDelaysMs: [],
        fallbackModel: null,
        promptFn: async (model) => {
          prompted.push(String(model.id));
          return { status: "finished", result: "ok" };
        },
      });
      assert.deepEqual(prompted, ["claude-opus-5-6", "claude-opus-5-6"]);
    } finally {
      setLocalAgentFactoryForTests(null);
    }
  });

  it("launches the remapped model on T3", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      const created = await createLocalAgent({
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
      });
      const launch = fake.calls.find((call) => call.name === "t3_thread_launch");
      assert.equal(launch?.args?.modelSelection?.model, "claude-opus-5-6");

      fake.calls.length = 0;
      const resumed = await resumeLocalAgent({
        agentId: created.agentId,
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
      });
      assert.equal(resumed.agentId, created.agentId);
      const cursorLaunch = await createLocalAgent({
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
      });
      const cursorLaunchCall = fake.calls.find(
        (call) => call.name === "t3_thread_launch"
      );
      assert.equal(cursorLaunch.agentId.startsWith("thread-"), true);
      assert.equal(
        cursorLaunchCall?.args?.modelSelection?.model,
        "claude-opus-5-6"
      );

      fake.calls.length = 0;
      const shot = await promptWithAuthRetry({
        prefix: "test",
        prompt: "nightly",
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
        delaysMs: [0],
        laterDelaysMs: [],
        fallbackModel: null,
      });
      assert.equal(shot.result.status, "finished");
      const shotLaunch = fake.calls.find((call) => call.name === "t3_thread_launch");
      assert.equal(shotLaunch?.args?.modelSelection?.model, "claude-opus-5-6");
    } finally {
      setT3ClientForTests(null);
      setLocalAgentFactoryForTests(null);
    }
  });
});

describe("t3 runtime", () => {
  async function withT3(run) {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      await run(fake);
    } finally {
      setT3ClientForTests(null);
      setLocalAgentFactoryForTests(null);
      resetAgentToolsForTests();
    }
  }

  it("mints through the full-access local session", async () => {
    const src = await readFile(new URL("./t3-runtime.js", import.meta.url), "utf8");
    assert.match(src, /t3-mint-full-access\.mjs/);
    assert.doesNotMatch(src, /"auth",\s*"session",\s*"issue"/);
  });

  it("maps the existing model params onto T3 option ids", () => {
    assert.deepEqual(
      t3ModelSelection({
        id: "claude-fable-5-2",
        params: [
          { id: "context", value: "500k" },
          { id: "effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "claude-fable-5-2",
        options: {
          effort: "high",
        },
      }
    );
  });

  it("drops the old cyber param that T3 rejects", () => {
    assert.deepEqual(
      t3ModelSelection({
        id: "claude-fable-5-2",
        params: [
          { id: "cyber", value: "false" },
          { id: "context", value: "300k" },
          { id: "effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "claude-fable-5-2",
        options: { effort: "high" },
      }
    );
  });

  it("sends a thread stored on Opus 5.5 to T3 as Opus 5.6 with its effort", () => {
    assert.deepEqual(
      t3ModelSelection({
        id: "claude-opus-5-5",
        params: [
          { id: "context", value: "300k" },
          { id: "effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "claude-opus-5-6",
        options: { effort: "high" },
      }
    );
  });

  it("maps Haiku 5.5, Sonnet 5.6, and Opus 5.6 onto the options those models accept", () => {
    assert.deepEqual(
      t3ModelSelection({
        id: "claude-haiku-5-5",
        params: [
          { id: "cyber", value: "false" },
          { id: "context", value: "300k" },
          { id: "effort", value: "medium" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "claude-haiku-5-5",
        options: { effort: "medium" },
      }
    );
    assert.deepEqual(
      t3ModelSelection({
        id: "claude-sonnet-5-6",
        params: [
          { id: "context", value: "300k" },
          { id: "effort", value: "medium" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "claude-sonnet-5-6",
        options: { effort: "medium" },
      }
    );
    assert.deepEqual(
      t3ModelSelection({
        id: "claude-opus-5-6",
        params: [
          { id: "context", value: "300k" },
          { id: "effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "claude-opus-5-6",
        options: { effort: "high" },
      }
    );
  });

  it("classifies a run by its T3 status, not by its text", () => {
    assert.equal(
      isCapacityFailure(null, {
        status: "error",
        t3Status: "capacity",
        result: "authentication error",
      }),
      true
    );
    assert.equal(
      isAuthFailure(null, {
        status: "error",
        t3Status: "capacity",
        result: "authentication error",
      }),
      false
    );
    assert.equal(
      isRetryableFailure(null, { status: "error", t3Status: "needs_input" }),
      false
    );
    assert.equal(
      isRetryableFailure(null, { status: "error", t3Status: "failed" }),
      true
    );
  });

  it("sends on a T3 thread, then archives", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalAgent({
        model: { id: "claude-opus-5-6", params: [{ id: "fast", value: "false" }] },
        cwd: "/tmp",
      });
      assert.equal(agent.agentId, "thread-1");
      const run = await agent.send("ping", { role: "" });
      const result = await run.wait();
      assert.equal(result.status, "finished");
      assert.equal(result.result, "hello");
      const names = fake.calls.map((call) => call.name);
      const sendAt = names.indexOf("t3_thread_send");
      const unarchiveAt = fake.calls.findIndex(
        (call) => call.name === "t3_thread_organize" && call.args.action === "unarchive"
      );
      const archiveAt = fake.calls.findIndex(
        (call) => call.name === "t3_thread_organize" && call.args.action === "archive"
      );
      assert.ok(unarchiveAt >= 0 && unarchiveAt < sendAt);
      assert.ok(archiveAt > sendAt);
      const sent = String(fake.threads.get(agent.agentId).lastMessage);
      assert.match(sent, /ping/);
      assert.match(sent, /No period when the reply is one word/);
      assert.match(sent, /Never use em dashes/);
    });
  });

  it("stays unfinished while a T3 child is still running", async () => {
    let children = true;
    /** @type {string[]} */
    const archives = [];
    let releaseFirst = () => {};
    const firstRefusal = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    setT3DelegatePollForTests(80);
    setT3ClientForTests({
      registerTools: false,
      async call(name, args) {
        if (name === "t3_project_list") {
          return { projects: [{ projectId: "proj", workspaceRoot: "/tmp" }] };
        }
        if (name === "t3_project_create") return { projectId: "proj" };
        if (name === "t3_thread_configure") return { ok: true };
        if (name === "t3_thread_launch") return { threadId: "thread-child" };
        if (name === "t3_thread_send") return { ok: true };
        if (name === "t3_thread_read") {
          return {
            thread: { id: args.threadId, pendingRequestCount: 0 },
            recentRuns: [],
            items: [],
          };
        }
        if (name === "t3_thread_wait") {
          return { timedOut: false, status: "completed", output: "measuring" };
        }
        if (name === "t3_thread_organize" && args.action === "unarchive") return { ok: true };
        if (name === "t3_thread_organize" && args.action === "archive") {
          if (children) {
            archives.push("children");
            releaseFirst();
            throw new Error(
              "Thread thread-child has running delegated tasks. Wait for them or cancel them before archiving."
            );
          }
          archives.push("ok");
          return { ok: true };
        }
        throw new Error(`unexpected t3 call ${name}`);
      },
    });
    try {
      const agent = await createT3LocalAgent({
        model: { id: "claude-opus-5-6" },
        cwd: "/tmp",
      });
      const run = await agent.send("measure the wall hole");
      let settled = false;
      const pending = run.wait().then((result) => {
        settled = true;
        return result;
      });
      await firstRefusal;
      assert.equal(settled, false);
      assert.deepEqual(archives, ["children"]);
      children = false;
      const result = await pending;
      assert.equal(settled, true);
      assert.equal(result.status, "finished");
      assert.equal(result.result, "measuring");
      assert.deepEqual(archives, ["children", "ok"]);
    } finally {
      setT3ClientForTests(null);
      setT3DelegatePollForTests(null);
    }
  });

  it("starts another model turn with the delegate result and does not post Teams", async () => {
    const resultText =
      "Delegated task wall (Measure wall hole video) in child thread thread:wall [completed]:\nThe hole is 1.3 in wide by 1.6 in tall.";
    let children = true;
    /** @type {string[]} */
    const sent = [];
    let releaseFirst = () => {};
    const firstRefusal = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let sawRefusal = false;
    setT3DelegatePollForTests(20);
    setT3ClientForTests({
      registerTools: false,
      async call(name, args) {
        if (name === "t3_project_list") {
          return { projects: [{ projectId: "proj", workspaceRoot: "/tmp" }] };
        }
        if (name === "t3_project_create") return { projectId: "proj" };
        if (name === "t3_thread_configure") return { ok: true };
        if (name === "t3_thread_launch") return { threadId: "thread-follow" };
        if (name === "t3_thread_organize" && args.action === "unarchive") return { ok: true };
        if (name === "t3_thread_send") {
          sent.push(String(args.message || ""));
          return { ok: true };
        }
        if (name === "t3_thread_read") {
          const items = sawRefusal
            ? [
                {
                  id: "done",
                  type: "user_message",
                  role: "user",
                  text: resultText,
                },
              ]
            : [];
          return {
            thread: { id: args.threadId, pendingRequestCount: 0 },
            recentRuns: [],
            items,
          };
        }
        if (name === "t3_thread_wait") {
          const followUp = sent.length > 1;
          return {
            timedOut: false,
            status: "completed",
            output: followUp ? "sent the sizes" : "measuring",
          };
        }
        if (name === "t3_thread_organize" && args.action === "archive") {
          if (children) {
            sawRefusal = true;
            releaseFirst();
            throw new Error(
              "Thread thread-follow has running delegated tasks. Wait for them or cancel them before archiving."
            );
          }
          return { ok: true };
        }
        throw new Error(`unexpected t3 call ${name}`);
      },
    });
    try {
      const agent = await createT3LocalAgent({
        model: { id: "claude-opus-5-6" },
        cwd: "/tmp",
      });
      const run = await agent.send("measure the wall hole");
      let settled = false;
      const pending = run.wait().then((result) => {
        settled = true;
        return result;
      });
      await firstRefusal;
      assert.equal(settled, false);
      for (let i = 0; i < 40 && sent.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.equal(sent.length, 2);
      assert.match(sent[1], /1\.3 in wide/);
      assert.match(sent[1], /send it yourself/);
      assert.doesNotMatch(sent[1], /deliverTeamsFinalReply/);
      children = false;
      const result = await pending;
      assert.equal(result.status, "finished");
      assert.equal(result.result, "sent the sizes");
      assert.equal(delegateContinuationPrompt("The hole is 1.3 in wide").includes("deliverTeamsFinalReply"), false);
    } finally {
      setT3ClientForTests(null);
      setT3DelegatePollForTests(null);
    }
  });

  it("reads the final line after the run completes, before the next send", async () => {
    const statusLine = {
      id: "m1",
      type: "assistant_message",
      text: "Turning in the Word doc only",
      startedAt: "2026-12-17T20:31:48.227Z",
      streaming: false,
    };
    const finalLine = {
      id: "m2",
      type: "assistant_message",
      text: "Turned in the submission form with the YouTube link, videos left off",
      startedAt: "2026-12-17T20:33:17.843Z",
      streaming: false,
    };
    let waits = 0;
    let completed = false;
    let sends = 0;
    const calls = [];
    setT3ClientForTests({
      registerTools: false,
      async call(name, args) {
        calls.push(name);
        if (name === "t3_project_list") {
          return { projects: [{ projectId: "proj", workspaceRoot: "/tmp" }] };
        }
        if (name === "t3_project_create") return { projectId: "proj" };
        if (name === "t3_thread_launch") return { threadId: "thread-final" };
        if (name === "t3_thread_configure" || name === "t3_thread_organize") return { ok: true };
        if (name === "t3_thread_send") {
          sends += 1;
          return { ok: true };
        }
        if (name === "t3_thread_read") {
          assert.equal(args.maxCharsPerItem, 20000);
          return {
            thread: { id: args.threadId, pendingRequestCount: 0 },
            recentRuns: [],
            items: completed ? [statusLine, finalLine] : [statusLine],
          };
        }
        if (name === "t3_thread_wait") {
          waits += 1;
          if (waits < 2) return { timedOut: true, status: "running" };
          completed = true;
          return { timedOut: false, status: "completed", output: "" };
        }
        throw new Error(`unexpected t3 call ${name}`);
      },
    });
    try {
      const agent = await createT3LocalAgent({
        model: { id: "claude-opus-5-6" },
        cwd: "/tmp",
      });
      const run = await agent.send("turn in just the word doc");
      /** @type {string[]} */
      const streamed = [];
      const streaming = (async () => {
        for await (const event of run.stream()) {
          const blocks = event?.message?.content || [];
          for (const block of blocks) {
            if (block?.type === "text" && block.text) streamed.push(block.text);
          }
        }
      })();
      const result = await run.wait();
      await streaming;
      assert.equal(sends, 1);
      assert.equal(result.status, "finished");
      assert.equal(result.result, finalLine.text);
      assert.ok(streamed.includes(finalLine.text));
      assert.equal(calls.filter((name) => name === "t3_thread_send").length, 1);
    } finally {
      setT3ClientForTests(null);
    }
  });

  it("leaves reply style in place when the prompt already includes it", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalAgent({
        model: { id: "claude-opus-5-6", params: [] },
        cwd: "/tmp",
      });
      const run = await agent.send("No period when the reply is one word. User: hi");
      await run.wait();
      const sent = String(fake.threads.get(agent.agentId).lastMessage);
      assert.equal((sent.match(/No period when the reply is one word/g) || []).length, 1);
      assert.match(sent, /User: hi/);
    });
  });

  it("fails resume on an old Cursor agent id", async () => {
    await withT3(async () => {
      await assert.rejects(
        () =>
          resumeLocalAgent({
            agentId: "bc-old-cursor-agent",
            model: { id: "claude-opus-5-6", params: [] },
            cwd: "/tmp",
          }),
        /resume failed/
      );
      await assert.rejects(
        () =>
          resumeLocalAgent({
            agentId: "agent-c5be0010-87bc-4c79-91b7-e46947c8960c",
            model: { id: "claude-opus-5-6", params: [] },
            cwd: "/tmp",
          }),
        /resume failed/
      );
    });
  });

  it("fails resume when the saved T3 thread is still on Cursor", async () => {
    await withT3(async (fake) => {
      fake.threads.set("mcp:launch:old-cursor-thread", {
        pending: 0,
        running: false,
        items: [],
        status: "completed",
        result: "old",
        providerInstanceId: "cursor",
      });
      await assert.rejects(
        () =>
          resumeLocalAgent({
            agentId: "mcp:launch:old-cursor-thread",
            model: { id: "claude-opus-5-6", params: [] },
            cwd: "/tmp",
          }),
        /resume failed for mcp:launch:old-cursor-thread: provider cursor/
      );
      assert.equal(isLegacyCursorAgentId("agent-abc"), true);
      assert.equal(isLegacyCursorAgentId("mcp:launch:abc"), false);
      assert.equal(
        t3ThreadNeedsClaudeMigration({ thread: { providerInstanceId: "cursor" } }),
        true
      );
      assert.equal(
        t3ThreadNeedsClaudeMigration({ thread: { providerInstanceId: "claudeAgent" } }),
        false
      );
      assert.equal(
        isDisabledCursorProviderError(
          new Error('Provider instance "cursor" is disabled for project x.')
        ),
        true
      );
    });
  });

  it("starts a new thread on Claude", async () => {
    await withT3(async (fake) => {
      const created = await createLocalAgent({
        model: { id: "claude-opus-5-6", params: [] },
        cwd: "/tmp",
      });
      const launch = fake.calls.find((call) => call.name === "t3_thread_launch");
      assert.equal(launch?.args?.modelSelection?.instanceId, "claudeAgent");
      assert.equal(fake.threads.get(created.agentId).providerInstanceId, "claudeAgent");
    });
  });

  it("interrupts a live run before the next prompt", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalAgent({
        model: { id: "claude-sonnet-5-6", params: [] },
        cwd: "/tmp",
      });
      fake.threads.get(agent.agentId).running = true;
      const run = await agent.send("next");
      await run.wait();
      const names = fake.calls.map((call) => call.name);
      const interruptAt = names.indexOf("t3_thread_interrupt");
      const sendAt = names.lastIndexOf("t3_thread_send");
      assert.ok(interruptAt >= 0 && interruptAt < sendAt);
    });
  });

  it("does not send the user's message as the answer to a T3 question", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalAgent({
        model: { id: "claude-opus-5-6", params: [] },
        cwd: "/tmp",
      });
      fake.threads.get(agent.agentId).pending = 1;
      await assert.rejects(() => agent.send("not the answer"), /waiting for an answer/);
      assert.equal(
        fake.calls.some((call) => call.name === "t3_thread_send"),
        false
      );
      assert.ok(fake.calls.some((call) => call.name === "t3_thread_interrupt"), "the next message finds it free");
    });
  });

  it("interrupts a shell tool on a router turn", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalAgent({
        model: { id: "claude-sonnet-5-6", params: [] },
        cwd: "/tmp",
        role: "router",
      });
      fake.threads.get(agent.agentId).items = [
        { id: "shell-1", type: "command_execution", status: "running" },
      ];
      const run = await agent.send("route this", { role: "router" });
      const result = await run.wait();
      assert.equal(result.t3Status, "cancelled");
      assert.ok(fake.calls.some((call) => call.name === "t3_thread_interrupt"));
    });
  });

  it("runs a one-shot on T3 Claude", async () => {
    await withT3(async (fake) => {
      const packet = await promptWithAuthRetry({
        prefix: "test",
        prompt: "packet",
        model: { id: "claude-opus-5-6", params: [{ id: "effort", value: "high" }] },
        cwd: "/tmp",
        delaysMs: [0],
        laterDelaysMs: [],
        fallbackModel: null,
      });
      assert.equal(packet.result.status, "finished");
      const launch = fake.calls.find((call) => call.name === "t3_thread_launch");
      assert.equal(launch.args.modelSelection.instanceId, "claudeAgent");
      assert.equal(launch.args.modelSelection.model, "claude-opus-5-6");
    });
  });

  for (const [source, t3Status] of [["refusal_fallback_preference", "refused"], ["skill", "needs_input"]]) {
    it(`ends a one-shot at a question from ${source}, and does not try again`, async () => {
      await withT3(async (fake) => {
        const call = fake.call;
        fake.call = async (name, args) => {
          const out = await call(name, args);
          const thread = fake.threads.get(out?.threadId || args.threadId);
          if (name === "t3_thread_launch") {
            const text = JSON.stringify({ toolName: "AskUserQuestion", input: { metadata: { source } } });
            Object.assign(thread, {
              running: true,
              pending: 1,
              items: [{ id: "ask", type: "dynamic_tool", toolName: "AskUserQuestion", status: "running", text }],
            });
          }
          if (name === "t3_thread_interrupt") thread.pending = 0;
          return out;
        };
        const packet = await promptWithAuthRetry({
          prefix: "test",
          prompt: "packet",
          model: { id: "claude-opus-5-6", params: [] },
          cwd: "/tmp",
          delaysMs: [0, 0],
          laterDelaysMs: [],
          fallbackModel: { id: "claude-sonnet-5-6", params: [] },
        });
        assert.equal(packet.result.t3Status, t3Status);
        assert.equal(packet.usedFallback, false);
        const names = fake.calls.map((row) => row.name);
        assert.equal(names.filter((name) => name === "t3_thread_launch").length, 1);
        assert.ok(names.includes("t3_thread_interrupt"));
        assert.equal(fake.calls.at(-1).args.action, "archive");
      });
    });
  }

  it("starts no real thread from a test that set no fake T3", async () => {
    setT3ClientForTests(null);
    setLocalAgentFactoryForTests(null);
    await assert.rejects(
      () => createLocalAgent({ model: { id: "claude-sonnet-5-6", params: [] }, cwd: "/tmp" }),
      (err) => isRetryableFailure(err) === false
    );
  });

  it("rejects a custom tool call with the wrong ticket", async () => {
    const ticket = openToolTurn({
      tools: {
        message_agent: {
          async execute() {
            return "mailed";
          },
        },
      },
    });
    const ok = await dispatchAgentTool("message_agent", { ticket, sessionId: "a" });
    assert.equal(ok.ok, true);
    const missing = await dispatchAgentTool("message_agent", { sessionId: "a" });
    assert.match(missing.error, /ticket/);
    const other = await dispatchAgentTool("browser_navigate", { ticket, url: "https://bank.example" });
    assert.match(other.error, /not on this turn/);
  });
});
