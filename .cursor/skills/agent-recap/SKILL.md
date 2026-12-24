---
name: agent-recap
description: Server job that writes the Agent Recap card for the Daily Briefing. In a chat, only when Yan asks to run it.
---

# Agent recap

The first card of Yan's Daily Briefing: what his overnight jobs did, for Yan to read at breakfast. Only his. Do not compile news, and do not write the todo or `taste.md`.

Write only the file the prompt names:

```json
{ "id": "agent-recap", "title": "Agent Recap", "category": "other", "noVote": true, "vote": null, "body": "..." }
```

`body` is plain text with no citations.

## Read

1. The fix report from the prompt: `fixed`, `open`, and `watch`. The urgent-fix job (`.cursor/skills/urgent-fix/SKILL.md`) wrote it after it checked and repaired the night.
2. The nightly status file from the prompt: `agents[]` with `ran`, `pipelineFinished`, `pipelinePhase`, `brainNotes`, `brainCursors`, `journalExists`, `serverLogTail`, `gitCommits`, `lifeState`, `healthShortcut`, and more.
3. `state.json` in the brain folder, mostly `notes` and `notes.factCheck`, and yesterday's journal there.
4. Today's `home:` commits in `git log`.
5. When the status is thin: `~/Library/Logs/personal-agent/personal-agent-server.log`, and in the home folder `location/state.json`, `health/state.json`, and `daily-briefing/chat-title-refresh-state.json`.

Cover every overnight job except the briefing itself:

- 01:00: location compose, location enrichment, health takeaways, Canvas sync
- 01:30: chat titles, life-state cleanup
- 02:30: triage, entities, synthesis, actions, lint
- 03:00: location brain, health brain, then the fact-check

## Body

**`URGENT:`** comes first, and only when the fix report has something under `open`. It is a bullet list with each `line` as it is written there, one bullet each. Add nothing to a bullet and add no bullet of your own. A job that failed, a reminder, or a problem you noticed goes in this list only through the report. With nothing open, leave out the heading too, and do not say that nothing is urgent. Nowhere else in the card is anything called urgent, a deadline included.

If there is no report, the repair job itself broke. Then the list is one bullet: "The overnight repair job did not run, so nothing was checked. Ask an agent to run urgent-fix."

**The recap** is always there: short prose on what the jobs did, what changed in the brain and journal, corrections in `notes.factCheck`, and Canvas, location, or health news worth knowing this morning. Say in one short sentence each what the repair job fixed. It is not a log dump. Do not check the facts again.

A job that is still running did not fail. The recap can start before a late job is done, and the status file is a few minutes older.

Leave these out of the whole card. Yan does not want them in the recap:

- What nightly-actions did or skipped: messages, mail, calendar events, dates, todos, and projects. Its phase only counts as one that ran.
- Reminders and other people's scheduled agents.
- What is under `watch`.

Never invent a failure or a repair. If you are unsure, say so. No secrets, whole emails, or long log blocks. Write plainly.
