import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(join(tmpdir(), "subagent-limits-"));
process.env.SUBAGENT_LIMITS_DIR = DIR;
const { readSubagentLimits, REPORT_LINE, saveSubagentLimits, subagentHookOutput } = await import("./subagent-limits.js");
const { createMemoryT3Client, createT3LocalAgent, setT3ClientForTests } = await import("./t3-runtime.js");

after(() => rmSync(DIR, { recursive: true, force: true }));

const SCRIPT = fileURLToPath(new URL("./subagent-limits.js", import.meta.url));
const SPEC = { id: "claude-haiku-5-5", params: [{ id: "effort", value: "medium" }] };

/** Run the script the way Claude Code does. */
function hook(threadId, input) {
  const out = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, T3CODE_THREAD_ID: threadId },
  });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout ? JSON.parse(out.stdout).hookSpecificOutput : null;
}

describe("limits a subagent inherits", () => {
  it("gives a subagent the limits of its thread's latest turn, and only that thread's", () => {
    saveSubagentLimits("mcp:launch:a", "LIMITS ONE");
    saveSubagentLimits("mcp:launch:a", "LIMITS TWO");
    const start = { hook_event_name: "SubagentStart", agent_type: "general-purpose" };
    assert.equal(hook("mcp:launch:a", start).additionalContext, "LIMITS TWO");
    assert.equal(hook("mcp:launch:other", start), null);
    assert.equal(hook("", start), null);
  });

  it("keeps the last limits when a turn has none to save", () => {
    saveSubagentLimits("t-keep", "KEEP");
    saveSubagentLimits("t-keep", undefined);
    assert.equal(readSubagentLimits("t-keep"), "KEEP");
  });

  it("adds them to a task for another thread and leaves the picked model alone", () => {
    saveSubagentLimits("t-del", "LIMITS");
    const target = { model: "claude-fable-5-2", options: { effort: "max" } };
    const out = hook("t-del", {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: { task: "Look it up", target, mode: "async" },
    });
    assert.match(out.updatedInput.task, /^Look it up\n\nLIMITS\n/);
    assert.deepEqual(out.updatedInput.target, target);
    assert.equal(out.updatedInput.mode, "async");
    const many = subagentHookOutput(
      {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__t3-code__create_threads",
        tool_input: { threads: [{ prompt: "a" }, { prompt: "b" }] },
      },
      "LIMITS"
    );
    for (const row of many.hookSpecificOutput.updatedInput.threads) assert.match(row.prompt, /LIMITS/);
  });

  it("calls only a delegate a subagent, and gives the others the same limits", () => {
    const limits = `${REPORT_LINE}\nLIMITS`;
    const text = (tool, input, field) =>
      subagentHookOutput({ hook_event_name: "PreToolUse", tool_name: `mcp__t3-code__${tool}`, tool_input: input }, limits)
        .hookSpecificOutput.updatedInput[field];
    assert.match(text("delegate_task", { task: "a" }, "task"), /^a\n\nYou are a subagent of .*report to the agent that started you.*\nLIMITS\n/);
    const others = [
      text("t3_thread_launch", { message: "a" }, "message"),
      text("schedule_task", { prompt: "a" }, "prompt"),
      text("create_threads", { threads: [{ prompt: "a" }] }, "threads")[0].prompt,
    ];
    for (const other of others) {
      assert.match(other, /A Personal Agent thread started this one\..*Do not post in a chat or message anyone.*\nLIMITS\n/);
      assert.doesNotMatch(other, /You are a subagent|report to/);
    }
  });

  it("says which thread scheduled a task, because T3 Code does not", () => {
    saveSubagentLimits("t-plan", "LIMITS");
    const out = hook("t-plan", {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__t3-code__schedule_task",
      tool_input: { prompt: "Check later" },
    });
    assert.match(out.updatedInput.prompt, /^\[For T3 thread "t-plan" at \d{4}-[^\]]+Z\]\n\nCheck later\n\nLIMITS\n/);
  });

  it("never touches an Agent call, so any model can be picked", () => {
    const input = { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "x", model: "fable" } };
    assert.equal(subagentHookOutput(input, "LIMITS"), null);
  });

  it("is saved for the thread before the turn is sent", async () => {
    const fake = createMemoryT3Client({ cwd: "/tmp" });
    setT3ClientForTests(fake);
    try {
      const agent = await createT3LocalAgent({ model: SPEC, cwd: "/tmp" });
      let savedAtSend = "";
      const call = fake.call;
      fake.call = async (name, args) => {
        if (name === "t3_thread_send") savedAtSend = readSubagentLimits(String(args.threadId));
        return call.call(fake, name, args);
      };
      const run = await agent.send("hi", { model: SPEC, subagentLimits: "FOR THIS PERSON" });
      await run.wait();
      assert.equal(savedAtSend, "FOR THIS PERSON");
    } finally {
      setT3ClientForTests(null);
    }
  });
});

describe("the hook setting", () => {
  // The public copy of this repo has no .claude/settings.json.
  let settings = null;
  try {
    settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  it("runs this script for every subagent and every T3 tool that starts a thread", { skip: !settings }, () => {
    const [start] = settings.hooks.SubagentStart;
    assert.equal(start.matcher, undefined);
    assert.match(start.hooks[0].command, /server\/subagent-limits\.js$/);
    const [pre] = settings.hooks.PreToolUse;
    for (const tool of ["delegate_task", "t3_thread_launch", "create_threads", "schedule_task"]) {
      assert.match(`mcp__t3-code__${tool}`, new RegExp(`^(?:${pre.matcher})$`));
    }
    assert.doesNotMatch("Agent", new RegExp(`^(?:${pre.matcher})$`));
  });
});
