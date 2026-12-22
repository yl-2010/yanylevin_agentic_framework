---
name: location-enrichment
description: Server job that names the places and trips in Yan's location history. In a chat, only when Yan asks to run it.
---

# Location enrichment

Give Yan's vague stays a real name and his vague trips a real mode. Only his, never another user's. The prompt gives the location folder and the chat history folder.

`places.md` and `trips.md` were just written. Do not re-cluster GPS or add stays. Rewrite the vague lines in place, keep the times, and keep the newest day on top. The two files are equal work: named places do not finish the job.

If `state.json` has no `enrichment` cursor, cover the last 14 days. Otherwise do the vague lines and the ones newer than `enrichment.lastEnrichmentAt`, and leave older days.

## Places

A stay is vague when it is only a street, a neighborhood, or a pin. Name the business, building, campus, house, airport, or park. Check, as far as you need:

- Calendar: `node server/calendar-cli.js events --from <ISO> --to <ISO>`. An event title at that hour usually wins for where.
- iMessage: `node server/imessage-read.js search "..."` or `thread "Name"`. `.claude/skills/personal-contacts/SKILL.md` turns a number into a name.
- Chat history, required every time: search the folder for the address, the neighborhood, and the place you suspect. `.claude/skills/past-chats/SKILL.md` says how.
- Life state, required every time: `node server/life-state.js day <date>` shows home, school, or the gym.
- Mail, and web search for the street address.
- Raw `log-YYYY-MM.jsonl`, only when a stay has no usable name at all.

If nothing settles it, keep the street. Never turn a name another job or Yan gave back into a street.

A line is name, address, arrive, leave, and length. Never add rooms, apps, classes, gym sets, showers, sleep, or who he texted. One home stay is one line. A note about the pin is fine: "GPS named the shop next door; Yan was at the cafe".

## Trips

`car` is only the GPS default. A trip is not done while it says `car` or `rideshare` with no evidence. Search mail for receipts on those dates before you keep `car`, also for trips near home, and also when every place has a name.

```bash
node server/apple-mail.js since --since <ISO, 14 days back> --subject Robotaxi
node server/apple-mail.js since --since <ISO> --from tesla.com
node server/apple-mail.js since --since <ISO> --from uber.com
node server/apple-mail.js since --since <ISO> --subject "trip with"
node server/apple-mail.js since --since <ISO> --subject Waymo
node server/apple-mail.js since --since <ISO> --subject Lyft
node server/apple-mail.js since --since <ISO> --subject Zoox
```

One search per command. It covers the Exchange Inbox, the Gmail INBOX, and iCloud. `count` 0 means there is no receipt. Otherwise read the body of the message with exactly that subject, with no date filter in the AppleScript, and take only the service, pickup, dropoff, times, and distance.

Match a receipt to the leg that overlaps in local time and shares an end. It wins for the mode, and GPS keeps the path. With several receipts in one day, match each to its own leg. Do not mark every `car` that day from one receipt. A stay noted as a ride pickup means the next trip is a ride. After mail, check iMessage and search chat history for robotaxi, Uber, pickups, and flights on those dates.

- `robotaxi`: Tesla Robotaxi, Waymo, Zoox, or Cruise. Never `car` or `uber`.
- `uber`, `lyft`, `rideshare`: a human driver's receipt.
- `driven`: a text such as "I'll pick you up" or "on my way".
- `bike`: Watch cycling, or Yan said so. One workout is one trip. Never split it into walks.
- `walk`, `plane`: keep them. Add an airline or flight number only from a ticket or mail.
- `car`: only after mail, iMessage, and chat history all had nothing.

## Finish

Set `enrichment` in `state.json` to `{ "lastEnrichmentAt": "<now ISO>", "lastEnrichmentDateKey": "<job date key>", "timezone": "<job timezone>" }` and keep every other key.

```markdown
- **Example Climbing Gym** (200 Example Rd) — 15:58–18:17 (2h 19m)
- **robotaxi** 18:17–18:28 — Example Climbing Gym → Example Flats
```

No fares, card digits, mail text, or pasted messages. No coordinates unless the place is unknown. Do not send anything, and do not git commit.
