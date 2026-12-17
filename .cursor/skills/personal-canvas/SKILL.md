---
name: personal-canvas
description: >-
  Sync Yan's EPS Canvas into the home dashboard (assignments, syllabus
  dates, canvasLink), submit file/text/URL when Yan asks, pull teacher
  attachments into OneDrive todos. Nightly also dumps comments, pages,
  modules, and course files for agent context. Teacher comments also show
  on the todo page. Pages, modules, and course files stay off the UI. Yan only.
disable-model-invocation: true
---

# Canvas sync — Yan only

**Gate:** signed-in / default user is `you@example.com`. If the user is Alex, skip this whole skill.

EPS Canvas is `https://canvas.instructure.com`. A student API token lives in `server/.env` (`CANVAS_ACCESS_TOKEN`). Never print or commit the token.

This is an **agent sync**, not a hardcoded mapper. Read the snapshot, decide how dashboard classes line up with Canvas courses, then write home todos/dates. Nightly model: **composer-2.5** (fast=false). Express polls Canvas about every 30 seconds and creates a new todo in code. That poll does not start a model. A new assignment then starts **composer-2.5** (fast=false) and reads `.cursor/skills/personal-canvas/new-assignment.md` only, to attach OneNote pages and files for that assignment.

## When to run

- **Page open (Express, not you):** `/api/home/data?live=1` fetches submissions, planner complete, and grades for mapped courses and overlays `done` + `canvasWork` in the API. That does **not** write `todo.json`. You still never persist completion.
- **Checkoff (Express, not you):** Yan checking off a Canvas-linked todo writes a planner override (`marked_complete`) so Canvas To-Do matches. Local-only todos stay local. You still never POST planner overrides.
- **Submit (you, only when Yan says submit / turn in / upload this to Canvas):** identify the assignment, rename+store the chat file on OneDrive if he attached one, then `canvas-files.js submit` (file, `--text` / `--text-file`, or `--url`). Save / put this in / handle the file never submits. Ask only if the assignment is actually unclear.
- **Watch (about every 30 seconds):** Express fetches mapped courses, except the 01:00 nightly window (00:50 to 01:20). No model on a quiet poll. It writes the snapshot only when an assignment was added or its title, due, link, or teacher files changed. Due and title updates on todos that already exist happen in code. A missing `seen-assignment-ids.json` is filled from the current snapshot and does not start Composer. A quiet poll does not commit.
- **New assignment:** The same poll creates the todo immediately, downloads teacher files, then starts Composer. The prompt lists only those new assignments. The todo already exists. Do not create a second one.
- **Nightly:** Express runs the full fetch + this skill at **01:00** (`nightlyAgentsLocalTime` in `home/you@example.com/daily-briefing/meta.json`). Same slot as location compose/enrichment. Context synthesis is later (02:30). Daily briefing is 06:00. **Re-read todos the daytime watch created and fix mistakes.** Also review due and title updates the watch applied in code. Fold new teacher comments into class/todo `CONTEXT.md`. Run both OneNote passes across the class. Then Express pulls teacher files. On success the nightly run marks the snapshot assignment ids seen, so the watch does not create them again.
- **Manual (Personal Agent):** Yan says sync / pull / update Canvas. First fetch, then apply this skill **in this turn** (full nightly rules, including class map). Do not spawn a nested Cursor agent. After writes, Express pull still runs on the next hourly/fetch; you may also `canvas-files.js pull`.

```bash
node --env-file=server/.env server/canvas-sync.js --fetch-only
node --env-file=server/.env server/canvas-files.js submit --canvas-id 40335975
node --env-file=server/.env server/canvas-files.js submit --canvas-id 40335975 --file home/you@example.com/.chat-uploads/<session>/scan.pdf
node --env-file=server/.env server/canvas-files.js submit --canvas-id 40073386 --text "here is the paragraph"
node --env-file=server/.env server/canvas-files.js submit --canvas-id 40073386 --text-file /tmp/body.txt
node --env-file=server/.env server/canvas-files.js submit --canvas-id 40073386 --url https://example.com/doc
node --env-file=server/.env server/canvas-files.js comments --canvas-id 40335975
node --env-file=server/.env server/canvas-files.js store --src <path> --class physics --todo "HW Sep 17 Motion Diagram Warm-Up"
node --env-file=server/.env server/canvas-files.js pull
```

