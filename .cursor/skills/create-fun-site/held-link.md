# Holding the link

Read this when the page is for something that has not happened yet, or they said not to send the link. Build and deploy in this turn anyway.

Leave the URL out of the reply, Teams, iMessage, email, and any tile. Say the site is ready. Say when the link will show up, as a clock time, or say they can ask for it. No path and no hex.

Schedule a future agent only when you can name one clock time from a record.

Confident:

- The assessment todo has `dueDate` and `dueTime`, and you have checked whether that time is the start or the end. In-class work often stores the period start. Open `.cursor/skills/class-schedule/SKILL.md` and that person's `home/<email>/schedule.json`, including `dayOverrides`. The send is 5 minutes before the period ends.
- A calendar event with a real end, or a bell you resolved for a named class on a named date. Same 5-minute buffer.
- A timed exam whose end you calculated from a known duration. Send 5 minutes before that end.

A guess does not get a future agent. "When we finish the book", "after the unit", a date with no time, or two possible periods. Tell them the site is ready and they can ask for the link. Still no URL.

Read `.cursor/skills/future-agents/SKILL.md`. In Personal Agent or JYPE chat, call `schedule_future_agent`. On Cursor Desktop, from the repo root:

```bash
node server/future-agents.js schedule --at "2026-10-13T09:35:00-07:00" --prompt "Send the site link in this chat. The URL is in your context. Send that URL and stop." --context "Live URL https://yanylevin.com/<folder>/. Already deployed. Who asked, and which chat." --workspace jype --email you@example.com --teams-chat "<id>"
```

The prompt is the visible bubble, so the URL stays in `context`. Pass `--teams-chat` or `--imessage-to` when the reply has to leave the app. The in-chat tool copies the chat on its own. If `pending` already has this send, cancel the old one. Tell them the clock time you picked. Leave the URL out of that reply.

The future agent's only job is to send the link. It does not rebuild the site.

If the event is already over, or they asked for the link, reply with the live URL. If a future agent is still pending for that send, cancel it so the link does not go out twice.
