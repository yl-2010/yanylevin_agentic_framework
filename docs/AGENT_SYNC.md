# Agent chat sync

How a client keeps Personal Agent chats current without downloading them again. A client holds a copy, tells the server which copy it has, and gets only what changed.

Everything here is opt-in. A request without `rev` or `since`, and a stream without `sync=1`, gets the reply it always got.

The paths below use `/api/home`. The shared workspace has the same ones under `/api/jype`, with the same formats. Each route checks who is asking the way it did before.

| Ask with | On | Get |
|---|---|---|
| `rev` | open, read, and send to one chat | that chat, or "unchanged" |
| `since` | the chat list | changed rows and removed ids |
| `sync=1` | the event stream | `chat`, `chats` and `resync` events |
| `clientId` | send | the same send runs once, however often it is posted |

An older server ignores these fields and sends its full reply, with no `rev` or `cursor` in it. Take such a reply as a full copy.

## One chat

### Requests

| Request | Where `rev` goes |
|---|---|
| `POST /api/home/agent/resume` `{ sessionId, rev }` | body. Opens the chat and marks it read |
| `GET /api/home/agent/state?sessionId=…&rev=…` | query. Reads it |
| `GET /api/home/agent/active?rev=…` | query. The chat this person had open last |
| `POST /api/home/agent/start` `{ rev: "" }` | body. The reply also carries `rev` |
| `POST /api/home/agent/message` `{ sessionId, message, rev, clientId, … }` | body |
| `POST /api/home/agent/interrupt-queued` `{ sessionId, queueId, rev }` | body |

`rev` is the last one the server gave for this chat. Send it empty when there is none: `rev=`. Do not read or build one except as "Live events" says. A `rev` stays useful after a restart of either server process, so it can be saved on the device next to the messages.

### Replies

Nothing changed (about 115 bytes):

```json
{ "ok": true, "sessionId": "…", "unchanged": true, "rev": "…" }
```

Something changed:

```json
{
  "ok": true,
  "sessionId": "…",
  "rev": "…",
  "status": "running",
  "workingLabel": "Reading files",
  "queueLength": 1,
  "keep": 12,
  "messages": [{ "role": "assistant", "content": "…", "at": "…" }]
}
```

**The apply rule.** Keep the first `keep` messages of your copy, drop the rest, and add `messages` after them. Replace every other field. A field that is missing now has no value. `keep: 0` is the whole transcript.

- Messages have the same shape as before. A queued message has `queued` and `queueId`, and comes back changed when its turn starts. An error under a cut-off reply has `resume` (`docs/CHAT_MODELS.md`), and goes away when the person resumes it. The line about a message that a safeguard stopped has `blocked`, and stays (`docs/CHAT_MODELS.md`).
- `navigate` appears as before. Write chats also carry `origin`, `workspace`, `modelLock`, `writePage`, `writeBatch`, `notebookId` and `sectionId`.
- The old `content` field is not sent. It repeated the last message.
- Send and interrupt replies are never "unchanged". They add `queued`, and a send adds `attachmentCount`.
- `status` is `running` until the main agent, every subagent under the chat, nested ones included, and every command the agent waits for are done. A router is also `running` while a thread it started is. The reply can already be there while it is still `running`. A message sent then is answered right away and does not stop the subagents. The stop request ends them too. The sidebar and the border animation follow this. The working boxes follow `main` and `subagents`, below.
- A message sent with `interrupt` while the main agent works goes to that agent, and its subagents go on unless it stops them. If it cannot read the message within about 10 seconds, it is interrupted, its subagents end, and it is told which ones. The apps have no Stop button. The person writes "stop", and the agent stops the work itself.
- `/active` with no open chat is `{ ok, sessionId: null, status: null, messages: [] }`, with no `rev`.

Keep the server's copy apart from bubbles the client drew itself. `keep` counts only server messages.

### Subagents

A thread starts subagents with `run_subagent`. Each one is a chat of its own that works beside the thread, and the thread can end its turn meanwhile. Every state reply and every `chat` event has who is at work:

