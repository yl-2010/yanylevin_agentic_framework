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

1. The nightly status file from the prompt: `agents[]` with `ran`, `pipelineFinished`, `pipelinePhase`, `brainNotes`, `brainCursors`, `journalExists`, `serverLogTail`, `gitCommits`, `lifeState`, `healthShortcut`, and more.
2. `state.json` in the brain folder, mostly `notes` and `notes.factCheck`, and yesterday's journal there.
3. Today's `home:` commits in `git log`.
4. When the status is thin: `~/Library/Logs/personal-agent/personal-agent-server.log`, and in the home folder `location/state.json`, `health/state.json`, and `daily-briefing/chat-title-refresh-state.json`.
5. The `agent-recap` capsule in the last 7 `todos/<date>-daily-briefing/todo.json` in the home folder.

Cover every overnight job except the briefing itself:

- 01:00: location compose, location enrichment, health takeaways, Canvas sync
- 01:30: chat titles, life-state cleanup
- 02:30: triage, entities, synthesis, actions, lint
- 03:00: location brain, health brain, then the fact-check

## Body

Three parts in this order. Leave out one that is empty.

**`URGENT:`** is a bullet list of what needs Yan:

- A job that should have run and did not, the fact-check included.
- A failed nightly phase. If `pipelineFinished` is false or the last phase is not finished, actions and lint did not complete.
- A source with `ok=false`, or one that is missing when it normally has data.
- A stuck cursor: `mailSince`, `schoolMailSince`, `teamsSince`, `imessageSince`, `tiktokSince`, `instagramSince`, `chatHistorySince`, `screenTimeAt`, `locationEnrichmentAt`, `healthAt`. Not `appleMailFill.lastAt` or a missing `/tmp/yanylevin-apple-mail-export`. That was a one-time fill.
- Each item in `lifeState.issues` (the 5-minute log and the iPhone heartbeat) and `healthShortcut.issues` (no Health dump from the iPhone in 12 hours). Copy the detail.
- Anything else Yan must fix before something works again.

An URGENT bullet from the last 7 recaps stays until you check and the failure is gone. A quiet night is not a fix, and neither is a morning that forgot the bullet. Write the detail again from this morning's check. School OneNote signed out, or the Canvas sync leaving page links unwritten, stays URGENT until a night lists pages and writes the links.

A job that is still running did not fail. The recap can start before a late job is done, and the status file is a few minutes older. When a job has `ran: false`, or `pipelineFinished` is false, check the server log first. A start line from today with no finish line, error, or server restart (`listening on`) after it means the job is still running. Put that in the recap, not under URGENT.

An empty `issues` list means nothing is wrong, so say nothing. An old GPS pin is not urgent, and neither is location compose skipping with `no-new-points`. Sitting still sends no new points. The iPad is not the phone heartbeat. Health takeaways may skip when there is no new dump.

**`Actions:`** is a bullet list of what nightly-actions did: messages and mail sent, calendar events, home dates, todos, projects, and repo work. Find them in the commits, the `[nightly-actions]` log lines, and that job's transcript. Calendar creates are not in git, and `notes.calendar` was written before actions ran, so it does not say what was created. Before you say an event stayed off the calendar, list that day with `node server/calendar-cli.js events`. A skip belongs under URGENT only if it blocks something.

**The recap** is always there: short prose on what each job did, what changed in the brain and journal, corrections in `notes.factCheck`, and Canvas, location, or health news worth knowing this morning. It is not a log dump. Do not check the facts again.

Never invent an action or a failure. If you are unsure, say so. No secrets, whole emails, or long log blocks. Write plainly.
