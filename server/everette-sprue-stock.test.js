import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EVERETTE_SPRUE_PRODUCT_URL,
  isExample NeighborGuestCaller,
  mayStopExample NeighborSprueWatch,
  parseSprueProductAttributes,
  pacificDayKey,
  shouldAttachExample NeighborSprueStockLine,
  teamsTextRequestsStopSprueWatch,
  isSprueWatchStopTeamsMessage,
  teamsMessageStopsExample NeighborSprueWatch,
  sprueStopTeamsReplySuppressed,
} from "./everette-sprue-stock.js";
import { JYPE_TEAMS_CHAT_ID } from "./teams-mention.js";

describe("everette-sprue-stock", () => {
  it("detects Example Neighbor guest callers", () => {
    assert.equal(isExample NeighborGuestCaller({ slug: "example-neighbor" }), true);
    assert.equal(
      isExample NeighborGuestCaller({ email: "neighbor@example.com" }),
      true
    );
    assert.equal(isExample NeighborGuestCaller({ slug: "example-friend" }), false);
  });

  it("parses BCData product_attributes from HTML", () => {
    const html = `var BCData = {"product_attributes":{"sku":"PHX1556","instock":true,"available_to_sell":1,"price":{"without_tax":{"formatted":"$47.49","value":47.49}}}};`;
    const attrs = parseSprueProductAttributes(html);
    assert.equal(attrs?.sku, "PHX1556");
    assert.equal(attrs?.instock, true);
    assert.equal(attrs?.available_to_sell, 1);
    assert.equal(attrs?.price?.without_tax?.formatted, "$47.49");
  });

  it("detects stop asks in Teams @agent text", () => {
    assert.equal(teamsTextRequestsStopSprueWatch("@agent wtf stop ts"), true);
    assert.equal(teamsTextRequestsStopSprueWatch("@agent stop the stock watch"), true);
    assert.equal(teamsTextRequestsStopSprueWatch("@agent what time is spanish"), false);
    assert.equal(
      mayStopExample NeighborSprueWatch(null, "owner@school.example", "@agent wtf stop ts"),
      true
    );
    assert.equal(
      mayStopExample NeighborSprueWatch(
        { slug: "example-neighbor" },
        "",
        "@agent stop this"
      ),
      true
    );
    assert.equal(
      mayStopExample NeighborSprueWatch(
        { slug: "example-friend" },
        "",
        "@agent wtf stop ts"
      ),
      false
    );
  });

  it("detects a JYPE stop aimed at the Sprue watch", () => {
    assert.equal(
      isSprueWatchStopTeamsMessage({
        text: "@agent wtf stop ts",
        threadPreview: "Agent: PHX1556 in stock",
      }),
      true
    );
    assert.equal(
      isSprueWatchStopTeamsMessage({
        text: "@agent stop the homework spam",
        threadPreview: "Alex: calc pset",
      }),
      false
    );
  });

  it("detects Yan or Example Neighbor asking to stop the Sprue watch in JYPE", () => {
    assert.equal(
      teamsMessageStopsExample NeighborSprueWatch({
        chatId: JYPE_TEAMS_CHAT_ID,
        fromMe: true,
        text: "@agent wtf stop ts",
      }),
      true
    );
    assert.equal(
      teamsMessageStopsExample NeighborSprueWatch({
        chatId: JYPE_TEAMS_CHAT_ID,
        guestCaller: { slug: "example-neighbor" },
        text: "stop the plane watch",
      }),
      true
    );
    assert.equal(
      teamsMessageStopsExample NeighborSprueWatch({
        chatId: JYPE_TEAMS_CHAT_ID,
        guestCaller: { slug: "example-friend" },
        text: "stop ts",
      }),
      false
    );
  });

  it("suppresses extra stop replies when the thread is already flooded", () => {
    const preview = [
      "- Agent: Off PHX1556",
      "- Agent: watch is off",
    ].join("\n");
    assert.equal(sprueStopTeamsReplySuppressed(preview), true);
    assert.equal(sprueStopTeamsReplySuppressed("- Yan: hey"), false);
  });

  it("uses Pacific calendar days for the stock line gate", () => {
    const guest = { slug: "example-neighbor" };
    const day = pacificDayKey(new Date("2026-12-15T20:00:00-08:00"));
    assert.match(day, /^2026-12-15$/);
    assert.equal(typeof shouldAttachExample NeighborSprueStockLine(guest), "boolean");
    assert.equal(EVERETTE_SPRUE_PRODUCT_URL.includes("phx1556"), true);
  });
});