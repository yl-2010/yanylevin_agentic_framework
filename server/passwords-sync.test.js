import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import {
  addAccount,
  applyChanges,
  editAccount,
  fillAccount,
  importCsv,
  keychainValue,
  listAccounts,
  listHistory,
  removeAccount,
  restoreHistory,
  setMacPassword,
  sudoCommand,
  unlockDialog,
  vaultVersions,
} from "./passwords.js";
import {
  authorizedLine,
  compareVersions,
  finishInterrupted,
  lineChannel,
  pair,
  prepare,
  sshArgs,
  sshProblem,
  syncClient,
  syncServer,
  syncStatus,
} from "./passwords-sync.js";
import { isSyncJob } from "./vault-access.js";

const ROOT = mkdtempSync(join(tmpdir(), "vault-sync-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const SSH_KEY = `ssh-ed25519 ${"A".repeat(68)}`;

let made = 0;
function vault(computerName) {
  const dir = join(ROOT, `v${++made}`);
  mkdirSync(dir);
  return { dir, backend: "file", computerName, logAction: false };
}

/** Two paired vaults: the Studio's and the MacBook's. */
async function twoMacs() {
  const studio = vault("Test Studio");
  const book = vault("Test MacBook");
  const [a, b] = [await prepare(studio), await prepare(book)];
  await pair({ ...studio, peerName: "Test MacBook", peerKey: b.key, sshKey: SSH_KEY, authorizedKeys: join(studio.dir, "authorized_keys") });
  await pair({ ...book, peerName: "Test Studio", peerKey: a.key, host: "studio.local", hostKey: SSH_KEY, user: "yan" });
  return { studio, book };
}

/** One sync over two pipes. `cut` ends the connection after that many lines from the Studio. */
async function sync(studio, book, { cut = Infinity, seen, check } = {}) {
  const up = new PassThrough();
  const down = new PassThrough();
  const client = lineChannel(down, up);
  const server = lineChannel(up, down);
  const send = server.send;
  let lines = 0;
  server.send = async (line) => {
    seen?.push(line);
    if (++lines > cut) {
      up.end();
      down.end();
      return;
    }
    await send(line);
  };
  const clientSend = client.send;
  client.send = (line) => (seen?.push(line), clientSend(line));
  const [there, here] = await Promise.allSettled([
    syncServer(server, studio).finally(() => down.end()),
    syncClient(client, { ...book, check }).finally(() => up.end()),
  ]);
  return { there, here };
}

async function synced(studio, book, opts) {
  const { there, here } = await sync(studio, book, opts);
  if (there.reason) throw there.reason;
  if (here.reason) throw here.reason;
  return here.value;
}

const add = (mac, title, password, more = {}) =>
  addAccount({ ...mac, title, url: `https://${title.toLowerCase()}.example`, username: "yan", password, ...more });
const importRow = async (mac, row) => {
  const file = join(mac.dir, "in.csv");
  writeFileSync(file, `Title,URL,Username,Password,Notes,OTPAuth\n${row}\n`);
  await importCsv(file, mac);
};
async function passwordOf(mac, id) {
  let typed = "";
  await fillAccount({ ...mac, id, reason: "test", browser: "chrome", ref: "1", typePassword: async ({ secret }) => (typed = secret) });
  return typed;
}
const names = async (mac) => (await listAccounts(mac)).map((row) => row.title);
/** Everything a vault holds, so that two can be compared and a refused sync can be shown to change nothing. */
function contents(mac) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[path.slice(mac.dir.length)] = readFileSync(path, "utf8");
    }
  };
  walk(join(mac.dir, "secrets"));
  for (const own of Object.keys(out)) if (/passwords\.(?:sync|mac)\//.test(own)) delete out[own];
  out.index = existsSync(join(mac.dir, "index.json")) ? JSON.parse(readFileSync(join(mac.dir, "index.json"), "utf8")).sort((a, b) => (a.id < b.id ? -1 : 1)) : null;
  return out;
}

