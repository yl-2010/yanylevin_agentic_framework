# Craft

Checked in Blender 5.3.1 on the Mac Studio (M3 Ultra, 60 GPU cores) on 2026-12-22.

## What makes it look filmed

- **Light first.** Pick one main light with a direction, and let the rest be weaker and another color. Behind or beside the subject is almost always better than in front. Leave part of the frame dark. A flat, even scene is the most common reason 3D looks cheap.
- **Depth.** Something near the lens, the subject, and something far. Far things are paler and lower in contrast. Paint that into their material when you can, because haze costs render time.
- **Lens.** 60 to 100 mm for a portrait or a product, 24 to 35 for a place. The f-number depends on scene scale, so judge the blur by eye. Keep focus on the eyes, or on the thing being talked about.
- **Surfaces.** Nothing has one roughness. Use `vary_roughness`, a fine bump, and rounded edges on every hard part, since the bright line along an edge is what sells metal. A pure black or pure white base color looks fake.
- **Scale cues.** Dust, scratches, moss, stitching, engraving. Small detail near the focus point is worth more than detail everywhere.
- **Camera.** One slow move per shot, eased at both ends, with a trace of `shake`. No orbiting around a subject for its own sake.
- **Motion.** Nothing is ever fully still. Things overlap: the head leads and the body follows, a heavy thing starts late and settles. Write a repeating motion as a function of time and add slow noise so it never loops exactly.
- **Finish.** `kit.lens()` adds a little bloom, fringe, vignette, and grain. If you can point at the effect, halve it.
- **Type.** Few words, big, on screen long enough to read twice. `kit.text` puts them in the scene, so they take its light.

When a highlight is blown out or a color is wrong, find the light that does it. Render the frame at 25% with 16 samples once per light, with that light hidden. It takes seconds each and beats guessing.

Pick odd frame numbers for stills. Evenly spaced ones can land on the same phase of a repeating motion and hide a problem.

## Animals and fur

`creature.py` makes real hair curves with the Principled Hair shader, and the coat follows the rig.

- Build the body from overlapping ellipsoids with `sculpt`. Get the outline right on a bare gray body, from the front and the side, before any fur.
- Two coats: a dense, soft undercoat and fewer, longer, darker guard hairs. Around 400,000 and 130,000 hairs worked for one animal filling the frame.
- Paint length and color with functions. Short on the face, near zero around the eyes and nose, longer on the back and chest. Brush it from nose to tail.
- Light it from behind. The bright rim through the hair is what makes it read as fur.
- Eyes carry the shot. Make them dark, with a clear wet coat and one catchlight that stays through the whole move. Add a blink of 4 to 6 frames, with lids that have their own short coat. A bare lid looks like the eye going dull.
- Give it something to do: breathe, sniff, look at something, think, then move.

What this does well is a small, round, appealing animal in close-up, sitting or turning its head. Full walk cycles, wet fur, big cats, and anything next to real footage of the same animal are much harder. For those, choose a designed look on purpose, such as felt, clay, carved wood, or paper, and give it the same care with light and lens. A good stylized animal beats an almost-real one. Tell the person which one they are getting.

**A character in several shots.** Write one function that builds it, rigged, and call that for every shot. The seeds are fixed, so the coat is the same hair for hair. Never rebuild it by eye for a second scene. A replay is the same scene and the same animation from another camera, so give it a new camera function and nothing else.

## What a frame costs

At 1920x1080, one Blender running, motion blur on:

| Scene | Settings | Seconds a frame |
|---|---|---|
| Metal and glass still, 50% size | 96 samples | 3 to 5 |
| Fur preview, 33% size | 24 samples | 1.5 to 2.5 |
| Fur, 720,000 hairs | 64 samples | 10 to 18 |
| The same with a haze box | 64 samples | 21 |
| The same with a haze box | 128 samples | 40 |
| Fur in EEVEE | | 7, but light stops passing through the hair |

- Ten seconds of film at 24 fps is 240 frames. At 15 seconds each that is an hour.
- The first Cycles frame ever on a Mac takes about 40 seconds longer, while Metal compiles.
- 64 samples with the denoiser is clean at 1080p in a bright scene. Use `--samples 128` for a dark room, glass, or grain that crawls between frames.
- Two Blenders at once finish no sooner than one after the other. Run one.
- To cut cost, in this order: haze boxes, samples, hair and bounces outside the focus, and then `--engine EEVEE` for hard surfaces and graphics.

## Blender 5.3 traps

Older tutorials and your own memory are often about 4.x. Ask the installed copy when you are unsure: `blender -b --python-expr "import bpy; print(...)"`.

- Python writes a `.pyc` into `Blender.app` the first time a script imports some modules, such as `numpy.random` or `xml.etree`. One new file breaks the signature, and macOS then says Blender is damaged and will not open it. Start a script that does not import `kit` first with `import sys; sys.dont_write_bytecode = True`. Blender ignores `PYTHONDONTWRITEBYTECODE`.
- The folders in the app are read-only for the same reason. After you install or upgrade Blender, run `find /Applications/Blender.app/Contents/Resources -type d -exec chmod a-w {} +`. Python packages go outside the app.
- `Action.fcurves` is gone. `kit.fcurves(ob)` finds them in the channelbags.
- The EEVEE engine is `BLENDER_EEVEE`. Materials and worlds always use nodes, so `use_nodes` is gone.
- The compositor is a stack of effects on the scene, `scene.compositor_effects`. `kit.effect("Bloom", strength=.2)` adds a built-in one.
- The Noise texture output is `Factor`. The sky types are `SINGLE_SCATTERING`, `MULTIPLE_SCATTERING`, `PREETHAM`, and `HOSEK_WILKIE`.
- Blender exits 0 when a script fails, unless you pass `--python-exit-code 1`.
- `hash("text")` changes on every run, so a resumed render will not match the frames before it. Seed `random.Random("name")` or numpy.
- `mathutils.noise.noise_vector` and `noise.random` also change each time Blender starts, and the camera jumps where a resumed render picks up. `noise.noise` does not. `kit.drift` is built on it. Before a long render, render one frame twice in separate runs. They should look identical when you flip between them.
- `view_layer.objects` can hold `None` after you delete something. Call `view_layer.update()`.
- Fog in the world shader covers everything and is slow. Use a box with `kit.haze`.

The release notes are at https://developer.blender.org/docs/release_notes/ and the API is at https://docs.blender.org/api/current/.

## A model on a web page

`web.py` turns a model into a small `.glb`. Tested on 2026-12-22: a brass gear with node textures, a clear-coated jewel, and a spin became a 282 KB file that three.js r170 played with its colors, bumps, and animation intact.

```python
import kit, web
kit.reset()
# build the model with kit
web.bake([gear])             # node textures become images. Skip it for plain colors
web.export("gear.glb")       # run with: blender -b --factory-startup --python-exit-code 1 -P model.py
```

```js
import * as THREE from "three";
import { GLTFLoader } from "/2026-wrapped/vendor/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "/2026-wrapped/vendor/jsm/libs/meshopt_decoder.module.js";
const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync("gear.glb");
scene.add(gltf.scene);
const mixer = new THREE.AnimationMixer(gltf.scene);
gltf.animations.forEach(clip => mixer.clipAction(clip).play());   // mixer.update(delta) each frame
```

Metal is black without something to reflect, so set `scene.environment`. Fur, haze, area lights, and lens effects stay in Blender. Rebuild those on the page.
