---
name: class-schedule
description: School bells, class periods, free periods, and days off. Use when asked what class is when, or to edit a school schedule.
---

# Class schedule

- The weekly PDF, shared: `home/2026-27 Weekly Class Schedule.pdf`
- Each person's bells: `home/<email>/schedule.json`. Keep it in line with the PDF.

Live context already has the clock and the current class, heading there, or free period. Trust it for what class is now. Open the JSON or the PDF for any other period or day. Classes are in person: say "in a class", never "class meeting".

## `schedule.json`

- `schoolStart`, `schoolEnd`: the school year
- `trimesters.{fall,winter,spring}.{start,end}`: which classes are visible
- `weekdayPeriods`: weekday `1` to `5` to period letters
- `bells`: default start and end
- `closedDates`: holidays, PDDs, and reading days
- `dayOverrides`: a date's own periods in `slots`, for A–H days and for final-exam days with only 2 or 3 periods

## Home panels

Home **Classes** shows two day panels, each sorted by start time, never by period letter.

- Until 15 min after the last bell: today and the next school day. After that, and on a weekend or closed day: the next two school days.
- An A–H day (`dayOverrides.*.allPeriods`) shows only that day, with all eight periods. An empty slot shows the matching free-period shell if there is one.
- Final-exam days have no `allPeriods`. Labels are `ABC`, `DEF`, and `GH`, with exam bells and only the periods they take.
- The current class is highlighted in place.
- Classes match periods through `activeClassIdsByDate` from the server, so Fall G and Winter G never mix. The page does not mention trimesters.

Before you create or edit class folders or free-period shells, read `.cursor/skills/personal-agent/home-dashboard.md`.
