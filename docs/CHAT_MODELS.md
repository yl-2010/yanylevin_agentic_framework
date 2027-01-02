# Chat model selector

A person picks a model and a reasoning level in the web and app chat. The server decides what they may pick and what a message costs. The clients only draw it.

Code: `server/chat-models.js` (who may pick what, limits, refunds), `server/personal-agent.js` (sends), `server/index.js` and `api/home-api.js` / `api/jype-api.js` (routes).

## Who gets it

| | Full access |
|---|---|
| Starts on | Opus 5.6, high |
| Models | Sonnet, Opus, Fable |
| Reasoning | low, medium, high, xhigh, max |
| Limits | none |

A capped account has its own list, `CAPPED_POLICY` in `server/chat-models.js`, and its messages count against its @agent limits.

The selector has no Max column, on the web or in the app. Yan, 2026-12-28. The server still lists `max` and runs it, for a scheduled agent for example, and each client drops it. A chat, a default or a saved pick on Max shows as xhigh, and the next message from that chat is sent at xhigh.

"Chat about Yan" (`api/chat.js`), Write chats, scheduled agents, and mentions on other platforms do not use the selector.

## Reading the options

`GET /api/home/agent/model-options` and `GET /api/jype/agent/model-options`, with an optional `?sessionId=`:

```json
{
  "me": "3f9a1c0b7d52",
  "models": [
    { "key": "opus", "name": "Opus", "version": "5.6", "efforts": ["low", "medium", "high"], "limited": true, "resetAt": "2026-12-22T08:00:00.000Z" }
  ],
  "default": { "model": "sonnet", "effort": "medium", "fast": false },
  "current": { "model": "opus", "effort": "high", "fast": false }
}
```

- `me` is this person's sender id, the same one a failed message carries. See "A model with no capacity".
- `key` is `haiku`, `sonnet`, `opus` or `fable`. Draw the models in array order.
- `current` is this person's last sent choice in this chat, or their start. Each person in a shared chat has their own.
- With full access, a chat that a mention started opens on the model it already ran on. If that model is not in the person's list, it is listed for that chat only.
- An empty `models` means the chat has one fixed model (Write). Hide the selector.

## Sending

`/agent/start` and `/agent/message` take `modelChoice: { model, effort }`. Without it, the server uses `current`. The old `model` field is ignored. The choice may change on any message.

| Status | Body | Meaning |
|---|---|---|
| 429 | `{ code: "model_limit", error, model, resetAt }` | That model is used up. Nothing ran. |
| 403 | `{ code: "model_not_allowed", error }` | Not theirs to pick. |
| 429 | `{ code: "queue_full", error }` | Too many messages are waiting in this chat. |

`error` is ready to show. `/agent/start` spends nothing. It refuses a used-up model only when the request names it.

## Voice

The Voice tab in the app has the same choices. It reads them from `GET /api/home/agent/model-options` without a `sessionId`. It sends the pick with each recording, in the multipart form of `POST /api/home/agent/voice/recording`, as one more field next to `audio`:

```
Content-Disposition: form-data; name="modelChoice"

{"model":"opus","effort":"high"}
```

- Each model has its own hidden voice router. It lasts, and it has its own history and threads. A recording goes to the router of its model, so a follow-up finds only threads that model's router started. The session ids are under `routers` in the person's `desk.json` (`server/voice-agent.js`). The reasoning level is not part of the key.
- The router and the thread it hands the recording to both run on the pick, level included. A follow-up with another level moves its thread to that level. The thread keeps the pick as its `modelChoices`, so the selector shows it when the thread is opened in Chat.
- The reply cards are one list for all models.
- The server saves the last pick a person sent, under `lastPick` in the same `desk.json`. The Watch sends `device` as `watch` and no `modelChoice`. Its recording runs on that pick and goes to that model's router. With nothing saved, it runs on Opus, medium. A recording without a pick never changes the saved one.
- Without the field from any other device, as from an older app, the recording goes to the Sonnet router. That router and every thread it uses run on Sonnet, medium. The one router from before 2026-12-29 is now the Sonnet one.
- A model or level that is not theirs gets the 403 above, and a field that is not JSON gets a 400. The recording is not taken.

## Mentions

`@agent` runs on Haiku, `@agent+` on Sonnet, `@agent!` on Opus, and `@agent$` on Fable. `messageMentionCommand` in `server/imessage-mention.js` reads the command from the message. A plain `@agent` is Haiku, whatever else the text says. Each chat has one hidden router for each command.

A router hands a mention only to a thread on the model of that mention, an existing one or a new one. The same holds for a recording and for an app message typed into a router, where the pick is the model. `runsOnMentionModel` in `server/personal-agent.js` is the rule. The reasoning level does not count.

