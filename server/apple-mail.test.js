import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  accountFromMailbox,
  assertDumpQuality,
  dateReceivedSinceClause,
  decodeQuotedPrintable,
  dumpAppleMail,
  emptyBodyRate,
  extractPlaintext,
  folderFromMailbox,
  formatDumpMessage,
  isFiledMailbox,
  isWatchMailbox,
  listMailSince,
  listRecentAppleMail,
  mailMessageKey,
  orderUnseenMail,
  parseEmlx,
  shouldSkipMailbox,
  withWatchLabel,
  wrapEmlx,
} from "./apple-mail.js";

const execFileAsync = promisify(execFile);

function rfc822({ from, to, subject, contentType, encoding, body }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `MIME-Version: 1.0`,
    `Content-Type: ${contentType}`,
    encoding ? `Content-Transfer-Encoding: ${encoding}` : null,
    "",
    body,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

describe("apple-mail MIME extract", () => {
  it("pulls words from HTML-only mail (the AppleScript-blank case)", () => {
    const raw = wrapEmlx(
      rfc822({
        from: "Maria Rivera <maria@example.com>",
        to: "you@example.com",
        subject: "school orientation",
        contentType: "text/html; charset=utf-8",
        body: "<html><body><p>Orientation is Tuesday in the gym. Bring forms.</p></body></html>",
      })
    );
    const got = extractPlaintext(parseEmlx(raw));
    assert.match(got.text, /Orientation is Tuesday in the gym/);
    assert.equal(got.imageOnly, false);
    assert.notEqual(got.text.trim(), "");
  });

  it("decodes quoted-printable plaintext", () => {
    const decoded = decodeQuotedPrintable("Caf=C3=A9 =3D coffee=\n tomorrow");
    assert.match(decoded, /Café = coffee tomorrow/);
    const got = extractPlaintext(
      rfc822({
        from: "a@b.com",
        to: "you@example.com",
        subject: "qp",
        contentType: "text/plain; charset=utf-8",
        encoding: "quoted-printable",
        body: "See you at =C2=A310am",
      })
    );
    assert.match(got.text, /See you at £10am/);
  });

  it("prefers text/plain in multipart/alternative", () => {
    const got = extractPlaintext(
      [
        "From: a@b.com",
        "To: you@example.com",
        "Subject: multi",
        "MIME-Version: 1.0",
        'Content-Type: multipart/alternative; boundary="bnd"',
        "",
        "--bnd",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Plain path wins",
        "--bnd",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>HTML path loses</p>",
        "--bnd--",
        "",
      ].join("\n")
    );
    assert.match(got.text, /Plain path wins/);
    assert.doesNotMatch(got.text, /HTML path loses/);
  });

  it("marks image-only parts instead of an empty body", () => {
    const got = extractPlaintext(
      [
        "From: a@b.com",
        "To: you@example.com",
        "Subject: pic",
        "MIME-Version: 1.0",
        "Content-Type: image/jpeg",
        "Content-Transfer-Encoding: base64",
        "",
        "/9j/4AAQSkZJRgABAQAAAQABAAD/",
        "",
      ].join("\n")
    );
    assert.equal(got.imageOnly, true);
    assert.match(got.text, /image omitted/);
  });
});

describe("apple-mail dump helpers", () => {
  it("skips junk/trash/drafts and labels the three accounts", () => {
    assert.equal(shouldSkipMailbox("imap://x/Junk", "Junk"), true);
    assert.equal(shouldSkipMailbox("imap://x/INBOX", "INBOX"), false);
    assert.equal(isWatchMailbox("imap://x/Junk", "Junk"), true);
    assert.equal(isWatchMailbox("imap://x/INBOX", "INBOX"), true);
    assert.equal(isFiledMailbox("imap://x/Colleges", "Colleges"), true);
    assert.equal(accountFromMailbox("imap://owner%40example.com@imap.gmail.com/INBOX"), "Google");
    assert.equal(
      accountFromMailbox("imap://owner%40example.com@outlook.office365.com/Inbox"),
      "Exchange"
    );
    assert.equal(accountFromMailbox("imap://you@icloud.com@imap.mail.me.com/INBOX"), "iCloud");
    assert.equal(
      accountFromMailbox("ews://67592F32-78E7-44E7-9C07-1EE593CB804E/Inbox"),
      "Exchange"
    );
    assert.equal(
      accountFromMailbox("imap://9F21D157-E8EB-4142-8D54-CF78634B529F/[Gmail]/All Mail"),
      "Google"
    );
    assert.equal(
      folderFromMailbox(
        "ews://67592F32-78E7-44E7-9C07-1EE593CB804E/Sent%20Items",
        "ews://67592F32-78E7-44E7-9C07-1EE593CB804E/Sent%20Items"
      ),
      "Sent Items"
    );
  });

  it("fails the quality gate when empty-body rate is high", () => {
    assert.equal(emptyBodyRate({ withEmlx: 100, emptyBody: 4 }), 0.04);
    assert.doesNotThrow(() =>
      assertDumpQuality({ withEmlx: 100, emptyBody: 4, emptySamples: [] })
    );
    assert.throws(
      () => assertDumpQuality({ withEmlx: 20, emptyBody: 8, emptySamples: [1, 2] }),
      /empty-body rate/
    );
    assert.throws(() => assertDumpQuality({ withEmlx: 0, emptyBody: 0 }), /no \.emlx/);
  });

  it("formats a dump line the fill prompt can split on", () => {
    const line = formatDumpMessage({
      received: "2024-07-01T12:00:00.000Z",
      account: "Google",
      folder: "INBOX",
      from: "mom@example.com",
      to: "you@example.com",
      subject: "Hello",
      body: "See you Tuesday",
    });
    assert.match(line, /^2024-07-01T12:00:00.000Z \| account=Google/);
    assert.match(line, /See you Tuesday/);
  });
});

describe("apple-mail dump end-to-end", () => {
  it("writes monthly files with real HTML-only bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "apple-mail-test-"));
    const mailRoot = join(root, "Mail");
    const db = join(root, "Envelope Index");
    const outDir = join(root, "out");
    const messagesDir = join(mailRoot, "Google", "INBOX.mbox", "Messages");
    await mkdir(messagesDir, { recursive: true });

    const html = wrapEmlx(
      rfc822({
        from: "Maria Rivera <maria@example.com>",
        to: "you@example.com",
        subject: "Bookstore",
        contentType: "text/html; charset=utf-8",
        body: "<div>Store run after school. Grab the calculator.</div>",
      })
    );
    await writeFile(join(messagesDir, "1.emlx"), html);

    const appleDate = Date.parse("2024-09-15T17:00:00Z") / 1000 - 978307200;
    await execFileAsync("sqlite3", [
      db,
      `
      CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, sender INTEGER, subject INTEGER, date_received REAL, mailbox INTEGER, deleted INTEGER);
      CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
      CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT);
      CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT, name TEXT);
      CREATE TABLE recipients (message INTEGER, type INTEGER, address INTEGER);
      INSERT INTO addresses VALUES (1, 'mom@example.com');
      INSERT INTO addresses VALUES (2, 'you@example.com');
      INSERT INTO subjects VALUES (1, 'Bookstore');
      INSERT INTO mailboxes VALUES (1, 'imap://owner%40example.com@imap.gmail.com/INBOX', 'INBOX');
      INSERT INTO messages VALUES (1, 1, 1, ${appleDate}, 1, 0);
      INSERT INTO recipients VALUES (1, 0, 2);
      `,
    ]);

    const manifest = await dumpAppleMail({ mailRoot, envelopeDb: db, outDir });
    assert.equal(manifest.messages, 1);
    assert.equal(manifest.withBody, 1);
    assert.equal(manifest.emptyBody, 0);
    assert.equal(manifest.files[0].month, "2024-09");
    const { readFile } = await import("node:fs/promises");
    const dumped = await readFile(join(outDir, "2024-09.txt"), "utf8");
    assert.match(dumped, /Store run after school/);
    assert.match(dumped, /account=Google/);
    assert.match(dumped, /from=mom@example.com/);
  });

  it("since uses unix seconds and the 2001 epoch, and skips mail before the cutoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "apple-mail-since-"));
    const mailRoot = join(root, "Mail");
    const db = join(root, "Envelope Index");
    await mkdir(join(mailRoot, "EXCHANGE-UUID", "Inbox.mbox"), { recursive: true });
    const unixNew = Date.parse("2026-10-29T05:15:00Z") / 1000;
    const unixOld = Date.parse("2026-10-01T05:15:00Z") / 1000;
    const appleNew = Date.parse("2026-10-28T05:15:00Z") / 1000 - 978307200;
    assert.match(dateReceivedSinceClause("m.date_received", "2026-10-22T09:30:08.350Z"), /m\.date_received > /);

    await execFileAsync("sqlite3", [
      db,
      `
      CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, sender INTEGER, subject INTEGER, date_received REAL, mailbox INTEGER, deleted INTEGER);
      CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
      CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT);
      CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT);
      INSERT INTO addresses VALUES (1, 'tesla@tesla.com');
      INSERT INTO addresses VALUES (2, 'old@example.com');
      INSERT INTO subjects VALUES (1, 'Robotaxi Ride Receipt on October 29');
      INSERT INTO subjects VALUES (2, 'Old newsletter');
      INSERT INTO subjects VALUES (3, 'Weekly digest');
      INSERT INTO mailboxes VALUES (1, 'ews://EXCHANGE-UUID/Inbox');
      INSERT INTO messages VALUES (1, 1, 1, ${unixNew}, 1, 0);
      INSERT INTO messages VALUES (2, 2, 2, ${unixOld}, 1, 0);
      INSERT INTO messages VALUES (3, 1, 3, ${appleNew}, 1, 0);
      `,
    ]);

    const all = await listMailSince({
      mailRoot,
      envelopeDb: db,
      since: "2026-10-22T09:30:08.350Z",
    });
    assert.equal(all.count, 2);
    assert.deepEqual(
      all.messages.map((m) => m.subject),
      ["Robotaxi Ride Receipt on October 29", "Weekly digest"]
    );
    assert.equal(all.messages[0].account, "Exchange");
    assert.equal(all.messages[0].from, "tesla@tesla.com");

    const needle = await listMailSince({
      mailRoot,
      envelopeDb: db,
      since: "2026-10-22T09:30:08.350Z",
      subject: "robotaxi",
    });
    assert.equal(needle.count, 1);
    assert.match(needle.messages[0].subject, /Robotaxi/);
  });

  it("treats a Gmail INBOX label on All Mail as the inbox", async () => {
    const kept = withWatchLabel(
      {
        id: 1,
        mailboxUrl: "imap://GMAIL-UUID/[Gmail]/All Mail",
        mailboxName: "All Mail",
      },
      [
        { url: "imap://GMAIL-UUID/[Gmail]/Important", name: "Important" },
        { url: "imap://GMAIL-UUID/INBOX", name: "INBOX" },
      ]
    );
    assert.equal(kept.mailboxUrl, "imap://GMAIL-UUID/INBOX");
    const archived = withWatchLabel(
      {
        id: 2,
        mailboxUrl: "imap://GMAIL-UUID/[Gmail]/All Mail",
        mailboxName: "All Mail",
      },
      []
    );
    assert.match(archived.mailboxUrl, /All Mail/);
    const filed = withWatchLabel(
      { id: 3, mailboxUrl: "imap://ICLOUD/Security", mailboxName: "Security" },
      [{ url: "imap://ICLOUD/INBOX", name: "INBOX" }]
    );
    assert.match(filed.mailboxUrl, /Security/);

    const root = await mkdtemp(join(tmpdir(), "apple-mail-gmail-label-"));
    const mailRoot = join(root, "Mail");
    const db = join(root, "Envelope Index");
    const uuid = "9F21D157-E8EB-4142-8D54-CF78634B529F";
    await mkdir(join(mailRoot, uuid, "[Gmail]"), { recursive: true });
    const unix = Date.parse("2026-11-04T18:15:35Z") / 1000;
    await execFileAsync("sqlite3", [
      db,
      `
      CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, sender INTEGER, subject INTEGER, date_received REAL, mailbox INTEGER, deleted INTEGER);
      CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
      CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT);
      CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT);
      CREATE TABLE labels (message_id INTEGER, mailbox_id INTEGER);
      INSERT INTO addresses VALUES (1, 'noreply-accounts@google.com');
      INSERT INTO subjects VALUES (1, 'You shared some Google Account data with Example App');
      INSERT INTO subjects VALUES (2, 'Archived newsletter');
      INSERT INTO mailboxes VALUES (1, 'imap://${uuid}/[Gmail]/All%20Mail');
      INSERT INTO mailboxes VALUES (2, 'imap://${uuid}/INBOX');
      INSERT INTO messages VALUES (1, 1, 1, ${unix}, 1, 0);
      INSERT INTO messages VALUES (2, 1, 2, ${unix}, 1, 0);
      INSERT INTO labels VALUES (1, 2);
      `,
    ]);

    const listed = await listMailSince({
      mailRoot,
      envelopeDb: db,
      since: "2026-11-04T00:00:00.000Z",
    });
    assert.equal(listed.count, 1);
    assert.equal(listed.messages[0].subject, "You shared some Google Account data with Example App");
    assert.equal(listed.messages[0].folder, "INBOX");
    assert.equal(listed.messages[0].account, "Google");
  });
});