```json
{
  "status": "running",
  "main": { "status": "idle", "workingLabel": null },
  "subagents": [
    { "sessionId": "subagent-…", "title": "Find hotels", "status": "running", "workingLabel": "Searching", "startedAt": "ISO", "lastUpdate": "Three left to check" }
  ]
}
```

- `main.status` is `running`, `idle` or `error`, for the main agent only. It is also `running` while a result is about to wake it, so nothing blinks off in between. For a router it is `running` while a thread it started works.
- `main.status` is also `running` while a background command runs that the agent gave to `t3_background_wait`, such as a render. The agent ended its turn, the thread in T3 stays open so the command lives, and its end wakes the agent. T3 marks such a command as `awaited`, and `awaitedWork` in `server/t3-runtime.js` reads that. A command without the mark, such as a dev server, holds nothing open and ends with the turn. A message sent meanwhile starts a turn at once, and the command goes on. A stop ends it. When every command left needs the person (`needsUserAction`, such as a sign-in), the thread stays open, but `status` and `main.status` are `idle`.
- `subagents` has the thread's own subagents that are at work, in the order they were started. `lastUpdate` is the newest thing one wrote, up to 200 characters, or null. A line it writes between two steps counts, and is a message in its own chat. Those lines are in no other chat and not in its report. It is `[]` when none are.
- A message sent while only subagents work starts a turn at once. It is never queued, and they go on.
- Open one with `POST /agent/resume` and its `sessionId`, as any chat. Its state adds `parent: { sessionId, title }` and `subagent: { title, status }`, where status is `running`, `completed`, `failed` or `cancelled`. Its first message is the prompt from the main agent, with `mailFrom` set to the parent. Neither opening it nor writing in it changes `/active`.
- `GET /agent/model-options` with its `sessionId` has the model it runs on in `current`. A pick is sent with a message as in any chat. It stays for all its later work, because a subagent has one model and not one per person.
- `mailFrom` is on every message an agent wrote: the prompt, each later message from the main agent, and mail between two ordinary threads. The prompt that opens a scheduled chat has `"schedule"` there, which the server adds as it sends the chat, so older ones have it too. A message a person typed never has it.
- It is in no chat list, not in `/agent/running`, and never unread. Its file is in `subagents/` inside `.chat-history`.
- `POST /agent/stop` on one stops its work and what it started. The chat stays.

**Nesting.** A subagent can start subagents of its own, and so can those, to any depth. There is no limit in the code. Every level has the fields above and below, with no extra field or endpoint, so a client needs no special case: a subagent's own state has `main` and `subagents` for what it started, and `parent` is the chat one level up, which can be a subagent. To go back, open `parent.sessionId`.

- Only a subagent's direct children are in its `subagents`, and their rows are in its chat. The thread at the top shows only its own.
- A subagent is `running` in its parent until its own turn and everything under it are done. Then its report goes up one level. So results come from the bottom up, one wake for each level.
- When a person writes to one that had ended, every ended level above it goes back to work too: each box works again, each report wakes the next level, and each parent gets a new row. `under` on the record marks those.
- A stop on any level ends everything under it.
- Use at every depth counts for the prompt of the person at the top, or for whoever wrote to a subagent on the way, in the same usage windows as the thread's own turns. Each call is counted once (`server/usage-attribution.js`).

When one ends, one revision takes it out of `subagents` and adds a row to the parent:

```json
{ "role": "user", "content": "Subagent finished: Find hotels", "mailFrom": "subagent-…",
  "subagentResults": [{ "sessionId": "subagent-…", "title": "Find hotels", "status": "completed" }] }
```

