/**
 * Keeps the password vault (passwords.js) the same on Yan's two Macs.
 *
 * The MacBook's launchd job runs `run` every minute, after a change, and at
 * login. It connects to the Studio over SSH with a key that can do one thing:
 * reach a socket in the Studio's vault folder. launchd starts `serve` there for
 * each connection, because the keychain is locked in an SSH session.
 *
 * SSH proves that the other end is the Studio. Inside it, the two Macs also
 * prove themselves to each other with keys that never leave their keychains,
 * and everything is sealed with a key made from those two. So the SSH key or
 * the socket alone gives nothing, and another network with the same name gets
 * no answer.
 *
 * The newest change of each login wins. Only an explicit removal deletes, so an
 * empty, locked or lost vault never empties the other one.
 *
 * Nothing here prints a password, and no command returns one.
 */

import { spawn, execFile } from "node:child_process";
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { access, chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  applyChanges,
  isNewer,
  listHistory,
  passwordsDir,
  pushAccount,
  readRecords,
  seal,
  sealLocal,
  settleTimes,
  shareOwnPassword,
  syncKey,
  unseal,
  unsealLocal,
  vaultFingerprints,
  vaultVersions,
} from "./passwords.js";
import { vaultCallerProblem } from "./vault-access.js";

const JOB = "com.yanylevin.passwords-sync";
const VERSION = 1;
/** A wrong clock would make an old password the newest one. */
const MAX_CLOCK_DIFFERENCE = 2 * 60 * 1000;
const CHECK_EVERY = 24 * 60 * 60 * 1000;
const ANSWER_MS = 120_000;
const MAX_LINE = 32 * 1024 * 1024;
const HOST_ALIAS = "yanylevin-passwords-sync";
/** Private IPv4 ranges. Cloudflare's tunnel comes from 127.0.0.1, which is not one of them. */
const HOME_RANGES = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";

const run = promisify(execFile);
const now = () => new Date().toISOString();

/** A problem with a kind, so that "not at home" is not an error. */
class SyncProblem extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/* ---- Files in the vault's sync folder. None has a password in plain text. ---- */

const syncDir = (opts) => join(opts.dir || passwordsDir(), "sync");
const at = (opts, name) => join(syncDir(opts), name);

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeFileWhole(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

async function openSyncDir(opts) {
  await mkdir(syncDir(opts), { recursive: true, mode: 0o700 });
  await chmod(syncDir(opts), 0o700);
}

async function readConfig(opts) {
  const config = await readJson(at(opts, "config.json"), null);
  if (!config?.peerKey) throw new SyncProblem("setup", "this Mac is not paired with the other one yet");
  return config;
}

async function saveState(opts, change) {
  const state = await readJson(at(opts, "state.json"), {});
  await writeFileWhole(at(opts, "state.json"), JSON.stringify({ ...state, ...change }, null, 2));
}

const exists = (file) => access(file).then(() => true, () => false);

/* ---- The sealed connection ---- */

/** @returns {Promise<{ privateKey: import("node:crypto").KeyObject, publicKey: string }>} */
async function identity(opts, create = false) {
  let saved = await syncKey("identity", "", opts);
  if (!saved && create) {
    saved = generateKeyPairSync("x25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    await syncKey("identity", saved, opts);
  }
  if (!saved) throw new SyncProblem("setup", "this Mac has no sync key. Pair the two Macs again");
  const privateKey = createPrivateKey({ key: Buffer.from(saved, "base64"), type: "pkcs8", format: "der" });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64") };
}

async function sharedSecret(opts, config) {
  const mine = await identity(opts);
  const peer = createPublicKey({ key: Buffer.from(config.peerKey, "base64"), type: "spki", format: "der" });
  return { secret: diffieHellman({ privateKey: mine.privateKey, publicKey: peer }), mine: mine.publicKey };
}

/** One JSON value on each line, over any pair of streams. */
export function lineChannel(input, output) {
  const lines = [];
  let waiting = null;
  let closed = false;
  let size = 0;
  input.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_LINE) input.destroy();
  });
  input.on("error", () => {});
  output.on("error", () => {});
  const reader = createInterface({ input, crlfDelay: Infinity });
  reader.on("line", (line) => {
    if (waiting) waiting(line);
    else lines.push(line);
  });
  reader.on("close", () => {
    closed = true;
    waiting?.(null);
  });
  return {
    send: (line) => new Promise((done) => output.write(`${line}\n`, () => done())),
    receive: (ms = ANSWER_MS) =>
      new Promise((done, reject) => {
        const timer = setTimeout(() => {
          waiting = null;
          reject(new SyncProblem("away", "the other Mac stopped answering"));
        }, ms);
        const take = (line) => {
          clearTimeout(timer);
          waiting = null;
          if (line === null) reject(new SyncProblem("away", "the connection closed"));
          else done(line);
        };
        if (lines.length) take(lines.shift());
        else if (closed) take(null);
        else waiting = take;
      }),
  };
}