- The router is shown only the threads that pass, on this chat and from other chats.
- `deliverMentionForward` checks again when the router names one. A thread on another model never gets the message. It goes to a new thread on the right model, once.
- A thread's model is its `modelLock`, or the pick of a voice thread. If that is missing or unknown, or someone picked another model in the thread, it does not match.
- A thread is told about recent work on other models that the message could be about: threads of this chat, and work the same person started in another chat. It gets the title and the chat file, so "try this again" makes sense. An existing thread is told only about work that is still running.
- A thread can write to a thread on any model with `message_agent`. Mail waits until that thread is done. With `now`, it stops the work and is read at once, if the same person started that work and that person could use its command without a cap.

## Speed

Every run is at standard speed. Claude's fast mode is billed to paid credits, so no choice, setting or tool here can ask for it, also when the account has credits. Yan, 2026-12-28.

- `deploy/t3-agent-home/claude-settings.json` sets `CLAUDE_CODE_DISABLE_FAST_MODE`, so an agent does not take it over from a person's own Claude Code settings, and a subagent cannot turn it on.
- A saved chat, a waiting message, a scheduled agent or a request that still says `fast` runs as usual. The value is ignored.
- `default` and `current` keep `"fast": false`, because an app from before 2026-12-28 cannot read them without it. Remove `forClient` in `server/chat-models.js` once no phone has that app.
- Older usage rows can have a `-fast` suffix.

## Scheduled agents

A scheduled agent runs on any model in `MODELS` in `server/chat-models.js` at any level in `EFFORTS`, whoever it is for, so a new model there is open to it too. With none named it runs on Sonnet, medium.

- `schedule_future_agent` and `update_future_agent` take `model` and `effort`. The command line has `--model`, `--effort`, and `--repeat`. See the future-agents skill.
- The record keeps the choice in `modelLock`, such as `haiku:low`. A repeat hands it to its next run, and the chat file keeps it for a later message in that chat. An old `opus` or `sonnet` means that model at its usual level.
- An unknown model or level is refused with the list of valid ones. If somebody writes one into a record by hand, the run is marked failed and nothing else runs in its place.
- T3's `ultrathink` and `ultracode` are not in the selector, so they are not offered here either.

## Limits

- Each model uses the limit of one mention command: Haiku `@agent`, Sonnet `@agent+`, Opus `@agent!`, Fable `@agent$`. The numbers come from `mentionCommandLimit` in `server/instruction-rank.js`.
- The web and the app share one count, under the platform name `jype`. iMessage and Teams keep their own.
- The person charged is the verified sender, not whoever started the chat. That includes app messages in a chat a mention started.
- The use is taken before the message is accepted, one at a time, so two sends cannot both take the last one.
- It comes back when the chosen model did not answer: an error, a refused setting, a drop from the queue, a stop before any text, no capacity, or an answer from the fallback model.
- Past the limit, a usage credit for that command pays instead (`server/usage-credits.js`). It leaves the hour and day counts alone, and it comes back in the same cases. A model is `limited` only when the limit and the credits are both used up. How credits are given is in the personal-agent skill, `mentions.md`, Usage credits.
- A message in flight is listed under `pending` in the limits file. When the worker starts, it resumes or refunds what a dead worker left there.

## A mention that gets no answer

An `@agent` mention on iMessage, Teams, TikTok, or Instagram is charged when it starts and is listed under `pending` too. `settleCharge` in `server/guest-agent.js` closes it, the same call the app uses. The row goes away in the same step as the refund, so a charge comes back at most once, also across a restart.

- Answered means the chat got a message from the thread that worked on it. The send commands write each send to `channel-sends.jsonl` with its thread. A line sent with `--starting` does not count, an update from `send_chat_message` does not either, and neither does a notice the server posts, such as a used-up limit.
- It comes back after a model error, an empty result, a stop, a drop from the queue, a reply that was never sent, or a crash that nobody picks up. A message that never left the website does not count as sent.
- An answer from the fallback model counts as an answer. In the app it does not, because there the person picked the model.
- A mention that interrupts another one takes over its reply, so both charges go to that turn and end the same way. A charge whose chat already got its answer is settled first.
- While helpers of the Agent tool still work, the turn is not over. If a new message ends the wait early, the charge moves to the next turn.
- A turn that leaves subagents at work (`run_subagent`) can end without a reply. The charge waits for the turn that has the last of their results, and that turn sends the reply. It counts as answered only when one of the turns on that person's work sent it, so an answer to someone else in the same chat does not settle it.
- After a crash, a resumed turn keeps the old charge. If the model thread is still running with nobody watching it, the charge waits for it to end.

## Resume

When a reply does not finish, the chat says so and shows a Resume button. The agent goes on where it stopped. It does not start over. Yan, 2026-12-22.

