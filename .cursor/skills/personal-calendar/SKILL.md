---
name: personal-calendar
description: Read or change Yan's Apple Calendar, such as appointments, family events, and travel.
---

# Apple Calendar

**Whose chat.** This is Yan's, on `you@example.com`. In a web or app chat that someone else is signed in to, skip this skill.

These commands change the live calendar on the Mac Studio. Live context already lists today and tomorrow. Use this for other days, or to change something.

```bash
node server/calendar-cli.js list
node server/calendar-cli.js events --from 2026-08-16T07:00:00Z --to 2026-08-18T06:59:59Z
node server/calendar-cli.js create --title "Dentist" --start 2026-08-20T16:00:00Z --end 2026-08-20T16:45:00Z --calendar "iCloud Personal" --source iCloud
node server/calendar-cli.js create --title "No school" --start 2026-09-07T07:00:00Z --end 2026-09-08T07:00:00Z --all-day --calendar "iCloud School/Work" --source iCloud
node server/calendar-cli.js create --title "Dinner with Alex" --start 2026-08-20T02:00:00Z --end 2026-08-20T04:00:00Z --calendar "Calendar" --source Exchange --attendees "you@example.com"
node server/calendar-cli.js update --id "<eventIdentifier>" --title "Dentist (moved)"
node server/calendar-cli.js delete --id "<eventIdentifier>"
```

Output is JSON. Take the `id` for an update or a delete from `events` or `create`. `delete` records the event itself in `home/you@example.com/calendar/deleted-events.jsonl` and `home/you@example.com/deleted.md`.

macOS refuses the calendar to `t3`, which agent chats run in. The command then has the API do the work, by itself, so use it the same way everywhere. Do not script Calendar.app from a chat. It hangs on a permission dialog.

- **The API is not running:** check `curl -sS http://127.0.0.1:3004/health` and try again in a minute.
- **The API did not finish the command:** it may still have run. Read that day's events before you try again.
- **Calendar access denied:** the API lost its own access. Give `node` Full Access yourself in System Settings, Privacy & Security, Calendars (personal-computer skill). A switch for `t3` there does not help. Never run `tccutil reset`, which wipes the Calendar permission of every app, and never edit the TCC database.

## Before you create

List that day's events first. The command refuses an event that is already there, or that Yan deleted before. A similar title at the same start is the same event: ignore case, year numbers, a plural last word, and advisor against advisory.

- `skipped: deleted-identical` or `skipped: already-on-calendar` means stop. Use `--force` only when Yan asked for that exact event back, and then remove its `deleted.md` row and its line in `deleted-events.jsonl`.
- A different time, place, or link is a new event. Update the live one, or create it if the old one was deleted.

## Start and end

Pass a real `--start` and `--end`. If the message has no time, look in the thread, the mail, the invite, the official page, and any earlier copy of the event. The end is when it finishes. Use the published length or the length of the last copy. One hour is a default only for a short appointment with no published length.

`--all-day` is only for a date with no clock time, such as a holiday, a birthday, or a delivery window. Start at local midnight and end at the next local midnight, or at the midnight after the last day. A timed event of 20 hours or more is refused. To turn a wrong all-day event into a timed one, pass `--all-day 0` with the new start and end.

If you still have no start and end, do not create the event. Say what you could not find. Never invent a day nobody named.

## Which calendar

Do not ask which one. A new event goes on iCloud. If it invites someone, it goes on Exchange. Never create on Google.

Pick the category in this order:

- Family if a family member is part of it. Family wins even when the topic is also school.
- School/Work for school, work, college prep, ExampleCo, debate, and college visits. A hangout with friends is not school.
- Personal otherwise. Friends are Personal. Unclear is Personal.

| | No guests | With guests, add `--attendees a@b.com,c@d.com` |
| --- | --- | --- |
| Personal | `--calendar "iCloud Personal" --source iCloud` | `--calendar Calendar --source Exchange` |
| School/Work | `--calendar "iCloud School/Work" --source iCloud` | `--calendar "Outlook School/Work" --source Exchange` |
| Family | `--calendar "iCloud Family" --source iCloud` | `--calendar "Outlook Family" --source Exchange` |


A guest's address comes from their people card or Contacts. Never move an existing event to another calendar, because that resends the invites.

## Meeting links

If the source has a join, register, or booking URL, put it on the event. An event that only says "virtual" or "Zoom" is not done. Write the URL to `--location`, to `--url`, and as one line in `--notes` (`Zoom registration: <url>`). If you cannot get it this turn, say so.

## What belongs here

Events Yan is showing up for: appointments, meetings, meals, hangouts, travel, reservations. These stay off unless he asked for that item:

- Homework, Canvas assignments, and todos. They go on the home dashboard. If he asks for one on the calendar, write the event and keep the todo.
- College marketing, and info sessions he did not register for. A date in an email is not an event.
- The weekly school college-visit list. Add a visit only when he said he signed up or there is a form receipt.
- Optional school outings without a signup confirmation, a form receipt, or his word. A school newsletter announcement is not enough.
- The bell schedule.

Nightly actions follows these same rules, and leaves an event the realtime agent already filed.
