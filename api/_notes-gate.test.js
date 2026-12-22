const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mintSessionToken } = require("./_auth");
const { sendNotesGate: handler } = require("./_notes-gate");

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(chunk) {
      this.body = chunk ? String(chunk) : "";
    },
  };
}

describe("notes gate", () => {
  const prev = process.env.AUTH_SECRET;

  before(() => {
    process.env.AUTH_SECRET = "notes-gate-test-secret";
  });

  after(() => {
    if (prev === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = prev;
  });

  it("asks a logged-out visitor to sign in and does not send the hub", async () => {
    const res = mockRes();
    await handler({ method: "GET", url: "/api/home-api?p=notes-gate", headers: {}, query: { p: "notes-gate" } }, res);
    assert.equal(res.statusCode, 401);
    assert.match(res.body, /Sign in with a JYPE Google account/);
    assert.doesNotMatch(res.body, /Study guides, plans, and blueprints/);
  });

  it("lets a JYPE Google account open the hub", async () => {
    const token = mintSessionToken("friend@example.com", "Example Friend");
    const res = mockRes();
    await handler(
      {
        method: "GET",
        url: "/api/home-api?p=notes-gate",
        headers: { cookie: `yl_home_session=${token}` },
        query: { p: "notes-gate" },
      },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Study guides, plans, and blueprints/);
  });


  it("blocks a signed-in stranger", async () => {
    const token = mintSessionToken("stranger@example.net", "Stranger");
    const res = mockRes();
    await handler(
      {
        method: "GET",
        url: "/api/home-api?p=notes-gate",
        headers: { cookie: `yl_home_session=${token}` },
        query: { p: "notes-gate" },
      },
      res
    );
    assert.equal(res.statusCode, 403);
    assert.match(res.body, /cannot open Notes/);
    assert.doesNotMatch(res.body, /Study guides, plans, and blueprints/);
  });
});
