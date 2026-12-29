import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readAgentActions } from "./agent-actions.js";
import {
  addAccount,
  appleCsv,
  clearOutbox,
  fillAccount,
  generatePassword,
  importCsv,
  listAccounts,
  macPasswordNote,
  otpAccount,
  passwordActionSummary,
  passwordsDir,
  readPasswordAccess,
  seedPasswordActions,
  setMacPassword,
  sudoCommand,
  totpCode,
  unlockDialog,
} from "./passwords.js";
import { settingsSheet, sheetResult } from "./settings-sheet.js";

const CSV_HEADER = "Title,URL,Username,Password,Notes,OTPAuth";
const OTP = "otpauth://totp/GitHub:yan?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=GitHub";

/** Who asked depends on who runs this test. vault-access.test.js looks at that part. */
const withoutAsker = (summary) => summary.replace(/\. Asked by .*$/, "");

function vaultOpts(dir) {
  return { dir, backend: "file" };
}

async function writeCsv(dir, name, body) {
  const file = join(dir, name);
  await writeFile(file, body);
  return file;
}

test("totp matches the RFC 6238 SHA1 vector", () => {
  assert.equal(totpCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000), "287082");
  assert.equal(
    totpCode(
      "otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8",
      59_000
    ),
    "94287082"
  );
});

test("import, list, fill, and a second import", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-"));
  const opts = vaultOpts(dir);
  const first = await writeCsv(
    dir,
    "one.csv",
    [
      CSV_HEADER,
      `GitHub,https://github.com/login,yan,"sec,ret",remember,${OTP}`,
      "Old,https://old.example/login,yan,keep-me,,",
      "Same,https://same.example,yan,same-pass,,",
    ].join("\n")
  );

  const counts = await importCsv(first, opts);
  assert.deepEqual(counts, { added: 3, updated: 0, unchanged: 0 });
  await assert.rejects(() => stat(first));

  const listed = await listAccounts(opts);
  const blob = JSON.stringify(listed);
  assert.equal(listed.length, 3);
  assert.equal(listed.some((row) => "password" in row || "notes" in row || "otp" in row), false);
  assert.doesNotMatch(blob, /sec,ret/);
  assert.doesNotMatch(blob, /keep-me/);
  assert.doesNotMatch(blob, /GEZDGNBVGY3TQOJQ/);
  const github = listed.find((row) => row.title === "GitHub");
  assert.equal(github.username, "yan");
  assert.equal(github.url, "https://github.com/login");
  assert.equal(github.hasOtp, true);
  const queried = await listAccounts({ ...opts, query: "old.example" });
  assert.equal(queried.length, 1);
  assert.equal(queried[0].title, "Old");

  await assert.rejects(
    () => fillAccount({ ...opts, id: github.id, reason: "  ", browser: "ardia", ref: "e1" }),
    /reason/
  );
  assert.equal((await readPasswordAccess(opts)).length, 0);

  let typed = "";
  const filled = await fillAccount({
    ...opts,
    id: github.id,
    reason: "Sign in to GitHub to read the repo",
    browser: "ardia",
    ref: "e11",
    session: "yan-login",
    typePassword: async ({ secret }) => {
      typed = secret;
    },
  });
  assert.deepEqual(filled, { ok: true, filled: true });
  assert.equal(typed, "sec,ret");
  assert.equal(JSON.stringify(filled).includes("sec,ret"), false);
  const log = await readPasswordAccess(opts);
  assert.equal(log.length, 1);
  assert.equal(log[0].title, "GitHub");
  assert.equal(log[0].url, "https://github.com/login");
  assert.equal(log[0].username, "yan");
  assert.equal(log[0].reason, "Sign in to GitHub to read the repo");
  assert.equal(JSON.stringify(log).includes("sec,ret"), false);

  const code = await otpAccount({
    ...opts,
    id: github.id,
    reason: "GitHub 2FA",
    now: 59_000,
  });
  assert.equal(code.code, "287082");
  const afterOtp = await readPasswordAccess(opts);
  assert.equal(afterOtp[0].reason, "GitHub 2FA");
  assert.equal(JSON.stringify(afterOtp).includes("GEZDGNBVGY3TQOJQ"), false);

  const second = await writeCsv(
    dir,
    "two.csv",
    [
      CSV_HEADER,
      "GitHub,https://github.com/login,yan,secret-two,,",
      "New,https://new.example,yan,fresh,,",
      "Same,https://same.example,yan,same-pass,,",
    ].join("\n")
  );
  const again = await importCsv(second, opts);
  assert.equal(again.added, 1);
  assert.equal(again.updated, 1);
  assert.equal(again.unchanged, 1);
  const old = (await listAccounts(opts)).find((row) => row.title === "Old");
  assert.ok(old);
  let kept = "";
  await fillAccount({
    ...opts,
    id: old.id,
    reason: "Old site still there",
    browser: "chrome",
    ref: "4",
    typePassword: async ({ secret }) => {
      kept = secret;
    },
  });
  assert.equal(kept, "keep-me");
  let next = "";
  await fillAccount({
    ...opts,
    id: github.id,
    reason: "Updated GitHub password",
    browser: "ardia",
    ref: "e2",
    session: "yan-login",
    typePassword: async ({ secret }) => {
      next = secret;
    },
  });
  assert.equal(next, "secret-two");
});