To run the background Composer job instead: `node --env-file=server/.env server/canvas-sync.js --force` from the repo root. One watch poll, which starts Composer only when an assignment id is new: `node --env-file=server/.env server/canvas-sync.js --hourly`.

If `.canvas/snapshot.json` is missing and the fetch CLI fails, say Canvas is not configured (token / network). Do not invent assignments.

## Files

```
home/you@example.com/.canvas/
  snapshot.json         # only dashboard / junior-year classes (assignments, events, syllabi)
  assignments.md        # readable index of that same subset
  comments.json / comments.md / comments-new.md
  pages.json / pages.md
  modules.json / modules.md
  files.json / files.md
  seen-comment-ids.json # Express marks after a successful nightly agent
  course-map.json       # Canvas course id → class folder id, or project:<id> (you maintain this on nightly; the new-assignment pass must not edit it)
  last-agent-sync.json  # written by the nightly runner, not by you
  last-hourly-sync.json # written when the watch creates or updates something
  seen-assignment-ids.json # assignment ids already handled; a new id creates a todo, then starts Composer
  pending-link-ids.json # new todos whose OneNote and file links are not done yet
  planner-overrides.json # Express: Canvas planner override ids after a checkoff

OneDrive <gradeFolder>/<onedriveFolder>/.education/
  class.json
  CONTEXT.md
<Finder todo folder>/.todo.json + student files + teacher attachments
  canvasFiles[] on .todo.json lists teacher attachment names (Express writes this)
<Finder date folder>/date.json + that date's files
```

Yan class trees live on OneDrive (see home-dashboard.md). Do not write `home/you@example.com/classes/<id>/` except `_example-dummy`.

Dashboard schema: `.cursor/skills/personal-agent/home-dashboard.md`.

## New assignment pass (Composer)

The watch starts Composer on `.cursor/skills/personal-canvas/new-assignment.md` only. Do not load this file for that pass.

## Map courses first (nightly / manual only)

1. Read each class `.education/class.json` on OneDrive (skip `_example-dummy`, skip `"freePeriod": true`).
2. Read `course-map.json` if present.
3. Match Canvas `courses[]` to those folders by name / course code (American Literature, Physics, Spanish 4, Data Science, US History, Calc, programming titles, PE Yoga, and similar). Fetch still asks Canvas for current and future enrollments, then **drops** anything that is not a dashboard class or a `project:` row in `course-map.json` before writing the snapshot (9th/10th-year shells, Class of 2028, EPS Library, Iceland EBC, Graphic Design, clubs, advisory). Update `course-map.json` when you are confident. Spring 2027 Independent Curriculum (`3669448`) is not the spring class folder. It stays `project:independent-study`.
4. **Skip** any leftover Canvas course with no dashboard class and no `project:` map row. Do not create new class folders from Canvas. Do not store or import extras.
5. A value `project:<id>` is not a class. College Counseling 2028 (`3659529`) is `project:college-prep`. Spring 2027 Independent Curriculum (`3669448`) is `project:independent-study`. Yan, 2026-12-10. Those assignments are todos on that project. Do not create a class for either course. Do not move those todos onto a class. The spring Independent Study class folder stays on the schedule with no Canvas todos. Code creates and updates the project todos, and sets `project.json` `canvasLink` to the gradebook. Nightly still reviews tags and dues on those projects. Syllabus dates for those courses go in the project `dates/` folder. Skip OneNote for them.
6. If two dashboard classes could match one Canvas course, pick the obvious one or skip that course rather than guessing into the wrong folder.
7. For each mapped class, set `canvasLink` on `class.json` to `{htmlUrl}/grades` (example `https://canvas.instructure.com/courses/3639020/grades`). Web and iOS class pages show the Canvas orb from this. The College Prep project page shows the same orb from `project.json`. A year-long class (and a class that meets this trimester) keeps every term's course id in `course-map.json`. Todos, todo scores, assignment links, and teacher comments from each Canvas course stay on that one class. `class.json` `canvasLink` is only the current trimester's gradebook. Code sets that from the course title (`Fall`, `Winter`, `Spring`) and the schedule, including on the hourly apply. If this term's course is not published yet, code clears `canvasLink` and the class grade stays blank. Do not point it at last term. A trimester class that is not in season yet keeps the `canvasLink` it already has until its own course exists.

