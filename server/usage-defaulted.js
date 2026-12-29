/**
 * Lists the use on /usage that counts as the owner's only because nothing on
 * file says whose it was, with the reason. The page does not show this. Look
 * here for a guest's chat that a gap in the records missed. It ends with the use
 * whose prompt had to be worked out another way, see usage-attribution.js.
 *   node server/usage-defaulted.js [--since <ISO>]
 */

import { join } from "node:path";
import { createClaudeUsage } from "./claude-usage.js";
import { USAGE_LIVE_DIR } from "./usage-log.js";
import { claudeUsageDir } from "./usage-people.js";

const at = process.argv.indexOf("--since");
const since = at < 0 ? "" : new Date(process.argv[at + 1]).toISOString();
const usage = createClaudeUsage(claudeUsageDir(), join(USAGE_LIVE_DIR, "rows"));
const chats = (await usage.defaulted()).filter((chat) => chat.at >= since);

const reasons = new Map();
for (const chat of chats) {
  const sum = reasons.get(chat.why) || { chats: 0, calls: 0, tokens: 0 };
  sum.chats += 1;
  sum.calls += chat.calls;
  sum.tokens += chat.tokens;
  reasons.set(chat.why, sum);
  const text = chat.prompt.replace(/\s+/g, " ").slice(-100);
  console.log([chat.at, chat.session, chat.thread || "no thread", `${chat.calls} calls`, `${chat.tokens} tokens`, chat.app, chat.project, chat.title, text].join(" | "));
}
for (const [why, sum] of reasons) console.log(`\n${sum.chats} chats, ${sum.calls} calls, ${sum.tokens} tokens: ${why}`);
if (!chats.length) console.log("Nothing. Every call has a person on file.");
for (const { why, chats: count, calls, dollars } of await usage.guessed()) {
  console.log(`\n${count} chats, ${calls} calls, ${dollars.toFixed(2)} dollars: ${why}`);
}