test("a bad CSV is left on disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-bad-"));
  const file = await writeCsv(dir, "bad.csv", "name,value\nnope,x\n");
  await assert.rejects(() => importCsv(file, vaultOpts(dir)), /title column/);
  const still = await readFile(file, "utf8");
  assert.match(still, /nope/);
});

test("file backend cannot use the real directory", async () => {
  await assert.rejects(
    () => listAccounts({ dir: passwordsDir(), backend: "file" }),
    /real password directory/
  );
});

test("fill without a reason writes nothing from the CLI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-cli-"));
  const file = await writeCsv(
    dir,
    "cli.csv",
    `${CSV_HEADER}\nGitHub,https://github.com/login,yan,secret-one,,\n`
  );
  await importCsv(file, vaultOpts(dir));
  const id = (await listAccounts(vaultOpts(dir)))[0].id;
  const script = fileURLToPath(new URL("./passwords.js", import.meta.url));
  const child = spawn(process.execPath, [script, "fill", "--id", id, "--browser", "ardia", "--ref", "e1"], {
    env: { ...process.env, PASSWORDS_DIR: dir, PASSWORDS_BACKEND: "file" },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /reason/);
  assert.equal((await readPasswordAccess(vaultOpts(dir))).length, 0);
  const raw = await readFile(join(dir, "secrets", "yanylevin.passwords", id), "utf8");
  assert.equal(raw, "secret-one");
});

/** A stand-in `ardia` that records its arguments and stdin, then runs `body`. */
async function fakeArdia(dir, body) {
  const file = join(dir, "ardia");
  await writeFile(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args.txt"\ncat > "${dir}/stdin.txt"\n${body}\n`
  );
  await chmod(file, 0o755);
}

function runCli(dir, args) {
  const script = fileURLToPath(new URL("./passwords.js", import.meta.url));
  const child = spawn(process.execPath, [script, ...args], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      PASSWORDS_DIR: dir,
      PASSWORDS_BACKEND: "file",
    },
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
}

