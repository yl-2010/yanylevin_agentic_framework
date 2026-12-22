"""
A mechanical watch movement, running. A macro shot and a pull-out, 4 seconds each.
Read it for: hard-surface parts cut from outlines with rounded edges, brushed and polished
metal, a dark set with a warm key and a cool strip, focus pulls, and motion written as math.
"""
import math, os, sys, random
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bpy, kit
from mathutils import Vector
from math import sin, cos, pi, tau

FPS = 24
TICK = 2.0          # ticks per second
LAST = 192

def circle(r, n=96, c=(0, 0), a0=0): return [(c[0]+r*cos(a0+tau*i/n), c[1]+r*sin(a0+tau*i/n)) for i in range(n)]

def gear(r, teeth, depth):
    pts = []
    for i in range(teeth):
        a = tau*i/teeth; p = tau/teeth
        for f, rr in ((0, r-depth), (.18, r-depth*.92), (.30, r-depth*.35), (.40, r), (.58, r), (.68, r-depth*.35), (.80, r-depth*.92)):
            pts.append((rr*cos(a+f*p), rr*sin(a+f*p)))
    return pts

def spoke_holes(r_in, r_out, n, w):
    out = []
    for k in range(n):
        a0, a1 = tau*k/n, tau*(k+1)/n
        d0, d1 = w/2/r_out, w/2/r_in
        o = [(r_out*cos(t), r_out*sin(t)) for t in [a0+d0+(a1-a0-2*d0)*i/24 for i in range(25)]]
        i_ = [(r_in*cos(t), r_in*sin(t)) for t in [a1-d1-(a1-a0-2*d1)*i/12 for i in range(13)]]
        out.append(o+i_)
    return out

def radial(m):  # turned on a lathe: anisotropic highlight that sweeps round the part
    t = m.node("ShaderNodeTangent", direction_type="RADIAL", axis="Z")
    m.set("Anisotropic", .75); m.wire(t.outputs[0], "Tangent")

def mats():
    M = {}
    b = kit.Mat("brass", (.80, .50, .20), 1, .24); radial(b); b.vary_roughness(.17, .34, 1.3); b.bump(b.noise(40, 6), .03, .01); M["brass"] = b.mat
    e = kit.Mat("brass_edge", (.90, .60, .27), 1, .13); e.vary_roughness(.08, .2, 2); M["edge"] = e.mat
    s = kit.Mat("steel", (.62, .63, .66), 1, .16); s.vary_roughness(.10, .24, 1.6); s.bump(s.noise(60, 5), .02, .01); M["steel"] = s.mat
    p = kit.Mat("polish", (.86, .87, .90), 1, .07); p.vary_roughness(.04, .12, 1.5); M["polish"] = p.mat
    bl = kit.Mat("blued", (.025, .07, .42), 1, .16); radial(bl); bl.vary_roughness(.1, .22, 3); M["blued"] = bl.mat
    r = kit.Mat("ruby", (.75, .006, .05), 0, .03, transmission_weight=1.0, ior=1.76); M["ruby"] = r.mat
    # Geneva stripes on the bridges
    g = kit.Mat("stripes", (.74, .735, .74), 1, .2)
    mp = g.node("ShaderNodeMapping"); mp.inputs["Rotation"].default_value = (0, 0, math.radians(32)); g.wire(g.coord(), mp.inputs[0])
    w = g.node("ShaderNodeTexWave", wave_type="BANDS", bands_direction="X", wave_profile="SAW"); w.inputs["Scale"].default_value = .22
    g.wire(mp.outputs[0], w.inputs["Vector"])
    g.bump(w.outputs["Factor"], 1, .16)
    fine = g.node("ShaderNodeMapping"); fine.inputs["Scale"].default_value = (6, .25, 1); g.wire(mp.outputs[0], fine.inputs[0])
    fn = g.node("ShaderNodeTexNoise"); fn.inputs["Scale"].default_value = 14; fn.inputs["Detail"].default_value = 6; g.wire(fine.outputs[0], fn.inputs["Vector"])
    g.bump(fn.outputs["Factor"], .08, .02); g.wire(g.remap(fn.outputs["Factor"], .2, .36), "Roughness"); M["stripes"] = g.mat
    # perlage on the main plate: rows of overlapping polished spots
    q = kit.Mat("perlage", (.58, .57, .57), 1, .25)
    v = q.node("ShaderNodeTexVoronoi", voronoi_dimensions="2D"); v.inputs["Scale"].default_value = 1.15; v.inputs["Randomness"].default_value = 0
    q.wire(q.coord(), v.inputs["Vector"])
    sub = q.node("ShaderNodeVectorMath", operation="SUBTRACT"); q.wire(q.coord(), sub.inputs[0]); q.wire(v.outputs["Position"], sub.inputs[1])
    cr = q.node("ShaderNodeVectorMath", operation="CROSS_PRODUCT"); q.wire(sub.outputs[0], cr.inputs[0]); cr.inputs[1].default_value = (0, 0, 1)
    nm = q.node("ShaderNodeVectorMath", operation="NORMALIZE"); q.wire(cr.outputs[0], nm.inputs[0]); q.wire(nm.outputs[0], "Tangent"); q.set("Anisotropic", .85)
    ring = q.node("ShaderNodeMath", operation="SINE"); mul = q.node("ShaderNodeMath", operation="MULTIPLY"); mul.inputs[1].default_value = 110
    q.wire(v.outputs["Distance"], mul.inputs[0]); q.wire(mul.outputs[0], ring.inputs[0])
    q.bump(ring.outputs[0], .12, .01); q.vary_roughness(.24, .36, 1.2); M["perlage"] = q.mat
    d = kit.Mat("dark", (.05, .05, .055), 1, .35); M["dark"] = d.mat
    i = kit.Mat("ink", (.02, .02, .022), 0, .5); M["ink"] = i.mat
    return M

