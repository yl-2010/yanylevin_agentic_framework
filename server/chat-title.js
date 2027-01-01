/**
 * One-shot thread titles for Personal Agent chats.
 * Haiku 5.5 medium on T3 Claude. Never injected into the live chat thread.
 */

import { isQuietScheduledReply } from "./future-agents.js";
import { t3ClaudeText } from "./t3-runtime.js";
import { stripHarmonyTokens } from "./chat-theme.js";
import { personOfChat } from "./usage-people.js";
import {
  applyChatTitleStarter,
  CHAT_GUEST_WRAP_RE,
  fallbackChatTitle,
  loadChatHistory,
  patchChatHistoryTitle,
  resolveChatStarter,
  sanitizeChatTitle,
  scheduledTaskFromUserMessage,
  starterFromGuestUserMessage,
  stripChatTitlePrefix,
  stripLeadingRoleTitlePrefix,
  withRoleTitlePrefix,
  withScheduledTitlePrefix,
  withVoiceTitlePrefix,
} from "./home-chat-history.js";

const TITLE_TIMEOUT_MS = 40_000;
export const TITLE_MODEL = "claude-haiku-5-5";
/**
 * gpt-oss writes an analysis channel before the title. A 40 token cap
 * ended on that channel, so content came back empty or as `<|channel|>final`
 * about half the time. 256 leaves room for the reasoning and the title.
 */
export const TITLE_MAX_TOKENS = 256;

/** Model echo of the old Name (Teams) seed. */
const PLATFORM_ECHO_RE = /\((?:Teams|iMessage)\)\s*:/i;

/** Shared with the 01:30 full-transcript refresh job. */
export const CHAT_TITLE_STYLE = `Title the subject and outcome, so this chat is recognizable weeks later. The subject is the system, feature, or problem it is really about. The outcome is what the user ultimately wants to understand or change. Leave out instructions that only say how to do the work.

- 3-8 words, fewer than 40 characters, in title case.
- A compact noun phrase or a clear action phrase.
- When the request lists several symptoms or steps, name the umbrella goal.
- When the user asks about a thread's behavior, do not put that other thread's topic in the title. "[Fix login] why didn't this thread start?" means "Thread Startup Failure". Use the linked topic only when the request is about that work.
- Name the product change, not the mock, plan, report, branch, or PR used to produce it.
- Models, subagents, tools, output formats, and monitoring do not belong in the title unless they are the topic.
- For a review, name what is being reviewed and the concern. Avoid "Review PR 123" when the subject is already clear.
- For research, name the question domain, not the research process.
- Do not claim the work is complete.
- Do not copy and truncate the user's message.
- No quotes, labels, filler, or trailing punctuation. No em dashes.`;

/** Full-transcript retitle rules. Not part of the live first-message prompt. */
export const CHAT_TITLE_REFRESH_RULES = `Each chat already has a title. Read the whole file, then decide in this order:
1. Read all User messages, from first to last, and find the durable subject they share. When the user switches to a new goal, the new goal is the subject. When the requests grew into a broader body of work, that broader work is the subject. Weigh how many requests touch a topic, not how much text one message has.
2. Use Assistant messages only to resolve vague links, unnamed code, and discovered names. An assistant finding is not the subject unless the user adopts it as a new goal.
3. Keep the current title if it still covers the thread. Replace it when it is generic, about an artifact, a completion update, contradicted by the thread, or names only one early or recent part of a broader thread. Keep its accurate scope words, and write a meaningfully better title, not a cosmetic paraphrase.

- Research, planning, implementation, review, and commits are usually one subject. Do not title the current workflow state.
- Keep the umbrella subject when later messages focus on one finding, provider, platform, or detail. For a review, that is the reviewed feature, not one finding.
- Ignore deliverables and operations such as mocks, plans, HTML, branches, PRs, tests, CI, commits, and merging unless they are the topic. The last operational follow-up and completion summaries are weak evidence.
- The chat list is one narrow line. Put the words someone would scan for first.

Examples:
- A review of subagent monitoring that finds a roster bug stays "Review Subagent Monitoring", not "Roster Bug Review".
- A vague failing test later identified as a lazy thread-feed mismatch becomes "Fix Lazy Thread Feed Test", not "Prevent Mobile Feed Regressions".
- A QR-sharing overhaul that ends in CI and merge stays about QR sharing, not the PR.
- An empty thread or a bare greeting is "Hi", not "Simple Hello Greeting". Do not invent a topic.`;

