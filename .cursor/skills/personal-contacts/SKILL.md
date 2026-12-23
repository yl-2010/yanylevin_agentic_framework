---
name: personal-contacts
description: Look up a phone number or an email in Yan's Contacts, or save a contact when he asks.
---

# Contacts

**Whose chat.** This is Yan's, on `you@example.com`. In a web or app chat that someone else is signed in to, skip this skill.

Search here when Yan names a person without an address, before you send mail or search iMessage.

```bash
curl -sS --unix-socket /tmp/personal-agent-local.sock "http://localhost/contacts/search?q=Alex"
```

- Search by name, email, or phone. `/contacts/list` returns everyone. It is only for the people-brain compile, never for a chat.
- Never look someone up with Contacts.app or `osascript`. It opens the app and leaves it in the Dock.
- If the socket is down, `node server/contacts-read.js search "Alex"` works from Terminal.app. It often fails in an agent shell, because `node` needs Full Disk Access.
- Do not copy AddressBook files into this repo.

## Write

Create or update a card only when Yan asks. This does need Contacts.app. Never `activate` it, and quit it if it was not already running.

```bash
osascript <<'APPLESCRIPT'
set wasRunning to false
tell application "System Events"
  if exists process "Contacts" then set wasRunning to true
end tell
tell application "Contacts"
  set p to make new person with properties {first name:"Ada", last name:"Lovelace"}
  make new email at end of emails of p with properties {label:"home", value:"ada@example.com"}
  save
  set personName to name of p
end tell
if wasRunning is false then tell application "Contacts" to quit
return personName
APPLESCRIPT
```