/**
 * Both sides send a random number, and each direction gets a key from those and
 * from the shared secret. So a recorded sync cannot be played again, and a frame
 * cannot be dropped, repeated or sent back.
 */
async function sealedLink(channel, opts, config, isClient) {
  const { secret, mine } = await sharedSecret(opts, config);
  const nonce = randomBytes(32).toString("base64");
  let theirs;
  const hello = JSON.stringify({ hello: VERSION, nonce });
  const read = async () => {
    try {
      const said = JSON.parse(await channel.receive(20_000));
      if (said.hello === VERSION && typeof said.nonce === "string" && Buffer.from(said.nonce, "base64").length === 32) return said.nonce;
    } catch (err) {
      if (err instanceof SyncProblem) throw err;
    }
    throw new SyncProblem("setup", "the other Mac runs a different version of the sync. Pull the repo on both");
  };
  if (isClient) {
    await channel.send(hello);
    theirs = await read();
  } else {
    theirs = await read();
    await channel.send(hello);
  }
  const salt = Buffer.from(isClient ? nonce + theirs : theirs + nonce);
  const [client, server] = isClient ? [mine, config.peerKey] : [config.peerKey, mine];
  const keyFor = (way) => Buffer.from(hkdfSync("sha256", secret, salt, `yanylevin passwords sync ${way} ${client} ${server}`, 32));
  const [out, into] = isClient ? [keyFor("up"), keyFor("down")] : [keyFor("down"), keyFor("up")];
  let sent = 0;
  let received = 0;
  return {
    /** For comparing fingerprints. It is the same on both sides, and new each time. */
    printKey: keyFor("prints"),
    send: (value) => channel.send(seal(out, JSON.stringify({ n: sent++, value })).toString("base64")),
    receive: async () => {
      const line = await channel.receive();
      let frame;
      try {
        frame = JSON.parse(unseal(into, Buffer.from(line, "base64")).toString("utf8"));
      } catch {
        throw new SyncProblem("wrong-mac", "the other side did not prove that it is the paired Mac, so nothing was sent or changed");
      }
      if (frame.n !== received++) throw new SyncProblem("wrong-mac", "the other side sent something twice or out of order");
      if (frame.value?.problem) throw new SyncProblem(String(frame.value.kind || "other"), `the other Mac: ${frame.value.problem}`);
      return frame.value;
    },
  };
}

/* ---- What to send, what to take ---- */

/** @param {Record<string, { at: string, gone?: true }>} here @param {Record<string, { at: string, gone?: true }>} there */
export function compareVersions(here, there) {
  const give = [];
  const take = [];
  for (const id of new Set([...Object.keys(here), ...Object.keys(there)])) {
    if (isNewer(here[id], there[id])) give.push(id);
    else if (isNewer(there[id], here[id])) take.push(id);
  }
  return { give, take };
}

const removals = (ids, versions) => Object.fromEntries(ids.filter((id) => versions[id].gone).map((id) => [id, versions[id].at]));
const same = (a, b) => a?.at === b?.at && !!a?.gone === !!b?.gone;

