---
name: personal-mail
description: Search or send mail from Yan's personal accounts (Outlook, Gmail, iCloud). School mail is personal-school-mail.
---

# Personal mail

**Whose chat.** This is Yan's, on `you@example.com`. In a web or app chat that someone else is signed in to, skip this skill.

Mail.app on the Mac Studio has three accounts. There is no Gmail API or IMAP login, and you do not need a browser. School mail is not here, and the school account never gets added to Mail.app.

| Account | Address | Inbox name |
| --- | --- | --- |
| Exchange | `you@example.com` | `Inbox` |
| Google | `you@example.com` | `INBOX` |
| iCloud | `you@icloud.com` | `INBOX` |

Look in Exchange first, then Google, then iCloud.

## Find a message

```bash
node server/apple-mail.js since --since 2026-01-15T08:00:00.000Z
node server/apple-mail.js since --since 2026-01-15T08:00:00.000Z --subject Robotaxi
node server/apple-mail.js since --since 2026-01-15T08:00:00.000Z --from tesla.com
```

It returns `account`, `folder`, `received`, `from`, and `subject` for inbox and junk in all three accounts. Use it for every list and search. In AppleScript, never filter by `date received` and never loop over several subjects. Exchange then scans the whole inbox and stalls.


Read one body only after `since` has returned that subject. Use the inbox name from the table, or Mail says the mailbox does not exist.

```bash
osascript <<'APPLESCRIPT'
tell application "Mail"
  set inboxBox to mailbox "Inbox" of account "Exchange"
  set theMsg to first message of inboxBox whose subject contains "Robotaxi Ride Receipt"
  return content of theMsg
end tell
APPLESCRIPT
```

**Links.** `content` drops them. To get a Zoom, Meet, Teams, or booking URL, read `source` of the message and take the `https://` link from the HTML. Quoted-printable mail splits a URL over lines (`href=3D"https://...` ending in `=`), so join those first.

**Ride receipts.** Subjects are `Robotaxi Ride Receipt on <date>` from `tesla.com`, and `Your … trip with Uber` from `uber.com`, often with `[Family]`. Take the pickup, dropoff, and times, not the fare. `.cursor/skills/location-enrichment/SKILL.md` has the trip matching.

## Send

If to, subject, and body are clear, send. If one is missing, ask. Reply `Sent to … (email)`. For a person with no app named, email comes after iMessage and Teams (personal-agent skill, Send to a person). The location-history and daily-briefing jobs never send.

- Send from Exchange `you@example.com` unless Yan names Gmail or iCloud.
- Take the address from the person's people card or Contacts.
- **Never write as Yan, in the subject or the body.** "Tell them I want ..." goes out as "Yan wants ...", and a subject is "Yan is charging his car", never "Charging my car". Write in first person as Yan only when Yan explicitly asks for that.
- End the body with `Sent by Yan's Personal Agent`, with no slashes, unless Yan says not to. Never put that line in an app or website reply.
- Keep `visible:false` so no window flashes on the Studio. Exchange then leaves a copy in Drafts, so always run the cleanup in the script. For another account, use that account's Drafts.

```bash
osascript <<'APPLESCRIPT'
tell application "Mail"
  set newMessage to make new outgoing message with properties {subject:"Subject here", content:"Body here" & return, visible:false}
  tell newMessage
    make new to recipient at end of to recipients with properties {address:"someone@example.com"}
    set sender to "you@example.com"
  end tell
  send newMessage
end tell
delay 2
tell application "Mail"
  set draftBox to mailbox "Drafts" of account "Exchange"
  set leftoverIds to {}
  repeat with m in messages of draftBox
    if (subject of m) is "Subject here" then
      set hit to false
      try
        repeat with r in to recipients of m
          if (address of r) is "someone@example.com" then set hit to true
        end repeat
      end try
      if hit then set end of leftoverIds to id of m
    end if
  end repeat
  repeat with mid in leftoverIds
    try
      delete (first message of draftBox whose id is mid)
    end try
  end repeat
end tell
APPLESCRIPT
```

## Attachments

Mail.app is the only channel that can attach a file. Use it when they asked for email. Otherwise send a yanylevin.com link (personal-agent skill, What each channel can carry).

Use an absolute path and one `make new attachment` per file. End the body with a blank line, because the attachment goes after the last paragraph.

```bash
osascript <<'APPLESCRIPT'
set theFile to POSIX file "/abs/path/file.pdf"
tell application "Mail"
  set newMessage to make new outgoing message with properties {subject:"Subject here", content:"Body here" & return & return, visible:false}
  tell newMessage
    make new to recipient at end of to recipients with properties {address:"someone@example.com"}
    set sender to "you@example.com"
  end tell
  tell content of newMessage
    make new attachment with properties {file name:theFile} at after the last paragraph
  end tell
  send newMessage
end tell
APPLESCRIPT
```

Then run the Drafts cleanup from the script above, from `delay 2` on.

One send, then stop. Do not read a sent message back through AppleScript to check its attachments, because that read can show duplicates and miss files. If Yan says the original was fine, send nothing else.
