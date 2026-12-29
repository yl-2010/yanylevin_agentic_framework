/**
 * Before 2026-12-22 a router was called an orchestrator, and the thread it
 * starts a subagent. What was saved or opened under those names still works.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { routerToolAllowed } from "./agent-mail.js";
import { loadRouterIndex, readRouter, writeRouter } from "./agent-routers.js";
import { chatIndexPath, listChatHistory, loadChatHistory, parseChatHistoryMeta, persistChatHistory } from "./home-chat-history.js";
import { findUnansweredChannelThreads } from "./personal-agent.js";
import { dispatchAgentTool, openToolTurn, resetAgentToolsForTests, toolNamesForTicket } from "./t3-agent-tools.js";
import { createVoiceDesk, wavFromPcm } from "./voice-agent.js";

const EMAIL = "someone@example.com";
const ROUTER = "aaaaaaaa-0000-4000-8000-000000000001";
const THREAD = "aaaaaaaa-0000-4000-8000-000000000002";
const VOICE = "aaaaaaaa-0000-4000-8000-000000000003";
const PLAIN = "aaaaaaaa-0000-4000-8000-000000000004";
const realHome = process.env.HOME;
let base = "";
let root = "";
let dir = "";

function save(id, header, body = "@agent hi") {
  const at = new Date(Date.now() - 60_000).toISOString();
  const text = [
    "# Personal Agent chat", `session: ${id}`, `email: ${EMAIL}`, `started: ${at}`, `updated: ${at}`,
    ...header, "", `## User — ${at}`, body, "",
  ].join("\n");
  return writeFile(join(dir, `${id}.md`), text);
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "router-names-"));
  process.env.HOME = join(base, "home-dir");
  // Looks like CloudStorage, so the list index on disk is used.
  root = join(base, "Library", "CloudStorage", "OneDrive-Test");
  dir = join(root, "home", EMAIL, ".chat-history");
  await mkdir(dir, { recursive: true });
  await save(ROUTER, [
    "title: Orchestrator: Example (Teams)", "visibility: showing", "role: orchestrator",
    "orchestratorKey: teams:19:abc@thread.v2:agent", `children: ${THREAD}`,
  ]);
  await save(THREAD, [
    "title: Subagent: Cafe hunt", "visibility: showing", "role: subagent", `parentSession: ${ROUTER}`,
    'channelOrigin: {"kind":"tiktok","origin":{"chat":"Example","chatId":"1","to":"1"}}',
  ]);
  await save(VOICE, ["title: Voice orchestrator: Calc", "visibility: showing", "role: orchestrator", "voice: orchestrator"]);
  await save(PLAIN, ["title: Router: Wi-Fi Setup", "visibility: showing"], "my config says\nrole: router\nvoice: router\nthreads: x");
});

after(async () => {
  resetAgentToolsForTests();
  process.env.HOME = realHome;
  await rm(base, { recursive: true, force: true });
});

describe("chats saved with the old names", () => {
  it("load as a router and its thread", async () => {
    const router = await loadChatHistory({ email: EMAIL, sessionId: ROUTER, root });
    assert.equal(router.role, "router");
    assert.equal(router.routerKey, "teams:19:abc@thread.v2:agent");
    assert.deepEqual(router.threads, [THREAD]);
    assert.equal(router.title, "Router: Example (Teams)");
    const thread = await loadChatHistory({ email: EMAIL, sessionId: THREAD, root });
    assert.equal(thread.role, "thread");
    assert.equal(thread.routerSession, ROUTER);
    assert.equal(thread.title, "Thread: Cafe hunt");
    const voice = await loadChatHistory({ email: EMAIL, sessionId: VOICE, root });
    assert.deepEqual([voice.role, voice.voice, voice.title], ["router", "router", "Voice router: Calc"]);
    assert.equal(parseChatHistoryMeta("voice: subagent\n\n## User\nhi").voice, "thread");
  });

  it("list the thread, hide the routers, and leave a chat about a Wi-Fi router alone", async () => {
    const rows = await listChatHistory({ email: EMAIL, root });
    assert.deepEqual(rows.map((row) => row.title).sort(), ["Router: Wi-Fi Setup", "Thread: Cafe hunt"]);
  });

  it("are found when their mention was never answered", async () => {
    const hits = await findUnansweredChannelThreads({ dirs: [{ dir, email: EMAIL, workspace: "" }] });
    assert.deepEqual(hits.map((hit) => hit.sessionId), [THREAD]);
  });

  it("keep everything and get the new names on the next save", async () => {
    for (const sessionId of [ROUTER, THREAD]) {
      await persistChatHistory({ email: EMAIL, sessionId, root, messages: [{ role: "user", content: "again" }] });
    }
    const router = await readFile(join(dir, `${ROUTER}.md`), "utf8");
    assert.match(router, /^role: router$/m);
    assert.match(router, /^routerKey: teams:19:abc@thread\.v2:agent$/m);
    assert.match(router, new RegExp(`^threads: ${THREAD}$`, "m"));
    const thread = await readFile(join(dir, `${THREAD}.md`), "utf8");
    assert.match(thread, /^role: thread$/m);
    assert.match(thread, new RegExp(`^routerSession: ${ROUTER}$`, "m"));
    assert.doesNotMatch(router + thread, /orchestrator|subagent|^parentSession|^children/im);
  });
});

describe("the chat list index with the old names", () => {
  it("is used as it is, without reading each chat again", async () => {
    const other = "another@example.com";
    const folder = join(root, "home", other, ".chat-history");
    await mkdir(folder, { recursive: true });
    const row = { visibility: "showing", ephemeral: false, updated: new Date().toISOString(), origin: "", channelKind: "tiktok", groupName: null };
    const files = {};
    // The files are empty, so a title can only come from the index.
    for (const [id, more] of [
      [ROUTER, { title: "Orchestrator: Example", role: "orchestrator", voice: "", parentSession: "" }],
      [THREAD, { title: "Subagent: From the index", role: "subagent", voice: "", parentSession: ROUTER }],
    ]) {
      const path = join(folder, `${id}.md`);
      await writeFile(path, "");
      const { mtimeMs, size } = await stat(path);
      files[id] = { mtimeMs, size, row: { ...row, sessionId: id, mtimeMs, ...more } };
    }
    const index = chatIndexPath(folder);
    await mkdir(join(index, ".."), { recursive: true });
    await writeFile(index, JSON.stringify({ files }));
    const rows = await listChatHistory({ email: other, root });
    assert.deepEqual(rows.map((item) => item.title), ["Thread: From the index"]);
  });
});

describe("a voice desk saved with the old name", () => {
  it("goes on with the same router", async () => {
    process.env.VOICE_RECORDINGS_DIR = join(base, "voice");
    try {
      const folder = join(base, "voice", EMAIL);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "desk.json"), JSON.stringify({ orchestratorId: VOICE, replies: [] }));
      const asked = [];
      const desk = createVoiceDesk({
        now: () => Date.now(),
        transcribe: async () => "hi",
        route: async (info) => (asked.push(info.routerId), { spoken: "", summary: "", routerId: info.routerId }),
        speak: async () => ({ pcm: Buffer.alloc(320), sampleRate: 24000 }),
      });
      await desk.recording({ email: EMAIL, bytes: wavFromPcm(Buffer.alloc(3200, 1), 16000), mime: "audio/wav" });
      const saved = async () => JSON.parse(await readFile(join(folder, "desk.json"), "utf8")).routers?.sonnet;
      for (let i = 0; i < 100 && (await saved().catch(() => "")) !== VOICE; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(asked, [VOICE]);
      assert.equal(await saved(), VOICE);
    } finally {
      delete process.env.VOICE_RECORDINGS_DIR;
    }
  });
});

describe("the list of routers", () => {
  it("reads orchestrators.json until routers.json exists, and never changes it", async () => {
    const folder = join(base, "mentions");
    await mkdir(folder);
    const path = join(folder, "routers.json");
    const old = JSON.stringify({ "teams:a:agent": { sessionId: "s1", workspace: "", email: EMAIL } });
    await writeFile(join(folder, "orchestrators.json"), old);
    assert.equal((await readRouter("teams:a:agent", path)).sessionId, "s1");
    assert.deepEqual(await readdir(folder), ["orchestrators.json"]);
    await writeRouter("teams:b:agent", { sessionId: "s2", email: EMAIL }, path);
    assert.deepEqual(Object.keys(await loadRouterIndex(path)), ["teams:a:agent", "teams:b:agent"]);
    assert.equal(await readFile(join(folder, "orchestrators.json"), "utf8"), old);
  });
});

describe("a router session that is still open", () => {
  it("can call start_subagent, which is start_thread now", async () => {
    let started = 0;
    const ticket = openToolTurn({ tools: { start_thread: { execute: async () => `thread ${(started += 1)}` } } });
    assert.deepEqual(toolNamesForTicket(ticket), ["start_thread"]);
    assert.deepEqual(await dispatchAgentTool("start_subagent", { ticket }), { ok: true, result: "thread 1" });
    assert.equal(routerToolAllowed("mcp__yanylevin-agent-tools__start_subagent"), true);
    const other = openToolTurn({ tools: { message_agent: { execute: async () => "mailed" } } });
    assert.match((await dispatchAgentTool("start_subagent", { ticket: other })).error, /not on this turn/);
  });
});
