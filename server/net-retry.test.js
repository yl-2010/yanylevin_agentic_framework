import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isTransientNetworkError, withTransientRetry } from "./net-retry.js";

describe("net retry", () => {
  it("treats a dropped socket as transient and a normal error as final", () => {
    const dropped = new TypeError("fetch failed");
    dropped.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    assert.equal(isTransientNetworkError(dropped), true);
    assert.equal(isTransientNetworkError(new Error("TikTok request failed (403)")), false);
  });

  it("retries a dropped socket and returns the later success", async () => {
    let calls = 0;
    const value = await withTransientRetry(async () => {
      calls += 1;
      if (calls === 1) {
        const err = new TypeError("fetch failed");
        err.cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        throw err;
      }
      return "ok";
    }, 3);
    assert.equal(value, "ok");
    assert.equal(calls, 2);
  });

  it("does not retry a response error", async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        withTransientRetry(async () => {
          calls += 1;
          throw new Error("TikTok request failed (403)");
        }, 3),
      /403/
    );
    assert.equal(calls, 1);
  });
});