| The chat shows | When | `kind` |
|---|---|---|
| "The reply was cut off." | T3 or the Mac went down, the run failed and so did the other attempts, the run waited for an answer nobody can give, or it ended with no text and no step | `cut` |
| "The reply is done, but some background work was cut off." | The whole reply is there, and a subagent it left at work was lost | `background` |
| "Opus 5.6 isn't available right now." | The picked model has no capacity (below) | none, nothing ran |
| "… was rejected, so nothing ran." | The model or level was refused | none, nothing ran |

A turn that was stopped on purpose is not one of these. T3 saves a `run_interrupt_request` for each stop, and there is none after a crash. Mentions, router threads, voice, a reply that is owed to Teams or iMessage and scheduled jobs have no button.

The error is an ordinary assistant message with one more field:

```json
{ "role": "assistant", "content": "The reply was cut off.", "at": "…", "resume": { "id": "…", "by": "3f9a1c0b7d52" } }
```

- `by` is the sender. Show the button to them only: `by === me`, or while `me` is still unknown. In the chat file it is a `resume:` line under the Assistant heading, so it survives a reload and a worker restart. The line also has what only the server needs: `kind`, the model it ran on, the web page it was sent from, when the message first went out, and every session that worked on it (`ResumeMark` in `server/home-chat-history.js`).
- To resume, post `/agent/message` with `{ sessionId, resume: "<id>", modelChoice }` and no text or files. It is checked, charged and queued like any send. The cut-off turn cost nothing, so both together cost one prompt.
- The error goes away and the partial reply stays. The rest comes after it. If somebody wrote in between, the message and its reply so far move to the end first.
- It runs on the model it was cut off on, unless the selector was changed since.
- A message sent from the web keeps the page it was sent from, whichever page Resume is pressed on.
- A newer message from the same person takes the button away. Other people's messages do not.
- Messages from before 2026-12-22 and older apps say `retry`. The server still sends both names and takes both.

| Status | Body | Meaning |
|---|---|---|
| 409 | `{ code: "resume_gone" }` | Already resumed, from another tab for example. Read the state again and show nothing. |
| 403 | `{ code: "resume_not_yours", error }` | Somebody else's message. |
| 409 | `{ code: "resume_files_gone", error }` | Nothing ran yet, and an attachment is no longer on disk. |

A refused resume, such as a used-up model, leaves the error and its button where they are.

**What the agent gets.** `resumeNote` in `server/cut-off.js` writes it. The agent is told that it was cut off, that it must check what is done before it goes on, and what the person already sees.

- The same T3 thread, when it still opens. Claude Code saves each message and each finished step as it goes, so the agent has all of them.
- Otherwise a new session with the message, its files, the partial reply, the lines the agent wrote that the chat did not show, and the steps T3 has on record (`readT3Work` in `server/t3-runtime.js`).
- Either way, each subagent of the turn: the result of a finished one, and the last steps of a lost one.
- A second cut keeps the sessions of all earlier attempts, so the next resume knows their steps too.
- What is lost: the sentence and the thinking it was in the middle of. A step that was under way may or may not have happened, and it is listed that way.

**After a crash.** `server/open-turns.js` keeps each running and waiting message on disk until its turn ends. When the worker starts, `recoverOpenTurns` reads the file before the port opens.

- T3 is another process. If its run goes on or is done, the worker follows it, and the chat looks as if nothing happened. The error comes only when T3 lost the run too.
- T3 goes on by itself with a run that its own restart cut off, in a new run a moment later. The worker looks a second time before it calls a cut run over, and does not archive the thread before that, because that would end the new run.
- A message can go into a run that is at work already (`steerOrInterrupt`). It has no run of its own, so the worker finds it by its row.
- A message that was waiting, or that the model never got, is sent again by itself. If that crashes as well, it gets the error.
- When T3 goes down under a live worker, the turn waits up to five minutes for it.
- The yanylevin tools of a followed turn (`send_chat_message` and the like) belong to the worker that died, so they fail until the next message. The agent sees that they failed.

## A safeguard stopped the message

A model's safeguard can stop a message, either as an error or as a "Model switch" question that no chat shows. The turn ends, the use comes back, and the person chooses. Yan, 2027-01-01.

- **Continue on Sonnet** sends the same message, in the same words, in the same chat, on Sonnet at high effort.
- **Stop** leaves it. Nothing runs, and the chat goes on as before.

Nothing switches, tries again or rewords by itself. There is a choice only after Opus or Fable. When Sonnet stops it too, the chat says so and that is the end.

The line in the chat is an ordinary assistant message with one more field, and it stays there:

