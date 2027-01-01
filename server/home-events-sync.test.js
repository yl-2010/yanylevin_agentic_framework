import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";
import { drainSseBuffer } from "./agent-worker-client.js";
import {
  BURST_PATHS_MAX,
  attachHomeEvents,
  createPathBurst,
  hasHomeSyncListener,
  notifyHomeClients,
  notifyHomeResync,
  notifyHomeSync,
} from "./home-events.js";
import { FULL_ACCESS_EMAILS, JYPE_ACCESS_EMAILS } from "./identity.js";

const [ONE, TWO] = [...FULL_ACCESS_EMAILS];
const [M1, M2] = [...JYPE_ACCESS_EMAILS];

const open = [];
function stream(email, opts = {}) {
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), {
    text: "",
    writableLength: 0,
    destroyed: false,
    setHeader() {},
    write(chunk) {
      this.text += chunk;
    },
    destroy() {
      this.destroyed = true;
      this.emit("close");
    },
  });
  attachHomeEvents(req, res, email, opts);
  open.push(req);
  return {
    res,
    events: () => {
      const out = [];
      drainSseBuffer(res.text, (event, data) => out.push({ event, ...JSON.parse(data) }));
      return out.filter((e) => e.event !== "ready" && e.event !== "error");
    },
    ready: () => {
      let got = null;
      drainSseBuffer(res.text, (event, data) => event === "ready" && (got = JSON.parse(data)));
      return got;
    },
  };
}

afterEach(() => {
  for (const req of open.splice(0)) req.emit("close");
});

describe("sync event streams", () => {
  it("still sends chat events to a stream without file events", () => {
    const light = stream(ONE, { sync: true, files: false });
    assert.equal(light.ready().sync, 1);
    notifyHomeClients(ONE, "chat", { sessionId: "s1", status: "running" });
    assert.deepEqual(light.events().map((e) => e.event), ["chat"]);
  });

  it("keeps an older stream exactly as it was", () => {
    const old = stream(ONE);
    assert.equal(old.ready().sync, undefined);
    notifyHomeClients(ONE, "change", { source: "agent", sessionId: "s1", status: "running" });
    notifyHomeClients(ONE, "chat", { sessionId: "s1", rev: "x", messages: [], owner: ONE });
    notifyHomeSync({ email: ONE }, "chats", { cursor: "x" });
    notifyHomeClients(ONE, "write", { pageId: "p" });
    assert.deepEqual(old.events().map((e) => [e.event, e.source]), [["change", "agent"], ["write", undefined]]);
  });

  it("gives a sync stream one event per chat change and keeps the page events", () => {
    const next = stream(ONE, { sync: true });
    assert.equal(next.ready().sync, 1);
    notifyHomeClients(ONE, "change", { source: "agent", sessionId: "s1", status: "idle" });
    notifyHomeClients(ONE, "change", { source: "drafts", draftId: "d" });
    notifyHomeClients(ONE, "chat", { sessionId: "s1", rev: "x", messages: [], owner: ONE });
    notifyHomeClients(ONE, "change", { path: "classes/a/todo.json" });
    notifyHomeClients(ONE, "write", { pageId: "p" });
    assert.deepEqual(next.events().map((e) => e.event), ["chat", "change", "write"]);
    assert.equal("owner" in next.events()[0], false);
  });

  it("never sends one person's chat to another", () => {
    const mine = stream(ONE, { sync: true });
    const theirs = stream(TWO, { sync: true });
    const shared = stream(M1, { sync: true, workspace: "jype" });
    notifyHomeClients(ONE, "chat", { sessionId: "s1", messages: [{ content: "private" }], owner: ONE });
    notifyHomeClients(ONE, "chat", { sessionId: "s2", messages: [], owner: ONE, workspace: "write" });
    assert.equal(mine.events().length, 2);
    assert.equal(theirs.events().length, 0);
    assert.equal(shared.events().length, 0);
  });

  it("sends a shared chat to its workspace only, and moves only the owner's page", () => {
    const a = stream(M1, { sync: true, workspace: "jype" });
    const b = stream(M2, { sync: true, workspace: "jype" });
    const personal = stream(M1, { sync: true });
    const navigate = { id: "n1", view: "home" };
    notifyHomeClients(M1, "chat", { sessionId: "s1", messages: [], navigate, owner: M1, workspace: "jype" });
    assert.deepEqual(a.events()[0].navigate, navigate);
    assert.equal(b.events()[0].navigate, undefined);
    assert.equal(personal.events().length, 0);
  });

  it("sends a list event to the one person whose list it is", () => {
    const a = stream(M1, { sync: true, workspace: "jype" });
    const b = stream(M2, { sync: true, workspace: "jype" });
    notifyHomeSync({ email: M1, workspace: "jype" }, "chats", { cursor: "x" });
    assert.equal(a.events().length, 1);
    assert.equal(b.events().length, 0);
    assert.equal(hasHomeSyncListener({ email: M1, workspace: "jype" }), true);
    assert.equal(hasHomeSyncListener({ email: M1, workspace: "" }), false);
  });

  it("tells every stream to catch up, in the form each one knows", () => {
    const old = stream(ONE);
    const next = stream(ONE, { sync: true });
    notifyHomeResync();
    assert.deepEqual(old.events().map((e) => [e.event, e.source]), [["change", "reconnect"]]);
    assert.deepEqual(next.events().map((e) => e.event), ["resync"]);
  });

  it("cuts off a sync client that stopped reading", () => {
    const next = stream(ONE, { sync: true });
    next.res.writableLength = 5 * 1024 * 1024;
    notifyHomeClients(ONE, "chat", { sessionId: "s1", messages: [], owner: ONE });
    assert.equal(next.res.destroyed, true);
    assert.equal(hasHomeSyncListener({ email: ONE }), false);
  });
});

describe("file names in a change", () => {
  it("lists every file of a burst, and keeps `path` as the newest", () => {
    const burst = createPathBurst();
    for (const name of ["a.json", ".chat-history/x.md", "a.json", "b.json"]) burst.add(name);
    assert.deepEqual(burst.done(), { path: "b.json", paths: ["a.json", ".chat-history/x.md", "b.json"] });
  });

  it("leaves the list out when it would not be complete", () => {
    const unnamed = createPathBurst();
    unnamed.add("a.json");
    unnamed.add("");
    assert.deepEqual(unnamed.done(), { path: "" });
    const large = createPathBurst();
    for (let i = 0; i <= BURST_PATHS_MAX; i++) large.add(`f${i}`);
    assert.deepEqual(large.done(), { path: `f${BURST_PATHS_MAX}` });
    const full = createPathBurst();
    for (let i = 0; i < BURST_PATHS_MAX; i++) full.add(`f${i}`);
    full.add("f0");
    assert.equal(full.done().paths.length, BURST_PATHS_MAX);
  });
});
