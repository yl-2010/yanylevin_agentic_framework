/**
 * The yanylevin loading animation: a network of glass beads inside a glass orb.
 * The beads and tubes are clear, and color rises through them as the page loads.
 * The network is the "connecting" state of thinking-orbs by Jakub Antalik (MIT).
 *
 * This one file is the page script and the worker. The worker draws on a canvas of
 * its own, so the orb keeps moving while the page is busy building a 3D world.
 *
 * An ordinary page has the markup, and the orb takes the color of --accent:
 *   <div id="stage-loading" class="stage stage-loading" role="status">
 *     <p class="lg-loader-label">Loading</p><canvas class="lg-loader"></canvas></div>
 *   <script src="/js/orb-loader.js?v=1"></script>
 *
 * A 3D page puts the script first in <body>. It makes a cover over everything. Put a preload for it in the head
 * before the other files, or on a slow connection they arrive first and the orb comes late:
 *   <link rel="preload" href="/js/orb-loader.js?v=1" as="script" fetchpriority="high" />
 *   <script src="/js/orb-loader.js?v=1" data-cover data-ink="#ff9a3c" data-ground="#ffdf9e"
 *           data-plan="files:3 build:4 draw:3"></script>
 *   data-ink, data-ground             the color of the beads, and what is behind them
 *   data-ink-dark, data-ground-dark   the same for the dark theme, when the page has two
 *   data-tone="light|dark"            only when the ground is a gradient, which has no brightness to read
 *   data-plan                         the parts of the work and their weights. Without it the orb shows no progress
 *
 * window.ylLoader
 *   part(name, 0..1)   how much of one part of the plan is done. "files" counts the page's preload links by itself
 *   progress(0..1)     the same with one number. Only give it real progress
 *   note(text)         a line under the orb
 *   done()             open the page. Resolves when the orb has gone. Calling it twice is fine
 *   again()            an ordinary page shows the orb once more, from the start
 *   open               true once the page is open
 * A cover opens by itself when the page's script fails, or when nothing has moved for 25 seconds. The page then
 * has to make sense without its 3D world. Listen for "ylloader-stuck" on window to say what went wrong.
 */
