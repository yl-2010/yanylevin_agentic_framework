---
name: past-chats
description: Search earlier Personal Agent chats, or show or hide one in the chat list. Use when an earlier thread could matter.
---

# Past chats

Every web and iOS Personal Agent thread is saved for good as `<sessionId>.md`, in one of these folders:

- Yan's: `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.education/.chat-history/`
- JYPE threads: `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/JYPE/.chat-history/`

## Search

When earlier chats could matter, Grep and Read this user's folder, plus the JYPE folder on a JYPE turn. Hidden threads count. Do not recap old chats unprompted, and do not mention searching files unless they ask. These files are not dashboard objects.

## Show or hide a thread

Each file header has two list lines, and each is `showing` or `hidden`:

- `visibility` is the Chat tab's list.
- `writeVisibility` is the Write tab's list. If the line is missing, the file is old. Leave it alone unless Yan asks to change that thread.

Change one with `set_chat_list` (`list` is `main` or `write`), and leave the other as it is. A new Write tab chat starts out hidden from the Chat list, and a chat from anywhere else starts out hidden from the Write list. A personal scheduled chat starts out hidden from both. The Chat list still shows it during its run and for 10 minutes after, unless someone hid it with `set_chat_list` or it was scheduled as hidden (future-agents skill). Its header then says `keepHidden: true`. It comes back for good when the person writes in it from the web or iOS. No scheduled chat is in any list before its first run starts, even when its lines say `showing`. A run of a check that repeats more than once a day is in no list either, also when its lines say `showing`, until someone types in it on the web or iOS. Its file is here to search and opens by its link.

- Hide from the Chat list now: `set_chat_list` with `list` main and `visibility` hidden.
- Hide from the Write list now: `hide_chat`, or `set_chat_list` with `list` write.
- Hide 10 minutes after this reply: `hide_chat_soon`.

Never delete the file or its messages.

`ephemeral: true` marks an iMessage or Teams `@agent` thread. The server drops it from the list 10 minutes after the reply, unless Yan writes in it from the web or iOS. Do not set or clear `ephemeral` or `ephemeralAt` by hand. JYPE threads stay in the JYPE list.

## Running threads

Starting a new chat does not stop the old one. Its queued messages still run, and the reply is saved to its file. Unsaved uploads in `.chat-uploads/` expire after an hour idle. Transcripts do not.