def screw(x, y, z, r, M, a):
    e = kit.empty("screw", (x, y, z)); e.rotation_euler.z = a
    for s in (0, pi):   # two halves with the slot between them
        n = 40; g = r*.13; t0 = math.asin(g/r)
        half = [(r*cos(t), r*sin(t)) for t in [t0+(pi-2*t0)*i/n for i in range(n+1)]]
        h = kit.plate([half], r*.42, r*.07, M["blued"], name="screwhead", parent=e, loc=(0, 0, r*.21)); h.rotation_euler.z = s
    kit.lathe([(0, 0), (r*.97, 0), (r*.97, r*.1), (0, r*.1)], M["dark"], parent=e, steps=48)
    kit.lathe([(r*1.02, -.02), (r*1.02, .015), (r*1.22, .015), (r*1.3, -.03)], M["polish"], parent=e, steps=64)

def jewel(x, y, z, r, M):
    e = kit.empty("jewel", (x, y, z))
    kit.lathe([(r*.16, -.1), (r*.16, .06), (r*.24, .10), (r*.62, .15), (r*.93, .10), (r, .0), (r, -.12), (r*.16, -.12)], M["ruby"], parent=e, steps=96, smooth_angle=60)
    kit.lathe([(r*1.0, -.05), (r*1.0, .09), (r*1.06, .13), (r*1.3, .13), (r*1.38, .07), (r*1.38, -.05)], M["edge"], parent=e, steps=96)
    kit.lathe([(0, .10), (r*.10, .09), (r*.13, .03), (r*.13, -.3)], M["polish"], parent=e, steps=48)

def wheel(x, y, z, r, teeth, spokes, M, name, thick=.22):
    piv = kit.empty(name, (x, y, z))
    kit.plate([gear(r, teeth, tau*r/teeth*.72)] + spoke_holes(r*.24, r*.78, spokes, r*.11), thick, .025, M["brass"], M["edge"], name=name, parent=piv)
    kit.lathe([(0, .5), (r*.09, .5), (r*.10, .45), (r*.10, .16), (r*.17, .14), (r*.18, .11)], M["polish"], parent=piv, steps=64)
    kit.plate([gear(r*.17, 10, r*.045)], .8, .015, M["steel"], loc=(0, 0, -.5), parent=piv)
    return piv

BAL = Vector((-6.2, -4.6, 2.2))

def ticked(f):   # an escapement: jump, tiny recoil, hold
    t = f/FPS*TICK; n = math.floor(t); u = t-n
    return n + (1-(1-min(u/.22, 1))**3) + .05*sin(min(u/.5, 1)*pi)*(u > .22)

