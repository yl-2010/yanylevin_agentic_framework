---
name: personal-agent-flight-track
description: >-
  Live flight lookup for @agent in Teams, iMessage, and home chat. Flight number,
  tail number, or aircraft near an airport. Use when someone asks to track a
  flight, where a plane is, or what's airborne nearby.
disable-model-invocation: true
---

# Flight track (chat)

Alex and Yan can ask in natural language. You run the CLI and answer in plain text. On iOS or /home chat, add a map pin when you have a live position.

## CLI

From repo root:

```bash
node server/flight-track.js AS287
node server/flight-track.js --tail N212AL
node server/flight-track.js --near SEA
node server/flight-track.js --near 47.45,-122.31 --km 40
node server/flight-track.js --json AS287
```

`--near` airports: SEA, BFI, PAE, PDX, SFO, LAX (or `lat,lng`).

Data is OpenSky Network ADS-B (anonymous). No API key. Coverage gaps mean "not on OpenSky" does not mean the flight does not exist. Always include FlightAware and Flightradar24 links from the script output.

## Chat triggers (examples)

| User says | You do |
| --- | --- |
| track AS287 / where is United 2405 | `node server/flight-track.js <number>` |
| tail N12345 / reg N212AL | `node server/flight-track.js --tail <reg>` |
| planes near Seattle / what's up over SEA | `node server/flight-track.js --near SEA` |
| flights near me | Yan only: read phone-location skill for lat/lng, then `--near lat,lng` |

## Reply style

**Teams / iMessage:** plain text only. Paste the CLI summary (altitude, speed, heading, links). No widget fences.

**iOS or /home web chat:** short bubble plus one map pin when `found` and lat/lng exist. Read chat-widgets skill:

```widgets
{"pins":[{"id":"<icao>","lat":...,"lng":...,"title":"<callsign>","subtitle":"airborne · 32,000 ft","description":"..."}]}
```

Description is 1-2 sentences on the card (see chat-widgets skill).

## Limits

OpenSky rate-limits anonymous clients. One lookup per user message is fine. Do not poll in a loop in chat; for recurring checks, use a future agent or ask them to message again.