#!/usr/bin/env node
/**
 * One look at a public page before it ships. Opens it in headless Chrome at a
 * computer size and a phone size, prints what is broken, and saves screenshots.
 *
 *   node .claude/skills/create-fun-site/check-page.mjs <folder|url> [--click "<selector>"]... [--out <dir>]
 *
 * A folder is served from the repo root, so root paths work as they do live.
 * --click presses that element at both sizes, with a tap on the phone.
 * Exits 1 when something is broken.
 *
 *   node .claude/skills/create-fun-site/check-page.mjs <folder|url> --moves
 *     --size computer|phone|sideways   one size. Leave it out for all three
 *     --from 10 --to 20                a part of the page, in screens
 *     --step 0.25                      how far to scroll between two shots, in screens
 *     --ready "window.worldReady"      wait until this is true, for a page with a loading screen of its own
 *     --light                          the light theme. Without it, dark
 *
 * --moves is for a page that scroll moves a camera through. It only takes pictures: one every quarter
 * of a screen, put together in order on a few sheets, so what happens between two scenes shows.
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
const moves = { on: false, size: "", from: 0, to: Infinity, step: 0.25, ready: "", light: false };
while (args.length) {
  const arg = args.shift();
  if (arg === "--click") clicks.push(args.shift() || "");
  else if (arg === "--out") out = args.shift() || "";
  else if (arg === "--moves") moves.on = true;
  else if (arg === "--light") moves.light = true;
  else if (arg === "--size" || arg === "--ready") moves[arg.slice(2)] = args.shift() || "";
  else if (arg === "--from" || arg === "--to" || arg === "--step") moves[arg.slice(2)] = Number(args.shift());
  else target = arg;
}
const sizes = { ...SIZES, sideways: { ...SIZES.phone, viewport: { width: 844, height: 390 } } };
if (!target || (moves.size && !sizes[moves.size]) || !(moves.step > 0) || !(moves.to > moves.from)) {
  console.error('usage: check-page.mjs <folder|url> [--click "<selector>"]... [--out <dir>]\n       check-page.mjs <folder|url> --moves [--size computer|phone|sideways] [--from 10] [--to 20] [--step 0.25] [--ready "<js>"] [--light] [--out <dir>]');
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

/** Shots of the whole scroll in small steps, in order, on sheets. */
async function showMoves(browser, size) {
  const options = { ...sizes[size], deviceScaleFactor: 1, colorScheme: moves.light ? "light" : "dark" };
  const { width, height } = options.viewport;
  const open = async () => {
    const page = await browser.newPage(options);
    page.on("pageerror", (e) => problems.add(`${size}: script error: ${e.message}`));
    await page.goto(url, { waitUntil: "load", timeout: 20000 });
    await page.waitForFunction("!window.ylLoader || ylLoader.open", null, { timeout: 60000 });
    if (moves.ready) await page.waitForFunction(moves.ready, null, { timeout: 60000 });
    await page.waitForTimeout(1200);
    return page;
  };
  const first = await open();
  const end = Math.min(moves.to, await first.evaluate(() => (document.documentElement.scrollHeight - innerHeight) / innerHeight));
  const spots = [];
  for (let at = moves.from; at < end + moves.step / 2; at += moves.step) spots.push(Math.min(at, end));
  // Two pages share the scroll, each with its own half.
  const half = spots.length > 24 ? Math.ceil(spots.length / 2) : spots.length;
  const pictures = await Promise.all([spots.slice(0, half), spots.slice(half)].filter((part) => part.length).map(async (part, i) => {
    const page = i ? await open() : first;
    const taken = [];
    for (const at of part) {
      await page.evaluate((y) => window.scrollTo({ top: y * innerHeight, behavior: "instant" }), at);
      await page.waitForTimeout(taken.length ? 330 : 1500);
      taken.push({ at, data: (await page.screenshot({ type: "jpeg", quality: 70 })).toString("base64") });
    }
    await page.close();
    return taken;
  }));
  const across = width > height ? 5 : 9;
  const wide = Math.floor(1800 / across);
  const all = pictures.flat();
  const each = across * (width > height ? 6 : 3);
  const sheet = await browser.newPage({ viewport: { width: 1800, height: 100 } });
  for (let i = 0; i < all.length; i += each) {
    const cells = all.slice(i, i + each).map((s) => `<figure><img src="data:image/jpeg;base64,${s.data}"><figcaption>${s.at.toFixed(2)}</figcaption></figure>`);
    await sheet.setContent(`<style>body{margin:0;background:#000;display:flex;flex-wrap:wrap}figure{margin:0;width:${wide}px;position:relative}img{width:100%;display:block}figcaption{position:absolute;left:3px;top:3px;padding:1px 5px;background:#000;color:#ff0;font:14px monospace}</style>${cells.join("")}`);
    const path = join(out, `moves-${size}-${String(i / each + 1).padStart(2, "0")}.jpg`);
    await sheet.screenshot({ path, fullPage: true, type: "jpeg", quality: 80 });
    shots.push(path);
  }
  await sheet.close();
  console.log(`${size}: ${end.toFixed(1)} screens, ${all.length} shots`);
}

let browser = null;
try {
  browser = await chromium.launch({ channel: "chrome", args: ["--use-angle=metal", "--hide-scrollbars"] });
  if (moves.on) {
    await Promise.all((moves.size ? [moves.size] : Object.keys(sizes)).map((size) => showMoves(browser, size)));
  } else {
    const [title] = await Promise.all(Object.keys(SIZES).map((size) => check(browser, size)));
    console.log(`title: ${title}`);
  }
} catch (err) {
  problems.add(err.message);
} finally {
  await browser?.close();
  server?.close();
}
for (const path of shots.sort()) console.log(`shot: ${path}`);
for (const text of problems) console.log(`PROBLEM ${text}`);
console.log(problems.size ? `${problems.size} to fix` : moves.on ? "Open the sheets." : "nothing broken. Open the shots.");
process.exitCode = problems.size ? 1 : 0;