## Stop early (junior year not on Canvas yet)

Yan is a **2026-27 junior**. Those academic dashboard classes (American Literature, Physics, Spanish 4, Data Science, US History, Advanced Calculus, programming, PE Yoga, Independent Study, and similar) are often **not published on Canvas yet**. That is expected. Nightly fetch will keep checking.

Class of 2028, EPS Library, Iceland EBC, Graphic Design, and 9th/10th-year shells are **not** substitutes.

After the map step: if **zero** real dashboard classes match a Canvas course, **stop immediately**. Do not read syllabi, do not create todos or dates, do not import extras to look busy. The runner also skips spawning this agent when nothing maps, so a quiet night is only the HTTP fetch. One short reply is enough (`Junior year courses still not in Canvas`).

When at least one class maps, sync **only** those mapped classes, plus the `project:` courses, and continue below.

## Assignments → todos

For every snapshot assignment whose `courseId` maps to a class:

- Match an existing todo in that class by `canvasId`, then `canvasLink`, then same **name + parent + dueDate**.
- Create if none, unless it looks like a row in `home/you@example.com/deleted.md`. Judgement, not exact due clocks. `canvasId` is a strong hint; similar name + class in the same year is enough. Skip those. OneDrive folder name: `HW Sep 15 Title` (tag, due as `Mon D`, JSON name, spaces not kebab), unique in that class folder. Set `createdAt` now. `done: false` on create only. Express visibility sync will rename if the due date or title later changes.
- **Update** name, `dueDate`, `dueTime`, `tag`, `description`, `canvasLink`, `canvasId` when Canvas changed.
- Prefer snapshot `dueDate` / `dueTime` (already in the briefing timezone). Undated Canvas rows may omit due fields.
- **Advanced Calculus HW (Yan, 2026-09-10):** For `advanced-calculus` todos with `tag: "HW"`, do **not** use the Canvas due as the dashboard due. Canvas is typically two period-C meetings after the start day. Set `dueDate` / `dueTime` to the **previous** period-C meeting before Canvas due, at that day's C start from `schedule.json` (`bells` / `dayOverrides`). Match by `canvasId` first so a shifted due still updates the same todo. Do not pull those dues back to Canvas on later syncs. Leave MA / QA / CW on Canvas times. If Canvas due is not on a C meeting, leave Canvas times.
- **Advanced Calculus Day 12 (Yan, 2026-10-24):** `canvasId` 40440347. Yan said this is due at the start of the next calc class. Keep dashboard `dueDate` **2026-10-27** and `dueTime` **09:55** (period C that day). Do not shift it back to the previous period C on 2026-10-21.
- **Advanced Calculus MA 2 review (Yan, 2026-10-27):** `canvasId` 40440348, Review problems from MA 2. Yan put the due back on the original Thursday. Keep dashboard `dueDate` **2026-10-29** and `dueTime` **12:25**. Do not shift it to the previous period C.
- **Advanced Calculus SP1 presentation problem (Yan, 2026-11-04):** `canvasId` 40468349. Yan said this was homework. Keep `tag` **HW**, `dueDate` **2026-11-04**, and `dueTime` **12:25**. Do not retag it MA because the title says presentation. Do not shift it to the previous period C.
- **Spanish 4 oral study guide (2026-11-06):** `canvasId` 40481133. This is the study guide for the oral, not the oral. Keep `tag` **HW**, `dueDate` **2026-11-13**, and `dueTime` **08:30**. Do not retag it MA because the title says final or project.
- **Adv Prog Topics exit tickets (Yan, 2026-12-02):** On course 3639110 (`advanced-programming-emergent-topics`), a title that starts with `ET` or `Exit Ticket` is `CW`. Day 02 (`canvasId` 40551010) and every later exit ticket in this class stay classwork. Do not tag them HW because the point value is small. Day 01 (`canvasId` 40545459) was already CW.
- **Data Science number/stat visual (Yan, 2026-10-02):** Canvas due for `Bring a number/stat/visual to class at least once` (`canvasId` 40073385) is end of term, 2026-11-18 23:59. Yan signed up to present the next Data Science class. Keep dashboard `dueDate` **2026-10-06** and `dueTime` **13:50** (period A start that day). Match by `canvasId`. Do not pull this due back to Canvas on later syncs.
- **American Literature Venn (Yan, 2026-10-19):** `canvasId` 40432088. Lunstrum extended it by email. Yan asked to turn the Venn in Monday. Keep dashboard `dueDate` **2026-10-26** and `dueTime` **08:30** (period E start that day). Match by `canvasId`. Do not pull this due back to Canvas 2026-10-20 13:50. If you rewrite the description, keep the extension line.
- **P.E. Yoga CW (Yan, 2026-09-10):** Routine yoga classworks (prep/participation, titles like `Yoga Class #N`) get `hiddenFromHome: true`. They stay on the yoga class page. Do not hide if the assignment is actually something to submit (survey, write-up, student-led session, anything that is not the usual show-up-and-participate CW). On later syncs, set `hiddenFromHome: true` on those routine CWs when the key is missing. If it is already `false`, leave it (Yan unhid that one). Leave MA / HW / QA on home.
- **Physics symposium (2026-10-27):** `canvasId` 40291677, Motion Research Symposium. Canvas has no due. The duplicate date for this assignment was the period H final, so the due now lives on the MA. Keep dashboard `dueDate` **2026-11-20** and `dueTime` **10:30**. Do not clear it because Canvas is undated. Do not create a date with this canvasId. MA #2 (`canvasId` 40291676) is the Nov 9 exam todo. Do not create a date for that canvasId either.
- **Always** set `canvasLink` to the assignment `htmlUrl`.
- **Always** set `canvasId` to the Canvas assignment id (number or string).
- **Always** tag schoolwork: `CW` | `HW` | `QA` | `MA` (do not leave mapped assignments untagged).
  - A title that already lists tags uses those tags. More than one keeps the highest. Lowest to highest is CW, HW, QA, MA. `CW/HW:` and `[CW/HW]` are HW. Do not replace that with the points guess.
  - Quiz / check / reading quiz / `online_quiz` → `QA`
  - Test, exam, essay, paper, project, presentation, lab, performance → `MA`
  - In-class / classwork → `CW`
  - Default take-home work → `HW`
  - High point values that look summative → `MA`, only when the title has no CW/HW/QA/MA tag
