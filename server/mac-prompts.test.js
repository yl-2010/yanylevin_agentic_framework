import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { allowPrompts, isOthersTurn, promptsOf } from "./mac-prompts.js";
import { saveVaultAccess } from "./vault-access.js";

const prompt = (program, app) => ({
  words: [`“${program}” wants access to control “${app}”.`, "A reason."],
  buttons: ["Don’t Allow", "Allow"],
});

describe("macOS permission prompts", () => {
  it("matches the program that asks, not one that is asked about", () => {
    const open = [prompt("Other", "node"), prompt("node", "Finder"), prompt("node", "Mail"), { words: ["“node” is damaged"], buttons: ["Move to Trash"] }];
    assert.deepEqual(promptsOf(open, "node").map((one) => one.words[0]), [open[1].words[0], open[2].words[0]]);
    assert.deepEqual(promptsOf(open, "node", "“Mail”").map((one) => one.button), ["Allow"]);
  });

  it("allows one after the other, and leaves a stranger's prompt open", async () => {
    const queue = [prompt("node", "Finder"), prompt("node", "Mail")];
    const stranger = prompt("Unknown", "Finder");
    const answer = async (press) => {
      if (!press) return { prompts: [...queue.slice(0, 1), stranger] };
      assert.equal(press.button, "Allow");
      queue.shift();
      return { pressed: true };
    };
    const { pressed, open } = await allowPrompts("node", "", { answer, wait: 0 });
    assert.equal(pressed.length, 2);
    assert.deepEqual(open, [stranger]);
  });

  it("knows a turn that is not the owner's", () => {
    const dir = mkdtempSync(join(tmpdir(), "mac-prompts-"));
    process.env.VAULT_ACCESS_DIR = dir;
    try {
      saveVaultAccess("guest-turn", false);
      saveVaultAccess("own-turn", true);
      const chain = (...threads) => [{ command: "node", threads }];
      assert.equal(isOthersTurn(chain("guest-turn"), dir), true);
      assert.equal(isOthersTurn(chain("own-turn"), dir), false);
      assert.equal(isOthersTurn(chain(), dir), false);
    } finally {
      delete process.env.VAULT_ACCESS_DIR;
      rmSync(dir, { recursive: true });
    }
  });
});
