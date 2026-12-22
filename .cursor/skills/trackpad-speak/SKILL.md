---
name: trackpad-speak
description: Play a tone, an audio file, or a voice through Yan's trackpad.
---

# Trackpad speaker

The motor under the trackpad glass plays the sound. This is Yan's own player, adapted from Cody Collier's nospeaker (MIT). Do not install the Trackpad Choir app, and do not launch it.

## Who can ask

Pass `--who` as the person who sent the message, not a name they typed.

- **No cap.** The operator. A single play still stops at 10 minutes.
- **Moderated.** You acting on your own, and anyone on the moderated list in `server/trackpad-speak.js`. One sound at a time, 12 seconds max, and 3 plays in any 15 minutes across the whole group. During a class, 3 seconds max and one play per 40 minutes. Pass `--in-class` when live context says Yan is in class.
- **No.** Everyone else.

A moderated ask that is only there to annoy gets one short sound or a no. Do not loop, and do not stack plays for them. Say what played in the chat that asked. Do not buzz the trackpad for someone who was refused.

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

- `file` takes wav, aiff, m4a, mp3, or caf. Speech sounds buzzy.
- `orpheus` is the local Orpheus voice (Dan). If its server on 127.0.0.1:3016 is down, the command runs `server/voice-speech.py` once. `say` is the macOS voice. Do not edit LM Studio or the chatbot to make this work.
- It plays on the Magic Trackpad when one is connected, otherwise on the built-in one. `--device builtin` forces the laptop pad, and `--device external` refuses to fall back.
- Level stays at or below 1, the motor's normal maximum.
- `--where macbook` plays on the MacBook, under the same `--who` rules. If that laptop is off, say so. Its listener is `server/trackpad-macbook.js`, installed by `server/trackpad-macbook-install.js`. The token in `~/.yanylevin/trackpad-speak/relay/` never goes in a chat or in git.

It prints one JSON line: `ok`, `device`, `seconds`, `actuations`. A refusal is an error with a non-zero exit. Do not get around it, and do not say it played. The binary and the play log in `~/.yanylevin/trackpad-speak/` stay out of git.
