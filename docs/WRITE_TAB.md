# Write tab

Write is the notebook on Yan's iPad. He and an agent draw on the same infinite page. The iPad shows Write where Voice used to be. iPhone keeps Voice. A guest iPad keeps Voice, because that screen is how a guest signs in.

The Mac Express API is the only writer of notebook files. The iPad sends ops. Agent tools call the same routes on loopback. One queue per page applies them in order.

## Where the files live

Notebooks live under `NOTEBOOKS_DIR`. The default is `Projects/.backend/Notebooks` on OneDrive. Set `NOTEBOOKS_DIR` to a temp folder for a cloud worker or a test. The full backup and the OneDrive pin already cover the default folder.

```
Notebooks/
  Physics/                          notebook folder, display name
    notebook.json                   id, title, color, hidden, sectionOrder, created
    Mechanics/
      section.json                  id, title, color, pageOrder
      Torque problems-01JNK7Q8/     "<title>-<first 8 of the page id>"
        page.json
        tiles/0_0.json
        tiles/-1_2.json
        assets/<id>.pdf
        assets/<id>.png
        derived/pdf/<id>_p0.png
        derived/pdf/<id>_p0.text.json
        previews/thumb.png
        previews/tiles/0_0.png
        journal/2026-11-30.jsonl
        conflicts/
```

Folder names are for Finder. Code uses ids. The API keeps an id-to-path index, builds it on boot, and refreshes it from `fs.watch`. Renaming a notebook, section, or page renames the folder and leaves the id alone. Deletes move the folder to `Notebooks/.trash/`.

OneDrive conflict copies such as `0_0-Mac-Studio.json` are merged by object id and then deleted. The index skips those names.

### Hidden notebooks

`hidden: true` in `notebook.json` keeps a notebook out of the iPad's picker. Yan asks the agent to hide or unhide it, and the app has no button for it. Nothing else changes: its pages save and sync, and a link to one of them still opens. If the open page's notebook gets hidden, the app opens the first page of the first notebook that still shows. With every notebook hidden, no page is open, and the agent panel still works.

An app build from before December 23, 2026 does not know the flag, so `GET /notebooks` leaves hidden notebooks out unless the caller sends `?hidden=1`. In that build a link to a page in a hidden notebook opens the page inside whichever notebook is selected.

## Page format

The unit is points, 1/72 inch, x to the right, y down. Negative numbers are normal. Letter paper is 612 by 792. `page.json` stores `home` as `[x, y, zoom]` for the first view. Pan and zoom are not stored on objects.

A tile is 2048 by 2048 pt, named `tiles/<tx>_<ty>.json`, where `tx` is `floor(x / 2048)`. An object lives on the tile that holds its bbox center. Tiles it also overlaps get a stub `{ id, anchor, bbox }`. Empty tiles have no file.

A tile file is `{ "tile": [tx, ty], "rev": 412, "objects": [...], "stubs": [...] }`. `rev` is the page revision at that tile's last change.

`page.json` holds `schema`, `id`, `title`, `created`, `updated`, `unit` `"pt"`, `tile` 2048, `rev`, `bounds`, `home`, `background`, `tiles`, `assets`, and `agentic`. `background` is a `#RRGGBB` string. The default is `#FFFFFF`.

Every object has a ULID `id`, plus `type`, `rev`, `by`, `updated`, `z`, and `bbox` `[minX, minY, maxX, maxY]`. `by` is `ipad` or `agent:<sessionId>`. A delete is a tombstone, `"deleted": true`, kept until compaction drops tombstones older than 30 days.

Object types:

- `stroke`. `pts` is `[x, y, force]`, force 0 to 1, x and y rounded to 0.01 pt. `ink` is a PencilKit name: `pen`, `pencil`, `marker`, `monoline`, `fountainPen`, `watercolor`, or `crayon`. `dt`, `az`, `alt`, `sz`, `op`, and `ss` are present only when the Pencil sent them.
- `text`. `x`, `y`, `w`, `h`, `text`, `font`, `size`, `color`, `align`. The page draws the string in SF Pro. It does not render LaTeX. A link is `[label](https://example.com)` inside `text`. See Links.
- `shape`. `kind` is `rect`, `ellipse`, `line`, `arrow`, or `polyline`. A rect or ellipse uses `x, y, w, h`. A line, arrow, or polyline uses `points`.
- `image`. `asset`, `x`, `y`, `w`, `h`. The file is in `assets/`.
- `pdf`. `asset`, zero-based `page`, `x`, `y`, `w`, `h`, `locked`. Pages print down the page with a 24 pt gap and start locked, so the Pencil draws over them. An agent can move a locked object only with `unlock: true`.

