import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aircraftMapPin,
  bboxAround,
  compactCallsign,
  distanceKm,
  formatFlightLookupText,
  lookupByFlight,
  nearbyFlights,
  normalizeFlightQuery,
  parseOpenSkyState,
  resolveNearCenter,
} from "./flight-track.js";

const SAMPLE_ROW = [
  "a1b2c3",
  "AS123 ",
  "United States",
  1,
  1,
  -122.3,
  47.6,
  9144,
  false,
  200,
  270,
  0,
  null,
  9200,
  "1200",
  false,
  0,
];

describe("flight-track", () => {
  it("normalizes flight numbers", () => {
    assert.equal(normalizeFlightQuery("as 123"), "AS123");
    assert.equal(normalizeFlightQuery("DAL456"), "DAL456");
  });

  it("parses OpenSky state tuples", () => {
    const s = parseOpenSkyState(SAMPLE_ROW);
    assert.ok(s);
    assert.equal(compactCallsign(s.callsign), "AS123");
    assert.equal(s.latitude, 47.6);
    assert.equal(s.onGround, false);
  });

  it("matches a flight in mocked states", async () => {
    const mock = async () => ({
      ok: true,
      json: async () => ({ time: 1, states: [SAMPLE_ROW] }),
    });
    const r = await lookupByFlight("AS123", { fetchFn: mock });
    assert.equal(r.found, true);
    assert.equal(r.aircraft?.callsign, "AS123");
    assert.match(r.aircraft?.flightaware, /flightaware/);
  });

  it("formats nearby with distance sort", async () => {
    const far = [...SAMPLE_ROW];
    far[6] = 48.0;
    const mock = async () => ({
      ok: true,
      json: async () => ({ time: 1, states: [SAMPLE_ROW, far] }),
    });
    const center = resolveNearCenter("SEA");
    assert.ok(center);
    const r = await nearbyFlights(center.lat, center.lng, { km: 80, fetchFn: mock });
    assert.ok(r.aircraft.length >= 1);
    assert.equal(r.aircraft[0].callsign, "AS123");
  });

  it("bbox grows with km", () => {
    const b = bboxAround(47, -122, 50);
    assert.ok(b.lamax - b.lamin > 0.5);
  });

  it("distanceKm is sane", () => {
    const d = distanceKm(47.45, -122.31, 47.46, -122.32);
    assert.ok(d > 0 && d < 5);
  });

  it("text when not found still has links", () => {
    const t = formatFlightLookupText({
      ok: true,
      found: false,
      query: "ZZ999",
      flightaware: "https://flightaware.com/live/flight/ZZ999",
      fr24: "https://www.flightradar24.com/ZZ999",
    });
    assert.match(t, /FlightAware/);
    assert.match(t, /Flightradar24/);
  });

  it("map pin has description", () => {
    const pin = aircraftMapPin({
      callsign: "AS1",
      icao24: "abc",
      lat: 47,
      lng: -122,
      onGround: false,
      altitude: "30,000 ft",
      speedKnots: 400,
      heading: "270° W",
      flightaware: "https://example.com",
      fr24: "https://example.com",
    });
    assert.equal(pin.title, "AS1");
    assert.match(pin.description, /OpenSky/);
  });
});