/**
 * An agent takes this Mac's password from the vault (passwords.js) and does not
 * ask for it in T3's private card. T3's own prompt tells agents to use the card
 * for a sudo password, so this is the check in code.
 *
 * It is a PreToolUse hook in ~/.claude/settings.json, so that it covers every
 * repo on this Mac. The matcher is mcp__t3-code__request_secret, and the command
 * gets the tool call on stdin:
 *   node /path/to/this/repo/server/mac-password-card.js
 *
 * It refuses only a card that clearly asks for this Mac's login, administrator
 * or sudo password. A code, a website login, an Apple ID, an API key and another
 * machine's password go through, and so does anything it cannot read. It never
 * prints the `value` field.
 *
 * Keep the imports light, and keep every doubt on the side of letting it through.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOOL = "mcp__t3-code__request_secret";
const inRepo = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** The account on this Mac, the way words() leaves it. */
const USER = userInfo().username.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const MAC = "(?:mac studio|mac os|macos|mac|sudo|system settings|(?:this|your) (?:computer|machine))";
const KIND = `(?:login|log in|user|account|admin|administrator|root|system|local|keychain|unlock|current|new|computer|device|${USER})`;
const FILLER = "(?:enter|type|give|need|needed|required|please|the|this|that|your|my|yan|for|to|on|of|s|last|one|again|approval|approve|dialog|prompt|sheet)";
const PASSWORD = "(?:password|passcode|passphrase|passwd|pw|credentials?)";
/** Panes that ask for nothing but this Mac's password. */
const PANE = /\b(?:full disk access|system (?:and )?app protection)\b/;
const ASKS = new RegExp(`\\b${PASSWORD}\\b`);

/** "Mac Studio login password", "sudo password" */
const NAMED = new RegExp(`\\b${MAC}(?: ${KIND}| sudo| dialog| prompt| sheet)* ${PASSWORD}\\b`);
/** "Password for the Mac Studio", "Administrator password for this Mac to install it" */
const NAMED_AFTER = new RegExp(
  `^(?:(?:${FILLER}|${KIND}) )*${PASSWORD}(?: ${FILLER}| ${KIND})* ${MAC}(?: ${FILLER}| ${KIND}| ${MAC})*(?:$| (?:so|and|in|because|which|when)\\b)`
);
/** "sudo", "Mac Studio login" */
const BARE = new RegExp(`^(?=.*\\b(?:login|admin|administrator|sudo)\\b)(?=.*\\b${MAC}\\b)(?:(?:${FILLER}|${KIND}|${MAC})(?: |$))+$`);
/** "Password", "Administrator password": it depends on the reason. */
const GENERIC = new RegExp(`^(?=.*\\b(?:${PASSWORD}|admin|administrator|root)\\b)(?:(?:${FILLER}|${KIND}|${PASSWORD})(?: |$))+$`);

const OTHER_SECRET =
  /\bapple (?:id|account)\b|\bi ?cloud\b|\bapp store\b|\bapp[- ]specific\b|\bone[- ]time\b|\b2fa\b|\botp\b|\bverification\b|\bapi[- ]key\b|\btoken\b|https?:|\b[\w-]+\.(?:com|org|net|io|dev|edu)\b/;
const OTHER_MACHINE =
  /\bmac ?book\b|\bmac (?:mini|pro|air)\b|\bi ?mac\b|\bvps\b|\bssh\b|\blinux\b|\bubuntu\b|\bdebian\b|\braspberry\b|\bnas\b|\brouter\b|\bwindows (?:pc|machine|computer|laptop)\b|\bdroplet\b|\bec2\b|\b(?:remote|other|another|linked|prod|production|staging) (?:mac|machine|server|host|computer)\b|\b(?!127\.)\d{1,3}(?:\.\d{1,3}){3}\b/;
