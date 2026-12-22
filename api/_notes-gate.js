/**
 * Notes hub and the pages under /notes/.
 * HTML lives in api/_private/notes-site. Vercel never serves files under api/ as
 * static files. A redirect over a public folder is not enough, because an encoded
 * letter in the path skips it.
 * A JYPE Google session is required.
 */

const fs = require("fs");
const path = require("path");
const { readSession, JYPE_ACCESS_EMAILS } = require("./_auth");

const ROOT = path.join(__dirname, "_private", "notes-site");

const PAGES = Object.freeze({
  "": "index.html",
  "aero-pilot-summer-26": path.join("aero-pilot-summer-26", "index.html"),
  "aerospace-elite-hs-26": path.join("aerospace-elite-hs-26", "index.html"),
  "internships-no-rec-100": path.join("internships-no-rec-100", "index.html"),
  "prompting-methods-demo": path.join("prompting-methods-demo", "index.html"),
});

function pageKey(raw) {
  const value = String(raw || "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  if (!value) return "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) return null;
  return Object.prototype.hasOwnProperty.call(PAGES, value) ? value : null;
}

function notesPath(key) {
  if (key === "") return "/notes/";
  return `/notes/${key}/`;
}

function gatePage({ title, body, nextPath }) {
  const next = encodeURIComponent(nextPath || "/notes/");
  return `<!DOCTYPE html>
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
    <title>${title}</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" media="(prefers-color-scheme: light)" />
    <link rel="icon" href="/favicon-dark.svg" type="image/svg+xml" media="(prefers-color-scheme: dark)" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Karla:wght@400;500;600;700&display=swap"
      rel="stylesheet"
    />
    <link rel="stylesheet" href="/home/styles.css?v=chrome-perf6" />
    <link rel="stylesheet" href="/notes/styles.css" />
  </head>
  <body>
    <a
      class="corner c-tl squircle"
      data-liquid-glass="squircle"
      data-filter-id="lg-tl"
      href="https://yanylevin.com/"
      aria-label="Yan Levin home"
    >
      <svg viewBox="0 0 252 252" aria-hidden="true"><path fill="currentColor" d="M229.4,214.58c0,11.34-9.21,20.52-20.55,20.51l-117.33-.11c-2.66-.02-5.21-.49-7.64-1.48-9.37-3.58-14.91-14.5-12.23-24.2.17-.64.37-1.29.61-1.92,0,0,22.86-63.64,22.86-63.64L26.54,49.57c-6.68-9.17-4.66-22.01,4.51-28.69,9.17-6.67,22.01-4.65,28.68,4.51l52.17,71.64,23.93-66.63c3.8-10.58,15.47-16.08,26.05-12.28,10.59,3.81,16.09,15.47,12.28,26.05l-53.8,149.78,88.53.08c11.34.01,20.53,9.21,20.51,20.55Z"/></svg>
    </a>
    <button
      type="button"
      class="corner c-tr circle"
      data-liquid-glass="circle"
      data-filter-id="lg-tr"
      aria-label="Toggle theme"
      draggable="false"
    ></button>
    <main class="report" aria-label="Notes">
      <header class="report-hero">
        <p class="crumbs"><a href="/">Home</a></p>
        <h1>Notes</h1>
        <p class="report-meta">${body}</p>
      </header>
      <p class="report-foot">
        <a href="/api/auth/google?next=${next}">Sign in with Google</a>
      </p>
    </main>
    <svg class="liquid-glass-svg" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" focusable="false" color-interpolation-filters="sRGB" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none">
      <defs id="liquid-glass-defs"></defs>
    </svg>
    <script src="/liquid-glass.js?v=chrome-perf9"></script>
    <script src="/theme-orb.js?v=dock-brain2"></script>
  </body>
</html>`;
}

function sendHtml(res, status, html) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.end(html);
}

function jypeSession(session) {
  if (!session || !session.email) return false;
  if (session.access === "full" || session.access === "jype") return true;
  return JYPE_ACCESS_EMAILS.has(session.email);
}

async function sendNotesGate(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    res.statusCode = 405;
    res.setHeader("Cache-Control", "no-store");
    res.end("method not allowed");
    return;
  }

  const url = new URL(req.url, "http://localhost");
  const rawPage =
    (req.query && (req.query.page || req.query.p)) ||
    url.searchParams.get("page") ||
    url.searchParams.get("p");
  const key = pageKey(rawPage === "notes-gate" ? "" : rawPage);
  if (key === null) {
    sendHtml(
      res,
      404,
      gatePage({
        title: "Notes",
        body: "That notes page is not here.",
        nextPath: "/notes/",
      })
    );
    return;
  }

  const nextPath = notesPath(key);
  const session = readSession(req);
  if (!session) {
    sendHtml(
      res,
      401,
      gatePage({
        title: "Notes",
        body: "Sign in with a JYPE Google account to open Notes.",
        nextPath,
      })
    );
    return;
  }
  if (!jypeSession(session)) {
    sendHtml(
      res,
      403,
      gatePage({
        title: "Notes",
        body: "This Google account cannot open Notes.",
        nextPath,
      })
    );
    return;
  }

  const file = path.join(ROOT, PAGES[key]);
  let html;
  try {
    html = fs.readFileSync(file, "utf8");
  } catch (err) {
    console.error("[notes-gate]", err);
    sendHtml(
      res,
      500,
      gatePage({
        title: "Notes",
        body: "Notes could not be loaded.",
        nextPath,
      })
    );
    return;
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(html);
};

module.exports = { sendNotesGate, pageKey, PAGES, jypeSession };