describe("orderUnseenMail", () => {
  function iso(seconds) {
    return new Date(Date.UTC(2026, 11, 17, 0, 0, 0) + seconds * 1000).toISOString();
  }

  it("does not let seen rows fill the window", () => {
    const seen = Array.from({ length: 400 }, (_, i) => ({
      id: i + 1,
      received: iso(i),
      messageId: `<seen-${i}@x>`,
    }));
    const stuck = { id: 55854, received: iso(5000), messageId: "<stuck@x>" };
    const newer = { id: 99, received: iso(9000), messageId: "<new@x>" };
    const picked = orderUnseenMail([...seen, stuck, newer], {
      limit: 400,
      skipKeys: seen.map((row) => mailMessageKey(row)),
      pinOldest: 5,
    });
    assert.ok(picked.some((row) => row.id === 99));
    assert.ok(picked.some((row) => row.id === 55854));
    assert.equal(picked.some((row) => row.id === 1), false);
  });

  it("keeps newest mail and pins oldest rows that fell outside the limit", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      received: iso(i + 1),
      messageId: `<m${i}@x>`,
    }));
    const picked = orderUnseenMail(many, { limit: 10, pinOldest: 2 });
    assert.deepEqual(
      picked.slice(0, 10).map((row) => row.id),
      [30, 29, 28, 27, 26, 25, 24, 23, 22, 21]
    );
    assert.deepEqual(
      picked.slice(10).map((row) => row.id),
      [1, 2]
    );
    const backfill = orderUnseenMail(many, { limit: 5, newest: true, pinOldest: 5 });
    assert.deepEqual(
      backfill.map((row) => row.id),
      [30, 29, 28, 27, 26]
    );
  });
});