### Links

`[label](address)` in a text object shows only the label, in the personal accent with an underline, and a tap opens the address. A bare `https://` or `www.` address is a link too. Only `http`, `https`, and `mailto` open. Anything else stays the characters that were typed. A label has no square brackets and no line break, and an address has no spaces.

The link is part of the `text` string, so saving, sync, moves, and undo need nothing extra. An app build from before December 23, 2026 shows `[label](address)` and opens the address. The rules are in `write/text-links.mjs`, which the web viewer and the server share, and in `WriteTextLinks` in `WriteCanvasLogic.swift`. Change both together. Text boxes are measured by the label.

Web links in a placed PDF open too. The iPad reads them from the PDF. The server saves them as `links` in `<id>_p0.text.json`, and `pdf-text` returns them. For a PDF placed before that, `pdf-text` reads the file.

On the iPad a quick, still tap opens a link. The Pencil has to land on the words and hold a pen, so the eraser and the lasso keep working there. A touch that moves writes or scrolls as usual, because PencilKit's drawing and taps wait for `WriteLinkTap` to fail.

`agentic` on `page.json` lists batches from the agentic pen. `agentic` on a stroke is that batch id.

An op is `{ op: "put", object, expectRev? }` or `{ op: "del", id, expectRev? }`. A page-level change is `{ op: "page", set: { background } }`. Clients send `POST .../ops` with `baseRev`, `clientId`, `call`, `dryRun`, and `ops`. The server sets `by` from the caller. A `by` field on the body is ignored.

`expectRev` means the object must still be at that revision. A miss rejects the whole call with 409 `{ error: "stale", rejected }`. `rejected[].current` is the object on disk. Nothing is written. Without `expectRev`, an edit uses last writer wins. The losing version goes to `conflicts/<id>-<rev>.json`. A `del` wins over an edit. An identical `put` is a no-op, so a retry is safe. `dryRun: true` returns the diff and writes nothing.

## Routes

All under `/api/home/write`. A missing token is 401. Any account other than Yan is 403. Yan's JWT is `by: "ipad"`.

Agent tools use `Authorization: Bearer <loopback token>` and `X-Write-By: agent:<sessionId>` on `127.0.0.1`. The token is `WRITE_LOOPBACK_TOKEN`, or `~/.yanylevin/write-loopback-token` created on first boot. The tools call `http://127.0.0.1:3004` unless `WRITE_API_URL` is set.