/**
 * Save what came in, sealed, and then put it in the vault. If this Mac stops in
 * the middle, the next run finishes from that file without the other Mac.
 */
async function takeChanges(changes, opts, versions) {
  const count = changes.records.length + Object.keys(changes.removed).length;
  if (!count) return 0;
  const agreed = await readJson(at(opts, "agreed.json"), {});
  const ids = [...changes.records.map((record) => record.id), ...Object.keys(changes.removed)];
  const conflicts = ids.filter((id) => versions[id] && !same(versions[id], agreed[id]));
  const file = at(opts, `incoming-${Date.now()}-${process.pid}.sealed`);
  await writeFileWhole(file, await sealLocal(JSON.stringify({ changes, conflicts }), opts));
  const applied = await applyChanges(changes, { ...opts, conflicts: new Set(conflicts) });
  // A second sync may have finished this one already.
  await unlink(file).catch(() => {});
  return applied;
}

export async function finishInterrupted(opts = {}) {
  const names = await readdir(syncDir(opts)).catch(() => []);
  for (const name of names.filter((one) => /^incoming-.*\.sealed$/.test(one)).sort()) {
    const file = at(opts, name);
    let saved;
    try {
      saved = JSON.parse((await unsealLocal(await readFile(file), opts)).toString("utf8"));
    } catch (err) {
      if (err.code === "ENOENT") continue;
      // The other Mac still has all of it, so the file is only in the way when the key is right.
      if (/authenticate|JSON/i.test(err.message)) {
        await unlink(file).catch(() => {});
        continue;
      }
      throw err;
    }
    await applyChanges(saved.changes, { ...opts, conflicts: new Set(saved.conflicts) });
    await unlink(file).catch(() => {});
  }
}

function checkClock(theirs) {
  if (Math.abs(Date.now() - Number(theirs)) > MAX_CLOCK_DIFFERENCE || !Number.isFinite(theirs)) {
    throw new SyncProblem("clock", "the clocks of the two Macs differ by more than two minutes, so nothing was changed");
  }
}

function comparePrints(here, there) {
  const ids = new Set([...Object.keys(here.prints), ...Object.keys(there.prints)]);
  const equal = (a, b) => a && b && timingSafeEqual(Buffer.from(a.print, "hex"), Buffer.from(b.print, "hex"));
  const differ = [...ids].filter((id) => !equal(here.prints[id], there.prints[id]));
  return { here: Object.keys(here.prints).length, there: Object.keys(there.prints).length, same: ids.size - differ.length, differ };
}

/** What both vaults have after this sync. A login that one side could not read stays out, so it shows as waiting. */
async function saveAgreed(opts, here, there, incomplete, clock) {
  const agreed = {};
  for (const id of new Set([...Object.keys(here), ...Object.keys(there)])) agreed[id] = isNewer(there[id], here[id]) ? there[id] : here[id];
  for (const { id } of incomplete) delete agreed[id];
  const limit = new Date(clock + MAX_CLOCK_DIFFERENCE).toISOString();
  const future = Object.fromEntries(Object.entries(agreed).filter(([, one]) => one.at > limit));
  if (Object.keys(future).length) {
    const at = new Date(clock).toISOString();
    await settleTimes(future, at, opts);
    for (const id of Object.keys(future)) agreed[id] = { ...agreed[id], at };
  }
  const text = JSON.stringify(agreed);
  if (text !== JSON.stringify(await readJson(at(opts, "agreed.json"), null))) await writeFileWhole(at(opts, "agreed.json"), text);
}

async function finish(opts, { peer, received, sent, incomplete, check }) {
  const time = now();
  await saveState(opts, {
    triedAt: time,
    syncedAt: time,
    peer,
    problem: null,
    incomplete,
    ...(received || sent ? { changedAt: time, received, sent } : {}),
    ...(check ? { check: { at: time, ...check } } : {}),
  });
  return { received, sent, incomplete, ...(check ? { check } : {}) };
}

