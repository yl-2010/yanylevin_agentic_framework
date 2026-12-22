# Chat model selector

A person picks a model and a reasoning level in the web and app chat. Fast is hidden for now, see "Fast". The server decides what they may pick and what a message costs. The clients only draw it.

Code: `server/chat-models.js` (who may pick what, limits, refunds), `server/personal-agent.js` (sends), `server/index.js` and `api/home-api.js` / `api/jype-api.js` (routes).

## Who gets it

| | Full access |
|---|---|
| Starts on | Opus 5.6, high |
| Models | Sonnet, Opus, Fable |
| Reasoning | low, medium, high, xhigh, max |
| Fast | hidden, see "Fast" |
| Limits | none |

A capped account has its own list, `CAPPED_POLICY` in `server/chat-models.js`, and its messages count against its @agent limits.

"Chat about Yan" (`api/chat.js`), Write chats, and mentions on other platforms do not use the selector.

## Reading the options

`GET /api/home/agent/model-options` and `GET /api/jype/agent/model-options`, with an optional `?sessionId=`:

```json
{
  "me": "3f9a1c0b7d52",
  "models": [
    { "key": "opus", "name": "Opus", "version": "5.6", "efforts": ["low", "medium", "high"], "fast": false, "limited": true, "resetAt": "2026-12-22T08:00:00.000Z" }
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

`/agent/start` and `/agent/message` take `modelChoice: { model, effort, fast }`. Without it, the server uses `current`. The old `model` field is ignored. The choice may change on any message. `fast: true` is dropped where Fast is not offered, not refused.

| Status | Body | Meaning |
|---|---|---|
| 429 | `{ code: "model_limit", error, model, resetAt }` | That model is used up. Nothing ran. |
| 403 | `{ code: "model_not_allowed", error }` | Not theirs to pick. |
| 429 | `{ code: "queue_full", error }` | Too many messages are waiting in this chat. |

`error` is ready to show. `/agent/start` spends nothing. It refuses a used-up model only when the request names it.

## Fast

`OFFER_FAST` in `server/chat-models.js` is `false`, so no model reports `fast: true` and both clients leave out the bolt. Yan, 2026-12-21. Fable 5.2 is the only model here with Fast, and Claude ignores it while extra usage is off on the account: the run reports speed `standard` with the reason `extra_usage_disabled`.

A chat, a waiting message or a request that still says `fast: true` runs at normal speed, and its usage row has no `-fast`. Usage rows from before the change keep theirs.

To bring Fast back:

1. Turn on extra usage for the Claude account.
2. Set `OFFER_FAST` to `true`. People with full access get Fast on Fable again. The tests follow the setting.
3. Run `npm run agent-worker:restart-when-idle`. No web deploy or app install is needed.

## Limits

- Each model uses the limit of one mention command: Haiku `@agent`, Sonnet `@agent+`, Opus `@agent!`, Fable `@agent$`. The numbers come from `mentionCommandLimit` in `server/instruction-rank.js`.
- The web and the app share one count, under the platform name `jype`. iMessage and Teams keep their own.
- The person charged is the verified sender, not whoever started the chat. That includes app messages in a chat a mention started.
- The use is taken before the message is accepted, one at a time, so two sends cannot both take the last one.
- It comes back when the chosen model did not answer: an error, a refused setting, a drop from the queue, a stop before any text, no capacity, or an answer from the fallback model.
- Past the limit, a usage credit for that command pays instead (`server/usage-credits.js`). It leaves the hour and day counts alone, and it comes back in the same cases. A model is `limited` only when the limit and the credits are both used up. How credits are given is in the personal-agent skill, Usage credits.
- A message in flight is listed under `pending` in the limits file. When the worker starts, it resumes or refunds what a dead worker left there.

## A mention that gets no answer

An `@agent` mention on iMessage, Teams, TikTok, or Instagram is charged when it starts and is listed under `pending` too. `settleCharge` in `server/guest-agent.js` closes it, the same call the app uses. The row goes away in the same step as the refund, so a charge comes back at most once, also across a restart.

- Answered means the chat got a message from the thread that worked on it. The send commands write each send to `channel-sends.jsonl` with its thread. A line sent with `--starting` does not count, an update from `send_chat_message` does not either, and neither does a notice the server posts, such as a used-up limit.
- It comes back after a model error, an empty result, a stop, a drop from the queue, a reply that was never sent, or a crash that nobody picks up. A message that never left the website does not count as sent.
- An answer from the fallback model counts as an answer. In the app it does not, because there the person picked the model.
- A mention that interrupts another one takes over its reply, so both charges go to that turn and end the same way. A charge whose chat already got its answer is settled first.
- While subagents still work, the turn is not over. If a new message ends the wait early, the charge moves to the next turn.
- After a crash, a resumed turn keeps the old charge. If the model thread is still running with nobody watching it, the charge waits for it to end.

## A model with no capacity

No other model answers in its place. The chat shows "Opus 5.6 isn't available right now." with a Retry button, and the use comes back. Yan, 2026-12-21.

The error is an ordinary assistant message with one more field, so an app from before this shows the text without a button:

```json
{ "role": "assistant", "content": "Opus 5.6 isn't available right now.", "at": "…", "retry": { "id": "…", "by": "3f9a1c0b7d52" } }
```

- `by` is the sender. Show the button to them only: `by === me`, or while `me` is still unknown. In the chat file it is a `retry:` line under the Assistant heading, so it survives a reload and a worker restart.
- To retry, post `/agent/message` with `{ sessionId, retry: "<id>", modelChoice }` and no text or files. The server takes the text and the files from the message above the error. It is checked, charged and queued like any send.
- The old message and the error leave the chat as the message is sent again, at the end. Nobody sees two copies. The answer to the request already has the new list.
- A message queued behind a failed one runs on its own model. Its model is told that the message above had no answer, so it does not answer both.

| Status | Body | Meaning |
|---|---|---|
| 409 | `{ code: "retry_gone" }` | Already sent again, from another tab for example. Read the state again and show nothing. |
| 403 | `{ code: "retry_not_yours", error }` | Somebody else's message. |
| 409 | `{ code: "retry_files_gone", error }` | An attachment is no longer on disk. |

A refused retry, such as a used-up model, leaves the error and its button where they are.

**What counts.** The run failed because the model is full, rate limited, out of usage or down. An overloaded model (529) is asked three times, a few seconds apart. The other kinds are asked once, because Claude Code has already asked again for minutes by itself, or there is a limit to wait for. `t3_thread_wait` only says `failed`, so `settleTurnResult` in `server/t3-runtime.js` reads the rows of the thread:

- The error row. T3 titles it "Usage limit reached" for a usage or rate limit. Anything else is "Provider error", and its text says why, such as "Claude API is overloaded (529)" (`isModelUnavailable` in `server/model-rejection.js`).
- Claude Code's own line, such as "You've hit your limit · resets 3pm". T3 saves it as an ordinary assistant message, and it can hold the only reason. `isProviderErrorLine` knows these lines. In a failed run they do not count as an answer, and they are never shown in the chat.

**What does not.** These keep the older handling, which is the same model again and then Haiku:

- The model already wrote something or used a tool. A retry could do that work twice, so there is no button.
- Any other failure, such as a stream that closed.
- Mentions, router threads, voice, a reply that is owed to Teams or iMessage, Write chats and scheduled jobs.

## A model the runtime refuses

T3's `t3_thread_configure` accepts any model and setting. A bad one fails later, when the turn runs. App turns are sent with `strictModel`, so that failure is shown in the chat, is not retried, and never moves to another model.

## Trying it next to the live server

Give the test worker its own limits file, along with the ports in `AGENTS.md`: `GUEST_LIMITS_PATH=/tmp/chat-models-limits.json`.