| Route | What it does |
| --- | --- |
| `GET /notebooks` | Tree, plus `version`. Each page stub includes `thumb`. Notebooks and sections carry `color`, `#RRGGBB` or null. Hidden notebooks are left out. `?hidden=1` includes them, and each notebook carries `hidden`. |
| `GET /tree-version` | `{ version }`. Changes on every notebook, section, or page create, edit, move, or delete, and on every API restart. The iPad polls this every 1.5 s and reloads the tree when it differs. |
| `POST /notebooks` | `{ title, color }`. `color` is `#RRGGBB`, or null or empty for none. Anything else is 400. |
| `PATCH /notebooks/:id` | `{ title, color, hidden, sectionOrder }`. `color: null` clears it. `hidden` is true or false. |
| `DELETE /notebooks/:id` | Move to `.trash/` |
| `POST /sections` | `{ notebookId, title, color }` |
| `PATCH /sections/:id` | `{ title, color, pageOrder, notebookId }` |
| `DELETE /sections/:id` | Move to `.trash/` |
| `POST /pages` | `{ sectionId, title, background, home }`. `background` is `#RRGGBB`. |
| `PATCH /pages/:id` | `{ title, home, background, sectionId, call, clientId }`. A background change is journaled and can be undone. |
| `DELETE /pages/:id` | Move to `.trash/` |
| `GET /pages/:id` | `{ page, tiles }` with tiles keyed by `tx_ty`. No `ok` wrapper. `?manifest=1` returns `{ page }` only. |
| `GET /pages/:id/rasters/:assetId/:page` | PNG of a placed PDF page, the file already in `derived/pdf/`. 404 when it is not there. |
| `GET /pages/:id/tiles?keys=0_0,0_1` | `{ tiles }` |
| `GET /pages/:id/ops?since=` | `{ rev, ops }` or `{ rev, reload: true, tiles, background }` |
| `POST /pages/:id/ops` | Apply ops, or preview them with `dryRun` |
| `POST /pages/:id/select` | Ids at a point, in a rect or polygon, or matching filters |
| `POST /pages/:id/undo` | `{ call }` or `{ by, last: true }`, plus `dryRun` and `confirm` |
| `GET /pages/:id/history?by=&since=&limit=` | Calls from the last 7 days. Rows use `at`. |
| `GET /pages/:id/render?x&y&w&h&scale` | PNG of a region |
| `GET /pages/:id/thumb` | Page-list thumbnail |
| `GET /pages/:id/assets/:assetId` | Asset bytes. The iPad needs the PDF for vector drawing. |
| `POST /pages/:id/assets` | Raw upload, `x-file-name` set. Over 64 MB is 400 `file exceeds 64MB`. An image upload stores the asset and does not place an object. |
| `POST /pages/:id/print` | Place PDF pages from `assetId` or `source` |
| `POST /pages/:id/images` | Place one image from `source` |
| `POST /pages/:id/pdf-text` | `{ id }` of a placed PDF, or `{ assetId, page }`. Runs use `str`. `links` are `{ url, x, y, w, h }`. |
| `POST /agent/start` | `{ pageId, batchId, viewport: [x, y, w, h], note }`. Returns `{ ok: true, sessionId }`. |
| `POST /links` | Attach or detach a Write page on a home object. Body is `{ pageId, kind, id, classId?, projectId?, detach? }`. `kind` is `todo`, `date`, `project`, or `class`. The site stored on that object's `sites` is `{ name, url, write: "page", pageId, notebookId, sectionId }`. `url` is `https://yanylevin.com/write/?page=<pageId>`. The chip name is refreshed from `page.json` when the home tree is read. |

`POST /agent/start` renders two PNGs. One is the agentic batch bbox plus 200 pt of padding at scale 2. The other is the viewport at scale 1. The first message carries both, named `batch.png` and `viewport.png`, plus the page, section, and notebook names, the stroke ids, the batch bbox, the viewport, and any typed note. The session starts with `workspace: "write"`, `origin: "write"`, and `model: "write"`. That model is Opus 5.6 high, and it stays on that model when the turn has images. The worker logs one line with the model id, the context size, and the file count.

By default the agent teaches back and forth, and it gives the direct answer when Yan writes or types that he wants it. The system prompt, this message, and the write-notebooks skill, Teaching, all say so. Change them together.

A circled math expression with an equals sign and no request is only calculated, never checked. The message says so, and the rule is in the write-notebooks skill, A circled calculation. Change both together.

`files=2` is those two PNGs. The log file on the Studio is `~/Library/Logs/personal-agent/personal-agent-worker.log`.

## Agent tools

The tools exist only on a write-origin session. `pageId` defaults to the open page. Each call is one undo group, tagged `by: agent:<sessionId>`. The prompt and the example bodies live in `.cursor/skills/write-notebooks/SKILL.md`.