test("an Ardia fill runs in the session that opened the page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-session-"));
  const opts = vaultOpts(dir);
  const secret = 'se"cr\\et-one';
  const file = await writeCsv(
    dir,
    "session.csv",
    `${CSV_HEADER}\nGitHub,https://github.com/login,yan,"${secret.replaceAll('"', '""')}",,${OTP}\n`
  );
  await importCsv(file, opts);
  const id = (await listAccounts(opts))[0].id;
  await fakeArdia(dir, "echo filled");
  const target = ["--id", id, "--reason", "Sign in", "--browser", "ardia", "--ref", "e2"];

  for (const cmd of ["fill", "otp"]) {
    const missing = await runCli(dir, [cmd, ...target]);
    assert.notEqual(missing.code, 0);
    assert.match(missing.out, /Pass --session NAME/);
    const bad = await runCli(dir, [cmd, ...target, "--session", "two words"]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /session name/);
  }
  await assert.rejects(() => stat(join(dir, "args.txt")));
  assert.equal((await readPasswordAccess(opts)).length, 0);

  const filled = await runCli(dir, ["fill", ...target, "--session", "github-login"]);
  assert.deepEqual(filled, { code: 0, out: "filled\n" });
  assert.equal(await readFile(join(dir, "args.txt"), "utf8"), "browse\n--session\ngithub-login\nscript\n");
  const stdin = await readFile(join(dir, "stdin.txt"), "utf8");
  assert.ok(stdin.includes(`page.fill("@e2", ${JSON.stringify(secret)})`));

  const otp = await runCli(dir, ["otp", ...target, "--session", "github-login"]);
  assert.deepEqual(otp, { code: 0, out: "filled\n" });
  assert.match(await readFile(join(dir, "stdin.txt"), "utf8"), /page\.fill\("@e2", "\d{6}"\)/);
});

test("an Ardia error never repeats the secret", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-echo-"));
  const opts = vaultOpts(dir);
  const secret = 'se"cr\\et-one';
  const file = await writeCsv(
    dir,
    "echo.csv",
    `${CSV_HEADER}\nGitHub,https://github.com/login,yan,"${secret.replaceAll('"', '""')}",,\n`
  );
  await importCsv(file, opts);
  const id = (await listAccounts(opts))[0].id;
  await fakeArdia(dir, `cat "${dir}/stdin.txt" >&2\nexit 1`);
  const failed = await runCli(dir, [
    "fill", "--id", id, "--reason", "Sign in", "--browser", "ardia", "--ref", "e2", "--session", "github-login",
  ]);
  assert.notEqual(failed.code, 0);
  assert.match(failed.out, /\[redacted\]/);
  assert.doesNotMatch(failed.out, /et-one/);
});

test("unlock-dialog types into iPhone Mirroring only on its lock page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-mirror-"));
  const opts = { ...vaultOpts(dir), reason: "Open the phone", frontmostApp: async () => "iPhone Mirroring" };
  await setMacPassword("studio-secret", opts);
  let typed = "";
  await assert.rejects(
    () =>
      unlockDialog({
        ...opts,
        mirrorLock: async ({ secret } = {}) => {
          if (secret) typed = secret;
          throw new Error("iPhone Mirroring is not asking for the password");
        },
      }),
    /not asking/
  );
  assert.equal(typed, "");

  await unlockDialog({
    ...opts,
    mirrorLock: async ({ secret } = {}) => {
      if (secret) typed = secret;
    },
  });
  assert.equal(typed, "studio-secret");
});

test("unlock-dialog types only when Passwords or a system dialog is in front", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-mac-"));
  const opts = vaultOpts(dir);
  await setMacPassword("studio-secret", opts);
  let typed = "";
  await assert.rejects(
    () =>
      unlockDialog({
        ...opts,
        reason: "Read a code",
        frontmostApp: async () => "Safari",
        typePassword: async ({ secret }) => {
          typed = secret;
        },
      }),
    /in front/
  );
  assert.equal(typed, "");
  assert.equal((await readPasswordAccess(opts)).length, 0);

  const result = await unlockDialog({
    ...opts,
    reason: "Read the GitHub code in Passwords",
    frontmostApp: async () => "Passwords",
    typePassword: async ({ secret }) => {
      typed = secret;
    },
  });
  assert.deepEqual(result, { ok: true, typed: true });
  assert.equal(typed, "studio-secret");
  const log = await readPasswordAccess(opts);
  assert.equal(log[0].title, "Mac login");
  assert.equal(log[0].reason, "Read the GitHub code in Passwords");
  assert.equal(JSON.stringify(log).includes("studio-secret"), false);
});

