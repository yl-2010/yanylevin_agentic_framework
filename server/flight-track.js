/**
 * Live flight lookup for Personal Agent (Teams / iMessage / home chat).
 * OpenSky Network (anonymous) for positions; FlightAware + FR24 links.
 *
 *   node server/flight-track.js AS287
 *   node server/flight-track.js --tail N12345
 *   node server/flight-track.js --near SEA
 *   node server/flight-track.js --near 47.45,-122.31 --km 40
 *   node server/flight-track.js --json AS287
 */

import { pathToFileURL } from "node:url";

const OPENSKY_STATES = "https://opensky-network.org/api/states/all";
const FETCH_TIMEOUT_MS = 25_000;

/** @type {Record<string, { lat: number, lng: number, label: string }>} */
export const AIRPORT_NEAR = {
  SEA: { lat: 47.4502, lng: -122.3088, label: "Seattle-Tacoma (SEA)" },
  BFI: { lat: 47.53, lng: -122.3019, label: "King County (BFI)" },
  PAE: { lat: 47.9063, lng: -122.2816, label: "Everett (PAE)" },
  SFO: { lat: 37.6213, lng: -122.379, label: "San Francisco (SFO)" },
  LAX: { lat: 33.9416, lng: -118.4085, label: "Los Angeles (LAX)" },
  PDX: { lat: 45.5898, lng: -122.5951, label: "Portland (PDX)" },
};

/**
 * @param {unknown} raw
 */
export function normToken(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * @param {unknown} raw
 */
export function normalizeFlightQuery(raw) {
  const t = normToken(raw);
  if (!t) return "";
  const m = t.match(/^([A-Z]{2,3})(\d{1,4}[A-Z]?)$/);
  if (m) return `${m[1]}${m[2]}`;
  return t;
}

/**
 * Compact callsign for fuzzy match (OpenSky pads with spaces).
 * @param {unknown} raw
 */
export function compactCallsign(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return "";
  return s.replace(/\s+/g, "");
}

/**
 * @param {unknown} flight
 */
export function flightAwareUrl(flight) {
  const q = encodeURIComponent(normalizeFlightQuery(flight) || String(flight || "").trim());
  return `https://flightaware.com/live/flight/${q}`;
}

/**
 * @param {unknown} flight
 */
export function fr24Url(flight) {
  const q = encodeURIComponent(normalizeFlightQuery(flight) || String(flight || "").trim());
  return `https://www.flightradar24.com/${q}`;
}

/**
 * Haversine km.
 * @param {number} lat1
 * @param {number} lng1
 * @param {number} lat2
 * @param {number} lng2
 */
export function distanceKm(lat1, lng1, lat2, lng2) {
  const r = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * @param {number} meters
 */
export function formatAltitude(meters) {
  if (meters == null || !Number.isFinite(meters)) return "";
  const ft = Math.round(meters * 3.28084);
  return `${ft.toLocaleString("en-US")} ft`;
}

/**
 * m/s to knots
 * @param {number} ms
 */
export function msToKnots(ms) {
  if (!Number.isFinite(ms)) return null;
  return Math.round(ms * 1.94384);
}

/**
 * @param {number} deg
 */
export function formatHeading(deg) {
  if (!Number.isFinite(deg)) return "";
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const i = Math.round(deg / 45) % 8;
  return `${Math.round(deg)}° ${dirs[i]}`;
}

/**
 * OpenSky state tuple -> object
 * @param {unknown[]} row
 */
export function parseOpenSkyState(row) {
  if (!Array.isArray(row) || row.length < 17) return null;
  const lat = Number(row[6]);
  const lng = Number(row[5]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    icao24: String(row[0] || "").trim(),
    callsign: String(row[1] || "").trim(),
    originCountry: String(row[2] || "").trim(),
    longitude: lng,
    latitude: lat,
    baroAltitude: finiteOrNull(row[7]),
    onGround: row[8] === true,
    velocity: finiteOrNull(row[9]),
    trueTrack: finiteOrNull(row[10]),
    verticalRate: finiteOrNull(row[11]),
    geoAltitude: finiteOrNull(row[13]),
    squawk: row[14] != null ? String(row[14]).padStart(4, "0") : "",
  };
}

/** @param {unknown} v */
function finiteOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * @param {{ lamin?: number, lomin?: number, lamax?: number, lomax?: number }} box
 * @param {typeof fetch} [fetchFn]
 */
export async function fetchOpenSkyStates(box = {}, fetchFn = fetch) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(box)) {
    if (v != null && Number.isFinite(v)) params.set(k, String(v));
  }
  const url = params.size ? `${OPENSKY_STATES}?${params}` : OPENSKY_STATES;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      signal: ctl.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const err = new Error(`OpenSky HTTP ${res.status}`);
      /** @type {any} */ (err).status = res.status;
      throw err;
    }
    const data = await res.json();
    const states = Array.isArray(data?.states) ? data.states : [];
    /** @type {ReturnType<typeof parseOpenSkyState>[]} */
    const out = [];
    for (const row of states) {
      const p = parseOpenSkyState(row);
      if (p) out.push(p);
    }
    return { time: data?.time ?? null, states: out };
  } finally {
    clearTimeout(t);
  }
}

