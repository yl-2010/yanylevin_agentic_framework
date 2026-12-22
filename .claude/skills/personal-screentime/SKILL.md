---
name: personal-screentime
description: How long Yan spent on his phone, computers, and apps, from Apple Screen Time.
---

# Screen Time

**Yan only.** The signed-in user must be `you@example.com`. For anyone else, skip this skill.

Read-only app usage for Yan's iPhone, iPad, MacBook, and Mac Studio, from Apple's own log. The Studio's rows often have no device id.

```bash
curl -sS --unix-socket /tmp/personal-agent-local.sock "http://localhost/screentime/summary?days=7"
curl -sS --unix-socket /tmp/personal-agent-local.sock "http://localhost/screentime/recent?since=2026-08-16T07:00:00Z"
```

- `summary` covers the last 1 to 14 days, 7 by default, by date, device, app, category, and hour. Start here.
- `recent` lists single sessions, newest first.
- If the socket is down, `node server/screentime-read.js summary 7` and `recent <since>` work from Terminal.app. They often fail in an agent shell, because `node` needs Full Disk Access.
- Do not copy `knowledgeC.db` into this repo.

Today's total only covers the day so far. Totals can be more than clock time when sessions overlap. Ignore ad and tracker hosts in the web data.

Say only what answers the question. Do not paste a table of minutes nobody asked for, and do not lecture.

In a 02:30 context synthesis run, read `/tmp/yanylevin-context-screentime.json` instead. That day is complete. Say what the hours added up to, evening against daytime, any streaks, and how they fit his places and calendar.
