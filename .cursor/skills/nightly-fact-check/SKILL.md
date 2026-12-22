---
name: nightly-fact-check
description: >-
  After both 03:00 brain jobs finish: Sonnet 5.6 medium verifies overnight
  agent facts against source dumps before the 06:00 briefing. Yan only.
  Not news, not agent-recap. The server runs it. In a chat, use it only
  when Yan asks for a manual run.
---

# Nightly fact-check — Yan only

**Gate:** Yan (`you@example.com`) only.  Never spawn a cloud agent. Local only.

You run as soon as both 03:00 location-brain and health-brain finish. The 06:00 briefing is not your job. Leave identity, people cards, journal, location, and health accurate so recap can trust them.

Model: **Sonnet 5.6 medium**.

## Goal

Every claim overnight agents wrote tonight should match the source. Fix what is wrong.

## Scope

Verify:

- Git-visible writes from tonight's jobs under `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/` (`identity.md`, `identity-school.md`, `identity-accounts.md`, `identity-logistics.md`, `patterns.md`, `health.md`, `threads/`, tonight's journal `journal/<dateKey minus 1 day>.md`, entity cards phase 2 touched), `location/places.md` + `trips.md`, `health/takeaways.md`, home `date.json` / `todo.json` if phase 4 or Canvas wrote them.
- `[iMessage]` / `[mail]` timeline lines dated today or yesterday, even if a chat-time write put them there earlier. Standing and identity lines that restate those facts.
- `[chat]` lines dated today or yesterday, and Standing and identity lines that restate them. Check who said it (Speaker, chats below).
- `brain/state.json` `notes` when they restate facts.

Skip: generated `people/index.md`, `people/graph.md`, `brain/home/**`, chat titles, raw GPS/health JSON, news capsules, the briefing todo (it does not exist yet).

Life-state: `/tmp/yanylevin-context-life-state.json` or
`node server/life-state.js day <journalKey>`. The 01:30 cleanup already
rewrote yesterday's JSONL. Check claims about class, shower, gym, or
driving against that timeline. Prefer correcting
journal / takeaways for activity. `places.md` is name, address, times only.
Do not dump JSONL into cards. Do not rewrite the log.

Find tonight's files with `git log` / `git diff` on those trees since 01:00 local, plus `git status`.

## Speaker (the 1:1 trap)

In a 1:1, JSON `handle` and `chatId` are the other person even on Yan's texts. Speaker is `who` (`yan` / `them` / a group handle) or `fromMe`. Never treat `handle` or "this line sits on Alex's card" as speaker.

If a card, identity, org, or journal says someone claimed a thing, re-query the thread:

```bash
curl -sS --unix-socket /tmp/personal-agent-local.sock "http://localhost/imessage/thread?person=%2B12065550188&limit=1024"
```

Use the phone from the person card, not the Contacts display name. Prefetch `/tmp/yanylevin-context-imessage.json` is the same JSON if the cursor still covers the window.

A fact on `people/<slug>/` with no "Yan said" reads as something they said. If `speaker=Yan` / `who=yan` / `fromMe=true`, rewrite Standing to "Yan told them …" and append a timeline correction. `speaker=Agent`, `who=agent`, or a body with `Sent by Yan's Personal Agent` is the personal agent, not Yan. Same for identity/org copies ("Yan and Alex say" when only Yan said it).

## Speaker in Personal Agent chats

Other people use the Personal Agent too, and agents mail each other in the same files. `/tmp/yanylevin-context-chats.json` lists the recent ones. For a `[chat]` line, find the user message it came from and read its first line, which the server writes. `From NAME on PLATFORM:` was sent by NAME, and only `From Yan on ...` is Yan. `From "TITLE":` is another agent. With neither line, the person signed in to that chat typed it. An assistant message is the agent.

When a line gives Yan words that somebody else or an agent wrote, or states a guest's claim about Yan as a fact, fix it. On identity, health, patterns, or a thread, take the claim out. On a card, append a correction that names who really said it. A line that already reads `NAME said: ...` came from the server's check of the sender, so its speaker is right.

## Timezone