def build():
    M = mats(); rng = random.Random(4)
    kit.plate([circle(17.2, 256)], 1.0, .08, M["perlage"], M["polish"], name="mainplate", loc=(0, 0, -.5))
    # a stepped case ring so the edge of frame is never empty
    kit.lathe([(17.4, -1), (17.4, 1.2), (17.7, 1.5), (18.6, 1.5), (19.0, 1.1), (19.6, 1.0), (20.2, 1.6), (22, 1.7), (23, 0), (23, -2)], M["steel"], steps=256)
    # going train
    train = [("barrel", 6.0, 6.6, .75, 6.4, 78, 5, .004), ("centre", -.6, 1.4, 1.05, 4.6, 64, 5, -.012), ("third", 6.6, -2.4, 1.5, 3.7, 60, 4, .05), ("fourth", 1.6, -5.4, 1.0, 3.6, 70, 5, -.10), ("escape", -2.2, -7.9, 1.55, 1.9, 20, 4, tau/20/2)]
    for name, x, y, z, r, n, sp, step in train:
        w = wheel(x, y, z, r, n, sp, M, name)
        kit.bake(w, "rotation_euler", lambda f, s=step: s*ticked(f), 0, LAST+1, index=2)
    kit.lathe([(0, .30), (1.2, .30), (1.25, .26), (4.3, .26), (4.45, .2), (4.45, 0)], M["steel"], loc=(6.0, 6.6, .85), steps=160)
    # bridges
    def blob(cs, n=220, neck=.62, k=1.1):   # arms from the first circle to the others, filleted where they meet
        c = [Vector((x, y)) for x, y, _ in cs]; R = [q[2] for q in cs]
        hub = sum(c[1:], Vector((0, 0)))/len(c[1:])*.45 + c[0]*.55 if len(c) > 2 else (c[0]+c[1])/2
        def sdf(p):
            ds = []
            for ci, ri in zip(c, R):
                ds.append((p-ci).length-ri)
                ab = ci-hub; h = min(max((p-hub).dot(ab)/ab.length_squared, 0), 1); ds.append((p-hub-ab*h).length-ri*neck)
            return -k*math.log(sum(math.exp(-d/k) for d in ds))
        out = []
        for i in range(n):
            d = Vector((cos(tau*i/n), sin(tau*i/n))); t = 14.0
            while t > .2 and sdf(hub+d*t) > 0: t -= .02
            out.append(tuple(hub+d*t))
        return out
    z = 2.35
    b1 = [(6.2, 6.4, 1.9), (12.6, 7.4, 1.7), (3.4, 12.6, 1.7), (9.6, 11.6, 1.8)]
    b2 = [(-.6, 1.4, 1.6), (-8.4, 6.2, 1.8), (-5.6, 10.8, 1.7)]
    b3 = [(6.6, -2.4, 1.45), (13.2, -4.2, 1.6), (12.0, -.6, 1.4)]
    b4 = [(1.6, -5.4, 1.25), (4.6, -13.0, 1.6), (8.6, -10.8, 1.5)]
    for i, b in enumerate((b1, b2, b3, b4)):
        jx, jy, jr = b[0]
        kit.plate([blob(b), circle(.86, 64, (jx, jy))], .8, .13, M["stripes"], M["polish"], name=f"bridge{i}", loc=(0, 0, z), segments=5)
        jewel(jx, jy, z+.30, .62, M)
        for x, y, r in b[1:]: screw(x, y, z+.36, .72, M, rng.random()*tau)
    for x, y in ((-13.4, -7.6), (-12.4, 9.6), (0, 15.2), (14.9, 2.2), (-1.4, -15.0)): screw(x, y, .02, .62, M, rng.random()*tau)
    # balance
    bx, by, bz = BAL
    piv = kit.empty("balance", BAL)
    R = 4.5
    kit.plate([circle(R, 200), circle(R*.86, 200)], .42, .05, M["edge"], M["edge"], name="rim", parent=piv)
    for k in range(3):
        a = tau*k/3
        kit.plate([[(0, -.24), (R*.88, -.17), (R*.88, .17), (0, .24)]], .2, .04, M["edge"], parent=piv).rotation_euler.z = a
    for k in range(18):
        a = tau*(k+.5)/18
        h = kit.empty("ts", (R*cos(a), R*sin(a), 0), piv); h.rotation_euler = (0, pi/2, a)
        kit.lathe([(0, .36), (.15, .36), (.19, .32), (.19, .05), (.10, .04), (.10, -.05)], M["edge"], parent=h, steps=40)
    kit.lathe([(0, 1.0), (.10, 1.0), (.16, .9), (.16, .55), (.5, .52), (.52, .3), (.52, -.2), (.16, -.3), (.16, -1.4)], M["polish"], parent=piv, steps=64)
    amp = math.radians(110)
    ang = lambda f: amp*sin(pi*TICK*f/FPS)
    kit.bake(piv, "rotation_euler", ang, 0, LAST+1, index=2)
    # hairspring: its inner end turns with the balance, its outer end is pinned
    def spring(twist):
        N, turns = 900, 11; out = []
        for i in range(N+1):
            u = i/N; r = .55+u*2.35; a = turns*tau*u + twist*(1-u)
            out.append((r*cos(a), r*sin(a), 0))
        return out
    hs = kit.tube(spring(0), 0, M["blued"], name="hairspring", loc=(bx, by, bz+.62), flat=(.028, .17))
    hs.shape_key_add(name="rest")
    for nm, tw in (("cw", 1), ("ccw", -1)):
        kb = hs.shape_key_add(name=nm)
        for p, co in zip(kb.data, spring(tw*amp)): p.co = co
    hs.data.shape_keys.key_blocks["cw"].slider_max = 1
    for nm, sg in (("cw", 1), ("ccw", -1)):
        kb = hs.data.shape_keys.key_blocks[nm]
        for f in range(0, LAST+2):
            kb.value = max(0, sg*ang(f)/amp); kb.keyframe_insert("value", frame=f)
    # balance cock
    cock = blob([(bx, by, 1.0), (-12.9, -.6, 1.35)])
    kit.plate([cock, circle(.80, 64, (bx, by))], .7, .13, M["stripes"], M["polish"], name="cock", loc=(0, 0, bz+1.75), segments=5)
    jewel(bx, by, bz+2.0, .58, M); screw(-12.9, -.6, bz+2.08, .72, M, .6)
    kit.lathe([(0, 0), (1.1, 0), (1.1, 4), (0, 4)], M["dark"], loc=(-12.9, -.6, 0), steps=64)
    # engraving
    f = "/System/Library/Fonts/Supplemental/Didot.ttc"
    kit.text("SEVENTEEN JEWELS", .5, M["ink"], f, .004, 0, (8.6, 9.0, z+.405), (0, 0, math.radians(18)), 1.2)
    # dust in the light
    mote = kit.lathe([(0, -.012), (.012, 0), (0, .012)], kit.glow("mote", (1, .85, .6), 1.2), steps=8); mote.location = (0, 0, -50)
    def put(i, r): return ((r.uniform(-16, 16), r.uniform(-16, 14), r.uniform(4, 11)), (0, 0, 0), r.choice([.5, .7, 1, 1.6]))
    kit.scatter(mote, 500, put, "mote")
    # light: warm key low from the left, long cool strip behind, dark everywhere else
    kit.background((.02, .03, .05), .25)
    key = kit.area("key", (-26, 8, 16), (0, 0, 1), 9, 9000, (1, .74, .46), size_y=16)
    # the pull-out ends where the bridges mirror the key straight into the lens, so it dims on the way
    kit.bake(key.data, "energy", lambda f: kit.mix(9000, 1500, kit.smooth((f-110)/70)), 0, LAST+1)
    kit.area("rim", (8, 34, 13), (0, 0, 0), 30, 2600, (.50, .70, 1), size_y=3.5)
    kit.area("top", (6, -8, 34), (0, 0, 0), 14, 2600, (1, .93, .85), size_y=5)
    sweep = kit.area("sweep", (0, -30, 15), (0, 0, 0), 3, 900, (1, .9, .78), size_y=20)
    kit.bake(sweep, "location", lambda f: Vector((-34+68*kit.smooth((f-96)/110), -26, 16)), 0, LAST+1)
    kit.haze((0, 0, 7), (60, 60, 13), .002, (1, .95, .9), .5, patchy=.6, scale=.12)
    kit.lens()

