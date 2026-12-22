---
name: location-brain
description: Server job that saves Yan's named places to the brain. In a chat, only when Yan asks to run it.
---

# Location brain

Keep a card in the brain for each named place Yan really uses. Only his, never another user's. The prompt gives the location folder and the brain folder.

Write only `places/<slug>.md` in the brain folder. Do not edit `places.md`, `trips.md`, identity, people cards, the journal, or generated files.

1. Read `schema.md` in the brain folder, `places.md` in the location folder, and the existing cards. Read `trips.md` only when a stay's name is unclear. `/tmp/yanylevin-context-life-state.json` can confirm he was there (`at_gym`, `in_class`, `at_friends`).
2. Cover the days since `brainPlaces.lastDateKey` in the location `state.json`. With no cursor, cover the last 14 days and refresh every card that exists.
3. Match a stay to a card by name, alias, or address before you create one. Lodgings from past trips and friends' houses already have cards.
4. Create a card only for a real name (a house, lodging, gym, or named campus building) that appears on two or more of the last 14 days, or is lodging, a person's house, or a gym he uses.
5. Skip street-only pins, robotaxi pickup and dropoff points, and stays under about 15 minutes, unless a card exists. Do not make a card for every store.
6. Add `- YYYY-MM-DD | stay fact [GPS]` under `<!-- timeline -->`, unless that date already has that stay. The fact is the visit, not the rooms or apps. Never change or delete an old line. Rewrite the summary, Standing, aliases, address, and `last_edited` when they changed. Never turn a named place back into a street.
7. Set `brainPlaces` in the location `state.json` to `{ "lastAt": "<now ISO>", "lastDateKey": "<job date key>", "timezone": "<job timezone>" }` and keep every other key.

Copy the shape of an existing card: frontmatter, `> ` summary, `## Standing`, `<!-- timeline -->`, `## Timeline`. Check that the frontmatter still parses. Do not git commit. Reply with the cards you changed and the named stays you skipped.
