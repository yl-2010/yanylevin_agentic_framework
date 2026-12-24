---
name: yanylevin-webpage-create
description: Build a public page for a study guide, a plan, a report, or another serious topic. A joke or fun page is create-fun-site.
---

# Create a yanylevin.com page

A public page for a serious, professional, or important topic, in the house look: tinted glass, Karla, the YL corner, the theme circle, and cards that wiggle.

- A joke or a page for fun is the create-fun-site skill. HTML on a todo, date, project, or class is the object-html skill.
- If they named the look, follow that. "Make it look like nothing else" on a study guide uses the fun skill. "Make it a normal page" on a joke uses this one.
- This skill makes a new folder. Do not edit the homepage, the root `index.html`, or home, fitness, dashboard, or debate chrome unless Yan asked. A guest `@agent` never gets those files.

Copy the look from these. Do not invent one: no Inter, no purple gradient, no new display font.

- Layout and cards: `privacy/`
- Card glass: `.dash-entry` in `dashboard/styles.css` and `dashboard/app.js`
- Chrome: `privacy/index.html`, `dashboard/index.html`

## 1. Theme

Use the tokens, such as `var(--accent)` and `var(--bloom-a)`. Never type a brand hex into page CSS.

- **Personal (default):** load only `/home/styles.css`.
- **JYPE:** also load `/jype/styles.css` after it. Use it for the `/jype` site, a page made from the JYPE Teams or iMessage group, or when Yan says JYPE theme. A 1:1 or any other group is never JYPE, whoever sent the message.
- **Its own color:** only when they ask for one. Load `/home/styles.css`, then pin `--accent`, `--bloom-a`, `--bloom-b`, `--bloom-c`, `--bg-0`, and `--bg-1` as literal hex in `:root`, the dark media query, and `html[data-resolved-theme="dark"]`.

## 2. URL

`yanylevin.com/foo/bar` is `foo/bar/index.html` plus `foo/bar/styles.css`. Never put a lone `.html` at the repo root, and never put a public page inside `home/<email>/`, `fitness/<email>/`, a log folder, or `ios/`. Add a redirect in `vercel.json`, next to the others:

```json
{ "source": "/foo/bar", "destination": "/foo/bar/", "permanent": true }
```

### Study guides and large plans

When someone asks for a study guide, a large plan, or a blueprint, ship a page and reply with the live URL. Do not send it as chat text. A simple homework question is just an answer.

1. Nest it under the class or group folder (`<class>/<page>`, `<group>/<page>`).
2. Breadcrumb on every page: Home · Notes · Class.
3. Add a `sites[]` URL tile where the chat calls for one:
   - The JYPE Teams group, the JYPE iMessage group, or the `/jype` site: `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/JYPE/classes/<id>/class.json`.
   - Yan making it for himself: the class's OneDrive `.education/class.json`, and nothing else.
   - A 1:1 or any other chat never goes on JYPE, even when that person is in JYPE. Yan can add it later by sending the URL to JYPE.
4. Update that class's public index if there is one. The `/notes` hub can list the page, but do not create a Notes project. `/notes` and the pages under it need a JYPE Google login.

## 3. Chrome

Start from this skeleton. Keep the YL path exactly, and keep the scripts in this order. Copy the `?v=` tags from the newest sibling, and do not invent a tag unless you changed that file. For JYPE, add `/jype/styles.css` after the home CSS.

```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light dark" />
    <meta name="robots" content="noindex, nofollow" />
    <script>
      (function () {
        try {
          var dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
          var r = document.documentElement;
          r.dataset.theme = "system";
          r.dataset.resolvedTheme = dark ? "dark" : "light";
          r.style.colorScheme = dark ? "dark" : "light";
        } catch (e) {}
      })();
    </script>
    <title>…</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" media="(prefers-color-scheme: light)" />
    <link rel="icon" href="/favicon-dark.svg" type="image/svg+xml" media="(prefers-color-scheme: dark)" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Karla:wght@400;500;600;700&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="/home/styles.css?v=chrome-perf6" />
    <link rel="stylesheet" href="/YOUR/PATH/styles.css" />
  </head>
  <body>
    <a class="corner c-tl squircle" data-liquid-glass="squircle" data-filter-id="lg-tl" href="https://yanylevin.com/" aria-label="Yan Levin home">
      <svg viewBox="0 0 252 252" aria-hidden="true"><path fill="currentColor" d="M229.4,214.58c0,11.34-9.21,20.52-20.55,20.51l-117.33-.11c-2.66-.02-5.21-.49-7.64-1.48-9.37-3.58-14.91-14.5-12.23-24.2.17-.64.37-1.29.61-1.92,0,0,22.86-63.64,22.86-63.64L26.54,49.57c-6.68-9.17-4.66-22.01,4.51-28.69,9.17-6.67,22.01-4.65,28.68,4.51l52.17,71.64,23.93-66.63c3.8-10.58,15.47-16.08,26.05-12.28,10.59,3.81,16.09,15.47,12.28,26.05l-53.8,149.78,88.53.08c11.34.01,20.53,9.21,20.51,20.55Z"/></svg>
    </a>
    <button type="button" class="corner c-tr circle" data-liquid-glass="circle" data-filter-id="lg-tr" aria-label="Toggle theme" draggable="false"></button>

    <main class="report">…</main>

    <svg class="liquid-glass-svg" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" focusable="false" color-interpolation-filters="sRGB" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none">
      <defs id="liquid-glass-defs"></defs>
    </svg>
    <script src="/liquid-glass.js?v=chrome-perf9"></script>
    <script src="/theme-orb.js?v=dock-brain2"></script>
    <script src="/yl-home-link.js?v=3"></script>
  </body>
</html>
```

