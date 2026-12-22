"""
A furry animal on a mossy rock at sunrise. Two shots of 4 seconds, one build. 1080p, 192 frames.
Read it for: sculpting and rigging, fur in two layers painted by functions, eyes, a backlit
set with depth, and the same moment from a second camera. The sound is animal_score.py.
"""
import math, os, sys, random
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bpy, numpy as np, kit, creature
from creature import near, blend
from mathutils import Vector, noise
from math import sin, cos, pi, tau
FPS, LAST = 24, 192
EYE = Vector((.292, -.86, 1.27))

def pika():
    skin = kit.Mat("skin", (.16, .10, .075), rough=.6).mat
    S = lambda c, r, rot=(0, 0, 0): [(c, r, rot), ((-c[0], c[1], c[2]), r, (rot[0], -rot[1], -rot[2]))]
    parts = [((0, .45, .74), (.60, .82, .64)), ((0, .92, .66), (.62, .60, .62)), ((0, -.08, .74), (.47, .46, .52)), ((0, -.36, 1.0), (.42, .40, .42)),
             ((0, -.62, 1.2), (.405, .45, .375)), ((0, -1.0, 1.10), (.165, .20, .14)), ((0, -.86, 1.02), (.2, .22, .13))]
    parts += S((.19, -.80, 1.08), (.21, .25, .19)) + S((.25, -.30, .34), (.13, .16, .32)) + S((.25, -.46, .08), (.105, .21, .08)) + S((.42, .58, .44), (.30, .46, .42)) + S((.44, .20, .07), (.13, .34, .08))
    body = creature.sculpt("body", parts, skin, .032, 14)
    rig = creature.rig(body, {"root": ((0, 1.2, .5), (0, .45, .65), None), "chest": ((0, .45, .65), (0, -.25, .85), "root"),
                              "neck": ((0, -.25, .85), (0, -.5, 1.1), "chest"), "head": ((0, -.5, 1.1), (0, -.92, 1.16), "neck"), "nose": ((0, -.92, 1.16), (0, -1.12, 1.12), "head")})
    back, flank, belly, dark = (.17, .085, .036), (.33, .195, .095), (.56, .44, .31), (.06, .032, .018)
    def color(p, n):
        z = np.clip((p[:, 2]-.45)/.75, 0, 1); c = blend(belly, flank, np.clip(z*2.2, 0, 1)); c = blend(c, back, np.clip((z-.45)*1.9, 0, 1)*np.clip(n[:, 2]+.6, 0, 1))
        for s in (1, -1):
            c = blend(c, (.62, .49, .34), near(p, (s*.30, -.90, 1.27), .10, .07)*.8)      # pale ring round the eye
            c = blend(c, (.50, .30, .15), near(p, (s*.34, -.62, 1.12), .10, .16)*.7)
        c = blend(c, (.66, .55, .42), near(p, (0, -1.05, .99), .09, .12))
        c = blend(c, dark, near(p, (0, -.98, 1.27), .02, .12)*.45)
        return c*np.random.default_rng(3).normal(1, .10, (len(p), 1)).clip(.6, 1.4)
    def bare(p):
        m = np.zeros(len(p))
        for s in (1, -1): m = np.maximum(m, near(p, (s*EYE.x, EYE.y, EYE.z), .098, .012))
        return 1-np.maximum(m, near(p, (0, -1.2, 1.135), .052, .02))
    def ln(k):
        def f(p, n):
            L = np.full(len(p), .205, np.float32)
            head = np.clip((-p[:, 1]-.30)/.45, 0, 1); L = blend(L, .10*np.ones(len(p)), head); L = blend(L, .035*np.ones(len(p)), near(p, (0, -1.1, 1.1), .13, .2))
            for s in (1, -1): L = blend(L, .035*np.ones(len(p)), near(p, (s*EYE.x, EYE.y, EYE.z), .10, .10))
            L = blend(L, .05*np.ones(len(p)), np.clip((.20-p[:, 2])/.15, 0, 1)); return L*k*bare(p)
        return f
    def flow(p, n):   # nose to tail, falling down the sides
        f = np.tile(np.array([0, 1, -.35], np.float32), (len(p), 1)); f[:, 0] = np.sign(p[:, 0])*.25; f[:, 2] -= np.clip(1-p[:, 2], 0, 1)*.6; return f
    under = creature.coat("under", .45, .6, .10, root=.45); guard = creature.coat("guard", .28, .4, .22, tip=.25, root=.35)
    creature.fur(body, 420_000, under, ln(.62), flow, color, lift=.50, thick=.0017, clump=.45, clumps=.02, frizz=.16, seed=1, name="undercoat")
    creature.fur(body, 130_000, guard, ln(1.12), flow, lambda p, n: color(p, n)*.82, lift=.40, thick=.0021, clump=.62, clumps=.05, frizz=.07, seed=2, name="guard")
    # eyes: dark brown iris under a wet clear dome
    eye = kit.Mat("eye", (.012, .006, .004), rough=.18, coat_weight=1.0, coat_roughness=.0)
    lid = kit.Mat("lid", (.03, .018, .013), rough=.45, subsurface_weight=.0).mat
    lidskin = kit.Mat("lidskin", (.12, .07, .038), rough=.9).mat
    for s in (1, -1):
        c = Vector((s*EYE.x, EYE.y, EYE.z)); r = .094
        ring = [(r*sin(a), r*cos(a)) for a in [pi*i/32 for i in range(33)]]
        e = kit.lathe(ring, eye.mat, "eye", c, smooth_angle=None); creature.hold(e, rig, "head")
        out = Vector((s*.80, -.58, .12)).normalized()
        rim = kit.tube([tuple(c+(out.to_track_quat("Z", "Y") @ Vector((.0885*cos(a), .080*sin(a), .036)))) for a in [tau*i/48 for i in range(48)]], .0125, lid, "rim", cyclic=True); creature.hold(rim, rig, "head")
        # the upper lid is a cap that swings down over the eye
        cap = kit.lathe([(1.05*r*sin(a), 1.05*r*cos(a)) for a in [pi*.5*i/20 for i in range(21)]], lidskin, "blink", c, smooth_angle=None)
        cap.rotation_mode = "QUATERNION"; base = Vector((-out.x*.9, -out.y*.9, .6)).normalized()
        creature.hold(cap, rig, "head")
        axis = out.cross(Vector((0, 0, 1))).normalized(); inv = None
        from mathutils import Quaternion
        def lidrot(f, base=base, axis=axis, s=s):
            k = max(math.exp(-((f-b)/1.35)**2) for b in (52, 57.5, 121, 166)); q0 = base.to_track_quat("Z", "Y"); return Quaternion(axis, -math.radians(112*k)) @ q0
        kit.bake(cap, "rotation_quaternion", lidrot, 0, LAST+1)
        # the lid needs its own short coat, or a blink looks like the eye going dull
        creature.fur(cap, 9_000, guard, .030, (0, .6, -1), (.17, .095, .048), lift=.12, thick=.0019, clump=.3, frizz=.05, seed=6, name="lidfur")
        # ears: a shallow cup with a furred back and a thin pink inside
        prof = [(0, 0), (.09, .006), (.17, .035), (.225, .085), (.243, .13), (.236, .133), (.215, .095), (.16, .05), (.085, .024), (0, .018)]
        earskin = kit.Mat("ear", (.085, .055, .045), rough=.6, subsurface_weight=.15, subsurface_scale=.03).mat
        ear = kit.lathe(prof, earskin, "ear", (s*.305, -.42, 1.545), steps=64, smooth_angle=None)
        q = Vector((s*.55, -.80, .22)).to_track_quat("Z", "Y"); ear.data.transform(q.to_matrix().to_4x4()); d = np.array(q @ Vector((0, 0, 1)), np.float32)
        creature.hold(ear, rig, "head")
        def back(p, n, d=d): return np.where(n @ d < .25, .075, .045)+0*p[:, 0]
        def ecol(p, n, d=d): return blend((.17, .09, .05), (.52, .39, .28), (np.linalg.norm(p-(p@d)[:, None]*d, axis=1) > .20).astype(np.float32)*.9)
        creature.fur(ear, 16_000, guard, back, lambda p, n: p+np.array([0, .1, .05], np.float32), ecol, lift=.35, thick=.0017, clump=.4, frizz=.08, seed=5, name="earfur")
    nm = kit.Mat("nose", (.045, .022, .02), rough=.32, coat_weight=.5, coat_roughness=.15); nm.bump(nm.noise(90, 3), .35, .006)
    nose = creature.sculpt("nosepad", [((0, -1.185, 1.143), (.05, .035, .033)), ((.026, -1.187, 1.127), (.026, .026, .024)), ((-.026, -1.187, 1.127), (.026, .026, .024))], nm.mat, .006, 4); creature.hold(nose, rig, "nose")
    wm = kit.Mat("whisker", (.75, .70, .62), rough=.3).mat; rng = random.Random(8)
    for s in (1, -1):
        for i in range(13):
            p0 = Vector((s*rng.uniform(.10, .15), rng.uniform(-1.13, -1.01), rng.uniform(1.0, 1.15))); L = rng.uniform(.45, .95); d = Vector((s*1, rng.uniform(-.55, .45), rng.uniform(-.55, .55)))
            w = kit.tube([tuple(p0+d*L*u+Vector((0, .10, -.22))*L*u*u) for u in [k/14 for k in range(15)]], .0012, wm, "whisker")
            for k, pt in enumerate(w.data.splines[0].points): pt.radius = 1-.85*k/14
            creature.hold(w, rig, "nose")
    # performance: breathe, look up out of the light toward the lens, sniff
    creature.pose(rig, "chest", lambda f: (1+.018*sin(tau*f/FPS*1.4), 1, 1+.026*sin(tau*f/FPS*1.4)), 1, LAST, "scale")
    def head(f):
        a = kit.smooth((f-22)/20); b = kit.smooth((f-86)/16); d = kit.smooth((f-138)/18); s = f/FPS
        return (-9*a+5*b-7*d + .8*noise.noise((s*1.3, 0, 0)), 5*a-9*b, -4+20*a-34*b+5*d + 1.5*noise.noise((s*.9, 4, 0)))
    creature.pose(rig, "neck", lambda f: tuple(.35*v for v in head(f-2)), 1, LAST); creature.pose(rig, "head", lambda f: tuple(.65*v for v in head(f)), 1, LAST)
    sniff = lambda f: max(math.exp(-((f-c)/9)**2) for c in (50, 112, 150))
    creature.pose(rig, "nose", lambda f: (3.2*sniff(f)*sin(tau*f/FPS*5.5), 0, 1.2*sniff(f)*sin(tau*f/FPS*2.7)), 1, LAST)
    return body

