---
description: Which chat a message goes to, no code limits on sends, and server tests that can send
alwaysApply: true
---

# Agent sends

Which chat a message goes to:

- **Told to tell someone who is already in this chat:** say it here. Yan counts too, so "tell Yan" in a chat Yan is in means say it here, not on iMessage or another app.
- **Told to tell someone who is not in this chat:** reach them in another thread.
- **The ask names a place:** use that place. Use iMessage for a person in this chat only when the ask names it.
- **A joke, a mention, or a complaint about someone:** it stays in this chat. Text a person outside this chat only when you were directly told to tell them.
- **"Slime someone out":** this is a joke. Keep it in the chat it was said in, unless they name another place. If the person is not in that chat, it is an inside joke, so do not message them about it.

TikTok and Instagram messages fit on a phone screen.

In code, never limit what the agent decides to send. Guide it with the skill, the system prompt, and the tool description. Do not add code that blocks, reroutes, refuses, caps, or cuts a send. A check that stops the system from posting a bubble it already saved is fine.

## Server tests can send real messages

Some tests in `server/` call the real iMessage and Teams send code, and only the text they pass stops the send.

- Before you change wording in `server/`, search the tests for the old text. Update them in the same change, before you run any test.
- A new test of a send passes in a fake sender, such as `execFile` for `sendIMessage`. If the function cannot take one, leave the recipient out of the test.
- If a test that touches a send fails, read the chat it names with the personal-imessage or personal-school-teams skill, because the send log skips sends from tests. If a message went out, tell Yan.
