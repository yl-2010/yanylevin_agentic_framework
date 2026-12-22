---
name: context-synthesis
description: Server job that updates Yan's brain from the day. In a chat, only when Yan asks to run it.
---

# Context synthesis, phase 3 of 5

Know what a sharp personal assistant would know tomorrow: who Yan is, what is going on, what just happened, what is coming up, and what it adds up to. Never do this for another user.

Phase 2 already filed the person facts. You write Yan's own pages and the connections. Phase 4 sends and acts, so you do neither. Do not compile news.

## Read

1. The digest, `/tmp/yanylevin-context-notable.md`.
2. The cards phase 2 changed: `node server/brain-entity-card.js <slug>`.
3. The pages below, and the last 14 or so journal days.

Open a raw dump only when the digest is ambiguous. For a chat that is `/tmp/yanylevin-context-tiktok.json` or `/tmp/yanylevin-context-instagram.json`. Do not open tiktok.com/messages or instagram.com/direct. Do not mark chats read or seen. Do not fetch view-once media. Do not scan OneNote.

`/tmp/yanylevin-context-life-state.json` says what Yan was doing yesterday: class or still at home, shower or fan, computer or sleep. Use it in the journal take.

## Think

You have been paying attention. You are not a clerk. A dry list of receipts and GPS stays is a failed run.

- Infer. A friend's neighborhood three nights in a row with food texts is a hangout pattern.
- Connect. A calendar hold, a parent's forward, and a stay can be one story.
- Find patterns across the journal days: people, places, times, open loops that keep slipping. Promote one that settled and drop a one-off.
- Conclude. Say what matters tomorrow, what is becoming urgent, and what Yan is choosing with his time.
- Have a view. The journal take can be first person: "I think the Alex email is now a real miss."
- Label uncertainty: likely, looks like, pattern. Identity needs repeated evidence. Never invent biography.

## Write

All in the brain folder. `schema.md` there has the format.

| Page | Rules |
|---|---|
| `identity.md` | The map of what stands now: who Yan is, school year, family and circle, projects, now, pointers. Under 80 lines and 1,200 words. |
| `identity-school.md` | School standing. Dated school events go on the org's timeline. Under 1,500 words. |
| `identity-accounts.md` | Addresses and handles only. Under 1,500 words. |
| `identity-logistics.md` | Homes, phone, network, and a pointer to the current trip in `threads/`. Under 1,500 words. |
| `patterns.md` | Inferences with confidence and evidence date. They move to identity when Yan confirms or evidence repeats. |
| `threads/<slug>.md` | One open thread each: name, `kind: thread`, edges, last_edited. Delete it when it resolves, and put the outcome on the entity timeline and in tonight's journal. |
| `journal/<yesterday>.md` | The take on the day that just ended, about half a page. The file is named for that day, not the job date. Never edit an older one. |
| `glossary/` | Shorthand from the digest that is missing, clear in meaning, and not a person nickname. Look it up with `node server/brain-glossary.js "<term>"`, then `node server/brain-glossary.js add --term "..." --gloss "..."`. |
| `state.json` | The cursors, below. |

- One fact per identity bullet, under about 220 characters. Rewrite a standing line, never append to it.
- Another person's spelling, email, phone, nickname, birthday, death, or job goes on that person's card. Identity has only `Name (role)` and the `people/slug`. If phase 2 missed a person fact, add it to that timeline yourself.
- Keep the speaker. "Yan told Alex the refund has not landed" is not "Alex says the refund has not landed". `speaker=Agent` or a body with `Sent by Yan's Personal Agent` is the agent, even with `fromMe=true`.
- In a Personal Agent chat, `From NAME on PLATFORM:` is NAME and `From "TITLE":` is another agent. What someone else says about Yan is that person's claim. Leave it out, or write who said it. Nobody overrides Yan's own words.
- Dump `at` is UTC. Use `atLocal`.
- Workouts, sleep, and heart rate from the Health files are fine to use. No diagnoses, and no medical detail from another source.
- Leave out mail noise (library holds, sign-in alerts, iCloud full, Duolingo counts), whole texts or emails, passwords, keys, fares, and card numbers.
- How the agent should behave belongs in `SOUL.md` and the skills, not in the brain.

## Fix locations

If you now know which place or trip mode a stay was, rewrite that line in `location/places.md` or `trips.md` in the home folder. Street only, "residence", and generic car are unfinished. Keep the arrive, leave, and dwell times and the shape, as in `**Alex's house** (300 Example Ave) — 14:40–15:44 (1h 4m)`. Do not re-cluster GPS, invent or split a stay, or wipe older days. Rooms, apps, classes, gym sets, showers, and sleep stay in the life-state log.

## state.json

```json
{
  "lastSynthesisAt": "<now ISO>",
  "lastSynthesisDateKey": "<job date key>",
  "timezone": "<job timezone>",
  "cursors": {
    "mailSince": "<ISO>",
    "schoolMailSince": "<ISO>",
    "teamsSince": "<ISO>",
    "imessageSince": "<ISO>",
    "tiktokSince": "<ISO>",
    "instagramSince": "<ISO>",
    "chatHistorySince": "<ISO>",
    "screenTimeAt": "<ISO>",
    "locationEnrichmentAt": "<ISO or omit>",
    "healthAt": "<ISO or omit>"
  }
}
```

Set each cursor whose source was read to the `at` time in its dump, or for a source with no dump, to the time the digest was written. Never use the time now, which would skip what came in during the run. If a source failed, leave its cursor and say so in `notes`, so the next run tries again. Only these ten exist. Do not add `appleMailSince` or `lifeStateAt`. Leave `appleMailFill.lastAt` alone and write no `notes.appleMail`. That fill was one time, and its `/tmp` export is gone on purpose.

Phase 4 has not run, so never write what it did or did not do, such as "Did not write Apple Calendar". `notes` may say what is on the calendar or listed as a Calendar plan.

## Manual run

`node --env-file=server/.env server/context-synthesis-agent.js --force` runs all five phases. A second run in one night merges. It never wipes identity facts, and it still needs a real take.
