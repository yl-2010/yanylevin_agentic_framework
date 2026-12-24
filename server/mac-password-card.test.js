import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { asksForMacPassword, cardHookOutput, quotesVaultError } from "./mac-password-card.js";

const HOOK = fileURLToPath(new URL("./mac-password-card.js", import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), "mac-password-card-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

const call = (tool_input) => ({ hook_event_name: "PreToolUse", tool_name: "mcp__t3-code__request_secret", tool_input });
const HERE = { mac: () => "studio", saved: () => true, rejected: () => false };
const BOOK = { ...HERE, mac: () => "book" };
const denied = (input, checks = HERE) => cardHookOutput(call(input), checks)?.hookSpecificOutput.permissionDecision === "deny";
const card = (label, reason = "To finish the task", more = {}) => ({ label, reason, ...more });

describe("a card for this Mac's password", () => {
  it("is refused with a reason that explains it away", () => {
    const cards = [
      card("Mac Studio login password", "Mac password, to delete the last 4 old files", { delivery: "file" }),
      card(
        "Mac Studio login password",
        "macOS wants an administrator to approve the access you asked to restore for the T3 server. The dialog open on the Mac Studio now is for Full Disk Access. I will use the password only in System Settings, then delete the file. If you are at the Mac, you can use Touch ID on that dialog and dismiss this card."
      ),
      card(
        "Mac Studio login password (last one)",
        "For the pane you just said yes to: System & App Protection Override, for the agents' T3 server. I deleted the first password file after Full Disk Access. This one is used once, in the dialog open on the Mac Studio, and then deleted."
      ),
      card("Password", "Mac password, to delete the last 4 old files"),
    ];
    for (const input of cards) assert.equal(denied(input), true, input.label);
  });

  it("is refused however it is worded", () => {
    for (const label of [
      "Mac password",
      "sudo password",
      "sudo",
      "Yan’s Mac password",
      "macOS administrator password",
      "Mac Studio administrator (sudo) password",
      "Password for the Mac Studio",
      "Admin password for this Mac",
      `Login password for user ${userInfo().username} on the Mac Studio`,
      "sudo password for installing the driver",
      "Your computer password",
      "Mac Studio login",
      "System Settings password",
      "Password for the macOS dialog",
      "Password to approve Full Disk Access",
      "Mac Studio administrator credentials",
    ]) {
      assert.equal(denied(card(label)), true, label);
    }
    assert.equal(denied(card("Administrator password", "System Settings wants an administrator")), true);
    assert.equal(denied(card("Administrator password", "macOS wants an administrator")), true);
    assert.equal(denied(card("Password", "Run sudo pmset for the overnight render")), true);
    assert.equal(denied(card("Password", "The Full Disk Access sheet is open")), true);
    assert.equal(denied(card("Mac password", "To finish", { value: "" })), true);
    assert.equal(denied(card("Password for the installer", "It asks", { placeholder: "Your Mac login password" })), true);
    assert.equal(denied(card("Mac Studio password", "So the MacBook Pro can connect to it")), true);
  });

  it("is refused when one field of the card asks for it", () => {
    const fields = (...rows) => ({ fields: rows, delivery: "file" });
    assert.equal(denied(card("Install", "Needs both", fields({ name: "code", label: "Code" }, { name: "pw", label: "Mac password" }))), true);
    assert.equal(denied(card("Install", "Needs it", fields({ name: "macPassword", label: "Password" }))), true);
    assert.equal(denied(card("Mac Studio password", "Needs it", fields({ name: "password", label: "Password" }))), true);
    assert.equal(
      denied(card("Zoom login", "To sign in after the sudo step", fields({ name: "email", label: "Email" }, { name: "password", label: "Password" }))),
      false
    );
  });
});

describe("on the MacBook", () => {
  it("a card for its own password is refused", () => {
    for (const label of [
      "MacBook Pro login password",
      "MacBook password",
      "Yan’s MacBook password",
      "Password for the MacBook Pro",
      "MacBook login",
      "Mac password",
      "sudo password",
      "Admin password for this Mac",
    ]) {
      assert.equal(denied(card(label), BOOK), true, label);
    }
    assert.equal(denied(card("Administrator password", "The MacBook wants an administrator"), BOOK), true);
    assert.equal(denied(card("MacBook Pro password", "So it can connect to the Mac Studio"), BOOK), true);
    assert.equal(denied(card("MacBook Pro password"), { ...BOOK, saved: () => false }), false);
    assert.equal(denied(card("MacBook Pro password"), { ...BOOK, rejected: () => true }), false);
  });

  it("the Mac Studio is another machine", () => {
    for (const [label, reason] of [
      ["Mac Studio login password", "To install it there"],
      ["sudo password", "To run it on the Mac Studio"],
      ["Mac mini login password", "To turn on sharing"],
      ["Apple ID password", "The MacBook asks for it"],
    ]) {
      assert.equal(denied(card(label, reason), BOOK), false, label);
    }
  });
});

describe("every other card goes through", () => {
  it("codes, websites, Apple ID and API keys", () => {
    for (const [label, reason] of [
      ["One-time code", "GitHub sent a code to your phone"],
      ["Mac Studio one-time code", "Apple sent a code to approve this Mac"],
      ["GitHub password", "Sign in to GitHub on the Mac Studio"],
      ["GitHub password for the Mac Studio", "Not in the vault"],
      ["Password", "Sign in to Canvas on this Mac"],
      ["Password", "Sign in to github.com, then run sudo"],
      ["WordPress admin password", "The site's administrator page"],
      ["MySQL root password", "To add a table on the Mac Studio"],
      ["Router admin password", "To open the port for the Mac Studio"],
      ["Apple ID password", "macOS wants it in System Settings"],
      ["Apple ID password (not the Mac password)", "System Settings asks"],
      ["iCloud password", "The Mac Studio is signed out"],
      ["LM Studio API key", "For the server on the Mac Studio"],
      ["OpenAI API key", "Save it with sudo tee"],
      ["Mac App Store password", "To buy the app"],
      ["Wi-Fi password", "The Mac Studio lost the network"],
      ["Wi-Fi password", "System Settings asks for it"],
      ["Screen Time passcode", "System Settings on the Mac Studio wants it"],
    ]) {
      assert.equal(denied(card(label, reason)), false, `${label}: ${reason}`);
    }
  });

  it("another machine's password", () => {
    for (const [label, reason] of [
      ["MacBook Pro password", "To install it there"],
      ["MacBook Pro sudo password", "To install it there"],
      ["Mac password", "For sudo on the MacBook Pro"],
      ["Mac mini login password", "To turn on sharing"],
      ["iMac password", "To turn on sharing"],
      ["Alex's Mac password", "To turn on sharing"],
      ["sudo password for alex@box", "Install nginx"],
      ["sudo password on prod", "Install nginx"],
      ["sudo password", "Install nginx on the VPS"],
      ["sudo password", "Install nginx on the prod server"],
      ["sudo password", "Install nginx on 203.0.113.9"],
    ]) {
      assert.equal(denied(card(label, reason)), false, `${label}: ${reason}`);
    }
  });

  it("a value the agent already has, which opens no card", () => {
    assert.equal(asksForMacPassword(card("Mac password", "Pass it on", { value: "x" })), false);
  });

  it("a Mac password the vault cannot supply", () => {
    const mac = card("Mac Studio login password");
    assert.equal(denied(mac, { ...HERE, rejected: () => true }), false);
    assert.equal(denied(mac, { ...HERE, saved: () => false }), false);
    for (const reason of [
      "sudo refused the saved Mac password. It was tried once. It has to be saved again with set-mac",
      "The vault answered: no Mac login password stored",
      'Vault error: "osascript is not allowed to send keystrokes"',
      "unlock-dialog failed with `osascript is not allowed to send keystrokes`",
      'passwords.js returned an error: "some message added later"',
    ]) {
      assert.equal(denied(card("Mac Studio login password", reason)), false, reason);
    }
    for (const reason of [
      "The vault has no entry for it",
      "The vault does not cover System Settings",
      "I ran list and the vault returned nothing",
      "unlock-dialog only types into the Passwords app",
    ]) {
      assert.equal(quotesVaultError(reason), false, reason);
      assert.equal(denied(card("Mac Studio login password", reason)), true, reason);
    }
  });

  it("input it does not understand", () => {
    for (const input of [undefined, null, "Mac password", 7, [], {}, { label: 7, reason: {}, fields: "x" }, { label: "Install", fields: [null, 3] }]) {
      assert.equal(cardHookOutput(call(input), HERE), null);
    }
    assert.equal(cardHookOutput(null, HERE), null);
    assert.equal(cardHookOutput({ ...call(card("Mac password")), tool_name: "Bash" }, HERE), null);
  });
});

describe("the hook as a command", () => {
  const run = (input, dir = DIR) => spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env: { ...process.env, PASSWORDS_DIR: dir } });

  it("prints nothing and exits 0 for broken input", () => {
    for (const input of ["", "not json", "null", '{"tool_input":']) {
      const { status, stdout, stderr } = run(input);
      assert.deepEqual([status, stdout, stderr], [0, "", ""], input);
    }
  });

  it("never prints a value", () => {
    const { stdout, stderr } = run(JSON.stringify(call(card("Mac password", "Pass it on", { value: "s3cret-value" }))));
    assert.equal(stdout + stderr, "");
  });

  it("reads the marker that passwords.js leaves", () => {
    const dir = mkdtempSync(join(DIR, "vault-"));
    writeFileSync(join(dir, "mac-password-rejected"), "2026-12-24\n");
    assert.equal(run(JSON.stringify(call(card("Mac password"))), dir).stdout, "");
  });
});
