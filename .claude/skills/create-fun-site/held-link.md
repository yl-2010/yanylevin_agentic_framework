# Holding the link

Read this when the page is for something that has not happened yet, or they said not to send the link. Build and deploy now anyway.

Say the site is ready, and either the clock time the link will show up or that they can ask for it. No path and no hex in the reply, Teams, iMessage, email, or any tile.

## When to schedule the send

Schedule a future agent only when a record gives you one clock time. Send 5 minutes before the end.

- **An assessment todo** with `dueDate` and `dueTime`. Check whether that time is the start or the end, because in-class work often stores the period start. Get the end from the class-schedule skill and that person's `home/<email>/schedule.json`, including `dayOverrides`.
- **A calendar event** with a real end, or a bell you resolved for a named class on a named date.
- **A timed exam** whose end you calculated from a known length.

A guess gets no future agent: "when we finish the book", "after the unit", a date with no time, or two possible periods. Tell them the site is ready and they can ask for the link.

## How

Read the future-agents skill. In a Personal Agent or JYPE chat, call `schedule_future_agent`, which copies the chat by itself. On Cursor Desktop, from the repo root:

```bash
node server/future-agents.js schedule --at "2026-10-13T09:35:00-07:00" --prompt "Send the site link in this chat. The URL is in your context. Send that URL and stop." --context "Live URL https://yanylevin.com/<folder>/. Already deployed. Who asked, and which chat." --workspace jype --email you@example.com --teams-chat "<id>"
```

- The prompt is a visible bubble, so the URL goes in `context`.
- Pass `--teams-chat` or `--imessage-to` when the reply has to leave the app.
- If `pending` already has this send, cancel the old one.
- The future agent only sends the link. It does not rebuild the site.

If the event is already over, or they ask for the link, give them the live URL and cancel any pending send.