export const TITLE_PROMPT = `Reply with only a short chat list title for this first user message.
${CHAT_TITLE_STYLE}
Do not prefix the title with a person's name or Name:. The server adds that when needed.
Do not prefix the title with Scheduled:. The server adds that on a future agent thread.
Do not prefix the title with Router:, Thread:, iMessage:, Teams:, Voice:, or Voice router:. The server adds those.
If this is a Teams or iMessage @agent ping, title the request, not the From Name on Teams/iMessage wrapper or the @agent mention.
If the message starts with "Agent scheduled for", title the task under that line, not the date.
If the task says to reply (no update) when nothing changed, title the thing being checked. Never use (no update) or (no response) as the title.
If the user only gives an action and a PR or issue number, keep that number, such as "Take Over PR 8588". That is the one case where a number belongs in the title.

Message:
`;

/** Longest command first. @agent must not leave +, !, $, or g on the seed. */
const AGENT_MENTION_LEAD_RE =
  /^@(?:agent\$|agent!|agent\+|agentg|agent)(?![\w])[:,]?\s*/i;

/**
 * First-user-message text the title agent should see.
 * Guest @agent bubbles start with "From Name on Teams:" plus @agent; that
 * wrapper is not the topic.
 * @param {unknown} raw
 * @returns {string}
 */
export function titleSeedFromUserMessage(raw) {
  const task = scheduledTaskFromUserMessage(raw);
  if (task) return task;
  let s = String(raw || "").trim();
  const wrap = s.match(CHAT_GUEST_WRAP_RE);
  if (wrap) s = s.slice(wrap[0].length).trim();
  s = s.replace(AGENT_MENTION_LEAD_RE, "").trim();
  if (!s && wrap) s = "@agent";
  return s;
}

function isScheduledThread(loaded, firstUserMessage) {
  return Boolean(loaded?.scheduled) || Boolean(scheduledTaskFromUserMessage(firstUserMessage));
}

function storeChatTitle(title, loaded, firstUserMessage, starterOpts) {
  const voice = String(loaded?.voice || "").trim().toLowerCase();
  if (voice === "router" || voice === "transcript") {
    return withVoiceTitlePrefix(title, voice);
  }
  if (voice === "thread") {
    return applyChatTitleStarter(withVoiceTitlePrefix(title), starterOpts);
  }
  const role = String(loaded?.role || "").trim().toLowerCase();
  if (role === "router" || role === "thread") {
    const kind = String(loaded?.channelOrigin?.kind || "").trim().toLowerCase();
    return applyChatTitleStarter(withRoleTitlePrefix(role, title, role === "thread" ? kind : ""), starterOpts);
  }
  if (isScheduledThread(loaded, firstUserMessage)) {
    return applyChatTitleStarter(withScheduledTitlePrefix(title), starterOpts);
  }
  return applyChatTitleStarter(title, starterOpts) || sanitizeChatTitle(title);
}

/**
 * Live fallback / copied-wrapper titles. The title job should replace these.
 * A prefix or the starter's name in front does not make one a real title.
 * @param {unknown} title
 * @param {unknown} firstUserMessage
 * @param {unknown} [starter] the chat's saved starter
 */
export function isStubChatTitle(title, firstUserMessage, starter) {
  let raw = String(title || "");
  // The list can have a group's name there, and that would count toward the title's length.
  const lead = `${String(starter || "").trim()}: `;
  const at = raw.indexOf(lead);
  if (lead.length > 2 && at >= 0 && /^(?:[a-z ]+: )?$/i.test(raw.slice(0, at))) {
    raw = raw.slice(0, at) + raw.slice(at + lead.length);
  }
  const t = sanitizeChatTitle(raw);
  if (!t) return true;
  if (/<\|/.test(String(title || "")) || /<\|/.test(t)) return true;
  if (PLATFORM_ECHO_RE.test(String(title || "")) || PLATFORM_ECHO_RE.test(t)) {
    return true;
  }
  const name = String(starter || "").trim() || starterFromGuestUserMessage(firstUserMessage);
  const named = stripLeadingRoleTitlePrefix(t);
  const bare = stripChatTitlePrefix(named, name);
  if (CHAT_GUEST_WRAP_RE.test(bare)) return true;
  if (/^(?:final|analysis|commentary)$/i.test(bare)) return true;
  if (isQuietScheduledReply(bare)) return true;
  const collapsed = String(firstUserMessage || "").replace(/\s+/g, " ").trim();
  if (!collapsed) return false;
  return [collapsed, String(firstUserMessage), titleSeedFromUserMessage(firstUserMessage)]
    .map(fallbackChatTitle)
    .some((copy) => t === copy || named === copy || bare === copy);
}

