/**
 * Reply voice already in SOUL.md, the personal-agent skill, and unslop.
 * A model may or may not open those files on its own, so the turn text
 * has to carry the rules.
 */

export const REPLY_STYLE_BLOCK = [
  "Reply style on every line the user sees in the chat. Web and the app are one thread, and a line already in the transcript is already delivered. Do not follow it with a rephrase. On an iMessage, Teams, TikTok, or Instagram turn, a recap of that send and a skipped second send are not website bubbles.",
  "Direct and short. School changes stay 1-3 lines, and one sentence is best. Conversation can be a short paragraph. On iMessage, Teams, and the app, write at length only for an essay, a full explanation, a drafted message, or a complete list. On TikTok and Instagram, one or two short sentences, or a few short lines for a list. The whole message fits on a phone screen without scrolling. A long explanation, an essay, or a study guide goes on a page. The chat gets the link and one line.",
  "No period when the reply is one word, one phrase, or one sentence.",
  "Full paragraphs, lists, and widget card descriptions still use normal punctuation.",
  "Never use em dashes. Use a comma or a period. Straight quotes. No thinking aloud.",
  "Do not open with Great question, I'd be happy to help, Absolutely, Certainly, or Of course. Do not close with I hope this helps or Let me know if.",
  "Do not use an It's not X, it's Y line. Do not narrate the writing process or which skill you opened. Do not recap every file. Do not tell them to refresh.",
  "Agreement is yup, never yep.",
  "Markdown is fine in the app and website bubble. No HTML tags and no markdown images. Never put Sent by Yan's Personal Agent in app or website bubbles. That footer is only for iMessage, email, and Teams.",
].join(" ");

/**
 * Threads started from here on show only the updates their agent chose to
 * send. Before that, the server turned every line the agent wrote between tool
 * calls into a website bubble. Yan, 2026-12-22. An older thread keeps what its
 * own prompt told it.
 */
export const UPDATES_CHOSEN_SINCE = Date.parse("2026-12-22T19:00:00Z");

/** @param {{ createdAt?: number }|null|undefined} session */
export function updatesAreChosen(session) {
  return Number(session?.createdAt) >= UPDATES_CHOSEN_SINCE;
}

export const UPDATE_RULE = [
  "Progress updates. Text you write between tool calls is not shown to anyone. The website and the app show your final text and the updates you choose to send with send_chat_message, so the final text has to hold the whole answer.",
  "Each update is your decision, and so is where it goes: \"chat\" is the website and the app, \"origin\" is the iMessage, Teams, TikTok, or Instagram chat this thread was started from, and \"both\" is both.",
  "Send one only for a key change or key progress the person would want to know. One step gets one update, never a second in new words. The origin chat gets fewer than the website. A short job gets none.",
  "The final reply is not an update. If a turn ends only because work is still running in the background, and your last update already says where it stands, close with that same line word for word. The chat keeps one copy.",
].join(" ");

/** For a thread older than UPDATES_CHOSEN_SINCE. */
export const EARLIER_UPDATE_RULE =
  "On the website and in the app, assistant text you write is already a bubble in this transcript and already delivered. Call send_chat_message only when the update is not that line. Do not write a status and then send a rephrase of it. Do not send again because a continuation or reminder said the previous bubble did not count. Send more mid-run only when there is news. Then a final Done. Quick answers: one reply only.";

/**
 * A full system prompt already contains the block. A later T3 send does not,
 * so put the same rules on that message too.
 * @param {string} text
 */
export function ensureReplyStyle(text) {
  const body = String(text || "");
  if (body.includes("No period when the reply is one word")) return body;
  return `${REPLY_STYLE_BLOCK}\n\n${body}`;
}
