---
name: ap-study
description: >-
  Yan's daily 30-minute AP study packets for Calc BC, Physics C: Mechanics,
  AP Literature, Physics 2, and US History. Use when he asks how an AP is
  going, wants a packet graded, wants to skip a day, mark a topic known, or
  shift time toward one exam.
---

# AP study

Yan only. One 30-minute PDF a day, printed onto a page in the Write notebook **AP Study 2026-27**. He writes on that page with a stylus. He does not place the PDF. The 04:00 job does that itself.

`startApStudyScheduler` in `server/ap-study.js` is started from `server/index.js` when schedulers are on. It fires `runDay` at 04:00 (`apStudyLocalTime`, otherwise `04:00`). The status URL is written only after the Write page exists. If publish throws, `status.json` can keep the error and an empty url, and `maybeRunMissed` runs that day again about 45 seconds after the next boot. A day that planned nothing is left alone. Opus retries wait 20 minutes, then 60.

`runDay` does this, in order:

1. Grade the previous three days that have a Write page and are not graded yet. Ink comes from that Write page. Red notes are typed on that same page.
2. On Sunday, write the pace note as a text page in the Write notebook.
3. If the saved class syllabi are older than 25 days, read them again from the class OneNote notebooks: Advanced Calculus 26-27, US History 26-27, Am. Lit, and Physics 26-27. Class todos come from the grade folders, not from OneNote.
4. Plan the day from that class context, the learner model, and the grades already taken off the Write pages.
5. Write the question PDF and place it on a new Write page.

The job does not read or write the OneNote notebook named AP Study 2026-27. Older packets still sit there. Leave those pages there.

Do not generate a week of packets ahead. Tomorrow's packet is supposed to see today's ink.

## Morning video

The video is an addition. It does not replace the PDF Learn section or the red notes. Opus still runs first. On a published morning it also writes `days/<date>/video-plan.json`, the spoken script and the outline. `node server/ap-study.js video-plan --date <d> --force` writes that file again. When the plan is usable, `startApStudyVideoAgent` starts a Grok 4.7 high agent, Fast off, on this Mac. The call is in `runScheduled`, after the plan returns, and it does not wait on the video. A recovered morning goes through `runScheduled` too. `node server/ap-study.js video --date <d> --force` runs that same agent and waits. The video agent speaks the plan. It does not rewrite it. Force is how a day that already has a video gets another cut. The old YouTube video stays up.

The voice id lives in `server/ap-study-video-voice.js`. Change `AP_STUDY_VIDEO_VOICE_ID` there. That is the only setting. It is Kokoro `af_heart`. `server/ap_study_video_speak.py` reads that id and uses it on every line. Orpheus is not the video voice. Colors come from `brand/palette.mjs`, personal brand only. The script is spoken to Yan, and it follows the unslop skill. "Now on question four, you got zero out of one." Not a label and a score stub. A spoken line does not carry two decimal numerals. Say the number in words, once, then say what it means. Leave a pause where a person would pause, and render it as a short silence.

On-screen text goes through `draw_text` and `text_block` in `server/ap_study_video_draw.py`. One string, one baseline. Do not draw characters one at a time. A rule sits under the text box. The mp4 is built with `encode_clip` and `concat_clips` in that file.

Title cards stay, with real text. One at the start lists what the video covers. One sits between the review and the lesson, and one between each subject. Pictures sit with those cards. They do not replace the words. A review of yesterday's problem shows that page (`days/<date>/pages/page-N.png`) with his writing on it (`ink/ink-page-N.png`), and a graphic that explains the solution on top. Stock photos and real photos are for a real person or a real place, such as history. Never a full-screen stock image. Math and physics never use a stock image. Those are a graphic model, and a worked equation shows each step. The agent draws the rest and assembles the movie itself. It does not open Final Cut Pro. Before it makes the pictures or the voice, it fans out parallel local subagents. Grok 4.7 high, or another first-party model. Not fast, not Claude, not Opus, not a cloud agent. The script is already written. The playlist id lives in `video-playlist.json` in the ap-study data folder. A forced extra cut writes a new folder under `video/` so the earlier cut's files stay. Future uploads delete that cut's working files unless `days/<date>/keep-video-files` exists. After the upload, the watch url goes on that day's College Prep todo, after the Write page.

The Sunday pace check is `pace.json` for the planner. It is not a notebook page.

Once the Write page exists, the job writes a College Prep todo for that day (`College Prep/todos/ap-study-<date>/todo.json`). The file tile is the Write page, `{ write: "page", pageId, url: "https://yanylevin.com/write/?page=<id>" }`. No todo before the page exists. Do not create that todo by hand. A day that already has a todo gets the Write link on that todo. The video link is a second site, `{ name: "AP study video", url }`, with no `write` field, so a later refresh keeps it.

## What a packet looks like

[`packet-rules.md`](packet-rules.md) is the rulebook for what goes on the page. The writer prompt pastes that file in on every run, so editing it changes tomorrow's packet. The short version is that the page holds questions and room to answer them, nothing else. No subtitle recaps, no "easiest units first", no "about 30 min", no unit names in front of questions, no reassurance about skipping.

