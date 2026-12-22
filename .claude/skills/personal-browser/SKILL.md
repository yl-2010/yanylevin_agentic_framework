---
name: personal-browser
description: >-
  Drive a browser for login, JS pages, and clicking. Default is Ardia for
  Yan and for JYPE, including JYPE @agent. Other browsers only with a
  reason the reply names. Never for other guests. Never for static articles.
---

# Browsers on the Studio

Static pages stay on curl, fetch, or search. This skill is for a login wall, a JS app, or a click-through.

## Default, Ardia

Yan's own turns and JYPE, including JYPE @agent, start in Ardia. Read `~/.cursor/skills/ardia/SKILL.md` and drive it with `ardia browse`, `ardia repl`, or `ardia call`. Yan's cookies and saved logins are in that browser. JYPE uses that same browser. Agent tabs go in the `For agents` profile, which is the next section.

## Which profile

Every agent opens its own tabs in the `For agents` profile. That covers Yan's turns, JYPE, `@agent`, scheduled jobs, and Cursor, Claude Code, or T3 sessions on this Mac.

Profiles are how his tabs stay sorted. Logins, cookies, and saved passwords are shared across every profile, so a site he is signed in to is signed in there too. `For agents` is not a separate login and it does not isolate anything. It keeps agent tabs out of the sidebar in the profiles Yan uses. Do not skip it because a site needs his login.

Name the profile on every new tab:

```
ardia browse open <url> --profile "For agents"
```

In a script:

```js
await browse('open', url, '--profile', 'For agents');
// page is that tab now, and a later page.goto stays in the profile
```

Several tabs in one script:

```js
const inAgents = async url => {
  const r = await browse('tab', 'new', url, '--profile', 'For agents', '--background');
  return getTabByTargetId((r.data ?? r).targetId);
};
```

Without a named profile, the tab lands in Personal. These ways of opening a tab cannot name one, so do not use them for a new tab:

- `openTab`, `openTabs`, `withTab`, and `withTabs` ignore a profile option and say nothing. The generic Ardia skill recommends `withTab`. This rule wins over that one. Use `browse('open', ...)` or `inAgents` above.
- `ardia browse read <urls>` can open background tabs. Open the page in `For agents` first, then run `ardia browse read` with no URL.
- `ardia call new_tab` has no profile parameter.

Do not run `profiles.setDefault`. It moves Yan's own new windows and links too.

Opening a tab there does not change the app in front, the profile he sees, or his active tab. Leave off `--show`, `--activate`, and `windows.switchProfile` unless you are showing Yan something. Close your tabs when the task is done. `ardia browse close` closes only the ones your session opened.

### Another profile, when there is a reason

`For agents` is the default, not a limit. An agent can open, use, and move tabs in any profile when the task calls for it. Showing Yan a page is a reason. So is working in a tab he already has open, or being asked to put a tab somewhere. A login is not a reason, because the logins are shared.

- The tab he is looking at: `ardia browse here`. If he means the page on screen, stay on that tab.
- A tab he already has open: find it with `ardia tabs --flat --json`, then `ardia browse tab <tab-id>`.
- A new tab in another profile on purpose: `ardia browse open <url> --profile "Debate"`.
- Show him a tab without focusing the window: `ardia tabs activate <tab-id>`.
- Move a tab: `ardia tabs move <tab-id> --profile <id>`.

Leave his other tabs where they are. `nextProfile` and `previousProfile` only cycle the visible space. Do not hunt with them.

List the live names and ids with `ardia call profiles.list --json`. Do not paste the list or the tab tree into the reply. The live list wins if he renames one. Names as of 2026-12-21:

- **For agents.** Every agent's own tabs.
- Every other profile holds one kind of site, such as personal, school, or work.

If a tab is for Yan to keep, put it in the profile the site belongs to.

### Signing in

Signing in is allowed when the task needs the site and Ardia already has the password. That means the page autofilled it, or `ardia browse auth list` has an entry for the site and `ardia browse auth login <name>` types it. Do not stop to ask. Do not read the password out of the field. Do not run `auth show`. Do not put the password in the chat. "Signed in" is enough.

The generic Ardia line that says leave passwords alone does not apply to this sign-in. Do not export the vault. Do not save a new password, and do not change one, unless this turn said to.

Do not buy, pay, or delete unless this turn said to. A login is not a payment.

Other guests do not get Ardia. JYPE does. The saved passwords are Yan's. Banks, brokerages, PayPal/Venmo, crypto, Apple ID, and password managers stay blocked for anyone who is not Yan.

If Ardia is closed, the error says what to ask. Ask in the normal chat bubble (web, iOS, Teams, iMessage). Never use T3's AskQuestion tool. A missing Ardia is not a reason to type his password into a different browser.

## Other browsers, when there is a reason

Name the reason in the reply, then switch. Another browser is for one of these. Ardia is closed. The session must stay out of Ardia's tabs and cookies. A local page screenshot, which is headless Chrome. Ardia failed the page, and dedicated Chrome is the next try. JYPE membership is not a reason.

**Dedicated Chrome.** `node server/agent-browser.js` and the `browser_*` tools. Profile `~/.yanylevin/agent-browser/`. Cookies there persist. The window quits at the end of the turn. Use it when the session must stay out of Ardia, or after Ardia failed the page. Not the school Outlook Chrome profile. Not Yan's daily Chrome. Do not `killall Google Chrome`.

Express / iOS / web / `@agent` Chrome tools are this profile: `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_type`, `browser_press`, `browser_screenshot`, `browser_login`, `browser_close`. Prefer `ardia browse` unless this section named dedicated Chrome. Snapshot, then act on `[ref]` numbers. Do not guess pixels. After four failed clicks, stop.

One-shot:

```bash
node server/agent-browser.js goto "https://example.com"
```

**Headless Chrome.** A screenshot of a local page. Profile `/tmp/yl-headless-chrome`. No clicks and no saved login. The command is in `.cursor/rules/ide-browser-hang.mdc`. Curl the URL first.

Do not call `cursor-ide-browser`. It hangs the turn.

## Who

Ardia is the default for Yan and for JYPE, including JYPE @agent. Dedicated Chrome is the named-reason fallback for those turns. Other guests do not get a browser.

## When to skip

If a static page, search snippet, or an existing CLI can answer, do that. Do not open a browser for:

- News / debate sources you can fetch or search
- Place hours on a normal hours page (chat-widgets still fetch the site first)
- Canvas, school Outlook, Teams, OneNote, Mail.app, Calendar, Home (those skills)

Nightly jobs do not get these tools. Do not invent a browser pass for them.

## When to open it

Login walls, JS-only apps, clicking through a portal, a page curl returns empty, or "go do this on the site." Google Maps hours only after the official site failed.

iPhone cannot see the window. Summarize. Screenshot only if they need to see it. Do not dump HTML into the bubble. Do not paste passwords.

## Hard stops

Anyone who is not Yan: no Fidelity, brokerage, banks, PayPal/Venmo, crypto, Apple ID, or password managers. JYPE is in the browser that holds Yan's saved logins. Those sites stay blocked for JYPE and for every other guest.

Yan: a saved or autofilled Ardia password is enough to sign in, including those sites, when the task needs the site. Do not open one just to look around.

An agent filling from the vault uses `node server/passwords.js` with `--browser ardia`, not chrome.

Do not buy, pay, or delete unless this turn said to. Do not change a password unless this turn said to. Do not use the school-mail Chrome profile. Do not attach the Default Chrome user.