- Store `name` **without** a CW/HW/QA/MA prefix. Canvas `HW: Signed Syllabus` becomes `Signed Syllabus`. Keep `#F2` / `Final` after the tag (`MA #F2: Forces` → `#F2: Forces`). The dashboard paints the tag in blue next to the title.
- MA still defaults `showInDates` on; do not turn that off unless Yan asked.
- The todo `description` is the Canvas assignment body, in markdown. Keep every fact, number, name, date, link, and instruction. Use paragraphs, lists, **bold** on labels, and links so it scans. Do not summarize, and do not drop a sentence to make it shorter. Do not paste the course syllabus into a todo. Code already writes that markdown from the Canvas HTML. Rewrite it only to make the same words easier to scan. If the todo has a line Canvas does not, such as an extension or a corrected due, keep that line.

Project-mapped assignments are already todos on that project. Review tags and dues there. Do not copy them onto a class.

## Syllabus and other dates → date.json

Read each mapped course `syllabus` plus snapshot `events[]`. Create/update **important dates** (exams, concerts, trips, conferences, no-school mentioned in the syllabus, unit tests called out as calendar events). Skip routine class meetings. For `project:college-prep`, those dates go in the College Prep `dates/` folder, not a class.

- Match by `canvasId` / `canvasLink` / same name+date in that class folder. Also treat **similar names** on that date as the same event (advisor/advisory, stripped years). Update in place; never a second slug.
- If that `canvasId` is already a class todo, skip the date. An MA already shows in Dates, so a second date is a duplicate. Physics MA #2 (40291676) and the symposium (40291677) are todos only.
- Skip create if the date looks like a `deleted.md` row (same judgement as todos).
- Set `date`, optional `time`, markdown `description` when there are real facts, `canvasLink` (event url or course `syllabusUrl`), optional `canvasId`.
- Do not turn syllabus fluff into dates.