/**
 * @param {number} lat
 * @param {number} lng
 * @param {number} km
 */
export function bboxAround(lat, lng, km) {
  const d = Math.max(5, Math.min(250, km));
  const dLat = d / 111;
  const dLng = d / (111 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  return {
    lamin: lat - dLat,
    lamax: lat + dLat,
    lomin: lng - dLng,
    lomax: lng + dLng,
  };
}

/**
 * @param {ReturnType<typeof parseOpenSkyState>} state
 */
export function stateToAircraft(state) {
  const callsign = compactCallsign(state.callsign) || state.icao24.toUpperCase();
  const alt = state.baroAltitude ?? state.geoAltitude;
  const knots = msToKnots(state.velocity ?? NaN);
  return {
    icao24: state.icao24,
    callsign,
    originCountry: state.originCountry,
    lat: state.latitude,
    lng: state.longitude,
    onGround: state.onGround,
    altitudeFt: alt != null ? Math.round(alt * 3.28084) : null,
    altitude: formatAltitude(alt),
    speedKnots: knots,
    heading: formatHeading(state.trueTrack ?? NaN),
    headingDeg: state.trueTrack,
    squawk: state.squawk,
    flightaware: flightAwareUrl(callsign),
    fr24: fr24Url(callsign),
  };
}

/**
 * @param {string} query
 * @param {{ fetchFn?: typeof fetch }} [opts]
 */
export async function lookupByFlight(query, opts = {}) {
  const want = normalizeFlightQuery(query);
  if (!want) return { ok: false, error: "missing flight number" };
  const { states, time } = await fetchOpenSkyStates({}, opts.fetchFn);
  const compactWant = want;
  const tailWant = normToken(query);
  /** @type {ReturnType<typeof stateToAircraft>[]} */
  const matches = [];
  for (const s of states) {
    const cs = compactCallsign(s.callsign);
    if (!cs && !s.icao24) continue;
    const hit =
      (cs && (cs === compactWant || cs.startsWith(compactWant) || compactWant.startsWith(cs))) ||
      (tailWant.length >= 5 && cs.includes(tailWant));
    if (!hit) continue;
    matches.push(stateToAircraft(s));
  }
  matches.sort((a, b) => (a.onGround === b.onGround ? 0 : a.onGround ? 1 : -1));
  if (!matches.length) {
    return {
      ok: true,
      found: false,
      query: want,
      time,
      flightaware: flightAwareUrl(want),
      fr24: fr24Url(want),
    };
  }
  const best = matches.find((m) => !m.onGround) || matches[0];
  return {
    ok: true,
    found: true,
    query: want,
    time,
    matchCount: matches.length,
    aircraft: best,
    flightaware: best.flightaware,
    fr24: best.fr24,
  };
}

/**
 * @param {string} reg
 * @param {{ fetchFn?: typeof fetch }} [opts]
 */
export async function lookupByTail(reg, opts = {}) {
  const want = normToken(reg);
  if (want.length < 3) return { ok: false, error: "tail number too short" };
  const { states, time } = await fetchOpenSkyStates({}, opts.fetchFn);
  /** @type {ReturnType<typeof stateToAircraft>[]} */
  const matches = [];
  for (const s of states) {
    const cs = compactCallsign(s.callsign);
    if (cs.includes(want) || s.icao24.toLowerCase() === want.toLowerCase()) {
      matches.push(stateToAircraft(s));
    }
  }
  if (!matches.length) {
    return {
      ok: true,
      found: false,
      query: want,
      time,
      flightaware: `https://flightaware.com/live/${want}`,
      fr24: `https://www.flightradar24.com/data/aircraft/${want.toLowerCase()}`,
    };
  }
  const best = matches.find((m) => !m.onGround) || matches[0];
  return { ok: true, found: true, query: want, time, aircraft: best, matchCount: matches.length };
}

/**
 * @param {number} lat
 * @param {number} lng
 * @param {{ km?: number, limit?: number, label?: string, fetchFn?: typeof fetch }} [opts]
 */
export async function nearbyFlights(lat, lng, opts = {}) {
  const km = opts.km ?? 45;
  const limit = Math.min(25, Math.max(1, opts.limit ?? 12));
  const box = bboxAround(lat, lng, km);
  const { states, time } = await fetchOpenSkyStates(box, opts.fetchFn);
  /** @type {{ aircraft: ReturnType<typeof stateToAircraft>, distKm: number }[]} */
  const ranked = [];
  for (const s of states) {
    if (s.onGround) continue;
    const alt = s.baroAltitude ?? s.geoAltitude;
    if (alt != null && alt < 100) continue;
    const distKm = distanceKm(lat, lng, s.latitude, s.longitude);
    if (distKm > km) continue;
    ranked.push({ aircraft: stateToAircraft(s), distKm });
  }
  ranked.sort((a, b) => a.distKm - b.distKm);
  return {
    ok: true,
    time,
    center: { lat, lng, label: opts.label || "" },
    radiusKm: km,
    count: ranked.length,
    aircraft: ranked.slice(0, limit).map((r) => ({
      ...r.aircraft,
      distKm: Math.round(r.distKm * 10) / 10,
    })),
  };
}

/**
 * @param {string} place
 */
export function resolveNearCenter(place) {
  const key = String(place || "").trim().toUpperCase();
  if (AIRPORT_NEAR[key]) {
    const a = AIRPORT_NEAR[key];
    return { lat: a.lat, lng: a.lng, label: a.label };
  }
  const parts = String(place).split(/[,\s]+/).map((p) => p.trim());
  if (parts.length >= 2) {
    const lat = Number(parts[0]);
    const lng = Number(parts[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return { lat, lng, label: `${lat}, ${lng}` };
    }
  }
  return null;
}

/**
 * Plain-text summary for Teams / iMessage (no widgets).
 * @param {Awaited<ReturnType<typeof lookupByFlight>>} result
 */
export function formatFlightLookupText(result) {
  if (!result.ok) return `Could not look up that flight: ${result.error || "error"}.`;
  const q = result.query || "";
  if (!result.found || !result.aircraft) {
    return (
      `No live position on OpenSky for ${q} right now (maybe on ground, not transmitting, or outside coverage).\n` +
      `FlightAware: ${result.flightaware}\n` +
      `Flightradar24: ${result.fr24}`
    );
  }
  const a = result.aircraft;
  const lines = [
    `${a.callsign} · ${a.onGround ? "on ground" : "airborne"}`,
    a.onGround ? null : `Alt ${a.altitude} · ${a.speedKnots != null ? `${a.speedKnots} kt` : "speed n/a"} · ${a.heading || "heading n/a"}`,
    `Position ${a.lat.toFixed(3)}, ${a.lng.toFixed(3)}`,
    `FlightAware: ${a.flightaware}`,
    `FR24: ${a.fr24}`,
  ].filter(Boolean);
  return lines.join("\n");
}

/**
 * @param {Awaited<ReturnType<typeof nearbyFlights>>} result
 */
export function formatNearbyText(result) {
  if (!result.ok) return "Could not load nearby aircraft.";
  const label = result.center.label || `${result.center.lat}, ${result.center.lng}`;
  if (!result.aircraft.length) {
    return `No aircraft in the air within ~${result.radiusKm} km of ${label} on OpenSky right now.`;
  }
  const rows = result.aircraft.map((a) => {
    const alt = a.altitudeFt != null ? `${a.altitudeFt} ft` : "?";
    const spd = a.speedKnots != null ? `${a.speedKnots} kt` : "?";
    return `${a.callsign} · ${a.distKm} km · ${alt} · ${spd}`;
  });
  return [`Up to ${result.radiusKm} km from ${label}:`, ...rows].join("\n");
}

/**
 * Map pin payload for chat widget.
 * @param {NonNullable<Awaited<ReturnType<typeof lookupByFlight>>["aircraft"]>} a
 */
export function aircraftMapPin(a) {
  const status = a.onGround ? "on ground" : `${a.altitude || "airborne"}`;
  return {
    id: a.icao24 || a.callsign,
    lat: a.lat,
    lng: a.lng,
    title: a.callsign,
    subtitle: status,
    description: a.onGround
      ? `${a.callsign} is on the ground per OpenSky. Links: FlightAware and FR24 in the bubble.`
      : `${a.callsign} at ${a.altitude}, ${a.speedKnots != null ? `${a.speedKnots} knots` : "speed unknown"}, heading ${a.heading}. Live ADS-B via OpenSky.`,
  };
}

/**
 * @param {string[]} argv
 */
export async function runFlightTrackCli(argv) {
  const args = argv.slice(2);
  const json = args.includes("--json");
  const filtered = args.filter((a) => a !== "--json");

  if (!filtered.length || filtered.includes("-h") || filtered.includes("--help")) {
    return {
      ok: true,
      help: [
        "node server/flight-track.js <flight>     e.g. AS287, UA2405",
        "node server/flight-track.js --tail N123AB",
        "node server/flight-track.js --near SEA",
        "node server/flight-track.js --near 47.45,-122.31 --km 40",
        "node server/flight-track.js --json AS287",
      ].join("\n"),
    };
  }

  try {
    if (filtered[0] === "--near") {
      const place = filtered[1] || "SEA";
      let km = 45;
      const kmIdx = filtered.indexOf("--km");
      if (kmIdx >= 0 && filtered[kmIdx + 1]) km = Number(filtered[kmIdx + 1]);
      const center = resolveNearCenter(place);
      if (!center) {
        return { ok: false, error: `unknown --near ${place}; use SEA, BFI, PAE, or lat,lng` };
      }
      const result = await nearbyFlights(center.lat, center.lng, { km, label: center.label });
      return json
        ? result
        : { ok: true, text: formatNearbyText(result), ...result };
    }

    if (filtered[0] === "--tail") {
      const tail = filtered[1];
      if (!tail) return { ok: false, error: "missing tail after --tail" };
      const result = await lookupByTail(tail);
      const text = result.found && result.aircraft
        ? formatFlightLookupText({ ...result, found: true, aircraft: result.aircraft })
        : formatFlightLookupText({ ...result, found: false, query: result.query });
      return json ? result : { ok: true, text, ...result };
    }

    const flight = filtered[0];
    const result = await lookupByFlight(flight);
    const text = formatFlightLookupText(result);
    return json ? result : { ok: true, text, ...result };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

const isMain =
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const out = await runFlightTrackCli(process.argv);
  if (out.help) {
    console.log(out.help);
    process.exit(0);
  }
  if (!out.ok) {
    console.error(out.error || "error");
    process.exit(1);
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(out.text || JSON.stringify(out));
  }
}