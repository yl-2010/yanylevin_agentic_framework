import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  encodeHomeRouteId,
  decodeHomeRouteId,
  recoverHomeHashSplit,
} from "./home-route-id.js";

describe("home route ids", () => {
  it("leaves plain slugs alone", () => {
    assert.equal(encodeHomeRouteId("french-2"), "french-2");
    assert.equal(decodeHomeRouteId("french-2"), "french-2");
    assert.equal(decodeHomeRouteId("HW%20Sep%203%20Essay"), "HW Sep 3 Essay");
  });

  it("round-trips Finder names with #, accents, and spaces", () => {
    const id = "QA Sep 3 #1 SAMPLE TITLE Été 2030";
    const enc = encodeHomeRouteId(id);
    assert.equal(enc.includes("#"), false);
    assert.equal(enc.includes("%"), false);
    assert.equal(decodeHomeRouteId(enc), id.normalize("NFC"));
  });

  it("keeps a drag from turning # into a URL fragment", () => {
    const href = `/home/todo/${encodeHomeRouteId(
      "QA Sep 3 #1 SAMPLE TITLE Été 2030"
    )}?class=french-2`;
    const parsed = new URL(href, "https://yanylevin.com");
    assert.equal(parsed.hash, "");
    assert.equal(parsed.searchParams.get("class"), "french-2");
    assert.equal(
      decodeHomeRouteId(parsed.pathname.split("/").pop()),
      "QA Sep 3 #1 SAMPLE TITLE Été 2030"
    );
  });

  it("rebuilds an old %23 drag that split on #", () => {
    const { id, params } = recoverHomeHashSplit(
      "QA Sep 3 ",
      new URLSearchParams(),
      "#1%20SAMPLE%20TITLE%20%C3%89t%C3%A9%202030?class=french-2"
    );
    assert.equal(id, "QA Sep 3 #1 SAMPLE TITLE Été 2030");
    assert.equal(params.get("class"), "french-2");
  });

  it("does not steal a normal #section hash", () => {
    const { id, params } = recoverHomeHashSplit(
      "essay",
      new URLSearchParams("class=world-lit"),
      "#notes"
    );
    assert.equal(id, "essay");
    assert.equal(params.get("class"), "world-lit");
  });
});
