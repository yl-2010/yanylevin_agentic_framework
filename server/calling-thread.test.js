import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_WORKER_ENV,
  callingThreadKeys,
  loadCallingThreadKeys,
  matchesCallingThread,
  parseCallingThreadFile,
  refuseWorkerShellSend,
  registerCallingThread,
} from "./calling-thread.js";

describe("calling thread sends", () => {
  it("lets a worker shell send into the calling chat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "calling-thread-"));
    const path = join(dir, "calling-threads.json");
    const origin = {
      chatId: "19:prasham@thread.v2",
      chat: "Alex",
      to: "19:prasham@thread.v2",
    };
    assert.deepEqual(callingThreadKeys({ chat: "1" }), []);
    await registerCallingThread(origin, path);
    const keys = await loadCallingThreadKeys(path);
    assert.equal(keys.has("19:prasham@thread.v2"), true);
    assert.equal(keys.has("Alex"), true);
    assert.equal(matchesCallingThread(keys, ["someone else"]), false);

    const env = { [AGENT_WORKER_ENV]: "1" };
    const allowed = await refuseWorkerShellSend({
      env,
      path,
      ids: ["19:prasham@thread.v2"],
    });
    assert.equal(allowed, null);

    const other = await refuseWorkerShellSend({
      env,
      path,
      ids: ["19:sai@thread.v2"],
    });
    assert.equal(other, null);

    const serverPost = await refuseWorkerShellSend({
      env,
      path,
      serverPost: true,
      ids: ["19:prasham@thread.v2"],
    });
    assert.equal(serverPost, null);

    const desktop = await refuseWorkerShellSend({
      env: {},
      path,
      ids: ["19:prasham@thread.v2"],
    });
    assert.equal(desktop, null);
    assert.equal(parseCallingThreadFile("{").size, 0);
  });
});
