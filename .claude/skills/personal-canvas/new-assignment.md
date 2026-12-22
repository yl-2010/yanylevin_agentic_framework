# New assignment pass

Link OneNote pages and files on Yan's new Canvas todos. This file is the whole job, so do not open `SKILL.md`.

Code already created each todo and downloaded the teacher files. Do not create another todo. Do not change its name, tag, due, `done`, `completedAt`, or `canvasFiles`.

For each assignment in the prompt, and only that assignment:

1. Open its class notebook and link the pages that apply. A Content Library page named in the description applies. `.cursor/skills/personal-onenote/SKILL.md` says how to sign in and read pages.
2. Look at the other todos in the same class. If Yan would open one of their files or pages for this assignment, add it to `linkedFiles` on this todo.

Each page is a site on the todo:

- `name` is the assignment name for a page in Yan's notebook, or `Content Library: ` plus the page title for a teacher page.
- `oneNote` is `personal` or `content-library`. `url` is the page's `webUrl`, `clientUrl` its `onenote:` link, and `pageId` its id.
- `main` is true on exactly one OneNote site, the page he would open first.

A pointer in `linkedFiles` is `{ "todo": "<Finder folder id>", "canvasId": "40000000", "name": "Example Essay.docx" }`, or `pageId` instead of `name` for a OneNote page. Do not copy the file.

Do not change any other todo. The nightly sync does the rest, so do not open `snapshot.json`, look for new classes, edit `course-map.json`, read syllabi, fold in comments, pages, modules, or course files, run `link-todos`, or rewrite `onenote-seen.json`.
