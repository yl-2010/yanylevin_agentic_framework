---
name: phone-location
description: Where Yan is or was, how he got there, and coordinates for what is nearby.
---

# Phone location

**Yan only.** The signed-in user must be `you@example.com`. For anyone else, skip this skill and never read these files.

## Where Yan is now

Read `home/you@example.com/.location.json`. It is the iPhone's last known fix, not this Mac: `latitude`, `longitude`, `accuracyMeters`, `timestamp`, `receivedAt`, `source`, motion, `visitKind`, place labels, and sometimes `device` (battery, network, `ssid`, audio).

The phone posts when he moves about 500 m, arrives, leaves, or opens the app. No new post while he sits still is normal, not a failure. He is still at the last pin unless calendar, life-state, or iMessage says he moved. If you mention the age, say "last known at 3:40", not that GPS is broken.

## Where he was, and how he got there

Read these for a question about earlier today, another day, or a trip:

- `home/you@example.com/location/places.md`: stays, with arrive, leave, and how long
- `home/you@example.com/location/trips.md`: walk, bike, car, driven, plane, uber, lyft, and robotaxi paths

They can be a few hours behind the live fix, so say so when it matters. Open `log-YYYY-MM.jsonl` only if those are missing or you need raw coordinates. Do not build a timeline from `.location.json` alone, and do not put history in an answer that did not need it.

A place he goes often has its own card in `brain/places/` (personal-people skill).

Do not use Find My, Mac Shortcuts, or Core Location on the Mac. Do not search Mail for ride receipts in a chat.

For a map or places nearby, use this lat/lng and then the chat-widgets skill. To change how the phone posts, see `docs/IOS_APP.md`.