/** The MacBook's side of one sync. */
export async function syncClient(channel, opts = {}) {
  const config = await readConfig(opts);
  await finishInterrupted(opts);
  const link = await sealedLink(channel, opts, config, true);
  const here = await vaultVersions(opts);
  const clock = (opts.clock || Date.now)();
  await link.send({ clock, versions: here });
  const said = await link.receive();
  checkClock(said.clock);
  const { give, take } = compareVersions(here, said.versions);
  const wanted = new Set(take);
  const received = await takeChanges(
    { records: said.records.filter((record) => wanted.has(record.id)), removed: removals(take, said.versions) },
    opts,
    here
  );
  const out = await readRecords(give.filter((id) => !here[id].gone), opts);
  const state = await readJson(at(opts, "state.json"), {});
  const check = opts.check || Date.now() - (Date.parse(state.check?.at) || 0) > CHECK_EVERY;
  await link.send({ records: out.records, incomplete: out.incomplete, prints: check ? await vaultFingerprints(link.printKey, opts) : null });
  const done = await link.receive();
  const incomplete = [...out.incomplete, ...said.incomplete];
  await saveAgreed(opts, here, said.versions, incomplete, clock);
  const result = done.check && { here: done.check.there, there: done.check.here, same: done.check.same, differ: done.check.differ };
  return finish(opts, { peer: config.peerName, received, sent: done.received, incomplete, check: result });
}

/** The Studio's side. Until the first sealed line opens, it has said only a random number. */
export async function syncServer(channel, opts = {}) {
  const config = await readConfig(opts);
  const link = await sealedLink(channel, opts, config, false);
  const said = await link.receive().catch(async (err) => {
    // The other side cannot open this either, and that is what tells it.
    if (err.kind === "wrong-mac") await channel.send("refused");
    throw err;
  });
  try {
    if (await exists(at(opts, "paused"))) throw new SyncProblem("paused", "the sync is paused there");
    checkClock(said.clock);
    await finishInterrupted(opts);
    const here = await vaultVersions(opts);
    const { give, take } = compareVersions(here, said.versions);
    const out = await readRecords(give.filter((id) => !here[id].gone), opts);
    await link.send({ clock: Date.now(), versions: here, records: out.records, incomplete: out.incomplete });
    const back = await link.receive();
    const wanted = new Set(take);
    const received = await takeChanges(
      { records: back.records.filter((record) => wanted.has(record.id)), removed: removals(take, said.versions) },
      opts,
      here
    );
    const check = back.prints && comparePrints(await vaultFingerprints(link.printKey, opts), back.prints);
    const incomplete = [...out.incomplete, ...back.incomplete];
    await saveAgreed(opts, here, said.versions, incomplete, said.clock);
    const result = await finish(opts, { peer: config.peerName, received, sent: give.length - out.incomplete.length, incomplete, check });
    await link.send({ received, check });
    return result;
  } catch (err) {
    if (err.kind !== "away") await link.send({ problem: err.message, kind: err.kind || "other" });
    throw err;
  }
}

/* ---- SSH ---- */

export function sshArgs(config, opts = {}) {
  const set = {
    BatchMode: "yes",
    IdentitiesOnly: "yes",
    IdentityAgent: "none",
    PreferredAuthentications: "publickey",
    StrictHostKeyChecking: "yes",
    HostKeyAlias: HOST_ALIAS,
    HostKeyAlgorithms: "ssh-ed25519",
    UserKnownHostsFile: at(opts, "known_hosts"),
    GlobalKnownHostsFile: "/dev/null",
    UpdateHostKeys: "no",
    ForwardAgent: "no",
    ClearAllForwardings: "yes",
    ConnectTimeout: "5",
    ServerAliveInterval: "5",
    ServerAliveCountMax: "3",
    LogLevel: "ERROR",
  };
  const settings = Object.entries(set).flatMap(([name, value]) => ["-o", `${name}=${/\s/.test(value) ? `"${value}"` : value}`]);
  return ["-F", "/dev/null", "-4", "-T", "-i", at(opts, "ssh_key"), ...settings, `${config.user}@${config.host}`, "sync"];
}