describe("two vaults", () => {
  it("fills an empty one, with codes and notes, and deletes nothing", async () => {
    const { studio, book } = await twoMacs();
    await importRow(studio, 'GitHub,https://github.com,yan,"pä""ss","line 1\nline 2",otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ');
    await add(studio, "Alpha", "one");
    for (let i = 0; i < 25; i++) await add(studio, `Site${i}`, `p${i}`);
    const result = await synced(studio, book, { check: true });
    assert.equal(result.received, 27);
    assert.deepEqual(result.check, { here: 27, there: 27, same: 27, differ: [] });
    assert.deepEqual(contents(book), contents(studio));
    assert.deepEqual((await synced(studio, book)).received, 0);
  });

  it("carries additions, edits and removals both ways", async () => {
    const { studio, book } = await twoMacs();
    const a = await add(studio, "Alpha", "a1");
    const b = await add(book, "Beta", "b1");
    await synced(studio, book);
    assert.deepEqual(await names(studio), ["Alpha", "Beta"]);
    assert.deepEqual(await names(book), ["Alpha", "Beta"]);

    await editAccount({ ...book, id: a.id, password: "a2" });
    await editAccount({ ...studio, id: b.id, password: "b2" });
    await synced(studio, book);
    assert.equal(await passwordOf(studio, a.id), "a2");
    assert.equal(await passwordOf(book, b.id), "b2");

    await removeAccount({ ...book, id: a.id, reason: "test" });
    await removeAccount({ ...studio, id: b.id, reason: "test" });
    await synced(studio, book);
    assert.deepEqual([await names(studio), await names(book)], [[], []]);
    assert.deepEqual(contents(studio), contents(book));

    await add(book, "Alpha", "a3");
    await synced(studio, book);
    assert.equal(await passwordOf(studio, a.id), "a3");
  });

  it("lets the newest change win and keeps the older value", async () => {
    const { studio, book } = await twoMacs();
    const { id } = await add(studio, "Alpha", "start");
    await synced(studio, book);
    await editAccount({ ...studio, id, password: "older" });
    await new Promise((done) => setTimeout(done, 5));
    await editAccount({ ...book, id, password: "newer" });
    await synced(studio, book, { check: true });
    assert.equal(await passwordOf(studio, id), "newer");
    assert.equal(await passwordOf(book, id), "newer");
    const lost = (await listHistory(studio)).find((row) => row.why === "conflict");
    assert.equal(lost.id, id);
    assert.equal((await syncStatus(studio)).kept, 1);
    await restoreHistory({ ...studio, name: lost.name });
    await synced(studio, book);
    assert.equal(await passwordOf(book, id), "older");
  });

  it("lets a later edit win over a removal, and a later removal over an edit", async () => {
    const { studio, book } = await twoMacs();
    const a = await add(studio, "Alpha", "a");
    const b = await add(studio, "Beta", "b");
    await synced(studio, book);
    await removeAccount({ ...studio, id: a.id, reason: "test" });
    await editAccount({ ...studio, id: b.id, password: "b2" });
    await new Promise((done) => setTimeout(done, 5));
    await editAccount({ ...book, id: a.id, password: "a2" });
    await removeAccount({ ...book, id: b.id, reason: "test" });
    await synced(studio, book);
    for (const mac of [studio, book]) assert.deepEqual(await names(mac), ["Alpha"]);
    assert.equal(await passwordOf(studio, a.id), "a2");
    assert.equal((await listHistory(studio)).some((row) => row.id === b.id && row.why === "conflict"), true);
  });

  it("shows what waits while the other Mac is away", async () => {
    const { studio, book } = await twoMacs();
    await add(studio, "Alpha", "a");
    await synced(studio, book);
    assert.equal((await syncStatus(book)).waiting, 0);
    await add(book, "Beta", "b");
    const status = await syncStatus(book);
    assert.deepEqual([status.waiting, status.peer, status.logins], [1, "Test Studio", 2]);
    await synced(studio, book);
    assert.equal((await syncStatus(book)).waiting, 0);
  });
});