describe("listRecentAppleMail polling", () => {
  const uuid = "9F21D157-E8EB-4142-8D54-CF78634B529F";
  const at = (iso) => Date.parse(iso) / 1000;

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "apple-mail-poll-"));
    const mailRoot = join(root, "Mail");
    const db = join(root, "Envelope Index");
    await mkdir(join(mailRoot, uuid, "INBOX.mbox"), { recursive: true });
    await execFileAsync("sqlite3", [
      db,
      `
      PRAGMA journal_mode=WAL;
      CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, sender INTEGER, subject INTEGER, date_received REAL, mailbox INTEGER, deleted INTEGER);
      CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
      CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT);
      CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT);
      CREATE TABLE recipients (ROWID INTEGER PRIMARY KEY, message INTEGER, type INTEGER, address INTEGER);
      INSERT INTO addresses VALUES (1, 'a@x.com'), (2, 'b@x.com'), (3, 'c@x.com');
      INSERT INTO subjects VALUES (1, 'One'), (2, 'Two');
      INSERT INTO mailboxes VALUES (1, 'imap://${uuid}/INBOX');
      INSERT INTO messages VALUES (7, 1, 1, ${at("2026-11-04T18:00:00Z")}, 1, 0);
      INSERT INTO recipients VALUES (1, 7, 0, 3), (2, 7, 0, 2), (3, 7, 1, 1), (4, 99, 0, 1);
      `,
    ]);
    return { mailRoot, db };
  }

  it("lists recipients in table order and leaves out other messages", async () => {
    const { mailRoot, db } = await fixture();
    const rows = await listRecentAppleMail({
      mailRoot,
      envelopeDb: db,
      since: "2026-11-04T00:00:00.000Z",
    });
    assert.deepEqual(
      rows.map((row) => [row.id, row.to]),
      [[7, "c@x.com, b@x.com"]]
    );
  });

  it("finds a message committed after a poll that had nothing new", async () => {
    const { mailRoot, db } = await fixture();
    const poll = (skipKeys, since = "2026-11-04T00:00:00.000Z") =>
      listRecentAppleMail({ mailRoot, envelopeDb: db, since, skipKeys });
    const seen = (await poll([])).map((row) => mailMessageKey(row));
    assert.equal(seen.length, 1);
    assert.deepEqual(await poll(seen), []);
    assert.deepEqual(await poll(seen), []);
    // Dropping a seen key, or reaching further back, is a new question.
    assert.equal((await poll([])).length, 1);
    assert.deepEqual(await poll(seen), []);

    await execFileAsync("sqlite3", [
      db,
      `INSERT INTO messages VALUES (8, 1, 2, ${at("2026-11-04T19:00:00Z")}, 1, 0);`,
    ]);
    assert.deepEqual(
      (await poll(seen)).map((row) => row.subject),
      ["Two"]
    );
  });
});