/** What a failed connection means here. ssh itself ends with 255, and any other code is from the command on the Studio. */
export function sshProblem(code, said, host) {
  if (code !== 255) return new SyncProblem("setup", "the Studio is reachable, but its sync job is not loaded. Run install-passwords-sync.sh there");
  if (/host key verification failed|identification has changed|no .*host key is known/i.test(said)) {
    return new SyncProblem("wrong-mac", `something else answers as ${host} on this network, so nothing was sent`);
  }
  if (/permission denied/i.test(said)) return new SyncProblem("setup", "the other Mac refused the sync's SSH key. Pair the two Macs again");
  if (/no route to host/i.test(said)) {
    return new SyncProblem("away", `${host} is not reachable. If the two Macs are on the same network, allow node under Privacy & Security, Local Network`);
  }
  return new SyncProblem("away", `${host} is not reachable from this network`);
}

async function runClient(opts = {}) {
  const config = await readConfig(opts);
  if (config.role !== "client") throw new SyncProblem("setup", "the MacBook starts each sync, so there is nothing to run on this Mac");
  if (await exists(at(opts, "paused"))) throw new SyncProblem("paused", "the sync is paused on this Mac");
  const asked = at(opts, "check-asked");
  const check = await exists(asked);
  const ssh = spawn("/usr/bin/ssh", sshArgs(config, opts), { stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  ssh.stderr.on("data", (chunk) => (said = (said + chunk).slice(-4000)));
  const ended = new Promise((done) => ssh.on("close", done).on("error", done));
  try {
    const result = await syncClient(lineChannel(ssh.stdout, ssh.stdin), { ...opts, check });
    if (check) await unlink(asked).catch(() => {});
    return result;
  } catch (err) {
    ssh.stdin.end();
    if (err.kind === "away") {
      const code = await Promise.race([ended, new Promise((done) => setTimeout(done, 3000))]);
      if (code) throw sshProblem(code, said, config.host);
    }
    throw err;
  } finally {
    ssh.stdin.end();
    setTimeout(() => ssh.kill(), 2000).unref();
  }
}

/* ---- Pairing. Only public keys go from one Mac to the other. ---- */

const SSH_KEY = /^ssh-ed25519 [A-Za-z0-9+/=]{60,80}$/;

/** Make this Mac's keys, or show the public half of the ones it has. */
export async function prepare(opts = {}) {
  await openSyncDir(opts);
  const { publicKey } = await identity(opts, true);
  const out = { key: publicKey };
  if (opts.client) {
    const file = at(opts, "ssh_key");
    if (!(await exists(file))) await run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", HOST_ALIAS, "-f", file]);
    out.sshKey = (await readFile(`${file}.pub`, "utf8")).trim().split(" ").slice(0, 2).join(" ");
  }
  return out;
}

/** The line that lets the MacBook's key reach the socket, and nothing else, from a home network. */
export function authorizedLine(sshKey, socket) {
  if (!SSH_KEY.test(sshKey)) throw new Error("--ssh-key has to be an ssh-ed25519 public key");
  return `restrict,from="${HOME_RANGES}",command="/usr/bin/nc -U ${socket}" ${sshKey} ${HOST_ALIAS}`;
}

export async function pair({ peerName, peerKey, sshKey, host, hostKey, user, authorizedKeys, ...opts }) {
  await openSyncDir(opts);
  if (!peerName) throw new Error("--peer-name is required");
  const kind = createPublicKey({ key: Buffer.from(String(peerKey), "base64"), type: "spki", format: "der" }).asymmetricKeyType;
  if (kind !== "x25519") throw new Error("--peer-key is not a sync key");
  const { publicKey } = await identity(opts);
  if (publicKey === peerKey) throw new Error("that is this Mac's own key. Use the key of the other Mac");
  const config = { role: host ? "client" : "server", peerName, peerKey };
  if (host) {
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host) || !SSH_KEY.test(hostKey)) throw new Error("--host and --host-key, the ssh-ed25519 host key, are required");
    if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(user)) throw new Error("--user is not an account name");
    await writeFileWhole(at(opts, "known_hosts"), `${HOST_ALIAS} ${hostKey}\n`);
    Object.assign(config, { host, user });
  } else {
    const line = authorizedLine(sshKey, at(opts, "serve.sock"));
    const file = authorizedKeys || join(homedir(), ".ssh", "authorized_keys");
    const kept = (await readFile(file, "utf8").catch((err) => (err.code === "ENOENT" ? "" : Promise.reject(err))))
      .split("\n")
      .filter((one) => one.trim() && !one.trim().endsWith(` ${HOST_ALIAS}`));
    await writeFileWhole(file, `${[...kept, line].join("\n")}\n`);
  }
  await writeFileWhole(at(opts, "config.json"), JSON.stringify(config, null, 2));
  await shareOwnPassword(opts);
  // What the last pair agreed on says nothing about a new one.
  await unlink(at(opts, "agreed.json")).catch(() => {});
  return config;
}

