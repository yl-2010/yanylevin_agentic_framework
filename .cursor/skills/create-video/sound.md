# Sound

You cannot hear. Everything here is set up so you can still catch most mistakes, and so you say plainly what you could not judge.

Plan it with the shot list, in three columns: what is said, what the music does, and what makes a noise. Sound effects need their own column, or they get forgotten.

## The voice

Qwen3-TTS runs on this Mac, free and with no account. It makes a voice from a description, then says every line by copying that one take. That keeps the narrator the same person all the way through. Cast once per film and never mix takes.

```bash
S=$HOME/yanylevin_agentic_framework/.cursor/skills/create-video
V="$HOME/Library/Application Support/yanylevin/voice-models/qwen3-tts"
ls "$V"                                    # base, voicedesign, venv. If one is gone: python3 $S/voice.py install
"$V/venv/bin/python" $S/voice.py cast  out/voice "A warm, low woman in her forties. Close mic, unhurried."
"$V/venv/bin/python" $S/voice.py speak out/voice lines.json --take 2
```

`lines.json` is `[{"id": "01", "text": "..."}]`. `speak` listens back with Whisper, flags a line that came out wrong, and writes the start time of every word to `times.json`. Say a bad line again with `--only 03` and a different `"seed"` on that line.

- Write for the ear. Short sentences, numbers spelled as they are said, and commas where a person breathes.
- Leave the picture alone for a second or two between lines. A film with no silence sounds like an ad.
- Describe a voice. Do not copy a real person's voice unless that person asked for it.
- Kokoro is also on this Mac, smaller and flatter.

## Music

Write it in code. You choose the note that lands on the cut, and the mood changes on the frame you want. `music.py` plays notes with recorded instruments and mixes them under the voice.

```bash
"$V/venv/bin/python" $S/music.py           # lists the instruments this Mac has
"$V/venv/bin/python" score.py
```

`examples/animal_score.py` is a whole score. The cuts from the shot list go into `Score(cuts=[...])`, and `s.beat(4.0)` gives the beat of a cut.

- Pick a tempo that puts the cuts on beats. At 75 bpm a beat is 0.8 seconds, so a cut at 4.0 seconds is on beat 5.
- Use recordings for anything that should sound like an instrument. An orchestra made of sine waves is the weak spot of music in code. Synthesis is right for pads, drones, risers, wind, and impacts.
- Hold back before the big cut, then open up on it: a wider chord, a new instrument, more low end. Music that does the same thing for the whole film is wallpaper.
- Few parts. Long notes low, one moving line in the middle, one color on top. Leave the range of the voice open while someone talks.
- Vary loudness and timing a little on every note. `play` does.
- Let the last chord ring over the last picture.

The recordings come from GarageBand where this Mac has them, and from MuseScore_General (MIT) for the rest. If that file is missing:

```bash
D="$HOME/Library/Application Support/yanylevin/instruments"; mkdir -p "$D"
curl -L -o "$D/MuseScore_General.sf2" https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf2
```

Others to add when a score needs them: [VSCO 2 CE](https://github.com/sgossner/VSCO-2-CE) and [VCSL](https://github.com/sgossner/VCSL), both public domain, and [GeneralUser GS](https://github.com/mrbumpy409/GeneralUser-GS). Read the license before you ship one. VSCO and VCSL are folders of WAV files, so they need a small sampler of your own.

**When a music model is better.** Use whatever sounds best and fits. A model wins for singing, for a dense and realistic band or orchestra, and when you need a decent bed quickly and no cut has to be hit.

- ACE-Step 1.5 is on this Mac in `~/src/ACE-Step-1.5` (MIT). Its README has the commands.
- [ACE Music V1 Flash](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash) and [Stable Audio 3 Medium](https://github.com/Stability-AI/stable-audio-3) both run on a Mac and need a download. Stable Audio can redo one section of a track. Read the license before a commercial use.

Make a few takes and line up the best one's beats with the cuts, moving the cuts if they can move. Mix it with `music.py` or `ffmpeg` at the levels below.

## Sound effects

Anything that visibly moves near the lens makes a sound. `music.py` has `wind`, `whoosh`, `hit`, `rustle`, and `tick`, all made from filtered noise. Write more in the same way. Under every film goes one quiet bed, such as wind or a room, since true silence sounds like a fault. Put an effect one or two frames early rather than late.

## A loop for a web page

`mix` fades the end, so its file cannot repeat. Use `loop`, with a length that is a whole number of bars:

```python
s = music.Score(bpm=80, seconds=96)      # 32 bars of 4
s.loop("audio/bed.m4a")                  # -20 LUFS, and it checks the seam
```

It lays the ring of the last notes over the start, and it adds a quarter second of the other end on each side. An encoder puts silence at the start of a file, and this keeps that outside the loop:

```js
source.loop = true; source.loopStart = 0.25; source.loopEnd = 0.25 + seconds;
source.start(now, 0.25 + ((now - zero) % seconds));   // zero is when the first layer started
```

- For music that follows the page, write a few layers of the same length and fade their gains. With one `zero` they stay in time, also when one loads late.
- Decoded sound is large. A stereo loop of 96 seconds takes 37 MB at 48 kHz. On a phone, decode it with `new OfflineAudioContext(2, 1, 24000).decodeAudioData(data)`, which halves it and loses what is above 12 kHz.

## Checking what you cannot hear

`mix` prints these and says PROBLEM when one is off:

- Loudness is about -16 LUFS, with the true peak under -1 dB.
- The voice is at least 10 dB over the music in the range where speech lives.
- The music keeps its level in mono, as on a phone.
- How much the music rises or falls at each cut. It should change where you meant it to.

Then open the picture it writes. The top is a spectrogram with a white line at each cut. Notes should start on the line. A solid bright band means harsh noise, and a hole means something did not play. Last, run `voice.py hear film.mp4`, which prints what Whisper hears in the finished film. If it gets the words, they survive the mix.

None of that says whether it sounds good. When the sound matters, ask a person to listen before the film goes anywhere, and always say you have not heard it.
