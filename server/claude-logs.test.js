import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { projectOf, projectRepo, promptText, readNewUsage } from "./claude-logs.js";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-logs-"));
  await mkdir(join(root, "proj"), { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const route = (provider = "anthropic", credential = "login") => ({ type: "api-request-route", provider, credential });
const said = (id, text) => ({ type: "user", promptId: id, timestamp: "2030-01-01T00:00:00Z", message: { content: text } });
const call = (id, output, more = {}) => ({
  type: "assistant",
  timestamp: "2030-01-01T00:00:05Z",
  cwd: "/nowhere/demo",
  entrypoint: "cli",
  message: {
    id,
    model: "claude-opus-5-6",
    usage: {
      input_tokens: 2, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_1h_input_tokens: 20, ephemeral_5m_input_tokens: 10 },
    },
  },
  ...more,
});
const text = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

async function read(marks = {}, account = "me") {
  const rows = [];
  const done = await readNewUsage({ marks, account, root, send: async (part) => void rows.push(...part) });
  return { rows, marks, ...done, calls: rows.filter((row) => row.t === "call") };
}

test("counts a message once however many lines it takes, with the last count", async () => {
  await writeFile(join(root, "proj/s1.jsonl"), text([route(), said("p1", "hello"), call("m1", 1), call("m1", 50)]));
  const { rows, calls } = await read();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    { out: calls[0].out, w5: calls[0].w5, w1: calls[0].w1, read: calls[0].read, prompt: calls[0].prompt, session: calls[0].session },
    { out: 50, w5: 10, w1: 20, read: 100, prompt: "p1", session: "s1" }
  );
  assert.equal(rows.find((row) => row.t === "prompt").text, "hello");
});

test("leaves out what did not run on the plan", async () => {
  await writeFile(
    join(root, "proj/s1.jsonl"),
    text([route("anthropic", "api-key"), call("a", 1), route("bedrock", "aws"), call("b", 1), route(), call("c", 1)])
  );
  await writeFile(join(root, "proj/s2.jsonl"), text([{ type: "session-owner", accountUuid: "someone-else" }, route(), call("d", 1)]));
  const { calls, skipped } = await read();
  assert.deepEqual(calls.map((row) => row.id), ["c"]);
  assert.equal(skipped, 3);
});

test("a subagent's file takes its chat's credential and counts under that chat", async () => {
  await mkdir(join(root, "proj/s1/subagents"), { recursive: true });
  await mkdir(join(root, "proj/s2/subagents"), { recursive: true });
  await writeFile(join(root, "proj/s1.jsonl"), text([route(), call("m1", 1)]));
  await writeFile(join(root, "proj/s2.jsonl"), text([route("anthropic", "api-key"), call("m2", 1)]));
  await writeFile(join(root, "proj/s1/subagents/agent-1.jsonl"), text([call("x1", 1, { isSidechain: true })]));
  await writeFile(join(root, "proj/s2/subagents/agent-1.jsonl"), text([call("x2", 1, { isSidechain: true })]));
  const { calls } = await read();
  assert.deepEqual(calls.map((row) => [row.id, row.session, !!row.sub]), [["m1", "s1", false], ["x1", "s1", true]]);
});

test("a call that compacts a chat is in a file of its own, and counts under the prompt it came in", async () => {
  await mkdir(join(root, "proj/s1/subagents/model-calls"), { recursive: true });
  await writeFile(join(root, "proj/s1.jsonl"), text([route(), said("p1", "one"), call("m1", 1), said("p2", "two"), call("m2", 1)]));
  const line = (attachment) => ({ type: "attachment", isSidechain: true, timestamp: "2030-01-01T00:00:06Z", cwd: "/nowhere/demo", entrypoint: "cli", attachment: { type: "model_call", source: "compact", ...attachment } });
  const compact = (prompt, id, came) => [
    line({ sent: { model: "claude-opus-5-6", output_config: { effort: "high" } } }),
    { ...said(prompt, "Summarize."), isMeta: true, isSidechain: true },
    line({ came: { requestId: id, usage: call("", 50).message.usage, ...came } }),
  ];
  await writeFile(
    join(root, "proj/s1/subagents/model-calls/calls.jsonl.record"),
    text([...compact("p1", "r1"), ...compact("p2", "r2"), ...compact("p2", "r3", { usage: undefined })])
  );
  const { calls, rows, marks } = await read();
  const { id, session, prompt, by, model, effort, out, w5, w1, read: cached } = calls.find((row) => row.id === "r2");
  assert.deepEqual({ id, session, prompt, by, model, effort, out, w5, w1, cached }, { id: "r2", session: "s1", prompt: "p2", by: undefined, model: "claude-opus-5-6", effort: "high", out: 50, w5: 10, w1: 20, cached: 100 });
  assert.deepEqual(calls.map((row) => row.id), ["m1", "m2", "r1", "r2"]);
  assert.equal(rows.filter((row) => row.t === "prompt").length, 2);
  assert.equal((await read(marks)).calls.length, 0);
});