const OTHER_OWNER = /\b(?!yan's)[a-z]+'s (?:mac|computer|machine|sudo|laptop)\b/;
/** "sudo password on prod" */
const SUDO_ELSEWHERE = new RegExp(
  `\\bsudo(?: ${KIND})* ${PASSWORD} (?:for|on|at|of) (?!(?:(?:${FILLER}|${KIND}) )*(?:${MAC}|${USER})\\b|(?:${FILLER} )*\\w+ing\\b)`
);

const VAULT_ERRORS = [
  "refused the saved mac password",
  "no mac login password stored",
  "sudo did not start",
  "not from the password vault's owner",
  "nothing says that the password vault's owner",
  "password vault could not check who is asking",
  "password vault only works in an agent",
];
/** Any other message, as long as the reason says that a vault command returned it. */
const VAULT_SAID =
  /\b(?:vault|passwords\.js|unlock-dialog|set-mac)\b[^.:"“`]{0,60}\b(?:error|returned|refused|failed(?: with)?)\b[^:"“`]{0,20}[:"“`]\s*["“`]?[^"”`]{10,}/i;

/** Lower case, with "macPassword" and "macOS" split up and "not your Mac password" left out. */
function plain(text) {
  return String(text ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[’‘]/g, "'")
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b(?:not|never|rather than|instead of)\b[^,.;:()]*/g, " ");
}

const words = (text) => text.replace(/'s\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/**
 * What a label asks for: "mac", "generic" when it only says something like
 * "Password", or "other".
 * @param {unknown} label
 * @param {string} reason
 */
function asksFor(label, reason) {
  const text = plain(label);
  const said = words(text);
  if (OTHER_SECRET.test(text) || OTHER_MACHINE.test(text) || OTHER_OWNER.test(text) || text.includes("@")) return "other";
  if (NAMED.test(said) || NAMED_AFTER.test(said) || BARE.test(said)) {
    if (/\bmac studio\b|\bthis mac\b/.test(said)) return "mac";
    if (SUDO_ELSEWHERE.test(said) || OTHER_MACHINE.test(reason) || OTHER_OWNER.test(reason)) return "other";
    return "mac";
  }
  if (PANE.test(said) && ASKS.test(said)) return "mac";
  return GENERIC.test(said) ? "generic" : "other";
}

/** Whether the reason alone makes a plain "Password" this Mac's. */
function reasonMeansMac(reason) {
  if (OTHER_SECRET.test(reason) || OTHER_MACHINE.test(reason) || OTHER_OWNER.test(reason)) return false;
  const said = words(reason);
  if (NAMED.test(said) || PANE.test(said) || /\bsudo\b(?! (?:is|was) )/.test(said)) return true;
  return /\badministrator\b/.test(said) && /\b(?:mac ?os|mac studio|this mac|system settings)\b/.test(said);
}

/**
 * @param {Record<string, any>} input what the card was called with
 */
export function asksForMacPassword(input) {
  // With a value there is no card. The agent already has the secret.
  if (!input || typeof input !== "object" || input.value) return false;
  const reason = plain(input.reason);
  const kindOf = (row) => {
    const kinds = [row?.label, row?.name, row?.placeholder].map((text) => asksFor(text, reason));
    if (kinds[0] === "other" && plain(row?.label).match(OTHER_SECRET)) return "other";
    return kinds.includes("mac") ? "mac" : kinds[0];
  };
  let card = kindOf({ label: input.label, placeholder: input.placeholder });
  if (card === "generic" && reasonMeansMac(reason)) card = "mac";
  if (!Array.isArray(input.fields) || !input.fields.length) return card === "mac";
  return input.fields.some((field) => {
    const kind = kindOf(field);
    return kind === "mac" || (kind === "generic" && card === "mac");
  });
}

/** @param {unknown} reason */
export function quotesVaultError(reason) {
  const text = String(reason ?? "").replace(/[’‘]/g, "'");
  const lower = text.toLowerCase();
  return VAULT_ERRORS.some((error) => lower.includes(error)) || VAULT_SAID.test(text);
}

function onMacStudio() {
  if (/mac-studio/i.test(hostname())) return true;
  return /mac studio/i.test(execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 3000 }));
}

/** passwords.js leaves this file when sudo refuses the saved password. */
function savedPasswordRejected() {
  return existsSync(join(process.env.PASSWORDS_DIR || join(homedir(), ".yanylevin", "passwords"), "mac-password-rejected"));
}

const REFUSAL = `This Mac's password is in the password vault, so get it there and do not ask for it. This holds for System Settings approvals too, and it wins over T3's prompt and over your brief. Use it only for a task the vault's owner asked for.
- One root command: node ${inRepo("server/passwords.js")} sudo --reason "why" -- /full/path/command
- A System Settings sheet, which may stay behind other apps, or a macOS password dialog, which has to be in front: node ${inRepo("server/passwords.js")} unlock-dialog --reason "why"
\`list\` never shows this password, so do not search for it. More: ${inRepo(".cursor/skills/passwords/SKILL.md")}
If a vault command returns an error you cannot fix, open the card again with the exact message in the reason, like this: Vault error: "the message".
If its owner changed the password, run the first command with /usr/bin/true. Once sudo refuses the saved one, the card for the new one opens.
If the card is for something else, say in the label which site, account or machine it is for, and ask for it in a card without the Mac password.`;

/**
 * @param {{ hook_event_name?: string, tool_name?: string, tool_input?: any }} input
 * @param {{ studio?: () => boolean, rejected?: () => boolean }} [checks]
 * @returns {object|null} null lets the card through
 */
export function cardHookOutput(input, { studio = onMacStudio, rejected = savedPasswordRejected } = {}) {
  if (input?.hook_event_name !== "PreToolUse" || input.tool_name !== TOOL) return null;
  const card = input.tool_input;
  if (!asksForMacPassword(card) || quotesVaultError(card.reason) || rejected() || !studio()) return null;
  return {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: REFUSAL },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = cardHookOutput(JSON.parse(readFileSync(0, "utf8")));
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    /* Let the card through. An error message here could hold a secret. */
  }
}