| Tool | What it does |
| --- | --- |
| `write_list_notebooks` | Tree of notebooks, sections, and pages |
| `write_page_info` | Bounds, rev, background, tiles, counts, batches, assets |
| `write_view` | PNG of a rect plus a short object list |
| `write_read_objects` | Full JSON for ids or a rect, stroke points included |
| `write_find_space` | A free rect of a given size near a point |
| `write_select` | Ids at a point, in a rect or polygon, or matching filters, plus an outlined PNG |
| `write_add_text` | A typed text box. This is the default way to put words on the page. |
| `write_add_strokes` | Raw strokes. Drawings only, not words. |
| `write_add_shape` | rect, ellipse, line, arrow, or polyline |
| `write_highlight` | Marker strokes over a rect or over the bboxes of ids |
| `write_place_pdf` | Print PDF pages at x, y. Pages land locked. |
| `write_place_image` | Put an image at x, y. The file is stored in the page `assets/` folder. |
| `write_update` | Move, resize, recolor, restyle, or edit text for ids. Takes `dryRun` and `expectRev`. |
| `write_delete` | Delete ids. Takes `dryRun` and `expectRev`. |
| `write_undo` | Undo or redo one call from the last 7 days |
| `write_history` | Those calls, with author, time, counts, and whether the call is already undone |
| `write_read_pdf_text` | Text runs and web links for a placed PDF, in page coordinates |
| `write_set_background` | Set the page to a `#RRGGBB` color. Journaled and undoable. |
| `write_link_page` | Attach this page as a file link on a home todo, date, project, or class. `detach` true removes it. The chip title comes from `page.json`. |
| `write_create_notebook` | New notebook from `title`, optional `color` (`#RRGGBB`) |
| `write_rename_notebook` | Rename a notebook by `notebookId` |
| `write_set_notebook_color` | Set a notebook color to `#RRGGBB`, empty string clears it |
| `write_hide_notebook` | Hide a notebook from the picker, or show it again with `hidden` false |
| `write_delete_notebook` | Move a notebook to the trash |
| `write_create_section` | New section in `notebookId`, optional `color` |
| `write_rename_section` | Rename a section by `sectionId` |
| `write_set_section_color` | Set a section color to `#RRGGBB`, empty string clears it |
| `write_delete_section` | Move a section to the trash |

`write_update` and `write_delete` take ids, never a rect. `write_select` is how a region becomes ids. A point hits the stroke outline, not the bbox. The default radius is 6 pt. Before changing something this call did not create, the agent selects, runs the same edit with `dryRun: true`, then applies it with `expectRev` copied from that selection.

Image tools return `{ type: "image", data, mimeType: "image/png" }` and also write `view-N.png` under the session upload dir. If the model cannot see the inline image, it Reads that path.

## A large change

An update, delete, or undo from an agent that would touch more than 50 objects, or more than 20 of Yan's (`by` `ipad`), comes back 409:

```json
{ "ok": false, "error": "large", "confirm": "large", "diff": [], "pngBefore": "", "pngAfter": "" }
```

The diff and the two PNGs are filled in. Nothing is written, and no SSE event is sent. Adds do not count. The agent reviews the diff and both pictures. If they are the change it meant, it sends the identical call with `confirm` set to `"large"`. If they are not, it stops. This confirm is the agent checking its own work. Nothing in the flow asks Yan.

Yan's own iPad calls are not run through this brake.

## Undo and the 7-day journal

Every change belongs to a call. An agent tool call is one call. On the iPad, one gesture is one call, and its id looks like `ipad:<ulid>`.

Today's ops append to `journal/<YYYY-MM-DD>.jsonl`, UTC date. A line holds the op, `by`, `call`, `rev`, and `before`. `before` is the full prior object, or null when the call added it. Appending never rewrites an older file.

`POST .../undo` with `{ call }` or `{ by, last: true }` reads that call's lines and applies the inverse as a new call, `undo:<call>`. It puts each `before` back and deletes anything the call added. If an object changed again after that call, that step is skipped and reported, not forced. Redo is an undo of the `undo:<call>` call. The same route is the iPad undo button, the panel's "Undo agent edit", and `write_undo`.

The journal keeps 7 days. Pruning deletes whole day files older than that and does not rewrite a file it keeps. A call from day 8 is gone. Undo of it returns 410 `call_not_found`. `GET .../ops?since=N` returns the ops after `N`. If `N` is older than the journal still on disk, the response is `{ rev, reload: true, tiles, background }`. `tiles` maps each tile key to that tile's rev, so the client refetches only the stale ones. `background` is the current `#RRGGBB`. A reload has no journal lines, so without that field the client would keep the old page color. A background change that is still inside the 7 days arrives as a normal op, nested `{ op: { op: "page", set: { background } } }`.

