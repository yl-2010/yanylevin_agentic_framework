# Chat model selector

A person picks a model, a reasoning level and, where the model has it, Fast in the web and app chat. The server decides what they may pick and what a message costs. The clients only draw it.

Code: `server/chat-models.js` (who may pick what, limits, refunds), `server/personal-agent.js` (sends), `server/index.js` and `api/home-api.js` / `api/jype-api.js` (routes).

## Who gets it

| | Full access | JYPE access only |
|---|---|---|
| Starts on | Opus 5.6, high | Sonnet 5.6, medium |
| Models | Sonnet, Opus, Fable | Haiku, Sonnet, Opus, Fable |
| Reasoning | low, medium, high, xhigh, max | low, medium, high |
| Fast | on models that have it | hidden |
| Limits | none | the person's @agent limits |

"Chat about Yan" (`api/chat.js`), Write chats, and mentions on other platforms do not use the selector.

## Reading the options

`GET /api/home/agent/model-options` and `GET /api/jype/agent/model-options`, with an optional `?sessionId=`:

```json
{
  "models": [
    { "key": "opus", "name": "Opus", "version": "5.6", "efforts": ["low", "medium", "high"], "fast": false, "limited": true, "resetAt": "2026-12-22T08:00:00.000Z" }
  ],
  "default": { "model": "sonnet", "effort": "medium", "fast": false },
  "current": { "model": "opus", "effort": "high", "fast": false }
}
```

- `key` is `haiku`, `sonnet`, `opus` or `fable`. Draw the models in array order.
- `current` is this person's last sent choice in this chat, or their start. Each person in a shared chat has their own.
- With full access, a chat that a mention started opens on the model it already ran on. If that model is not in the person's list, it is listed for that chat only.
- An empty `models` means the chat has one fixed model (Write). Hide the selector.

## Sending

`/agent/start` and `/agent/message` take `modelChoice: { model, effort, fast }`. Without it, the server uses `current`. The old `model` field is ignored. The choice may change on any message. `fast: true` on a model without Fast is dropped.

| Status | Body | Meaning |
|---|---|---|
| 429 | `{ code: "model_limit", error, model, resetAt }` | That model is used up. Nothing ran. |
| 403 | `{ code: "model_not_allowed", error }` | Not theirs to pick. |
| 429 | `{ code: "queue_full", error }` | Too many messages are waiting in this chat. |

`error` is ready to show. `/agent/start` spends nothing. It refuses a used-up model only when the request names it.

## Limits

- Each model uses the limit of one mention command: Haiku `@agent`, Sonnet `@agent+`, Opus `@agent!`, Fable `@agent$`. The numbers come from `mentionCommandLimit` in `server/instruction-rank.js`.
- The web and the app share one count, under the platform name `jype`. iMessage and Teams keep their own.
- The person charged is the verified sender, not whoever started the chat. That includes app messages in a chat a mention started.
- The use is taken before the message is accepted, one at a time, so two sends cannot both take the last one.
- It comes back when the chosen model did not answer: an error, a refused setting, a drop from the queue, a stop before any text, or an answer from the fallback model.
- A message in flight is listed under `pending` in the limits file. When the worker starts, it resumes or refunds what a dead worker left there.

## A model the runtime refuses

T3's `t3_thread_configure` accepts any model and setting. A bad one fails later, when the turn runs. App turns are sent with `strictModel`, so that failure is shown in the chat, is not retried, and never moves to another model.

## Trying it next to the live server

Give the test worker its own limits file, along with the ports in `AGENTS.md`: `GUEST_LIMITS_PATH=/tmp/chat-models-limits.json`.