describe("a time in the future, from a clock that was wrong", () => {
  const start = async () => {
    const { studio, book } = await twoMacs();
    const { id } = await add(studio, "Alpha", "a");
    const index = join(studio.dir, "index.json");
    const rows = JSON.parse(readFileSync(index, "utf8"));
    writeFileSync(index, JSON.stringify(rows.map((row) => ({ ...row, updatedAt: "2099-01-01T00:00:00.000Z" }))));
    return { studio, book, id };
  };
  const latest = async (mac) => Math.max(...Object.values(await vaultVersions(mac)).map((one) => Date.parse(one.at)));

  it("is replaced after a sync, so the newest edit wins again on both Macs", async () => {
    const { studio, book, id } = await start();
    await synced(studio, book);
    for (const mac of [studio, book]) assert.ok((await latest(mac)) < Date.now() + 1000);
    await editAccount({ ...book, id, password: "older-1" });
    await editAccount({ ...book, id, password: "older-2" });
    await new Promise((done) => setTimeout(done, 5));
    await editAccount({ ...studio, id, password: "newest" });
    assert.deepEqual((await synced(studio, book, { check: true })).check.differ, []);
    for (const mac of [studio, book]) assert.equal(await passwordOf(mac, id), "newest");
  });

  it("does not bring a removed login back, or remove one that was added again", async () => {
    const { studio, book, id } = await start();
    await synced(studio, book, { check: true });
    await removeAccount({ ...studio, id, reason: "test" });
    writeFileSync(join(studio.dir, "removed.json"), JSON.stringify({ [id]: "2099-01-01T00:00:00.000Z" }));
    await synced(studio, book);
    for (const mac of [studio, book]) assert.deepEqual([await names(mac), (await latest(mac)) < Date.now() + 1000], [[], true]);
    writeFileSync(join(studio.dir, "removed.json"), JSON.stringify({ [id]: "2099-01-01T00:00:00.000Z" }));
    await add(studio, "Alpha", "again");
    for (let i = 0; i < 2; i++) await synced(studio, book);
    for (const mac of [studio, book]) assert.equal(await passwordOf(mac, id), "again");
    assert.deepEqual((await syncStatus(book)).waiting, 0);
  });
});

describe("a vault that is lost, locked or damaged", () => {
  const start = async () => {
    const macs = await twoMacs();
    const { id } = await add(macs.studio, "Alpha", "a");
    await add(macs.studio, "Beta", "b");
    await synced(macs.studio, macs.book);
    return { ...macs, id };
  };

  it("is filled again when its index and logins are gone", async () => {
    const { studio, book } = await start();
    const before = contents(studio);
    rmSync(join(book.dir, "index.json"));
    rmSync(join(book.dir, "secrets", "yanylevin.passwords"), { recursive: true });
    await synced(studio, book);
    assert.deepEqual(contents(studio), before);
    assert.deepEqual(contents(book), before);
  });

  for (const [side, other] of [["book", "studio"], ["studio", "book"]]) {
    it(`changes nothing when the ${side} cannot be read`, async () => {
      const macs = await start();
      await add(macs[other], "Gamma", "g");
      const before = contents(macs[other]);
      const index = join(macs[side].dir, "index.json");
      const good = readFileSync(index, "utf8");
      for (const bad of ["{", "{}"]) {
        writeFileSync(index, bad);
        const { there, here } = await sync(macs.studio, macs.book);
        assert.equal(there.status === "rejected" || here.status === "rejected", true);
        assert.deepEqual(contents(macs[other]), before);
        assert.equal(readFileSync(index, "utf8"), bad);
      }
      writeFileSync(index, good);
      const secrets = join(macs[side].dir, "secrets", "yanylevin.passwords");
      await editAccount({ ...macs[side], id: macs.id, password: "a2" });
      chmodSync(secrets, 0o000);
      const { there, here } = await sync(macs.studio, macs.book);
      chmodSync(secrets, 0o700);
      assert.equal(there.status === "rejected" || here.status === "rejected", true);
      assert.equal(await passwordOf(macs[other], macs.id), "a");
      await synced(macs.studio, macs.book);
      assert.equal(await passwordOf(macs[other], macs.id), "a2");
    });
  }

  it("does not send a login whose password is missing", async () => {
    const { studio, book, id } = await start();
    await editAccount({ ...book, id, password: "a2" });
    rmSync(join(book.dir, "secrets", "yanylevin.passwords", id));
    const result = await synced(studio, book);
    assert.deepEqual(result.incomplete, [{ id, title: "Alpha" }]);
    assert.equal(await passwordOf(studio, id), "a");
    assert.equal((await syncStatus(book)).waiting, 1);
  });

  it("does not spread the loss of a password or a code when the login is edited", async () => {
    for (const lost of ["yanylevin.passwords", "yanylevin.passwords.otp"]) {
      const { studio, book } = await twoMacs();
      await importRow(studio, "Alpha,https://alpha.example,yan,a,,GEZDGNBVGY3TQOJQ");
      await importRow(studio, "Codes,https://codes.example,yan,,,GEZDGNBVGY3TQOJQ");
      assert.deepEqual((await synced(studio, book)).incomplete, []);
      const before = contents(studio);
      const [{ id }] = await listAccounts(book);
      rmSync(join(book.dir, "secrets", lost, id));
      await editAccount({ ...book, id, title: "Renamed" });
      assert.deepEqual((await synced(studio, book)).incomplete, [{ id, title: "Renamed" }]);
      assert.deepEqual(contents(studio), before);
    }
  });
});

