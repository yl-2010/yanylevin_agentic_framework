/**
 * Gets a three.js world ready behind the loading animation, so nothing is left to do when the page opens.
 *
 * Files that have arrived are not a world that runs. The browser still builds every shader, sends every mesh and
 * texture to the graphics card, and works out the shadows, and it puts each one off until the thing is first on
 * screen. That is the lag after a loading screen, and again at each new scene. This does all of it up front:
 *
 *   import { worldReady } from "/js/world-ready.js?v=1";
 *   await worldReady({
 *     renderer, scene, camera,
 *     target: composer?.readBuffer,       // what the scene is drawn into. Shaders differ between a buffer and the screen
 *     spots: spotsFor(8),                  // places along the scroll, two for each scene
 *     glance: (at) => stage.place(at),    // move everything to where it is at that spot, without drawing. It is called at sixteen places from one spot to the next
 *     visit: (at) => stage.rehearse(at),  // draw the page as it looks there, through its normal frame. null goes back to the real scroll and keeps drawing
 *     progress: (p) => ylLoader.part("draw", p),
 *   });
 *   ylLoader.done();
 *
 * It takes no longer than `limit` and never throws, so a slow phone opens a little early and not never.
 */

const later = (ms = 0) => new Promise((ok) => setTimeout(ok, ms));

/** The next frame. A hidden tab has none, so it waits there until someone looks. */
export function nextFrame() {
  return new Promise((ok) => {
    if (!document.hidden) return requestAnimationFrame(ok);
    document.addEventListener("visibilitychange", () => requestAnimationFrame(ok), { once: true });
  });
}

/** Resolves when the graphics card has finished everything it was given. Reading a pixel would do it too, and freeze the page. */
export async function cardDone(renderer, most = 3000) {
  const gl = renderer.getContext?.();
  if (!gl?.fenceSync || gl.isContextLost()) return;
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const from = performance.now();
  while (performance.now() - from < most) {
    const state = gl.clientWaitSync(sync, 0, 0);
    if (state !== gl.TIMEOUT_EXPIRED) break;
    await later(4);
  }
  gl.deleteSync(sync);
}

/** Every texture a material uses, its own maps and the ones in its uniforms. */
function texturesOf(material, found) {
  const take = (v) => {
    if (Array.isArray(v)) v.forEach(take);
    else if (v?.isTexture && !v.isRenderTargetTexture && !v.isFramebufferTexture) found.add(v);
  };
  for (const key in material) take(material[key]);
  for (const key in material.uniforms || {}) take(material.uniforms[key]?.value);
}

const loaded = (texture) => {
  const image = texture.image;
  if (texture.isDataTexture || texture.isCompressedTexture || texture.isCubeTexture) return true;
  return Boolean(image) && (image.complete ?? true) && (image.naturalWidth ?? image.width ?? 0) > 0;
};

/** Waits until frames come evenly again. */
export async function settle(renderer, most) {
  const from = performance.now();
  let last = await nextFrame();
  let best = 1000;
  let calm = 0;
  while (calm < 14 && performance.now() - from < most) {
    const now = await nextFrame();
    const gap = now - last;
    last = now;
    best = Math.max(4, Math.min(best, gap));
    calm = gap < Math.max(best * 1.7, 20) ? calm + 1 : 0;
  }
  await cardDone(renderer, 500);
}

const drawable = (o) => (o.isMesh || o.isPoints || o.isLine || o.isSprite) && o.material;

/**
 * Tells which visible objects would need a shader the page has not used yet. three.js writes a new shader for every
 * material each time the mix of visible lights changes, so an object counts again under each new mix.
 */
function newcomers(scene) {
  const met = new Map();
  return () => {
    const lights = [];
    const here = [];
    scene.traverseVisible((o) => {
      if (o.isLight && !o.isAmbientLight) lights.push(o.type + (o.castShadow ? 1 : 0) + (o.map ? 1 : 0));
      else if (drawable(o)) here.push(o);
    });
    const mix = `${lights.sort()}|${Boolean(scene.fog)}|${Boolean(scene.environment)}`;
    return here.filter((o) => {
      const key = [o.material].flat().map((m) => m.uuid) + mix;
      const known = met.get(o) || met.set(o, new Set()).get(o);
      return !known.has(key) && known.add(key);
    });
  };
}

