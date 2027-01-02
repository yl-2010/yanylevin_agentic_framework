/**
 * The Voice tab has one hidden router per model. A recording with no pick goes
 * to the Sonnet one, as it did when there was only that. The watch sends no
 * pick and follows the last one made in the Voice tab.
 */
import "./fake-senders.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

// Before any import: everything this file saves stays in a folder of its own.
const ROOT = await mkdtemp(join(tmpdir(), "voice-routers-"));
process.env.VOICE_RECORDINGS_DIR = join(ROOT, "voice");
process.env.GUEST_LIMITS_PATH = join(ROOT, "limits.json");
process.env.USAGE_DIR = join(ROOT, "usage");
process.env.USAGE_LIVE_DIR = join(ROOT, "usage-live");

const { setLocalAgentFactoryForTests } = await import("./agent-turns.js");
const { choiceFromSpec, resolveChoice } = await import("./chat-models.js");
const { listChatHistory, loadChatHistory } = await import("./home-chat-history.js");
const { discardAgentSessionForTests, getModelOptions, guestTurnModelSpec, messageAgent, speakVoiceTranscript } = await import("./personal-agent.js");
const { setT3OneShotForTests } = await import("./t3-runtime.js");
const { createVoiceDesk, recordingPayload, wavFromPcm } = await import("./voice-agent.js");

const YAN = "you@example.com";
const pick = (model, effort) => ({ model, effort });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    const found = await check();
    if (found) return found;
    await wait(10);
  }
  throw new Error(`never happened: ${what}`);
}

after(() => rm(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

describe("the pick in a recording's form", () => {
  const form = (fields) =>
    Buffer.from(
      `--b\r\nContent-Disposition: form-data; name="audio"; filename="recording.m4a"\r\nContent-Type: audio/mp4\r\n\r\nsound\r\n${fields
        .map(([name, value]) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
        .join("")}--b--\r\n`
    );
  const read = (...fields) => recordingPayload(form(fields), "multipart/form-data; boundary=b");

  it("is the chat's modelChoice as JSON, and missing from an older app", () => {
    const sent = read(["device", "phone"], ["modelChoice", '{"model":"opus","effort":"high"}']);
    assert.deepEqual(sent.modelChoice, pick("opus", "high"));
    assert.equal(sent.bytes.toString(), "sound");
    assert.equal(read(["device", "phone"]).modelChoice, undefined);
    assert.deepEqual([read(["device", "watch"]).device, read().device], ["watch", ""]);
    assert.equal(read(["modelChoice", ""]).modelChoice, undefined);
    assert.throws(() => read(["modelChoice", "{opus"]), { status: 400 });
  });
});

describe("the desk", () => {
  /** @type {any[]} */
  let asked = [];
  const newDesk = () =>
    createVoiceDesk({
      now: () => Date.now(),
      choose: async (email, raw) => resolveChoice({ email, asked: raw })?.picked || null,
      transcribe: async () => "hi",
      route: async (info) => {
        asked.push(info);
        return { spoken: "", summary: "", routerId: info.routerId || `router-${info.choice?.model || "none"}` };
      },
      speak: async (text) => ({ pcm: Buffer.from(text.padEnd(8)), sampleRate: 24000 }),
    });
  const folder = join(process.env.VOICE_RECORDINGS_DIR, YAN);
  async function say(desk, modelChoice, { device = "phone", email = YAN } = {}) {
    const n = asked.length;
    await desk.recording({ email, bytes: wavFromPcm(Buffer.alloc(3200, 1), 16000), mime: "audio/wav", modelChoice, device });
    await until(async () => asked.length > n && (await desk.state({ email })).status === "idle", "a routed recording");
    return asked.at(-1);
  }
  const watch = async (desk, email = YAN) => (await say(desk, undefined, { device: "watch", email })).choice;
  beforeEach(async () => {
    asked = [];
    await rm(process.env.VOICE_RECORDINGS_DIR, { recursive: true, force: true });
  });

  it("keeps a router for each model, also after a restart", async () => {
    const desk = newDesk();
    assert.deepEqual([(await say(desk, pick("opus", "high"))).routerId, asked[0].choice], ["", pick("opus", "high")]);
    assert.equal((await say(desk, pick("fable", "low"))).routerId, "");
    // The level is not part of the key.
    assert.equal((await say(desk, pick("opus", "low"))).routerId, "router-opus");
    assert.equal((await say(newDesk(), pick("fable", "low"))).routerId, "router-fable");
    const saved = JSON.parse(await readFile(join(folder, "desk.json"), "utf8"));
    assert.deepEqual(saved.routers, { opus: "router-opus", fable: "router-fable" });
  });

  it("gives the router it had to Sonnet, and a recording with no pick goes there", async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "desk.json"), JSON.stringify({ routerId: "the-one", replies: [] }));
    const desk = newDesk();
    assert.equal((await say(desk, pick("opus", "high"))).routerId, "");
    assert.equal((await say(desk, pick("sonnet", "low"))).routerId, "the-one");
    const plain = await say(desk);
    assert.deepEqual([plain.routerId, plain.choice], ["the-one", null]);
    assert.equal((await say(desk, null)).routerId, "the-one");
  });

  it("gives the watch the last pick from the phone, and that model's router", async () => {
    const desk = newDesk();
    await say(desk, pick("fable", "low"));
    assert.deepEqual(await watch(desk), pick("fable", "low"));
    assert.equal(asked.at(-1).routerId, "router-fable");
    await say(desk, pick("sonnet", "high"));
    assert.deepEqual(await watch(desk), pick("sonnet", "high"));
    // An older phone app sends no pick. It runs as before and changes nothing.
    assert.equal((await say(desk)).choice, null);
    assert.deepEqual(await watch(desk), pick("sonnet", "high"));
    // After a restart.
    assert.deepEqual(await watch(newDesk()), pick("sonnet", "high"));
  });

  it("starts the watch on Opus, medium, and does not save that as a pick", async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "desk.json"), JSON.stringify({ routerId: "the-one", replies: [] }));
    assert.deepEqual(await watch(newDesk()), pick("opus", "medium"));
    assert.equal(asked.at(-1).routerId, "");
    const saved = JSON.parse(await readFile(join(folder, "desk.json"), "utf8"));
    assert.deepEqual([saved.lastPick, saved.routers], [null, { sonnet: "the-one", opus: "router-opus" }]);
    // A saved model that is no longer offered.
    await writeFile(join(folder, "desk.json"), JSON.stringify({ lastPick: pick("gone", "low"), replies: [] }));
    assert.deepEqual(await watch(newDesk()), pick("opus", "medium"));
  });

  it("keeps the pick of each account apart", async () => {
    const other = "someone@example.com";
    const desk = createVoiceDesk({
      choose: async (_, raw) => raw,
      transcribe: async () => "hi",
      route: async (info) => (asked.push(info), { spoken: "", summary: "", routerId: "r" }),
    });
    await say(desk, pick("fable", "low"));
    assert.deepEqual(await watch(desk, other), pick("opus", "medium"));
    await say(desk, pick("sonnet", "low"), { email: other });
    assert.deepEqual([await watch(desk), await watch(desk, other)], [pick("fable", "low"), pick("sonnet", "low")]);
  });

  it("refuses a pick that is not theirs before it takes the recording", async () => {
    const desk = newDesk();
    for (const bad of [pick("gpt", "high"), pick("opus", "extreme"), "opus"]) {
      await assert.rejects(
        desk.recording({ email: YAN, bytes: wavFromPcm(Buffer.alloc(3200, 1), 16000), mime: "audio/wav", modelChoice: bad }),
        { status: 403, code: "model_not_allowed" }
      );
    }
    assert.equal((await desk.state({ email: YAN })).status, "idle");
    assert.deepEqual(asked, []);
    // It is not what the watch runs on next either.
    assert.deepEqual(await watch(desk), pick("opus", "medium"));
  });

  it("shows a reply of any model's thread in the same list", async () => {
    const desk = newDesk();
    await say(desk, pick("opus", "high"));
    await desk.publish({ email: YAN, spoken: "From Opus.", summary: "From Opus." });
    await say(desk, pick("fable", "high"));
    await desk.publish({ email: YAN, spoken: "From Fable.", summary: "From Fable." });
    assert.deepEqual((await desk.state({ email: YAN })).replies.map((row) => row.summary), ["From Opus.", "From Fable."]);
  });
});