After writing, `lintPacket` in `server/ap-study-agents.js` looks for the clutter a regex can catch. If it finds any, the model gets one revise pass with the exact lines listed. Leftover hits show up as `warnings` in the run log.

Every model step (align, write, revise, grade) runs on Opus 5.5 high (`AP_STUDY_MODEL`). Yan picked it on 2026-11-23 after the Grok 4.7 packet came out cluttered. There is no Auto fallback. If Opus is out of capacity, the 04:00 job retries 20 and 60 minutes later.

## Red marks

Grading writes `notes` in `grade.json`, one per answer box: `"q1-a": "0/2 | W on gas = −PΔV | = −400 J"`. Score first, then up to 3 comments of 8 words or fewer. Full credit is just the score. Unicode math, no LaTeX. The model never gives coordinates.

`markDay` in `server/ap-study.js` types those notes in red on the Write page (`server/ap-study-write.js`). The score goes beside the box's "pts" label. Comments go in the nearest blank spot after his last line of ink in that box (`server/ap-study-marks.js`). Every note sits next to the question and his writing. Never on top of either. If there is no open spot, that note is skipped. His strokes stay. The question PDF stays. OneNote is not updated.

The original question PDF leaves blank space for his writing. It does not draw ruled lines or a scratch grid. A grid is only for a graph, and that graph still gets a blank area under it for other scratch work.

To add or fix one mark: `node server/ap-study.js mark --date <d> --note 'q3-b=1/2 | why: R goes 2→3 Ω'`. That writes the red text again, so only run it after grading.

## Where things live

Data, not in git:

`/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/ap-study/`

- `learner/model.json` is mastery, learn rate, and the next review date per topic
- `learner/insights/<exam>.md` is the grader's notes on how he learns that exam
- `preferences.md` is free text the packet writer reads (more FRQs, shorter learn cards)
- `overrides.json` is `paused`, `skipDates`, `skipDiagnostics`, and `boost`
- `days/<date>/` is that day's plan, packet, PDFs, and grade
- `status.json` is what the Daily Briefing line reads

Exams: `physics-2`, `physics-c-mech`, `us-history`, `lit`, `calc-bc`. Topic keys look like `calc-bc:10.1`.

## Commands

From the repo root. `syllabi` and a `run` whose saved syllabi are older than 25 days need `--env-file=server/.env`, because those reads go to the four class notebooks above. They do not open the AP Study OneNote notebook. Publish, grade, mark, pace, and ink-check talk only to the Write notebook.

```bash
node server/ap-study.js status
node server/ap-study.js grade --date 2026-11-24
node server/ap-study.js run --date 2026-11-25
node --env-file=server/.env server/ap-study.js know --topic calc-bc:10.1 --topic calc-bc:10.2
```

`grade` reads the ink on the Write page, grades, and types red notes beside his work. Say you graded it, and the score. A page with no ink is a missed day, not a zero. A day whose OneNote ink was baked into the imported picture regrades from the saved `crops.json`. A Write page that still has his strokes regrades from those strokes.

`run` is the 04:00 job. Use it when a morning packet never showed up. It will not rewrite a day that already has a Write page. It places the new PDF itself.

**Redo a packet.** `plan`, `write`, `render` for that date, look at `days/<date>/pages/page-*.png`, then `publish --force`. Force publish refuses when the old page has his ink. Otherwise it places a new PDF, deletes the empty Write page, and repoints the College Prep todo. It does not delete the OneNote page.

`adopt` links each imported Write page onto the College Prep todo that day already has, and deletes stylus ink he added in the Write app. That ink was a test. OneNote ink, including ink baked into the page picture, stays. OneNote itself is not deleted. Do not run `adopt` again expecting it to drop new iPad ink. The drop happens once.

## What he asks

**How am I doing.** Read `status` and `learner/insights/<exam>.md`. Answer with the exam, topics introduced against the calendar, and the weak spots. Do not dump the model.

**I already know X.** `know --topic` for each CED topic that matches. Then one line in that exam's insights file, dated, saying he said so.

**More Physics 2 this week.** Set `overrides.json` `boost` to `{ "exam": "physics-2", "until": "<Sunday>" }`. Also add a line to `preferences.md` if the ask is about the kind of problems, not the time.

**Skip Saturday.** Append that date to `skipDates`. **Pause** sets `paused` true. **Resume** sets it false and clears `boost` if he is done with it.

**Grade my AP packet.** Run `grade` for the date he means, today if he doesn't say. Do not wait for 04:00.

Week 1 diagnostics are fixed: Nov 24 Physics 2, Nov 25 US History, Nov 26 Physics C, Nov 27 Literature, Nov 28 Calc BC. A diagnostic has one question per numbered CED unit plus a self-rating row per unit. Letter units (Physics "FRQ types", USH "Writing", Lit "Essays and MCQ pacing") are exam skills. They get no question and no rating row of their own. The writer folds them into content questions. After that the calendar in `calendar.json` decides the month, and the nightly job decides the day.
