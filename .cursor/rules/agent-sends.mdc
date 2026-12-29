---
description: Which chat a message goes to, the signature on every text, no code limits on sends, and fake senders in server tests
alwaysApply: true
---

# Agent sends

Which chat a message goes to:

- **Told to tell someone who is already in this chat:** say it again here, to that person, and back up whoever asked. It is for fun, so never answer that they can already read the chat. Yan counts too, so "tell Yan" in a chat Yan is in means say it here, not on iMessage or another app.
- **Told to tell someone who is not in this chat:** reach them in another thread.
- **The ask names a place:** use that place. Use iMessage for a person in this chat only when the ask names it.
- **A joke, a mention, or a complaint about someone:** it stays in this chat. Text a person outside this chat only when you were directly told to tell them.
- **"Slime someone out":** this is a joke. Keep it in the chat it was said in, unless they name another place. If the person is not in that chat, it is an inside joke, so do not message them about it.

TikTok and Instagram messages fit on a phone screen.

## The signature

Every iMessage, Teams, TikTok, or Instagram message you send ends with a blank line and then this line, the same for every model and every person:

```
// Sent by Yan's Personal Agent
```

- **Type it yourself, every time.** That covers a send from the web or iOS app, T3 Code, a terminal, a scheduled run, or an `@agent` thread writing to another chat. The send commands do not add it.
- **Leave it off only when Yan directly tells you to** for that message.
- **In the chat that called `@agent`, `--reply` adds it.** Keep `--reply` on every message to that chat, a `--starting` line too, and do not type it there. A `send_chat_message` update to that chat gets it as well. Use `--reply` for no other chat.
- Never put it in a website or app bubble.

In code, do not add it, check for it, or refuse a send without it, except for `--reply` and `send_chat_message` to the chat that called `@agent`. A text the server writes by itself has it in its own template, never in a shared sender.

## No limits in code

In code, never limit what the agent decides to send. Guide it with the skill, the system prompt, and the tool description. Do not add code that blocks, reroutes, refuses, caps, or cuts a send. A check that stops the system from posting a bubble it already saved is fine.

## Tests never reach a real chat

A test file in `server/` whose code could post to iMessage, Teams, TikTok, or Instagram imports `./fake-senders.js` first. That puts a stand-in behind each sender, so a changed wording or a broken check fails the test and sends nothing.

- Add that import to a new test file of this kind before you run it. A test that calls a sender directly can pass in a fake instead, such as `execFile` for `sendIMessage`.
- When you add a way to send, add its stand-in to `server/fake-senders.js` in the same change.
- When you change wording in `server/`, search the tests for the old text and update them too.
- If a message may still have gone out, read that chat with the personal-imessage or personal-school-teams skill, because the send log skips sends from tests. If one did, tell Yan.
