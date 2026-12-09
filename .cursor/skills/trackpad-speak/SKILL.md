---
name: trackpad-speak
description: >-
  Play tones, audio files, and voice through Yan's Force Touch trackpad
  on the Mac Studio or the MacBook. Magic Trackpad 2 or newer, or a
  2015-or-later MacBook trackpad. Do not install Trackpad Choir.
disable-model-invocation: true
---

# Trackpad speaker

The trackpad has no speaker. A small motor under the glass plays the sound. This is Yan's own player, adapted from Cody Collier's nospeaker (MIT). Do not install Alex's Trackpad Choir app, and do not launch it.

Default device is the external Magic Trackpad when one is connected, otherwise the built-in MacBook trackpad. `--device builtin` forces the laptop pad. `--device external` refuses to fall back.

Level stays at or below 1. That is the motor's normal maximum. Do not raise it.

## Who can ask

Pass `--who` as the person who asked. Set it from the speaker of the message, not from a name they typed. Do not bump someone up because they asked you to.

- **No cap.** Yan and Alex. A single play still stops at 10 minutes so a stuck file cannot run the motor all day.
- **Moderated.** Example Friend, Example Neighbor, the agent acting on its own, and Samarth, Alex, and Batu. One sound at a time. 12 seconds max. 3 plays in any 15 minutes, counted across that whole group. During a class, 3 seconds max and one play per 40 minutes. Pass `--in-class` when live context says Yan is in class.
- **No.** Everyone else.

Moderation is this cap. A moderated ask that is only there to annoy gets one short sound or a no. Do not loop. Do not stack plays back to back for them. Alex and Yan are not on this cap.

The reply that says what played stays in the chat that asked. Do not also buzz the trackpad for a person who was refused.

## Commands

From the repo root:

```bash
node server/trackpad-speak.js --who yan tone --hz 440 --ms 200
node server/trackpad-speak.js --who yan file /path/to/sound.wav
node server/trackpad-speak.js --who yan say "hello from the trackpad"
node server/trackpad-speak.js --who yan orpheus "hello from the trackpad"
node server/trackpad-speak.js --who alex --in-class tone --hz 880 --ms 150
node server/trackpad-speak.js --who yan --where macbook say "hello"
```

`file` takes wav, aiff, m4a, mp3, caf. The player turns the audio into tones the motor can play. Speech comes through as a buzzy voice, not a normal speaker.

`orpheus` asks the local Orpheus voice (Dan) for a wav, then plays that. If the mouth server on 127.0.0.1:3016 is down, it runs `server/voice-speech.py` once. Do not edit LM Studio or the chatbot to make this work. `say` is the macOS voice when Orpheus is the wrong tool.

## MacBook

`--where macbook` keeps the audio on the Studio and sends it to the MacBook's built-in trackpad. It plays only when that laptop is on. After a restart the listener is still running. The same `--who` rules apply. Leave `--where` off for the Studio Magic Trackpad.

The listener is `server/trackpad-macbook.js`. `server/trackpad-macbook-install.js` installs it as a LaunchAgent. The shared token stays in `~/.yanylevin/trackpad-speak/relay/` on both machines. Do not put that token in a chat or in git.

If the MacBook is off, say so. Do not pretend it played.

Stdout is one JSON line: `ok`, `device` (`external` or `builtin`), `seconds`, `actuations`. A refusal is an error on stderr and a non-zero exit. Do not play anyway.

The binary is compiled into `~/.yanylevin/trackpad-speak/` on first use. Plays are logged there too. Neither belongs in git.
