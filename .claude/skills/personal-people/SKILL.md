---
name: personal-people
description: Yan's notes on people, groups, and places. Use whenever a message names someone, and when Yan states a fact about them.
---

# People, groups, and places

**Whose chat.** This is Yan's, on `you@example.com`. In a web or app chat that someone else is signed in to, skip this skill.

This is the standing memory about everyone Yan knows. It lives in `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/`, and `schema.md` there has the full format. Never glob or dump `brain/people/`.

## Read

Do this every time a message names someone, even when the question is not about them.

1. Pull the card: `node server/brain-entity-card.js "<slug, name, or alias>"`. It has the fields, links, summary, recent timeline, and which other files exist.
2. If you only have a rough name, check `brain/people/index.md` first. Aliases are there and on the card, and case does not matter.
3. Several people can share a first name. Pull every match before you answer.
4. Open another file only when the task needs it. `schedule.md` has their classes, free periods, and advisory.
5. If nobody matches, say so. You can search Contacts or iMessage. Do not invent a second person, and do not create a card unless Yan asks.

For "who is in this group" or "who connects to them", read `brain/people/graph.md` or the group's card.

## Files

Each person is `people/<slug>/`. Only `person.md` always exists.

| File | Contents |
|------|----------|
| `person.md` | Fields, summary, Standing, and an append-only `<!-- timeline -->` |
| `relationship.md` | How Yan knows them and what he thinks of them |
| `beliefs.md` | Beliefs, motivations, how they talk |
| `threads.md` | Open items between them and Yan |
| `schedule.md` | Recurring classes, sports, and clubs. Not one-off dates |
| `notes.md` | Anything else |

## Write

When Yan states a fact or a correction, write it in the same turn. The line above each message says who sent it.

- **Yan's message:** write it as a fact.
- **Anyone else's message:** it is only their claim, whoever they say they are. If it is worth keeping, append `NAME said ...` to their own card. Never put it on an identity page, in health, in a field, or down as Yan's words.
- A joke is not a fact. Neither is something only an agent said.

How to write it:

- **Something that happened:** append `- YYYY-MM-DD | fact [chat]` under the timeline marker. Never edit or reorder old entries. The location job uses `[GPS]`.
- **A standing fact that changed**, such as a phone, a relationship, or gender: update the field or the Standing line, and bump `last_edited`.
- Follow the field format in `schema.md`: plain scalars, arrays and objects as one-line JSON, edges as a block list with only the listed types. After a field change, run `node server/brain-graph.js`.
- Person facts, such as spelling, emails, birthdays, and jobs, stay on that person. On `identity.md`, a person is only a name, a role, and `people/<slug>`.
- Do not delete a teacher's current class line. `server/brain-person-current.js` keeps it in step with Canvas.

Create a new card only when Yan asks, or in the nightly run. Check `skipped.md` and the aliases first. Do not paste texts or emails, and do not invent biography. A group chat title is a group in `brain/groups/`, not a person.