describe("a spoken turn", () => {
  /** @type {{ role: string, model: any, text: string, startInputs: string[] }[]} */
  let sent = [];
  /** What a router does with a recording. @type {(tools: any) => Promise<any>} */
  let route;
  let made = 0;
  const live = new Set();
  const realFetch = globalThis.fetch;

  function agent() {
    return {
      agentId: `voice-agent-${++made}`,
      async send(payload, opts) {
        const tools = opts.local.customTools;
        sent.push({
          role: opts.role,
          model: choiceFromSpec(opts.model),
          text: payload.text || payload,
          startInputs: Object.keys(tools.start_thread?.inputSchema.properties || {}),
        });
        if (opts.role === "router") await route(tools);
        let stop = () => {};
        // A thread works until it is stopped, so no reply is spoken here.
        const end = new Promise((_, reject) => {
          stop = () => reject(Object.assign(new Error("agent runtime unavailable"), { isRetryable: false }));
        });
        end.catch(() => {});
        if (opts.role === "router") stop();
        return { cancel: async () => stop(), async *stream() {}, wait: () => end };
      },
      close() {},
      async [Symbol.asyncDispose]() {},
    };
  }
  const start = (input = {}) => async (tools) => live.add(await tools.start_thread.execute(input));
  /** One recording. Returns the router, and what it and its thread were sent. */
  async function speak(transcript, choice, routerId = "") {
    sent = [];
    const out = await speakVoiceTranscript(YAN, { transcript, choice, routerId, root: ROOT });
    live.add(out.routerId);
    const thread = await until(() => sent.find((row) => row.role === "thread"), "a thread");
    return { routerId: out.routerId, router: sent.find((row) => row.role === "router"), thread };
  }

  before(() => {
    setLocalAgentFactoryForTests(async () => agent());
    setT3OneShotForTests(async () => ({ status: "finished", result: "Example title" }));
    globalThis.fetch = async () => {
      throw new Error("no network in this test");
    };
  });
  after(() => {
    for (const id of live) discardAgentSessionForTests(id);
    setLocalAgentFactoryForTests(null);
    setT3OneShotForTests(null);
    globalThis.fetch = realFetch;
  });

  /** The threads a router started, once they are saved. */
  const threadsOf = async (sessionId) =>
    (await until(async () => {
      const chat = await loadChatHistory({ email: YAN, sessionId, root: ROOT });
      return chat?.threads?.length ? chat : null;
    }, "a saved router")).threads;

  it("runs the router and its thread on the pick, and the next one resumes both", async () => {
    route = start();
    const first = await speak("plan my garden", pick("fable", "low"));
    assert.deepEqual([first.router.model, first.thread.model], [pick("fable", "low"), pick("fable", "low")]);
    // The person picked the model, so the router is not asked how hard it is.
    assert.deepEqual(first.router.startInputs, []);
    assert.doesNotMatch(first.router.text, /hard true/);

    const [threadId] = await threadsOf(first.routerId);
    route = async (tools) => assert.equal(await tools.message_agent.execute({ sessionId: threadId }), "forwarded");
    const next = await speak("and add tomatoes", pick("fable", "high"), first.routerId);
    assert.equal(next.routerId, first.routerId);
    assert.deepEqual([next.router.model, next.thread.model], [pick("fable", "high"), pick("fable", "high")]);
    assert.deepEqual(await threadsOf(first.routerId), [threadId]);

    // Opened in the chat, the thread's selector is on that model.
    assert.deepEqual((await getModelOptions(YAN, { sessionId: threadId })).current, { ...pick("fable", "high"), fast: false });
    const saved = await until(async () => {
      const chat = await loadChatHistory({ email: YAN, sessionId: threadId, root: ROOT });
      return chat?.modelChoices?.[YAN]?.effort === "high" ? chat : null;
    }, "the saved pick");
    assert.deepEqual(saved.modelChoices, { [YAN]: pick("fable", "high") });
    // After a restart that is all a voice thread has, and it still runs on it.
    const reopened = { email: YAN, voiceHistory: "thread", modelChoices: saved.modelChoices };
    assert.deepEqual(choiceFromSpec(guestTurnModelSpec(reopened, false)), pick("fable", "high"));
  });

  it("goes on with a saved router after a restart", async () => {
    route = start();
    const first = await speak("find a cafe", pick("opus", "low"));
    await threadsOf(first.routerId);
    discardAgentSessionForTests(first.routerId);
    const next = await speak("find a park", pick("opus", "low"), first.routerId);
    assert.equal(next.routerId, first.routerId);
    const chat = await until(async () => {
      const saved = await loadChatHistory({ email: YAN, sessionId: first.routerId, root: ROOT });
      return saved?.threads?.length === 2 ? saved : null;
    }, "both threads on one router");
    assert.deepEqual(chat.messages.filter((m) => m.role === "user").map((m) => m.content), ["find a cafe", "find a park"]);
  });

  it("without a pick runs on Sonnet, whatever the router asks for", async () => {
    route = start({ hard: true });
    const { router, thread } = await speak("what is due", null);
    assert.deepEqual([router.model, thread.model], [pick("sonnet", "medium"), pick("sonnet", "medium")]);
    assert.deepEqual(router.startInputs, []);
  });

  it("never hands a recording to a thread that is on another model", async () => {
    route = start();
    const first = await speak("plan a trip", pick("sonnet", "low"));
    const [threadId] = await threadsOf(first.routerId);
    // Someone opened that thread in the chat and picked another model there.
    await messageAgent(threadId, YAN, "shorter", [], { client: "ios" }, false, { app: true, modelChoice: pick("opus", "high") });
    let answer = "";
    route = async (tools) => live.add((answer = await tools.message_agent.execute({ sessionId: threadId })));
    const next = await speak("and add a museum", pick("sonnet", "low"), first.routerId);
    assert.notEqual(answer, "forwarded");
    assert.deepEqual(next.thread.model, pick("sonnet", "low"));
    assert.ok((await threadsOf(first.routerId)).includes(answer));
  });

  it("lists the threads and hides every router", async () => {
    route = start();
    const routers = [];
    const threads = [];
    for (const choice of [pick("sonnet", "low"), pick("opus", "low"), pick("fable", "low")]) {
      const { routerId } = await speak(`a note for ${choice.model}`, choice);
      routers.push(routerId);
      threads.push(...(await threadsOf(routerId)));
    }
    assert.equal(new Set([...routers, ...threads]).size, 6);
    const rows = await until(async () => {
      const list = await listChatHistory({ email: YAN, root: ROOT, workingIds: new Set([...routers, ...threads]) });
      return threads.every((id) => list.some((row) => row.sessionId === id)) ? list : null;
    }, "the threads in the list");
    assert.ok(!rows.some((row) => routers.includes(row.sessionId)));
  });
});