test("a second pass reads only what is new and waits for a half-written line", async () => {
  const path = join(root, "proj/s1.jsonl");
  await writeFile(path, text([route(), call("m1", 1)]));
  const marks = {};
  assert.equal((await read(marks)).calls.length, 1);
  assert.equal((await read(marks)).calls.length, 0);
  const line = text([call("m2", 7)]);
  await appendFile(path, line.slice(0, 40));
  assert.equal((await read(marks)).calls.length, 0);
  await appendFile(path, line.slice(40));
  assert.deepEqual((await read(marks)).calls.map((row) => row.id), ["m2"]);
});

test("rows that could not be sent are read again", async () => {
  await writeFile(join(root, "proj/s1.jsonl"), text([route(), call("m1", 1)]));
  const marks = {};
  await assert.rejects(readNewUsage({ marks, root, send: async () => { throw new Error("down"); } }), /down/);
  assert.equal((await read(marks)).calls.length, 1);
});

test("a name the person gave a chat beats the automatic one", async () => {
  await writeFile(
    join(root, "proj/s1.jsonl"),
    text([{ type: "ai-title", aiTitle: "Auto" }, { type: "custom-title", customTitle: "Mine" }, { type: "ai-title", aiTitle: "Auto two" }])
  );
  assert.deepEqual((await read()).rows, [{ t: "session", id: "s1", title: "Mine" }]);
});

test("no logs at all is not an error", async () => {
  await rm(root, { recursive: true });
  assert.deepEqual((await read()).rows, []);
});

test("tool results, notices and summaries are not prompts", () => {
  assert.equal(promptText(said("p", "  do it ")), "do it");
  assert.equal(promptText(said("p", [{ type: "tool_result", content: "x" }])), "");
  assert.equal(promptText(said("p", "<task-notification>done</task-notification>")), "");
  assert.equal(promptText({ ...said("p", "x"), isMeta: true }), "");
});

test("a worktree or scratch copy counts as its repo", () => {
  assert.equal(projectOf("/Users/someone/.t3/worktrees/demo/t3code-1", "/Users/someone"), "demo");
  assert.equal(projectOf("/Users/someone", "/Users/someone"), "Home folder");
  assert.equal(projectOf("/Users/someone/github/gone-repo/src", "/Users/someone"), "gone-repo");
  assert.equal(projectOf(""), "Other");
  const scratch = "/private/tmp/claude-501/-Users-someone--t3-worktrees-my-site-t3-0b32faac-9870de2fa9ceec9e/some-session/scratchpad";
  assert.equal(projectOf(scratch, "/Users/someone"), "my-site");
});

test("a scratch folder is not a project, even with a repo in it", async () => {
  assert.equal(projectOf("/private/tmp/control-1", "/Users/someone"), "temp");
  assert.equal(projectOf("/Users/someone/.t3-agent/scratch/ping", "/Users/someone"), "temp");
  assert.equal(projectOf("/Users/someone/.t3/scratch/2030-01-10-a-chat", "/Users/someone"), "temp");
  assert.equal(projectOf("/Users/someone/Documents/Class notes", "/Users/someone"), "Class notes");
  await mkdir(join(root, "trial/.git"), { recursive: true });
  assert.equal(projectOf(join(root, "trial")), "temp");
});

test("names the repo from a path written with dashes", () => {
  const home = "/Users/sam";
  const repo = `${home}/github/my-site`;
  const known = new Set([`${home}/github`, repo, `${repo}/.git`, `${repo}/data`, `${repo}/data/study`]);
  const name = "Users-sam-github-my-site-data-study-abcdefabcdefabcdefabcd";
  assert.equal(projectRepo(name, home, (path) => known.has(path)), "my-site");
  assert.equal(projectRepo("var-folders-tmp", home, () => false), "temp");
});

test("a session that another one's shell started names it, and a compacted one does not", async () => {
  const from = (id, via) => ({ type: "derived-from", v: 1, sessions: [{ type: "claude_code_session", id, via }] });
  await writeFile(join(root, "proj/s1.jsonl"), text([from("s0", "subprocess"), route(), call("m1", 1)]));
  await writeFile(join(root, "proj/s2.jsonl"), text([route(), from("s2", "compact"), call("m2", 1)]));
  const { rows } = await read();
  assert.deepEqual(rows.filter((row) => row.t === "start"), [{ t: "start", id: "s1", by: "s0" }]);
});

test("a prompt also gives who wrote it, once, and a summary under the same id does not replace it", async () => {
  const typed = (id, content) => ({ ...said(id, content), entrypoint: "t3-code" });
  await writeFile(
    join(root, "proj/s1.jsonl"),
    text([
      typed("p1", `hello${"!".repeat(3000)}`),
      typed("p1", "This session is being continued from a previous conversation that ran out of context."),
      typed("p1", "[Request interrupted by user]"),
      typed("p2", "<task-notification><summary>Build finished</summary></task-notification>"),
    ])
  );
  const { rows } = await read();
  const parts = rows.filter((row) => row.t === "parts");
  assert.deepEqual(parts.map((row) => [row.id, row.by, row.said.length, row.title]), [["p1", "person", 3005, undefined], ["p2", "system", 0, "Build finished"]]);
  assert.deepEqual(rows.filter((row) => row.t === "prompt").map((row) => [row.id, row.text.length]), [["p1", 2000]]);
});
