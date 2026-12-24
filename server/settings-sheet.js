/**
 * The password sheet inside System Settings, such as the one that approves
 * Full Disk Access. passwords.js fills it for `unlock-dialog`.
 *
 * It is a sheet of System Settings itself, so "System Settings is in front"
 * says nothing about where typed keys go. This finds the exact field through
 * Accessibility, and that works with another app in front too.
 */

import { spawn } from "node:child_process";

/**
 * Runs inside osascript, and in the tests with a stand-in for System Events, so
 * it can use nothing from this file.
 *
 * With no secret it only confirms the sheet, and turns its Touch ID page to the
 * password page. With one it confirms the sheet again, fills, and submits.
 * @returns {{ text?: string, problem?: "none"|"other"|"changed"|"no-field"|"unfilled"|"open" }}
 */
export function settingsSheet(events, wait, expected, secret) {
  /** The words, the secure field and the main button, or null when this is not macOS asking for the password. */
  function read(sheet) {
    const inside = sheet.uiElements();
    if (inside.length !== 1 || inside[0].subrole() !== "AXHostingView") return null;
    const words = inside[0].staticTexts().map((one) => String(one.value()));
    const asks = words.find((one) => /^(Touch ID or enter|Enter) your password to continue with ./.test(one));
    const who = words.find((one) => / is trying to ./.test(one));
    // The buttons have no names. The main one is on top, and Cancel is below it.
    const buttons = inside[0].buttons().map((one) => ({ one, at: one.position() }));
    buttons.sort((a, b) => a.at[1] - b.at[1]);
    if (!asks || !who || buttons.length !== 2) return null;
    if (buttons[0].at[0] !== buttons[1].at[0] || buttons[0].at[1] === buttons[1].at[1]) return null;
    const fields = inside[0].textFields();
    const secure = fields.filter((one) => one.subrole() === "AXSecureTextField");
    const touchId = asks.startsWith("Touch ID");
    if (touchId ? fields.length : secure.length !== 1 || fields.length > 2) return null;
    return { text: who, touchId, field: secure[0], main: buttons[0].one };
  }

  function look() {
    const app = events.processes.byName("System Settings");
    // By its place on the sealed system disk, because any app can take the name and the bundle id.
    if (!app.exists() || app.applicationFile().posixPath() !== "/System/Applications/System Settings.app") return { problem: "none" };
    let other = false;
    for (const window of app.windows()) {
      let sheet = null;
      let page = null;
      try {
        for (let next = window.sheets(); next.length; next = sheet.sheets()) sheet = next[0];
        if (!sheet) continue;
        page = read(sheet);
      } catch {
        // It closed or changed while it was being read.
      }
      if (page) return page;
      other = true;
    }
    return { problem: other ? "other" : "none" };
  }

  const press = (button) => button.actions.byName("AXPress").perform();

  let page = look();
  // The sheet takes a moment to slide in.
  for (let i = 0; i < 8 && page.problem; i++) {
    wait(0.25);
    page = look();
  }
  if (page.problem) return { problem: page.problem };
  const text = page.text;
  if (expected && text !== expected) return { problem: "changed" };
  if (page.touchId) {
    press(page.main);
    for (let i = 0; i < 20 && (page.problem || page.touchId); i++) {
      wait(0.25);
      page = look();
    }
    if (page.problem || page.touchId) return { problem: "no-field" };
    if (page.text !== text) return { problem: "changed" };
  }
  if (!secret) return { text };

  page.field.value = secret;
  wait(0.3);
  // The field reads back as dots, one for each character. The button is found by its place, so the sheet has to be the same one still.
  if (String(page.field.value() || "").length !== secret.length || look().text !== text) return { problem: "unfilled" };
  press(page.main);
  // Twice in a row, because one failed read does not mean that it closed.
  for (let i = 0, gone = 0; i < 32; i++) {
    wait(0.25);
    gone = look().text === text ? 0 : gone + 1;
    if (gone === 2) return { text };
  }
  return { problem: "open" };
}

const NOTHING = "Nothing was typed.";
const PROBLEMS = {
  none: `No macOS password dialog is open. ${NOTHING} Do the step that asks for the password again. For a dialog of its own or the Passwords app, bring it to the front. Then run unlock-dialog again.`,
  other: `System Settings has a sheet open that is not the macOS password sheet. ${NOTHING} Look at the screen and finish that sheet first. If it does ask for the Mac password, macOS changed how it looks, and server/settings-sheet.js needs the new layout.`,
  changed: `Another password sheet took the place of the first one. ${NOTHING} Read what it asks for, and run unlock-dialog again if your task opened it.`,
  "no-field": `The sheet stayed on Touch ID after "Use Password" was pressed. ${NOTHING} Look at the screen and run unlock-dialog again.`,
  unfilled: "The password field did not take the password, or the sheet changed, so nothing was submitted. Close the sheet, open it again, and run unlock-dialog again.",
  open: "The password was entered once, and the sheet is still open. Do not enter it again yet. Run a harmless root command, /usr/bin/true, with the sudo command. If that works, the saved password is right, so look at the screen to see what the sheet wants.",
};

/** The script goes in on stdin, because arguments show in the process list. */
function runScript(source) {
  return new Promise((done, reject) => {
    const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-"], { timeout: 45_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) done(out);
      else reject(new Error(err.trim() || "System Events did not answer"));
    });
    child.stdin.end(source);
  });
}

/**
 * Confirm the open sheet, or with a secret fill and submit it.
 * @param {{ expected?: string, secret?: string }} [opts]
 * @returns {Promise<{ text: string }>} what the sheet asks to allow
 */
export async function defaultSheet({ expected = "", secret = "" } = {}) {
  const values = [expected, secret].map((one) => JSON.stringify(one)).join(", ");
  const out = await runScript(
    `JSON.stringify((${settingsSheet})(Application("System Events"), delay, ${values}));\n`
  );
  return sheetResult(JSON.parse(out));
}

export function sheetResult(result) {
  if (!result.problem) return result;
  throw new Error(PROBLEMS[result.problem] || result.problem);
}