def macro(n, a, b):
    screwpt = BAL+Vector((-1.2, -4.5, .1)); bal = BAL+Vector((.3, -.5, 1.2))
    return kit.camera(n, a, b,
        pos=lambda t: kit.mix((-12.5, -19.0, 7.0), (-7.0, -18.5, 9.4), kit.smooth(t*.9+.05)),
        look=lambda t: kit.mix((-6.8, -6.0, 2.6), (-5.4, -4.6, 2.6), kit.smooth(t)),
        focus=lambda t: kit.mix(screwpt, bal, kit.smooth((t-.18)/.42)), lens=60, fstop=.11, shake=.05)

def wide(n, a, b):
    def pos(t):
        e = kit.smooth(t*.85+.1); an = math.radians(-112+52*e); r = 15+13*e
        return (r*cos(an), r*sin(an), 9+19*e)
    return kit.camera(n, a, b, pos=pos, look=lambda t: kit.mix((-1.5, -4, 1.5), (0, .4, 0), kit.smooth(t)), lens=lambda t: kit.mix(42, 36, t), fstop=.35, focus=lambda t: kit.mix((-1, -5, 2.4), (1, 0, 2.4), t), shake=.04)

kit.main(build, {"macro": (1, 96, macro), "wide": (97, LAST, wide)}, fps=FPS)
