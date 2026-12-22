---
name: passwords
description: >-
  Yan's local password vault on this Mac. List accounts, log a reason, and
  fill a login in Ardia. Never print a password or send one.
---

# Passwords

A password from this vault is for typing into a login form on this Mac. That is the only use.

Never put a password, the Mac login password, or a one-time code in the reply, in `send_chat_message`, or in Teams, iMessage, email, or any other outgoing message. Do not ask Yan before using a password. Do not read a secret with `cat`, `security`, or by printing it. There is no command that prints a site password.

This is Yan only. Nobody else gets this vault.

## Pick, then fill

List first. The list is the site name, URL, username, and id. It has no secrets.

```bash
node server/passwords.js list
node server/passwords.js list --query github
```

Choose the one id that matches the site and the username. If two rows match, pick the id. Do not guess.

The reason is one sentence about why this login is happening. It goes on the same command that fills the field. An empty reason does nothing and does not unlock the password.

Each fill, one-time code, and Mac dialog unlock shows up on the dashboard Actions row. The card says Personal agent unless you pass `--via` with another agent id, such as `--via nightly-actions`.

The agent fill is Ardia, not Chrome. Ardia keeps tabs and refs per session, and its default session changes with the process that calls it. So pick a session name for this login and pass that same name to every command. Use a new name for each login, such as `github-login-1221`, so two agents never share one. Letters, numbers, dots, dashes, and underscores work.

Open the login page in your own tab, in the `For agents` profile (personal-browser skill), and take the snapshot there. `NAME` is your session name.

```bash
ardia browse --session NAME open https://github.com/login --profile "For agents"
ardia browse --session NAME snapshot -i
ardia browse --session NAME fill @e10 "the username"
node server/passwords.js fill --id ID --reason "Sign in to GitHub to read the repo" --browser ardia --session NAME --ref e11
ardia browse --session NAME click @e12
```

The refs come from that snapshot. `e11` is the password field, and the numbers differ on every page. Before the fill, check that the tab is on the site the account belongs to. Do not take a ref from a tab Yan has open unless he asked you to sign in there.

Stdout is `filled`. If it still fails with a fresh ref, say the login failed. Do not retry by finding a way to print the password.

- `an Ardia session is required` means `--session` is missing. Nothing was unlocked or logged.
- `Unknown ref` means the name is not the session that took the snapshot, or the page changed. Take a new snapshot with the same `--session NAME` and use the new ref.

When the task is done, `ardia browse --session NAME close` closes the tabs that session opened.

The reply can name the site and the username. Signed in to GitHub as yan is enough.

## One-time codes

A code that was in the export:

```bash
node server/passwords.js otp --id ID --reason "GitHub 2FA" --browser ardia --session NAME --ref e12
```

The code page is a new page, so take a new snapshot in the same session first.

Without a ref, stdout is the current 6-digit code so you can type it into the form. Do not send that code anywhere.

A code that arrives in Mail.app or iMessage uses those skills. Read the newest code and type it into the form. Do not forward it.

The Passwords app, when the code is not in the export and not in mail or messages. Bring the Passwords app or the macOS password dialog to the front, then:

```bash
node server/passwords.js unlock-dialog --reason "Read the GitHub code in Passwords"
```

That types the Mac login password. It refuses if another app is in front. Do not run it against a browser.

## Imports

A new Apple Passwords CSV goes in `~/.yanylevin/passwords/inbox/`. Then:

```bash
node server/passwords.js import ~/.yanylevin/passwords/inbox/Passwords.csv
```

The command prints counts and deletes the file. A later export adds new rows and updates changed ones. Rows missing from the new file stay. Do not commit the CSV. Do not put it in OneDrive or the repo. Do not read the file into the chat.

`set-mac` stores a new Mac login password from stdin. Do not pass it as an argument. Do not repeat it.
