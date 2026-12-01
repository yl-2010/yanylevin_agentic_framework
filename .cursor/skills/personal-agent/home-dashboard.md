# Home dashboard context

Read this file only when the turn is about the **/home** dashboard (classes, todos, dates, projects, school attachments, OneDrive school files). This is **not** a skill and is **not** widget/mail/news-compile instructions.

Schedule files (weekly PDF / `schedule.json` / bells): Read `.cursor/skills/class-schedule/SKILL.md`. Past chats: `.cursor/skills/past-chats/SKILL.md`.

The live UI is `yanylevin.com/home` (`home/index.html`, `home/app.js`, `home/styles.css`, `home/chatbot.js`, `home/markdown.js`). Yan's classes, todos, dates, health, and chats live in `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.education`. Alex's tree is `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.prasham-education`. Express `/api/home/data` (not this agent) is what the page reads. Git does not auto-deploy. If you change those UI files, run `npm run deploy:web` after push.

Yan-only `/debate` (`debate/index.html`) reuses the same SPA and `/api/home`. The project folder is `$HOME/Documents/Projects/Debate` (id `debate`). Chat is the Personal Agent (same history). Google login is `you@example.com` only. Do not copy the JYPE isolated workspace.

Shared JYPE dashboard is `yanylevin.com/jype` (`jype/index.html` reuses the home SPA via `window.YL_HOME`). Data and files live in `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/JYPE` (`classes/<id>/class.json`, `projects/<id>/project.json`, `todos/`, `dates/`). Live HTML sites are `sites[]` URL tiles on the related class (or project if it is not a class), not a Notes project. A page from the JYPE Teams group, the JYPE iMessage group, or `/jype` goes on the JYPE class. A 1:1 does not. Yan's own pages stay on his OneDrive class until he sends that URL into the JYPE group or to a JYPE member. No Canvas sync. Todos are agent-only. Chats: `Projects/JYPE/.chat-history/`. Express `/api/jype/*`. Do not write Yan's `.education` tree unless Yan asks.

Allowed users and write scope are in `.cursor/skills/personal-agent/SKILL.md`. Never delete fixture objects (`"fixture": true` or ids starting with `_example-`). Fixtures are hidden from `/api/home/data`; keep them on disk as the layout reference.

## File schema

Canonical schedule files live in `.cursor/skills/class-schedule/SKILL.md` (weekly PDF + `home/<email>/schedule.json`).

```
home/<email>/
  meta.json                 # gradeFolder, onedriveRoot, onedriveWebRoot (SharePoint Documents URL for opening Word/Excel/PPT in the native apps), optional hiddenFiles / visibleFiles / filesTop / filesBottom for user-level dropped files; optional projectsTop / projectsBottom for the Projects panel
  # Yan's last-opened map stays in git at home/<email>/.projects-opened.json. Commit it.
  # JYPE's map is Projects/JYPE/.projects-opened.json on OneDrive.
  schedule.json             # bells + weekdayPeriods + closedDates (from PDF)
  deleted.md                # agent-only: objects this user deleted on purpose; nightly jobs skip recreating them
  .chat-history/            # Personal Agent transcripts (listed unless hidden, or expired iMessage/Teams @agent ephemeral)
  .chat-uploads/            # attachment staging (expires with session)
  # optional user-level dropped files sit here (not a context/ subfolder)
  todos/<todoId>/todo.json + optional dropped files
  dates/<dateId>/date.json + optional dropped files
  daily-briefing/           # Yan only: meta.json, profile.md, preferences.md, taste.md
  location/                 # Yan only: GPS stays/trips (not a dashboard object)
  classes/_example-dummy/   # fixture layout only. Real Yan classes live on OneDrive
    projects/<projectId>/
    project.json + optional dropped files (e.g. CONTEXT.md, hidden from UI by default)
    todos/<todoId>/todo.json + optional dropped files
    dates/<dateId>/date.json + optional dropped files
    cases/<caseId>/                 # Debate project only today
      case.json                     # name; Aff/Neg are sides, not separate folders
      todos/<todoId>/todo.json      # optional; still show on /debate home and /home home

OneDrive (Yan, `meta.json` onedriveRoot + gradeFolder, currently `11th Grade`):

  <class folder>/                 # e.g. H. Physics. Missing classes use a leading-dot name (`.Independent Study`) so Finder hides them until Cmd+Shift+.
    .education/                   # Finder-hidden. class.json + .CONTEXT.md only
      class.json
      .CONTEXT.md
    <Finder name>/.todo.json + that todo's files   # folder leading-dot when hidden (OneDrive syncs the rename)
    <Finder name>/.date.json + that date's files
```

**Hard rule:** exactly one properties JSON per object folder. New fields = new keys in that JSON, never sidecar property files. Dropped context files sit directly in the object folder (alongside the JSON) — no `context/` subfolder. **Yan standing (2026-09-17):** OneDrive is the default for storing and handling every file under a school class. Do not keep class files in `home/<email>/` or the GitHub repo unless Yan specifically says so in that prompt. **Yan classes live on OneDrive**, not under `home/<email>/classes/` (that tree only keeps `_example-dummy`). `class.json` and `.CONTEXT.md` stay in `.education/`. Every class todo and date is a folder directly under the visible class folder (`H. Physics/HW Sep 15 Ping Pong Vacuum Cannon WS/.todo.json`), with its files in that same folder. Do not leave school files at the class folder root if they belong to a todo. On OneDrive, bookkeeping is Finder-hidden with a leading dot: `.todo.json`, `.date.json`, `.CONTEXT.md`, `.deleted.md`. Projects, user-level todos, and Alex stay plain `todo.json`. Finder hides a todo/date folder until it is relevant (opened on web/iOS, or HW/CW the period before due, QA/MA two periods before due) and hides it again once a completed todo has moved into the class-view Completed box. Overdue open todos stay visible. A Canvas submission counts as checked off for Finder only. The folder hides once that todo would sit in the class Completed box. Do not write `done` into the file. Show a still-future folder early only when Yan put a file in it, or told an agent to put a file in it. When Yan asks to hide one of those folders anyway, set `finderHidden: true` on that `.todo.json` or `.date.json`. Visibility sync keeps the leading-dot name until that key is removed. Opening the page does not clear it. A Canvas download does not count. Files listed in `canvasFiles` do not count. Do not early-show Completed folders or undated todos that only unhide when opened. Hide by renaming to a leading-dot folder (`.HW Sep 15 Ping Pong Vacuum Cannon WS`) so OneDrive syncs it to every Mac. Cmd+Shift+. still shows those folders. Do not use `chflags hidden`. OneDrive does not copy that flag, and it stalls the Mac client. Projects and user-level objects stay under `home/<email>/`. Alex has no `onedriveRoot`; his classes stay in `home/you@example.com/classes/` with nested `todos/` + `dates/`.