/** A stand-in for System Events with one System Settings window. */
function fakeSettings({ sheet = null, path = "/System/Applications/System Settings.app", exists = true } = {}) {
  const state = { sheet, pressed: [], search: "" };
  const list = (items) => () => items;
  const element = (kids = {}) => ({
    uiElements: list(kids.uiElements || []),
    staticTexts: list((kids.texts || []).map((text) => ({ value: () => text }))),
    textFields: list(kids.fields || []),
    buttons: list(kids.buttons || []),
    subrole: () => kids.subrole || "",
  });
  const field = (subrole, name) => {
    let held = "";
    const one = { subrole: () => subrole };
    // JXA sets a value by assignment and reads it by call.
    Object.defineProperty(one, "value", {
      get: () => () => (subrole ? "•".repeat(held.length) : held),
      set: (text) => { held = text; state.filled = { name, text }; state.onFill?.(); },
    });
    return one;
  };
  const button = (name, y, act) => ({
    position: () => [502, y],
    actions: { byName: () => ({ perform: () => { state.pressed.push(name); act?.(); } }) },
  });
  const wrap = (content) => ({ sheets: () => [], uiElements: () => [content] });
  const build = {
    password: ({ who, accept = true, swapTo, closing }) => {
      state.onFill = swapTo && (() => { state.sheet = build[swapTo.kind](swapTo); });
      const fields = [field("", "username"), field("AXSecureTextField", "password")];
      return wrap(element({
        subrole: "AXHostingView",
        texts: [who, "Enter your password to continue with Privacy & Security."],
        fields,
        // Listed out of order, so the test sees that position decides.
        buttons: [button("Cancel", 997), button("Unlock", 961, () => {
          if (closing) state.sheet = { sheets: () => { throw new Error("Invalid index. (-1719)"); } };
          else if (accept) state.sheet = null;
        })],
      }));
    },
    touchId: ({ who, turns = true, ...rest }) => wrap(element({
      subrole: "AXHostingView",
      texts: [who, "Touch ID or enter your password to continue with Privacy & Security."],
      buttons: [button("Use Password", 953, () => { if (turns) state.sheet = build.password({ who, ...rest }); }), button("Cancel", 989)],
    })),
    wifi: () => wrap(element({
      subrole: "AXHostingView",
      texts: ["Enter the password for the network “Home”."],
      fields: [field("AXSecureTextField", "wifi")],
      buttons: [button("Join", 961), button("Cancel", 997)],
    })),
  };
  const searchBox = field("AXSearchField", "search");
  const window = {
    textFields: () => [searchBox],
    // The approval of a permission is a sheet on another sheet.
    sheets: () => (state.sheet ? [{ sheets: () => [state.sheet] }] : []),
  };
  if (sheet) state.sheet = build[sheet.kind](sheet);
  const events = {
    processes: { byName: () => ({ exists: () => exists, applicationFile: () => ({ posixPath: () => path }), windows: () => [window] }) },
  };
  return {
    state,
    open: async ({ expected = "", secret = "" } = {}) => sheetResult(settingsSheet(events, () => {}, expected, secret)),
  };
}

const WHO = "Allow “t3” to bypass system protections for all folders and data? Privacy & Security is trying to modify your system settings.";

async function unlockWith(settings, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-sheet-"));
  const opts = vaultOpts(dir);
  await setMacPassword("studio-secret", opts);
  const run = () =>
    unlockDialog({
      ...opts,
      reason: "Turn on Full Disk Access",
      frontmostApp: async () => "System Settings",
      sheet: settings.open,
      typePassword: async () => assert.fail("typed into whatever is in front"),
      ...extra,
    });
  return { dir, run, log: () => readPasswordAccess(opts) };
}

