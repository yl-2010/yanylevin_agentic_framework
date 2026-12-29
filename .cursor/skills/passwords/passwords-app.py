#!/usr/bin/env python3
"""Put one login from the vault into the Mac's Passwords app, through its window.

    passwords-app.py new --id ID --reason "why"      add it
    passwords-app.py unlock --reason "why"           open and unlock the app
    passwords-app.py change --id ID --reason "why"   replace the password of the entry that is selected in the app

--dry-run fills the form, checks it, and cancels. The password is never printed.
The app shows it in plain text while its field has focus and in the whole edit form.
"""

import argparse, csv, json, re, subprocess, sys, time
from pathlib import Path

VAULT = Path(__file__).resolve().parents[3] / "server/passwords.js"
OUTBOX = Path.home() / ".yanylevin/passwords/outbox/Passwords.csv"


def vault(*args):
    r = subprocess.run(["node", str(VAULT), *args], text=True, capture_output=True)
    if r.returncode:
        sys.exit(r.stderr.strip())


def osa(script):
    """Its errors can quote the script, so they are not shown."""
    r = subprocess.run(["osascript", "-"], input=script, text=True, capture_output=True)
    return r.stdout.strip() if r.returncode == 0 else None


def cua(tool, **args):
    pid = int(subprocess.run(["pgrep", "-x", "Passwords"], text=True, capture_output=True).stdout or 0)
    payload = json.dumps({"pid": pid, "session": "passwords-app", **args})
    r = subprocess.run(["ardia", "computer", tool], input=payload, text=True, capture_output=True)
    try:
        return json.loads(r.stdout)
    except ValueError:
        return {}


def main_window():
    return next((w["window_id"] for w in cua("list_windows").get("windows", []) if w["title"]), None)


def read(window):
    d = cua("get_window_state", window_id=window, include_screenshot=False, max_elements=60)
    return d.get("snapshot_id"), d.get("tree_markdown", "")


def unlock(reason):
    subprocess.run(["open", "-a", "Passwords"])
    time.sleep(2)
    if "Is Locked" not in read(main_window())[1]:
        return
    # A window that waited a while has no focus in its password field. A new one does.
    cua("invoke_menu", window_id=main_window(), path=["File", "Close"])
    time.sleep(1)
    subprocess.run(["open", "-a", "Passwords"])
    time.sleep(2)
    window = main_window()
    snapshot, tree = read(window)
    button = re.search(r"\[(\d+)\] AXButton \(Use Password", tree)
    if button:
        cua("click", window_id=window, element_token=f"{snapshot}:{button[1]}")
        time.sleep(1.5)
    ready = osa('tell application "System Events" to tell process "Passwords" to return (frontmost and role of (value of attribute "AXFocusedUIElement") is "AXTextField")')
    if ready != "true":
        sys.exit("the Passwords app is locked and its password field did not get focus. Run this again")
    vault("unlock-dialog", "--reason", reason)
    osa('tell application "System Events" to tell process "Passwords"\nif frontmost then key code 36\nend tell')
    time.sleep(3)
    if "Is Locked" in read(window)[1]:
        sys.exit("the Passwords app is still locked")


def form(windows=None):
    """The New Password sheet: each field's window, token, and value."""
    for window in windows or [w["window_id"] for w in cua("list_windows").get("windows", []) if not w["title"]]:
        snapshot, tree = read(window)
        if "id=PasswordTextField" in tree:
            rows = re.findall(r'\[(\d+)\] AX(?:TextField|Button)[^\n]*?(?: = "(.*)")?(?: \([^\n]*\))? \[id=(\w+)', tree)
            return {name: (window, f"{snapshot}:{n}", value) for n, value, name in rows}
    return {}


def new(row, dry_run):
    cua("invoke_menu", window_id=main_window(), path=["File", "New Password…"])
    time.sleep(1.5)

    opened = form()
    if not opened:
        sys.exit("the New Password form did not open")
    sheet = [opened["TitleField"][0]]

    def act(tool, field, **args):
        window, token, _ = form(sheet)[field]
        cua(tool, window_id=window, element_token=token, **args)

    for field, column in [("TitleField", "Title"), ("UserNameTextField", "Username"), ("WebsiteTextField", "URL")]:
        act("set_value", field, value=row[column])
    # The password field takes text and shows it only while it has focus.
    act("press_key", "UserNameTextField", key="tab")
    act("set_value", "PasswordTextField", value=row["Password"])
    act("press_key", "UserNameTextField", key="tab")
    now = form(sheet)
    ok = all(now[f][2] == row[c] for f, c in [("UserNameTextField", "Username"), ("WebsiteTextField", "URL"), ("PasswordTextField", "Password")])
    act("click", "SaveButton" if ok and not dry_run else "CancelButton")
    time.sleep(2)
    if form():
        sys.exit("the form is still open. Look at what the app says")
    return ok


def change(row, dry_run):
    q = lambda s: '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return osa(f'''
tell application "Passwords" to activate
delay 1
tell application "System Events" to tell process "Passwords"
 set bar to toolbar 1 of window 1
 click (first button of bar whose description is "Edit")
 delay 1.5
 set ok to false
 try
  repeat with part in UI elements of UI element 1 of group 1 of window 1
   if exists scroll area 1 of part then
    repeat with box in groups of scroll area 1 of part
     repeat with one in text fields of box
      set i to value of attribute "AXIdentifier" of one
      if i is "UserNameField" then set who to value of one
      if i is "PasswordField" then set f to contents of one
     end repeat
    end repeat
   end if
  end repeat
  if who is {q(row["Username"])} then
   set focused of f to true
   delay 0.5
   if frontmost and focused of f then
    keystroke "a" using command down
    keystroke {q(row["Password"])}
    delay 0.5
    considering case
     set ok to (value of f is {q(row["Password"])})
    end considering
   end if
  end if
 end try
 if ok and {"false" if dry_run else "true"} then
  click (first button of bar whose description is "Save")
 else
  click (first button of bar whose description is "Cancel")
  delay 1
  if exists sheet 1 of window 1 then click (first button of sheet 1 of window 1 whose description is "Discard Changes")
 end if
 delay 1
 return ok
end tell''') == "true"


p = argparse.ArgumentParser()
p.add_argument("command", choices=["unlock", "new", "change"])
p.add_argument("--id")
p.add_argument("--reason", required=True)
p.add_argument("--dry-run", action="store_true")
a = p.parse_args()
if a.command != "unlock" and not a.id:
    p.error("--id is required")
if a.command != "change":
    unlock(a.reason)
elif "Is Locked" in read(main_window())[1]:
    sys.exit("unlock the app and select the entry first")
if a.command == "unlock":
    sys.exit(print("open"))
try:
    vault("apple-csv", "--ids", a.id, "--reason", a.reason)
    with OUTBOX.open(newline="") as f:
        login = next(csv.DictReader(f))
finally:
    vault("clear-outbox")
if not (new if a.command == "new" else change)(login, a.dry_run):
    sys.exit("the form did not take the login, so it was cancelled. For change, check that the selected entry has the same username. Then run this again")
print("filled and cancelled" if a.dry_run else "saved in the Passwords app")