**OneDrive Finder names (class todos/dates only):** spaces, not kebab hyphens. Web and iOS still paint `todo.json` `name` + `tag` (or `date.json` `name`). The due date is Finder-only.

- Todos: `TAG Mon D Name` → `HW Sep 15 Comparing Motion Diagrams`. Skip `TAG` when there is no CW/HW/QA/MA. Skip `Mon D` when there is no `dueDate`. Day has no leading zero (`Sep 2`).
- Dates: `Mon D Name` → `Aug 27 Advisory conference`. Skip the date part when `date` is missing.
- Illegal filename characters (`/ : " ? *` and similar) become spaces. A ` - ` dash between words becomes a space. Keep hyphens inside words (`in-class`, `14-15`, `Write-up`).
- Unique within that class folder. Extra copies Yan asked for: `HW Sep 15 Essay (2)`.
- Express visibility sync renames kebab leftovers and updates the folder when tag / due / name change. Create with this name so Finder looks right immediately.
- Projects, user-level, and Alex classes are not Yan's school OneDrive. Those folder ids can stay unique slugs (spaces are fine; do not kebab for the sake of kebab).

**OneDrive class folders (web + iOS class page):** Express lists the live `onedriveRoot` / `gradeFolder` / `onedriveFolder` tree and skips todo/date object folders (those files show on the todo/date page). Bytes stay in OneDrive. Nested leftover folders still expand as tiles. `.education/` is omitted from tiles. `hiddenFiles` / `visibleFiles` / `filesTop` / `filesBottom` still apply by basename.

**Folders inside a todo, date, project, or user-level object:** same tiles. A directory in the object folder expands in place, and folders inside that folder expand too. Do not flatten those files onto the object. Dotfolders stay hidden (`.ipynb_checkpoints`, `.todo.json`). A nested object folder (its own `.todo.json`, `.date.json`, or `case.json`) stays on that object's page. On a project or class root, `todos`, `dates`, and `cases` stay the object lists. `filesTop` / `filesBottom` pin the top list only. A nested file opens by its `path` inside the object.

**Opening files (web + iOS):** Word / Excel / PowerPoint that live under `onedriveRoot` open the same OneDrive item in the native app (`ms-word:` / `ms-excel:` / `ms-powerpoint:` with the SharePoint URL from `onedriveWebRoot`). Desktop from the website, Word/Excel/PPT iOS apps from the phone. Cmd-click, middle-click, and drag-to-tab stay native `<a href>`. Office tiles use the SharePoint URL so the new tab is still that file. Pictures use `/api/home/file` directly on click too. That covers png, jpg, gif, webp, heic, and avif. The new tab is the picture, so dragging it into another tab still shows it. HTML and PDF still open a copy on a plain click, a blob on the web and Quick Look on iOS. Query values with spaces, `#`, or accents are `ylb64.` tokens so a dragged link is not cut off at `#`. Project files under `home/<email>/` are never OneDrive, so they stay copies.

Yan’s Mac: `onedriveRoot` is `$HOME/Documents`; `onedriveWebRoot` is the SharePoint Documents URL in `meta.json`; current year folder is `11th Grade`. A real class folder is visible when its trimester includes the current term, and Finder-hidden with a leading dot otherwise. Free-period shells stay hidden. Year-long stays visible: `C. Advanced Calc`, `D. Spanish 4`, `E. US History`, `F. American Lit`, `H. Physics`. Winter (from 2026-12-01) also shows `B. Adv Prog Topics` and `G. Adv Prog AI-ML`. Hidden: `.A. Data Sci 1` (fall), `.G. PE Yoga` (fall and spring), `.Independent Study` (spring), `.Free Period A`, `.Free Period B`. History is F fall / E winter-spring; Lit is E fall / F winter-spring. Those letter swaps live on `class.json` `period` as `{ "fall", "winter", "spring" }` with `"trimester": "year"`. There is no winter-spring shell class. Period letters on the folder names are not always the current period. Class Notebooks are not those grade folders. Do not git-publish OneDrive paths.

**Context file visibility:** dashboard file tiles omit some dropped files; bytes stay in the same folder. Do not delete the file or rename to a dotfile.