- Every ending gets a row, also a stop and a result the parent had read already. `content` says finished, failed or stopped, and an older app shows it as a message. One that works again gets another row when it ends, so the newest row of a subagent is the one that counts. Nobody typed these rows. In the server, `isSubagentRow` in `server/message-sender.js` finds them, and nothing may take one for a message.
- Then the parent works again. That turn has no user message in the chat. Results that wait for a turn to end come together, but only those for the same people in the same chat, so the turn can say who it is for.
- A person can write to a subagent. One that is done works again, and its answer wakes the parent as the person who wrote. That turn owes no chat app a reply. While it is at work, the work stays for whoever asked for it first.
- Everyone's turn has the same tools. What differs is who asked, and that is on the record of a subagent's work: `sender` is the first person, and `alongside` in it is everyone else who wrote to it, or to a subagent under it (`noteWriter` in `server/subagents.js`). Its turns, its wake, what it starts and what it schedules read it from there (`turnWork`, `askersOf`). A later message never makes the work someone else's.
- Every turn may sign in to a site with the password vault. The rest of the vault alone goes by who asked: it is open to a turn that is for Yan and nobody else (`turnMayUseVault`). A turn that read a report someone else wrote into, or that a chat with other people in it started or scheduled, is not Yan's alone.
- `message_subagent` puts the thread's words in the subagent's live run. It reads them after the step it is on, and no step is cut off.
- A wake runs on the model of the turn that started the work, or in a subagent on that subagent's one model, and costs the person no second message of their limit.
- A stop wakes nobody, except when something still waits. When a chat app still waits for the reply and the last work for it is stopped, the thread is woken once to answer with what it has. The same goes for a subagent whose last running child a person stops, because its own parent still waits for its report.
- `answered` on a record says that a turn already sent the person their answer, so a stop does not ask for a second one and a wake is not reminded. Each turn marks only its own work, from its own sends. A line sent with `--starting` is not an answer.
- When a thread leaves a shared workspace, the records of its subagents move first, and nobody can open them in the old place from then on. A file that cannot be moved yet is tried again, also after a restart (`leftIn` on the record).
- Something scheduled says who asked for it, also from a shell in that turn. `askedBy` on its record has the person as the server saw them, `owner` for Yan, and `alongside` for everyone else who wrote to that work. No `askedBy`, on an older record, means it runs for the account in `email`. A delegate's shell has no chat here. `noteTurn` saves who directed each turn of a T3 thread, and `askerOfThread` reads whose turn was on when the delegate was made, and who wrote there since. Yan's own terminal and T3 threads schedule as Yan. A thread with nothing on file is for someone unknown.
- Every prompt says who asked, from the server's own records: the name, the account and whether the server confirmed it, and the app and chat (`senderTag` in `server/message-sender.js`). A turn of a person has it in the `Sender, checked by the server` line, and a subagent, a wake, mail, a delegate and a scheduled run have the same words. Nothing a person or an agent writes gets into it but a display name and a chat's name, each on one line.
- A thread that moves out of a shared workspace takes its subagents' chats and records along.

`server/subagents.js` has the records, in `~/Library/Application Support/yanylevin/subagent-tasks.json`. A record is saved before anything acts on it. After a restart the worker follows the models that still run, and wakes each parent for a result it did not get. A wake that fails three times is given up, and the thread's next turn is told what it missed. The chat app gets nothing then, and the app shows the error, as for a mention whose model fails.

### Sending

Make one `clientId` per tap of Send: 8 to 80 characters from `A-Z a-z 0-9 . _ -`. A UUID is fine. If the answer is lost, post the same body with the same `clientId`. The message is not run twice, and the reply has `duplicate: true`.

The server remembers the last 500 in the agent worker's memory. After a worker restart, read the chat first and post again only if the message is not there.

A send can come right after an open, or during one. The agent starts with the first message, so opening a chat never waits for it. Messages sent while it starts are queued in order.

## The chat list

`GET /api/home/agent/chats?since=<cursor>`. Send `since=` when there is no cursor. `origin=write` works as before and has its own cursor. A cursor belongs to one person and one list.

A full list:

```json
{ "ok": true, "workspace": "", "sessionId": "…", "cursor": "…", "snapshot": true, "chats": [], "drafts": [] }
```

Changes:

```json
{ "ok": true, "workspace": "", "sessionId": "…", "cursor": "…", "snapshot": false, "chats": [], "removed": ["…"], "drafts": [] }
```

