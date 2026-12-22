---
name: brain-apple-mail
description: One-time import of Yan's Mail.app history into the brain. Only when Yan asks for that import.
---

# Apple Mail fill

A one-time fill of Yan's brain from all his personal mail, one month per run. Only his, never another user's. `server/apple-mail-fill.js` makes the dump, starts each run, deletes the dump, and stamps `appleMailFill.lastAt`. Do not add an `appleMailSince` cursor.

School Outlook has its own fill and is not in this dump.

## Month run

Read `schema.md` in the brain folder first and follow it. Then read the whole dump file the prompt names, every message. Open no other dump. Each message is

`ISO | account=Exchange|Google|iCloud | folder=Inbox | from=addr | to=addr | subject`

and then its text. `[image omitted]` means the message was only an image.

Look for people Yan knows, family, friends, work, and standing logistics. Skip newsletters, Scoir, GitHub, and mailing lists, but not booking, itinerary, receipt, refund, or travel mail, even from a noreply address. Read every leg of a round trip, not only the one in the subject.

## Write

- Keep every file. Never delete or empty one, and never create an empty one.
- Timelines are append-only: `- YYYY-MM-DD | fact [mail]`. Skip duplicates.
- Check `people/index.md` and `people/skipped.md` before you create anyone. Create a person only for a real one Yan clearly knows. Newsletters, noreply, stores, and lists go to `skipped.md`.
- Orgs and groups only for a standing fact.
- `identity.md` holds only Yan's own map facts, such as his grade or home. School, accounts, and logistics go to `identity-school.md`, `identity-accounts.md`, and `identity-logistics.md`. An address on the accounts page is Yan's. Anyone else's goes on their card. Dated events go on the org's timeline.
- Never library holds, sign-in alerts, iCloud full, or Duolingo counts.
- Write facts, never mail text.
- Do not edit `people/index.md`, `people/graph.md`, or `home/`. Do not run git or scripts.

Reply with one line: the month, the cards you touched, the dates you added.

## Compile run

The dump is gone, so open nothing under `/tmp`. Read `schema.md`, `identity.md`, and `people/index.md`. Merge and tighten the Standing sections of the cards this fill touched, and keep every file and fact. Keep `identity.md` a short map, with school, accounts, and logistics on their own pages. Update `last_edited`. Reply with the files you tightened.
