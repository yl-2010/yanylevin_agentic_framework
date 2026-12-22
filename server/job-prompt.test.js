import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { systemPrompt } from "./fitness-agent.js";
import { JOB_DOES_ITS_WORK, jobPrompt, promptWithSkills, skillBody, withJobRule } from "./job-prompt.js";
import { FITNESS_DIR } from "./onedrive-projects.js";

const SERVER = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER, "..");
const source = (name) => readFileSync(join(SERVER, name), "utf8");

describe("job prompts", () => {
  it("start with the rule that the job does its own work, once", () => {
    const once = withJobRule("Do it.");
    assert.equal(once, `${JOB_DOES_ITS_WORK}\n\nDo it.`);
    assert.equal(withJobRule(once), once);
    assert.match(JOB_DOES_ITS_WORK, /do not start a T3 delegate/);
    // Every one-shot job gets it here, so no job can forget it.
    assert.match(source("cursor-sdk-auth.js"), /const prompt = withJobRule\(jobPrompt\)/);
  });

  it("carry that rule in a job that does not go through promptWithAuthRetry", () => {
    assert.ok(systemPrompt("a@example.com", "row", "Row").startsWith(JOB_DOES_ITS_WORK));
    // Nobody reads its text, so it skips the chat reply style.
    assert.match(source("fitness-agent.js"), /replyStyle: false/);
  });


  it("only name skill files that exist", () => {
    for (const file of readdirSync(SERVER).filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"))) {
      const text = source(file);
      for (const [, name] of text.matchAll(/skillPath\("([\w-]+)"\)/g)) {
        assert.ok(existsSync(join(ROOT, ".cursor/skills", name, "SKILL.md")), `${file}: ${name}`);
      }
      for (const [, path] of text.matchAll(/Follow (\.cursor\/skills\/[\w/-]+\.md)/g)) {
        assert.ok(existsSync(join(ROOT, path)), `${file}: ${path}`);
      }
    }
  });

  it("leave out empty lines, and read a skill without its frontmatter or mirror marks", () => {
    assert.equal(jobPrompt(["a", false, "", null, " b "]), "a\nb");
    const body = skillBody("nightly-lint");
    assert.doesNotMatch(body, /^---|<!--/);
    assert.ok(promptWithSkills("Follow .cursor/skills/nightly-lint/SKILL.md.").includes(body));
  });
});

describe("fitness prompt", () => {
  it("keeps to one folder, never asks, and never clears a history by itself", () => {
    const prompt = systemPrompt("a@example.com", "row", "Row");
    assert.ok(prompt.includes(`Work only in ${FITNESS_DIR}/a@example.com/. Never touch another user's folder`));
    assert.match(prompt, /The machine open in the app: Row \(row\)/);
    assert.match(prompt, /Never ask anything/);
    assert.match(prompt, /three entries/);
    assert.match(prompt, /remove only the matching entries/);
    assert.match(prompt, /only when the user asks for exactly that/);
    assert.match(prompt, /color clearly different from every color/);
    assert.match(systemPrompt("a@example.com"), /No machine is open in the app/);
  });
});