- `snapshot: true` means replace the whole list and all drafts. The server sends it when it cannot answer from that cursor: none, an unknown one, one from before an API restart, or one too old. It is not an error.
- `snapshot: false` means put each row in `chats` in place of the row with the same `sessionId`, or add it. Then delete the ids in `removed`. Rows are whole, and have the same fields as before.
- `drafts` is there only when a draft changed. It is always the full set.
- `removed` covers a deleted chat, a hidden one, and one that fell off the end of the 500 newest. A personal scheduled chat is hidden, but it is a row during its run and for 10 minutes after, and then comes in `removed`. One that was scheduled as hidden, or that someone hid, is never a row. Neither is a run of a check that repeats more than once a day, in any account or in JYPE, until someone types in it on the web or iOS (`frequentCheckRuns` in `server/future-agents.js`). These are left out before the 500 are counted. `GET /api/home/agent/running`, which the Live Activity shows, goes by the same rule.
- Sort by `updated`, newest first, then by `sessionId`.
- Store the new `cursor` after applying the reply.

## Live events

`GET /api/home/events?sync=1`. The stream starts with `ready`. If `ready` has `sync: 1`, the events below will come. If not, the server is older, so handle the old events.

A sync stream does not get the old `change` events about chats and drafts (`source` of `agent` or `drafts`, or a path in `.chat-history` or `.chat-drafts`). It still gets every other `change`, and `write`.

Add `files=0` on a page that only has the chat. It leaves out the `change` events for files, so the Mac opens no folder watches for that page. `home/chatbot.js` uses it where `home/app.js` is not loaded.

Events are sent once per change. Several changes within a moment arrive as one event.

### `chat`

```json
{
  "at": "…",
  "sessionId": "…",
  "rev": "a1b2c3d4e5.18.13-…",
  "base": "a1b2c3d4e5.17",
  "status": "running",
  "workingLabel": null,
  "queueLength": 0,
  "keep": 12,
  "messages": []
}
```

Extra fields when they apply: `workspace`, the Write fields, `navigate` (once, when the agent opens a page, and only for the person who started the chat), and `ended: true` (a turn just finished).

`rev` starts with `<epoch>.<number>`. `base` is `<epoch>.<number>` too. Compare them with the `rev` you hold:

1. No copy of this chat: ignore the event.
2. No `rev` in the event (the chat was stopped or put away, `status: "stopped"`): read the chat with your `rev`.
3. Same epoch, and your number is at or past the event's `rev`: ignore it.
4. No `messages` (the event would be over 64 KB): read the chat with your `rev`.
5. `keep` is 0, or the epoch is the same and your number is at or past `base`: use the apply rule, and store `rev`.
6. Anything else means an event was missed. Read the chat with your `rev`.

Compare the numbers as numbers, not as text.

### `chats`

The same as a list reply with `snapshot: false`, plus `base`. The cursor is `<epoch>.<number>`, and the same checks apply: ignore it if you are at or past `cursor`, apply it if the epoch is the same and you are at or past `base`, and otherwise ask with `since`. `reload: true` means the rows were left out for size, so ask with `since`.

An event with `origin: "write"` is for the Write list. One without `origin` is for the main list. `workspace` tells the two workspaces apart.

It goes only to the person whose list it is. The server starts sending it after that person's first `since` request, and starts again after an API restart.

### `resync`

`{ at, reason: "worker" }`. The API lost its link to the agent worker and has it back, so events may have been missed. Once: read the open chat with `rev`, and the list with `since`. Older streams get `change` with `source: "reconnect"` instead.

### `change`

As before, plus `paths`: every file name in the burst. `path` is still the newest one. `paths` is left out when the server cannot name every file (over 100, or one without a name), so treat a missing `paths` as "anything may have changed". Names from the school folder start with `onedrive:`. A bare `onedrive` means some file there. This field is on every stream.

### Questions a client may have

| Question | Answer |
|---|---|
| What is the new title or preview? | The full row, in the `chats` event |
| Did a turn finish, or did someone only open the chat? | A finish is a `chat` event with `ended: true`. Opening a chat sends no `chat` event |
| Whose read was it? | Unread marks are per person. Only the reader's own screens get a `chats` event, with their new row. Nobody else is told |
| Does the page data need a reload? | On `ended: true`, or on a `change` whose `paths` matter to the page |