(function orbLoader() {
  "use strict";

  /* ------------------------------------------------------------------ the picture */

  var NODES = 41;
  var REACH = 0.72; // two dots closer than this are joined
  var SIGNALS = 7;
  var SPEED = 3.315;
  var TILT = 0.32;
  var LENS = 3.6; // how far the eye is from the middle, in orb radii
  var NET = 0.7; // the network's radius, as a part of the canvas
  var SHELL = 0.965;
  var STRIDE = 12;
  var MAX = NODES + SIGNALS + 420;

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
  })();

  /** The network at a time, already turned toward the eye. Each part is [ax,ay,az, bx,by,bz, ra,rb, kind, alpha, seed]. */
  function network(t, spread) {
    var st = Math.sin(TILT);
    var ct = Math.cos(TILT);
    var sy = Math.sin(t * 0.12);
    var cy = Math.cos(t * 0.12);
    var nodes = [];
    var parts = [];
    var i;
    var j;
    function turn(x, y, z) {
      var x1 = x * cy + z * sy;
      var z1 = -x * sy + z * cy;
      return [x1 * spread, (y * ct - z1 * st) * spread, (y * st + z1 * ct) * spread];
    }
    for (i = 0; i < NODES; i++) {
      var d = DOTS[i];
      var x = d[0] + 0.6 * (noise(i * 0.31 + 9, t * 0.24) - 0.5);
      var y = d[1] + 0.6 * (noise(i * 0.53 + 27, t * 0.21) - 0.5);
      var z = d[2] + 0.6 * (noise(i * 0.77 + 55, t * 0.27) - 0.5);
      var len = Math.sqrt(x * x + y * y + z * z);
      var p = turn(x / len, y / len, z / len);
      p.push((0.043 + 0.012 * hash(i, 4.4)) * (1 + 0.13 * Math.sin(t * 1.4 + i * 2.7)), x / len, y / len, z / len);
      nodes.push(p);
    }
    for (i = 0; i < NODES; i++) {
      var a = nodes[i];
      parts.push([a[0], a[1], a[2], a[0], a[1], a[2], a[3], a[3], 0, 1, hash(i, 1.3)]);
      for (j = i + 1; j < NODES; j++) {
        var b = nodes[j];
        var dx = a[4] - b[4];
        var dy = a[5] - b[5];
        var dz = a[6] - b[6];
        var dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist >= REACH) continue;
        var near = 1 - dist / REACH;
        parts.push([a[0], a[1], a[2], b[0], b[1], b[2], a[3], b[3], 1, Math.min(1, near * 2.6), 0.0055 + 0.0085 * Math.min(1, near * 1.7)]);
      }
    }
    for (var s = 0; s < SIGNALS; s++) {
      var f = t * 0.55 + s * 7.31;
      var seg = Math.floor(f);
      f -= seg;
      var ia = Math.floor(hash(seg, s * 3.1 + 1.7) * NODES);
      var ib = Math.floor(hash(seg, s * 5.7 + 4.2) * NODES);
      if (ia === ib) continue;
      var A = nodes[ia];
      var B = nodes[ib];
      var sx = A[4] + (B[4] - A[4]) * f;
      var sY = A[5] + (B[5] - A[5]) * f;
      var sz = A[6] + (B[6] - A[6]) * f;
      var sl = Math.max(1e-6, Math.sqrt(sx * sx + sY * sY + sz * sz));
      var q = turn(sx / sl, sY / sl, sz / sl);
      parts.push([q[0], q[1], q[2], q[0], q[1], q[2], 0.024, 0.024, 2, Math.min(1, 6 * Math.min(f, 1 - f)), 0]);
    }
    parts.sort(function (m, n) {
      return m[2] + m[5] - n[2] - n[5];
    });
    return parts;
  }

  var VERT = [
    "#version 300 es",
    "layout(location=0) in vec2 q; layout(location=1) in vec4 i0; layout(location=2) in vec4 i1; layout(location=3) in vec4 i2;",
    "uniform float uPx, uNet, uLens;",
    "flat out vec2 vA, vB; flat out vec4 vR; flat out vec3 vK; out vec2 vP; out float vZ;",
    "void main(){",
    "  vec3 a = i0.xyz, b = vec3(i0.w, i1.xy); float ka = uLens / (uLens - a.z), kb = uLens / (uLens - b.z);",
    "  vA = a.xy * ka * uNet; vB = b.xy * kb * uNet;",
    "  float ra = i1.z * ka * uNet, rb = i1.w * kb * uNet, thin = i2.z * (ka + kb) * .5 * uNet;",
    "  vR = vec4(ra, rb, thin, i2.x); vK = vec3(i2.y, i2.z, (a.z + b.z) * .5);",
    "  vec2 d = vB - vA; float l = length(d); vec2 u = l > 1e-5 ? d / l : vec2(1., 0.), n = vec2(-u.y, u.x);",
    "  float pad = max(ra, rb) * (i2.x > 1.5 ? 3.4 : 1.25) + 4. / uPx;",
    "  vec2 c = (vA + vB) * .5 + u * q.x * (l * .5 + pad) + n * q.y * pad;",
    "  vP = c; vZ = mix(a.z, b.z, clamp(dot(c - vA, u) / max(l, 1e-5), 0., 1.));",
    "  gl_Position = vec4(c, 0., 1.);",
    "}",
  ].join("\n");

  // One part of the network: a bead, a tube with liquid necks where it meets its beads, or a signal.
  var FRAG = [
    "#version 300 es",
    "precision highp float;",
    "flat in vec2 vA, vB; flat in vec4 vR; flat in vec3 vK; in vec2 vP; in float vZ; out vec4 o;",
    "uniform float uPx, uNet, uTime, uLevel, uTilt; uniform vec3 uInk, uDeep, uLite; uniform float uDark;",
    "void main(){",
    "  float kind = vR.w, z = vZ, alpha = vK.x; vec3 n; float r, d, near = clamp(z * .5 + .5, 0., 1.);",
    "  float soft = (1.1 + 2.2 * (1. - near) * (1. - near)) / uPx;", // the far side is a little out of focus
    "  if (kind > .5 && kind < 1.5) {",
    "    vec2 e = vB - vA; float l = max(length(e), 1e-5); vec2 u = e / l; float s = dot(vP - vA, u);",
    "    if (s < 0. || s > l) discard;",
    "    float ga = max(s - vR.x * .8, 0.), gb = max(l - s - vR.y * .8, 0.);",
    "    r = vR.z + vR.x * .62 * exp(-ga / (vR.x * .5)) + vR.y * .62 * exp(-gb / (vR.y * .5));",
    "    float side = dot(vP - vA, vec2(-u.y, u.x)); d = abs(side);",
    "    float k = clamp(side / r, -1., 1.); n = vec3(vec2(-u.y, u.x) * k, sqrt(max(1. - k * k, 0.)));",
    "    alpha *= smoothstep(vR.x * .72, vR.x * 1.02, s) * smoothstep(vR.y * .72, vR.y * 1.02, l - s);",
    "  } else {",
    "    r = vR.x; vec2 e = vP - vA; d = length(e); vec2 k = e / r; n = vec3(k, sqrt(max(1. - dot(k, k), 0.)));",
    "  }",
    "  float cover = 1. - smoothstep(-soft, soft, d - r);",
    "  if (kind > 1.5) {", // a signal is a drop of light
    "    float halo = exp(-d * d / (r * r * 1.7)); vec3 c = mix(uInk, uLite, .55 + .45 * uDark);",
    "    float a = clamp(cover + halo * mix(.3, .5, uDark), 0., 1.) * alpha * (.35 + .65 * near);",
    "    o = vec4(c * a, a * mix(1., .72, uDark)); return;",
    "  }",
    "  if (cover * alpha < .004) discard;",
    "  float rr = 1. - n.z, rim = rr * rr * (.4 + .6 * rr);",
    // The liquid stands level inside the orb, so its surface is seen from a little above.
    "  float y = vP.y / uNet * cos(uTilt) + (z + n.z * r / uNet) * sin(uTilt);",
    "  float wave = .018 * sin(vP.x * 9. + uTime * 1.1) + .012 * sin(vP.x * 17. - uTime * 1.7 + z * 6.);",
    "  float gap = uLevel + wave - y; float full = smoothstep(-.012, .012, gap); float line = exp(-gap * gap / .0006) * step(uLevel, 1.15) * step(-1.15, uLevel);",
    "  vec3 L = normalize(vec3(-.48, .72, .5)); float lit = dot(n, L) * .5 + .5, through = clamp(dot(n.xy, -L.xy) * .9 + .25, 0., 1.);",
    // Filled: deep where the light goes in, bright where it comes out on the other side.
    "  vec3 wet = mix(mix(uDeep, uInk, .35), uInk, smoothstep(.1, .8, 1. - lit)); wet = mix(wet, uDeep, (1. - through) * smoothstep(.25, .9, lit) * mix(.7, .85, uDark)); wet += (uLite - uInk) * through * through * (.75 + .35 * uDark); wet = mix(wet, uDeep, rim * mix(.5, .05, uDark));",
    "  float wetA = mix(.94, .9, uDark) * (kind > .5 ? .74 : 1.);",
    // Empty: clear, and seen only by its edge.
    "  vec3 dry = mix(uInk, uLite, mix(.18, .5, uDark)); float dryA = mix(.1, .07, uDark) + mix(.5, .46, uDark) * rim + .12 * through; if (kind > .5) dryA *= .8;",
    "  vec3 c = mix(dry, wet, full); float a = mix(dryA, wetA, full); c = mix(c, uLite, line * .5); a = clamp(a + line * .3, 0., 1.);",
    "  float edge = rim * uDark * .5; c += uLite * edge * full;",
    // A window reflected high on each bead, a point of light in it, and a thin light along the lower edge.
    "  vec2 w = (n.xy - vec2(-.34, .46)) * mat2(.83, -.56, .56, .83); float pane = (1. - smoothstep(.1, .24, max(abs(w.x) * .72, abs(w.y) * 1.25))) * (kind > .5 ? .35 : .8);",
    "  float spark = pow(max(dot(n, normalize(vec3(-.36, .5, .78))), 0.), 90.) * (kind > .5 ? .4 : 1.);",
    "  float under = pow(max(dot(n, normalize(vec3(.5, -.62, .42))), 0.), 14.) * .4;",
    "  float shine = clamp(pane * .62 + spark + under * mix(.6, 1., uDark), 0., 1.) * (.25 + .75 * near);",
    "  float dim = mix(.26, 1., near * near * .55 + near * .45);", // the far side recedes
    "  a *= dim; float k = cover * alpha; o = vec4(c * a * k * (1. - shine) + mix(uLite, vec3(1.), .8) * shine * k, clamp(a * (1. - shine) + shine, 0., 1.) * k);",
    "}",
  ].join("\n");

  var QUAD = "#version 300 es\nlayout(location=0) in vec2 q; out vec2 v; void main(){ v = q; gl_Position = vec4(q, 0., 1.); }";
  // The orb itself: it bends the network near its edge, splits the colors there, and catches the light of the room.
  var GLASS = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v; out vec4 o; uniform sampler2D uTex; uniform float uPx, uShell, uTime, uLevel, uTilt, uGone, uDark, uLod; uniform vec3 uInk, uDeep, uLite;",
    "vec4 look(vec2 p){ return textureLod(uTex, p * .5 + .5, 0.); }",
    "void main(){",
    "  float d = length(v) / uShell; vec2 dir = v / max(length(v), 1e-5); float z = sqrt(max(1. - d * d, 0.)), rr = 1. - z;",
    "  float bend = smoothstep(.72, 1., d); bend *= bend; vec2 at = v * (1. - bend * .12);",
    "  vec4 g = look(at); float split = .0015 + bend * .0065; vec4 c = vec4(look(at + dir * split).r, g.g, look(at - dir * split).b, g.a);",
    "  c.a = max(g.a, max(look(at + dir * split).a, look(at - dir * split).a) * .85);",
    "  vec4 glow = textureLod(uTex, at * .5 + .5, uLod) * .5 + textureLod(uTex, at * .5 + .5, uLod + 1.6) * .5; glow *= mix(.16, .5, uDark);",
    "  float in1 = 1. - smoothstep(1. - 2.2 / (uPx * uShell), 1., d), keep = 1. - uGone;",
    "  vec3 n = vec3(v / uShell, z); float fres = rr * rr * rr;",
    "  float top = clamp(dot(n, normalize(vec3(-.45, .75, .35))), 0., 1.), low = clamp(dot(n, normalize(vec3(.4, -.8, .3))), 0., 1.);",
    // Body: a breath of color, a little more at the edge and where the light leaves.
    "  float a = mix(.028, .04, uDark) + fres * mix(.3, .26, uDark) + low * low * low * mix(.12, .15, uDark) * (rr + .25);",
    "  vec3 body = mix(mix(uInk, uLite, .25), uLite, low * low * .7 * mix(.6, 1., uDark)); body = mix(body, uDeep, fres * mix(.45, 0., uDark));",
    // The level of the liquid on the far and the near wall, so the ring reads as a surface.
    "  float ring = 0.; if (uLevel > -.98 && uLevel < .98) {",
    "    float R = uShell * sqrt(max(1. - uLevel * uLevel * .92, .0)) * .985; vec2 e = vec2(v.x, (v.y - uLevel * cos(uTilt) * uShell * .8) / sin(uTilt)); float q = length(e);",
    "    float w = fwidth(q) * 1.1 + .0035; ring = (1. - smoothstep(0., w, abs(q - R))) * (e.y < 0. ? .5 : .22); a += (1. - smoothstep(R - w, R, q)) * mix(.045, .06, uDark); }",
    "  a = clamp(a + ring * mix(.7, .8, uDark), 0., 1.); body = mix(body, mix(uInk, uLite, uDark), ring);",
    // Reflections: a soft window high on the left that follows the curve, a crescent under it, a glint low on the right.
    "  vec2 w = vec2(atan(v.x, v.y) + .62, d); float win = (1. - smoothstep(.1, .52, abs(w.x))) * smoothstep(.76, .82, w.y) * (1. - smoothstep(.88, .945, w.y));",
    "  float cres = pow(top, 5.) * .16 * (1. - fres); float line = smoothstep(.955, .985, d) * (1. - smoothstep(.988, 1., d)); line *= .18 + .82 * pow(abs(dot(dir, normalize(vec2(-.55, .83)))), 5.);",
    "  float glint = (1. - smoothstep(.04, .3, abs(atan(v.x, -v.y) - .66))) * smoothstep(.87, .91, d) * (1. - smoothstep(.93, .96, d));",
    "  float shine = clamp(win * mix(.75, .4, uDark) + cres * mix(1., .45, uDark) + line * mix(.95, .6, uDark) + glint * mix(.6, .34, uDark), 0., 1.) * in1 * keep;",
    "  a *= in1 * keep; vec4 back = vec4(body * a, a); c *= mix(1., 1. - smoothstep(.985, 1., d), keep);",
    "  vec4 r = c + back * (1. - c.a); glow *= in1 * keep; r += vec4(glow.rgb, glow.a * mix(1., .35, uDark)) * (1. - r.a); r = r * (1. - shine) + vec4(mix(uLite, vec3(1.), .85) * shine, shine); o = r;",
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
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
      var parts = network(s.t, 1 + s.gone * 0.3);
      var n = Math.min(parts.length, MAX);
      for (var i = 0; i < n; i++) for (var j = 0; j < 11; j++) data[i * STRIDE + j] = parts[i][j];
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
        gl.uniform1f(u.uTime, s.t % (20 * Math.PI)); // the ripples repeat there, and a small number stays exact for hours
        gl.uniform1f(u.uTilt, TILT);
        gl.uniform1f(u.uLevel, s.level);
        gl.uniform1f(u.uGone, s.gone);
        gl.uniform1f(u.uDark, s.dark ? 1 : 0);
        gl.uniform1f(u.uLod, Math.log2(Math.max(64, side) / 42));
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
      gl.generateMipmap(gl.TEXTURE_2D);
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
      ctx.globalAlpha = 1 - s.gone;
      network(s.t, 1 + s.gone * 0.3).forEach(function (p) {
        var ka = LENS / (LENS - p[2]);
        var kb = LENS / (LENS - p[5]);
        var z = (p[2] + p[5]) / 4 + 0.5;
        var y = ((p[1] + p[4]) / 2) * Math.cos(TILT) + ((p[2] + p[5]) / 2) * Math.sin(TILT);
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
    var last = 0;
    var first = true;
    var raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame.bind(self) : function (f) { return setTimeout(function () { f(performance.now()); }, 16); };

    function frame(now) {
      if (!running) return;
      var dt = Math.min(0.05, last ? (now - last) / 1000 : 0);
      last = now;
      if (!still) s.t += dt * SPEED;
      shown += (goal - shown) * (1 - Math.exp(-dt * (leaving ? 12 : 4.5)));
      if (Math.abs(goal - shown) < 0.001) shown = goal;
      s.level = shown >= 1 ? 1.3 : -1.06 + shown * 2.14;
      if (leaving) s.gone = Math.min(1, s.gone + dt / 0.5);
      if (paint) paint({ t: s.t, level: s.level, gone: 1 - Math.pow(1 - s.gone, 2), dark: s.dark, ink: s.ink, deep: s.deep, lite: s.lite });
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
      if (m.stop) { running = false; return; }
      wake();
    };
  }

  if (typeof document === "undefined") {
    var tell = null;
    self.onmessage = function (e) {
      if (e.data.canvas) tell = makeOrb(e.data.canvas, function (ok) { self.postMessage({ ready: ok }); });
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

  function option(name, dark) {
    if (!script) return "";
    return (dark && script.getAttribute("data-" + name + "-dark")) || script.getAttribute("data-" + name) || "";
  }

  function addStyle() {
    var style = document.createElement("style");
    style.textContent =
      "#yl-loader canvas,.stage-loading canvas.lg-loader{width:min(560px,max(56vmin,74vw),86vh);height:min(560px,max(56vmin,74vw),86vh);display:block;opacity:0;transition:opacity .3s}" +
      "#yl-loader canvas.is-in,.stage-loading canvas.lg-loader.is-in{opacity:1}" +
      ".stage-loading.is-leaving{transform:none}" +
      "#yl-loader{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;margin:0;overflow:hidden;overscroll-behavior:contain;touch-action:none;transition:opacity .55s cubic-bezier(.4,0,.2,1)}" +
      "#yl-loader.is-leaving{opacity:0;pointer-events:none}" +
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

  function begin() {
    if (tell || !canvas) return;
    function shownNow() { canvas.classList.add("is-in"); }
    var first = fresh();
    first.jump = true;
    if (reduced.matches) first.t = 2;
    if (window.Worker && canvas.transferControlToOffscreen) {
      try {
        // The worker runs this same function. Made from its text, it needs no second download.
        var url = URL.createObjectURL(new Blob(["(" + orbLoader + ")()"], { type: "text/javascript" }));
        worker = new Worker(url);
        var off = canvas.transferControlToOffscreen();
        worker.onmessage = shownNow;
        worker.onerror = shownNow;
        first.canvas = off;
        worker.postMessage(first, [off]);
        tell = function (m) { if (worker) worker.postMessage(m); };
        return;
      } catch (e) { worker = null; }
    }
    tell = makeOrb(canvas, shownNow);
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
      stage.classList.add("is-leaving");
      stage.setAttribute("aria-busy", "false");
      if (tell && !reduced.matches) tell({ leave: 1 });
      if (cover) { root.classList.remove("yl-loading"); api.open = true; }
      setTimeout(finish, reduced.matches ? 160 : 580);
    });
  }

  function finish() {
    if (!stage.classList.contains("is-leaving")) return; // a house page asked for the loader again
    if (cover) {
      opened = true;
      stage.remove();
      if (worker) worker.terminate();
      else if (tell) tell({ stop: true });
      worker = tell = null;
    } else {
      stage.hidden = true;
      stage.classList.remove("is-leaving");
      api.open = true;
    }
    waiting.splice(0).forEach(function (f) { f(); });
    window.dispatchEvent(new Event("ylloader-open"));
  }

  /** An ordinary page shows its loader once more, from the start. A cover is gone after done(). */
  function again() {
    if (cover || !stage || !canvas) return;
    progressNow = 0;
    if (plan) for (var k in plan.parts) plan.parts[k].done = 0;
    canvas.classList.remove("is-in");
    if (tell) tell({ progress: 0, jump: true, leave: 0 });
    stage.classList.remove("is-leaving");
    stage.setAttribute("aria-busy", "true");
    stage.hidden = false;
    api.open = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { if (canvas) canvas.classList.add("is-in"); }); });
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
