---
name: create-fun-site
description: Build a public page for a joke, a game, a celebration, or anything else not serious. A serious page is yanylevin-webpage-create.
---

# Fun site

A public page that looks like its topic and nothing like the rest of yanylevin.com.

- A serious page, such as a study guide, a plan, or a report, is the yanylevin-webpage-create skill.
- HTML on a todo, date, project, or class is the object-html skill.
- If they named the look, follow that. "Make it a normal page" on a joke uses the serious skill. "Make it look like nothing else" on a study guide uses this one.

## 2D or 3D

Go by the mention in the message that asked, like `From Alex on Teams: @agent+ make a site`.

| Called with | Default |
|---|---|
| `@agent`, `@agent+`, or `@agentg` | 2D |
| `@agent!` or `@agent$` | 3D |
| No mention: web, iOS, JYPE site, voice, a future agent, Cursor Desktop | Your model. Haiku or Sonnet is 2D. Opus or Fable is 3D |

What they asked for wins: "make it 3D", "just 2D", "keep it simple". Do not ask which one they want, and do not explain the choice.

For 3D, read all of `3d.md` next to this file and skip the next section. For 2D, leave `3d.md` closed.

## Build a 2D page

They are waiting in the chat, so the time to the link matters as much as the page. Put the effort into one good idea and the drawing of it.

1. **Pick the idea.** One joke, one main picture, one thing to do. The thread and the person's card usually have the facts. Search old messages only when the joke needs a real quote. No plan document.
2. **Draw it.** The page is a picture first, with words in it. Use SVG, canvas 2D, or CSS. It fills a good part of the first screen, moves when nobody touches it, and answers a tap. Rich flat graphics come from layers at different speeds, painted light and shadow, grain, shapes drawn for this topic, big type that is part of the picture, and simple physics. An emoji grid, a stack of cards, or centered text over a gradient is a template, not a drawing.
3. **Write it once.** One `index.html` with its CSS and JS inside. No library and no build step. A Google Fonts link is fine with a fallback font. Lay out the phone as you write: `clamp()` type, a canvas that resizes, 44px tap targets, nothing wider than the screen. Include `noindex, nofollow`, a data-URI icon, and `prefers-reduced-motion` from the start.
4. **Check it once,** from the repo root, with the main thing to press:

   ```bash
   node .claude/skills/create-fun-site/check-page.mjs <folder> --click "<selector>"
   ```

   Fix every `PROBLEM` line. Open the screenshots it lists and fix what looks broken: words you cannot read, something cut off, an empty area, a press that did nothing. Run it again after a fix. Nothing else needs testing.
5. **Ship it** (below) and send the link.

A bigger ask, such as a real game, several pages, or a lot of named detail, gets the time it needs.

## Look

The look comes from the topic. See the newest detached sites first, and pick a world that does not resemble them. Do not copy the last fun site's type, palette, layout, or page count.

```bash
for d in $(git log --diff-filter=A --name-only --format= -400 -- '*/index.html' | grep -E '^[^/]+/index.html$' | cut -d/ -f1 | head -8); do grep -qs /home/styles.css $d/index.html || { echo "== $d"; cat $d/index.html $d/*.css 2>/dev/null | grep -oiE '<title>[^<]*|font-family: *[^;}]*|#[0-9a-f]{6}\b' | sort | uniq -c | sort -rn | awk '{$1=""; print}' | head -9 | paste -sd' ' -; }; done
```

For a 3D page, open the newest one and read it.

Every page has real copy about this specific thing (names, the joke, what happened), its own layout, and something to do. A "coming soon" stub does not count, and neither does a long page of same-looking chapters. One finished front page is enough. Add a couple of extra pages only when the idea needs them. Finish them the same way, change the structure, and link back to the front.

- Pile on motion, color, and toys that fit the theme. Put sound behind a button.
- It has to work on a phone. Hover cannot be the only way to use it.
- Apply unslop to the copy.
- When a friend in the chat that asked wants a real sung track, make it with local ACE-Step and `gen.py`, and host the mp3. Browser TTS is not a substitute. `SOUL.md` has the standing rule.

Leave these off every page:

- `/home/styles.css`, `/jype/styles.css`, `liquid-glass.js`, `theme-orb.js`, `yl-home-link.js`, `/favicon.svg`
- Karla, the YL squircle, the theme orb, the bottom dock, the chat circle, lake teal, the JYPE red wash, `.sheet` glass cards, and dashboard, electives, privacy, or estore chrome
- Breadcrumbs to Home, Notes, or a class
- Inter on white, or a purple gradient, as the default look
- `--yl-*` tokens and `brand/palette.mjs`. Use literal hex in the page's own CSS
- One shared theme file that makes every page the same

## URL

- **The link can go out now:** a short readable folder at the repo root, `some-slug/index.html`.
- **Hidden until something happens,** or "don't send the link yet": name the folder with `openssl rand -hex 12`. People guess readable slugs.

Never use an existing folder, `/jype/`, a class folder, or `home/`. Do not add a `sites[]` tile, a notes hub row, or a class index link.

A page that loads its own files by relative path, or has inner pages, needs one redirect in `vercel.json` for its root. A single self-contained `index.html` needs none.

```json
{ "source": "/<folder>", "destination": "/<folder>/", "permanent": true }
```

Link with trailing slashes.

## Ship

Build and deploy in this turn, even when the link is held. Commit only the new folder, plus `vercel.json` in both places if you changed it:

```bash
git add <folder> && git commit -m "<what the page is>" -- <folder> && git push origin main && npm run deploy:web && curl -sS -w '\n%{http_code}\n' https://yanylevin.com/<folder>/ | grep -E '<title>|^[0-9]{3}$'
```

- Send the link only after that prints your title and 200. If not, curl again. Curl any extra pages too.
- Everything in the folder is public, its code too. No phone number, address, grade, or private message.
- `deploy:web` stops when a private file would go public. Fix the file it names. Never run `vercel deploy` to get around it.
- If `npx vercel whoami` fails, or this is not the Mac Studio, say the deploy did not run.
- Do not restart Express.

**Held link.** When the event is still ahead, or they said not to send it, keep the URL and the hex out of the reply, every message, and any tile. Read `held-link.md` next to this file before you reply.