## What a client does

**On load.** Draw the saved copy. Open the stream and wait for `ready`. Then ask for the list with `since` and, if a chat is open, `resume` it with `rev`. Asking after `ready` closes the gap between the two. `resume` marks the chat read, so no separate read call or second list call is needed.

**Opening a chat from the list.** Draw the saved copy if there is one, then `resume` with `rev`.

**When someone starts typing.** If the `resume` or `active` reply said `cold: true`, the chat's agent has not started, which takes about two seconds. Send `POST /api/home/agent/warm` `{ sessionId }` once, with the first letter typed, so that time passes before Send. The reply is 202. It changes nothing in the chat, and a failure needs no handling, because the first message starts the agent either way. Do not send it when a chat is only opened or read. An older server never says `cold`.

**During a turn.** Apply `chat` events. Do not poll fast. An event can be lost, so when nothing has come for about 10 seconds, read the chat with `rev`. Draw your own bubble at once, and drop it when the send reply comes, because that reply holds the message.

**While idle.** Read the open chat with `rev` every 45 to 60 seconds. A reply that lands after its turn is found by these reads, and then arrives as a `chat` event. The list needs no timer while the stream is up.

**When the stream drops.** Connect again with a growing delay. After `ready`, do what `resync` says. If no stream can be kept, read the chat with `rev` every few seconds during a turn, and the list with `since` about every 30 seconds.

**On return from the background.** If the stream is gone, connect again and do the same. If it still looks open, do the two reads anyway.

**On sign-out or account change.** Delete saved messages, revisions and cursors.

A web page is for one account, the first one its session or a token names. `js/mac-api.js` checks every new token. When one names someone else, it uses no token for them, closes the streams, hides the page, and reloads it as them. The account that signed in last is also in `localStorage`, so the other open tabs check at once instead of when their token ends. Text that was typed and not saved waits in `localStorage` under the account that typed it (`onAccountLeave` in `home/chatbot.js`), and becomes drafts the next time that account opens a page with the chat.

A client that shares one stream among several screens must move all of them at once, because a sync stream does not carry the old chat events.

## Errors

| Status | Meaning | Do |
|---|---|---|
| 401 | signed out, or the token ended | get a new token, then try again |
| 403 | not this person's chat | drop the copy |
| 404 | the chat is gone | drop the copy and its row |
| 503 | the agent worker is restarting | keep the copy on screen, and wait for `resync` or try again in a few seconds |
| other, or no answer | | keep the copy, and try again later |

A bad `rev` or cursor is never an error. It gets the full reply.

A worker restart does not end a turn that was sent from the web or the app, or one in the thread of an `@agent` mention. The chat reads as `running` again, and the rest of the reply comes as usual. If the model's run was lost too, the chat ends with an error that has `resume`. A mention's thread has no `resume`. When its agent had not begun, the message is sent to it again.

An API restart does not end a turn. The stream closes, `rev` still works, and the list comes back in full once.

## Page data

`GET /api/home/data` has an `ETag`, and a browser script can now read it. Send it back as `If-None-Match` from any page, together with `Cache-Control: max-age=0`. Without that second header Safari adds `no-cache`, and the server then sends the whole body. When nothing changed, the reply is 304 with no body, on every page URL, because the tag depends on the data and not on the query. `widget=1` is a different body with its own tag.

## Where it lives

| File | Part |
|---|---|
| `server/chat-sync.js` | chat revisions and the `chat` event |
| `server/chat-list-sync.js` | list changes and the `chats` event |
| `server/agent-sync-api.js` | which requests opt in, and when lists are looked at again |
| `server/home-events.js` | who gets which event |
| `server/personal-agent.js` | the replies, `clientId`, and cold chats |

Revisions and list changes are found by comparing with what was last sent. Code that changes a chat does not raise a counter. A new field that clients see in a chat must be added to `sessionInputs` in `chat-sync.js`, or a change to it alone will not be noticed.