## Comments, pages, modules, course files

Full fetch (nightly, `--fetch-only`, manual sync) writes those dumps. The :00 watch does not. Pages, modules, and course files stay off `/home` and iOS. Teacher comments are the exception. The live overlay paints them on the todo page, on the same 10 second Canvas pull as grades. Home starts its 24 or 48 hour window when the student can see the comment. That is the submission `posted_at` when the teacher releases it after writing it. The card still shows the write time. Do not copy comments into `todo.json` `description`. Do not download course-file dumps into OneDrive class folders (assignment attachments still use `canvas-files.js pull`).

**Comments.** The todo page shows teacher comments (not Yan's own). Comments attach by assignment, so a year-long class shows fall and winter notes together the same way it shows both terms' todos. The live pull asks every mapped course. Read `comments.md` anytime Yan asks what a teacher said, or `canvas-files.js comments --canvas-id <id>` for a live pull. Nightly / manual: read `comments-new.md`. Fold new teacher comments into that class or todo OneDrive `CONTEXT.md` (hidden from tiles). Skip if that comment is already there. Skip Yan's own comments unless they matter. One short dated line per comment is enough (`2026-09-18 Seeley on Average Speed Write-up: …`).

**Pages and modules.** Read `pages.md` / `modules.md` when a todo is thin, locked, or clearly a module item. Copy a useful fact into class `CONTEXT.md` if it will help later (unit name, locked until score). Do not invent dates from every module item.

**Course files.** `files.md` is the Files tab index (`folder/name` plus `[file id]`). Use it to know a PDF exists. Do not create UI tiles from it.

## Submit (Personal Agent, Yan asked)

Turn in and save are different jobs.

**Turn in / submit / upload this to Canvas** (a file, a pasted paragraph, or a URL in this chat is enough; he does not have to name the assignment):

1. Identify the assignment. Prefer Live context (open todo/class). Then filename vs todo names, due-soon Canvas rows, the class he is in. Ask only if two assignments are equally plausible.
2. Look at snapshot `types` (or live assignment). File, text, and URL are different submits.
3. **File:** rename junk upload names (`Scanned Document 17.pdf`) to the Canvas assignment title, or the todo name if there is no Canvas title. Do not use the header printed on the sheet. Illegal filename characters (`/ : " ? *`) become spaces. Keep `#`, hyphens, and the extension. Store in that todo's OneDrive folder (`canvas-files.js store` or `submit --file`, which stores first). Then submit.
4. **Text:** `submit --text '…'` or `--text-file` when the assignment allows `online_text_entry` (History paragraphs, some Data Sci). Do not wrap it in a fake PDF if text is allowed.
5. **URL:** `submit --url https://…` when the assignment allows `online_url`.

```bash
node --env-file=server/.env server/canvas-files.js submit --canvas-id <id> --file <abs or repo-rel path>
node --env-file=server/.env server/canvas-files.js submit --canvas-id <id> --text 'the paragraph'
node --env-file=server/.env server/canvas-files.js submit --canvas-id <id> --text-file /tmp/body.txt
node --env-file=server/.env server/canvas-files.js submit --canvas-id <id> --url https://example.com/doc
```

No chat file and no text/URL: submit the student file already in that OneDrive folder. Skip `todo.json`, `CONTEXT.md`, and `canvasFiles` (teacher attachments). One leftover student file: submit it. None or two+: ask.

**Save / put this in / handle / store** (and any file request that does not say submit / turn in / upload to Canvas): identify the todo the same way, rename if needed, store on OneDrive. Stop. Do not call `submit`. If the destination is an existing Word, Excel, or PowerPoint file, do not store over it. Edit that file in the Office app with `cua_snapshot`, `cua_click`, and `cua_type`, and save from the app. A new Office file can be stored.

Homework goes on the todo that already exists. A new todo is rare. A scan of an MA or QA he already took goes on that earlier assessment todo, named like the Canvas title with MA or QA kept, and a copy goes in `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.tests/<class>/`. Do not make a new todo due today to hold the scan. Full rules are in the home-dashboard skill, Chat attachments.

```bash
node --env-file=server/.env server/canvas-files.js store --src <path> --canvas-id <id>
# or
node --env-file=server/.env server/canvas-files.js store --src <path> --class physics --todo "HW Sep 17 Motion Diagram Warm-Up"
```

If Canvas only accepts a quiz or on-paper (`unsupported` / `not-online-upload` with no text or URL type), tell Yan. Do not fake a file submit. A `need-text` or `need-url` result means ask him for the paragraph or link. Do not write `done` / `completedAt` into `todo.json`. The live overlay picks up `submitted`. Do not curl Canvas yourself.

## Teacher files (Express)

Hourly/nightly/fetch-only download assignment attachments into the matching OneDrive todo folder and record them on `.todo.json` `canvasFiles`. Leave that key alone. Those files show on the todo page because they sit in the OneDrive folder. They do not unhide the Finder folder. A Canvas download is not Yan starting the work. Do not submit them as Yan's work.

Spanish 4 skips pasted decoration images. Canvas names those `image-<uuid>` or `image.png` (emoji, clipart, logos). Do not download them, and delete one that is already in the folder. A real filename such as `lectura pagina 1.png`, and every PDF or doc, still downloads.

Junk Canvas names get renamed when they land. `image-` plus a uuid, `image-` plus a long random token, and scanner names like `Scanned Document 17.pdf` become the assignment title, with the original extension. A second junk file in that folder is `Title 2.png`. A real filename such as Ping Pong WS.pdf stays. Express does this on pull. Do not leave `image-<random>` in the todo folder. Spanish decoration images are the exception: drop them, do not retitle them into the folder.

## Never

- **Never** set or clear `done` or `completedAt` in todo.json from Canvas. Yan checks work off in yanylevin. Express overlays Canvas submitted/graded/planner-complete as `done` on `/api/home/data` without writing those keys. Express may POST/PUT Canvas planner overrides when Yan checks a Canvas-linked todo. An agent update must leave `done` / `completedAt` exactly as they are.
- **Never** POST/PUT/DELETE to Canvas from hourly/nightly sync. Checkoff write-back is Express only. Submit is Personal Agent only, when Yan asked, via `canvas-files.js submit`.
- **Never** delete an home todo/date because it disappeared from Canvas.
- **Never** recreate a todo/date Yan already deleted (`deleted.md`). Judgement, not exact clocks.
- **Never** touch fixtures (`"fixture": true` or ids starting `_example-`).
- **Never** put Canvas rows on a project unless `course-map.json` says `project:<id>` for that course. User-level todos stay off Canvas. Other courses stay on class folders only.
- **Never** mix this with Fitness OS gym logs.
- **Never** put Canvas comments, pages, modules, or course-file dumps on the home UI.

## OneNote links

Tag does not matter. CW, HW, QA, MA, or no tag. If Yan would open that Class Notebook page to do the todo, link it on that todo.

How to open notebooks, sign in, and read pages is [personal-onenote](../personal-onenote/SKILL.md). Follow that. A signed-out `status` means run `login`, then list sections and pages. Leave existing OneNote sites alone only if login itself fails. Do not run `link-todos`. That command scores titles in code and misses real pages.

Seen page ids live in `home/you@example.com/.canvas/onenote-seen.json`:

```json
{ "pages": { "<pageId>": { "title": "Day 1 problem set", "notebook": "Advanced Calculus 26-27" } } }
```

That file is a memory of pages already considered. If it is missing, nothing has been considered. Pass 1 is not empty. Also look at todos created or due on or after 2026-10-08 that still have no OneNote site. After you write the file, later nights use the normal two passes. Leave a todo alone when no page applies.

Pass 1 and pass 2 are nightly and manual sync only. The new-assignment agent does not run them.

Pass 1, new pages. A page id that is not in `onenote-seen.json` is new. For each new page, look at every todo in that class. Any tag, any due date. Link the page on each todo it applies to.

Pass 2, todos. Take every todo created tonight, and every todo whose `dueDate` is today through 14 days out in the sync timezone. Done or not. Any tag. For each of those, look through that class notebook for pages that apply, including pages already in `onenote-seen.json`. Link every page that applies.

- Yan's page. `name` is the assignment name. `oneNote` is `personal`.
- Teacher page. `name` is `Content Library: ` plus the page title. `oneNote` is `content-library`.

Copy `url` from the page `webUrl` (https) and `clientUrl` from the page (`onenote:`). Store `pageId` from the page `id`. The same page can sit on every todo it applies to. Do not cap how many OneNote sites a todo has. Skip a `pageId` already on that todo. Do not remove an existing OneNote site because this pass did not mention it. Keep every site whose `oneNote` is not `personal` or `content-library`. Do not put these URLs in `description`. A path in the description is not the link. When the Canvas description names a Content Library page, that page applies. Spanish writes that as Biblioteca de contenido, then the section, then the page title (`Pruebas / MA #1: ESCRITO - GUÍA DE ESTUDIO`). After both passes, rewrite `onenote-seen.json` from the pages you listed. The new-assignment pass does not do this.

Final Presentation in Data Science 1 (canvasId 40073395) does not get Day 16 Breast Cancer Prediction, and it does not link Breast Cancer Prediction.ipynb or BreastCancerPrediction.docx. Yan hid those on 2026-11-18. Do not put them back.

Exactly one OneNote site on that todo has `"main": true`. That page stays open in the file list. The other OneNote pages stay linked and sit collapsed under it. Omit `main` on the rest. Do not put `main` on a site that is not OneNote. Pick the page Yan would open first. A title close to the todo name is a hint. So is the dominant page in the section. Page listings include `level`. Level 0 is the parent. A higher level is indented under the page above it. Those subpages stay linked, and they are not the main page. If the todo has one OneNote site, that site is main. When a new page is a better fit, move `main` to it and clear it on the previous one. Do not remove the other sites.

## Files from another todo

After that todo's own OneNote sites, look at the other todos in the same class. Read the files in each sibling folder and the OneNote pages on that sibling's `sites`. If Yan would open that same doc while doing this todo, add a pointer on this todo's `linkedFiles`. The file stays in the folder it already lives in.

Tag does not matter here either. Prep for another assignment in the class counts, whatever the tags are. The todo that needs the doc stores the pointer, so the website and the iPhone show the same Word or OneNote button.

```json
"linkedFiles": [
  { "todo": "MA Oct 7 American Dream Epigraphic In-class Essay", "canvasId": "40000000", "name": "American Dream Essay.docx" },
  { "todo": "MA Oct 7 American Dream Epigraphic In-class Essay", "canvasId": "40000000", "pageId": "1-abc" }
]
```

`name` is one file in the other todo's folder. `pageId` is a OneNote site already on that other todo. `canvasId` is how a later night finds the folder after a rename. `todo` is the Finder folder id without a leading dot, used when there is no Canvas id.

Write the pointer on the todo that needs the doc. A shared draft, outline, or problem set counts. An unrelated worksheet does not. Drop a pointer when the file is gone or this todo no longer uses that doc. Do not move or copy the file. Do not edit `canvasFiles`. A linked OneNote page does not replace sites you already wrote on this todo. If the page applies here, pass 1 or pass 2 already wrote the site. `pageId` on `linkedFiles` is only the extra button when the site stays on the other todo.

On the nightly pass, teacher files Express downloads after you finish are not on disk yet. Link those on the next night. The new-assignment agent writes `linkedFiles` only on the new todo, and only after Express has downloaded that assignment's files.

## Nightly review of the daytime watch

Read `last-hourly-sync.json`. The watch creates new todos in code and starts Composer only to link a class assignment. Project-mapped assignments skip that link pass. Walk mapped class todos, and the College Prep todos that came from Canvas, against the **full** snapshot. Fix wrong tags, `HW:` prefixes left on names, Adv Calc HW dues pulled back to Canvas time, the American Lit Venn due pulled back to 2026-10-20, yoga CW `hiddenFromHome`, missing `canvasId`/`canvasLink`, duplicates, and course-map drift. A date that shares a `canvasId` with a todo is a duplicate. Remove the date, keep the todo, and add a `deleted.md` row. Then do the usual full map (new junior-year courses may have appeared). Then fold `comments-new.md` into class/todo `CONTEXT.md` as above.

## After writes

Home file watcher refreshes `/home`. Prefer committing `home/you@example.com/` when the nightly runner did not already. Manual chat: 1–3 short lines (`Synced Canvas into Lit, Physics, and Spanish`).
