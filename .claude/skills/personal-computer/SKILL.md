---
name: personal-computer
description: Work in a Mac app by clicking and typing, including an existing Office file. Use only for a step no other skill can do. Websites are personal-browser.
---

# Mac apps

Any agent with a shell works in an app with `ardia computer`. An agent that has the `cua_*` tools can use those, and they run the same driver. Use the driver for normal app work, and keep System Events for the macOS prompts it refuses to click. Do not move the real mouse, and do not run `server/computer-use.js`, which is off.

Use the app's own skill first. Teams, iMessage, Mail, OneNote, Calendar, Home, and Canvas have commands. The driver is for what a command cannot do: a Teams image, a OneNote change, or an existing Word, Excel, or PowerPoint file. A file for iMessage or Teams goes out as a yanylevin.com link. Attach it in the app only when they asked for the file to go through that app.

A website starts in Ardia (personal-browser skill).

**Who.** All of Yan's own agents, on both Macs and with the same full access: his Personal Agent chats, agents in any T3 Code or T3 server, terminal agents in any project, their subagents, and server jobs. That covers apps, the buttons on system prompts, System Settings, and the browser. A Yan chat is a signed-in app or site chat as `you@example.com`, or his own `@agent` message. A router does not drive apps.

- In a Yan chat, do the task. Do not stop to ask about sending, paying, installing, or a delete he can undo.
- Stay in one app, and do not take over the display. Never `killall` a browser.
- Never wipe macOS system files (`/System` and the like) or download or open a zip bomb.
- A phone cannot see the Studio, so say what happened. In a group chat, do not paste what was on a private screen.

## Commands

Pick a short session name for your task that no other agent would use, and put it in every call. This edits a text file in TextEdit. `P`, `W`, and `SNAPSHOT:N` stand for values the earlier calls print:

```bash
pgrep -lx TextEdit   # a line here means the app is already open
ardia computer launch_app '{"bundle_id":"com.apple.TextEdit","urls":["file:///full/path/note.txt"],"session":"fix-note"}'
ardia computer list_windows '{"pid":P}'
ardia computer get_window_state '{"pid":P,"window_id":W,"session":"fix-note","include_screenshot":false}'
ardia computer click '{"pid":P,"window_id":W,"session":"fix-note","element_token":"SNAPSHOT:N"}'
ardia computer type_text '{"pid":P,"window_id":W,"session":"fix-note","element_token":"SNAPSHOT:N","text":"Hello"}'
ardia computer press_key '{"pid":P,"window_id":W,"session":"fix-note","key":"cmd+s"}'
ardia computer end_session '{"session":"fix-note"}'
```

- `launch_app` opens the app in the background and prints `P`. `list_windows` prints `W`.
- **Close what you opened, also after an error.** If the app was already open, Yan or another agent may be using it. Work in your own window, close only that window with its close button, and never quit the app. If you opened the app, quit it before you end the session: `ardia computer invoke_menu '{"pid":P,"window_id":W,"session":"fix-note","path":["TextEdit","Quit TextEdit"]}'` Then check with `pgrep` that it is gone, because a question about saving keeps it open.
- A token is the `snapshot_id`, a colon, and the number in front of the element. Take a new snapshot before you act on a token, because each one you take makes your older tokens for that window stale. `"query":"Save"` prints only the matching rows.
- To see the window, such as an image in a chat, put `"include_accessibility_tree":false,"screenshot_out_file":"/full/path/window.png"` in `get_window_state` and read that file. Your tokens stay valid.
- **The session name is required for tokens.** Without it, a snapshot ends with its own call, and the next click fails with `stale_element_token`.
- `end_session` uses the name up. To work in an app again after it, pick a new name.
- **The name also gives you your own cursor.** Yan sees it move, in a color that depends on the name, and the name shows under it at first. It stays for about 15 seconds after an action. Without a name, a cursor shows only during the call. The cursors are on by default. Do not turn them off, hide them, or restyle them.
- `effect: unverifiable` is normal for a click. Take a new snapshot to see what happened before you click again.
- When you know the next steps, send them in one call. Each step takes a token from your last snapshot, and `observe` prints what changed: `ardia computer run_steps '{"pid":P,"window_id":W,"session":"fix-note","steps":[{"type_text":{"element_token":"SNAPSHOT:N","text":"Hello"}},{"press_key":{"key":"cmd+s"}}],"observe":{}}'`
- `press_key` takes one letter, digit, or named key such as `return` or `f5`, with `"modifiers":["cmd","shift"]` or as `cmd+s`. The key for `*` is `"key":"8","modifiers":["shift"]`. To enter a character as text, use `type_text`.
- A double click is `click` with `"count":2`. `hover` shows controls that appear only under the pointer.
- A right click is `click` with `"button":"right"`. The driver refuses it in the background when the menu would raise the window. Look for the same command in the menu bar with `invoke_menu` first. `"delivery_mode":"foreground"` brings the window to the front and can move Yan's real mouse, so use it only when nothing else works.
- Pass `'{}'` to a command that needs no arguments, such as `ardia computer list_apps '{}'`. Without it, the command can wait for stdin forever.
- The driver is a LaunchAgent, `com.trycua.cua-driver`, that restarts itself. If a command says its daemon is not running, wait 10 seconds and run it again. If it still fails, see that row in `docs/STARTUP.md`.
- A screen saver can look like a locked screen, and `caffeinate -u` does not end it. Press Shift once with `osascript -e 'tell application "System Events" to key code 56'`, and look at a new screenshot before you report a locked screen.
- If the shell does not find `ardia`, run `~/.local/bin/ardia`. Use `ardia computer`, not plain `cua-driver`.
- `ardia computer describe click` prints the arguments of a command. The cua-driver skill has the rest.

