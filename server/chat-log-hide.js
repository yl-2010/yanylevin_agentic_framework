#!/usr/bin/env node
/**
 * Keep test chats with the public site chatbot off the dashboard's Chat Log.
 *
 *   node server/chat-log-hide.js list [count]
 *   node server/chat-log-hide.js hide <session or time> ...
 *   node server/chat-log-hide.js show <session or time> ...
 *
 * Nothing is deleted. chat-log.md keeps every turn, and `show` brings one back.
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  chatLogId,
  normalizeSessionId,
  readChatLog,
  readHiddenChatIds,
  setChatTurnsHidden,
} from "./chat-log.js";

/**
 * The ids of the turns a session or a time names. A session id comes from the
 * browser, so it is turned into the turns it has now and never saved: a visitor
 * who reuses it later still shows up.
 * @param {object[]} entries
 * @param {string} name
 * @returns {string[]}
 */
export function matchChatTurns(entries, name) {
  const session = normalizeSessionId(name);
  return entries
    .filter((e) => chatLogId(e) === name || (session !== "(none)" && e.session === session))
    .map(chatLogId);
}

async function main([command, ...args]) {
  const { entries } = await readChatLog();

  if (command === "list") {
    const hidden = await readHiddenChatIds();
    for (const e of entries.slice(-(Number(args[0]) || 20))) {
      const state = hidden.has(chatLogId(e)) ? "hidden " : "showing";
      const prompt = e.user.replace(/\s+/g, " ").slice(0, 80);
      console.log([state, chatLogId(e), e.session, (e.userAgent || "").slice(-40), prompt].join(" | "));
    }
    return;
  }

  if ((command !== "hide" && command !== "show") || !args.length) {
    throw new Error("usage: chat-log-hide.js list [count] | hide <session or time> ... | show <session or time> ...");
  }
  const ids = new Set();
  for (const name of args) {
    const found = matchChatTurns(entries, name);
    if (!found.length) throw new Error(`no chat turn matches ${name}, so nothing changed`);
    for (const id of found) ids.add(id);
  }
  await setChatTurnsHidden([...ids], command === "hide");
  console.log(`${command === "hide" ? "Hid" : "Showing"} ${ids.size} turn(s):`);
  for (const e of entries.filter((x) => ids.has(chatLogId(x)))) {
    console.log(`${chatLogId(e)} | ${e.user.replace(/\s+/g, " ").slice(0, 80)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
