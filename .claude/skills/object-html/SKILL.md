---
name: object-html
description: Make an HTML file that lives on a dashboard todo, date, project, or class. A public page is yanylevin-webpage-create or create-fun-site.
---

# HTML in a dashboard object

**One `.html` file is the whole page.** Put the CSS and JS inside it. The dashboard opens that single file as a blob, and iOS opens it in Quick Look, so nothing beside it loads: no `<link>`, no `<script src>`, no Google Fonts. Images are data URIs.

- A public page is another skill: yanylevin-webpage-create for a serious one, create-fun-site for a joke. HTML in a chat reply is chat-widgets.
- This look has no `/home/styles.css`, liquid glass, Karla, or YL orbs. Copy it from the two files below. No Inter, no purple, no new display font.
  - Layout and light colors: `$HOME/Documents/<class>/<todo>/quotes.html`
  - Dark colors and good/bad marks: `$HOME/Documents/<class>/<todo>/errores.html`
- A copy of a live liquid-glass page stays a copy of that page.

## Where it goes

| Ask | File |
|---|---|
| On a class todo | that todo's OneDrive folder: `HW Sep 15 Title/quotes.html` |
| On a class page | the visible class folder in OneDrive: `…/<grade folder>/<class>/quotes.html`. Not `.education/`, and not `home/<email>/classes/` |
| On a project, date, or home todo | next to its JSON on OneDrive, such as `/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/<name>/notes.html` |

Give it a name the user would tap. It shows in the file tiles unless they ask to hide it (`hiddenFiles`). Class files in OneDrive are not git data and refresh by themselves, so do not run `npm run deploy:web` or restart Express.

## Colors

Put both palettes in the one `<style>` block. A phone, Quick Look, or a page with no JS follows the device. A desktop browser is light from sunrise to sunset, like `/home`, through the script in the skeleton. Never fix one theme when you write the file.

Dark changes colors only. It never changes a font, size, weight, spacing, radius, padding, or width.

`npm run brand` writes these blocks from `brand/palette.mjs`. Copy what they say today. Files you already wrote keep their colors.

<!-- brand:object-html-personal -->
```css
:root {
  color-scheme: light dark;
  --bg: #e8edf2;
  --fg: #14181d;
  --muted: #5a6470;
  --accent: #1b7d8a;
  --card: rgba(255, 255, 255, 0.72);
  --line: rgba(20, 24, 29, 0.12);
  --bad: #b42318;
  --bad-bg: rgba(180, 35, 24, 0.12);
  --good: #0f7a45;
  --good-bg: rgba(15, 122, 69, 0.12);
  --ok: #1b7d8a;
  --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-resolved-theme="light"]) {
    --bg: #12161b;
    --fg: #e8edf2;
    --muted: #9aa3ad;
    --accent: #71c4c2;
    --card: rgba(28, 34, 41, 0.88);
    --line: rgba(232, 237, 242, 0.1);
    --bad: #ff7a72;
    --bad-bg: rgba(255, 122, 114, 0.16);
    --good: #5dcc8a;
    --good-bg: rgba(93, 204, 138, 0.14);
    --ok: #71c4c2;
  }
}
html[data-resolved-theme="dark"] {
  --bg: #12161b;
  --fg: #e8edf2;
  --muted: #9aa3ad;
  --accent: #71c4c2;
  --card: rgba(28, 34, 41, 0.88);
  --line: rgba(232, 237, 242, 0.1);
  --bad: #ff7a72;
  --bad-bg: rgba(255, 122, 114, 0.16);
  --good: #5dcc8a;
  --good-bg: rgba(93, 204, 138, 0.14);
  --ok: #71c4c2;
}
```
<!-- brand:end -->

Keep both the media query and the `html[data-resolved-theme="dark"]` block. Desktop at night with the OS set to light only matches the attribute. `--bad`, `--good`, and `--ok` are for marked-up corrections. Do not invent a second accent.

**JYPE objects** (`/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/JYPE/…`) use the same layout in red. Override these, and keep the other tokens as above. Do not mix the personal accent in.

<!-- brand:object-html-jype -->
```css
:root {
  --bg: #f2e7e8;
  --accent: #c2273a;
  --ok: #c2273a;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-resolved-theme="light"]) {
    --bg: #160c0f;
    --accent: #e07a82;
    --ok: #e07a82;
    --card: rgba(40, 22, 26, 0.88);
  }
}
html[data-resolved-theme="dark"] {
  --bg: #160c0f;
  --accent: #e07a82;
  --ok: #e07a82;
  --card: rgba(40, 22, 26, 0.88);
}
```
<!-- brand:end -->

## Layout

