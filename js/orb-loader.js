/**
 * The yanylevin loading animation: a network of glass beads inside a glass ball.
 * A thin level ring of light rises as the page loads, and each bead comes on like a lamp when it passes.
 * The ending is the same ring going up once more, and the glass is gone below it. It is meant to look like glass and
 * light, so nothing here swells, stretches, waves, or melts together.
 * The network is the "connecting" state of thinking-orbs by Jakub Antalik (MIT).
 *
 * This one file is the page script and the worker. The worker draws on a canvas of
 * its own, so the orb keeps moving while the page is busy building a 3D world.
 *
 * An ordinary page has the markup, and the orb takes the color of --accent:
 *   <div id="stage-loading" class="stage stage-loading" role="status">
 *     <p class="lg-loader-label">Loading</p><canvas class="lg-loader"></canvas></div>
 *   <script src="/js/orb-loader.js?v=2"></script>
 *
 * A 3D page puts the script first in <body>. It makes a cover over everything. Put a preload for it in the head
 * before the other files, or on a slow connection they arrive first and the orb comes late:
 *   <link rel="preload" href="/js/orb-loader.js?v=2" as="script" fetchpriority="high" />
 *   <script src="/js/orb-loader.js?v=2" data-cover data-ink="#ff9a3c" data-ground="#ffdf9e"
 *           data-plan="files:3 build:4 draw:3"></script>
 *   data-ink, data-ground             the color of the beads, and what is behind them
 *   data-ink-dark, data-ground-dark   the same for the dark theme, when the page has two
 *   data-tone="light|dark"            only when the ground is a gradient, which has no brightness to read
 *   data-hold                         ms from the start of the page before the orb shows. 0 on a cover, 1000 on an ordinary
 *                                     page. A page that opens sooner shows no orb, and one that opens just after shows a short fade
 *   data-plan                         the parts of the work and their weights. Without it the orb shows no progress
 *
 * window.ylLoader
 *   part(name, 0..1)   how much of one part of the plan is done. "files" counts the page's preload links by itself
 *   progress(0..1)     the same with one number. Only give it real progress
 *   note(text)         a line under the orb
 *   done()             open the page. Resolves when the orb has gone. Calling it twice is fine
 *   again()            an ordinary page shows the orb once more, from the start. again(true) also waits data-hold first
 *   open               true once the page is open
 * A cover opens by itself when the page's script fails, or when nothing has moved for 25 seconds. The page then
 * has to make sense without its 3D world. Listen for "ylloader-stuck" on window to say what went wrong.
 */
