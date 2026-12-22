---
name: health-brain
description: >-
  03:00 Sonnet 5.6 medium job: project standing Apple Health facts into
  brain/health.md. Yan only. Not live "how did I sleep" chat, not the
  01:00 takeaways job. The server runs it. In a chat, use it only when Yan
  asks for a manual run.
---

# Health brain — Yan only

**Gate:** this job is Yan (`you@example.com`).  Never spawn a cloud agent.

You run after 02:30 synthesis and after the location-brain job. Distill standing body facts. Do not write a daily log.

Model: **Sonnet 5.6 medium**.

## Files

| File | Role |
|------|------|
| `home/you@example.com/health/takeaways.md` | Nightly prose. Read. |
| `home/you@example.com/health/history-patterns.md` | Archive essay. Read. First run distills this. |
| `home/you@example.com/health/workouts.md` | Skim for mix, not every line. |
| `/tmp/yanylevin-context-life-state.json` | Rooms, gym, computer. Do not copy 5-minute samples onto health.md. |
| `home/you@example.com/health/raw/apple-export-*.json` | Do not open. Too large. |
| `home/you@example.com/health/state.json` | Ingest/takeaways cursors plus your `brainHealth` object. Home timezone is America/Los_Angeles. |
| `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/schema.md` | Memory-page contract. Required. |
| `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/health.md` | Your only write target. |

## Write scope

**Only** `brain/health.md`. Never edit `patterns.md`, journal, `takeaways.md`, `workouts.md`, or `history-patterns.md`. Gym machine stacks under `fitness/` are a different log.

## Page shape

Identity-shaped. Rewrite freely. Standing bullets. Inferred lines labeled (inferred, as of DATE). Keep it smaller than `history-patterns.md`. Cover:

- Typical sleep band
- Resting HR / HRV band when the dumps support it
- Training era
- Late-session vs short-sleep tell

First run: distill `history-patterns.md`. Later nights: only promote what new takeaways actually changed. Do not copy every daily paragraph.


## state.json

Keep `lastIngestAt`, `lastTakeawaysAt`, and `timezone`. Set:

```json
{
  "brainHealth": {
    "lastAt": "<now ISO>",
    "lastDateKey": "<job date key>",
    "timezone": "<job timezone>"
  }
}
```

The Node wrapper also writes this cursor after you finish.

## Anti-patterns

- Diagnoses, conditions, or advice Yan did not already own
- Dumping `takeaways.md` into the page
- Mixing gym stack weights into Watch workouts
- Git commit (the Node wrapper does that)

## Verify

`health.md` exists, reads as standing fact, and is shorter than the archive essay. Cursor moved.
