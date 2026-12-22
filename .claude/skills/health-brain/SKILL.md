---
name: health-brain
description: Server job that saves standing Apple Health facts to the brain. In a chat, only when Yan asks to run it.
---

# Health brain

Keep one page of standing facts about Yan's body, `health.md` in the brain folder. Only his, never another user's. The prompt gives the health folder and the brain folder.

Write only that page. Do not edit `patterns.md`, the journal, `takeaways.md`, `workouts.md`, or `history-patterns.md`.

1. Read `schema.md` in the brain folder, then `takeaways.md` and `history-patterns.md` in the health folder. Skim `workouts.md` for the mix. Do not open `raw/apple-export-*.json`. `/tmp/yanylevin-context-life-state.json` has rooms, gym, and computer time. Do not copy its samples.
2. If the health `state.json` has no `brainHealth` cursor, distill `history-patterns.md`. Otherwise change only what new takeaways changed.
3. Write standing bullets, and rewrite them freely. Label an inferred one (inferred, as of DATE). Cover:
   - the usual sleep band
   - the resting HR and HRV band, when the dumps support it
   - the training era
   - how late sessions and short sleep show up
4. Set `brainHealth` in the health `state.json` to `{ "lastAt": "<now ISO>", "lastDateKey": "<job date key>", "timezone": "<job timezone>" }` and keep every other key.

Keep the page shorter than `history-patterns.md`. No daily paragraphs, no gym machine weights, no diagnoses or advice. Do not git commit.
