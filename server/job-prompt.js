/**
 * Shared parts of the prompts the server sends to its own jobs.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The first line of every one-shot job. promptWithAuthRetry adds it. Without
 * it a job follows the t3-coordinator rule and hands its work to delegates.
 */
export const JOB_DOES_ITS_WORK =
  "Do this job yourself in this thread. Do not follow the t3-coordinator rule, and do not start a T3 delegate. Subagents from the Agent tool are allowed.";

/** @param {string} prompt */
export function withJobRule(prompt) {
  const text = String(prompt || "");
  return text.includes(JOB_DOES_ITS_WORK) ? text : `${JOB_DOES_ITS_WORK}\n\n${text}`;
}

/**
 * Lines of a prompt. Empty and false ones are left out.
 * @param {(string|false|null|undefined)[]} parts
 */
export function jobPrompt(parts) {
  return parts
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join("\n");
}

/** @param {string} name folder under .cursor/skills */
export function skillPath(name) {
  return `.cursor/skills/${name}/SKILL.md`;
}

/**
 * The body of a skill, for a job that always needs it. The frontmatter and the
 * mirror markers are left out.
 * @param {string} name
 */
export function skillBody(name) {
  return skillText(skillPath(name));
}

function skillText(path) {
  return readFileSync(join(ROOT, path), "utf8")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*\n/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * A prompt plus the skill files it says to follow: all the rules a job gets.
 * Tests use it, so a rule may sit in either place.
 * @param {string} prompt
 */
export function promptWithSkills(prompt) {
  const paths = [...String(prompt).matchAll(/Follow (\.cursor\/skills\/[\w/-]+\.md)/g)].map((m) => m[1]);
  return [prompt, ...[...new Set(paths)].map(skillText)].join("\n\n");
}
