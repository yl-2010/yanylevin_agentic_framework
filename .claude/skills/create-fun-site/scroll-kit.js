/**
 * Parts for a three.js page that scroll moves a camera through. Copy the ones you need into the page's folder.
 * They hold no look of their own, and the motion is yours to design, or every page made with them moves alike.
 * 3d.md, "Words that stand in the world" and "Moves", says when to use them. The loading animation and the code that gets
 * a world ready behind it are not here. Every page loads those two from /js, and "Loading" in 3d.md shows how.
 */
import { Euler, PerspectiveCamera, Quaternion, Vector3 } from "three";

/**
 * Draws a CSS3DRenderer layer so that one of its pixels is about one pixel of the screen at `reading`, the
 * distance at which people read. Use the same world units and the same camera as for the WebGL scene.
 * Drawn in world units, the browser enlarges the layer 100 times or more, and an iPhone's rounding of the
 * layer's center then moves the text by about 20 pixels. Chrome does not show it.
 *
 *   const drawText = textLayer(new CSS3DRenderer({ element }), cssScene, 6);
 *   drawText(camera);   // every frame, after the camera has moved
 */
export function textLayer(renderer, scene, reading) {
  const eye = new PerspectiveCamera();
  return (camera) => {
    const k = renderer.getSize().height / (2 * reading * Math.tan((camera.fov * Math.PI) / 360));
    scene.scale.setScalar(k);
    scene.updateMatrixWorld(true);
    eye.projectionMatrix.copy(camera.projectionMatrix);
    eye.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    camera.getWorldPosition(eye.position).multiplyScalar(k);
    camera.getWorldQuaternion(eye.quaternion);
    eye.updateMatrixWorld(true);
    renderer.render(scene, eye);
  };
}

/**
 * Where the camera stands so that a flat w by h box at `center` fills one rectangle of the screen, such as
 * the half that the words leave free. Works for any aspect, so each layout only names its own rectangle.
 *
 *   fitBox({ fov: 38, width: 1440, height: 900 }, center, 12, 8, { yaw: 0.2, pitch: 0.1, rect: [700, 60, 1400, 840] })
 *
 * rect is [left, top, right, bottom] in CSS pixels. yaw and pitch are radians, and a positive pitch looks
 * down. slack over 1 leaves room. A deep object needs some, since its near side looks larger than the box.
 */
export function fitBox(view, center, w, h, { yaw = 0, pitch = 0, rect = [0, 0, view.width, view.height], slack = 1 } = {}) {
  const pixel = (2 * Math.tan((view.fov * Math.PI) / 360)) / view.height; // the size of a pixel at distance 1
  const [left, top, right, bottom] = rect;
  const distance = Math.max(w / ((right - left) * pixel), h / ((bottom - top) * pixel)) * slack;
  const quaternion = new Quaternion().setFromEuler(new Euler(-pitch, yaw, 0, "YXZ"));
  const x = ((left + right) / 2 - view.width / 2) * pixel * distance;
  const y = (view.height / 2 - (top + bottom) / 2) * pixel * distance;
  return { position: center.clone().sub(new Vector3(x, y, -distance).applyQuaternion(quaternion)), quaternion };
}

/** A point on the curve from a to b that goes through `pass` halfway. Put `pass` beside or over whatever stands between them. */
export function curveThrough(a, pass, b, t, out = new Vector3()) {
  const s = 1 - t;
  const bend = 2 * s * t;
  return out.set(0, 0, 0)
    .addScaledVector(a, s * s - bend / 2)
    .addScaledVector(pass, 2 * bend)
    .addScaledVector(b, t * t - bend / 2);
}

/**
 * Eases toward the scroll position, in screens. It uses real time, never falls more than `lag` screens behind,
 * and goes straight there after a jump, so a press right after a jump or on a slow phone lands on the right scene.
 *
 *   const follow = follower();
 *   const at = follow(scrollY / innerHeight, milliseconds since the last frame);
 */
export function follower({ speed = 10, lag = 1.6, jump = 1.2 } = {}) {
  let at = null;
  let goal = 0;
  return (next, ms) => {
    const moved = Math.abs(next - goal);
    goal = next;
    if (at === null || moved > jump) return (at = goal);
    at = Math.min(goal + lag, Math.max(goal - lag, at));
    at += (goal - at) * (1 - Math.exp((-Math.min(250, ms) / 1000) * speed));
    if (Math.abs(goal - at) < 0.0004) at = goal;
    return at;
  };
}

/**
 * Cuts a long text over as few panels as fit, filled about evenly. `blocks` are its sentences and headings
 * in order. `height(list)` gives the height those blocks take, measured in a hidden element with the final
 * font and width. `heading(block)` is true for a block that has to stay with the one after it.
 */
export function splitBlocks(blocks, height, max, heading = () => false) {
  const cut = (limit) => {
    const panels = [[]];
    blocks.forEach((block, i) => {
      const panel = panels[panels.length - 1];
      const next = heading(block) && i + 1 < blocks.length ? [block, blocks[i + 1]] : [block];
      if (panel.some((b) => !heading(b)) && height([...panel, ...next]) > limit) panels.push([block]);
      else panel.push(block);
    });
    return panels;
  };
  const count = cut(max).length;
  let low = 0;
  let high = max;
  for (let i = 0; i < 9; i += 1) {
    const middle = (low + high) / 2;
    if (cut(middle).length <= count) high = middle;
    else low = middle;
  }
  return cut(high);
}
