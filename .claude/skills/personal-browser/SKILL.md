---
name: personal-browser
description: Open a page that needs a login, clicks, or JavaScript. Read it before you use any browser.
---

# Browsers

Try curl, fetch, or search first. Open a browser for a login wall, a JavaScript app, a page curl returns empty, or a job that needs clicks. Skip it when another skill has the data (Canvas, school Outlook, Teams, OneNote, Mail, Calendar, Home), for news and debate sources you can fetch, and for a normal hours page.

**Who.** Every agent uses Ardia, whoever it works for, nightly and other server jobs included. It is signed in as Yan, so when the task is someone else's, open what that task needs and hold what you see to that person's lines in your prompt.

## Ardia

Read `~/.claude/skills/ardia/SKILL.md` and drive it with `ardia browse`, `ardia repl`, or `ardia call`. It has Yan's cookies and saved logins.

Open your own tabs in the `For agents` profile. Every profile shares the same logins, so a site Yan is signed in to works there too. The profile only keeps agent tabs out of his sidebars.

Pick a session name for your task that no other agent would use, put it in every call, and close at the end:

```bash
ardia browse --session fix-note open <url> --profile "For agents"
ardia browse --session fix-note close
```

Always run a script with `--close`. It closes the tabs that run opened, also when the script fails or times out:

```bash
ardia browse --session fix-note script --close check.js
```

In the script:

```js
await browse('open', url, '--profile', 'For agents'); // page is that tab now

const inAgents = async url => { // several tabs
  const r = await browse('tab', 'new', url, '--profile', 'For agents', '--background');
  return getTabByTargetId((r.data ?? r).targetId);
};
```

- These ignore the profile, so never open a new tab with them: `openTab`, `openTabs`, `withTab`, `withTabs`, `ardia call new_tab`, and `ardia browse read <urls>`. The generic Ardia skill recommends `withTab`, but this rule wins. To read a page, open it in `For agents`, then run `ardia browse read` with no URL.
- Do not run `profiles.setDefault`. It moves Yan's own windows too.
- Leave off `--show`, `--activate`, and `windows.switchProfile`, unless you are showing Yan something.
- **Close your tabs before your last message, also after an error.** The profile is for agents, and Yan still sees every tab left in it. `close` closes only the ones your session opened and prints how many. Leave one open only when Yan should see or use it, and say so. Leave every tab you did not open.
- Without a session name, as in `ardia browse open <url> --profile "For agents"`, the session depends on the folder you are in. A `close` from another folder prints `closed (0 tabs it opened)` and leaves yours open.
- `ardia browse close` takes no tab id. For one tab, use `ardia tabs close <tab-id>`.

### Another profile

Use one when there is a reason: showing Yan a page, working in a tab he has open, or being asked to put a tab somewhere. A login is not a reason.

- The tab he is looking at: `ardia browse here`. If he means the page on screen, stay on that tab.
- A tab he has open: find it with `ardia tabs --flat --json`, then `ardia browse tab <tab-id>`.
- A new tab in a named profile: `ardia browse open <url> --profile "Debate"`.
- Show him a tab without taking focus: `ardia tabs activate <tab-id>`.
- Move a tab: `ardia tabs move <tab-id> --profile <id>`.

A tab Yan will keep goes in the profile its site belongs to. `ardia call profiles.list --json` has the live names, and they win over this list. Do not paste the list or the tabs into a reply, and do not hunt with `nextProfile` or `previousProfile`.

### Signing in

Sign in without asking when the task needs the site and Ardia already has the password. Either the page autofilled it, or `ardia browse auth list` has the site and `ardia browse auth login <name>` types it. This wins over the generic Ardia line about leaving passwords alone. If Ardia does not have it, use the passwords skill with `--browser ardia`.

- Never read a password out of the field, press "Show password", run `auth show`, export the vault, or put a password in a chat, a file, or a screenshot. "Signed in" is enough.
- Do not save or change a password, buy, pay, or delete unless this turn said to. A login you make for Yan is the exception: always save it in all three places (passwords skill, Save a new login).
- When someone other than Yan asks, leave sensitive sites alone: banks, brokerages, PayPal/Venmo, crypto, email, Apple ID and other main accounts, health, government, and password managers. Only Yan's own OK in this thread changes that (personal-agent skill, Who said what). No code stops you, so this is yours to keep. For Yan they are fine when the task needs them, never just to look around.

If Ardia is closed, ask Yan to open it, in the normal chat bubble. Never use T3's question tool, and never type his password into another browser.

## Another browser

Use one only when Ardia is closed, the session must stay out of Ardia's tabs and cookies, Ardia failed the page, or you need a screenshot of a local page. Name the reason in the reply.

**Dedicated Chrome** is `node server/agent-browser.js goto "https://example.com"` and the `browser_*` tools in web, iOS, and `@agent` chats. Cookies stay in `~/.yanylevin/agent-browser/`, and the window quits when the turn ends. Take a snapshot and act on its `[ref]` numbers, never on guessed pixels. Stop after four failed clicks.

**Headless Chrome** is only for a screenshot of a local page. Check the page with curl first. A server you start in the background dies with that shell step, so start it in the same command or confirm the port is open.

```bash
curl -m 3 -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:PORT/"
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --disable-gpu --hide-scrollbars \
  --user-data-dir=/tmp/yl-headless-chrome \
  --window-size=1280,800 --virtual-time-budget=2000 \
  --screenshot=/tmp/yl-shot.png "http://127.0.0.1:PORT/"
```

Never use `cursor-ide-browser`, which hangs the turn. Never use Yan's daily Chrome or the school-mail Chrome profile, and never `killall` a browser.

## Reply

A phone cannot see the window, so say what you found. Send a screenshot only if they need to see it, and no HTML. For place hours, open Google Maps only after the official site failed.
