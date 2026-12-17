---
name: personal-browser
description: >-
  Drive a browser for login, JS pages, and clicking. Default is Ardia for
  Yan and for JYPE, including JYPE @agent. Other browsers only with a
  reason the reply names. Never for other guests. Never for static articles.
disable-model-invocation: true
---

# Browsers on the Studio

Static pages stay on curl, fetch, or search. This skill is for a login wall, a JS app, or a click-through.

## Default, Ardia

Yan's own turns and JYPE, including JYPE @agent, start in Ardia. Read `~/.cursor/skills/ardia/SKILL.md` and drive it with `ardia browse`, `ardia repl`, or `ardia call`. Yan's cookies and saved logins are in that browser. JYPE uses that same browser. Profile matching stays. Personal versus ExampleCo is the next section.

## Which profile

Profiles are how his tabs stay sorted. Logins, cookies, and saved passwords are shared across every profile. Put the new tab in the profile the site belongs to.

The window on screen is the last profile he had up. Match the task to a profile name before the first `ardia browse`. Instagram opened in ExampleCo because that profile was showing. It belongs in Personal.

List the live names. Do not paste the tab tree into the reply.

```
ardia tabs --json
```

Read `profiles` (`id`, `name`). The live list wins if he renames one. Names as of 2026-11-27:

- **Personal** (`default`). His own sites. Instagram and other personal social, banks, Fidelity, personal Google, games, and anything that is not school, college counseling, debate, ExampleCo, or estore.
- **Education.** Example School. Canvas, school Outlook, epschedule, four11, school sites.
- **College Prep.** Common App, PathIvy, counseling docs, college applications.
- **Debate.** Tabroom, debate research, rounds.
- **ExampleCo.** example.com, ExampleCo Slack, ExampleCo GitHub, that company's mail and docs.
- **Estore.** Estore work.

If two names could fit, use the profile that already has that site open.

`ardia browse` has no `--profile` flag. `ardia browse open` with no tab follows the focused window. The generic Ardia line that says use the tab he is looking at does not apply when this tab belongs in a different profile. Open there first, then attach.

If that profile already has the site:

```
ardia tabs --profile <id> --flat
ardia browse tab <existing-id>
```

Otherwise:

```
ardia tabs open <url> --profile <id> --json
ardia browse tab <new-id>
```

The open reply includes the new tab id. Then snapshot and act. The new tab sits in that profile. Signing in works the same in every profile, because the logins are shared.

If he means the page already on screen, stay on that tab. Leave his existing tabs where they are.

`nextProfile` and `previousProfile` only cycle the visible space. Do not hunt with them.

Signing in is allowed when the task needs the site and Ardia already has the password. That means the page autofilled it, or `ardia browse auth list` has an entry for the site and `ardia browse auth login <name>` types it. Do not stop to ask. Do not read the password out of the field. Do not run `auth show`. Do not put the password in the chat. "Signed in" is enough.

The generic Ardia line that says leave passwords alone does not apply to this sign-in. Do not export the vault. Do not save a new password, and do not change one, unless this turn said to.

Do not buy, pay, or delete unless this turn said to. A login is not a payment.

Other guests do not get Ardia. JYPE does. The saved passwords are Yan's. Banks, brokerages, PayPal/Venmo, crypto, Apple ID, and password managers stay blocked for anyone who is not Yan.

If Ardia is closed, the error says what to ask. Ask in the normal chat bubble (web, iOS, Teams, iMessage). Never use T3's AskQuestion tool. A missing Ardia is not a reason to type his password into a different browser.

## Other browsers, when there is a reason

Name the reason in the reply, then switch. Another browser is for one of these. Ardia is closed. The session must stay out of Ardia's tabs and cookies. A local page screenshot, which is headless Chrome. Ardia failed the page, and dedicated Chrome is the next try. JYPE membership is not a reason.

**Dedicated Chrome.** `node server/agent-browser.js` and the `browser_*` tools. Profile `~/.yanylevin/agent-browser/`. Cookies there persist. The window quits at the end of the turn. Use it when the session must stay out of Ardia, or after Ardia failed the page. Not the school family portal. Not the school Outlook Chrome profile. Not Yan's daily Chrome. Do not `killall Google Chrome`.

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
- four11 PDFs (no login)

Nightly jobs do not get these tools. Do not invent a browser pass for them.

## When to open it

Login walls, JS-only apps, clicking through a portal, a page curl returns empty, or "go do this on the site." School family portal counts. Google Maps hours only after the official site failed.

iPhone cannot see the window. Summarize. Screenshot only if they need to see it. Do not dump HTML into the bubble. Do not paste passwords.

## School family portal

Sites that email a rotating password (EPS family portal / Genius-style parent site). Open the portal in Ardia, including on a JYPE turn. This is the only school-mail exception for JYPE.

1. Search school Outlook for the newest weekly password mail: `node server/school-mail.js search "family password"` (try `Genius`, `family portal`, or the portal name if that misses).
2. If nothing, Exchange in Mail.app for a parent forward. One needle, newest match. Do not dump the inbox. Do not read unrelated mail.
3. Open the portal in Ardia and fill the password there.
4. If 2FA needs a person at the Mac and nobody is there, say so.

Do not put the password in the chat bubble. "Signed in" is enough.

## Hard stops

Anyone who is not Yan: no Fidelity, brokerage, banks, PayPal/Venmo, crypto, Apple ID, or password managers. JYPE is in the browser that holds Yan's saved logins. Those sites stay blocked for JYPE and for every other guest.

Yan: a saved or autofilled Ardia password is enough to sign in, including those sites, when the task needs the site. Do not open one just to look around.

An agent filling from the vault uses `node server/passwords.js` with `--browser ardia`, not chrome.

Do not buy, pay, or delete unless this turn said to. Do not change a password unless this turn said to. Do not use the school-mail Chrome profile. Do not attach the Default Chrome user.