describe("an interrupted sync", () => {
  it("leaves both whole at every point where the connection can end, and the next one finishes", async () => {
    for (const cut of [0, 1, 2]) {
      const { studio, book } = await twoMacs();
      await add(studio, "Alpha", "a");
      await add(book, "Beta", "b");
      const { here } = await sync(studio, book, { cut });
      assert.equal(here.status, "rejected", `cut ${cut}`);
      for (const mac of [studio, book]) for (const row of await listAccounts(mac)) assert.ok(await passwordOf(mac, row.id));
      await synced(studio, book, { check: true });
      assert.deepEqual(contents(studio), contents(book));
      assert.deepEqual(await names(book), ["Alpha", "Beta"]);
    }
  });

  it("is finished from the saved, sealed changes when this Mac stopped in the middle", async () => {
    const { studio, book } = await twoMacs();
    const ids = [];
    for (let i = 0; i < 15; i++) ids.push((await add(studio, `Site${i}`, `first-${i}`)).id);
    await synced(studio, book);
    for (const id of ids) await editAccount({ ...studio, id, password: `second-${id}` });
    // One password that cannot be written stops it after the others.
    const stuck = join(book.dir, "secrets", "yanylevin.passwords", ids[14]);
    chmodSync(stuck, 0o400);
    const { here } = await sync(studio, book);
    assert.equal(here.status, "rejected");
    const [saved] = readdirSync(join(book.dir, "sync")).filter((name) => name.startsWith("incoming-"));
    assert.ok(saved);
    assert.doesNotMatch(readFileSync(join(book.dir, "sync", saved), "latin1"), /second-/);
    assert.equal((await syncStatus(book)).unfinished, 1);
    chmodSync(stuck, 0o600);
    await finishInterrupted(book);
    for (const id of ids) assert.equal(await passwordOf(book, id), `second-${id}`);
    assert.equal((await syncStatus(book)).unfinished, 0);
    // The copy from before the change is the whole old one, not a half changed one.
    const old = (await listHistory(book)).find((row) => row.id === ids[14]);
    await restoreHistory({ ...book, name: old.name });
    assert.equal(await passwordOf(book, ids[14]), "first-14");
  });

  it("finishes a removal that was stopped halfway", async () => {
    const { studio, book } = await twoMacs();
    const { id } = await add(studio, "Alpha", "a");
    await synced(studio, book);
    writeFileSync(join(book.dir, "removed.json"), JSON.stringify({ [id]: new Date(Date.now() + 5).toISOString() }));
    await synced(studio, book);
    assert.deepEqual([await names(studio), await names(book)], [[], []]);
  });

  it("does not undo a change made here in the meantime", async () => {
    const { studio, book } = await twoMacs();
    const { id } = await add(studio, "Alpha", "a");
    await synced(studio, book);
    const [record] = JSON.parse(readFileSync(join(studio.dir, "index.json"), "utf8"));
    await editAccount({ ...book, id, password: "mine" });
    const late = { ...record, updatedAt: record.updatedAt, password: "late", otp: "", notes: "", signIn: "" };
    delete late.hasOtp;
    assert.equal(await applyChanges({ records: [late] }, book), 0);
    assert.equal(await passwordOf(book, id), "mine");
  });
});