- **`context.md` (any case, including `CONTEXT.md`)** is hidden by default on every class / project / todo / date / user-level folder. That file is for the model, not the app UI. Writing one does **not** need a JSON change.
- **`deleted.md`** is hidden from tiles the same way. It lives at the user root (`home/<email>/deleted.md`). Do not put it in an object folder.
- **`hiddenFiles`:** optional string array on `class.json`, `project.json`, `todo.json`, `date.json`, or `meta.json` (user-level). Each entry is a dropped-file basename (e.g. `"worksheet.pdf"`). Use when the user asks to hide a file that would otherwise show. Matching is case-insensitive.
- **`visibleFiles`:** optional string array on the same JSON. Shows a file that would otherwise be hidden, including `CONTEXT.md` if the user asks to see it. Wins over `hiddenFiles` and over the context.md default. Unhide by adding the basename here; hide context.md again by removing it from `visibleFiles`.
- **File tile order (web + iOS):** default is newest filesystem mtime first (same mtime, then A-Z). Override per folder with two optional string arrays on the same JSON. Array order is the pin order.
  - **`filesTop`:** stuck to the top of the tile list, in this order
  - **`filesBottom`:** stuck to the bottom, in this order
  - Everything not listed stays in the middle, still newest-mtime first
  - Matching is case-insensitive. Missing names are skipped. A name in both lists stays on top. Hidden files stay hidden even if pinned. Omit the key when the list is empty (do not leave `[]`).
- **URL tiles (web + iOS, `/home` and `/jype`):** a file tile that is only a link. Click opens the URL. Nothing is downloaded.
  - `sites` on `class.json` / `project.json` / `todo.json` / `date.json`: `[{ "name": "QA #1 Study Guide", "url": "https://yanylevin.com/spanish4/fall-qa-1/" }]`. Prefer this for live HTML pages. A OneNote page adds `clientUrl` (`onenote:https://…`), `oneNote` (`personal` or `content-library`), and `pageId`. The tile name for Yan's page is the assignment name. The teacher page is `Content Library: ` plus the page title. Web click opens desktop OneNote. iOS opens the OneNote app. The nightly Canvas agent writes these. Leave them alone on any other pass. A Write page uses the same list, with `write` set to `"page"`, `pageId`, and optional `notebookId` and `sectionId`. `url` is `https://yanylevin.com/write/?page=<pageId>`. The chip name is the current `page.json` title. Attach and detach with the Write tool `write_link_page`, not by editing the json by hand.
  - Or drop a small JSON in that folder (`{"kind":"url","name":"...","url":"https://..."}`) or a `.url` Internet Shortcut. Same tile. Works on OneDrive class folders too.
  - Study guides and notes go on the related **class**, not a Notes project.
  - **JYPE vs Yan:** a page from the JYPE Teams group, the JYPE iMessage group, or `/jype` goes on `home/projects/jype/classes/<id>/class.json`. A 1:1, including Alex, Example Friend, or Example Neighbor, does not. Yan making a page for himself uses his OneDrive `.education/class.json`. Add the JYPE tile when Yan later sends that URL into the JYPE group or to a JYPE member. Shared class is not a shared tile.
- **Project list order (web + iOS):** default is newest last-opened first. Opening the project screen (web or iOS) records that. Creating a project counts the same: write the folder id and now (ISO) into `.projects-opened.json` after `project.json`. Never-opened leftover-`order` projects stay below those, then A-Z. Override with two optional string arrays on **`meta.json`**. Array order is the pin order. Pins match folder id or display name, case-insensitive.
  - **`projectsTop`:** stuck to the top of the Projects box, in this order
  - **`projectsBottom`:** stuck to the bottom, in this order
  - Everything not listed stays in the middle, still newest-opened first
  - Missing names are skipped. A name in both lists stays on top. Omit the key when the list is empty (do not leave `[]`).
  - On create, merge that project id into the opened map (now ISO). Yan's file is `home/<email>/.projects-opened.json` in git. JYPE's is `Projects/JYPE/.projects-opened.json`. Create the file if missing. Keep other keys. Commit Yan's file. Do not set leftover `order` on a new project.

### Properties

- **class.json:** `name`, `period` (A–H letter, or a `{ "fall", "winter", "spring" }` map when the letter swaps), `trimester`, optional `description` (always markdown when set), optional `sites` (URL tiles above), optional `onedriveFolder` (basename under `meta.json` `onedriveRoot`/`gradeFolder`, e.g. `"H. Physics"` — class page file tiles list leftover files in that folder live; omit to auto-match by class name), optional `hiddenFiles` / `visibleFiles` / `filesTop` / `filesBottom` (string arrays — dashboard file-tile visibility and pin order; `context.md` is hidden by default), optional `canvasLink` (https URL to that course’s Canvas gradebook, e.g. `https://canvas.instructure.com/courses/3639020/grades` — web and iOS class views show the same Canvas orb as todos/dates only when set; clear/omit to hide), optional extras
  - `trimester`: `"year"` (always visible), `"fall"` | `"winter"` | `"spring"` (one tri), or an array like `["fall", "spring"]` for multi-tri but not year-long
  - Year-long folders + context stay on disk all year
  - Trimester-only classes stay on disk forever (never delete)
  - Visibility is enforced by the Express `/api/home/data` payload (out-of-season classes omitted). The API still sends `schedule.trimesters` plus a class `periods` map when the letter changes by term. The web UI never labels year-long vs trimester.
  - Year-long `canvasLink` is the current trimester's Canvas gradebook only. Fall, winter, and spring course ids all stay in `course-map.json`, so todos, todo scores, assignment links, and teacher comments from each term stay on that class. If this term's course is not published yet, omit `canvasLink` and the class grade stays blank. Todo links still open the assignment they came from, including last term. A trimester class keeps its existing `canvasLink` until its own course exists. Code sets this on each Canvas apply. Do not point a year-long class at last term's gradebook.
  - **Free periods:** when an A–H period has no real class that trimester, use a Finder-hidden OneDrive folder `.Free Period <LETTER>/.education/` with `"name": "Free Period"`, `"period": "<LETTER>"`, `"freePeriod": true`, `"id": "free-period-<letter>"`, and `trimester` covering only the terms that slot is empty. Schedule rows show period tag + `Free Period` (e.g. `C Free Period`). Todos/dates under that shell use context label `Free Period C` so multiple free periods stay distinct. Prefer a real class over a free-period shell when both match the same letter.