test("unlock-dialog fills the secure field of the System Settings sheet and submits it", async () => {
  for (const front of ["System Settings", "Messages"]) {
    const settings = fakeSettings({ sheet: { kind: "password", who: WHO } });
    const { run, log } = await unlockWith(settings, { frontmostApp: async () => front });
    assert.deepEqual(await run(), { ok: true, typed: true, sheet: WHO });
    assert.deepEqual(settings.state.filled, { name: "password", text: "studio-secret" });
    assert.deepEqual(settings.state.pressed, ["Unlock"]);
    const rows = await log();
    assert.equal(rows.length, 1);
    assert.match(rows[0].reason, /^Turn on Full Disk Access \(System Settings: Allow “t3”/);
    assert.equal(JSON.stringify(rows).includes("studio-secret"), false);
  }
});

test("unlock-dialog turns the Touch ID page to the password page first", async () => {
  const settings = fakeSettings({ sheet: { kind: "touchId", who: WHO } });
  const { run } = await unlockWith(settings);
  await run();
  assert.deepEqual(settings.state.pressed, ["Use Password", "Unlock"]);
  assert.equal(settings.state.filled.name, "password");

  const stuck = fakeSettings({ sheet: { kind: "touchId", who: WHO, turns: false } });
  const second = await unlockWith(stuck);
  await assert.rejects(second.run, /stayed on Touch ID.*Nothing was typed/);
  assert.equal(stuck.state.filled, undefined);
  assert.equal((await second.log()).length, 0);
});

test("unlock-dialog types nothing in System Settings without the macOS password sheet", async () => {
  const cases = [
    [fakeSettings(), /No macOS password dialog is open/],
    [fakeSettings({ exists: false }), /No macOS password dialog is open/],
    [fakeSettings({ sheet: { kind: "password", who: WHO }, path: "/Applications/System Settings.app" }), /No macOS password dialog is open/],
    [fakeSettings({ sheet: { kind: "wifi" } }), /not the macOS password sheet/],
  ];
  for (const [settings, said] of cases) {
    const { run, log } = await unlockWith(settings);
    await assert.rejects(run, said);
    assert.equal(settings.state.filled, undefined);
    assert.deepEqual(settings.state.pressed, []);
    assert.equal((await log()).length, 0);
  }
});

test("unlock-dialog stops when the sheet changes or does not accept the password", async () => {
  const settings = fakeSettings({ sheet: { kind: "password", who: WHO } });
  await assert.rejects(settings.open({ expected: "Another request is trying to do more.", secret: "studio-secret" }), /Another password sheet/);
  assert.equal(settings.state.filled, undefined);

  const swapped = fakeSettings({ sheet: { kind: "password", who: WHO, swapTo: { kind: "password", who: "Another request is trying to do more." } } });
  await assert.rejects((await unlockWith(swapped)).run, /nothing was submitted/);
  assert.deepEqual(swapped.state.pressed, []);

  const refused = fakeSettings({ sheet: { kind: "password", who: WHO, accept: false } });
  const { run } = await unlockWith(refused);
  await assert.rejects(run, (err) => /still open/.test(err.message) && !err.message.includes("studio-secret"));
  assert.deepEqual(refused.state.pressed, ["Unlock"]);
});

test("unlock-dialog reads a sheet that closes under it as closed", async () => {
  const settings = fakeSettings({ sheet: { kind: "password", who: WHO, closing: true } });
  const { run } = await unlockWith(settings);
  assert.deepEqual(await run(), { ok: true, typed: true, sheet: WHO });
});

test("unlock-dialog leaves the sheet alone after sudo refused the saved password", async () => {
  const settings = fakeSettings({ sheet: { kind: "password", who: WHO } });
  const { dir, run } = await unlockWith(settings);
  await writeFile(join(dir, "mac-password-rejected"), "");
  await assert.rejects(run, /set-mac/);
  assert.equal(settings.state.filled, undefined);
});

test("unlock-dialog still types into the dialogs that come to the front", async () => {
  for (const front of ["Passwords", "SecurityAgent", "AuthenticationServicesAgent", "coreauthUI"]) {
    let typed = "";
    const { run } = await unlockWith(
      { open: async () => assert.fail("looked at System Settings") },
      { frontmostApp: async () => front, typePassword: async ({ secret }) => { typed = secret; } }
    );
    assert.deepEqual(await run(), { ok: true, typed: true });
    assert.equal(typed, "studio-secret");
  }
});

test("unlock-dialog says what to do when macOS blocks System Events", async () => {
  const { run } = await unlockWith(fakeSettings(), {
    frontmostApp: async () => { throw new Error("execution error: AppleEvent timed out. (-1712)"); },
  });
  await assert.rejects(run, /Permission prompts/);
});

test("list says where the Mac password is, outside the JSON", async () => {
  assert.match(macPasswordNote("sudo", 0), /unlock-dialog/);
  assert.match(macPasswordNote("nothing-like-it", 0), /unlock-dialog/);
  assert.match(macPasswordNote("macOS", 3), /unlock-dialog/);
  assert.equal(macPasswordNote("github", 1), "");
  assert.equal(macPasswordNote("", 40), "");
});

test("password action copy names the account and leaves the secret out", () => {
  assert.equal(
    passwordActionSummary({
      title: "GitHub",
      username: "yan",
      reason: "Sign in to GitHub to read the repo",
      kind: "fill",
    }),
    "Filled the GitHub password for yan. Sign in to GitHub to read the repo"
  );
  assert.equal(
    passwordActionSummary({
      title: "GitHub",
      username: "yan",
      reason: "GitHub 2FA",
      kind: "otp",
    }),
    "Used a GitHub one-time code for yan. GitHub 2FA"
  );
  assert.equal(
    passwordActionSummary({
      title: "Mac login",
      reason: "Read the GitHub code in Passwords",
      kind: "unlock-dialog",
    }),
    "Typed the Mac login password. Read the GitHub code in Passwords"
  );
});

test("a password use is one agent action, including older access rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-action-"));
  const opts = vaultOpts(dir);
  const file = await writeCsv(
    dir,
    "actions.csv",
    `${CSV_HEADER}\nGitHub,https://github.com/login,yan,secret-one,,\n`
  );
  await importCsv(file, opts);
  const github = (await listAccounts(opts))[0];
  const actionsPath = join(dir, "actions.jsonl");
  await fillAccount({
    ...opts,
    id: github.id,
    reason: "Sign in to GitHub to read the repo",
    browser: "ardia",
    ref: "e11",
    session: "yan-login",
    agent: "nightly-actions",
    actionsPath,
    typePassword: async () => {},
  });
  const { entries } = await readAgentActions({ path: actionsPath, seed: false });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].agent, "nightly-actions");
  assert.equal(entries[0].agentName, "Nightly actions");
  assert.equal(entries[0].kind, "password");
  assert.equal(withoutAsker(entries[0].summary), "Filled the GitHub password for yan. Sign in to GitHub to read the repo");
  assert.equal(JSON.stringify(entries).includes("secret-one"), false);

  const seeded = join(dir, "seeded.jsonl");
  await seedPasswordActions({ path: seeded, ...opts });
  await seedPasswordActions({ path: seeded, ...opts });
  const again = await readAgentActions({ path: seeded, seed: false });
  assert.equal(again.entries.length, 1);
  assert.equal(again.entries[0].agent, "personal-agent");
  assert.equal(again.entries[0].agentName, "Personal agent");
  assert.equal(again.entries[0].summary, entries[0].summary);
});

