---
name: chat-title-refresh
description: Server job that retitles Personal Agent chats. In a chat, only when Yan asks to run it.
---

# Chat title refresh

The server retitles changed chats every night. `buildChatTitleRefreshPrompt` in `server/chat-title-refresh-agent.js` writes the whole prompt of that job. The title rules are `CHAT_TITLE_STYLE` and `CHAT_TITLE_REFRESH_RULES` in `server/chat-title.js`. Change a rule there, not here.

When Yan asks for a run, start the job and report the result:

```bash
npm run chat-title-refresh --prefix server -- --force
```

`--backfill` instead retitles every chat from before today. One run covers the Personal Agent chats and the group chats.
