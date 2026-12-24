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
 *     spots: [0.5, 1, 1.5, 2],            // places along the scroll, about two for each scene
 *     visit: (at) => stage.rehearse(at),  // draw the page as it looks there, through its normal frame. null goes back to the real scroll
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
async function settle(renderer, most) {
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

export async function worldReady({ renderer, scene, camera, target = null, spots = [], visit = null, progress = () => {}, limit = 25000 }) {
  const from = performance.now();
  const late = () => performance.now() - from > limit;
  try {
    // 1. Shaders, a few at a time. The browser builds them side by side on its own threads.
    const drawn = new Map();
    const textures = new Set();
    scene.traverse((o) => {
      if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite) || !o.material) return;
      for (const m of [o.material, o.customDepthMaterial, o.customDistanceMaterial].flat()) {
        if (!m) continue;
        if (!drawn.has(m)) texturesOf(m, textures);
        drawn.set(m, o);
      }
    });
    for (const map of [scene.environment, scene.background]) if (map?.isTexture && !map.isRenderTargetTexture) textures.add(map);
    const objects = [...new Set(drawn.values())];
    const groups = [];
    for (let i = 0; i < objects.length; i += 4) groups.push(objects.slice(i, i + 4));
    let built = 0;
    const waits = [];
    for (const group of groups) {
      if (late()) break;
      const some = { traverse: (f) => group.forEach(f), traverseVisible: () => {} };
      const was = renderer.getRenderTarget();
      renderer.setRenderTarget(target);
      const one = renderer.compileAsync(some, camera, scene);
      renderer.setRenderTarget(was);
      waits.push(one.catch(() => {}).then(() => progress((++built / groups.length) * 0.3)));
      await later();
    }
    await Promise.race([Promise.all(waits), later(Math.max(0, Math.min(8000, limit - (performance.now() - from))))]);

    // 2. Textures, one per turn.
    let sent = 0;
    for (const texture of textures) {
      if (late()) break;
      if (loaded(texture)) {
        try { renderer.initTexture(texture); } catch { /* the first draw will send it */ }
      }
      progress(0.3 + (++sent / textures.size) * 0.1);
      await later();
    }
    await cardDone(renderer);

    // 3. Every scene drawn once, through the page's own frame, at its real size. Whatever the first two steps
    //    could not know about, such as shadows, a mirror, or a lamp that changes every shader, happens here.
    if (visit) {
      let seen = 0;
      for (const at of spots) {
        if (late()) break;
        await visit(at);
        await cardDone(renderer);
        progress(0.4 + (++seen / spots.length) * 0.55);
      }
      await visit(null);
    }
    await settle(renderer, 2500);
  } catch (err) {
    console.warn("[world-ready]", err);
    try { await visit?.(null); } catch { /* the page's own loop goes on */ }
  }
  progress(1);
}

/** Places to visit along a page of `scenes` scenes, `per` in each, with the joins between them. */
export function spotsFor(scenes, per = 2) {
  const all = [];
  for (let i = 0; i <= scenes * per; i += 1) all.push(Math.min(scenes - 0.001, i / per));
  return all;
}
