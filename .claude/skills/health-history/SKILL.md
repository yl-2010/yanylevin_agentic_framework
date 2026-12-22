---
name: health-history
description: >-
  How the 01:00 health takeaways job updates standing Apple Health files,
  especially history-patterns.md. Yan only. Not its own agent. A health
  question in a chat is personal-health.
---

# Health history patterns

**Gate:** Yan (`you@example.com`) only.  Never spawn a cloud agent.

The 01:00 health takeaways job reads this when a new day might change a standing pattern. This is not a separate agent and it is not on the dashboard.

Clock times are America/Los_Angeles.

## Files

All under `home/you@example.com/health/`:

| File | Role |
|------|------|
| `digest-history.md` | Monthly rollup of the XML archive. Read this. |
| `workouts.md` | Session list. Skim for mix. Node owns the file. Do not rewrite it. |
| `history-patterns.md` | Standing essay. Edit it when a pattern actually changed. |
| `takeaways.md` | Daily prose. The takeaways skill owns the day's section. |
| `raw/apple-export-*.json` | Do not open. Too large. |

`brain/health.md` belongs to the 03:00 health brain job. Leave it alone.

## When to edit

After the day's takeaway is written, read `history-patterns.md`. Update it when the new evidence changes something that repeats:

- Training mix over 2022–2026
- Sleep timing that repeats (late nights, short nights before hard days).
- Recovery tells that show up more than once (RHR jumps, HRV crashes)
- Anything that clearly changed after a move or a season

If the day already fits the essay, do not touch the file. One ordinary workout is not a new pattern.

Edit in place. Change the paragraph that moved. Do not replace the whole essay for a single day.

Inferences. Not diagnoses. Not advice he did not ask for.

## Anti-patterns

- Opening yearly JSON
- Pasting sample arrays
- Mixing gym stack weights into Watch workouts
- Rewriting `workouts.md`, digest files, or `brain/health.md`
- Git commit (the Node wrapper does that)
