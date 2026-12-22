---
name: health-takeaways
description: Server job that writes Yan's daily health takeaways. In a chat, only when Yan asks to run it.
---

# Health takeaways

Turn Yan's new Apple Health dumps into short prose, one paragraph per day. Only his, never another user's. The prompt gives the health folder.

1. Read the `raw/*.json` files newer than `lastTakeawaysAt` in `state.json`, plus `workouts.md` and `takeaways.md`. Skip `raw/apple-export-*.json`, which is too large. If nothing is new, stop and write nothing. If there is no cursor, every raw file is new, and you still merge.
2. Run `node server/life-state.js day <that day>` to see office, class, gym, and screens.
3. For each local day with new evidence, write what he did with his body: workouts by name, duration, and effort, and sleep as hours plus anything off, such as a short night or a lot of awake time. Mention steps, resting HR, and HRV only when they moved against the days around it.
4. Merge into `takeaways.md`, newest day on top. Leave older days alone unless the dump clearly corrects one.
5. If the day changes a standing pattern, edit `history-patterns.md` by the rules in `.claude/skills/health-history/SKILL.md`. An ordinary day changes nothing there. Other standing health notes in the folder follow the same rule.
6. Set `lastTakeawaysAt` in `state.json` to now. Keep `lastIngestAt` and `timezone`.

## Shape

```markdown
# Health takeaways

## 2026-01-14 Wednesday

Evening mile run (~8 min, easy). Sleep the night before was about 6.5h with a couple of awake stretches. Resting HR quiet.
```

The weekday must match that date in the job's timezone. Keep each number, rest day, and lift day on its own date.

This is lifestyle context. No diagnoses, conditions, or advice. No sample tables. The gym machine log under `fitness/` is separate, so leave its weights out unless a workout name clearly matches. Do not rewrite `workouts.md`, digest files, raw files, or `brain/health.md`. Do not git commit.

## Summer backfill

Only when the prompt asks for it. Read `digest-summer-shortcut.md` instead of the raw dumps. Cover every local day in the range the prompt gives, in the same length and shape. Keep days that already look right. Ignore Time in Daylight, Physical Effort, UV Index, State of Mind, cycling speed, cycling cadence, and Workout Effort Score.
