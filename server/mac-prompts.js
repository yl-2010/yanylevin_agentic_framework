/**
 * The macOS permission prompts that are open, such as "node" wants access to
 * control "Finder", and a way to press Allow on one.
 *
 *   node server/mac-prompts.js list
 *   node server/mac-prompts.js allow "T3 Code (Beta)" [words the prompt also has]
 *
 * It asks the prompt itself through Accessibility and sends no Apple event.
 * While a prompt is open, macOS makes every Apple event of the program that
 * raised it wait, so an osascript with "System Events" can hang until somebody
 * answers. cua-driver can read a prompt but refuses to press it.
 *
 * Only for a prompt that your own work raised. It needs Accessibility for the
 * program you run in. A turn that is not the owner's is refused.
 */

import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { permissionHelp } from "./mac-permission.js";
import { processChain, readVaultAccess } from "./vault-access.js";

const run = promisify(execFile);

/** Runs inside osascript. `press` is the place of a prompt in the list and the words it has to have still. */
const SCRIPT = `
ObjC.import("AppKit"); ObjC.import("ApplicationServices");
ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id *"]]);
ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);
ObjC.bindFunction("AXUIElementSetMessagingTimeout", ["int", ["id", "float"]]);
function run([press]) {
  if (!$.AXIsProcessTrusted()) return JSON.stringify({ problem: "accessibility" });
  const get = (el, key) => { const out = Ref(); return $.AXUIElementCopyAttributeValue(el, $(key), out) === 0 ? out[0] : null; };
  const list = (el, key) => { const found = get(el, key); return found ? found.js : []; };
  const text = (el, key) => { const found = get(el, key); return found ? String(ObjC.unwrap(found)) : ""; };
  const inside = (el) => list(el, "AXChildren").flatMap((one) => [one, ...inside(one)]);
  const prompts = [];
  for (const app of $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.apple.UserNotificationCenter").js) {
    const root = $.AXUIElementCreateApplication(app.processIdentifier);
    $.AXUIElementSetMessagingTimeout(root, 3);
    for (const window of list(root, "AXWindows")) {
      const parts = inside(window);
      const role = (name) => parts.filter((one) => text(one, "AXRole") === name);
      prompts.push({
        words: role("AXStaticText").map((one) => text(one, "AXValue")).filter(Boolean),
        buttons: role("AXButton").map((one) => ({ one, title: text(one, "AXTitle") })).filter((button) => button.title),
      });
    }
  }
  if (press) {
    const { words, button } = JSON.parse(press);
    const same = prompts.find((prompt) => JSON.stringify(prompt.words) === JSON.stringify(words));
    const found = same && same.buttons.find((one) => one.title === button);
    return JSON.stringify({ pressed: Boolean(found) && $.AXUIElementPerformAction(found.one, $("AXPress")) === 0 });
  }
  return JSON.stringify({ prompts: prompts.map(({ words, buttons }) => ({ words, buttons: buttons.map((one) => one.title) })) });
}`;

async function ask(press) {
  const args = ["-l", "JavaScript", "-e", SCRIPT, ...(press ? [JSON.stringify(press)] : [])];
  return JSON.parse((await run("/usr/bin/osascript", args, { timeout: 30_000 })).stdout);
}

/** True when this runs for a chat turn that somebody other than the owner sent. */
export function isOthersTurn(chain = processChain(), dir) {
  return chain.flatMap((row) => row.threads).some((id) => readVaultAccess(id, dir) === "other");
}

/**
 * The prompts that name this program as the one that asks. macOS puts it first,
 * in curly quotes, so "node" does not match a prompt about controlling "node".
 * @param {{ words: string[], buttons: string[] }[]} prompts
 * @param {string} program
 * @param {string} [about] words the prompt also has to have
 */
export function promptsOf(prompts, program, about = "") {
  return prompts
    .filter(({ words }) => words[0]?.startsWith(`“${program}”`) && words.join("\n").includes(about))
    .map(({ words, buttons }) => ({ words, button: ["Allow", "OK"].find((title) => buttons.includes(title)) }))
    .filter(({ button }) => button);
}

/** Presses Allow in each matching prompt, and reads the list again, because macOS shows the next one after an answer. */
export async function allowPrompts(program, about = "", { answer = ask, wait = 700 } = {}) {
  const pressed = [];
  for (let i = 0; i < 20; i += 1) {
    const seen = await answer();
    if (seen.problem) return seen;
    const [next] = promptsOf(seen.prompts, program, about);
    if (!next) return { pressed, open: seen.prompts };
    if ((await answer(next)).pressed && pressed.at(-1) !== next.words[0]) pressed.push(next.words[0]);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return { pressed, open: (await answer()).prompts };
}

const show = (prompts) => prompts.map(({ words, buttons }) => `- ${words.join(" ")} [${buttons.join(" | ")}]`).join("\n");

async function main([command, program, about]) {
  if (command !== "list" && !(command === "allow" && program)) throw new Error('use: list, or allow "<program>" [words]');
  if (isOthersTurn()) throw new Error("This chat turn is not from the owner of this Mac. Change nothing here, and say that it did not work.");
  const seen = command === "list" ? await ask() : await allowPrompts(program, about);
  if (seen.problem) {
    throw new Error(`macOS does not let the program you run in use Accessibility. ${permissionHelp("turn it on in System Settings, Privacy & Security, System & App Protection Override")}`);
  }
  for (const line of seen.pressed || []) console.log(`allowed: ${line}`);
  if (command === "allow" && !seen.pressed.length) console.log(`No open prompt names “${program}” as the program that asks.`);
  const open = seen.prompts || seen.open;
  console.log(open.length ? `Open now:\n${show(open)}` : "No prompt is open now.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