`GET .../history` lists calls from those 7 days, newest first.

## Live updates

A committed write emits event name `write` on `GET /api/home/events`. The data line is `{ type: "write", pageId, rev, by, at }`. `at` is added by `notifyHomeClients`. It is not a `change` event, so the home dashboard does not refetch on every stroke. The open page pulls `ops?since=` and applies the result.

The iPad draws with PencilKit. The JSON files are the source of truth. The iPad converts to and from `PKDrawing` when it loads and saves. Undo on the iPad uses this journal, not PencilKit's undo stack.

## Keeping his ink on the page

PencilKit adds a stroke to `canvas.drawing` about 30 ms after pen-up, and sometimes more than 400 ms after. In fast writing the next stroke is already down by then. Assigning `canvas.drawing` in that time throws away the strokes that are not in it yet, and can leave others in it but unpainted. PencilKit also drops the stroke under the pen when code moves the scroll position. `WriteCanvasHostView` follows these rules:

- Saving only reads the drawing. Every stroke is saved as soon as PencilKit adds it, as its own call, also when two land together.
- Everything that replaces the drawing waits for `isSettled`: no pen down, every lifted stroke added, and 0.25 s since the last ink. That covers agent edits, other devices, undo, page growth to the left or top, splitting partly erased strokes, and the agentic pen's fade. New code that assigns the drawing has to wait too.
- Each save comes back as a `write` event. A stroke the canvas already shows as it is never causes a new drawing.
- Pen-down stops Recenter and the jump to an agent's edit. Both use `glide`, because UIKit's own scroll animation swallows a pen-down.
- With no page open, the pen does not ink.

A save that fails is sent again after 2 s, then up to every 30 s, and closing the page sends what is left. The queue is on disk until the server answers. Only a real refusal drops a call. 401, 403, 408, 425, and 429 keep it.

An imported stroke may have no `seed`. The iPad makes one from its id, so PencilKit does not take two such strokes for copies of each other.

## Web viewer

`https://yanylevin.com/write/?page=<pageId>` is a read-only view of one page. Sign-in is the same Google session as /home, and only Yan can open it.

The browser asks for the manifest, then the tiles that intersect the window, and draws them on canvas elements the size of a 2048 pt tile. Strokes use the same pressure outline as the PNG renderer. Images come from the asset route. A placed PDF uses the raster route when that PNG exists, and otherwise the browser draws the PDF file. Pan and zoom stay in the browser.

An SSE `write` event for that page pulls `ops?since`. The page also polls every few seconds. A server that does not know `manifest=1` still returns the tiles, and the viewer uses those.

## Tests

From `server/`:

```bash
node --test notebooks/write-e2e.test.js
node --test
```

The end-to-end test uses a temp `NOTEBOOKS_DIR` via a `NotebookStore` root. It creates a notebook, section, and page, adds text and strokes, selects and updates with `expectRev`, checks a stale `expectRev`, hits the large-change 409 and then `confirm: "large"`, undoes by call id, reads `ops?since` including a reload that carries `background`, sets the background, places a PDF, reads the PDF text, prunes the journal, and checks that a request with no token gets 401.

The app's tests are in `ios/`. `WriteModelTests` covers the save queue and sync. `WriteRapidInkTests` posts Pencil touches at handwriting speed into the real canvas while saves echo, arrive late, or fail, and while agents edit the page. It counts strokes drawn, visible, and saved. Run it on an iPad simulator after a change to the canvas or to saving:

```bash
xcodebuild test -project ios/YanLevin/YanLevin.xcodeproj -scheme YanLevin \
  -destination 'platform=iOS Simulator,name=<an iPad>' -only-testing:YanLevinTests/WriteRapidInkTests
```

## Free-team install

A free provisioning profile dies 7 days after install. The app will not launch until Xcode installs it again. The server keeps the notebooks, the journal, and undo. Reinstalling over the old build keeps the app container, so a pending op queue survives too. Deleting the app loses only ops that never reached the server.

G8 writes the install date on the next line after the first install from Xcode, and a reminder for 7 days later.