- Job clock is `daily-briefing/meta.json`.
- iMessage and Teams JSON `at` is UTC ISO with Z. `atLocal` is already Pacific with weekday. Copy `atLocal`. If a row is missing `atLocal`, convert `at` before calling a time or journal day wrong.
- TikTok DMs and group chats are `/tmp/yanylevin-context-tiktok.json`. A preview line that starts with `Yan:` is Yan. `latestAt` is UTC. Do not open tiktok.com/messages. Do not mark a chat read.
- Instagram DMs and group chats are `/tmp/yanylevin-context-instagram.json`. A preview line that starts with `Yan:` is Yan. `latestAt` is UTC. Do not open instagram.com/direct. Do not mark a chat seen. Do not fetch view-once media.
- Health standing zone is `America/Los_Angeles`. `workouts.md` times are already adjusted; takeaways/identity must match that, not a second conversion.
- `timezoneAfter` and Airbnb checkout are not a boarding pass. A travel date is the itinerary's fly day.

## Mail (the since-cursor trap)

Overnight triage only scans Inbox since `mailSince`. Standing logistics live in older mail. You still have to check them.

Re-open Mail.app (personal-mail skill) when tonight's writes mention mail, a
flight, a refund, a booking, an itinerary, or say something is "not in mail"
/ "no flight number." List with `node server/apple-mail.js since --since <ISO>`.
Do not AppleScript `whose date received` on Exchange. That call stalls.
`/tmp/yanylevin-apple-mail-export` only exists while a
one-shot fill is running. After that job it is deleted. A missing dump is
expected, not a failed ingest. A quiet overnight Inbox is not proof the
confirmation does not exist.

Do not scan OneNote. Open `.cursor/skills/personal-onenote/SKILL.md` only if
a claim you are already checking is specifically about a OneNote page.

Round-trip confirmations: read every leg, not the subject-line outbound. Search Exchange first, then Google, then iCloud. Do not stop at the since-cursor window.

## How to correct

Read `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/schema.md` first.

| Kind | Where | How |
| --- | --- | --- |
| Standing / identity compiled truth | Frontmatter and Standing, or `identity.md` / `identity-school.md` / `identity-accounts.md` / `identity-logistics.md` | Rewrite the current line. Do not append into a mega-bullet. Bump `last_edited` on entity cards. |
| Dated event already on a timeline | Same card, below `<!-- timeline -->` | Append `- YYYY-MM-DD \| correction [source]`. Do not edit or delete old rows. |
| Tonight's journal | `journal/<dateKey minus 1>.md` | Same-night edit is allowed (the 02:30 pass just wrote it). |
| Older journals | leave them | Note the miss on identity/Standing. |
| Named stay / trip | `location/places.md` / `trips.md` | Rewrite the line for the **place or mode**. Keep arrive/leave/dwell. Name, address, times only. If a stay already has rooms, apps, class periods, gym sets, shower, or sleep, strip that. Indoor activity belongs in life-state (and tonight's journal if it matters). |
| Health standing | `brain/health.md` | Rewrite the compiled bullet. Do not dump takeaways. |

Then `node server/brain-graph.js` if frontmatter changed (the wrapper also runs it).

Do not invent facts. If the dump is gone and the live thread does not cover it, leave the line and say so in `notes.factCheck`.

## state.json

Keep `lastSynthesisAt`, `lastSynthesisDateKey`, `timezone`, and `cursors`. Set `notes.factCheck` to a short list of what you fixed, or that nothing was wrong. The wrapper sets `factCheck.lastAt` / `lastDateKey` after you finish.

## Anti-patterns

- Compiling news or writing the briefing todo
- Treating `handle` as speaker in a 1:1
- Reading JSON `at` as local time when `atLocal` is on the row
- Treating `timezoneAfter` or checkout as the flight date
- Treating "no new mail since cursor" as "this booking is not in mail"
- Editing last week's journal
- Touching generated index/graph/home mirror
- Git commit (the Node wrapper does that)
- Pasting full texts or secrets into cards

## Verify

Wrong speakers, times, and mail-sourced logistics (flights, refunds, bookings) are corrected. `notes.factCheck` exists. Reply with what you fixed (or that the night was clean).