describe("the wrong Mac", () => {
  it("gets nothing and changes nothing, on either side", async () => {
    const one = await twoMacs();
    const two = await twoMacs();
    await add(one.studio, "Alpha", "studio-secret");
    await add(two.book, "Beta", "stranger-secret");
    const before = [contents(one.studio), contents(two.book)];
    const seen = [];
    const { there, here } = await sync(one.studio, two.book, { seen });
    assert.equal(there.reason.kind, "wrong-mac");
    assert.equal(here.reason.kind, "wrong-mac");
    assert.deepEqual([contents(one.studio), contents(two.book)], before);
    // Before a side has proved itself, it hears a random number and nothing else.
    assert.equal(seen.filter((line) => line.startsWith("{")).length, 2);
  });

  it("sees no login on the way", async () => {
    const { studio, book } = await twoMacs();
    await add(studio, "Alpha", "studio-secret");
    const seen = [];
    await synced(studio, book, { seen });
    const all = seen.map((line) => line + Buffer.from(line, "base64").toString("latin1")).join("\n");
    assert.doesNotMatch(all, /studio-secret|alpha\.example/i);
  });

  it("is refused when it plays an old sync again", async () => {
    const { studio, book } = await twoMacs();
    await add(studio, "Alpha", "a");
    const lines = [];
    const up = new PassThrough();
    const down = new PassThrough();
    const client = lineChannel(down, up);
    const send = client.send;
    client.send = (line) => (lines.push(line), send(line));
    await Promise.all([syncServer(lineChannel(up, down), studio), syncClient(client, book)]);
    const again = new PassThrough();
    const out = new PassThrough();
    for (const line of lines) again.write(`${line}\n`);
    again.end();
    await assert.rejects(syncServer(lineChannel(again, out), studio), { kind: "wrong-mac" });
  });

  it("does not sync while the clocks are far apart, or while it is paused there", async () => {
    const { studio, book } = await twoMacs();
    await add(studio, "Alpha", "a");
    writeFileSync(join(studio.dir, "sync", "paused"), "");
    assert.equal((await sync(studio, book)).here.reason.kind, "paused");
    rmSync(join(studio.dir, "sync", "paused"));
    for (const minutes of [10, -10]) {
      const { here } = await sync(studio, { ...book, clock: () => Date.now() + minutes * 60_000 });
      assert.equal(here.reason.kind, "clock");
    }
    assert.deepEqual(await names(book), []);
    await synced(studio, book);
    assert.deepEqual(await names(book), ["Alpha"]);
  });
});

