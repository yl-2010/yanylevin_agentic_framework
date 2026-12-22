---
name: personal-health
description: Yan's sleep, workouts, heart rate, steps, and recovery from Apple Health. Gym weights are fitness-os.
---

# Apple Health

**Yan only.** The signed-in user must be `you@example.com`. For anyone else, skip this skill and do not read `health/`.

An iPhone Shortcut posts a daily dump to this Mac, and a nightly job writes the takeaways. Read those files. You cannot reach HealthKit or the phone.

## Read

Start with these, and open only what the question needs:

- `home/you@example.com/health/takeaways.md`: nightly notes, newest day on top
- `home/you@example.com/health/workouts.md`: every Apple Workout
- `home/you@example.com/health/history-patterns.md`: long-term patterns
- `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/health.md`: standing facts, such as his sleep band and training era

Open `raw/*.json` only for a missing day or an exact number, such as HRV or a sleep stage. `raw/apple-export-YYYY.json` holds a whole year (2022 to 2026) in the same format. Query it with a script and never paste it. `log-YYYY-MM.jsonl` is an ingest index, not data.

Times are Pacific.


Gym machine weights are a different log (fitness-os skill). Use both when "the gym" could mean either.

## Answer

- Yan runs the Shortcut by hand. If `lastIngestAt` in `state.json` is more than about 36 hours old, say the data may be stale and answer anyway.
- Talk about it as daily life, not a medical chart. No diagnoses, and no advice he did not ask for. Give workouts by name and length, and sleep as hours plus anything that looked off.
