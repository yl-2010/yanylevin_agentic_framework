---
name: create-video
description: Make a video, animation, or 3D render, with narration, music, and sound. Use for any request for a video, a clip, or a film, except a TikTok.
---

# Create a video

Everything on screen is made in code, in Blender. That covers models, materials, textures, light, animation, and camera.

- "3D", "photorealistic", "cinematic", "AI video", and "like Sora" all mean this. Do not generate a clip, a still, a texture, or a background with an image or video model. Do not download models, photos, or HDRIs.
- If Blender is missing, run `brew install --cask blender`, or say it is missing. A video model is never the fallback.
- The narrator is the one AI asset. Use the real voice model below, not `say`.
- Other tools that draw from code are fine next to Blender, for titles, charts, and editing.
- Footage they already have, such as a phone clip to trim or caption, is plain `ffmpeg` work.

The bar is a launch film from a good studio. The first version that renders is a draft.

More detail, each read when you get there:

- [craft.md](craft.md): what makes 3D look filmed, animals and fur, a character used in many shots, Blender 5.3 traps. Read it before you build.
- [sound.md](sound.md): the voice, music in code, music models, sound effects, and how to check audio you cannot hear. Read it before you write the script.
- `examples/animal.py` with its score, and `examples/watch.py`: two whole films, one soft and one hard-surface. Read the closer one.

## The files here

| File | What it does |
|---|---|
| `kit.py` | Shapes, materials, lights, camera, lens effects, and the render loop |
| `creature.py` | Sculpt, rig, pose, and fur |
| `voice.py` | Casts a narrator, says the lines, listens back |
| `music.py`, `play.swift` | Score, sound effects, and the mix |
| `finish.py` | Contact sheet, encode, and the check of the finished file |
| `web.py` | A Blender model to a `.glb` for a web page |

They save time. Write plain `bpy` whenever they do not do what the shot needs.

## Steps

Work in `~/src/films/<name>/`. Films do not go in this repo, and a restart empties `/private/tmp`.

1. **Script and shot list.** One idea per shot, 2 to 6 seconds each. For every shot, write the first and last frame, the lens, what moves, where the light comes from, and the line spoken over it. Say the lines now, since their real length sets the cuts.
2. **Look.** Build the scene, then render stills and open each one:

   ```bash
   B=(blender -b --factory-startup --python-exit-code 1 -P film.py --)
   "${B[@]}" stills --out out                        # first, middle, and last frame of each shot
   "${B[@]}" stills --out out --frames 31,79,131     # the moments that matter
   ```

   Say what is wrong with the weakest one, fix it, and render it again. Expect four to eight rounds. Do not animate a look you do not like yet.
3. **Preview the whole film.** Every frame, small and rough, with the sound on it. This is where you find a jump, a dead second, or a cut that lands wrong:

   ```bash
   S=$HOME/yanylevin_agentic_framework/.cursor/skills/create-video
   "${B[@]}" preview --out out
   python3 $S/finish.py sheet out/preview sheet.jpg
   python3 $S/finish.py encode out/preview preview.mp4 --audio out/sound.wav
   ```

   A sheet of 24 frames hides fast motion. For each move that matters, open a run of neighboring frames too.
4. **Time it.** Render two frames per shot at final quality with `final --frames`. Seconds per frame times frames is the bill. Say it before you start. If it is over an hour, cut cost first: craft.md has the prices. Do not lower the resolution.
5. **Final.** Full size and full frame rate, in the background. Before you end your turn, give the id of that command to `t3_background_wait`, or it is killed with the turn. Its end wakes you, also when it failed. Then check the frames and finish the video in the same chat. Finish the voice first, because the render takes the GPU and casting then goes from seconds to minutes. A stopped render picks up where it was. Delete the frames of a shot you changed, or pass `--fresh`. If the Mac itself restarted, do not start again on your own. Run `last reboot` and read the newest `ResetCounter` file in `/Library/Logs/DiagnosticReports`. `uvlo` there means it lost power, and other work on this Mac goes down with it, so tell the person and let them decide.

   ```bash
   "${B[@]}" final --out out
   ```

   Open a frame from each shot while it runs, and stop it if something is wrong. Never upscale, and never invent frames in between. For slow motion, retime the animation and render it.
6. **Grade.** Render one frame per shot with `--raw` and put it beside the graded one. If skin, fur, or metal changed color or the shadows lost detail, the grade is too strong.
7. **Encode and check.**

   ```bash
   python3 $S/finish.py encode out/final film.mp4 --fps 24 --audio out/sound.wav
   python3 $S/finish.py check film.mp4 --seconds 8 --cuts 4.0
   ```

   Then open the sheet it writes, and look at the frame on each side of every cut. Open a close-up strip of each fast move too, such as a blink or a turn, since a sheet skips over it:

   ```bash
   ffmpeg -y -start_number 48 -i out/final/%04d.png -frames:v 1 -update 1 -vf "scale=960:-2,tile=4x3" strip.jpg
   ```

   To redo a few frames, `final --frames 47,48,49` writes over just those.

If a shot is still bad and you are out of time, say which one and why when you send it. Do not hope nobody notices.

## Sending it

Follow the personal-agent skill for the channel. A big file goes to Vercel Blob with a yanylevin.com link, and a small one can sit on a page. Say how long it runs, and that you could not hear the sound yourself.

## When you are done

Blender is closed unless a job is running. `pgrep -fl Blender` should show nothing of yours. Keep the film, `film.py`, the score, and the voice lines. Delete `out/`, which is several GB of frames, once the film is approved.
