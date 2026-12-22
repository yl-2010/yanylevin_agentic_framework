# Nightly Canvas sync

Put Yan's school Canvas into the home dashboard. This file is the whole job, so do not open `SKILL.md`. Never do this for another user.

Code already fetched Canvas, created each new todo during the day, and applies due and title changes. You review that work, add the dates, fold in teacher comments, and link OneNote pages and files.

The prompt gives the `.canvas` folder. File names below are in it. Classes live on OneDrive under the grade folder's `.education`. Their files are hidden: `.todo.json`, `.date.json`, `.CONTEXT.md`, `class.json`. Do not write a plain `todo.json` next to `.todo.json`. The schema is in `.cursor/skills/personal-agent/home-dashboard.md`.

## Never

- Never write `done` or `completedAt`. New todos start with `done` false. Updates leave both keys alone.
- Never send anything to Canvas.
- Never delete a home todo or date because Canvas dropped it.
- Never recreate a todo or date that looks like a row in the deleted list. Judge by likeness, not the exact time. `canvasId` is a strong hint. A similar name in the same class and year is enough.
- Never touch fixtures (`"fixture": true`, or ids starting `_example-`).
- Never edit `canvasFiles`, clear `finderHidden`, change a `hiddenFromHome` that is already false, or turn off `showInDates` on an MA.
- Never put Canvas comments, pages, modules, or course files in a todo description or on the dashboard.

## 1. Map courses

Match the courses in `snapshot.json` to class folders by name and course code. Skip free periods and fixtures. Update `course-map.json` when you are sure. If two classes could match, take the obvious one or skip the course. Do not create a class from a Canvas course.


If no dashboard class maps, stop here. Write nothing and say so in one line.

A `project:<id>` value in the map is a project, not a class. Code writes those assignments as todos on the project and sets its `canvasLink`. Review their tags and dues there. Never create a class for one, move its todos to a class, or run OneNote for it. Its syllabus dates go in the project's `dates` folder. No other project gets Canvas rows.

`class.json` `canvasLink` is the current trimester's gradebook, `{htmlUrl}/grades`. Code sets it. Leave it empty when this term's course is not published, and never point it at last term. A trimester class that is not in season keeps the link it has. A year-long class keeps every term's course id in `course-map.json`.

## 2. Todos

Every assignment of a mapped class has one todo. Match by `canvasId`, then `canvasLink`, then name, parent, and due date. Create one only when none matches, in a folder named like `HW Sep 15 Title`, with `createdAt` now. Read `last-hourly-sync.json` first and fix what the daytime pass got wrong: tags, prefixes left on names, missing `canvasId` or `canvasLink`, duplicates, and map drift.

- `canvasLink` is the assignment `htmlUrl`. `canvasId` is its id.
- `dueDate` and `dueTime` come from the snapshot.
- `computeDue` and `inferTag` in `server/canvas-hourly-apply.js` hold the due dates and tags Yan corrected by hand. Their answer beats Canvas and the rules below. Do not undo one.
- `tag` is always set. Tags in the title win, and the highest of several counts: CW, then HW, then QA, then MA. `[CW/HW]` is HW. With no tag in the title: a quiz or check is QA, a test, essay, project, presentation, or lab is MA, in-class work is CW, other work is HW, and high points that look summative are MA.
- `name` has no tag prefix. `HW: Signed Syllabus` is `Signed Syllabus`, and `MA #F2: Forces` is `#F2: Forces`.
- `description` is the full Canvas text in markdown. Change it only to make the same words easier to scan. Never drop a sentence, number, name, or link, and never add the syllabus. Keep a line that Canvas does not have, such as an extension or a corrected due.

## 3. Dates

Read each course `syllabus` and the snapshot `events`. Write the important ones as `.date.json` with `name`, `date`, `time` when there is one, `description` when there are real facts, and `canvasLink` (the event's or the syllabus's URL): exams, concerts, trips, conferences, no-school days. Skip routine class meetings and filler. Match by `canvasId`, `canvasLink`, or a similar name on that date, and update in place.

An assignment that is already a todo gets no date, because an MA shows in Dates by itself. If both exist, remove the date, keep the todo, and add a row to `deleted.md`.

## 4. Teacher comments

Read `comments-new.md`. Add each teacher comment to the `.CONTEXT.md` of that todo or class as one short dated line, unless it is already there. Skip Yan's own comments unless they matter. Use `pages.md`, `modules.md`, and `files.md` only when they explain a thin or locked assignment. Copy a useful fact to the class `.CONTEXT.md`.

## 5. OneNote pages

If Yan would open a Class Notebook page to do a todo, link it on that todo. The tag does not matter. `.cursor/skills/personal-onenote/SKILL.md` says how to sign in and read pages. If the status is signed out, run login, then go on. Skip this step only when login fails. Do not run `link-todos`.

`onenote-seen.json` lists the pages already considered: `{ "pages": { "<pageId>": { "title": "", "notebook": "" } } }`. If it is missing, every page is new, and todos created or due since 2026-10-08 with no OneNote site count for pass 2 too.

- Pass 1: for each page not in that file, check every todo in that class, with any due date.
- Pass 2: for every todo created tonight or due from today through 14 days out, done or not, check the whole class notebook, seen pages included.

Then rewrite `onenote-seen.json` from the pages you listed.

Add each page that applies as a site, with no cap. Skip a `pageId` the todo already has.

- `name` is the assignment name for a page in Yan's notebook, or `Content Library: ` plus the page title for a teacher page.
- `oneNote` is `personal` or `content-library`.
- `url` is the page's `webUrl`, `clientUrl` is its `onenote:` link, and `pageId` is its id.
- `main` is true on exactly one OneNote site, the page Yan would open first. A title close to the todo name is a hint, and so is a level 0 page with indented pages under it. Move `main` when a better page appears.

When a Canvas description names a Content Library page, link that page. Never remove a site, and never put a OneNote URL in a description.

## 6. Files from another todo

If Yan would use a file or page from another todo in the same class, add a pointer to `linkedFiles` on the todo that needs it. The file stays where it is. Do not copy it, and do not replace this todo's own sites. Drop a pointer that no longer fits.

`{ "todo": "<Finder folder id>", "canvasId": "40000000", "name": "Example Essay.docx" }`

Use `pageId` instead of `name` for a OneNote page that stays on the other todo. Teacher files download after you finish, so link those tomorrow.
