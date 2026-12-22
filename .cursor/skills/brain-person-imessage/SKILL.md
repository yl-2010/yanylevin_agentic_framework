---
name: brain-person-imessage
description: One-time import of one person's iMessage history into the brain. Only when Yan asks for that import.
---

# Person iMessage fill

A one-time fill of one person's brain folder from Yan's whole iMessage history with them, one month per run. Only for Yan, never another user. `server/brain-person-imessage-fill.js` makes the dump, starts each run, and deletes the dump.

## Month run

Read `schema.md` in the brain folder first and follow it. Then read the whole dump file the prompt names, every line. Open no other dump and not `chat.db`. Each line is

`ISO | 1:1-or-chat | yan-or-them-or-handle | text`

`1:1` is the private thread, and any other name is a group they share. `yan` is Yan, `them` is this person, and anyone else is a handle in that group.

Get the real facts: who they were to each other, hangouts, school, family, jokes that lasted, other people named. "Active in group chat" is not enough for a month. If a brain file says the export had no text, replace that, also on a timeline. This dump has the text.

## Write

- In this person's folder: `person.md` (summary, Standing, timeline), `relationship.md` (how Yan knows them, his view of them), `beliefs.md` (beliefs, motives, how they talk, hobby horses), `threads.md` (open items with Yan), `schedule.md` (recurring only, never one date), and `notes.md` (the rest).
- `notes.md` has one `## Month YYYY` section per month, in calendar order. Write or replace this month's and keep the others.
- Timelines are append-only: `- YYYY-MM-DD | fact [iMessage]`, in America/Los_Angeles. Skip duplicates.
- When the month states a fact about someone in `people/index.md`, or clearly about a group or org, update that card too. Do not create people. If several share a first name, skip it.
- Keep every file. Never delete or empty one, and never create an empty one. Merge into Standing.
- Write facts, never message text. Do not invent, and keep the uncertainty labels.
- Do not edit `people/index.md`, `people/graph.md`, or `home/`. Do not run git or scripts.

Reply with one line: the month, the facts you added, the other cards you touched.

## Compile run

The dump is gone, so open nothing under `/tmp`. Read `schema.md` and every file in this person's folder. Rewrite the summary, Standing, and the typed files so they cover the whole history, not only the last months. Never drop an older fact to make room. The timeline does not change. Update `last_edited`. Reply with the files you tightened.