def build():
    pika()
    fbm = lambda v, o=5: sum(noise.noise(v*(2.0**k))/(2.0**k) for k in range(o))
    rm = kit.Mat("rock", (.20, .185, .17), rough=.85); n1 = rm.noise(3, 10, .65); rm.wire(rm.ramp(n1, (.3, (.07, .065, .06)), (.52, (.20, .185, .165)), (.7, (.34, .31, .27))), "Base Color"); rm.bump(rm.noise(9, 12, .7), .6, .06); rm.bump(rm.noise(60, 4), .3, .01)
    def wob(c): c = Vector(c); d = c-Vector((0, .2, -.9)); return d.normalized()*(.22*fbm(c*.9)+.10*abs(noise.noise(c*2.3)))*min(1, max(0, (-c.z+.02)*4))+Vector((0, 0, .03*fbm(c*1.7)))
    rock = creature.sculpt("rock", [((0, .2, -.95), (2.3, 2.1, .98)), ((1.9, 1.2, -1.2), (1.6, 1.4, .9)), ((-2.1, .9, -1.25), (1.5, 1.7, .95))], rm.mat, .06, 5, wob)
    def moss(p, n):
        m = np.array([noise.noise(Vector(q)*1.15)+.35*noise.noise(Vector(q)*4) for q in p]); sit = np.exp(-((p[:, 0]/.8)**2+((p[:, 1]-.25)/1.1)**2)**2)
        return np.clip((m+.12)*3, 0, 1)*np.clip((n[:, 2]-.35)*3, 0, 1)*.10*(1-.8*sit)
    mm = creature.coat("moss", .5, .6, .35, root=.6, tip=.3)
    creature.fur(rock, 170_000, mm, moss, (0, 0, 1), lambda p, n: blend((.07, .11, .02), (.24, .24, .05), np.random.default_rng(1).random(len(p))), lift=.85, thick=.004, clump=.5, clumps=.06, frizz=.3, name="moss")
    # alpine slope and ridges, far enough to fall out of focus
    gm = kit.Mat("slope", (.10, .085, .03), rough=.95); gm.wire(gm.ramp(gm.noise(1.2, 8, .7), (.35, (.035, .045, .012)), (.5, (.12, .10, .03)), (.68, (.26, .17, .05))), "Base Color")
    def terrain(name, y0, y1, w, base, amp, sc, mat, n=150):
        vs = []; 
        for j in range(n):
            for i in range(n):
                x = -w+2*w*i/(n-1); y = y0+(y1-y0)*j/(n-1); vs.append((x, y, base(x, y)+amp*fbm(Vector((x*sc, y*sc, 1.7)), 6)))
        me = bpy.data.meshes.new(name); me.from_pydata(vs, [], [(j*n+i, j*n+i+1, (j+1)*n+i+1, (j+1)*n+i) for j in range(n-1) for i in range(n-1)]); me.materials.append(mat); me.shade_smooth(); return kit.link(bpy.data.objects.new(name, me))
    terrain("slope", 3.5, 66, 90, lambda x, y: -3.2+.055*y-.012*x, 1.6, .16, gm.mat, 260)
    ridge = kit.Mat("ridge", (.10, .085, .08), rough=1, emission_color=(.50, .34, .27, 1), emission_strength=.16).mat   # distance, painted: lighter and warmer than the slope
    terrain("ridge1", 70, 130, 120, lambda x, y: -7+10*math.exp(-((y-100)/16)**2)*(1-.004*x), 5, .035, ridge); terrain("ridge2", 170, 290, 240, lambda x, y: -10+30*math.exp(-((y-230)/30)**2)*(1+.004*x), 12, .014, ridge)
    tuft = creature.sculpt("tuftbase", [((0, 0, 0), (.25, .25, .06))], gm.mat, .05, 2)
    # seed heads and stems close to the lens and behind
    sm = kit.Mat("stem", (.42, .27, .08), rough=.6, transmission_weight=0).mat; rng = random.Random(5)
    for i in range(130):
        x, y = rng.uniform(-6, 6), rng.uniform(2.6, 9) if i > 16 else rng.uniform(-4.6, -3.4)
        if i <= 16: x = rng.choice([rng.uniform(-1.6, -.6), rng.uniform(2.6, 3.6)])
        h = rng.uniform(1.6, 3.0); lean = Vector((rng.uniform(-.5, .5), rng.uniform(-.2, .2), 0)); b = Vector((x, y, -1.9 if i > 16 else -1.6))
        st = kit.tube([tuple(b+Vector((0, 0, h*u))+lean*u*u) for u in [k/8 for k in range(9)]], .012, sm, "stem"); tipp = b+Vector((0, 0, h))+lean
        kit.lathe([(0, -.16), (.03, -.10), (.045, 0), (.03, .10), (0, .19)], sm, "seed", tipp, steps=16)
    mote = kit.lathe([(.009*sin(pi*i/8), -.009*cos(pi*i/8)) for i in range(9)], kit.glow("mote", (1, .72, .42), 1.6), steps=12); mote.location = (0, 0, -90)
    kit.scatter(mote, 320, lambda i, r: ((r.uniform(-4, 4), r.choice([r.uniform(-7, -4.5), r.uniform(.8, 7), r.uniform(.8, 7)]), r.uniform(-.4, 3.4)), (0, 0, 0), r.choice([.4, .6, .8, 1.2])), "mote")
    for o in [o for o in kit.SCENE.objects if o.name.startswith("mote")]:
        p, sd = o.location.copy(), int(o.name[4:]) % 97
        o.keyframe_insert("location", frame=0); o.location = p+Vector((.5+.01*sd, .1, .22)); o.keyframe_insert("location", frame=LAST+1)
        for fc in kit.fcurves(o):
            for k in fc.keyframe_points: k.interpolation = "LINEAR"
    # first sun over the ridge, behind and to the right. Blue sky fills the rest
    kit.sky(elevation=5, rotation=-28, strength=.17, aerosol=1.2, sun_disc=False)
    kit.area("sun", (4.6, 9, 5.4), (0, 0, .9), 1.4, 5200, (1, .62, .33))
    kit.area("sky", (-5, -4.5, 5.0), (0, -.4, .9), 4.0, 150, (.58, .75, 1))
    kit.area("kick", (3.4, -3.6, 2.3), (0, -.7, 1.1), 1.6, 48, (1, .84, .66))
    kit.lens(bloom=.22, bloom_from=2.0)

def portrait(n, a, b):
    return kit.camera(n, a, b, pos=lambda t: kit.mix((2.6, -9.2, 1.35), (1.7, -8.0, 1.5), kit.smooth(t)), look=lambda t: kit.mix((-.42, -.2, .86), (-.30, -.4, .93), kit.smooth(t)),
                      focus=lambda t: (.18, -.95, 1.24), lens=80, fstop=.30, shake=.012)
def side(n, a, b):   # the same moment from another camera
    return kit.camera(n, a, b, pos=lambda t: kit.mix((-5.2, -4.6, .95), (-4.7, -5.0, 1.05), t), look=(.12, -.42, 1.12), focus=(-.25, -.9, 1.22), lens=100, fstop=.4, shake=.012)

kit.main(build, {"portrait": (1, 96, portrait), "side": (97, LAST, side)}, fps=FPS)