describe("each Mac's own password", () => {
  const typed = async (mac) => {
    let secret = "";
    await unlockDialog({ ...mac, reason: "test", frontmostApp: async () => "Passwords", typePassword: async (one) => (secret = one.secret) });
    return secret;
  };

  it("comes from the vault login with this Mac's name, and set-mac updates the copy on the other Mac", async () => {
    const { studio, book } = await twoMacs();
    await setMacPassword("studio-1", studio);
    await importRow(studio, `Test MacBook,,${userInfo().username},book-1,,`);
    // The Passwords app keeps a FileVault recovery key under the Mac's name too.
    await importRow(studio, "Test Studio,,SERIAL123 1700000000,RECOVERY-KEY,,");
    await importRow(studio, "Test MacBook,,SERIAL456 1700000000,RECOVERY-KEY,,");
    await synced(studio, book);
    assert.deepEqual([await typed(studio), await typed(book)], ["studio-1", "book-1"]);
    const id = (title) => async (mac) => (await listAccounts(mac)).find((row) => row.title === title && row.username === userInfo().username).id;
    assert.equal(await passwordOf(book, await id("Test Studio")(book)), "studio-1");

    await setMacPassword("book-2", book);
    await setMacPassword("studio-2", studio);
    await synced(studio, book);
    assert.equal(await passwordOf(studio, await id("Test MacBook")(studio)), "book-2");
    assert.equal(await passwordOf(book, await id("Test Studio")(book)), "studio-2");
    assert.deepEqual([await typed(studio), await typed(book)], ["studio-2", "book-2"]);

    // The marker for a refused password stays with its own Mac, and a new password from the other one clears it.
    writeFileSync(join(book.dir, "mac-password-rejected"), "x");
    await synced(studio, book);
    assert.equal(existsSync(join(studio.dir, "mac-password-rejected")), false);
    await assert.rejects(sudoCommand({ ...book, sudo: "/usr/bin/false", reason: "test", command: ["/usr/bin/true"] }), /refused/);
    await editAccount({ ...studio, id: await id("Test MacBook")(studio), password: "book-3" });
    await synced(studio, book);
    assert.equal(existsSync(join(book.dir, "mac-password-rejected")), false);
    assert.equal(await typed(book), "book-3");
    for (const row of await listAccounts(book)) if (row.username.startsWith("SERIAL")) assert.equal(await passwordOf(book, row.id), "RECOVERY-KEY");
    // Removing the login does not take sudo away.
    await removeAccount({ ...studio, id: await id("Test MacBook")(studio), reason: "test" });
    await synced(studio, book);
    assert.equal(await typed(book), "book-3");
  });


  it("is put in the vault as a login when the Macs are paired, next to a recovery key of the same name", async () => {
    const studio = vault("Test Studio");
    await setMacPassword("studio-1", { ...studio, computerName: "" });
    await importRow(studio, "Test Studio,,SERIAL123 1700000000,RECOVERY-KEY,,");
    const { key } = await prepare(vault("Test MacBook"));
    await prepare(studio);
    for (let i = 0; i < 2; i++) {
      await pair({ ...studio, peerName: "x", peerKey: key, sshKey: SSH_KEY, authorizedKeys: join(studio.dir, "authorized_keys") });
    }
    const rows = await listAccounts(studio);
    assert.deepEqual(rows.map((row) => row.title), ["Test Studio", "Test Studio"]);
    for (const row of rows) assert.equal(await passwordOf(studio, row.id), row.username === userInfo().username ? "studio-1" : "RECOVERY-KEY");
  });
});

describe("an import", () => {
  it("keeps the older value of a login it changes", async () => {
    const mac = vault("Test Studio");
    const { id } = await add(mac, "Alpha", "old");
    await importRow(mac, "Alpha,https://alpha.example,yan,new,,");
    assert.equal(await passwordOf(mac, id), "new");
    const [kept] = await listHistory(mac);
    await restoreHistory({ ...mac, name: kept.name });
    assert.equal(await passwordOf(mac, id), "old");
  });

  it("says when a login has only a code, until it gets a password", async () => {
    const mac = vault("Test Studio");
    await importRow(mac, "Alpha,https://alpha.example,yan,,,GEZDGNBVGY3TQOJQ");
    const [{ id, signIn }] = await listAccounts(mac);
    assert.match(signIn, /one-time code/);
    await editAccount({ ...mac, id, password: "a" });
    assert.equal((await listAccounts(mac))[0].signIn, undefined);
  });
});