/** The spots with `parts` steps between each two, for a look at everything on the way. */
const between = (spots, parts) => spots.flatMap((at, i) => (i ? Array.from({ length: parts }, (_, n) => spots[i - 1] + ((at - spots[i - 1]) * (n + 1)) / parts) : [at]));

export async function worldReady({ renderer, scene, camera, target = null, spots = [], glance = null, visit = null, progress = () => {}, limit = 25000 }) {
  const from = performance.now();
  const late = () => performance.now() - from > limit;
  const unculled = [];
  try {
    // 1. Shaders. The browser builds them side by side on its own threads, as long as nothing is drawn with them yet.
    const waits = [];
    let built = 0;
    const build = (objects) => {
      for (let i = 0; i < objects.length; i += 12) {
        const some = objects.slice(i, i + 12);
        const was = renderer.getRenderTarget();
        renderer.setRenderTarget(target);
        const one = renderer.compileAsync({ traverse: (f) => some.forEach(f), traverseVisible: () => {} }, camera, scene);
        renderer.setRenderTarget(was);
        waits.push(one.catch(() => {}).then(() => { built += 1; }));
      }
    };
    const fresh = newcomers(scene);
    const stops = new Set(spots);
    const known = new Set();
    let breath = performance.now();
    const rest = async () => { if (performance.now() - breath > 12) { await later(); breath = performance.now(); } };
    if (glance) {
      const way = between(spots, 16);
      for (const [i, at] of way.entries()) {
        if (late()) break;
        glance(at);
        const some = fresh();
        some.forEach((o) => known.add(o));
        if (some.length) { stops.add(at); build(some); }
        progress((i / way.length) * 0.15);
        await rest();
      }
    }
    const textures = new Set();
    const others = []; // what no scene shows by itself, such as the sparks of a tap
    scene.traverse((o) => {
      if (!drawable(o)) return;
      for (const m of [o.material, o.customDepthMaterial, o.customDistanceMaterial].flat()) if (m) texturesOf(m, textures);
      if (!known.has(o)) others.push(o);
      if (o.frustumCulled) { unculled.push(o); o.frustumCulled = false; } // so a visit sends what is just out of view too
    });
    for (const map of [scene.environment, scene.background]) if (map?.isTexture && !map.isRenderTargetTexture) textures.add(map);
    for (let i = 0; i < others.length; i += 12) { if (late()) break; build(others.slice(i, i + 12)); await rest(); }
    const start = glance ? 0.15 : 0;
    const till = performance.now() + Math.max(0, Math.min(12000, limit - (performance.now() - from)));
    while (built < waits.length && performance.now() < till) {
      progress(start + (built / waits.length) * (0.4 - start));
      await later(30);
    }

    // 2. Textures, one per turn.
    let sent = 0;
    for (const texture of textures) {
      if (late()) break;
      if (loaded(texture)) {
        try { renderer.initTexture(texture); } catch { /* the first draw will send it */ }
      }
      progress(0.4 + (++sent / textures.size) * 0.1);
      await rest();
    }
    await cardDone(renderer);

    // 3. Every scene drawn once, through the page's own frame, at its real size. Whatever the first two steps
    //    could not know about, such as shadows or a mirror, happens here.
    if (visit) {
      let seen = 0;
      const all = typeof spots[0] === "number" ? [...stops].sort((x, y) => x - y) : [...stops];
      for (const at of all) {
        if (late()) break;
        await visit(at);
        await cardDone(renderer);
        progress(0.5 + (++seen / all.length) * 0.45);
      }
    }
  } catch (err) {
    console.warn("[world-ready]", err);
  }
  unculled.forEach((o) => { o.frustumCulled = true; });
  try {
    await visit?.(null);
    await settle(renderer, 2500);
  } catch (err) { console.warn("[world-ready]", err); }
  progress(1);
}

/** Places to visit along a page of `scenes` scenes, `per` in each, with the joins between them. */
export function spotsFor(scenes, per = 2) {
  const all = [];
  for (let i = 0; i <= scenes * per; i += 1) all.push(Math.min(scenes - 0.001, i / per));
  return all;
}