test("the access reader drops a password field someone stuffed into the log", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-poison-"));
  const { appendFile, mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await appendFile(
    join(dir, "access.jsonl"),
    `${JSON.stringify({
      at: "2026-11-26T01:00:00.000Z",
      title: "GitHub",
      url: "https://github.com",
      username: "yan",
      reason: "test",
      password: "should-not-surface",
    })}\n`
  );
  const rows = await readPasswordAccess(vaultOpts(dir));
  assert.equal(rows.length, 1);
  assert.equal("password" in rows[0], false);
  assert.equal(JSON.stringify(rows).includes("should-not-surface"), false);
});

test("add keeps every login when several agents add at once, and never replaces one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "passwords-add-"));
  const names = Array.from({ length: 8 }, (_, i) => `site${i}`);
  await Promise.all(
    names.map((name) =>
      addAccount({ ...vaultOpts(dir), title: name, url: `https://${name}.example`, username: "yan", password: `pw-${name}` })
    )
  );
  const rows = await listAccounts(vaultOpts(dir));
  assert.equal(rows.length, 8);
  await assert.rejects(
    addAccount({ ...vaultOpts(dir), title: "again", url: "https://site0.example", username: "yan", password: "new" }),
    /already in the vault/
  );
  let typed = "";
  await fillAccount({
    ...vaultOpts(dir),
    id: rows[0].id,
    reason: "test",
    browser: "chrome",
    ref: "1",
    typePassword: async ({ secret }) => {
      typed = secret;
    },
  });
  assert.equal(typed, "pw-site0");
});