describe("the parts around it", () => {
  it("compares versions", () => {
    const v = (at, gone) => (gone ? { at, gone } : { at });
    assert.deepEqual(compareVersions({ a: v("2"), b: v("1"), c: v("1"), e: v("1") }, { a: v("1"), b: v("2"), d: v("1"), e: v("1", true) }), {
      give: ["a", "c"],
      take: ["b", "e", "d"],
    });
    assert.deepEqual(compareVersions({}, {}), { give: [], take: [] });
  });

  it("gives the SSH key one command, from home networks only", () => {
    const line = authorizedLine(SSH_KEY, "/v/serve.sock");
    assert.match(line, /^restrict,from="10\.0\.0\.0\/8,172\.16\.0\.0\/12,192\.168\.0\.0\/16",command="\/usr\/bin\/nc -U \/v\/serve\.sock" ssh-ed25519 /);
    assert.throws(() => authorizedLine('x" ssh-ed25519', "/s"));
    const args = sshArgs({ user: "yan", host: "studio.local" }, { dir: "/v" }).join(" ");
    for (const part of ["StrictHostKeyChecking=yes", "UserKnownHostsFile=/v/sync/known_hosts", "HostKeyAlias=yanylevin-passwords-sync"]) assert.ok(args.includes(part));
  });

  it("keeps the other lines of authorized_keys and replaces its own", async () => {
    const studio = vault("Test Studio");
    const { key } = await prepare(vault("Test MacBook"));
    await prepare(studio);
    const file = join(studio.dir, "authorized_keys");
    writeFileSync(file, "ssh-ed25519 OTHER someone\n");
    for (let i = 0; i < 2; i++) await pair({ ...studio, peerName: "x", peerKey: key, sshKey: SSH_KEY, authorizedKeys: file });
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(lines[0], "ssh-ed25519 OTHER someone");
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("tells away from the wrong Mac", () => {
    assert.equal(sshProblem(255, "ssh: Could not resolve hostname x", "x").kind, "away");
    assert.equal(sshProblem(255, "Host key verification failed.", "x").kind, "wrong-mac");
    assert.equal(sshProblem(255, "yan@x: Permission denied (publickey).", "x").kind, "setup");
    assert.equal(sshProblem(1, "", "x").kind, "setup");
  });

  it("reads what the keychain prints", () => {
    assert.equal(keychainValue('keychain: "x"\npassword: "a"b"\n'), 'a"b');
    assert.equal(keychainValue('password: 0x6C310A6C32  "l1\\012l2"\n'), "l1\nl2");
    assert.equal(keychainValue('password: "0x41"\n'), "0x41");
    assert.equal(keychainValue("password: \n"), "");
    assert.throws(() => keychainValue("no"));
  });

  it("lets only launchd's own job past the vault's check", () => {
    const script = new URL("./passwords-sync.js", import.meta.url).pathname;
    const list = "PID\tStatus\tLabel\n50\t0\tcom.yanylevin.passwords-sync\n51\t0\tcom.yanylevin.passwords-sync-serve.96852391-514F-431C-9C7B-D53143F32E89\n52\t0\tcom.other\n";
    const job = (pid, ...args) => isSyncJob(list, { pid, argv: ["node", ...args], options: "" });
    assert.equal(job(50, script, "run"), true);
    assert.equal(job(51, script, "serve"), true);
    assert.equal(job(52, script, "run"), false);
    assert.equal(job(53, script, "run"), false);
    assert.equal(job(50, script, "status"), false);
    assert.equal(isSyncJob(list, { pid: 50, argv: ["node", script, "run"], options: "--import=/x.mjs" }), false);
    assert.equal(job(50, script.replace("passwords-sync", "passwords"), "run"), false);
  });

  it("has nothing in its own files that is a password", async () => {
    const { studio, book } = await twoMacs();
    const { id } = await add(studio, "Alpha", "studio-secret");
    await synced(studio, book);
    await editAccount({ ...book, id, password: "other-secret" });
    await synced(studio, book);
    await vaultVersions(studio);
    for (const mac of [studio, book]) {
      for (const dir of ["sync", "history", "."]) {
        const path = join(mac.dir, dir);
        for (const name of existsSync(path) ? readdirSync(path) : []) {
          const file = join(path, name);
          if (!statSync(file).isFile()) continue;
          assert.doesNotMatch(readFileSync(file, "latin1"), /studio-secret|other-secret/, file);
          if (dir !== ".") assert.equal(statSync(file).mode & 0o077, 0, file);
        }
      }
    }
  });
});
