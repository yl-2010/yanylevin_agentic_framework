/**
 * js/mac-api.js when another account signs in while a page is open. The script
 * runs here in a small stand-in for a browser. Two pages can share one store.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../js/mac-api.js", import.meta.url), "utf8");
const ADA = "ada@example.test";
const BEN = "ben@example.test";

const tokenFor = (email) =>
  `h.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.s`;
const settle = () => new Promise((r) => setTimeout(r, 5));

/** One browser: a cookie, a store, and its open pages. */
function browser(email) {
  return { email, status: 200, store: new Map(), pages: [] };
}

/** @param {{ session?: string, sessionStore?: Map<string, string> }} [opts] session: whom the page's session answer names */
function openPage(b, opts = {}) {
  const on = {};
  const listen = (name, fn) => (on[name] ||= []).push(fn);
  const page = { sent: [], mints: 0, reloads: 0, style: {}, on, hold: null };
  const storage = (map, tell) => ({
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      if (map.get(k) === String(v)) return;
      map.set(k, String(v));
      if (!tell) return;
      for (const other of b.pages) {
        if (other !== page) for (const fn of other.on.storage || []) fn({ key: k, newValue: v });
      }
    },
  });
  const window = {
    location: { hostname: "site.test", reload: () => (page.reloads += 1) },
    addEventListener: listen,
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    __ylSession: opts.session
      ? Promise.resolve({ ok: true, data: { authenticated: true, email: opts.session } })
      : undefined,
  };
  const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
  vm.runInNewContext(source, {
    window,
    document: {
      documentElement: { style: { setProperty: (k, v) => (page.style[k] = v) } },
      addEventListener: listen,
      removeEventListener: () => {},
      visibilityState: "visible",
    },
    localStorage: storage(b.store, true),
    sessionStorage: storage(opts.sessionStore || new Map(), false),
    atob,
    console,
    AbortController,
    AbortSignal,
    Headers,
    TextDecoder,
    fetch: async (url, init = {}) => {
      if (url === "/runtime-config.json") return json(404, {});
      if (url === "/api/mac-user-token") {
        page.mints += 1;
        const { email, status } = b;
        await page.hold;
        if (!email) return json(401, { error: "unauthorized" });
        if (status !== 200) return json(status, { error: "forbidden" });
        return json(200, { token: tokenFor(email), expiresIn: 600 });
      }
      const as = JSON.parse(atob(init.headers.Authorization.split(".")[1])).email;
      page.sent.push({ url, as, signal: init.signal });
      if (url.endsWith("/events")) {
        return { ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } };
      }
      return json(200, {});
    },
  });
  page.api = window.YanMacApi;
  b.pages.push(page);
  return page;
}

