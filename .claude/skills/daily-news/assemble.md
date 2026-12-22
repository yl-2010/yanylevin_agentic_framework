# Assemble the Daily Briefing

The last phase. The prompt gives the news draft, the recap draft, the unslop skill, the todo to write, and the date and due time. Only for Yan.

1. If the news draft is missing, stop and say so. Never fill in with yesterday's news.
2. Apply the unslop skill to the news titles and bodies and to the recap body. Keep every URGENT bullet. It is there because the failure is still open.
3. Write the todo:

```json
{
  "name": "August 12th Daily Briefing",
  "kind": "dailyBriefing",
  "dueDate": "2026-08-12",
  "dueTime": "07:00",
  "done": false,
  "showInDates": false,
  "createdAt": "<now ISO>",
  "capsules": [
    { "id": "agent-recap", "category": "other", "title": "Agent Recap", "body": "...", "noVote": true, "vote": null },
    { "id": "short-kebab-slug", "category": "tech", "title": "...", "body": "...", "vote": null, "citations": [{ "name": "The Verge", "url": "https://..." }] }
  ],
  "citations": [{ "name": "The Verge", "url": "https://..." }]
}
```

   - The recap is first, as it is in its draft, with no citations. Then every news capsule.
   - Do not add an AP Study capsule. Code adds it after the recap.
   - Top-level citations come from the news draft, sorted by name.
   - No `tag`, class, or project. `createdAt` is now, not a copy of yesterday's.
4. Rewrite `daily-briefing/taste.md` in the home folder as a short memo, under about 40 lines: more of, less of, the written notes in `preferences.md`, and standing exclusions. Use last week's votes on news capsules, never the recap. `up` is more, `down` is less, and `null` is neutral, so keep that coverage. Do not paste articles.

On a rebuild, overwrite today's todo and keep the vote of any capsule whose id is the same.
