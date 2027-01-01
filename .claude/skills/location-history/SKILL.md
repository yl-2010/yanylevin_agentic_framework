---
name: location-history
description: Server job that turns Yan's GPS points into stays and trips. In a chat, only when Yan asks to run it.
---

# Location history

Turn Yan's new GPS points into stays and trips. Only his. Never do this for another user, and never search anyone else's mail.

The prompt gives the location folder. In it:

- `log-YYYY-MM.jsonl` has the raw points, by UTC month. Never rewrite it.
- `places.md` has the stays and `trips.md` the paths, newest day on top.
- `state.json` has the cursor.

Do not use the live `.location.json` as history.

## Steps

1. Read the points with `receivedAt` (or `timestamp`) after `lastProcessedReceivedAt` in `state.json`. Check last month's file too, because a late evening can be in either. If there are none, stop and write nothing. If there is no cursor, read everything, and still merge. When a point has `fixAt`, he was there at that time, and the point may have arrived much later or out of order.
2. Group nearby points into **stays**: one named place, or a few hundred meters. A `visitKind` arrival or departure beats the grouping. Name a stay from `placeName`, `areasOfInterest`, or `locality`, or give the campus, airport, or neighborhood. A single ping is a short stay, not a trip. A quiet night at home is one stay. Do not invent a stay for missing hours.
3. Run `node server/life-state.js day <yesterday>` and use it to tell places apart, such as home or still at school. Do not rewrite that log.
4. Work out the **trips** between stays:
   - `walk`: short, about 1 to 2 m/s or no speed, and no Watch cycling workout at that time.
   - `bike`: a Watch cycling workout, or Yan said so in chat. One workout is one trip, even if GPS split it into walks.
   - `car`: about 10 to 30 m/s, up to a couple of hours.
   - `plane`: a jump to a new metro, or an airport name, even across a gap in GPS.
   - `uber`, `lyft`, `robotaxi`, `rideshare`: only with a receipt.
5. Look for ride receipts only when a new stay or trip is outside the home metro. At home, skip mail entirely. List them with `node server/apple-mail.js since --since <ISO> --from uber.com`, one search per command, and try Lyft, Waymo, Zoox, Cruise, and Tesla Robotaxi too. Read only the matching body (`.claude/skills/personal-mail/SKILL.md`). A receipt that overlaps in time decides the mode, the ends, and the duration. If GPS disagrees, keep both facts: "uber per receipt; GPS sparse".
6. Merge into both files, in local time. Leave older days alone unless a receipt clearly corrects one. Keep a specific name (someone's house, a business, a gym) and a `bike` that a chat or a later job corrected. Never turn them back into a street number or a walk.
7. Write `state.json`: `lastProcessedReceivedAt` (the last point you read), `lastComposeAt` (now), and `timezone`. Keep every other key.

## Shape

```markdown
# Places

Name, address, arrive/leave. What happened inside a place is life-state, not here.

## 2026-01-15

- **Example University** (100 Example St) — 11:20–14:05 (2h 45m)
```

```markdown
# Trips

## 2026-01-15

- **uber** 14:12–14:38 — Example University → DEN (~20 mi)
- **plane** 16:10–19:05 — DEN → SEA (phone off in flight)
```

One home stay is one line. Never split it into rooms, and never write apps, classes, gym sets, showers, or sleep. No coordinates unless the place is unknown. No fares, payment details, or mail text.