- `body`: `margin: 0; padding: 28px 20px 64px; background: var(--bg); color: var(--fg); font: 17px/1.45 var(--font);`
- `main`: `max-width: 40rem; margin: 0 auto;`
- `h1`: `28px`, weight `650`, `letter-spacing: -0.02em`
- `.sub`: `15px`, `color: var(--muted)`
- `h2`: `13px`, weight `650`, `letter-spacing: 0.06em`, uppercase, `color: var(--accent)`
- Cards (`blockquote`, `article`): `background: var(--card); border: 1px solid var(--line); border-radius: 12px;`
- Corrections may use `del`, `ins`, and `.fix` like errores.html, with the 12px radius.

## Content

An `h1` and one `.sub` line, sentence-case headings, and a card for each quote, question, or note. Write like a person and apply unslop. No emoji in headings. Quoted text keeps its own punctuation.

## Skeleton

Copy this, then fill in the title, the styles, and `<main>`. Leave the second `<script>`, the sun math, as it is.

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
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
  <script>
    (() => {
      const LAT = 40.71;
      const LNG = -74.01;
      const PI = Math.PI;
      const rad = PI / 180;
      const dayMs = 864e5;
      const J1970 = 2440588;
      const J2000 = 2451545;
      const e = rad * 23.4397;
      const J0 = 0.0009;
      const SUNSET_ANGLE = -0.833 * rad;
      let timer = 0;
      function toJulian(date) { return date.valueOf() / dayMs - 0.5 + J1970; }
      function fromJulian(j) { return new Date((j + 0.5 - J1970) * dayMs); }
      function toDays(date) { return toJulian(date) - J2000; }
      function solarMeanAnomaly(d) { return rad * (357.5291 + 0.98560028 * d); }
      function eclipticLongitude(M) {
        const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
        return M + C + rad * 102.9372 + PI;
      }
      function declination(l) { return Math.asin(Math.sin(l) * Math.sin(e)); }
      function julianCycle(d, lw) { return Math.round(d - J0 - lw / (2 * PI)); }
      function approxTransit(Ht, lw, n) { return J0 + (Ht + lw) / (2 * PI) + n; }
      function solarTransitJ(ds, M, L) {
        return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
      }
      function hourAngle(h, phi, dec) {
        return Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec)));
      }
      function getTimes(date) {
        const lw = rad * -LNG;
        const phi = rad * LAT;
        const d = toDays(date);
        const n = julianCycle(d, lw);
        const ds = approxTransit(0, lw, n);
        const M = solarMeanAnomaly(ds);
        const L = eclipticLongitude(M);
        const dec = declination(L);
        const Jnoon = solarTransitJ(ds, M, L);
        const w = hourAngle(SUNSET_ANGLE, phi, dec);
        const a = approxTransit(w, lw, n);
        const Jset = solarTransitJ(a, M, L);
        const Jrise = Jnoon - (Jset - Jnoon);
        return { sunrise: fromJulian(Jrise), sunset: fromJulian(Jset) };
      }
      function isDay(now = Date.now()) {
        const { sunrise, sunset } = getTimes(new Date(now));
        return now >= sunrise.getTime() && now < sunset.getTime();
      }
      function nextFlipMs(now = Date.now()) {
        const { sunrise, sunset } = getTimes(new Date(now));
        if (now < sunrise.getTime()) return sunrise.getTime() - now;
        if (now < sunset.getTime()) return sunset.getTime() - now;
        return Math.max(1000, getTimes(new Date(now + dayMs)).sunrise.getTime() - now);
      }
      function isDesktopWeb() {
        return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
      }
      function osResolved() {
        return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      }
      function resolvedSystem() {
        if (!isDesktopWeb()) return osResolved();
        return isDay() ? "light" : "dark";
      }
      function paint(resolved) {
        const html = document.documentElement;
        if ((html.getAttribute("data-theme") || "system") !== "system") return;
        html.setAttribute("data-resolved-theme", resolved);
        html.style.colorScheme = resolved;
      }
      function refresh() { paint(resolvedSystem()); }
      function schedule() {
        clearTimeout(timer);
        if (!isDesktopWeb()) return;
        const wait = Math.min(Math.max(nextFlipMs() + 400, 1000), 6 * 60 * 60 * 1000);
        timer = window.setTimeout(() => { refresh(); schedule(); }, wait);
      }
      refresh();
      schedule();
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") return;
        refresh();
        schedule();
      });
      const desktopQuery = window.matchMedia("(hover: hover) and (pointer: fine)");
      const onDesktopChange = () => { refresh(); schedule(); };
      if (typeof desktopQuery.addEventListener === "function") desktopQuery.addEventListener("change", onDesktopChange);
      else if (typeof desktopQuery.addListener === "function") desktopQuery.addListener(onDesktopChange);
    })();
  </script>
  <title>…</title>
  <style>
    /* tokens from section 2, then layout */
  </style>
</head>
<body>
  <main>
    <h1>…</h1>
    <p class="sub">…</p>
  </main>
</body>
</html>
```