describe("another account signs in while a page is open", () => {
  it("sends nothing as the other account, and reloads once", async () => {
    const b = browser(ADA);
    const page = openPage(b, { session: ADA });
    await page.api.macFetch("/api/home/data");
    const left = [];
    page.api.onAccountLeave((email) => left.push(email));
    b.email = BEN;
    page.api.clearMacToken(); // it ran out
    await assert.rejects(page.api.macFetch("/api/home/agent/message", { method: "POST", json: {} }), { status: 401 });
    await assert.rejects(page.api.macFetch("/api/home/data"));
    assert.deepEqual(page.sent.map((r) => r.as), [ADA]);
    assert.equal(page.reloads, 1);
    assert.equal(page.style.display, "none");
    assert.deepEqual(left, [ADA]);
    assert.equal(page.api.peekMacToken(), null);
    assert.equal(page.api.onlyAccount(ADA), false);
    assert.equal(page.mints, 2, "a closed page asks for no more tokens");
  });

  it("covers a first token for someone other than the page's session", async () => {
    const page = openPage(browser(BEN), { session: ADA });
    await settle();
    await assert.rejects(page.api.macFetch("/api/home/data"));
    assert.deepEqual(page.sent, []);
    assert.equal(page.reloads, 1);
  });

  it("covers a sign-out followed by a sign-in as someone else", async () => {
    const b = browser(ADA);
    const page = openPage(b, { session: ADA });
    await page.api.macFetch("/api/home/data");
    b.email = "";
    page.api.clearMacToken();
    await assert.rejects(page.api.macFetch("/api/home/data"), { status: 401 });
    assert.equal(page.reloads, 0, "signed out alone is the page's own business");
    b.email = BEN;
    await assert.rejects(page.api.macFetch("/api/home/data"));
    assert.equal(page.reloads, 1);
    assert.equal(page.sent.length, 1);
  });

  it("closes the open stream as soon as the other account's page loads", async () => {
    const b = browser(ADA);
    const page = openPage(b, { session: ADA });
    const stream = page.api.subscribeEvents("/api/home/events");
    await settle();
    assert.equal(stream.healthy(), true);
    b.email = BEN;
    const other = openPage(b, { session: BEN });
    await other.api.macFetch("/api/home/data");
    await settle();
    assert.equal(page.reloads, 1);
    assert.equal(page.sent[0].signal.aborted, true);
    assert.equal(stream.healthy(), false);
    page.api.subscribeEvents("/api/home/events");
    await settle();
    assert.equal(page.sent.length, 1, "no stream after that");
    assert.equal(other.reloads, 0);
  });

  it("does not lose the news to a token that was already on its way", async () => {
    const b = browser(ADA);
    const page = openPage(b, { session: ADA });
    await page.api.getMacToken();
    page.api.clearMacToken();
    let release;
    page.hold = new Promise((r) => (release = r));
    const old = page.api.getMacToken();
    b.email = BEN;
    const other = openPage(b, { session: BEN });
    await other.api.getMacToken();
    release();
    await old;
    await settle();
    await settle();
    assert.equal(page.reloads, 1);
    assert.equal(other.reloads, 0);
  });

  it("leaves when the new account may not use the site", async () => {
    const b = browser(ADA);
    const page = openPage(b, { session: ADA });
    await page.api.getMacToken();
    b.email = BEN;
    b.status = 403;
    openPage(b, { session: BEN });
    await settle();
    assert.equal(page.reloads, 1);
  });

  it("stops reloading when that does not settle it", async () => {
    const sessionStore = new Map();
    let reloads = 0;
    for (let i = 0; i < 6; i += 1) {
      const page = openPage(browser(BEN), { session: ADA, sessionStore });
      await settle();
      await page.api.getMacToken().catch(() => {});
      reloads += page.reloads;
      assert.equal(page.style.display, "none");
    }
    assert.equal(reloads, 3);
  });
});

describe("the same account", () => {
  it("renews its token without a reload, in every open tab", async () => {
    const b = browser(ADA);
    const pages = [openPage(b, { session: ADA }), openPage(b, { session: ADA })];
    for (let i = 0; i < 4; i += 1) {
      for (const page of pages) {
        page.api.clearMacToken();
        await page.api.macFetch("/api/home/data");
      }
    }
    await settle();
    for (const page of pages) {
      assert.equal(page.reloads, 0);
      assert.equal(page.style.display, undefined);
      assert.equal(page.mints, 4, "one token per renewal and no more");
      assert.equal(page.sent.length, 4);
    }
  });

  it("asks once when the browser cannot store the account", async () => {
    const b = browser(ADA);
    const page = openPage(b, { session: ADA });
    await page.api.getMacToken();
    b.store.set = () => b.store;
    Map.prototype.set.call(b.store, "yl-mac-account", BEN);
    for (let i = 0; i < 5; i += 1) await page.api.macFetch("/api/home/data");
    assert.equal(page.mints, 2);
    assert.equal(page.reloads, 0);
  });

  it("keeps its state when the script is loaded twice", async () => {
    assert.match(source, /if \(window\.YanMacApi\) return;/);
  });
});
