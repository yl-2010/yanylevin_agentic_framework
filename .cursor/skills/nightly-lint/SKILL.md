---
name: nightly-lint
description: Server job that checks the structure of the brain. In a chat, only when Yan asks to run it.
---

# Nightly lint, phase 5 of 5

Make sure everything the earlier phases wrote follows `schema.md` in the brain folder, nothing is there twice, and the cursors moved. You fix structure, not content. Never do this for another user.

Work only on the files `git status` or the digest (`/tmp/yanylevin-context-notable.md`) shows as changed tonight, and anything an earlier phase flagged. Never edit generated files by hand: `people/index.md`, `people/graph.md`, `home/`, and `glossary/index.md`.

1. `node server/brain-graph.js --check`. Fix the entity files behind each problem, such as broken frontmatter or an edge to a missing slug. If the tool itself is wrong, fix the `server/brain*.js` file. The runner commits `server/` when you finish.
2. `node server/brain-glossary.js --check`. If the index is stale, run `node server/brain-glossary.js --write-index`. If a glossary file breaks the schema, fix that file.
3. `node server/brain-placement-lint.js`. Move another person's email, phone, spelling, nickname, birthday, death, or job off `identity.md` onto that person's card, and leave the slug. You may still edit `identity.md`.
4. Duplicates. Remove a timeline entry only when tonight wrote the same date and fact twice. Older entries never change. Merge two cards an earlier phase flagged: keep the fuller card, merge timelines by date, merge aliases, repoint edges, delete the other.
5. Size. Split a Standing section over about 25 lines into the typed files, with recurring times in `schedule.md`. Shorten an identity bullet over about 220 characters, and `identity.md` over 80 lines or 1,200 words. Mail noise does not belong there. Never create an empty file.
6. A resolved page in `threads/`: check that the outcome is on the entity timeline and in the journal, then delete it.
7. `state.json`. `lastSynthesisDateKey` is tonight, and the cursor of every source that worked has moved: `mailSince`, `schoolMailSince`, `teamsSince`, `imessageSince`, `tiktokSince`, `instagramSince`, `chatHistorySince`, `screenTimeAt`, `locationEnrichmentAt`, `healthAt`. Fix one that phase 3 missed. Do not create `appleMailSince` or `lifeStateAt`. `appleMailFill.lastAt` belongs to a one-time fill and must not move, and its missing `/tmp` export is expected.

Do not add facts or rewrite content, and do not touch entities no phase wrote tonight, except in a flagged merge.

Run both checks again until they exit clean. Reply with what you fixed.
