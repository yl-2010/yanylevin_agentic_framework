---
name: create-fun-site
description: >-
  Build a public page on yanylevin.com for a joke, a gag, something
  for fun, or any topic that is not serious. The default is a full 3D
  site, one WebGL world built for that topic. The page gets its own
  theme, type, and layout, with none of the yanylevin or JYPE chrome.
  Use for a fun site, a joke page, a bit, a celebration, a done-with
  page, or a secret page to open after an event. A professional,
  serious, or important topic uses yanylevin-webpage-create, which
  already picks the personal or JYPE theme from the chat.
---

# Fun site

A public static site that does not look like the rest of yanylevin.com. By default it is a full 3D world.


HTML on a todo, date, project, or class is `.claude/skills/object-html/SKILL.md`. This skill is a public site.

## Which skill

Pick before you write HTML.

Serious, professional, or important. A study guide, a plan, a report, class notes, a writeup they will use. That is `.claude/skills/yanylevin-webpage-create/SKILL.md`. It loads the personal theme or the JYPE theme from the chat that asked. Do not invent a look for those.

Less serious. Funny, for fun, a joke, a gag, a bit, a celebration, a page that exists to be played with. This skill.

They named the look. Follow that. "Make it a normal page" on a joke still uses the house skill. "Make it look like nothing else" on a study guide still uses this skill.

## Size

One site. The front page carries the idea. Real copy about this specific thing, its own layout, and at least one thing you can do on the page. A "coming soon" stub does not count. A long page split into same-looking chapters does not count either.

Add a couple of extra pages only when the idea needs them. A page for a joke, a reading, or something you can play with is enough. Do not pad the folder to match an older site. Extra pages are finished the same way, and they link back to the front.

Do not copy the last fun site's world, type, palette, or layout. Do not match its page count.

## 3D by default

Every fun site is a full-screen, real-time 3D world unless they ask for something flat or simple. Nobody has to say 3D. A flat page with one spinning model in the header does not count, and neither does a particle background behind normal sections.


**The idea.** Pick the world from the topic first, then the objects in it. The joke is an object you can see or hit. A number is that many things: 300 missed alarms are 300 clocks falling from the sky. Write down the scenes and what the camera does between them before you write code.

**The scenes.** Plan five or more moments in one continuous world. Scroll, drag, or steering moves the camera through it. A game or a single toy can stay in one scene if that scene keeps changing as you play. Every scene has something moving when nobody touches it, and the main ones react to a click or a tap.

**The graphics.** Use all of these unless the look rules one out:

- Physical materials with an environment map, ACES tone mapping, and a key, fill, and rim light. Real shadows when things stand on a ground
- Bloom plus a grade pass with light grain and vignette
- At least one custom shader that carries the look, such as a sky, water, lava, or a morphing point cloud
- Modeled objects with bevels and detail, built in code. No bare boxes and spheres standing in for a thing, and no stock model
- Depth in every shot. Something near, something far, and fog or haze between
- Eased camera moves with a little pointer sway, and tens of thousands of instances or points where the idea calls for a crowd

**The code.** Plain ES modules, no build step. Three.js and its addons are files in this repo, loaded through an import map. Load nothing from a CDN. Import a shared stage for a scroll story, and write your own loop for a game or anything you steer. Bump `?v=` when a module changes.


Words stay in HTML over the canvas, short and large, with enough shade behind them to read over a bright scene. If WebGL fails, that HTML is still a page that makes sense.

**Speed.** It has to run smoothly on a school laptop and a phone.

- Aim for 60 fps on a laptop and never under 30 on a phone
- Cap the pixel ratio at 1.5, and drop it again when frames run long.
- Draw repeated things with `InstancedMesh` or one `Points`. Keep a scene under about 150 draw calls. The composer resets the counter on each pass, so set `renderer.info.autoReset = false` and reset it once a frame to read the real number
- Hide a scene's objects when the camera is not near it, and stop rendering when the tab is hidden
- One shadow light, a 2048 map at most, 1024 on a phone. Bloom at half size if the frame is slow
- Allocate vectors, materials, and geometry once, outside the frame loop
- On a narrow screen, cut the counts and move the camera back so the subject fits

With `prefers-reduced-motion`, keep the world and drop the drift, the shake, and the long camera flights.

