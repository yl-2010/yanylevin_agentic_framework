const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const zlib = require("node:zlib");
const { mintHs256Jwt } = require("./_jwt");

const secret = "test-secret-for-the-dashboard-relay";
const cookieFor = (email) =>
  "yl_home_session=" +
  mintHs256Jwt({ secret, email, name: email, issuer: "yanylevin-home", audience: "yanylevin-home", expiresInSec: 60 });

const listen = (fn) =>
  new Promise((ok) => {
    const server = http.createServer(fn);
    server.listen(0, "127.0.0.1", () => ok([server, `http://127.0.0.1:${server.address().port}`]));
  });

/** One raw GET, so nothing unpacks the body on the way. */
const get = (url, headers = {}) =>
  new Promise((ok, no) => {
    http.get(url, { headers }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on("error", no);
  });

test("brain data passes through packed, revalidates, and stays behind the sign-in", async () => {
  const body = '{"nodes":[{"id":"yan"}]}';
  let calls = 0;
  let mode = "ok";
  const [mac, macBase] = await listen((req, res) => {
    calls += 1;
    assert.match(req.headers.authorization, /^Bearer /);
    if (mode === "html") { res.writeHead(502, { "Content-Type": "text/html" }); res.end("<h1>tunnel down</h1>"); return; }
    res.setHeader("ETag", 'W/"v1"');
    if (req.headers["if-none-match"] === 'W/"v1"') { res.writeHead(304); res.end(); return; }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (req.headers["accept-encoding"] === "br") { res.setHeader("Content-Encoding", "br"); res.end(zlib.brotliCompressSync(body)); return; }
    res.end(body);
  });
  process.env.AUTH_SECRET = secret;
  process.env.MAC_API_BASE = macBase;
  const handler = require("./dashboard-api");
  const [site, siteBase] = await listen((req, res) => {
    req.query = { p: "brain" };
    res.status = (n) => { res.statusCode = n; return res; };
    res.json = (d) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(d)); };
    handler(req, res);
  });
  const errors = console.error;
  console.error = () => {};
  try {
    const cookie = cookieFor("you@example.com");
    const packed = await get(siteBase, { cookie, "accept-encoding": "gzip, deflate, br, zstd" });
    assert.equal(packed.status, 200);
    assert.equal(packed.headers["content-encoding"], "br");
    assert.equal(zlib.brotliDecompressSync(packed.body).toString(), body);
    assert.equal(packed.headers["cache-control"], "private, no-cache");
    assert.match(packed.headers.vary, /\bCookie\b/);
    assert.equal(packed.headers.etag, 'W/"v1"');

    const plain = await get(siteBase, { cookie });
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.body.toString(), body);

    const same = await get(siteBase, { cookie, "if-none-match": 'W/"v1"' });
    assert.equal(same.status, 304);
    assert.equal(same.body.length, 0);

    // A saved ETag is no way around the sign-in, and a refusal never reaches the Mac.
    const before = calls;
    const out = await get(siteBase, { "if-none-match": 'W/"v1"' });
    assert.equal(out.status, 401);
    assert.equal(out.headers["cache-control"], "no-store");
    const other = await get(siteBase, { cookie: cookieFor("you@example.com"), "if-none-match": 'W/"v1"' });
    assert.equal(other.status, 403);
    assert.equal(calls, before);

    mode = "html";
    const down = await get(siteBase, { cookie });
    assert.equal(down.status, 502);
    assert.equal(JSON.parse(down.body).ok, false);
    assert.equal(down.headers["cache-control"], "no-store");
  } finally {
    console.error = errors;
    mac.close(); site.close();
  }
});
