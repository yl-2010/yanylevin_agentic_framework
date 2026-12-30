---
name: future-agents
description: Schedule a reminder or anything else that has to happen later. Use whenever part of a request has to wait.
---

# Future agents

A future agent is a full Personal Agent or JYPE agent that runs once, later, with the same tools, prompt, and history as this chat.

Schedule one in the same turn whenever part of the ask has to wait. A hint is enough: "remind me", "send it later", "once we're done", "when class ends", "tomorrow morning". Do the part you can do now, such as the page, the draft, or looking up the time, and schedule the rest. Do not just say you will remember. If you did not schedule it, nothing will run.

To be told when a Canvas assignment is graded, use `start_grade_watch` (grade-watch skill) instead.

## In a chat

Call `schedule_future_agent`:

- `runAt`: a Pacific clock time in ISO, like `2026-12-01T09:35:00-08:00`.
- `prompt`: the task in plain words. It is shown as the first message in the new thread.
- `context`: what the later agent cannot work out alone, such as the live URL, who asked, which chat, and what you finished. It is not shown.
- `repeatMinutes`: only for a repeat. 30 is every half hour, 1440 is every day, and 10080 is every week. It counts from `runAt`, so set `runAt` to the time the person wants. A repeat of whole days keeps that clock time in Pacific time, also when the clocks change. A slow or late run moves nothing. A run missed while the server was down goes once, late, and the next one is back on time. The later run calls `cancel_future_agent` when the updates should stop.
- `model` and `effort`: leave them out for Sonnet at medium. Any Claude model works, `haiku`, `sonnet`, `opus`, or `fable`, at `low`, `medium`, `high`, `xhigh`, or `max`. Use what they ask for. Otherwise pick a cheaper one for a simple check that repeats often, and a stronger one only when the task needs it. Each run of a repeat keeps the choice.
- `history`: whether its thread is in the chat list. You decide, and most of the time you leave it out. A personal thread is then listed during its run and for 10 minutes after, and a JYPE thread stays listed. Pass `hidden` when they asked for it. One that repeats more than once a day is always hidden, whatever you pass. Pass `shown` only when they asked to keep a personal thread in the list for good.

The tool copies this session's Teams or iMessage chat, so do not pass a chat id. Do not run the CLI from a live turn, and do not schedule a second copy into another chat.

To change the model, the effort, the repeat, or `history` of one that has not finished, call `update_future_agent` with its `sessionId` and only what changes. For `history`, `default` is what leaving it out does. Do not cancel it and schedule a copy for that. A new time or prompt does need a cancel and a new one. A repeat gets a new `sessionId` for each run, so take the current one from `pending`, or your own session if you are the run.

It returns `runAtLocal`, `replyChat` (where the later run answers), and `pending`. If `pending` has another job for the same task, cancel that one. Tell them the clock time, not "at the end of the period". No thread is in the chat list before its first run starts, whatever `history` says, and one canceled before that stays out. A personal thread is in it during its run and for 10 minutes after, unless it is hidden, and stays for good once the person writes in it from the web or iOS. A JYPE thread is listed from the start of its run, unless it is hidden. Until then it opens from its card on the dashboard. Each run of a repeat has its own thread, so the next one is hidden until it starts. Do not mention the list unless they ask.

### Hidden

A hidden agent is never in the chat list or the phone's Live Activity, not even while it runs. Only that changes. It sends its messages as usual, its card is on the dashboard, and a search of the past chats finds its thread.

A check that repeats more than once a day is always hidden, in every account and in JYPE, until someone types in that run's own thread on the web or iOS. `history` `shown` does not change that. Always use `repeatMinutes` for such a check. The server also recognizes a chain, where three or more runs of the same prompt in the same chat each scheduled the next one, but its first two runs are listed until the third one is scheduled. A one-time reminder and a daily or slower job are not affected. The rule is `frequentCheckRuns` in `server/future-agents.js`.

Each run of a `repeatMinutes` repeat stays hidden by itself. An agent can also go on by scheduling the next one itself, and then it has to pass `history` `hidden` again. The server puts that in the prompt of every hidden agent, so do not write it in `context`. If you are a hidden agent, do it for the next agent of the same task. For another task, choose again.

## In T3 Code

There is no tool, so run this from the repo root:

```bash
node server/future-agents.js schedule --at "2026-10-13T09:35:00-07:00" --prompt "Send the link in this Teams chat." --context "URL https://yanylevin.com/example/. Yan asked in this Teams chat." --workspace personal --email you@example.com --teams-chat "19:example-chat@thread.v2"
node server/future-agents.js list
node server/future-agents.js update --session <id> --model haiku --effort low --repeat 5
node server/future-agents.js cancel --session <id>
```

`--workspace` is `jype` or `personal`, and `--email` is the signed-in user. Pass `--teams-chat` or `--imessage-to` only for the chat that asked. That id is an example, not a real chat. `--history hidden`, `--model`, `--effort`, and `--repeat` work as above, and `list` shows the model and repeat of each and whether it is `hidden`. `update` takes `--history` too. If it says the local socket is down, say so. Nothing was scheduled.

## What time

For a period, a bell, or "the end of class", use the class-schedule skill and that person's `home/<email>/schedule.json`, including `dayOverrides` for the date. `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/JYPE/schedule.json` has trimester dates, not bells.

To have something ready at the bell, schedule it 5 minutes before the period ends.

## How it runs

The server writes the first message, and your `prompt` is its second paragraph:

```
Agent scheduled for Thu, Jan 15, 2026, 9:35 AM PT:

Send the biology MA link in this Teams chat.
```

- It answers in the chat that asked, with that chat's history and write limits. A mention in the JYPE group answers in the group and lives in JYPE history. A private DM answers in that DM, never in the group. A schedule from the web or iOS stays in the app unless the task says to send somewhere.
- An update sent partway through goes to that chat only through `send_chat_message` with `origin` or `both`.
- A repeating check can stay silent. Say so in the prompt: reply only when something changed, and otherwise reply with exactly `(no update)`. `(no response)` works too. The server posts neither to Teams or iMessage.
- It can schedule another future agent.
- When the task opens a page, put the closing command in `context` too, the one with `--close` and a session name from the personal-browser skill. A repeat that leaves one tab open each run fills the browser.

## A page they want held

Build and deploy it now with the create-fun-site skill. Only the link waits. Its `held-link.md` says when a send can be scheduled and when to tell them to ask. Put the URL in `context`, never in `prompt` or in this reply.
