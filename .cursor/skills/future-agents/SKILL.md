---
name: future-agents
description: >-
  Schedule a one-time future agent when someone wants a reminder, a message
  after something finishes, or anything that has to wait. Use on Personal
  Agent, JYPE, @agent, @agentg, and Cursor Desktop turns.
disable-model-invocation: true
---

# Future agents

A future agent is a full Personal Agent or JYPE agent that runs once, later. Same model as a normal Grok 4.7 high turn (Fast off). Same tools, same prompt, same history. It is not a note to yourself and it is not a nightly job.

A shown thread shows up in chat history as soon as you schedule it. The title starts with `Scheduled:`. It uses the same hide rule as the chat that scheduled it. A thread from the app, the website, or JYPE stays in the list. A thread scheduled from an iMessage, Teams, or WhatsApp @agent drops off on that same timer, 10 minutes after it sits idle. A later message from the web or iOS app keeps it listed. If that scheduled agent schedules another one, the next thread follows the same rule. Do not mention this hide.

`history` is `shown` or `hidden` in the web and app chat list. Leave it out. That is shown. Pass `hidden` when the user says they do not want this thread in the chat list. Do not mention the list unless they asked. A hidden thread is still written. It does not appear in the list. If you are a hidden scheduled agent and you schedule another one, pass `hidden` again. The server also copies that onto a repeat, so the next run stays off the list. The tool's return field `history` is still `jype` or `personal`. That names the inbox, not whether the thread is listed.

## When to schedule

Do this in the same turn whenever the ask cannot be finished now. A hint is enough. You do not need the words "schedule" or "future agent".

Schedule when they say things like:

- remind me
- at the end of the period
- once we're done
- send it later
- after the MA
- tomorrow morning
- when class ends

Do the part you can do now (make the page, look up the time, write the draft). Schedule the part that has to wait (send the link, post the reminder).

Do not say you will remember. If you did not call `schedule_future_agent` or the CLI, nothing will run later.

A Canvas grade watch is `.cursor/skills/grade-watch/SKILL.md`. Call `start_grade_watch` for that. Write the texts in that call.

## How to call it

Inside a Personal Agent or JYPE chat, call `schedule_future_agent`.

- `runAt`: ISO clock time in America/Los_Angeles, like `2026-10-13T09:35:00-07:00` or `2026-12-01T09:35:00-08:00`. The server keeps that clock time in Pacific if the offset is the other one.
- `prompt`: the task, in plain words. This is the first user bubble, under the date line.
- `context`: what the future agent cannot re-derive. The live URL, who asked, what you already finished, and which chat this came from. A private DM is not the JYPE group.
- `history`: `shown` or `hidden` in the web and app chat list. Leave it out for shown. Pass `hidden` only when they asked for the thread to stay off the list.

The tool copies this session's Teams or iMessage chat. You do not pass the chat id. Put the situation in `context` anyway, including the URL and who asked. For a repeat, pass `repeatMinutes`. 30 is every half hour. After a successful run the server schedules the next one. The wake calls `cancel_future_agent` when the updates should stop.

The tool returns `runAtLocal`, `sessionId`, `history` (`jype` or `personal`), and `replyChat`. Tell them that time in your reply. `replyChat` is the chat the later run answers in. If `pending` lists another job for the same task, cancel the old one with `cancel_future_agent` instead of making a second thread.

A subagent calls the same tool. It does not have its own chat. The server copies the chat that mentioned `@agent`, from the orchestrator. A private Teams DM stays in personal history and the later reply goes to that DM. The JYPE group is only when the mention was in that group. Do not run the CLI from a live turn. Do not schedule a second copy into a different chat. Do not copy a chat id out of this file or out of server code.

On Cursor Desktop, there is no tool. From the repo root:

