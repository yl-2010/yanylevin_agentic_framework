---
name: past-chats
description: >-
  Search this user's past Personal Agent chat transcripts under
  home/<email>/.chat-history/. Use when earlier threads could matter
  (callbacks, last time, decisions, unfinished work, preferences).
disable-model-invocation: true
---

# Past chats

Text transcripts of every web / iOS Personal Agent thread are kept forever under `home/<email>/.chat-history/<sessionId>.md`. The chat UI lists those threads (iOS swipe-in drawer, web shift-click send or the collapsed plus) and can reopen them.

Each file header has two list lines. `visibility: showing` or `visibility: hidden` is the Chat tab history. `writeVisibility: showing` or `writeVisibility: hidden` is the Write tab history. Call `set_chat_list` to change one list. Leave the other line alone. Hiding a thread in one list does not hide it in the other.

A missing `writeVisibility` line is an old file. Leave that thread listed wherever it is listed today. Do not add the line unless Yan asked to show or hide that thread in one list.

A new Write chat is hidden from the Chat tab until `set_chat_list` shows it there (`list` main, `visibility` showing). A chat started outside Write is hidden from the Write history until `set_chat_list` shows it there (`list` write, `visibility` showing). That choice sticks.

Do **not** delete the file or the messages. Hidden threads stay on disk and in Grep/Read. They are omitted from the list that is hidden.

iMessage and Teams `@agent` threads may also have `ephemeral: true`. The server drops those from the UI list 10 minutes after the reply finishes, unless Yan sends in that thread from web or iOS (which clears ephemeral). Do not set or clear `ephemeral` or `ephemeralAt` by hand. Call `hide_chat_soon` to drop a thread 10 minutes after the reply. Immediate hide of the Chat tab is `set_chat_list` with `list` main and `visibility` hidden. Immediate hide of the Write history is `hide_chat`, or `set_chat_list` with `list` write.

Starting a new chat does **not** stop the previous thread. Queued messages on that thread still run one by one in the background, and the finished reply is written into that session's markdown so it shows up when the user reopens it. Unsaved uploads in `.chat-uploads/` still expire with the in-memory session (1 hour idle after the last turn). Transcripts do not.

JYPE agent threads live in `home/projects/jype/.chat-history/`. Nightly context jobs read those too. They stay in the JYPE history list (no 10-minute hide). Personal `@agent` in a 1:1 with Yan still uses this user’s folder and still hides after 10 minutes.

When earlier chats could matter, **Grep and Read** that folder. Only this user’s `.chat-history/`, plus `home/projects/jype/.chat-history/` when the turn is JYPE. Hidden threads count. Do not recap old chats unprompted. Do not treat those files as home dashboard objects (no todos/dates there). Do not tell the user you are searching files unless they ask.

**Alex:** never read Yan’s `.chat-history/`.
