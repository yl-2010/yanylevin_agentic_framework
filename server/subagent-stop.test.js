import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runningUnder, stopHookOutput } from "./subagent-stop.js";

const ROOT = mkdtempSync(join(tmpdir(), "subagent-stop-"));
const DIR = join(ROOT, "session", "subagents");
mkdirSync(DIR, { recursive: true });
after(() => rmSync(ROOT, { recursive: true, force: true }));

const TOOL = { type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use" }] } };
const DONE = { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } };
const STOPPED = { type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } };

function agent(id, parentAgentId, ...rows) {
  writeFileSync(join(DIR, `agent-${id}.meta.json`), JSON.stringify({ description: `job ${id}`, parentAgentId }));
  if (rows.length) writeFileSync(join(DIR, `agent-${id}.jsonl`), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}
agent("top", undefined, TOOL, STOPPED);
agent("busy", "top", TOOL);
agent("done", "top", TOOL, DONE);
agent("deep", "done", TOOL, { type: "attachment" });
agent("new", "busy");
agent("killed", "top", TOOL, STOPPED, { type: "attachment" });
agent("other", undefined, TOOL);

const input = {
  hook_event_name: "PostToolUse",
  tool_name: "TaskStop",
  transcript_path: join(ROOT, "session.jsonl"),
  tool_input: { task_id: "top" },
};

describe("subagents left after a stop", () => {
  it("finds those still at work, at any depth", () => {
    assert.deepEqual(runningUnder(DIR, "top").map((row) => row.id).sort(), ["busy", "deep", "new"]);
    assert.deepEqual(runningUnder(DIR, "other"), []);
  });

  it("tells the agent, and says nothing when none are left", () => {
    const text = stopHookOutput(input).hookSpecificOutput.additionalContext;
    assert.match(text, /busy \(job busy\)/);
    assert.doesNotMatch(text, /job killed|job other|job done/);
    assert.equal(stopHookOutput({ ...input, tool_input: { task_id: "other" } }), null);
    assert.equal(stopHookOutput({ ...input, transcript_path: join(ROOT, "gone.jsonl") }), null);
    assert.equal(stopHookOutput({ ...input, tool_name: "Bash" }), null);
  });

  it("works as the hook command", () => {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL("./subagent-stop.js", import.meta.url))], {
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    assert.equal(run.status, 0);
    assert.equal(JSON.parse(run.stdout).hookSpecificOutput.hookEventName, "PostToolUse");
  });
});