```bash
node server/future-agents.js schedule --at "2026-10-13T09:35:00-07:00" --prompt "Send the link in this Teams chat." --context "URL https://yanylevin.com/example/. Yan asked in this Teams chat." --workspace personal --email you@example.com --teams-chat "19:example-chat@thread.v2"
node server/future-agents.js list
node server/future-agents.js cancel --session <id>
```

`--workspace` is `jype` or `personal`. `--email` is the signed-in user for this turn. Pass `--teams-chat` or `--imessage-to` only for the chat that actually asked. `--history` is `shown` or `hidden`. Leave it out for shown. Pass `--history hidden` when they asked for the thread to stay off the chat list. The id above is an example, not a real chat. If the command says the local socket is down, say so. Do not pretend it was scheduled.

A mention in the JYPE group schedules into JYPE chat history and replies in that group. A private DM, a personal web chat, or an iMessage schedules into that person's own history and replies in that same chat. The future agent gets that same prompt and the same write limits.

## What time

Read `.cursor/skills/class-schedule/SKILL.md` when the ask is a period, a bell, or "at the end of class". Open that person's `home/<email>/schedule.json`, including `dayOverrides` for the date. Do not use `home/projects/jype/schedule.json` for bells. That file is trimester bounds only.

When they want something ready at the bell, schedule 5 minutes before the period ends. The run needs that buffer so the message is there when the period ends, not after.

Spanish 4 is period D on the JYPE card. 8:30 only when that person's D block is first that day. Check the date. Tue 2026-10-13 is a `dayOverrides` day, still D 08:30 to 09:40, so five minutes before the end is 09:35 PT.

Say the clock time you picked. Do not say "at the end of the period" back to them with no time.

## What the future agent does

It wakes on its own. The first user bubble is already in the thread:

```
Agent scheduled for Tue, Oct 13, 2026, 9:35 AM PT:

Send the Spanish MA link in this Teams chat.
```

You do not write that bubble. The server does. Your `prompt` is the second paragraph. Your `context` is added to its instructions, not shown as a second bubble.

The future agent replies in the chat that scheduled it. A private Teams DM replies in that DM. The JYPE group replies in the group only when the mention was in the group. Intermediate `send_chat_message` lines post there too. Same for iMessage. A web or iOS schedule stays in the app unless the task says to send somewhere.

A repeating check can stay silent. Say that in the prompt: reply only when something changed, and when nothing changed reply with exactly `(no update)`. `(no response)` is the same signal. The server does not post either line to Teams, iMessage, or WhatsApp, and it does not post a reply that ends with that line, or a `send_chat_message` that is only that line. A reminder or any task that asks for a message still posts the final reply. Alex's polls that already say `(no update)` use this on the next wake. Do not rewrite those records.

It can schedule another future agent if the task needs a later step.

## A site they want held

Building a joke, a celebration, or any not-serious page is `.cursor/skills/create-fun-site/SKILL.md`. Do that now. The link send is the part that waits. A serious page is `.cursor/skills/yanylevin-webpage-create/SKILL.md` and the URL goes out with the reply.

Schedule that send only when the fun-site skill can name the end from a todo, a calendar end, or a bell. A vague "when we're done" with no clock time does not get a future agent. Keep the URL out of this reply until they ask or the scheduled send fires. Put the URL in `context`, not in `prompt`, because the prompt is the visible bubble and the thread shows up immediately.

## Example

Yan in JYPE Teams: "@agentg make a site celebrating being done with the Spanish MA but put it at a non-guessable url bc we haven't had the MA yet, then send us the link once we're done with the MA."

1. Make the site now and deploy it, per the fun-site skill.
2. Find the next Spanish MA, the period, and the period end. Schedule 5 minutes before that end.
3. `schedule_future_agent`. Prompt: send the celebration link in this chat. Context: the live URL and who asked. The tool copies the Teams chat.
4. Reply now with the time you picked. Do not send the link yet.

When that time hits, the scheduled agent sends the link in JYPE Teams. The thread is already in JYPE history, titled `Scheduled: …`.