```json
{
  "role": "assistant",
  "content": "Opus 5.6's safeguard stopped this request.",
  "at": "…",
  "blocked": {
    "id": "…",
    "by": "3f9a1c0b7d52",
    "reason": "safeguard",
    "model": "opus",
    "choices": [
      { "id": "continue", "label": "Continue on Sonnet", "modelChoice": { "model": "sonnet", "effort": "high" } },
      { "id": "stop", "label": "Stop" }
    ],
    "answer": null
  }
}
```

- Show the buttons when `choices` is not empty, `answer` is null, and `by` is empty or is `me`. `by` is empty for a person with no account here, and then whoever can open the chat may choose.
- `answer` becomes `continue`, `stop`, or `skipped` when the same person wrote something else instead.
- A row of `/agent/chats` has `needsAnswer: true` while a choice is open. Show that in place of unread. `working` is false then, unless something else in the chat still runs.
- To answer, post `/agent/message` with `{ sessionId, block: "<id>", answer: "continue" | "stop" }` and no text, files or `modelChoice`. Add `clientId`, `rev` and `uiContext` as for any send. The answer is the same as for a send. `continue` is checked, charged and queued like one. `stop` costs nothing, and sending it twice is fine.
- After `continue` the chat stays on Sonnet at high effort until the person picks another model, because the stopped message is still in its context. A Write chat has one model, so there only this message runs on Sonnet.

| Status | Body | Meaning |
|---|---|---|
| 409 | `{ code: "block_gone" }` | Already answered. Read the state again and show nothing. |
| 403 | `{ code: "block_not_yours", error }` | Somebody else's message. |
| 409 | `{ code: "block_files_gone", error }` | Nothing ran yet, and an attachment is no longer on disk. |
| 429 | `{ code: "model_limit", error }` | Their Sonnet messages are used up. The choice stays open. |

In the chat file it is a `blocked:` line under the Assistant heading (`BlockMark` in `server/home-chat-history.js`), and `needsAnswer: true` at the top while it is open. So it survives a reload and a worker restart.

**When the model had begun.** The message goes out in full again, with a note that says what stopped, and to check what is done before doing the rest.

**In iMessage, Teams, TikTok and Instagram.** The server posts the line in the chat that asked, with the signature, and says how to answer: "@agent+ continue" or "@agent+ stop". It is `@agent+` because that counts as a Sonnet message. Other short answers work too, such as "@agent yes please" or "@agent no" (`blockAnswer` in `server/cut-off.js`). Only the person who asked, or Yan, can answer, and a message that says anything more is a new mention. The choice can also be made in the web app, and the reply still goes to that chat. Later `@agent+` messages can go to that thread. `@agent!` starts a new one on Opus, as for any thread whose model was changed.

**Runs nobody watches.** A scheduled run ends as failed, and its chat shows the line and the choice. If it reports to a chat app, that chat gets the line too. A subagent ends as failed and keeps the line in its own chat. Its parent is told to tell the person, and to go on with Sonnet only when the person says so. When the turn only had the results of subagents, `continue` brings the same results again, on Sonnet.

There is no push notification for any chat, so there is none for this.

## A model with no capacity

No other model answers in its place. The chat shows "Opus 5.6 isn't available right now." with the Resume button, and the use comes back. Yan, 2026-12-21. Nothing ran, so Resume sends the message as it was, on the model picked now.

A message queued behind it runs on its own model. Its model is told that the message above had no answer, so it does not answer both.

**What counts.** The run failed because the model is full, rate limited, out of usage or down. An overloaded model (529) is asked three times, a few seconds apart. The other kinds are asked once, because Claude Code has already asked again for minutes by itself, or there is a limit to wait for. `t3_thread_wait` only says `failed`, so `settleTurnResult` in `server/t3-runtime.js` reads the rows of the thread:

- The error row. T3 titles it "Usage limit reached" for a usage or rate limit. Anything else is "Provider error", and its text says why, such as "Claude API is overloaded (529)" (`isModelUnavailable` in `server/model-rejection.js`).
- Claude Code's own line, such as "You've hit your limit · resets 3pm". T3 saves it as an ordinary assistant message, and it can hold the only reason. `isProviderErrorLine` knows these lines. In a failed run they do not count as an answer, and they are never shown in the chat.

**What does not.** These keep the older handling, which is the same model again and then Haiku. The next attempt gets the same note as a resumed turn. If all of them fail, the reply was cut off.

- The model already wrote something or used a tool.
- Any other failure, such as a stream that closed.
- Mentions, router threads, voice, a reply that is owed to Teams or iMessage, Write chats and scheduled jobs.

## A model the runtime refuses

T3's `t3_thread_configure` accepts any model and setting. A bad one fails later, when the turn runs. App turns are sent with `strictModel`, so that failure is shown in the chat, is not retried, and never moves to another model.

## Trying it next to the live server

Give the test worker its own limits file, along with its own ports: `GUEST_LIMITS_PATH=/tmp/chat-models-limits.json`.