/** @type {{ email: string, sessionId: string, root?: string, attempt?: number }[]} */
const queue = [];
let pumping = false;

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function titleFromAgentReply(raw) {
  const stripped = stripHarmonyTokens(raw);
  if (!stripped || PLATFORM_ECHO_RE.test(stripped)) return "";
  if (/<\|/.test(stripped)) return "";
  if (isQuietScheduledReply(stripped.replace(/^Scheduled:\s*/i, ""))) return "";
  return sanitizeChatTitle(stripped);
}

/** @type {Set<string>} */
const pendingRetry = new Set();

function titleJobKey(email, sessionId) {
  return `${email}\0${sessionId}`;
}

/**
 * @param {{ email: string, sessionId: string, root?: string, attempt?: number }} job
 */
export function enqueueChatTitle(job) {
  const email = String(job?.email || "").trim();
  const sessionId = String(job?.sessionId || "").trim();
  if (!email || !sessionId) return;
  const attempt = Number(job?.attempt) || 0;
  const key = titleJobKey(email, sessionId);
  if (attempt < 1 && pendingRetry.has(key)) return;
  if (
    queue.some(
      (row) => row.email === email && row.sessionId === sessionId
    )
  ) {
    return;
  }
  queue.push({
    email,
    sessionId,
    root: job?.root,
    workspace: job?.workspace,
    starter: job?.starter,
    attempt,
  });
  pumpTitleQueue().catch((err) => {
    console.error("[chat-title] queue", err);
  });
}

async function pumpTitleQueue() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      if (!job) continue;
      try {
        await generateAndStoreChatTitle(job);
      } catch (err) {
        console.error("[chat-title]", job.sessionId, err);
      }
    }
  } finally {
    pumping = false;
  }
}

/**
 * @param {{ email: string, sessionId: string, root?: string, attempt?: number }} opts
 * @returns {Promise<string|null>}
 */
export async function generateAndStoreChatTitle(opts) {
  const loaded = await loadChatHistory(opts);
  if (!loaded) return null;
  if (String(loaded.role || "") === "router") return loaded.title || null;
  const firstUser =
    loaded.messages.find((m) => m.role === "user")?.content ||
    loaded.preview ||
    "";
  const starterOpts = {
    email: opts.email,
    workspace: opts.workspace || loaded.workspace,
    starter: opts.starter || loaded.starter,
    firstUserMessage: firstUser,
  };
  const starter = resolveChatStarter(starterOpts);
  if (loaded.title && !isStubChatTitle(loaded.title, firstUser, starter)) {
    const kept = storeChatTitle(loaded.title, loaded, firstUser, starterOpts);
    if (kept === loaded.title && starter === (loaded.starter || "")) {
      return loaded.title;
    }
    return patchChatHistoryTitle({
      email: opts.email,
      sessionId: opts.sessionId,
      title: kept || loaded.title,
      starter,
      root: opts.root,
      workspace: opts.workspace,
    });
  }

  const seed = titleSeedFromUserMessage(firstUser);
  let title = "";
  try {
    title = await generateTitleWithAgent(seed, personOfChat({ ...loaded, email: opts.email }), opts.sessionId);
    if (title && isStubChatTitle(title, firstUser)) title = "";
  } catch (err) {
    console.warn(
      "[chat-title] agent failed; using preview",
      err instanceof Error ? err.message : err
    );
  }
  if (!title) {
    const attempt = Number(opts.attempt) || 0;
    if (attempt < 1) {
      const key = titleJobKey(opts.email, opts.sessionId);
      pendingRetry.add(key);
      setTimeout(() => {
        pendingRetry.delete(key);
        enqueueChatTitle({
          email: opts.email,
          sessionId: opts.sessionId,
          root: opts.root,
          workspace: opts.workspace,
          starter: opts.starter || starter,
          attempt: 1,
        });
      }, 8_000);
      return loaded.title || null;
    }
    title = fallbackChatTitle(seed);
  }
  if (!title) return null;
  if (isStubChatTitle(title, firstUser) && loaded.title) {
    title = loaded.title;
  }
  const named = storeChatTitle(title, loaded, firstUser, starterOpts);
  return patchChatHistoryTitle({
    email: opts.email,
    sessionId: opts.sessionId,
    title: named || title,
    starter,
    root: opts.root,
    workspace: opts.workspace,
  });
}

/**
 * @param {string} firstPrompt
 * @param {string} person whose chat it is, for the usage page
 * @param {string} id the chat, for the same
 * @returns {Promise<string>}
 */
async function generateTitleWithAgent(firstPrompt, person, id) {
  const seed = String(firstPrompt || "").trim();
  if (!seed) return "";
  const text = await Promise.race([
    t3ClaudeText(`${TITLE_PROMPT}${seed.slice(0, 800)}`, { person, job: "chat-title", chat: { id } }),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("title timed out")), TITLE_TIMEOUT_MS);
    }),
  ]);
  return titleFromAgentReply(text);
}
