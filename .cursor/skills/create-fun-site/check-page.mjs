#!/usr/bin/env node
/**
 * One look at a public page before it ships. Opens it in headless Chrome at a
 * computer size and a phone size, prints what is broken, and saves screenshots.
 *
 *   node .cursor/skills/create-fun-site/check-page.mjs <folder|url> [--click "<selector>"]... [--out <dir>]
 *
 * A folder is served from the repo root, so root paths work as they do live.
 * --click presses that element at both sizes, with a tap on the phone.
 * Exits 1 when something is broken.
 */
import { createReadStream, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const { chromium } = createRequire(join(ROOT, "server/package.json"))("playwright-core");

const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".mp3": "audio/mpeg",
  ".wav": "audio/wav", ".mp4": "video/mp4", ".woff2": "font/woff2",
};
const SIZES = {
  computer: { viewport: { width: 1440, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

const args = process.argv.slice(2);
const clicks = [];
let target = "";
let out = "";
while (args.length) {
  const arg = args.shift();
  if (arg === "--click") clicks.push(args.shift() || "");
  else if (arg === "--out") out = args.shift() || "";
  else target = arg;
}
if (!target) {
  console.error('usage: check-page.mjs <folder|url> [--click "<selector>"]... [--out <dir>]');
  process.exit(2);
}
if (out) mkdirSync(out, { recursive: true });
else out = mkdtempSync(join(tmpdir(), "check-page-"));

/** Serve the repo root on a free local port. */
function serve() {
  const root = resolve(ROOT) + sep;
  const server = createServer((req, res) => {
    let file = "";
    try {
      file = resolve(root, `.${decodeURIComponent(new URL(req.url, "http://x").pathname)}`);
      if (!`${file}${sep}`.startsWith(root)) throw new Error("outside the repo");
      if (statSync(file).isDirectory()) file = join(file, "index.html");
      statSync(file);
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] || "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

const isUrl = /^https?:\/\//.test(target);
const server = isUrl ? null : await serve();
const url = isUrl ? target : `http://127.0.0.1:${server.address().port}/${target.replace(/^\/+|\/+$/g, "")}/`;
const problems = new Set();
const shots = [];

async function check(browser, size) {
  const page = await browser.newPage(SIZES[size]);
  const bad = (text) => problems.add(`${size}: ${String(text).slice(0, 400)}`);
  const shoot = async (name, options = {}) => {
    const path = join(out, `${size}-${name}.png`);
    await page.screenshot({ path, ...options });
    shots.push(path);
  };
  // Chrome logs every failed load here, with the address in the location.
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    bad(text.startsWith("Failed to load resource") ? `did not load: ${m.location().url} (${text.split(": ").pop()})` : `console: ${text}`);
  });
  page.on("pageerror", (e) => bad(`script error: ${e.message}`));

  await page.goto(url, { waitUntil: "load", timeout: 20000 });
  await page.waitForTimeout(1200);
  await shoot("top");

  const facts = await page.evaluate(() => ({
    title: document.title,
    robots: document.querySelector('meta[name="robots"]')?.content || "",
    height: document.documentElement.scrollHeight,
    wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    layout: window.innerWidth,
  }));
  if (!facts.title) bad("no title");
  if (!/noindex/.test(facts.robots)) bad("no noindex robots tag");
  // A phone zooms out to fit wide content, so the layout width grows instead.
  if (facts.wide > 1 || facts.layout > SIZES[size].viewport.width + 1) bad("the page scrolls sideways");

  const { height } = SIZES[size].viewport;
  if (facts.height > height * 1.2) {
    // Scroll the whole way first, so anything that appears on scroll has appeared.
    for (let y = 0; y < Math.min(facts.height, 12000); y += height * 0.7) {
      await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), y);
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await shoot("full", { fullPage: true, scale: "css" });
  }

  for (const [i, selector] of clicks.entries()) {
    try {
      const thing = page.locator(selector).first();
      await (size === "phone" ? thing.tap({ timeout: 2500 }) : thing.click({ timeout: 2500 }));
      await page.waitForTimeout(700);
      await shoot(`click-${i + 1}`);
    } catch (err) {
      bad(`could not press ${selector}: ${err.message.split("\n")[0]}`);
    }
  }
  await page.close();
  return facts.title;
}

let browser = null;
try {
  browser = await chromium.launch({ channel: "chrome", args: ["--use-angle=metal", "--hide-scrollbars"] });
  const [title] = await Promise.all(Object.keys(SIZES).map((size) => check(browser, size)));
  console.log(`title: ${title}`);
} catch (err) {
  problems.add(err.message);
} finally {
  await browser?.close();
  server?.close();
}
for (const path of shots.sort()) console.log(`shot: ${path}`);
for (const text of problems) console.log(`PROBLEM ${text}`);
console.log(problems.size ? `${problems.size} to fix` : "nothing broken. Open the shots.");
process.exitCode = problems.size ? 1 : 0;
