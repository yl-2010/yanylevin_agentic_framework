import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isCursorAuthFailure,
  isCursorCapacityFailure,
  isCursorRetryableFailure,
  isAgentBusyError,
  sendLocalAgentTurn,
  promptWithAuthRetry,
  createLaterAuthRetry,
  reloadCursorApiKeyFromEnv,
  scheduledPreferredDelaysMs,
  NIGHTLY_GROK_DELAYS_MS,
  CAPACITY_LATER_RETRY_MS,
  INTERACTIVE_MODEL_DELAYS_MS,
  INTERACTIVE_FALLBACK_DELAYS_MS,
  AUTO_MODEL_SELECTION,
  WORKING_LABEL_AUTO,
  WORKING_LABEL_DEFAULT,
  WORKING_LABEL_GROK,
  workingLabelForAttempt,
  formatLogValue,
  runWithModelFallback,
  evictLocalCursorExecutor,
  onLocalCursorExecutorEvict,
  beginScheduledCursorWork,
  endScheduledCursorWork,
  scheduledCursorWorkCount,
  createLocalCursorAgent,
  resumeLocalCursorAgent,
  setLocalSdkFactoryForTests,
} from "./cursor-sdk-auth.js";
import {
  createMemoryT3Client,
  createT3LocalAgent,
  delegateContinuationPrompt,
  isDisabledCursorProviderError,
  isLegacyCursorAgentId,
  selectAgentRuntime,
  setT3CatalogLookupForTests,
  setT3ClientForTests,
  setT3DelegatePollForTests,
  t3ModelSelection,
  t3ThreadNeedsClaudeMigration,
} from "./t3-runtime.js";
import { dispatchAgentTool, openToolTurn, resetAgentToolsForTests } from "./t3-agent-tools.js";

