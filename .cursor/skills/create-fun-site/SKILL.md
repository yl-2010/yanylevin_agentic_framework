---
name: create-fun-site
description: >-
  Build a public page on yanylevin.com for a joke, a gag, something
  for fun, or any topic that is not serious. The default depends on the
  caller. @agent and @agent+ get a 2D page with real graphics, built
  and sent fast. @agent! and @agent$ get a full 3D site, one WebGL
  world built for that topic. With no mention, Haiku and Sonnet build
  2D, Opus and Fable build 3D. An ask for either one wins. The page
  gets its own theme, type, and layout, with none of the yanylevin or
  JYPE chrome. Use for a fun site, a joke page, a bit, a celebration, a
  done-with page, or a secret page to open after an event. A professional, serious, or
  important topic uses yanylevin-webpage-create, which already picks
  the personal or JYPE theme from the chat.
---

# Fun site

A public static site that does not look like the rest of yanylevin.com. Who called decides whether it is 2D or 3D by default.


HTML on a todo, date, project, or class is `.cursor/skills/object-html/SKILL.md`. This skill is a public site.

## Which skill

Pick before you write HTML.

Serious, professional, or important. A study guide, a plan, a report, class notes, a writeup they will use. That is `.cursor/skills/yanylevin-webpage-create/SKILL.md`. It loads the personal theme or the JYPE theme from the chat that asked. Do not invent a look for those.

Less serious. Funny, for fun, a joke, a gag, a bit, a celebration, a page that exists to be played with. This skill.

They named the look. Follow that. "Make it a normal page" on a joke still uses the house skill. "Make it look like nothing else" on a study guide still uses this skill.

## 2D or 3D

Go by the mention in the message that asked for the page. It is in the user message, like `From Alex on Teams: @agent+ make a site`.

| Called with | Default |
|---|---|
| `@agent` or `@agent+` | 2D, below |
| `@agent!` or `@agent$` | 3D, in `3d.md` next to this file |
| No mention: web, iOS, JYPE site, voice, a future agent, Cursor Desktop | The model you are running on. Haiku or Sonnet is 2D. Opus or Fable is 3D |

`@agentg` counts as `@agent+`. What they asked for wins over the table. "Make it 3D" on `@agent` is a 3D page, and "keep it simple" or "just 2D" on `@agent!` is a 2D page. Do not ask which one they want, and do not explain the choice in the reply.

A 3D page: read `3d.md` now, all of it, and skip the next section. A 2D page: this file is everything, so leave `3d.md` closed.

## Size

One site. The front page carries the idea. Real copy about this specific thing, its own layout, and at least one thing you can do on the page. A "coming soon" stub does not count. A long page split into same-looking chapters does not count either.

Add a couple of extra pages only when the idea needs them. A page for a joke, a reading, or something you can play with is enough. Do not pad the folder to match an older site. Extra pages are finished the same way, and they link back to the front.

Do not copy the last fun site's world, type, palette, or layout. Do not match its page count.

## The 2D build

They are waiting in the chat, so the time from the ask to the link matters as much as the page. Put the effort into one good idea and the drawing of it. More scenes, more pages, and more rounds of polish are what make it slow.

1. **Pick the idea.** One joke, one main picture, one thing to do on the page. The thread usually has the facts, and the person's card has the rest. Search old messages only when the joke needs a real quote. Then start writing. No plan document.

2. **Draw it.** The page is a picture first, with words in it. Use SVG, canvas 2D, CSS, or a mix, whichever suits the topic. It fills a good part of the first screen, moves when nobody touches it, and answers a click or a tap. The Look section below still applies. Things that make flat graphics look rich: layers that move at different speeds, light and shadow painted with gradients, grain or paper texture, shapes drawn for this topic, big type that is part of the picture, and simple physics on a canvas. An emoji grid, a stack of cards, or centered text over a gradient is a template, not a drawing.

3. **Write it once.** One `index.html` with its CSS and JS inside, written in one go. No library, no build step, no 3D. A Google Fonts link is fine with a fallback font behind it. Lay out the phone while you write, not after: type sized with `clamp()`, a canvas that resizes, tap targets at least 44px, nothing wider than the screen. Put `noindex, nofollow`, the data-URI icon, and the `prefers-reduced-motion` rule in this first version too.

4. **Check it once.** From the repo root, with the main thing to press on the page:

```bash
node .cursor/skills/create-fun-site/check-page.mjs <folder> --click "<selector>"
```

It opens the page at a computer size and a phone size, presses that element, and prints script errors, files that did not load, sideways scroll, and a missing `noindex`. Fix every `PROBLEM` line. Open the screenshots it lists and fix what looks broken: words you cannot read, something cut off, an empty area, a press that did nothing. Run it again after a fix. When it is clean and looks right, ship it. You do not need your own screenshot script, a simulator, a landscape pass, or a slowed CPU.

5. **Ship it** the way the Ship section says, then send the link.

A bigger ask gets more time. A real game or a site with several pages can take what it needs. A person who names a lot of detail gets that detail.

## Look

The look comes from the topic. A physics joke is a different world from a fake real-estate desk, and both are different from a book you just finished. Before you pick colors and type, look at the newest detached sites and choose a world that does not resemble them. For a 2D page, this is enough of a look:

```bash
for d in $(git log --diff-filter=A --name-only --format= -400 -- '*/index.html' | grep -E '^[^/]+/index.html$' | cut -d/ -f1 | head -8); do grep -qs /home/styles.css $d/index.html || { echo "== $d"; cat $d/index.html $d/*.css 2>/dev/null | grep -oiE '<title>[^<]*|font-family: *[^;}]*|#[0-9a-f]{6}\b' | sort | uniq -c | sort -rn | awk '{$1=""; print}' | head -9 | paste -sd' ' -; }; done
```

For a 3D page, open the newest one and read it. A 24-hex folder is a detached site. So is any other folder whose pages do not load `/home/styles.css`.

Leave these off every page:

- `/home/styles.css`, `/jype/styles.css`, `liquid-glass.js`, `theme-orb.js`, `yl-home-link.js`
- Karla, the YL squircle, the theme orb, the logged-in bottom dock, the chat circle, lake teal, the JYPE red wash, `.sheet` glass cards
- Dashboard, electives, privacy, and estore chrome
- `/favicon.svg`. Use a data-URI icon in the page's own colors
- Breadcrumbs back to Home, Notes, or a class
- Inter on white, or a purple gradient, as the default look
- The `--yl-*` brand tokens and `brand/palette.mjs`. Colors are literal hex in the page's own CSS and never change when the brand palette does

The front page is `index.html` with its own CSS. An extra page gets its own `index.html` too. A shared reset is fine. A shared theme file that makes every page the same card stack is a miss. If you add a page, change the structure. Motifs come from the topic.

Pile on motion, color, and toys. Confetti, canvas, click effects, whatever fits this theme. Put sound behind a button so a phone in class stays quiet. Honor `prefers-reduced-motion`. The page has to work on a phone. Hover cannot be the only way to use it.

Sung audio: when a friend in the chat that asked wants a real track (ACE-Step), run local ACE-Step with `gen.py` and host the mp3. Do not ship browser TTS when they asked for ACE-Step. Standing rule is in `SOUL.md`. Yan, 2026-12-02.

Copy is specific. Names, the joke, what actually happened. Apply unslop. `noindex, nofollow` on every page.

## URL

They want the page now, and it is not a secret. Use a short readable folder at the repo root, `some-slug/index.html`. Pick a slug that is not already a folder. Not under `/jype/`, a class folder, or `home/`. Reply with the live URL.

They want it hidden until something happens. A celebration still ahead, "non-guessable", "don't send the link yet". The folder name is:

```bash
openssl rand -hex 12
```

That is 24 hex characters. `<hex>/index.html` and `<hex>/<page>/index.html`. A readable slug will get opened early. So will a path under `/jype/`, a class folder, or `home/`.

A page that is one `index.html` with everything inside works with or without the last slash, so it needs nothing in `vercel.json`. A page that loads its own files by relative path, or has inner pages, needs a trailing-slash redirect for the root, and for a hub path if you add one:

```json
{ "source": "/<folder>", "destination": "/<folder>/", "permanent": true }
```

Link with trailing slashes. Skip a redirect per inner page.

No `sites[]` tile. No notes hub row. No class index link. A class tile is for a page they will use, and that page is the house-theme skill.

## The link

Build and deploy in this turn either way.

**They can have it now.** Reply with the live URL.

**Still ahead.** The page is for something that has not happened yet, or they said not to send the link. Leave the URL and the hex out of the reply, every message, and any tile. Read `held-link.md` next to this file before you reply. It says when to schedule the send and when to just say the site is ready.

## Ship

Stay on `main`. Commit the new folder, and the `vercel.json` redirect if the page needs one. Leave unrelated dirty files unstaged. It is one command:

```bash
git add <folder> && git commit -m "<what the page is>" -- <folder> && git push origin main && npm run deploy:web && curl -sS -w '\n%{http_code}\n' https://yanylevin.com/<folder>/ | grep -E '<title>|^[0-9]{3}$'
```

Name `vercel.json` in both places when you changed it. The link goes out only after that prints your title and 200. If the title is old or missing, curl again. Curl any extra pages you added too. `deploy:web` stops when a private file would go public. Fix the file it names, and never run `vercel deploy` to get around it. Everything in the folder is public, so no phone number, address, grade, or private message goes in the page or its code. Static files. Do not restart Express for the site.

If `npx vercel whoami` fails, or this machine is not the Mac Studio, say the deploy did not run. Do not pretend the URL is live.

After a held-link deploy, the curl is for you. The reply still omits the URL.

## Checklist

- [ ] Serious topic went to yanylevin-webpage-create instead
- [ ] 2D or 3D from the mention or the model, unless they asked for one
- [ ] 2D: a real drawing made for this topic, `check-page.mjs` clean, and its screenshots opened
- [ ] 3D: the checklist at the end of `3d.md`
- [ ] House CSS, fonts, orbs, and glass left off
- [ ] One finished front page. A couple of extra pages only if they earn it
- [ ] Look differs from the last detached sites
- [ ] Each page has real content and an interaction, and works on a phone
- [ ] `noindex`, data-URI favicon, reduced motion
- [ ] No `sites[]` tile. `vercel.json` redirect only when the page loads its own files or has inner pages
- [ ] Readable folder when they can have the link now. 24-hex folder when the link is held
- [ ] Pushed and deployed, live 200 with the title
- [ ] URL withheld while the event is still ahead, per `held-link.md`