- Every glass node needs its own `data-filter-id`: `lg-tl`, `lg-tr`, `lg-summary`, `lg-2`, and so on.
- Keep `noindex` unless they want the page in search.
- A page that has to wait for data before it can show anything uses the site's loading orb. Put `<div id="stage-loading" class="stage stage-loading" role="status"><p class="lg-loader-label">Loading</p><canvas class="lg-loader"></canvas></div>` and `<script src="/js/orb-loader.js?v=2"></script>` first in `<body>`, and call `ylHideLoader()` when the content is in, and also when it failed. It takes its color from `--accent`. A page that opens within a second shows no orb, and that is meant. A page that is plain HTML has no loading screen. A 3D page follows "Loading" in `.cursor/skills/create-fun-site/3d.md`.
- Do not paste in the bottom dock or the chat circle. `theme-orb.js` adds both when Yan is signed in, and nobody else sees them.

## 4. Cards

```html
<article class="sheet" data-liquid-glass="rounded" data-filter-id="lg-summary" data-lg-radius="22">
  …
</article>
```

- Copy the glass CSS from the LinkedIn report, including `html.lg-chrome .sheet.lg-static { transition: transform 0.3s var(--ease); }`.
- **Never animate `transform` on a `.sheet`.** The hover effect writes an inline transform, and a CSS animation that fills `both` or `forwards` overrides it, so the card stops moving. Fade cards in with opacity only, fill `backwards`. A hero title may still rise.
- Use `sheet`. A new class such as `glass-card` or `panel` sits still until you add it to `isStaticContentBox()` and `STATIC_BOX_SEL` in `liquid-glass.js`. Do not put `sheet` on the corner orbs, which already move.
- Layout: `.report` is `min(42rem, calc(100% - 2rem))` wide, with top padding `clamp(7.5rem, 14vh, 9rem)` to clear the orbs. Copy `.report-hero`, `.report-meta`, the staggered opacity delays, and `prefers-reduced-motion`.
- Tokens from `/home/styles.css`: `--fg`, `--muted`, `--accent`, `--hairline`, `--display`, `--ease`, `--lg-*`.

## 5. Content

1. `h1` and one meta line (`Month D, YYYY · topic`)
2. The first `.sheet` is the answer, and it is short. One huge word is fine when the answer is one word.
3. Later sheets hold the detail, with sentence-case `h2`s
4. Comparison rows if they help (`.matrix`, `.matrix-row`)
5. Sources as real links, then a quiet footer line

Write like a person, and apply unslop to every heading and sentence. No em dashes, and no emoji in headings.

## 6. Ship

1. Preview from the repo root with `python3 -m http.server`. After the scripts run, each card should read `class="sheet lg-refraction lg-static"`. With no `lg-static`, `liquid-glass.js` did not pick it up. If it has `lg-static` and still does not move, a CSS `transform` animation is holding it.
2. Commit only your files on `main`, push, and run `npm run deploy:web`. Do not restart Express.
3. Check that the live URL is 200 with your `<title>`, and that the page's `styles.css` is 200.

## A copy on the dashboard, only if asked

A file under `home/<email>/` is not a public page. To also put the page on a project, copy the same `index.html` into that project's OneDrive folder, such as `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/<name>/<basename>.html`. Keep the absolute asset paths, and do not rename it to a dotfile. If they want it hidden there, add the exact file name to `hiddenFiles` in `project.json`. That copy needs no commit. You still commit the public files.
