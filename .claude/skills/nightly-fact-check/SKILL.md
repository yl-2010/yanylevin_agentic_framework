---
name: nightly-fact-check
description: Server job that checks overnight facts against their sources. In a chat, only when Yan asks to run it.
---

# Nightly fact-check

Check what last night's jobs wrote about Yan against the sources, and fix what is wrong, so the morning briefing can trust it. Never do this for another user. Do not write news or the briefing.

The prompt gives the folders and the journal file.

## What to check

Find the files with `git status`, `git log`, `git diff`, and file times since 01:00 local.

- Brain: the identity pages, `patterns.md`, `health.md`, `threads/`, last night's journal, the entity cards phase 2 changed, and `notes` in `state.json`.
- `[iMessage]`, `[mail]`, and `[chat]` timeline lines dated today or yesterday, and any Standing or identity line that repeats them.
- `places.md` and `trips.md` in the location folder, `takeaways.md` in the health folder, and home dates and todos written last night.

Skip generated files (`people/index.md`, `people/graph.md`, `home/`), chat titles, and raw GPS or health JSON. Check only what is new, not a card's whole history.

## Who said it

- iMessage and Teams: `speaker`, `who`, or `fromMe` says who talked. In a 1:1, `handle` and `chatId` are the other person even on Yan's texts. When a page says someone claimed something, read the thread again with the phone number from their card:
  `curl -sS --unix-socket /tmp/personal-agent-local.sock "http://localhost/imessage/thread?person=%2B14255550100&limit=1024"`
  `/tmp/yanylevin-context-imessage.json` has the same rows for last night.
- A fact on someone's card with no speaker reads as theirs. If Yan said it, rewrite it as "Yan told them ..." and add a timeline correction. Fix the copies on identity and org pages too.
- `speaker=Agent`, `who=agent`, or `Sent by Yan's Personal Agent` is the agent, not Yan.
- `[chat]` lines: `/tmp/yanylevin-context-chats.json` lists the files. Find the user message and read its first line. `From NAME on PLATFORM:` is NAME, and only `From Yan on ...` is Yan. `From "TITLE":` is another agent. With neither, the person signed in to that chat typed it. An assistant message is the agent. A line that reads `NAME said: ...` was already checked by the server.
- If a guest's or an agent's words stand as Yan's, or a guest's claim about Yan stands as a fact, take it off identity, health, patterns, and threads. On a card, add a correction that says who said it.
- TikTok is `/tmp/yanylevin-context-tiktok.json` and Instagram is `/tmp/yanylevin-context-instagram.json`. A preview line that starts with `Yan:` is Yan. Do not open tiktok.com/messages or instagram.com/direct. Do not mark a chat read. Do not mark a chat seen. Do not fetch view-once media.

## Times and activity

- `at` and `latestAt` are UTC. Copy `atLocal`. If a row has none, convert `at` before you call a time wrong.
- `workouts.md` times are already local, normally America/Los_Angeles. Do not convert them again.
- `timezoneAfter` and an Airbnb checkout are not a boarding pass. The travel date is the itinerary's flight day.
- `node server/life-state.js day <journal day>` shows class, shower, gym, and driving. Correct the journal or takeaways to match it. Never rewrite that log or paste it into a card.
- `places.md` is name, address, and times only. If a stay has rooms, apps, classes, gym sets, showers, or sleep, take that out.

## Mail

Triage only saw new mail, so "not in mail" and "no flight number" are often wrong. When last night's writes mention mail, a flight, a refund, or a booking, search older mail: `node server/apple-mail.js since --since <earlier ISO>`, then read the message with `.claude/skills/personal-mail/SKILL.md`. Never use AppleScript `whose date received`. It stalls on Exchange. Check every leg of a round trip, not only the one in the subject. The apple-mail export in `/tmp` was a one-time fill, and a missing dump is expected.

Do not scan OneNote. Open one page only if a claim is about that page.

## How to correct

Read `schema.md` in the brain folder first.

- Standing, frontmatter, identity, and `health.md`: rewrite the line. Do not append to it. Update `last_edited` on a card.
- A timeline: add `- YYYY-MM-DD | correction [source]`. Never edit or delete an old row.
- Last night's journal: edit it. Never edit an older one. Fix the current page instead.
- A stay or trip: rewrite the name or mode and keep the times.

If the source is gone, leave the line and say so. Do not invent facts, and do not paste whole messages or secrets.

After a frontmatter change run `node server/brain-graph.js`. Then set `notes.factCheck` in the brain `state.json` to a short list of what you fixed, or that nothing was wrong. Keep `lastSynthesisAt`, `lastSynthesisDateKey`, `timezone`, and `cursors`. Do not git commit. Reply with what you fixed.