(function orbLoader() {
  "use strict";

  /* ------------------------------------------------------------------ the picture */

  var NODES = 41;
  var REACH = 0.72; // two dots closer than this are joined
  var SIGNALS = 9;
  var HALO = 6.5; // how far a bead's light reaches, in bead radii
  var WANDER = 0.34;
  var THREAD = 0.0048; // the radius of a strand. The same everywhere, because glass does not stretch
  var SPEED = 3.315;
  var TILT = 0.32;
  var LENS = 3.6; // how far the eye is from the middle, in orb radii
  var NET = 0.7; // the network's radius, as a part of the canvas
  var SHELL = 0.965;
  var STRIDE = 12;
  var MAX = NODES * 2 + SIGNALS + 420;

  function hash(a, b) {
    var h = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
    return h - Math.floor(h);
  }

  function noise(x, y) {
    var xi = Math.floor(x);
    var yi = Math.floor(y);
    var fx = x - xi;
    var fy = y - yi;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    var a = hash(xi, yi);
    var b = hash(xi + 1, yi);
    var c = hash(xi, yi + 1);
    var d = hash(xi + 1, yi + 1);
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  }

  var DOTS = [];
  (function () {
    var golden = Math.PI * (3 - Math.sqrt(5));
    for (var i = 0; i < NODES; i++) {
      var y = 1 - (2 * (i + 0.5)) / NODES;
      var r = Math.sqrt(1 - y * y);
      DOTS.push([r * Math.cos(i * golden), y, r * Math.sin(i * golden)]);
    }
    // each dot's four nearest, the strands a signal can run along
    DOTS.forEach(function (d) {
      d.near = DOTS.map(function (e, k) { return [Math.pow(d[0] - e[0], 2) + Math.pow(d[1] - e[1], 2) + Math.pow(d[2] - e[2], 2), k]; })
        .sort(function (m, n) { return m[0] - n[0]; }).slice(1, 5).map(function (m) { return m[1]; });
    });
  })();

  /** The network at a time, already turned toward the eye. Each part is [ax,ay,az, bx,by,bz, ra,rb, kind, alpha, thread, lit]. */
  function network(t, level, cut, flare) {
    var st = Math.sin(TILT);
    var ct = Math.cos(TILT);
    var sy = Math.sin(t * 0.12);
    var cy = Math.cos(t * 0.12);
    var nodes = [];
    var parts = [];
    var halos = [];
    var i;
    var j;
    function turn(x, y, z) {
      var x1 = x * cy + z * sy;
      var z1 = -x * sy + z * cy;
      return [x1, y * ct - z1 * st, y * st + z1 * ct];
    }
    for (i = 0; i < NODES; i++) {
      var d = DOTS[i];
      var x = d[0] + WANDER * (noise(i * 0.31 + 9, t * 0.24) - 0.5);
      var y = d[1] + WANDER * (noise(i * 0.53 + 27, t * 0.21) - 0.5);
      var z = d[2] + WANDER * (noise(i * 0.77 + 55, t * 0.27) - 0.5);
      var len = Math.sqrt(x * x + y * y + z * z);
      var p = turn(x / len, y / len, z / len);
      // A bead comes on as a whole when the level passes it, a little too bright at first, like a lamp.
      var high = (((p[1] * LENS) / (LENS - p[2]) * ct + p[2] * st) * NET) / SHELL; // where it stands in the ball, as the eye sees it
      var over = level - high;
      var lit = Math.min(1, Math.max(0, over / 0.07 + 0.5));
      lit = lit * lit * (3 - 2 * lit) * (1 + 0.7 * Math.exp(-Math.pow((over - 0.12) / 0.13, 2)));
      p.push(0.036 + 0.014 * hash(i, 4.4), x / len, y / len, z / len, lit * (1 + flare), Math.min(1, Math.max(0, (high - cut) / 0.05)));
      nodes.push(p);
    }
    for (i = 0; i < NODES; i++) {
      var a = nodes[i];
      parts.push([a[0], a[1], a[2], a[0], a[1], a[2], a[3], a[3], 0, a[8], 0, a[7]]);
      if (a[7] * a[8] > 0.01) halos.push([a[0], a[1], a[2], a[0], a[1], a[2], a[3], a[3], 3, a[8], 0, a[7]]);
      for (j = i + 1; j < NODES; j++) {
        var b = nodes[j];
        var dx = a[4] - b[4];
        var dy = a[5] - b[5];
        var dz = a[6] - b[6];
        var dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist >= REACH) continue;
        var near = 1 - dist / REACH;
        parts.push([a[0], a[1], a[2], b[0], b[1], b[2], a[3], b[3], 1, Math.min(1, near * 3), THREAD, 0]);
      }
    }
    for (var s = 0; s < SIGNALS; s++) {
      var f = t * 0.42 + s * 7.31;
      var seg = Math.floor(f);
      f -= seg;
      var ia = Math.floor(hash(seg, s * 3.1 + 1.7) * NODES);
      var A = nodes[ia];
      var B = nodes[DOTS[ia].near[Math.floor(hash(seg, s * 5.7 + 4.2) * 4)]];
      f = f * f * (3 - 2 * f);
      var q = [A[0] + (B[0] - A[0]) * f, A[1] + (B[1] - A[1]) * f, A[2] + (B[2] - A[2]) * f];
      parts.push([q[0], q[1], q[2], q[0], q[1], q[2], 0.0125, 0.0125, 2, Math.min(1, 7 * Math.min(f, 1 - f)) * Math.min(A[8], B[8]), 0, 1]);
    }
    parts.sort(function (m, n) {
      return m[2] + m[5] - n[2] - n[5];
    });
    return halos.concat(parts);
  }

  var VERT = [
    "#version 300 es",
    "layout(location=0) in vec2 q; layout(location=1) in vec4 i0; layout(location=2) in vec4 i1; layout(location=3) in vec4 i2;",
    "uniform float uPx, uNet, uLens, uHalo;",
    "flat out vec2 vA, vB; flat out vec4 vR; flat out vec2 vK; out vec2 vP; out float vZ;",
    "void main(){",
    "  vec3 a = i0.xyz, b = vec3(i0.w, i1.xy); float ka = uLens / (uLens - a.z), kb = uLens / (uLens - b.z);",
    "  vA = a.xy * ka * uNet; vB = b.xy * kb * uNet;",
    "  float ra = i1.z * ka * uNet, rb = i1.w * kb * uNet, thin = i2.z * (ka + kb) * .5 * uNet;",
    "  vR = vec4(ra, rb, thin, i2.x); vK = vec2(i2.y, i2.w);",
    "  vec2 d = vB - vA; float l = length(d); vec2 u = l > 1e-5 ? d / l : vec2(1., 0.), n = vec2(-u.y, u.x);",
    "  float pad = (i2.x > 2.5 ? ra * uHalo : i2.x > 1.5 ? ra * 7. : i2.x > .5 ? thin * 9. : ra * 1.1) + 3. / uPx;",
    "  vec2 c = (vA + vB) * .5 + u * q.x * (l * .5 + (l > 1e-5 ? 0. : pad)) + n * q.y * pad;",
    "  vP = c; vZ = mix(a.z, b.z, clamp(dot(c - vA, u) / max(l, 1e-5), 0., 1.));",
    "  gl_Position = vec4(c, 0., 1.);",
    "}",
  ].join("\n");

  // One part of the network: a bead, a straight strand, a signal, or the light around a bead that is on.
  // The light falls off as it does around the lamps of the brain's rank page: a tight core, then very little.
  var FRAG = [
    "#version 300 es",
    "precision highp float;",
    "flat in vec2 vA, vB; flat in vec4 vR; flat in vec2 vK; in vec2 vP; in float vZ; out vec4 o;",
    "uniform float uPx, uNet, uShell, uLevel, uTilt, uCut, uFlare, uHalo; uniform vec3 uInk, uDeep, uLite; uniform float uDark;",
    "float fall(float d){ float f = max(1. - d, 0.); float f2 = f * f, f4 = f2 * f2; return .5 * f4 * f4 + .16 * f2 * f + .025 * f2; }",
    "void main(){",
    "  float kind = vR.w, z = vZ, alpha = vK.x, near = clamp(z * .5 + .5, 0., 1.), px = 1. / uPx;",
    "  if (alpha < .004) discard;",
    "  float dim = mix(.2, 1., near * near * .55 + near * .45);", // the far side recedes
    "  vec3 lamp = mix(uInk, uLite, uDark * .35);",
    "  if (kind > 2.5) {",
    "    float a = fall(length(vP - vA) / (vR.x * uHalo)) * vK.y * mix(.55, 1.6, uDark) * dim * alpha;",
    "    o = vec4(lamp * a, a * mix(1., .0, uDark)); return;",
    "  }",
    "  if (kind > 1.5) {", // a signal is a spark inside the strand
    "    float d = length(vP - vA), core = 1. - smoothstep(vR.x - px, vR.x + px, d);",
    "    vec3 c = mix(uInk, mix(uLite, vec3(1.), .7), uDark); float a = core * alpha * dim, h = fall(d / (vR.x * 7.)) * 1.3 * alpha * dim;",
    "    o = vec4(c * a + lamp * h, a + h * mix(1., 0., uDark)); return;",
    "  }",
    "  if (kind > .5) {",
    "    vec2 e = vB - vA; float l = max(length(e), 1e-5); vec2 u = e / l; float s = dot(vP - vA, u), side = abs(dot(vP - vA, vec2(-u.y, u.x)));",
    "    float soft = px * (1. + .8 * (1. - near)), core = 1. - smoothstep(vR.z - soft, vR.z + soft, side); alpha *= smoothstep(vR.x - px, vR.x + px, s) * smoothstep(vR.y - px, vR.y + px, l - s);",
    "    float y = (vP.y * cos(uTilt) + z * uNet * sin(uTilt)) / uShell; alpha *= smoothstep(uCut - .006, uCut + .006, y);", // the ending: what the light has passed is gone
    "    float gap = uLevel - y, full = smoothstep(-.006, .006, gap), line = exp(-gap * gap / .0004);",
    "    float mid = 1. - smoothstep(0., vR.z, side);", // a lit strand is brightest along its middle, like the lines on the pyramid
    "    vec3 on = mix(uInk, mix(uLite, vec3(1.), .25), mid * uDark * .75 + line * .5); vec3 off = mix(uInk, uLite, mix(.1, .5, uDark));",
    "    float a = core * mix(mix(.14, .2, uDark), mix(.8, .85, uDark), full) * alpha * dim;",
    "    float h = fall(side / (vR.z * 9.)) * full * mix(.16, .55, uDark) * alpha * dim * (1. + uFlare);",
    "    vec3 c = mix(off, on, full); o = vec4(c * a + lamp * h, a + h * mix(1., 0., uDark)); return;",
    "  }",
    "  float r = vR.x; vec2 k = (vP - vA) / r; float d = length(k) * r; if (d > r + 2. * px) discard;",
    "  vec3 n = vec3(k, sqrt(max(1. - dot(k, k), 0.))); float soft = px * (1. + .8 * (1. - near)), cover = 1. - smoothstep(r - soft, r + soft, d);",
    "  float rr = 1. - n.z, on = clamp(vK.y, 0., 1.), hot = clamp(vK.y - 1., 0., 1.);",
    // Off: clear glass, seen by a fine edge and what shines through at the bottom.
    "  float edge = smoothstep(.62, .95, rr); vec3 dry = mix(uInk, uLite, mix(.12, .55, uDark)); float dryA = mix(.1, .07, uDark) + edge * mix(.5, .5, uDark) + .16 * smoothstep(.2, .9, -k.y) * rr;",
    // On: a lamp. White-hot in the middle in the dark, its own full color in the light, with a clean edge.
    "  vec3 hotc = mix(uLite, vec3(1.), .72); vec3 wetD = mix(mix(uInk, uLite, .12), hotc, smoothstep(.05, .85, n.z) * (.3 + .55 * near + .3 * hot));",
    "  vec3 wetL = mix(uDeep, uInk, smoothstep(.0, .7, n.z)); wetL = mix(wetL, uLite, smoothstep(.35, 1., dot(k, normalize(vec2(.45, -.8)))) * .55 + hot * n.z * .45);",
    "  vec3 c = mix(dry, mix(wetL, wetD, uDark), on); float a = mix(dryA, .97, on);",
    // One small sharp reflection.
    "  vec2 w = (k - vec2(-.36, .44)) * mat2(.8, -.6, .6, .8); float e2 = 1.6 * px / r, pane = (1. - smoothstep(.2 - e2, .2 + e2, abs(w.x))) * (1. - smoothstep(.115 - e2, .115 + e2, abs(w.y)));",
    "  float shine = pane * mix(.9, mix(.92, .0, uDark), on) * (.35 + .65 * near);",
    "  a *= dim; float q = cover * alpha; o = vec4(mix(c * a, vec3(1.), shine) * q, mix(a, 1., shine) * q);",
    "}",
  ].join("\n");

  var QUAD = "#version 300 es\nlayout(location=0) in vec2 q; out vec2 v; void main(){ v = q; gl_Position = vec4(q, 0., 1.); }";
  // The orb itself: a clear ball with a fine edge and sharp reflections. It bends the network a little near its edge.
  var GLASS = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v; out vec4 o; uniform sampler2D uTex; uniform float uPx, uShell, uLevel, uTilt, uCut, uDark; uniform vec3 uInk, uDeep, uLite;",
    "vec4 look(vec2 p){ return textureLod(uTex, p * .5 + .5, 0.); }",
    "float px;",
    // A level circle on the ball: x is the line, y the light around it.
    "vec2 circle(float at){ if (abs(at) > .985) return vec2(0.); float R = uShell * sqrt(1. - at * at); vec2 e = vec2(v.x, (v.y - at * cos(uTilt) * uShell) / sin(uTilt)); float q = length(e) - R, w = fwidth(q);",
    "  float far = e.y < 0. ? 1. : .4, t = abs(q) / max(w, 1e-5) * px; return vec2(1. - smoothstep(.6, 1.7, t / px), pow(max(1. - t / .1, 0.), 5.)) * far; }",
    "void main(){",
    "  px = 1. / uPx; float d = length(v) / uShell; vec2 dir = v / max(length(v), 1e-5); float z = sqrt(max(1. - d * d, 0.)), rr = 1. - z, one = px / uShell;",
    "  float in1 = 1. - smoothstep(1. - 1.6 * one, 1., d);",
    "  float bend = smoothstep(.8, 1., d); bend *= bend; vec2 at = v * (1. - bend * .06); vec4 c = look(at);",
    "  float split = bend * .0035; c.r = look(at + dir * split).r; c.b = look(at - dir * split).b; c *= 1. - smoothstep(.985, 1., d);",
    // The front of the ball clears where the light has passed.
    "  float h = v.y / uShell * cos(uTilt) + z * sin(uTilt), keep = in1 * smoothstep(uCut - .008, uCut + .008, h);",
    "  float lineA = smoothstep(1. - 4.5 * one, 1. - 2.8 * one, d), fres = pow(rr, 5.);",
    "  float a = mix(.02, .022, uDark) + fres * mix(.26, .3, uDark); vec3 body = mix(mix(uInk, uLite, .3), uLite, uDark * .5);",
    "  float rim = lineA * (.28 + .72 * pow(abs(dot(dir, normalize(vec2(-.55, .83)))), 3.)) * mix(.75, .8, uDark); vec3 rimC = mix(mix(uInk, uDeep, .2), mix(uLite, vec3(1.), .35), uDark);",
    "  body = mix(body, rimC, rim); a = max(a, rim);",
    // Reflections: one clear window high on the left that follows the curve, a thin one low on the right.
    "  float ang = atan(v.x, v.y) + .66, e = 1.5 * one; float win = (1. - smoothstep(.3 - e, .3 + e, abs(ang))) * smoothstep(.862 - e, .862 + e, d) * (1. - smoothstep(.9 - e, .9 + e, d));",
    "  win *= mix(.35, 1., smoothstep(.862, .9, d)) * mix(.3, 1., smoothstep(.3, -.2, ang)) * (1. - (1. - smoothstep(e * .6, e * 1.6, abs(ang - .06))) * .8);", // the bar across the window
    "  float low = (1. - smoothstep(.2 - e, .2 + e, abs(atan(v.x, -v.y) - .66))) * smoothstep(.905 - e, .905 + e, d) * (1. - smoothstep(.922 - e, .922 + e, d));",
    "  float shine = (win * mix(.85, .34, uDark) + low * mix(.7, .3, uDark)) * keep;",
    "  vec2 ring = circle(uLevel), cut = circle(uCut) * 1.8; vec3 lamp = mix(uInk, uLite, uDark * .35), white = mix(uInk, mix(uLite, vec3(1.), .5), uDark);",
    "  a *= keep; vec4 back = vec4(body * a, a); vec4 r = c + back * (1. - c.a);",
    "  float line = clamp((ring.x * mix(.6, .7, uDark) * step(uCut, uLevel) + cut.x), 0., 1.) * in1, glow = (ring.y * mix(.1, .22, uDark) * step(uCut, uLevel) + cut.y * mix(.22, .5, uDark)) * in1;",
    "  r += vec4(lamp * glow, glow * mix(1., 0., uDark)) * (1. - r.a * (1. - uDark)); r = mix(r, vec4(white, 1.), line);",
    "  r = r * (1. - shine) + vec4(mix(vec3(1.), uLite, uDark * .45) * shine, shine); o = r;",
    "}",
  ].join("\n");

  function program(gl, vs, fs) {
    var p = gl.createProgram();
    [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].forEach(function (s) {
      var sh = gl.createShader(s[0]);
      gl.shaderSource(sh, s[1]);
      gl.compileShader(sh);
      gl.attachShader(p, sh);
    });
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error("orb: " + gl.getProgramInfoLog(p) + gl.getShaderInfoLog(gl.getAttachedShaders(p)[1]));
    var u = {};
    for (var i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
      var name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p: p, u: u };
  }

  function glPainter(canvas) {
    var gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: "low-power" });
    if (!gl) return null;
    var net = program(gl, VERT, FRAG);
    var glass = program(gl, QUAD, GLASS);
    var corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    var data = new Float32Array(MAX * STRIDE);
    var buffer = gl.createBuffer();
    var vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
    for (var i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i + 1);
      gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, STRIDE * 4, i * 16);
      gl.vertexAttribDivisor(i + 1, 1);
    }
    var tex = gl.createTexture();
    var fbo = gl.createFramebuffer();
    var side = 0;
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    return function (s) {
      if (gl.isContextLost()) return;
      if (side !== canvas.width) {
        side = canvas.width;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, side, side, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(function (k) { gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE); });
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
      var parts = network(s.t, s.level, s.cut, s.flare);
      var n = Math.min(parts.length, MAX);
      for (var i = 0; i < n; i++) for (var j = 0; j < STRIDE; j++) data[i * STRIDE + j] = parts[i][j];
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, n * STRIDE);
      gl.viewport(0, 0, side, side);
      gl.clearColor(0, 0, 0, 0);
      function set(prog) {
        var u = prog.u;
        gl.useProgram(prog.p);
        gl.uniform1f(u.uPx, side / 2);
        gl.uniform1f(u.uNet, NET);
        gl.uniform1f(u.uLens, LENS);
        gl.uniform1f(u.uShell, SHELL);
        gl.uniform1f(u.uHalo, HALO);
        gl.uniform1f(u.uTilt, TILT);
        gl.uniform1f(u.uLevel, s.level);
        gl.uniform1f(u.uCut, s.cut);
        gl.uniform1f(u.uFlare, s.flare);
        gl.uniform1f(u.uDark, s.dark ? 1 : 0);
        gl.uniform3fv(u.uInk, s.ink);
        gl.uniform3fv(u.uDeep, s.deep);
        gl.uniform3fv(u.uLite, s.lite);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      set(net);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.BLEND);
      set(glass);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
  }

  /** For a browser with no WebGL 2: the same network, flat. */
  function flatPainter(canvas) {
    var ctx = canvas.getContext("2d");
    if (!ctx) return null;
    return function (s) {
      var h = canvas.width / 2;
      var R = h * NET;
      function css(c, a) { return "rgba(" + c.map(function (x) { return Math.round(x * 255); }).join(",") + "," + a.toFixed(3) + ")"; }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.globalAlpha = s.cut > 1 ? 0 : 1;
      network(s.t, s.level, s.cut, 0).forEach(function (p) {
        if (p[8] === 3) return;
        var ka = LENS / (LENS - p[2]);
        var kb = LENS / (LENS - p[5]);
        var z = (p[2] + p[5]) / 4 + 0.5;
        var y = ((((p[1] + p[4]) / 2) * Math.cos(TILT) + ((p[2] + p[5]) / 2) * Math.sin(TILT)) * NET) / SHELL;
        if (y < s.cut) return;
        var full = y < s.level ? 1 : 0.3;
        ctx.strokeStyle = ctx.fillStyle = css(p[8] === 2 ? s.lite : s.ink, p[9] * full * (0.25 + 0.75 * z));
        ctx.beginPath();
        if (p[8] === 1) {
          ctx.lineWidth = p[10] * 2 * R;
          ctx.moveTo(h + p[0] * ka * R, h - p[1] * ka * R);
          ctx.lineTo(h + p[3] * kb * R, h - p[4] * kb * R);
          ctx.stroke();
        } else {
          ctx.arc(h + p[0] * ka * R, h - p[1] * ka * R, p[6] * ka * R, 0, 7);
          ctx.fill();
        }
      });
    };
  }

  var LEAVE = 0.48; // seconds the ending takes
  function ramp(a, b, x) { x = Math.min(1, Math.max(0, (x - a) / (b - a))); return x * x * (3 - 2 * x); }

  /** Runs in the worker, or on the page when the browser cannot hand a canvas to a worker. */
  function makeOrb(canvas, onReady) {
    var paint = null;
    try { paint = glPainter(canvas); } catch (e) { if (typeof console !== "undefined") console.warn(e); }
    if (!paint) { try { paint = flatPainter(canvas); } catch (e) { /* the canvas already belongs to WebGL */ } }
    var s = { t: 0, level: 1.3, gone: 0, dark: false, ink: [0, 0, 0], deep: [0, 0, 0], lite: [1, 1, 1] };
    var goal = 1; // of the way up, where the color stands
    var shown = 1;
    var still = false;
    var running = false;
    var leaving = 0;
    var held = false;
    var last = 0;
    var first = true;
    var raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame.bind(self) : function (f) { return setTimeout(function () { f(performance.now()); }, 16); };

    function frame(now) {
      if (!running) return;
      var dt = Math.min(0.05, last ? (now - last) / 1000 : 0);
      last = now;
      if (held) dt = 0;
      if (!still) s.t += dt * SPEED;
      shown += (goal - shown) * (1 - Math.exp(-dt * (leaving ? 20 : 4.5)));
      if (Math.abs(goal - shown) < 0.001) shown = goal;
      s.level = shown >= 1 ? 1.3 : -1.06 + shown * 2.14;
      if (leaving) s.gone = Math.min(1, s.gone + dt / LEAVE);
      // The ending: the ring of light goes up once more, and below it the glass is gone. Nothing grows, moves, or melts.
      s.cut = s.gone >= 1 ? 1.2 : s.gone ? -1.02 + 2.03 * ramp(0.1, 1, s.gone) : -1.2;
      if (paint) paint({ t: s.t, level: s.level, cut: s.cut, flare: 0.4 * ramp(0, 0.25, s.gone), dark: s.dark, ink: s.ink, deep: s.deep, lite: s.lite });
      if (first) { first = false; onReady(!!paint); }
      if (still && shown === goal && !leaving) { running = false; return; }
      raf(frame);
    }
    function wake() {
      if (running || !canvas.width) return;
      running = true;
      last = 0;
      raf(frame);
    }
    return function (m) {
      if (m.size && canvas.width !== m.size) canvas.width = canvas.height = m.size;
      if (m.ink) { s.ink = m.ink; s.deep = m.deep; s.lite = m.lite; s.dark = m.dark; }
      if ("still" in m) still = m.still;
      if ("t" in m) s.t = m.t; // a set moment, for tests
      if ("progress" in m) { goal = m.progress == null ? 1 : m.progress; if (m.jump) shown = goal; }
      if ("leave" in m) { leaving = m.leave; if (!leaving) s.gone = 0; else goal = 1; }
      if ("gone" in m) s.gone = m.gone; // a set moment of the ending, for tests
      held = !!m.hold;
      if (m.stop) { running = false; return; }
      wake();
    };
  }

  if (typeof document === "undefined") {
    var tell = null;
    self.onmessage = function (e) {
      if (e.data.canvas) tell = makeOrb(e.data.canvas, function () {});
      if (tell) tell(e.data);
    };
    return;
  }

  /* ------------------------------------------------------------------ the page */

  if (window.ylLoader) return;
  var script = document.currentScript;
  var root = document.documentElement;
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  var darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
  var cover = !!script && script.hasAttribute("data-cover");
  var stage;
  addStyle();
  stage = cover ? makeCover() : document.getElementById("stage-loading");
  var canvas = stage && stage.querySelector("canvas.lg-loader");
  var opened = !stage;
  var waiting = [];
  var worker = null;
  var tell = null;
  var moved = performance.now();
  var progressNow = null;
  // A page that opens this soon shows no orb at all. A flash of it would only be noise.
  var hold = Number((script && script.getAttribute("data-hold")) || (cover ? 0 : 1000));
  var SEEN = 700; // an orb that was up for less than this leaves with a short fade
  var since = 0; // when this wait began. The first one began with the page
  var seenAt = 0; // when the orb shows, or will show
  var ready = false;

  function option(name, dark) {
    if (!script) return "";
    return (dark && script.getAttribute("data-" + name + "-dark")) || script.getAttribute("data-" + name) || "";
  }

  function addStyle() {
    var style = document.createElement("style");
    style.textContent =
      "#yl-loader canvas,.stage-loading canvas.lg-loader{width:min(560px,max(56vmin,74vw),86vh);height:min(560px,max(56vmin,74vw),86vh);display:block;opacity:0}" +
      "#yl-loader canvas.is-in,.stage-loading canvas.lg-loader.is-in{opacity:1;animation:yl-orb-in .45s ease-in both}@keyframes yl-orb-in{from{opacity:0}}" +
      ".stage-loading.is-leaving{opacity:1;transform:none}" +
      ".stage-loading.is-leaving.is-going{opacity:0;transition:opacity .2s linear .3s}" +
      ".stage-loading.is-leaving.is-quick{opacity:0;transition:opacity .16s linear}" +
      "#yl-loader{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;margin:0;overflow:hidden;overscroll-behavior:contain;touch-action:none;transition:opacity .26s ease .24s}" +
      "#yl-loader.is-leaving{pointer-events:none}#yl-loader.is-going{opacity:0}" +
      "#yl-loader.is-quick{opacity:0;transition:opacity .2s linear}" +
      "#yl-loader p{position:absolute;margin:0;left:24px;right:24px;bottom:max(7vh,32px);text-align:center;font:500 15px/1.45 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;letter-spacing:0;opacity:.72}" +
      "#yl-loader p.lg-loader-label{left:0;right:auto;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}" +
      "html.yl-loading,html.yl-loading body{overflow:hidden!important}" +
      "@media (prefers-reduced-motion:reduce){#yl-loader{transition-duration:.15s}}";
    document.head.appendChild(style);
  }

  function makeCover() {
    var el = document.createElement("div");
    el.id = "yl-loader";
    el.setAttribute("role", "status");
    el.setAttribute("aria-busy", "true");
    el.innerHTML = '<p class="lg-loader-label">Loading</p><canvas class="lg-loader" aria-hidden="true"></canvas>';
    document.body.insertBefore(el, document.body.firstChild);
    root.classList.add("yl-loading");
    return el;
  }

  var probe = null;
  /** Any CSS color as [r, g, b] from 0 to 1. */
  function rgb(value) {
    var hex = /^#([0-9a-f]{6})$/i.exec(value);
    if (hex) {
      var n = parseInt(hex[1], 16);
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    if (!value) return null;
    probe = probe || document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!probe) return null;
    probe.canvas.width = probe.canvas.height = 1;
    probe.fillStyle = "#010203";
    probe.fillStyle = value;
    if (probe.fillStyle === "#010203") return null;
    probe.fillRect(0, 0, 1, 1);
    var d = probe.getImageData(0, 0, 1, 1).data;
    return [d[0] / 255, d[1] / 255, d[2] / 255];
  }
  function mix(a, b, k) { return a.map(function (x, i) { return x + (b[i] - x) * k; }); }
  function bright(c) { return c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11; }

  function look() {
    var resolved = root.dataset.resolvedTheme;
    var dark = resolved ? resolved === "dark" : darkScheme.matches;
    var ground = option("ground", dark);
    if (cover) {
      stage.style.background = ground || "var(--bg-0, Canvas)";
      var g = rgb(ground);
      var tone = option("tone", dark);
      if (tone) dark = tone === "dark";
      else if (g) dark = bright(g) < 0.45;
      stage.style.color = dark ? "#fff" : "#10151b";
    }
    var css = getComputedStyle(root);
    var ink = rgb(option("ink", dark)) || rgb(css.getPropertyValue("--loader-ink").trim()) || rgb(css.getPropertyValue("--accent").trim()) || (dark ? [0.36, 0.72, 0.78] : [0.11, 0.49, 0.54]);
    // Thick glass is a darker, stronger version of its own color, and thin glass a paler one.
    var deep = ink.map(function (x) { return Math.pow(x, 1.35) * (dark ? 0.5 : 0.62); });
    var lite = mix(ink, [1, 1, 0.96], dark ? 0.62 : 0.55);
    return { dark: dark, ink: ink, deep: deep, lite: lite };
  }

  function size() {
    var box = Math.max(canvas.clientWidth, canvas.clientHeight);
    return box ? Math.min(1280, Math.round(box * Math.min(window.devicePixelRatio || 1, 2))) : 0;
  }

  function fresh() {
    var m = look();
    m.size = size();
    m.still = reduced.matches;
    m.progress = progressNow;
    return m;
  }

  /** Brings the orb in once the wait has lasted long enough to need it. The delay is CSS, so a busy page cannot hold it up. */
  function arm() {
    if (!ready || seenAt || !canvas || !showing() || stage.classList.contains("is-leaving")) return;
    var left = Math.max(0, since + hold - performance.now());
    seenAt = performance.now() + left;
    canvas.style.animationDelay = left + "ms";
    canvas.classList.add("is-in");
  }
  function orbReady() { ready = true; arm(); }

  function begin() {
    if (tell || !canvas) return;
    var first = fresh();
    first.jump = true;
    if (reduced.matches) first.t = 2;
    if (window.Worker && canvas.transferControlToOffscreen) {
      try {
        // The worker runs this same function. Made from its text, it needs no second download.
        var url = URL.createObjectURL(new Blob(["(" + orbLoader + ")()"], { type: "text/javascript" }));
        worker = new Worker(url);
        var off = canvas.transferControlToOffscreen();
        first.canvas = off;
        worker.postMessage(first, [off]);
        tell = function (m) { if (worker) worker.postMessage(m); };
        orbReady(); // now, because the page may soon be too busy to hear that the worker has drawn
        return;
      } catch (e) { worker = null; }
    }
    tell = makeOrb(canvas, orbReady);
    tell(first);
  }

  function showing() { return !!stage && stage.isConnected && !stage.hidden; }

  /** The house pages hide their stage with the hidden attribute, and can show it again. */
  function sync() {
    if (!canvas) return;
    if (!canvas.isConnected) { // the page put a message in its place
      if (worker) worker.terminate();
      else if (tell) tell({ stop: true });
      worker = tell = canvas = null;
      return;
    }
    if (showing()) {
      if (!tell) begin();
      else if (!stage.classList.contains("is-leaving")) { var m = fresh(); m.leave = 0; tell(m); }
      if (since == null) { since = performance.now(); arm(); }
    } else if (tell) tell({ stop: true });
  }

  var plan = null;
  (function () {
    var text = script && script.getAttribute("data-plan");
    if (!text) return;
    plan = { total: 0, parts: {} };
    text.trim().split(/\s+/).forEach(function (bit) {
      var kv = bit.split(":");
      plan.parts[kv[0]] = { weight: Number(kv[1]) || 1, done: 0 };
      plan.total += Number(kv[1]) || 1;
    });
    progressNow = 0;
  })();

  function progress(p) {
    p = Math.min(1, Math.max(0, Number(p) || 0));
    moved = performance.now();
    if (progressNow != null && p <= progressNow) return;
    progressNow = p;
    if (stage && cover) stage.setAttribute("aria-valuenow", String(Math.round(p * 100)));
    if (tell) tell({ progress: p });
  }

  function part(name, done) {
    moved = performance.now();
    if (!plan || !plan.parts[name]) return;
    plan.parts[name].done = Math.max(plan.parts[name].done, Math.min(1, Number(done) || 0));
    var sum = 0;
    for (var k in plan.parts) sum += plan.parts[k].weight * plan.parts[k].done;
    progress(sum / plan.total);
  }

  var noteEl = null;
  function note(text) {
    if (!cover || opened) return;
    if (!noteEl) { noteEl = document.createElement("p"); stage.appendChild(noteEl); }
    noteEl.textContent = text || "";
  }

  function done() {
    if (opened) return Promise.resolve();
    return new Promise(function (ok) {
      waiting.push(ok);
      if (stage.classList.contains("is-leaving")) return;
      var unseen = !seenAt || performance.now() < seenAt;
      var quick = reduced.matches || unseen || performance.now() - seenAt < SEEN;
      if (unseen && canvas) canvas.style.visibility = "hidden";
      if (quick) stage.classList.add("is-quick");
      stage.classList.add("is-leaving");
      stage.setAttribute("aria-busy", "false");
      if (cover) { root.classList.remove("yl-loading"); api.open = true; }
      if (!cover && unseen) finish(); // nobody saw an orb, so there is nothing to put away
      else if (quick) setTimeout(finish, 210);
      else calm(function () {
        if (!stage.classList.contains("is-leaving")) return finish();
        stage.classList.add("is-going");
        if (tell) tell({ leave: 1 });
        setTimeout(finish, 510);
      });
    });
  }

  /** Once the page draws freely, 0.4 s at most. A page that opens is busy for a moment, and the ending would lose its middle. */
  function calm(go) {
    var gone = false;
    var last = 0;
    var good = 0;
    function once() { if (!gone) { gone = true; go(); } }
    requestAnimationFrame(function step(now) {
      good = last && now - last < 34 ? good + 1 : 0;
      last = now;
      if (good > 1) once();
      else if (!gone) requestAnimationFrame(step);
    });
    setTimeout(once, 400); // also for a hidden tab, which has no frames
  }

  function finish() {
    if (!stage.classList.contains("is-leaving")) { // a house page asked for the loader again
      stage.classList.remove("is-quick", "is-going");
      if (tell) tell({ leave: 0 });
      return;
    }
    if (cover) {
      opened = true;
      stage.remove();
      if (worker) worker.terminate();
      else if (tell) tell({ stop: true });
      worker = tell = null;
    } else {
      stage.hidden = true;
      stage.classList.remove("is-leaving", "is-quick", "is-going");
      if (canvas) {
        canvas.classList.remove("is-in");
        canvas.style.visibility = "";
      }
      since = null;
      seenAt = 0;
      api.open = true;
    }
    waiting.splice(0).forEach(function (f) { f(); });
    window.dispatchEvent(new Event("ylloader-open"));
  }

  /** An ordinary page shows its loader once more, from the start. A cover is gone after done(). */
  function again(likeALoad) {
    if (cover || !stage || !canvas) return;
    progressNow = likeALoad ? null : 0;
    if (plan) for (var k in plan.parts) plan.parts[k].done = 0;
    canvas.classList.remove("is-in");
    seenAt = 0;
    since = performance.now() - (likeALoad ? 0 : hold);
    if (tell) tell({ progress: progressNow, jump: true, leave: 0 });
    stage.classList.remove("is-leaving", "is-quick", "is-going");
    stage.setAttribute("aria-busy", "true");
    stage.hidden = false;
    api.open = false;
    requestAnimationFrame(function () { requestAnimationFrame(arm); });
  }

  var api = (window.ylLoader = { part: part, progress: progress, note: note, done: done, again: again, open: opened, send: function (m) { if (tell) tell(m); } });
  window.ylHideLoader = function () { if (stage && !stage.hidden) done(); };

  if (!stage) return;
  begin();
  new MutationObserver(function () { if (tell && showing()) tell(look()); }).observe(root, { attributes: true, attributeFilter: ["data-resolved-theme"] });
  darkScheme.addEventListener("change", sync);
  window.addEventListener("resize", sync);

  if (!cover) {
    new MutationObserver(sync).observe(stage, { attributes: true, attributeFilter: ["hidden"], childList: true });
    return;
  }

  /* A cover never stays up for good. */
  function stuck(why) {
    if (opened || api.open) return;
    console.warn("[loader] opening without the 3D world:", why);
    window.dispatchEvent(new CustomEvent("ylloader-stuck", { detail: why }));
    done();
  }
  // A module that fails to load or throws while it starts reports here. Errors inside the page's own try do not.
  window.addEventListener("error", function (e) {
    var from = e.target;
    if (from && from.tagName === "SCRIPT") stuck("could not load " + from.src);
    else if (e.error && /\.(m?js|html)|\/$/.test(e.filename || "")) stuck(e.message);
  }, true);
  window.addEventListener("unhandledrejection", function (e) { stuck((e.reason && e.reason.message) || "a promise failed"); });
  var watch = setInterval(function () {
    if (opened || api.open) return clearInterval(watch);
    if (document.hidden) { moved = performance.now(); return; }
    var quiet = performance.now() - moved;
    if (quiet > 25000) stuck("nothing happened for 25 seconds");
    else if (quiet > 9000 || performance.now() > 15000) note("Slower than usual");
  }, 1000);

  // "files": every preload link in the head, counted as it arrives.
  if (plan && plan.parts.files) {
    document.addEventListener("DOMContentLoaded", function () { count(); });
    var links = [];
    var count = function () {
      links = [].slice.call(document.querySelectorAll('link[rel="preload"]:not([href*="orb-loader"]), link[rel="modulepreload"]'));
      var got = 0;
      var tick = function () { part("files", ++got / links.length); };
      if (!links.length) return part("files", 1);
      var have = {};
      performance.getEntriesByType("resource").forEach(function (r) { have[r.name] = 1; });
      links.forEach(function (l) {
        if (have[l.href]) return tick();
        l.addEventListener("load", tick, { once: true });
        l.addEventListener("error", tick, { once: true });
      });
    };
  }
})();
