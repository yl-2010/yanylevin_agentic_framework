---
name: fitness-os
description: Log, delete, or look up gym weights and machines for /fitness. Apple Watch workouts are personal-health.
---

# Fitness OS

Gym weights for /fitness and the iOS Gym tab. The iOS Gym text bar and Cursor Desktop both edit these files. Run on this Mac, never as a cloud agent.

## Whose files

- Allowed users: `you@example.com`, `you@example.com`
- Write only in `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.fitness/<signed-in email>/`, and never in the other user's folder.
- On Cursor Desktop, use Yan's folder unless the user names another account
- Do not edit home data, the site chatbot, or LM Studio config.

## Files

```
.fitness/<email>/
  meta.json                 # email, displayName, timezone
  machines/<machineId>/
    machine.json            # id (folder slug), name, order (lower first), color (#rrggbb)
    entries.json            # { entries: [{ id, weight, at }] }
```

- A machine folder holds only those two files. New fields go inside them.
- An entry is a uuid `id`, a number `weight` in the units the user uses, and an ISO `at` for when the set was logged.
- A session is the Pacific (`America/Los_Angeles`) date of `at`. There are no session files.
- New entries look pending in the app for 2 hours. Write them right away anyway, with real times.

## Actions

- **Log.** `100, 105, 105` is three entries in that order. Spaces and newlines also separate. Use the active machine from the prompt when none is named. `at` is now, 1 ms apart so the order holds. Append, and never drop other history.
- **Delete.** For "undo the last one", "remove the 105 I just logged", or an accidental tap, match by recent time, weight, or active machine, and remove only those entries. Clear a whole machine only when the user clearly asks for that.
- **Create a machine** when clearly asked: `machine.json`, plus an `entries.json` with an empty list. Its color must not match any sibling's `color`, in any letter case, and should be a clearly different hue. Unused ones from this list are fine: `#1b7d8a`, `#c45c26`, `#3d6b3d`, `#8b4d9a`, `#b8860b`, `#2f5d9f`, `#a63d4a`, `#5a6a7a`, `#0d9488`, `#ea580c`, `#65a30d`, `#7c3aed`, `#ca8a04`, `#0369a1`, `#be123c`, `#475569`, `#db2777`, `#0891b2`, `#b45309`, `#4d7c0f`.
- **Rename or reorder** when asked. Colors stay unique.
- Never invent a past timestamp the user did not give.

## Nobody reads your reply

The user never sees your text. They see only the data change, so they cannot answer you.

- Never ask a question or wait for a yes. Act right away.
- If it is a little unclear, take the obvious reading: the active machine, the most recent matching entry, or the most recently used machine.
- End with one short status line or nothing. No markdown.
