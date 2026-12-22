---
name: nightly-entities
description: Server job that updates brain cards from the nightly digest. In a chat, only when Yan asks to run it.
---

# Nightly entities, phase 2 of 5

Update the brain card of every entity the digest lists under "Entities that appeared". You are where person facts land. Never do this for another user.

Read `schema.md` in the brain folder first and follow it exactly: frontmatter, edges, folder shape. The digest is `/tmp/yanylevin-context-notable.md`.

## What you may touch

- Only entities in that list, plus a missing entity that an edge needs. Never glob `people/`.
- Never edit generated files: `people/index.md`, `people/graph.md`, and `home/`. The runner writes them.
- Timeline entries are append-only. Add `- YYYY-MM-DD | fact [source]` at the bottom, after checking it is not there already. Correct an old entry with a new one.
- Text above `<!-- timeline -->` is yours to rewrite so it reads current. Label uncertainty: likely, looks like, as of DATE.
- Typed files: `relationship.md` (how Yan knows them, his view of them), `beliefs.md` (beliefs, motives, how they talk, hobby horses), `threads.md` (open items with Yan), `schedule.md` (recurring only, never one date), `notes.md` (the rest). Create one when it has content, never empty.
- Update `last_edited` and the frontmatter fields that changed.
- `server/brain-person-current.js` writes the `Current (term):` line. Leave it. If the prompt lists cards whose timeline is newer than `current_as_of`, fold those facts into relationship, the summary, and the opening of Standing, then set `current_as_of` to today.

## New entities

1. Check names and aliases in `people/index.md`, then `people/skipped.md`. A new spelling of a known person is an alias to add. A joke spelling is not. When several people share a first name, read all their cards before you pick. Aliases live on the card.
2. A name with at least two iMessage mentions can be looked up in `/tmp/yanylevin-context-school-names.json`: full name, class year, teacher or student. Never import the roster.
3. A real person with no card gets `people/<slug>/person.md`. Businesses and noreply go to `skipped.md`. A group chat title is a group.
4. A person edge needs an existing slug. A new group, org, or place gets a minimal file, after you check there is none.

If two cards look like the same person, say so in your reply for phase 5. Do not merge.

## Who said it

- "Yan said" in the digest, or `speaker=Yan`, on someone else's card still reads "Yan told them ...". In a 1:1, `handle` is the other person even on Yan's texts.
- `speaker=Agent`, `who=agent`, or a body with `Sent by Yan's Personal Agent` is the agent, not Yan.
- Another person's claim about Yan goes on that person's card as `NAME said ...`. The server's own `NAME said: ...` lines with `[chat]` are the same. Keep both out of Standing and frontmatter unless a second source agrees.
- Facts about Yan belong to phase 3. Leave them in the digest.
- Copy the digest's `atLocal` or YYYY-MM-DD. A dump's `at` is UTC.

If a stay is thin, `/tmp/yanylevin-context-life-state.json` says what he was doing. Never write that log.

Write facts, not pasted texts or emails. Add nothing the digest and the brain do not say. No secrets, tokens, card numbers, gender, or ethnicity. Skip an entity with nothing new.

Check that the frontmatter you edited still parses. Reply with one line per entity: slug, what changed or why you skipped it, and suspected duplicates.