**Look at it.** Take a headless Chrome screenshot of every scene at 1440x900 and at 390x844, and open each one. Pass `--use-angle=metal` and leave out `--disable-gpu`, or WebGL will not draw. Check for console errors, type that is hard to read, a subject cut off by the edge, and a scene that looks empty. Fix the weakest scene, then shoot it again. Then measure frame time while the page scrolls. The first version that renders is a draft.

## Look

The look comes from the topic. A physics joke is a different world from a fake real-estate desk, and both are different from a book you just finished. Before you pick colors and type, open the newest detached site at the repo root and choose a world that does not resemble it. A 24-hex folder is one of those. So is any other folder whose pages do not load `/home/styles.css`.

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

Add a trailing-slash redirect in `vercel.json` for the root, and for a hub path if you add one:

```json
{ "source": "/<folder>", "destination": "/<folder>/", "permanent": true }
```

Link with trailing slashes. Skip a redirect per inner page.

No `sites[]` tile. No notes hub row. No class index link. A class tile is for a page they will use, and that page is the house-theme skill.

## The link

Build and deploy in this turn either way.

**They can have it now.** Reply with the live URL.

**Still ahead.** Leave the URL out of the reply, Teams, iMessage, email, and any tile. Say the site is ready. Say when the link will show up, as a clock time, or say they can ask for it. No path and no hex.

Schedule a future agent only when you can name one clock time from a record.

Confident:

- The assessment todo has `dueDate` and `dueTime`, and you have checked whether that time is the start or the end. In-class work often stores the period start. Open `.claude/skills/class-schedule/SKILL.md` and that person's `home/<email>/schedule.json`, including `dayOverrides`. The send is 5 minutes before the period ends.
- A calendar event with a real end, or a bell you resolved for a named class on a named date. Same 5-minute buffer.
- A timed exam whose end you calculated from a known duration. Send 5 minutes before that end.

A guess does not get a future agent. "When we finish the book", "after the unit", a date with no time, or two possible periods. Tell them the site is ready and they can ask for the link. Still no URL.

Read `.claude/skills/future-agents/SKILL.md`. In Personal Agent or JYPE chat, call `schedule_future_agent`. On Cursor Desktop, from the repo root:

```bash
node server/future-agents.js schedule --at "2026-10-13T09:35:00-07:00" --prompt "Send the site link in this chat. The URL is in your context. Send that URL and stop." --context "Live URL https://yanylevin.com/<folder>/. Already deployed. Who asked, and which chat." --workspace jype --email you@example.com --teams-chat "<id>"
```

The prompt is the visible bubble, so the URL stays in `context`. Pass `--teams-chat` or `--imessage-to` when the reply has to leave the app. The in-chat tool copies the chat on its own. If `pending` already has this send, cancel the old one. Tell them the clock time you picked. Leave the URL out of that reply.

The future agent's only job is to send the link. It does not rebuild the site.

If the event is already over, or they asked for the link, reply with the live URL. If a future agent is still pending for that send, cancel it so the link does not go out twice.

## Ship

Stay on `main`. Commit the new folder and the `vercel.json` redirect. Leave unrelated dirty files unstaged. `git push origin main`, then `npm run deploy:web`. Curl the live URL until it is 200 with your title. Curl any extra pages you added. Static files. Do not restart Express for the site.

If `npx vercel whoami` fails, or this machine is not the Mac Studio, say the deploy did not run. Do not pretend the URL is live.

After a held-link deploy, the curl is for you. The reply still omits the URL.

## Checklist

- [ ] Serious topic went to yanylevin-webpage-create instead
- [ ] Full 3D world by default, flat only because they asked
- [ ] Every scene opened as a screenshot, desktop and phone, and the weakest one redone
- [ ] Frame time measured while scrolling. Pixel ratio capped, repeats instanced, far scenes hidden
- [ ] Page still makes sense without WebGL
- [ ] House CSS, fonts, orbs, and glass left off
- [ ] One finished front page. A couple of extra pages only if they earn it
- [ ] Look differs from the last detached site
- [ ] Each page has real content and an interaction, and works on a phone
- [ ] `noindex`, data-URI favicon, reduced motion
- [ ] `vercel.json` redirect, no `sites[]` tile
- [ ] Readable folder when they can have the link now. 24-hex folder when the link is held
- [ ] Pushed and deployed, live 200
- [ ] URL withheld while the event is still ahead
- [ ] Future agent only if the end time came from a todo, calendar, or bell