- **project.json:** `name`; optional `filter` (short label on that project's Dates filter circle, not in the project name; omit it and the circle is the usual dot); optional `description` (always markdown when set); optional `href` (https or site path — clicking the project leaves this dashboard and opens that URL, e.g. Yan’s JYPE tile `"href": "/jype/"`); optional `sites` (URL tiles); optional leftover `order` (number, used only among never-opened unpinned projects); optional `hiddenFiles` / `visibleFiles` / `filesTop` / `filesBottom` (string arrays). No `period`, no `trimester`, not on the class schedule. Do not set `order` to pin a project; use `meta.json` `projectsTop` / `projectsBottom`.
  - Same nested `todos/` + `dates/` folder layout as classes
  - New projects go in `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/<Finder name>`, tier `main`, unless Yan says school, hidden, or backend. School projects go in `$HOME/Documents/Projects/<Finder name>`. Mirror `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.example-dummy` (skip `fixture` and `order` on a real project). `project.json` needs stable `id` (kebab, unchanged when the Finder name has spaces) and `tier` (`main`, `hidden`, or `backend`). Main has no leading dot. Hidden and backend both have a leading dot. Changing tier is a rename plus that key. Backend never shows in the projects box. Collapsed shows main. Expanded adds hidden. After create, record the folder id in the opened map as opened now so it shows at the top of the unpinned list. Commit Yan's opened file.
  - Home UI: Projects box sits below class day panels + Dates (web right column; iOS wide same; iOS single-column above Completed). Under Projects, a Comments box lists teacher Canvas comments from every todo. The home window starts when Canvas releases the comment, not when the teacher wrote it. The card still shows the write time. A release on a day with schedule blocks stays 24 hours. A release on a day with no blocks (weekend, closed date, or a weekday the schedule leaves empty) stays 48 hours. After that it leaves the home dashboard and stays on the class page and the todo page. Same comment rows as the class page. Collapsed shows the 3 newest by release time. Empty means no box. Not on /jype or /debate.
  - Yan’s Debate tile uses `"href": "/debate/"`. JYPE uses `"/jype/"`.
- **case.json** (only under `projects/debate/cases/<id>/`): `name`. Optional `resolution`, `aff`, and `neg`. Optional `hidden` (true omits the case from the cases list on `/debate` and `/home`; the folder stays on disk). Each case is one object with Aff and Neg sides (not two folders). `/debate` lists them as a stacked Aff/Neg pair above Dates. Clicking a side opens `/debate/case/<id>/aff` or `/neg`. A side with no body is the title only. A side with a body renders the speech: resolution, framework (value, criterion, why), definitions, then contentions (chain first, then cards). A card is `tag`, `quote`, `source`, `url` (https link to the direct text), and `means` (cue bullets). Framework `text`, definition `points`, contention `chain`, and card `means` are bullets of things to say. A framework and a definition can each carry `cards` in the same shape as a contention card (`tag`, `quote`, `source`, `url`, `means`). Each side also has a `blockfile` of A2 answers (label, title, chain cues, cards). On a wide screen the speech is the left column and the blockfile is the right. A phone stacks the blockfile under the speech. Quotes stay full sentences. The side switch is always Aff, then Neg. Do **not** render a todo list on the case page. Nested `cases/<id>/todos/` still flatten onto the debate project so they show on `/debate` home and `/home` home. Case building is `.cursor/skills/debate-cases/SKILL.md`.
- **todo.json:** `name`; optional `description` (always markdown when set); `dueDate` (YYYY-MM-DD), `dueTime` (HH:MM); `done` (boolean, default false); optional `completedAt` (ISO timestamp set when checked off, cleared when reopened — Completed list sorts by this, newest first); optional `createdAt` (ISO timestamp set when the todo is created — open TODO lists use this for same-due ties; API falls back to file birthtime when omitted); optional `tag`: `CW` | `HW` | `QA` | `MA` (omit for normal todos); optional `showInDates` (boolean — when true, the open todo also appears in Dates lists alongside important dates); optional `hiddenFromHome` (boolean — when true, omitted from home TODO/Completed and the unfiltered home widget; class and project pages still show it); optional `hiddenFiles` / `visibleFiles` / `filesTop` / `filesBottom` (string arrays); optional `sites` (URL tiles); optional `canvasLink` (https URL to the Canvas assignment/page — UI shows a Canvas button only when set; clear/omit to hide); optional `canvasId` (Canvas assignment id, set by Canvas sync so later runs match even if the title/due date changed); optional `canvasFiles` (`[{ "id", "name" }]` — teacher attachments Express downloaded into this folder; do not submit those as Yan's work; omit when empty); optional `kind`: `"dailyBriefing"` for the morning news todo (user-level only, no tag, `showInDates: false`, `capsules` array, per-capsule and top-level `citations`). Compiling the brief is the **daily-news** skill, not this file. When a news capsule is attached in chat, read that file and answer follow-ups; do not retag briefing todos as schoolwork. Canvas sync (personal-canvas skill) may create/update class todos from Canvas; it must **never** write `done` or `completedAt`.
  - optional `linkedFiles` (`[{ "todo", "canvasId", "name" }]`, `[{ "todo", "canvasId", "pageId" }]`, or `[{ "project", "name" }]`). A pointer to a file or OneNote page that stays in another todo of the same class, or to a file that stays in a project folder. `name` is the filename. `pageId` is a OneNote site already on that todo. Express reads the https URL and `onenote:` client URL from there. `canvasId` is matched first, so a renamed Finder folder still resolves. `todo` is the Finder folder id without a leading dot, used when there is no Canvas id. `project` is the project folder id (`projects/<id>/`). The website and iPhone show the same open button as the file where it already lives. Do not copy the bytes. Omit the key when the array is empty. Add or remove a pointer when Yan asks in chat. The nightly Canvas pass adds a same-class pointer when he would work in that same doc for this todo. It does not add project pointers.
  - Do not put CW/HW/QA/MA in `name`. Use `tag`. The UI shows that tag in accent blue at the same size as the title.
  - **Defaults:** `tag: "MA"` → `showInDates` defaults **on** (omit or `true`); any other todo → defaults **off**. `hiddenFromHome` defaults **off** (omit or `false`)
  - Set `showInDates: false` when the user asks to hide a specific MA from Dates; set `showInDates: true` when they ask to show a non-MA todo in Dates
  - Set `hiddenFromHome: true` when the user wants an item off the home dashboard but still on its class/project page; omit or `false` to show on home again. Express `/api/home/data` omits those todos from `class.todos` (so home flatten skips them) and puts them on `classOnlyTodos`. Class pages merge both lists.
  - **Open TODO sort (web + iOS):** earliest `dueDate` first (overdue included); undated below all dated; same date → timed above date-only; exact same due (or both undated) → older `createdAt` above newer (most recently added at the bottom)
  - **Class page Completed (web + iOS only):** a checked-off todo stays in that class's TODO list (struck through) until the hold ends. Due on a day this class meets: before or during that period stays until the period ends; after class that day moves to Completed at the due time. Not a meeting day: stays until the end of this class's next meeting after the due date. Date-only due = start of that day, so a class that meets later that day holds until that period ends. No due date → Completed immediately. Home and project pages still move to Completed as soon as the box is checked.
- **date.json:** `name`; `date`; optional `time`, `description` (always markdown when set); optional `hidden` (true omits the date from `/home` and iOS Home; the folder stays on disk); optional `hiddenFiles` / `visibleFiles` / `filesTop` / `filesBottom` (string arrays); optional `sites` (URL tiles); optional `canvasLink` / `canvasId` (same Canvas button as todos, used for syllabus or calendar-event dates)
  - Dates / showInDates todos under a **class** filter as the home-hat (`class`) category
  - Dates / showInDates todos under a **project** or user-level filter as the dot (`loose`) category, never the hat
  - Home Dates filter order: MA · class hat · dot

Mirror the layout of `classes/_example-dummy/` (and `projects/_example-dummy/` for projects) when creating objects.

### Description formatting

`description` is markdown. Web and iOS render it on the detail screen. Names stay plain text (list rows do not parse markdown).

When the field is set, **always write markdown**. Never a single run-on paragraph when there is more than one fact. Use `**lead-ins**`, bullets, links, and blank lines.

A Canvas assignment description keeps the full assignment body. Format it. Do not shorten it. A line that is not in Canvas, such as an extension or a corrected due, stays.

Copy the shape of `home/you@example.com/dates/fall-orientation-day-1/date.json`.

### Todo identity (never collide)

Todos are distinct by the triple **`name` + parent + `dueDate`**:

- **parent** = the parent class folder (OneDrive `<onedriveFolder>/<Finder name>/` for Yan; `classes/<classId>/todos/…` for Alex / fixtures), project folder (`projects/<projectId>/todos/…`), or **user-level** (`todos/…`)
- **`dueDate`** = the `YYYY-MM-DD` string, or **none** when omitted / empty (`dueTime` alone does **not** make them distinct)
- Same name under different parents, or same name/parent with different due dates → **different todos** (create both as asked)
- Folder `todoId` is the on-disk folder name — still keep it unique **within that parent folder** (never overwrite). On OneDrive classes, that name is the Finder string above (`HW Sep 15 Title`), not a kebab of the title.

**Before creating a todo**, scan existing todos in that same class / project (or user-level), including completed and Finder-hidden folders. If another already has the **same `name` + same parent + same `dueDate` (including both none)**, or a **similar name** on that same parent + dueDate (same rules as dates: lowercase, strip years, advisor/advisory, singular/plural):

1. **Update that folder** unless Yan asked for a second copy of the same work
2. The ` (2)` / ` (3)` suffix is **only** when Yan asked for another copy with the same triple. Then: do **not** overwrite; append ` (2)` first; **if `Name (2)` already exists with that same parent + dueDate, use ` (3)`**; if that exists too, ` (4)`, and so on — always the smallest unused ` (N)` (e.g. `Essay` → `Essay (2)` → `Essay (3)`)
3. Use a matching unique folder name (OneDrive: `HW Sep 15 Essay (2)`; elsewhere a unique folder id is fine)
4. Brief reply may mention the rename (“Added Essay (3) due Fri”)

Nightly actions never invents ` (2)`. It updates or skips.

Updating / flipping `done` on an existing todo is fine — this rule is for **create** only.

### Date identity (never duplicate)

Same event if same **parent** + same **`date`** + **similar name**:

- lowercase, strip year tokens (`2026`, `2026-27`, `2026–27`)
- advisor = advisory
- singular/plural on the last word (`conference` / `conferences`)
- equal after that, or one name contains the other
- same parent + same date + same `time` also matches when names share a real word (advisor, picnic), not dentist vs conference at 14:00

If it matches: **update that folder**. Never mint a new slug. `Advisory conference` and `Advisor conferences 2026–27` on 2026-08-27 are one event. Last year's first day does not match this year's: the `date` field differs.

Folder `dateId` stays unique within that parent folder. On OneDrive classes, that is the Finder name (`Aug 27 Advisory conference`), not a kebab of the title.

### Manually deleted (`deleted.md`)

When the user asks to **delete** a class, project, todo, or important date (not check off, not hide a file, not a move), append a row to `home/<email>/deleted.md` **before** removing the folder. Create the file if it is missing (copy the header from `home/you@example.com/deleted.md`). Alex writes only `home/you@example.com/deleted.md`.

Do **not** record:

- Moves (write the new folder, then delete the old one with no `deleted.md` row)
- Checking `done` / setting `completedAt`
- Daily briefing todos (`kind: "dailyBriefing"`)
- Fixtures

Row format (one line):

`- deleted YYYY-MM-DD HH:MM | kind | Name | on YYYY-MM-DD HH:MM | parent | was path`

- `deleted` timestamp is local now (date and time)
- `kind` is `date` | `todo` | `class` | `project` (calendar rows use the personal-calendar skill)
- After `on`, include the object's own date and time when those fields exist. Drop `on …` if there is no date
- parent: `user-level`, `class:<id>`, `project:<id>`
- `was` is the former folder path (helpful, not a unique key)

If the user later asks to add that thing back, create it and **remove** the matching row from `deleted.md`. Nightly jobs skip by judgement, so a leftover row would keep blocking it.

Nightly / Canvas / school-mail: if a proposed create looks like a row in `deleted.md`, skip it. Do not require the clock time or even the calendar day to match byte-for-byte. Same event in the same school year is enough. Next year's first day is a new event. Do not write `update <gone-path>`.

### Due means a todo

**Yan, 2026-10-30.** When he says something is due at a time, write a todo. Leave `showInDates` off, including an MA he just named. Do not create a `date.json`. Do not add an Apple Calendar event.

### Agent jobs stay off his list

**Yan, 2026-11-08.** Telling the agent to do something does not add a todo on his home list. That includes @agent and @agentg, from Yan or from Alex. Make a get well site, make a chem site, build a page, or any other job handed to the agent. Do the work. Do not also write `todo.json` for it. Write a todo when they ask for one, or when something is actually due.

### Student survey mail stays off his list

**Yan, 2026-11-13.** A survey, poll, or form a student sent to `owner@school.example` is not a todo. Stats projects, classmate blasts, and Student News. Do not create one. If one is already on the list, delete the folder and add a `deleted.md` row. A form a teacher or the school assigned him stays a class todo. Canvas sync already makes those.

Dates only when he says add date. That is a yanylevin Dates row. Apple Calendar only when he says add to calendar. Write both only when the same message names both. Canvas sync still defaults existing MAs into Dates. That path is not this rule.

### Time phrases

When the user says a due/start time in natural language, resolve it like this:

- **Beginning of day** / **start of day** → `dueTime` `08:30` on that date (school morning, not midnight)
- **Beginning of class** / **start of class** / **before class** → the scheduled start time of that class on that date from `schedule.json` (`bells` / `dayOverrides` for the class’s period letter). If that class’s time on that date can’t be resolved, ask — don’t guess.

## Classes UI schedule rules

Home **Classes** layout, bells, and `schedule.json` keys: Read `.cursor/skills/class-schedule/SKILL.md`.

## Live page context

Express Personal Agent turns include a Live context clock and the current class. Trust that for what class you are in. The rest of the day and the week are not preloaded. Open the weekly PDF / `schedule.json` (class-schedule skill) when you need another period, or when editing schedule data.

**Web + iOS:** the client also sends the exact home screen open (home, expanded class/project, todo detail, date detail, news capsule). Prefer that object as the default edit target unless the user names something else. On iOS this is the Home tab's navigation (still applied when the user switches to Chat). When a news capsule is open, Live context includes the full story body and citations. Answer follow-ups from that. iOS may also attach the capsule as a markdown file. News source rules: `.cursor/skills/daily-news/SKILL.md`.

### Open the page (`open_home_page`)

Express / web / iOS only. Cursor Desktop does not have this tool.

Call `open_home_page` when the user asks about **one** dashboard object, says show me / take me there, or you just created the thing they would look at. The website navigates in place (chat stays open). iOS stays on Chat; the Home tab is already on that page when they switch to it.

The jump happens **once**, when your final reply for this turn lands. Not when you call the tool. File writes and chat polls do not replay it. Last call in the turn wins. A later turn can jump again (same page or a different one) by calling the tool again.

- `view`: `home` | `class` | `project` | `todo` | `date` | `capsule` | `case`
- `todoId` / `dateId` / `classId` / `projectId` are **folder names on disk**, not the UI title. Class OneDrive todos look like `HW Sep 15 Title`. Class todos need `classId`. Project todos need `projectId`. Capsules need `todoId` + `capsuleId`. Debate cases need `caseId` plus `caseSide` (`aff` or `neg`). That opens `/debate`, not a nested `/home` project page.
- After a create, call once the folder exists so clients can resolve it.
- Skip if Live context is already that page. Skip lists of many items. Skip mail, news compile, fitness, and anything outside `/home`.
- You can call it mid-turn (after you know the id). The page still waits until the turn ends. Do not mention the tool or tell them to refresh.

## Chat attachments (web + iOS)

Users can attach files in Personal Agent chat (web: drag onto /home composer or thread, or paste; iOS paperclip). Staging lands under `home/<email>/.chat-uploads/<sessionId>/`.

- Files stay available for the **entire chat session** — later turns can still copy/read them; do not ask the user to re-send
- Inspect attachments as needed (images may also be shown inline to the model)
- When an attachment belongs in long-term dashboard context, **copy identical bytes** into the matching place. Prefer `node --env-file=server/.env server/canvas-files.js store --src <path> --class <id> --todo "<Finder folder>"` or `--canvas-id`, with `--name` when the filename should not be the upload name. That lands in OneDrive with a File Provider fsync. Do **not** `cp` into `home/<email>/classes/` and call it done. The website and app list the OneDrive folder live. A GitHub copy shows in the UI and misses Finder and phone OneDrive. A new `.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, or `.pptx` can be stored that way. If that Office file is already in the folder, `store` refuses. Edit it in Word, Excel, or PowerPoint with computer use and save from the app.
- Read the PDF before filing it. It is homework, or it is a scan of an MA or QA he already took.

**Homework or classwork.** A worksheet, write-up, or other file for an assignment. Find the todo that already exists in that class, including completed and Finder-hidden folders. Canvas sync usually created it. Match `canvasId`, then the assignment title, then a similar name. A new todo is rare, only when Canvas and the dashboard both have nothing for that assignment. Rename a junk upload (`Scanned Document 16`, `IMG_1234`, `Screenshot`, `Untitled`, kebab-case, snake_case) to a clear name. Homework names are loose. Pick what the assignment actually is. The Canvas title is the usual choice when the todo has one. Otherwise use the todo `name`. Keep an upload name when it is already clear. Do not use the header printed on the sheet. Illegal filename characters (`/ : " ? *`) become spaces. Keep `#`, hyphens, and the extension. Yan, 2026-10-12 and 2026-10-19.

**MA or QA scan.** A scan of a test or quiz he already sat. The page is the assessment, with the prompts and his answers. Canvas often marks these `on_paper`. Find the MA or QA todo from the day he took it, including past due dates and completed folders. A similar name counts. `Escrito` due last week is the scan of `MA: Escrito`, even if the sheet or a study guide says `#1` or `#2`. Do not make a new todo due today to hold the scan. Store the PDF in that todo's OneDrive folder. Copy the same bytes to `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.tests/<class>/`. The folder is the class name in lowercase, such as `spanish 4` or `advanced calculus`. Last year's calculus stays `calc`. Name the file as close as possible to the Canvas assignment title, and keep MA or QA in the filename. The dashboard todo `name` drops that tag. The file does not. `MA #2: Escrito` becomes `MA #2 Escrito.pdf`. `MA: Escrito` becomes `MA Escrito.pdf`. Colon and other illegal characters become spaces. Keep `#` and hyphens. Pass that name as `store --name`. Do not use the header printed on the sheet. Rename even when the upload already has a title, if that title is not the Canvas one. Do not submit the scan unless he said submit. If a duplicate todo was created only to hold the scan, delete that folder. Do not add a `deleted.md` row for it. A similar name there can block the real assessment later. Yan, 2026-10-19.
  - **Class** (or a leftover file that should appear on the class page): that class’s visible OneDrive folder (`meta.json` `onedriveRoot` + `gradeFolder` + `class.json` `onedriveFolder`). OneDrive is the default. Do not write under `home/<email>/` or `home/<email>/classes/` unless Yan says otherwise. Prefer the todo folder when the file belongs to a todo.
  - **Class todo / date:** that class’s OneDrive `<onedriveFolder>/<Finder name>/` next to the JSON. Not `.education/todos/`. Not the GitHub `home/` tree.
  - **Project / user-level:** the object folder alongside the JSON (no `context/` subfolder), same as before
- User-level / “main home folder” = `home/<email>/` (next to `meta.json` / `schedule.json`)
- Four11 / class-schedule cards (Yan or classmates): parse into `schedule.json`, `brain/identity-school.md`, and `people/<slug>/schedule.md`. Do **not** copy the original PDF/screenshot into the user-level home folder
- Copy only what should persist; skip the rest
- Do not leave needed long-term context only in `.chat-uploads/` (cleared when the chat session ends)

Text-only and attachment turns both run on **grok-4.7 high** with Fast off. The two ModelSelections stay separate so text-only can switch back to composer later.

## Actions

- **Due time is a todo (Yan, 2026-10-30).** "X is due Tuesday" creates or updates a todo only. Leave `showInDates` off. Do not create a date. Do not touch Apple Calendar. Add date means a yanylevin Dates row. Add to calendar means Apple Calendar. Both only if he says both.
- Parse natural language into class / project / todo / important date create/update/delete. When moving a todo or date into a class or project, write the new folder, then delete the old one. Do not leave empty `todos/<id>/` or `dates/<id>/` shells. Those make the brain home mirror warn about missing json. An intentional delete must append a `deleted.md` row first; a move must not. Nightly actions also creates `date.json` rows only for rare big dates (first/last day, orientation, advisor/parent conferences, out-of-school travel, a college visit Yan said he signed up for, graduation-scale milestones) listed in the 02:30 digest. Skip or update duplicates (same parent + date + similar name, not only exact `name`). Skip anything that looks like a `deleted.md` row (judgement, not exact clocks). Do not create dates for hangouts, dentist, picture day, picnic, spirit week, club meetings, or ordinary class events. Those can still go on Apple Calendar. Homework and other todos stay on the dashboard. Do not copy them onto Apple Calendar unless Yan asked for that item there. College spam and the weekly EPS college-visit list stay off both Dates and Apple Calendar. Only a visit Yan said he signed up for.
- **College applications (Yan, 2026-10-03).** New college-app todos go on the College Prep project, folder `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/College Prep/todos/`. Display name is College Prep. Id is `college-prep`. No custom Dates filter. That includes PSAT practice, counselor talks, teacher thank-you cards, and teacher asks that are for the application. Ask Seeley about AP Physics tests is College Prep, not Physics. Canvas College Counseling 2028 syncs onto this project (`course-map.json` value `project:college-prep`), not a class.
- **Project placement (Yan, 2026-11-08).** A task from mail or chat goes on the project that message is about. Debate mail is a Debate todo in the Debate project `todos/` folder. College application tasks stay College Prep. User-level is only when it matches no project. Do not invent a project. The calendar-on-demand agent uses the same rule.
- Daily Briefing feedback (Yan): when he comments on news selection (more local, less politics, skip a beat, etc.), append a dated note to `home/you@example.com/daily-briefing/preferences.md`. Capsule thumbs are 3-way: up = more of this, down = less of this, neither (`vote: null`) = **neutral** (a real rating, not skipped/ignored). Do not attach briefing todos to a class/project or give them CW/HW/QA/MA tags. Compiling the brief itself is the daily-news skill.
- Set/clear `done`; set tags CW/HW/QA/MA when the user means school-tagged work. When setting `done` true, also set `completedAt` to an ISO timestamp (now); when setting `done` false, remove `completedAt`. On create, set `createdAt` to now.
- Set/clear `showInDates` on todos when the user wants an item shown or hidden in Dates (MAs show there by default)
- Set/clear `hiddenFromHome` on todos when the user wants an item off the home TODO/Completed lists (and the unfiltered home widget) while keeping it on the class or project page. Default is show on home. Yan standing: routine P.E. Yoga classworks (prep/participation, titles like `Yoga Class #N`) stay `hiddenFromHome: true` unless the work is actually a submission (survey, write-up, student-led session, anything that is not the usual show-up-and-participate CW)
- Hide or unhide dropped context files. Do not delete the file. `context.md` / `CONTEXT.md` is already hidden from tiles; writing it needs no JSON. To hide any other file, append the basename to `hiddenFiles`. To show a hidden file (including context.md), add the basename to `visibleFiles` on that object's properties JSON (`todo.json`, `date.json`, `class.json`, `project.json`, or `meta.json` for user-level files). To hide context.md again, remove it from `visibleFiles`.
- Pin dropped-file tile order when the user asks. Write `filesTop` / `filesBottom` on that object's properties JSON (same files as hidden/visible). Array order is the stuck order. Add or reorder names as asked; remove a name to unstick it (it goes back to mtime order in the middle). A name should not sit in both lists: top wins if they conflict, but prefer deleting it from the other list. Drop the key if the array would be empty. Do not invent an order they did not ask for.
- Set/clear `hidden` on a project or important date when the user wants it off or back on the home view. `true` omits it from `/home` and iOS Home. Omit or `false` to show it again. Do not delete the folder for a hide. Do not set `hidden` on shared JYPE objects unless the user asks to hide them from `/jype`.
- Pin Projects-box order when the user asks. Write `projectsTop` / `projectsBottom` on `meta.json`. Array order is the stuck order. Entries are folder ids or display names (case-insensitive). Add or reorder as asked; remove a name to unstick it (it goes back to last-opened order in the middle). A name should not sit in both lists: top wins if they conflict, but prefer deleting it from the other list. Drop the key if the array would be empty. Do not invent an order they did not ask for.
- When creating a project, also merge its folder id and now (ISO) into `home/<email>/.projects-opened.json` (JYPE uses `Projects/JYPE/.projects-opened.json`) so it sorts like a just-opened project (below `projectsTop`, above older unpinned). Create the file if missing. Keep other keys. Remove that id if the project is deleted. Commit Yan's opened file.
- Set/clear `canvasLink` (and `canvasId`) on todos/dates when the user provides a Canvas URL, or when following the personal-canvas sync skill for mapped classes. On mapped **classes**, set `class.json` `canvasLink` to the course gradebook (`htmlUrl` + `/grades`). Yan checks off `done` himself; Canvas sync agents must not copy completion into todo.json. Express overlays Canvas submitted/graded/planner-complete as `done` on the home API, and writes a Canvas planner override when Yan checks off a Canvas-linked todo.
- **Submit to Canvas** only when Yan says submit / turn in / upload this to Canvas. A chat file plus those words is the whole request: identify the assignment (Live context page first, then filename / due-soon / class), rename if the upload name is junk, store on OneDrive, then `canvas-files.js submit --file`. He does not have to name the assignment when it is obvious. Save / put this in / handle / store never submits. Details: `.cursor/skills/personal-canvas/SKILL.md`. Do not submit teacher files listed in `canvasFiles`.
- Store chat attachments into object folders when they are useful context (identical file bytes). Homework and MA/QA scans follow Chat attachments above, including the second copy under `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.tests/` for a finished MA or QA. **Yan class todo/date files go on OneDrive**, next to that JSON. The app/website already lists that folder. Never leave the kept copy only under `home/you@example.com/` (except `.chat-uploads` staging and the tests copy). Only put a file on the class page itself when it is not tied to a todo. "Put this in" / "save this" / "handle this file" is store only.
- When creating a static `.html` on a **class** (quotes, errors, study sheet), read `.cursor/skills/object-html/SKILL.md` and write it in that class’s OneDrive folder. Todo / date / project HTML still sits next to that object’s JSON.
- Maintain `schedule.json` when the PDF or calendar changes
- Read OneDrive school files using `meta.json` `onedriveRoot` + `gradeFolder` + the class `onedriveFolder` (read-only unless asked to write). Yan’s Mac: `onedriveRoot` is `$HOME/Documents`; current year folder is `11th Grade`. Class page tiles already list that folder live; do not copy those files into `home/<email>/`. Class Notebooks are not those grade folders. Use `.cursor/skills/personal-onenote/SKILL.md` when a school question is about an agenda, HW instructions, maps, or day packets, or when a todo already names a OneNote page. Each class `CONTEXT.md` has that notebook's section map. Writing an existing Word, Excel, or PowerPoint file means the Office app, via computer use. `textutil -convert txt` stays a read. A new Office file can still be created and stored.
- Browser / computer use: prefer Cursor Desktop on this repo, not cloud

## After edits

The Mac Express watcher pushes SSE so `/home` refreshes. Prefer committing repo home paths when finishing a batch of changes. Do not git-add OneDrive class trees. School mutations in chat: 1–3 short lines. Object `description` fields are markdown when set; the home UI renders them. Always format them (Description formatting above).