/* ---- Commands ---- */

const PLURAL = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function ago(time) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(time)) / 1000));
  if (seconds < 90) return `${seconds} seconds ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} minutes ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} hours ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}

const when = (time) =>
  `${new Date(time).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} (${ago(time)})`;

export async function syncStatus(opts = {}) {
  const config = await readJson(at(opts, "config.json"), null);
  if (!config) return { paired: false };
  const state = await readJson(at(opts, "state.json"), {});
  const agreed = await readJson(at(opts, "agreed.json"), {});
  const versions = await vaultVersions(opts);
  const names = await readdir(syncDir(opts));
  return {
    paired: true,
    role: config.role,
    peer: config.peerName,
    logins: Object.values(versions).filter((one) => !one.gone).length,
    syncedAt: state.syncedAt || "",
    triedAt: state.triedAt || "",
    problem: state.problem || null,
    waiting: Object.keys(versions).filter((id) => !same(versions[id], agreed[id])).length,
    unfinished: names.filter((name) => /^incoming-.*\.sealed$/.test(name)).length,
    incomplete: state.incomplete || [],
    paused: names.includes("paused"),
    kept: (await listHistory(opts)).filter((row) => row.why === "conflict").length,
    check: state.check || null,
  };
}

function statusText(status) {
  if (!status.paired) return "This Mac is not paired yet.";
  const lines = [
    `Other Mac: ${status.peer}`,
    `Logins on this Mac: ${status.logins}`,
    `Last successful sync: ${status.syncedAt ? when(status.syncedAt) : "never"}`,
    `Changes here that wait for the other Mac: ${status.waiting}`,
  ];
  if (status.role === "server") lines.push("The MacBook starts each sync, so a change made there shows here only after it connects.");
  if (status.paused) lines.push("Paused on this Mac. To go on: node server/passwords-sync.js resume");
  if (status.problem) lines.push(`Last try, ${when(status.triedAt)}: ${status.problem.text}`);
  if (status.unfinished) lines.push("A sync was stopped halfway. The next one finishes it.");
  for (const { id, title } of status.incomplete) lines.push(`Not synced, because one Mac has no password for it: ${title} (${id})`);
  if (status.kept) lines.push(`Older values kept here after both Macs changed the same login: ${status.kept}. See: node server/passwords.js history`);
  if (status.check) {
    const { at: time, here, there, differ } = status.check;
    lines.push(`Last full comparison: ${when(time)}, ${here} here and ${there} there, ${differ.length ? `${differ.length} differ: ${differ.join(", ")}` : "all the same"}`);
  }
  return lines.join("\n");
}

const job = () => `gui/${process.getuid()}/${JOB}`;

/** Start the MacBook's job and wait for its result. */
async function kick(opts, check) {
  const config = await readConfig(opts);
  if (config.role !== "client") throw new Error("the MacBook starts each sync, within a minute when it is at home. Run this on the MacBook");
  if (check) await writeFileWhole(at(opts, "check-asked"), "");
  const start = now();
  // A run that was already going may have read the vault before the last change, so this waits for one of its own.
  for (;;) {
    const { stdout } = await run("/bin/launchctl", ["print", job()]);
    if (!/^\tstate = running/m.test(stdout)) break;
    await new Promise((done) => setTimeout(done, 300));
    if (Date.now() - Date.parse(start) > 180_000) throw new Error("the sync job is still running");
  }
  const from = now();
  await run("/bin/launchctl", ["kickstart", job()]);
  while (Date.now() - Date.parse(from) < 180_000) {
    await new Promise((done) => setTimeout(done, 300));
    const state = await readJson(at(opts, "state.json"), {});
    if (state.triedAt > from) return;
  }
  throw new Error("the sync job did not finish in three minutes");
}

function flag(argv, name) {
  const value = argv[argv.indexOf(name) + 1];
  return argv.includes(name) && value && !value.startsWith("--") ? value : "";
}

const log = (text) => process.stderr.write(`${now()} ${text}\n`);

/** One log line when something changes, so a quiet minute writes nothing. */
async function report(opts, work, quietAway = false) {
  const before = (await readJson(at(opts, "state.json"), {})).problem;
  try {
    const { received, sent, check } = await work();
    if (before) log("working again");
    if (received || sent) log(`received ${PLURAL(received, "change")}, sent ${sent}`);
    if (check?.differ.length) log(`${check.differ.length} logins differ after a full comparison`);
  } catch (err) {
    const problem = { kind: err.kind || "other", text: err.message || "the sync failed" };
    // Anything on this Mac can open the socket and hang up. That says nothing about the other Mac.
    if (quietAway && problem.kind === "away") return;
    if (before?.text !== problem.text) log(problem.text);
    await saveState(opts, { triedAt: now(), problem });
    if (problem.kind === "other") process.exitCode = 1;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "";
  const opts = {};
  try {
    const refused = vaultCallerProblem();
    if (refused) throw new Error(refused);
    if (cmd === "run") {
      if (!(await exists(at(opts, "config.json")))) return;
      await report(opts, () => runClient(opts));
      return;
    }
    if (cmd === "serve") {
      const channel = lineChannel(process.stdin, process.stdout);
      await report(opts, () => syncServer(channel, opts), true);
      process.stdin.destroy();
      return;
    }
    if (cmd === "status") {
      const status = await syncStatus(opts);
      process.stdout.write(`${argv.includes("--json") ? JSON.stringify(status) : statusText(status)}\n`);
      return;
    }
    if (cmd === "now" || cmd === "check") {
      await kick(opts, cmd === "check");
      const status = await syncStatus(opts);
      process.stdout.write(`${statusText(status)}\n`);
      if (status.problem || (cmd === "check" && status.check?.differ.length)) process.exitCode = 1;
      return;
    }
    if (cmd === "pause") {
      await writeFileWhole(at(opts, "paused"), "");
      process.stdout.write("paused\n");
      return;
    }
    if (cmd === "resume") {
      await unlink(at(opts, "paused")).catch(() => {});
      process.stdout.write("on again\n");
      return;
    }
    if (cmd === "push") {
      const entry = await pushAccount({ id: flag(argv, "--id") });
      process.stdout.write(`${entry.title} goes to the other Mac at the next sync\n`);
      return;
    }
    if (cmd === "prepare") {
      process.stdout.write(`${JSON.stringify(await prepare({ client: argv.includes("--client") }))}\n`);
      return;
    }
    if (cmd === "pair") {
      const { role, peerName } = await pair({
        peerName: flag(argv, "--peer-name"),
        peerKey: flag(argv, "--peer-key"),
        sshKey: flag(argv, "--ssh-key"),
        host: flag(argv, "--host"),
        hostKey: flag(argv, "--host-key"),
        user: flag(argv, "--user"),
      });
      process.stdout.write(`paired with ${peerName} as the ${role}\n`);
      return;
    }
    throw new Error("commands: status, now, check, pause, resume, push, prepare, pair");
  } catch (err) {
    process.stderr.write(`${err.message || "the sync failed"}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