test("a login with no password says how it signs in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "passwords-signin-"));
  const entry = await addAccount({
    ...vaultOpts(dir),
    title: "Mail code site",
    url: "https://code.example",
    username: "yan",
    signIn: "Email code",
  });
  assert.equal(entry.signIn, "Email code");
  assert.equal((await listAccounts(vaultOpts(dir)))[0].signIn, "Email code");
  await assert.rejects(addAccount({ ...vaultOpts(dir), title: "x", url: "https://x.example", username: "yan" }), /password/);
});

test("the Passwords app CSV imports back unchanged, and clearing removes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "passwords-csv-"));
  const other = await mkdtemp(join(tmpdir(), "passwords-csv-in-"));
  const password = 'a,"b"c';
  const entry = await addAccount({ ...vaultOpts(dir), title: "Site", url: "https://s.example", username: "yan", password });
  const { file, count } = await appleCsv({ ...vaultOpts(dir), ids: [entry.id], reason: "test" });
  assert.equal(count, 1);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await importCsv(file, { ...vaultOpts(other), deleteFile: false }), { added: 1, updated: 0, unchanged: 0 });
  await clearOutbox(vaultOpts(dir));
  await assert.rejects(stat(file), /ENOENT/);
});

test("a generated password has every kind of character", () => {
  for (let i = 0; i < 50; i++) {
    const value = generatePassword();
    assert.equal(value.length, 20);
    assert.match(value, /[a-z]/);
    assert.match(value, /[A-Z]/);
    assert.match(value, /\d/);
    assert.match(value, /[!@#$%*-]/);
  }
  assert.match(generatePassword({ length: 12, symbols: "" }), /^[a-zA-Z0-9]{12}$/);
});

const MAC_SECRET = "studio-secret-9";

/** A vault with a Mac password, and a stand-in `sudo` that takes only `right` and notes every call. */
async function fakeSudo(right = MAC_SECRET) {
  const dir = await mkdtemp(join(tmpdir(), "yl-passwords-sudo-"));
  await setMacPassword(MAC_SECRET, vaultOpts(dir));
  const sudo = join(dir, "sudo");
  await writeFile(
    sudo,
    `#!/bin/sh
echo "$*" >> "${dir}/calls.txt"
env >> "${dir}/env.txt"
case "$1" in
  -k) rm -f "${dir}/ticket" ;;
  -S) IFS= read -r line
      if [ "$line" = "${right}" ]; then touch "${dir}/ticket"; exit 0; fi
      if IFS= read -r line; then echo asked twice >> "${dir}/calls.txt"; fi
      echo "sudo: 1 incorrect password attempt" >&2; exit 1 ;;
  -n) [ -f "${dir}/ticket" ] || { echo "sudo: a password is required" >&2; exit 1; }
      shift 2; exec "$@" ;;
esac
`
  );
  await chmod(sudo, 0o755);
  const calls = async () => (await readFile(join(dir, "calls.txt"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  return { dir, sudo, calls };
}

function sudoCli({ dir, sudo }, args, input = "") {
  const script = fileURLToPath(new URL("./passwords.js", import.meta.url));
  const child = spawn(process.execPath, [script, "sudo", ...args], {
    env: { ...process.env, PASSWORDS_DIR: dir, PASSWORDS_BACKEND: "file", PASSWORDS_SUDO: sudo },
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  child.stdin.end(input);
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
}

test("sudo runs one command, and only sudo's stdin ever has the password", async () => {
  const fake = await fakeSudo();
  const ran = await sudoCli(fake, ["--reason", "Read a log", "--", "/bin/echo", "two words", "--reason"]);
  assert.deepEqual(ran, { code: 0, out: "two words --reason\n" });
  assert.deepEqual(await fake.calls(), ["-k", "-S -p  -v", "-n -- /bin/echo two words --reason", "-k"]);
  // The command gets the caller's input, and the password is not in it.
  assert.deepEqual(await sudoCli(fake, ["--reason", "Copy", "--", "/bin/cat"], "from the caller"), { code: 0, out: "from the caller" });
  assert.equal((await sudoCli(fake, ["--reason", "Fail", "--", "/bin/expr", "1", "+"])).code, 2);

  const log = await readPasswordAccess(vaultOpts(fake.dir));
  assert.equal(log.length, 3);
  const row = log.find((one) => one.reason === "Read a log");
  assert.equal(row.kind, "sudo");
  assert.equal(row.command, "/bin/echo 'two words' --reason");
  assert.equal(withoutAsker(passwordActionSummary(row)), "Ran as administrator: /bin/echo 'two words' --reason. Read a log");
  for (const name of await readdir(fake.dir)) {
    if (name === "secrets" || name === "sudo" || name === "inbox") continue;
    assert.equal((await readFile(join(fake.dir, name), "utf8")).includes(MAC_SECRET), false, name);
  }
});

test("a wrong Mac password is tried once, then not again until a new one is saved", async () => {
  const fake = await fakeSudo("the-new-one");
  const args = ["--reason", "Test", "--", "/usr/bin/true"];
  const first = await sudoCli(fake, args);
  assert.equal(first.code, 1);
  assert.match(first.out, /tried once/);
  assert.equal(first.out.includes(MAC_SECRET), false);
  const second = await sudoCli(fake, args);
  assert.match(second.out, /not tried again/);
  assert.deepEqual(await fake.calls(), ["-k", "-S -p  -v", "-k"]);
  await setMacPassword("the-new-one", vaultOpts(fake.dir));
  assert.equal((await sudoCli(fake, args)).code, 0);
});

test("sudo refuses a missing reason, a shell, the sudo settings, and a password in the command", async () => {
  const fake = await fakeSudo();
  const opts = { ...vaultOpts(fake.dir), sudo: fake.sudo, reason: "Test" };
  const refused = [
    [{ reason: " ", command: ["/usr/bin/true"] }, /reason/],
    [{ command: [] }, /command is required/],
    [{ command: ["true"] }, /full path/],
    [{ command: ["/bin/sh", "-c", "id"] }, /can run anything/],
    [{ command: ["/usr/bin/sudo", "-s"] }, /can run anything/],
    [{ command: ["/usr/bin/python3.12", "x.py"] }, /can run anything/],
    [{ command: ["/bin/cp", "x", "/etc/sudoers.d/x"] }, /sudo settings/],
    [{ command: ["/bin/cp", "x", "/etc/pam.d/sudo_local"] }, /sudo settings/],
    [{ command: ["/bin/echo", MAC_SECRET] }, /password in it/],
    [{ command: ["/usr/bin/true"], sudo: "" }, /stand-in/],
  ];
  for (const [extra, message] of refused) await assert.rejects(sudoCommand({ ...opts, ...extra }), message);
  assert.deepEqual(await fake.calls(), []);
  assert.equal((await readPasswordAccess(opts)).length, 0);
});