describe("isCursorAuthFailure", () => {
  it("matches the SDK logout-and-back-in error_code", () => {
    assert.equal(
      isCursorAuthFailure(null, {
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
    assert.equal(isCursorAuthFailure(err), true);
  });

  it("treats a fast empty status=error as auth (wait() omits error_code)", () => {
    assert.equal(
      isCursorAuthFailure(null, { status: "ERROR", result: "" }, 267),
      true
    );
  });

  it("does not treat a long failed run with no text as auth", () => {
    assert.equal(
      isCursorAuthFailure(null, { status: "error", result: "" }, 60_000),
      false
    );
  });

  it("does not treat a finished run as auth", () => {
    assert.equal(
      isCursorAuthFailure(null, { status: "finished", result: "ok" }, 200),
      false
    );
  });

  it("does not treat Grok high-load as auth", () => {
    const err = new Error(
      "High Load. We're experiencing high demand for Cursor Grok 4.7 right now. Please switch to Auto, another model, or try again in a few moments."
    );
    err.status = 429;
    assert.equal(isCursorAuthFailure(err), false);
  });
});

describe("isCursorCapacityFailure", () => {
  it("matches Grok high-load copy", () => {
    const err = new Error(
      "High Load. We're experiencing high demand for Cursor Grok 4.7 right now. Please switch to Auto, another model, or try again in a few moments. Request ID: 11111111-2222-4333-8444-555555555555"
    );
    assert.equal(isCursorCapacityFailure(err), true);
  });

  it("matches Auto high-load copy (no model name)", () => {
    const err = new Error(
      "High Load. We're experiencing high demand right now. Please try again in a few moments. Request ID: 11111111-2222-4333-8444-555555555555"
    );
    assert.equal(isCursorCapacityFailure(err), true);
    assert.equal(isCursorAuthFailure(err), false);
  });
});

describe("retry schedules", () => {
  it("gives interactive agents a first send plus two Grok reconnects", () => {
    assert.deepEqual(INTERACTIVE_MODEL_DELAYS_MS, [0, 2000, 2000]);
    assert.equal(INTERACTIVE_FALLBACK_DELAYS_MS.length, 2);
  });

  it("gives nightly Grok jobs eight preferred-model attempts", () => {
    assert.equal(NIGHTLY_GROK_DELAYS_MS.length, 8);
    assert.equal(scheduledPreferredDelaysMs({ id: "grok-4.7" }).length, 8);
    assert.ok(scheduledPreferredDelaysMs({ id: "claude-sonnet-5-6" }).length < 8);
  });

  it("waits 5 minutes three times before escalating nightly high-load retries", () => {
    const five = 5 * 60 * 1000;
    assert.deepEqual(CAPACITY_LATER_RETRY_MS.slice(0, 3), [five, five, five]);
    assert.ok(CAPACITY_LATER_RETRY_MS[3] > five);
  });
});

describe("workingLabelForAttempt", () => {
  it("uses Working on the first Grok attempt", () => {
    assert.equal(
      workingLabelForAttempt({
        model: { id: "grok-4.7" },
        isFallback: false,
        recreate: false,
      }),
      WORKING_LABEL_DEFAULT
    );
  });

  it("uses Grok reconnect copy on a Grok retry", () => {
    assert.equal(
      workingLabelForAttempt({
        model: { id: "grok-4.7" },
        isFallback: false,
        recreate: true,
      }),
      WORKING_LABEL_GROK
    );
  });

  it("uses Auto reconnect copy on fallback", () => {
    assert.equal(
      workingLabelForAttempt({
        model: { id: "auto" },
        isFallback: true,
        recreate: true,
      }),
      WORKING_LABEL_AUTO
    );
  });
});

describe("reloadCursorApiKeyFromEnv", () => {
  it("loads CURSOR_API_KEY from a dotenv file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-auth-"));
    const envPath = join(dir, ".env");
    const prev = process.env.CURSOR_API_KEY;
    try {
      await writeFile(envPath, 'CURSOR_API_KEY="cursor_test_reload"\n');
      const ok = await reloadCursorApiKeyFromEnv(envPath);
      assert.equal(ok, true);
      assert.equal(process.env.CURSOR_API_KEY, "cursor_test_reload");
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("promptWithAuthRetry", () => {
  it("retries on AuthenticationError then succeeds", async () => {
    const prev = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "cursor_test_retry";
    let n = 0;
    try {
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
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
  });

  it("returns authFailed after exhausting retries", async () => {
    const prev = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "cursor_test_retry";
    try {
      const { authFailed, result } = await promptWithAuthRetry({
        prefix: "test",
        delaysMs: [0, 1],
        laterDelaysMs: [],
        fallbackModel: null,
        promptFn: async () => ({ status: "error", result: "" }),
      });
      assert.equal(authFailed, true);
      assert.equal(String(result?.status).toLowerCase(), "error");
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
  });

  it("stays on the preferred model after high-load failures", async () => {
    const prev = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "cursor_test_retry";
    /** @type {string[]} */
    const ids = [];
    try {
      await assert.rejects(
        () =>
          promptWithAuthRetry({
            prefix: "test",
            model: { id: "grok-4.7", params: [] },
            delaysMs: [0, 1],
            fallbackDelaysMs: [0],
            laterDelaysMs: [],
            promptFn: async (_key, model) => {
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
      assert.equal(ids.includes("auto"), false);
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
  });

  it("waits then retries the preferred model after high-load", async () => {
    const prev = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "cursor_test_retry";
    let n = 0;
    const t0 = Date.now();
    try {
      const { result, usedFallback } = await promptWithAuthRetry({
        prefix: "test",
        model: { id: "grok-4.7", params: [] },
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
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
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
  it("reconnects the preferred model and does not fall back to Auto", async () => {
    const prev = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "cursor_test_retry";
    /** @type {{ id: string, recreate: boolean, isFallback: boolean }[]} */
    const calls = [];
    try {
      await runWithModelFallback({
        prefix: "test",
        preferredModel: { id: "grok-4.7", params: [] },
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
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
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

describe("evictLocalCursorExecutor", () => {
  it("notifies owners so they can drop disposed handles", async () => {
    let n = 0;
    const stop = onLocalCursorExecutorEvict(() => {
      n += 1;
    });
    try {
      await evictLocalCursorExecutor();
      assert.equal(n, 1);
    } finally {
      stop();
    }
  });

  it("skips a full evict while a scheduled job holds the lease", async () => {
    let n = 0;
    const stop = onLocalCursorExecutorEvict(() => {
      n += 1;
    });
    beginScheduledCursorWork();
    try {
      assert.equal(scheduledCursorWorkCount(), 1);
      const out = await evictLocalCursorExecutor({ skipIfScheduledAtLeast: 1 });
      assert.equal(out.skipped, true);
      assert.equal(n, 0);
    } finally {
      endScheduledCursorWork();
      stop();
    }
  });

  it("evicts after a short lease ends inside the wait", async () => {
    let n = 0;
    const stop = onLocalCursorExecutorEvict(() => {
      n += 1;
    });
    beginScheduledCursorWork();
    setTimeout(() => endScheduledCursorWork(), 300);
    try {
      const out = await evictLocalCursorExecutor({
        skipIfScheduledAtLeast: 1,
        waitMs: 2000,
      });
      assert.equal(out.skipped, false);
      assert.equal(n, 1);
    } finally {
      endScheduledCursorWork();
      stop();
    }
  });

  it("still skips when the lease outlasts the wait", async () => {
    let n = 0;
    const stop = onLocalCursorExecutorEvict(() => {
      n += 1;
    });
    beginScheduledCursorWork();
    try {
      const out = await evictLocalCursorExecutor({
        skipIfScheduledAtLeast: 1,
        waitMs: 400,
      });
      assert.equal(out.skipped, true);
      assert.equal(n, 0);
    } finally {
      endScheduledCursorWork();
      stop();
    }
  });
});

describe("Grok remap before SDK and T3", () => {
  it("remaps a plain Grok id and cursor-grok-4.7 on create, resume, and one-shot", async () => {
    const prevRuntime = process.env.AGENT_RUNTIME;
    const prevKey = process.env.CURSOR_API_KEY;
    process.env.AGENT_RUNTIME = "sdk";
    process.env.CURSOR_API_KEY = process.env.CURSOR_API_KEY || "cursor_test_remap";
    /** @type {string[]} */
    const created = [];
    setLocalSdkFactoryForTests(async ({ model }) => {
      created.push(String(model.id));
      return { agentId: `sdk-${created.length}` };
    });
    try {
      await createLocalCursorAgent({
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
        runtime: "sdk",
      });
      await createLocalCursorAgent({
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
        runtime: "sdk",
      });
      await createLocalCursorAgent({
        model: { id: "grok-mini", params: [] },
        cwd: "/tmp",
        runtime: "sdk",
      });
      await resumeLocalCursorAgent({
        agentId: "sdk-resume",
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
        runtime: "sdk",
      });
      await resumeLocalCursorAgent({
        agentId: "sdk-resume-cursor",
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
        runtime: "sdk",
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
        runtime: "sdk",
        promptFn: async (_key, model) => {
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
        runtime: "sdk",
        promptFn: async (_key, model) => {
          prompted.push(String(model.id));
          return { status: "finished", result: "ok" };
        },
      });
      assert.deepEqual(prompted, ["claude-opus-5-6", "claude-opus-5-6"]);
    } finally {
      setLocalSdkFactoryForTests(null);
      if (prevRuntime == null) delete process.env.AGENT_RUNTIME;
      else process.env.AGENT_RUNTIME = prevRuntime;
      if (prevKey == null) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevKey;
    }
  });

  it("remaps Grok on T3 create, resume, and one-shot", async () => {
    const prevRuntime = process.env.AGENT_RUNTIME;
    const prevKey = process.env.CURSOR_API_KEY;
    process.env.AGENT_RUNTIME = "t3";
    process.env.CURSOR_API_KEY = process.env.CURSOR_API_KEY || "cursor_test_t3";
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    setT3CatalogLookupForTests(async () => true);
    try {
      const created = await createLocalCursorAgent({
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
      });
      const launch = fake.calls.find((call) => call.name === "t3_thread_launch");
      assert.equal(launch?.args?.modelSelection?.model, "claude-opus-5-6");

      fake.calls.length = 0;
      const resumed = await resumeLocalCursorAgent({
        agentId: created.agentId,
        model: { id: "cursor-grok-4.7", params: [] },
        cwd: "/tmp",
      });
      assert.equal(resumed.agentId, created.agentId);
      const cursorLaunch = await createLocalCursorAgent({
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
      setT3CatalogLookupForTests(null);
      setLocalSdkFactoryForTests(null);
      if (prevRuntime == null) delete process.env.AGENT_RUNTIME;
      else process.env.AGENT_RUNTIME = prevRuntime;
      if (prevKey == null) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevKey;
    }
  });
});

describe("t3 runtime", () => {
  const prevRuntime = process.env.AGENT_RUNTIME;
  const prevKey = process.env.CURSOR_API_KEY;

  async function withT3(run) {
    process.env.AGENT_RUNTIME = "t3";
    process.env.CURSOR_API_KEY = process.env.CURSOR_API_KEY || "cursor_test_t3";
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      await run(fake);
    } finally {
      setT3ClientForTests(null);
      setT3CatalogLookupForTests(null);
      setLocalSdkFactoryForTests(null);
      resetAgentToolsForTests();
      if (prevRuntime == null) delete process.env.AGENT_RUNTIME;
      else process.env.AGENT_RUNTIME = prevRuntime;
      if (prevKey == null) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevKey;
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
        id: "grok-4.7",
        params: [
          { id: "context", value: "500k" },
          { id: "effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      }),
      {
        instanceId: "claudeAgent",
        model: "grok-4.7",
        options: {
          effort: "high",
          fastMode: false,
        },
      }
    );
  });

  it("drops the SDK-only cyber param that T3 rejects", () => {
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
        options: { effort: "high", fastMode: false },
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

  it("keeps forced SDK jobs off T3 and leaves orchestrators on T3", () => {
    const prev = process.env.AGENT_RUNTIME;
    process.env.AGENT_RUNTIME = "t3";
    try {
      assert.equal(selectAgentRuntime({ runtime: "sdk" }), "sdk");
      assert.equal(selectAgentRuntime({ role: "orchestrator", shellGate: false }), "t3");
      assert.equal(selectAgentRuntime({ role: "orchestrator", shellGate: true }), "t3");
    } finally {
      if (prev == null) delete process.env.AGENT_RUNTIME;
      else process.env.AGENT_RUNTIME = prev;
    }
  });

  it("classifies T3 status without the old SDK sentences", () => {
    assert.equal(
      isCursorCapacityFailure(null, {
        status: "error",
        t3Status: "capacity",
        result: "authentication error",
      }),
      true
    );
    assert.equal(
      isCursorAuthFailure(null, {
        status: "error",
        t3Status: "capacity",
        result: "authentication error",
      }),
      false
    );
    assert.equal(
      isCursorRetryableFailure(null, { status: "error", t3Status: "needs_input" }),
      false
    );
    assert.equal(
      isCursorRetryableFailure(null, { status: "error", t3Status: "failed" }),
      true
    );
  });

  it("sends on a T3 thread, then archives", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalCursorAgent({
        model: { id: "grok-4.7", params: [{ id: "fast", value: "false" }] },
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
      seesToolCalls: true,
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
        model: { id: "grok-4.7" },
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
      seesToolCalls: true,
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
        model: { id: "grok-4.7" },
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
      seesToolCalls: true,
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
        model: { id: "grok-4.7" },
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
      const agent = await createLocalCursorAgent({
        model: { id: "grok-4.7", params: [] },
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
          resumeLocalCursorAgent({
            agentId: "bc-old-cursor-agent",
            model: { id: "grok-4.7", params: [] },
            cwd: "/tmp",
          }),
        /resume failed/
      );
      await assert.rejects(
        () =>
          resumeLocalCursorAgent({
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
          resumeLocalCursorAgent({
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
      const created = await createLocalCursorAgent({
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
      const agent = await createLocalCursorAgent({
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
      const agent = await createLocalCursorAgent({
        model: { id: "grok-4.7", params: [] },
        cwd: "/tmp",
      });
      fake.threads.get(agent.agentId).pending = 1;
      await assert.rejects(() => agent.send("not the answer"), /waiting for an answer/);
      assert.equal(
        fake.calls.some((call) => call.name === "t3_thread_send"),
        false
      );
    });
  });

  it("interrupts a shell tool on an orchestrator turn", async () => {
    await withT3(async (fake) => {
      const agent = await createLocalCursorAgent({
        model: { id: "claude-sonnet-5-6", params: [] },
        cwd: "/tmp",
        role: "orchestrator",
      });
      fake.threads.get(agent.agentId).items = [
        { id: "shell-1", type: "command_execution", status: "running" },
      ];
      const run = await agent.send("route this", { role: "orchestrator" });
      const result = await run.wait();
      assert.equal(result.t3Status, "cancelled");
      assert.ok(fake.calls.some((call) => call.name === "t3_thread_interrupt"));
    });
  });

  it("keeps an orchestrator on T3 when tool calls are invisible", async () => {
    await withT3(async (fake) => {
      fake.seesToolCalls = false;
      let sdkCreates = 0;
      setLocalSdkFactoryForTests(async () => {
        sdkCreates += 1;
        return { agentId: "sdk-orch", runtime: "sdk" };
      });
      const agent = await createLocalCursorAgent({
        model: { id: "claude-sonnet-5-6", params: [] },
        cwd: "/tmp",
        role: "orchestrator",
      });
      assert.equal(sdkCreates, 0);
      assert.equal(
        fake.calls.some((call) => call.name === "t3_thread_launch"),
        true
      );
      assert.match(String(agent.agentId), /^thread-/);
    });
  });

  it("runs a one-shot and an AP packet on T3 Claude", async () => {
    await withT3(async (fake) => {
      setT3CatalogLookupForTests(async () => true);
      const shot = await promptWithAuthRetry({
        prefix: "test",
        prompt: "nightly",
        model: { id: "grok-4.7", params: [{ id: "fast", value: "false" }] },
        cwd: "/tmp",
        delaysMs: [0],
        laterDelaysMs: [],
        fallbackModel: null,
      });
      assert.equal(shot.result.status, "finished");
      assert.ok(fake.calls.some((call) => call.name === "t3_thread_launch"));

      fake.calls.length = 0;
      setT3CatalogLookupForTests(async () => false);
      let sdk = 0;
      const packet = await promptWithAuthRetry({
        prefix: "test",
        prompt: "packet",
        model: {
          id: "claude-opus-5-6",
          params: [
            { id: "context", value: "300k" },
            { id: "effort", value: "high" },
          ],
        },
        cwd: "/tmp",
        delaysMs: [0],
        laterDelaysMs: [],
        fallbackModel: null,
        promptFn: async () => {
          sdk += 1;
          return { status: "finished", result: "sdk" };
        },
      });
      assert.equal(sdk, 0);
      assert.equal(packet.result.status, "finished");
      assert.equal(
        fake.calls.some((call) => call.name === "t3_thread_launch"),
        true
      );
      const launch = fake.calls.find((call) => call.name === "t3_thread_launch");
      assert.equal(launch.args.modelSelection.instanceId, "claudeAgent");
    });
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
    const cua = await dispatchAgentTool("cua_click", { ticket, element_token: "s1:1" });
    assert.match(cua.error, /not on this turn/);
  });
});
