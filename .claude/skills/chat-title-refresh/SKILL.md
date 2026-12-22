---
name: chat-title-refresh
description: >-
  Nightly retitle of Personal Agent chats (yanylevin, not JYPE) from the
  full transcript as a short title-case noun phrase under 40 characters.
  Never prefix Yan:. Guest @agent threads in this folder keep Name: via
  the Node wrapper. Also used for a one-shot historical backfill. Not live
  first-message titles. The server runs it. In a chat, use it only when
  Yan asks for a manual run.
---

# Chat title refresh (Personal Agent)

**Gate:** local Cursor agent only. Never spawn a cloud agent. Only rewrite `title:` lines in listed `home/<email>/.chat-history/<sessionId>.md` files. Do not edit messages, widgets, or other users' folders that were not listed. JYPE chats are a different skill: `.cursor/skills/jype-chat-title-refresh/SKILL.md`. You will not be given those files.

Model: **Haiku 5.5 medium**.

You run **after** the 01:00 nightly agents. Default slot is **01:30** (`chatTitleRefreshLocalTime` in `home/you@example.com/daily-briefing/meta.json`). Life-state cleanup is the other 01:30 job. Context synthesis is later (02:30). Daily briefing is 06:00.

The live first-message title agent is a different, faster pass. You see the **whole** thread and overwrite that first guess.

## Title style

Title the subject and outcome so this chat is recognizable weeks later.

Before writing the title, silently reduce the thread to:
- Subject: What system, feature, or problem is this really about?
- Outcome: What does the user ultimately want to understand or change?
- Incidental instructions: What only describes how to do the work?

Title the subject and outcome. Discard incidental instructions.

- 3-8 words, fewer than 40 characters.
- Use title case.
- Compact noun phrase or clear action phrase.
- Capture the umbrella goal when the request lists several symptoms or steps.
- When the user asks about a thread's behavior, do not put that other thread's topic in the title. "[Fix login] why didn't this thread start?" means "Thread Startup Failure". Use the linked topic only when the request is about that work.
- Name the product change, not the mock, plan, report, branch, or PR used to produce it.
- Models, subagents, tools, output formats, and monitoring do not belong in the title unless they are the topic.
- For a review, name what is being reviewed and the concern. Avoid "Review PR 123" when the subject is already clear.
- For research, name the question domain, not the research process.
- Do not claim the work is complete.
- Do not copy and truncate the user's message.
- No quotes, labels, filler, or trailing punctuation. No em dashes.

This is a retitle of an existing chat. The file already has a title.

Determine the title in this order:
1. Read all User messages first, from first to last, and find the durable subject they share. When the user switches to a new goal, the new goal is the subject. When the requests grew into a broader body of work, that broader work is the subject. Weigh how many requests touch a topic, not how much text one message has.
2. Use Assistant messages to resolve vague links, unnamed code, and discovered names. Do not promote one assistant finding into the subject unless the user adopts it as a new goal.
3. Compare that subject with the current title. Keep accurate scope words. Replace the title when it is generic, about an artifact, a completion update, or contradicted by the thread.
4. Title the durable subject and desired outcome, not the current workflow state.

- Preserve the umbrella subject when later messages focus on one finding, provider, platform, or implementation detail.
- A thread moving through research, planning, implementation, review, and commits has usually not changed subjects.
- Ignore deliverables and operations such as mocks, plans, HTML, branches, PRs, tests, CI, commits, and merging unless they are the actual topic.
- Treat the last operational follow-up and assistant completion summaries as weak evidence.
- For a review, name the reviewed feature and its durable concern, not one finding from the review.
- Keep the current title if it still covers the thread. A title that names only one early or recent part of a broader thread is not accurate. Otherwise write a meaningfully better title, not a cosmetic paraphrase.

Examples:
- A review of subagent monitoring that finds a roster bug stays "Review Subagent Monitoring", not "Roster Bug Review".
- A vague failing test later identified as a lazy thread-feed mismatch becomes "Fix Lazy Thread Feed Test", not "Prevent Mobile Feed Regressions".
- A QR-sharing overhaul that ends in CI and merge stays about QR sharing, not the PR.
- An empty thread or a bare greeting can stay "Hi". Do not invent a topic.

The iOS/web past-chats drawer is a **narrow single line** with ellipsis. Front-load the words someone would scan for.

A bare greeting stays `Hi`. `Simple Hello Greeting` → `Hi`.

This is Yan's personal history. **Never start a title with `Yan:`.** Do not write `Name:` yourself. Keep the `starter:` header if the file already has one. The Node wrapper adds `Name:` only when `starter:` is someone else (guest `@agent` in a non-JYPE chat that lands here instead of JYPE history).

## Steps

1. Use only the file list in the prompt (path + current title). Do not glob `.chat-history/`.
2. For each listed file: Read the full markdown. Infer a title from the entire User/Assistant conversation, not the first message alone.
3. Rewrite only the `title: …` line (add it after `updated:` if missing). Keep session, email, started, updated, visibility, writeVisibility, ephemeral, starter, workspace, and every `## User` / `## Assistant` block unchanged.
4. If the thread is empty or only a greeting with no topic, `Hi` is fine. Do not invent a topic that is not in the transcript.
5. Stop when every listed file has a title. Do not git commit (the Node wrapper does that).
